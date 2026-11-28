/**
 * MessageHandler - Handles worker-side message processing
 * Used by both browser WebWorkers and Bun Worker Threads
 */

import { MESSAGE_TYPES, type MessageType, type WorkerMessage, type SchematicData, type DataHandle, type DataValue, type DataFormat } from '../types/index.js';
import { nativeValueType, isNativeSchematic, nativeSchematicBytes } from '../utils/native-values.js';
import { SynthaseService } from '../services/SynthaseService.js';
import { clearNodeMemoCache } from '../services/PsychoscriptRuntime.js';
import { createContextProviders } from './contextProviders.js';
import { shapeWorkerError } from './errorReporting.js';
import { workerDataStore, type StoreDataOptions, type SerializeOptions } from './WorkerDataStore.js';
import { processInputSchematics } from '../utils/schematic.js';
import type { IODefinition, BlockContract } from '../types/index.js';
import { defaultInputsForContract } from '../types/index.js';

export interface MessageHandlerOptions {
  postMessage: (message: WorkerMessage, transfer?: Transferable[]) => void;
  postProgress: (message: string, percent?: number, data?: unknown) => void;
}

/**
 * Collect unique full-buffer, non-shared ArrayBuffers from an outbound payload
 * so `postMessage(msg, transfer)` moves binary payloads zero-copy instead of
 * duplicating them across the structured-clone boundary.
 *
 * Sub-views (e.g. a slice into WASM linear memory) and any buffers listed in
 * `exclude` (e.g. buffers still retained by `WorkerDataStore`) are skipped.
 */
function collectTransferables(
  value: unknown,
  exclude?: Set<ArrayBuffer>,
  depth = 0,
  seen: WeakSet<object> = new WeakSet(),
  out: Set<ArrayBuffer> = new Set(),
): Transferable[] {
  if (depth > 16 || value === null || value === undefined || typeof value !== 'object') {
    return Array.from(out);
  }
  if (value instanceof ArrayBuffer) {
    if (value.byteLength > 0 && !exclude?.has(value)) out.add(value);
    return Array.from(out);
  }
  if (ArrayBuffer.isView(value)) {
    const buf = value.buffer;
    if (
      buf instanceof ArrayBuffer &&
      buf.byteLength > 0 &&
      value.byteOffset === 0 &&
      value.byteLength === buf.byteLength &&
      !exclude?.has(buf)
    ) {
      out.add(buf);
    }
    return Array.from(out);
  }
  if (seen.has(value as object)) return Array.from(out);
  seen.add(value as object);
  if (Array.isArray(value)) {
    for (const item of value) collectTransferables(item, exclude, depth + 1, seen, out);
    return Array.from(out);
  }
  const proto = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null) {
    for (const item of Object.values(value as Record<string, unknown>)) {
      collectTransferables(item, exclude, depth + 1, seen, out);
    }
  }
  return Array.from(out);
}

/** Collect any ArrayBuffers retained directly inside a stored WorkerDataStore value. */
function retainedBuffersFor(stored: unknown): Set<ArrayBuffer> | undefined {
  if (!stored || typeof stored !== 'object') return undefined;
  const set = new Set<ArrayBuffer>();
  if (stored instanceof ArrayBuffer) set.add(stored);
  else if (ArrayBuffer.isView(stored) && stored.buffer instanceof ArrayBuffer) set.add(stored.buffer);
  else {
    const obj = stored as { data?: unknown; buffer?: unknown };
    if (obj.buffer instanceof ArrayBuffer) set.add(obj.buffer);
    if (ArrayBuffer.isView(obj.data) && obj.data.buffer instanceof ArrayBuffer) set.add(obj.data.buffer);
  }
  return set.size > 0 ? set : undefined;
}

/**
 * MessageHandler processes messages from the main thread
 */
export class MessageHandler {
  private synthaseService: SynthaseService | null = null;
  private isInitialized = false;
  private currentExecution: { cancelled: boolean } | null = null;
  /** Handles emitted by the previous folded run, released once superseded so huge WASM schematics never leak. */
  private lastRunHandleIds = new Set<string>();
  private postMessage: (message: WorkerMessage, transfer?: Transferable[]) => void;
  private postProgress: (message: string, percent?: number, data?: unknown) => void;

  constructor(options: MessageHandlerOptions) {
    this.postMessage = options.postMessage;
    this.postProgress = options.postProgress;
  }

  /**
   * Handle incoming messages
   */
  async handleMessage(data: WorkerMessage): Promise<void> {
    const { type, payload, id } = data;

    try {
      let result: unknown;

      switch (type) {
        case MESSAGE_TYPES.INITIALIZE:
          result = await this.handleInitialize(payload as InitializePayload);
          this.sendMessage(MESSAGE_TYPES.INITIALIZE_SUCCESS, result, id);
          break;

        case MESSAGE_TYPES.EXECUTE_SCRIPT:
          result = await this.handleExecuteScript(payload as ExecuteScriptPayload);
          this.sendMessage(MESSAGE_TYPES.EXECUTION_SUCCESS, result, id, collectTransferables(result));
          break;

        case MESSAGE_TYPES.EXECUTE_FLOW:
          result = await this.handleExecuteSubflow(payload as ExecuteSubflowPayload);
          this.sendMessage(MESSAGE_TYPES.EXECUTION_SUCCESS, result, id, collectTransferables(result));
          break;

        case MESSAGE_TYPES.VALIDATE_SCRIPT:
          result = await this.handleValidateScript(payload as ValidateScriptPayload);
          this.sendMessage(MESSAGE_TYPES.VALIDATION_RESULT, result, id);
          break;

        case MESSAGE_TYPES.GET_CONTEXT_PROVIDERS:
          result = this.handleGetContextProviders();
          this.sendMessage(MESSAGE_TYPES.CONTEXT_PROVIDERS_RESULT, result, id);
          break;

        case MESSAGE_TYPES.CANCEL_EXECUTION:
          result = this.handleCancelExecution();
          this.sendMessage(MESSAGE_TYPES.EXECUTION_CANCELLED, result, id);
          break;

        // Data store operations
        case MESSAGE_TYPES.STORE_DATA:
          result = this.handleStoreData(payload as StoreDataPayload);
          this.sendMessage(MESSAGE_TYPES.STORE_DATA_SUCCESS, result, id);
          break;

        case MESSAGE_TYPES.GET_DATA: {
          const getPayload = payload as GetDataPayload;
          const retained = retainedBuffersFor(workerDataStore.get(getPayload.handleId));
          result = this.handleGetData(getPayload);
          this.sendMessage(MESSAGE_TYPES.GET_DATA_SUCCESS, result, id, collectTransferables(result, retained));
          break;
        }

        case MESSAGE_TYPES.GET_PREVIEW: {
          const previewPayload = payload as GetDataPayload;
          const retained = retainedBuffersFor(workerDataStore.get(previewPayload.handleId));
          result = this.handleGetPreview(previewPayload);
          this.sendMessage(MESSAGE_TYPES.GET_PREVIEW_SUCCESS, result, id, collectTransferables(result, retained));
          break;
        }

        case MESSAGE_TYPES.RELEASE_DATA:
          result = this.handleReleaseData(payload as ReleaseDataPayload);
          this.sendMessage(MESSAGE_TYPES.RELEASE_DATA_SUCCESS, result, id);
          break;

        case MESSAGE_TYPES.LIST_HANDLES:
          result = this.handleListHandles();
          this.sendMessage(MESSAGE_TYPES.LIST_HANDLES_SUCCESS, result, id);
          break;

        default:
          throw new Error(`Unknown message type: ${type}`);
      }
    } catch (error) {
      // Send a structured error (message + in-sandbox stack + nodeId + a
      // stale-worker hint) so the client can reconstruct a diagnosable Error
      // instead of a bare string pointing at its own onmessage.
      this.sendMessage(MESSAGE_TYPES.ERROR, shapeWorkerError(error), id);
    }
  }

  /**
   * Handle initialization
   */
  private async handleInitialize(payload: InitializePayload): Promise<InitializeResult> {
    if (this.isInitialized) {
      return { status: 'already_initialized' };
    }

    clearNodeMemoCache();
    this.lastRunHandleIds.clear();

    try {
      const contextProviders = await createContextProviders({
        logCallback: (entry) => {
          this.postProgress(`Log: ${entry.message}`, undefined, entry);
        },
        progressCallback: (message, percent, data) => {
          this.sendMessage(MESSAGE_TYPES.EXECUTION_PROGRESS, { message, percent, data });
        },
        customProviders: payload.customContextProviders || {},
      });

      this.synthaseService = new SynthaseService(contextProviders);
      this.isInitialized = true;

      return {
        status: 'initialized',
        contextProviders: Object.keys(contextProviders),
      };
    } catch (error) {
      const err = error as Error;
      throw new Error(`Worker initialization failed: ${err.message}`);
    }
  }

  /**
   * Handle script execution
   *
   * If options.returnHandles is true, schematic outputs are stored in the
   * WorkerDataStore and handles are returned instead of serialized data.
   * This allows efficient passing of WASM objects between code nodes.
   */
  private async handleExecuteScript(payload: ExecuteScriptPayload): Promise<ExecuteScriptResult> {
    if (!this.isInitialized || !this.synthaseService) {
      throw new Error('Service not initialized');
    }

    const { code, inputs, options } = payload;
    const returnHandles = options?.returnHandles ?? false;

    // Cancel any previous execution
    if (this.currentExecution) {
      this.currentExecution.cancelled = true;
    }

    // Create execution tracker
    this.currentExecution = { cancelled: false };
    const executionId = this.currentExecution;

    this.postProgress('Starting script execution...', undefined, { level: 'info' });

    try {
      const executionOptions = {
        ...options,
        timeout: options?.timeout || 60000,
      };

      if (executionId.cancelled) {
        throw new Error('Execution cancelled');
      }

      // Resolve any handles in inputs to actual WASM objects
      const resolvedInputs = this.resolveHandleInputs(inputs);

      // Also convert any serialized SchematicData to WASM objects
      // This handles the case where data was serialized for a viewer but also goes to a code node
      const processedInputs = await processInputSchematics(resolvedInputs);

      // Debug: Log what we're passing to the script
      console.log('[Worker] Final inputs for script execution:');
      for (const [key, value] of Object.entries(processedInputs)) {
        const type = value?.constructor?.name || typeof value;
        const hasMethod = value && typeof value === 'object' && typeof (value as any).get_tight_dimensions === 'function';
        console.log(`  ${key}: type=${type}, has_get_tight_dimensions=${hasMethod}`);
      }

      const executionResult = await this.synthaseService.executeScript(
        code,
        processedInputs,
        executionOptions
      );

      if (executionId.cancelled) {
        throw new Error('Execution cancelled');
      }

      if (executionResult.success) {
        this.postProgress('Script executed successfully', undefined, { level: 'success' });

        let processedSchematics = null;
        let schematicHandles: Record<string, string> | undefined = undefined;

        if (executionResult.hasSchematic && executionResult.schematics) {
          // Always store handles - they're useful for downstream code nodes
          schematicHandles = this.storeSchematicsAsHandles(executionResult.schematics);

          if (!returnHandles) {
            // Also serialize for transfer (for viewers that need the actual data)
            processedSchematics = await this.processSchematicsForTransfer(
              executionResult.schematics
            );
          }
        }

        this.currentExecution = null;

        // Result marshalling. WASM Schematics cannot cross postMessage, so we
        // replace every one nested anywhere in the result tree.
        //  - returnHandles=true: register each in the data store and emit a
        //    transferable `{ _schematicHandle: id }` ref the client resolves via
        //    getData. This matches the TOP-LEVEL handle path and keeps the
        //    message light (no full byte copy), which the folded
        //    `{ __outputs, __trace }` editor path relies on.
        //  - returnHandles=false: preserve the EXISTING behavior exactly —
        //    inline-serialize to transferable SchematicData (viewers read it).
        const runHandleIds = new Set<string>();
        const result = returnHandles
          ? (this.deepExtractSchematicHandles(executionResult.result, 0, new WeakMap(), runHandleIds) as
              | Record<string, unknown>
              | undefined)
          : (this.deepSerializeSchematics(executionResult.result) as
              | Record<string, unknown>
              | undefined);

        if (returnHandles) {
          // Track top-level handles too, then release superseded handles from
          // the previous run (unchanged CoW-cached schematics reuse their exact
          // handle ID via WorkerDataStore identity dedup and stay alive).
          if (schematicHandles) {
            for (const hid of Object.values(schematicHandles)) runHandleIds.add(hid);
          }
          // Only release previous handles when this was a full trace run (multi-node
          // folded execution replaces the whole canvas; single-node executions may
          // still reference handles produced by sibling nodes).
          const isFoldedTrace =
            result && typeof result === 'object' && '__trace' in result && '__outputs' in result;
          if (isFoldedTrace) {
            for (const oldId of this.lastRunHandleIds) {
              if (!runHandleIds.has(oldId)) {
                workerDataStore.release(oldId);
              }
            }
            this.lastRunHandleIds = runHandleIds;
          }
        }

        return {
          success: true,
          result,
          schematics: processedSchematics,
          schematicHandles,
          executionTime: executionResult.executionTime,
        };
      } else {
        this.currentExecution = null;
        if (executionResult.error?.stack) {
          // Surface the in-sandbox stack — the client only receives the message.
          console.error('[Worker] execution error stack:', executionResult.error.stack);
        }
        // Carry the in-sandbox stack + nodeId onto the thrown Error so the
        // outer handler ships them to the client (not just the message).
        const execErr = new Error(
          executionResult.error?.message || 'Unknown execution error'
        ) as Error & { nodeId?: string };
        if (executionResult.error?.stack) execErr.stack = executionResult.error.stack;
        if (executionResult.error?.nodeId) execErr.nodeId = executionResult.error.nodeId;
        throw execErr;
      }
    } catch (error) {
      this.currentExecution = null;
      const err = error as Error;
      this.postProgress('Execution failed: ' + err.message, undefined, { level: 'error' });
      throw error;
    }
  }

  /**
   * Recursively replace SchematicWrapper (WASM) values anywhere in a result
   * tree with serialized SchematicData — WASM objects cannot cross the worker
   * boundary (structured clone mangles them). Arrays and plain objects are
   * walked; typed arrays and primitives pass through untouched.
   */
  private deepSerializeSchematics(value: unknown, depth = 0): unknown {
    if (depth > 16 || value === null || typeof value !== 'object') return value;
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return value;

    if (isNativeSchematic(value)) return { format: 'schem', data: nativeSchematicBytes(value) };
    const nativeType = nativeValueType(value);
    if (nativeType) return workerDataStore.store(value, 'json', { pinned: true, metadata: { nativeType } });

    if (this.isSchematicWrapper(value)) {
      const schem = value as { to_schematic?: () => Uint8Array; name?: () => string };
      if (typeof schem.to_schematic !== 'function') return value;
      try {
        return {
          format: 'schem',
          data: schem.to_schematic(),
          metadata: { name: typeof schem.name === 'function' ? schem.name() : 'schematic' },
        };
      } catch (error) {
        console.error('Failed to deep-serialize schematic:', error);
        return null;
      }
    }

    if (Array.isArray(value)) {
      return value.map((item) => this.deepSerializeSchematics(item, depth + 1));
    }

    // Only walk plain objects — class instances (other WASM wrappers, Maps…)
    // are left for structured clone to handle/fail as before.
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) {
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        out[key] = this.deepSerializeSchematics(item, depth + 1);
      }
      return out;
    }
    return value;
  }

  /**
   * Recursively replace SchematicWrapper (WASM) values anywhere in a result
   * tree with a transferable `{ _schematicHandle: id }` ref, registering each
   * in the WorkerDataStore so the client can resolve it via getData().
   *
   * Used for the `returnHandles` path (e.g. the folded `{ __outputs, __trace }`
   * editor result, where schematics live nested inside trace values / output
   * fields / arrays). Unlike deepSerializeSchematics this does NOT copy the
   * schematic bytes across the boundary — only a lightweight id ref.
   *
   * Bounded by depth and a cycle guard (`seen`) so it can never infinite-loop.
   */
  private deepExtractSchematicHandles(
    value: unknown,
    depth = 0,
    memo: WeakMap<object, unknown> = new WeakMap(),
    collectedIds?: Set<string>
  ): unknown {
    if (depth > 16 || value === null || typeof value !== 'object') return value;
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return value;

    const existing = memo.get(value);
    if (existing !== undefined) return existing;
    const nativeType = nativeValueType(value);
    if (nativeType && nativeType !== 'Schematic') {
      const handle = workerDataStore.store(value, 'json', { pinned: true, metadata: { nativeType } });
      collectedIds?.add(handle.id);
      memo.set(value, handle);
      return handle;
    }

    if (this.isSchematicWrapper(value)) {
      try {
        const handle = workerDataStore.store(value, 'schem', {
          name: 'schematic',
          pinned: true, // keep resident so getData can resolve it post-message
        });
        collectedIds?.add(handle.id);
        let meta: { blockCount?: number; dimensions?: [number, number, number] } | undefined;
        if (isNativeSchematic(value)) {
          try {
            const blockCount = typeof value.blockCount === 'function' ? Number(value.blockCount()) : undefined;
            let dimensions: [number, number, number] | undefined;
            if (blockCount && blockCount > 0 && typeof value.boundingBoxJson === 'function') {
              const [x0, y0, z0, x1, y1, z1] = JSON.parse(value.boundingBoxJson()) as number[];
              dimensions = [x1 - x0 + 1, y1 - y0 + 1, z1 - z0 + 1];
            }
            if (blockCount !== undefined) meta = { blockCount, ...(dimensions ? { dimensions } : {}) };
          } catch {
            /* lightweight metadata is best-effort */
          }
        }
        const ref = meta ? { _schematicHandle: handle.id, _meta: meta } : { _schematicHandle: handle.id };
        memo.set(value, ref);
        return ref;
      } catch (error) {
        console.error('Failed to extract nested schematic handle:', error);
        return null;
      }
    }

    // Shared/cyclic reference: return the SAME EXTRACTED result we already
    // produced — NOT the raw value. Returning the raw value would carry its
    // nested live wrappers across postMessage un-marshalled (they arrive as
    // dead `{__wbg_ptr}` on the client). The Julia tiles bus, feeding two
    // consumers, references the same array twice — exactly this case.
    const memoized = memo.get(value as object);
    if (memoized !== undefined) return memoized;

    if (Array.isArray(value)) {
      const out: unknown[] = [];
      memo.set(value as object, out); // memoize BEFORE recursing → cycle-safe
      for (const item of value) out.push(this.deepExtractSchematicHandles(item, depth + 1, memo, collectedIds));
      return out;
    }

    // Only walk plain objects — leave class instances (other WASM wrappers,
    // Maps…) for structured clone to handle/fail as before.
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) {
      const out: Record<string, unknown> = {};
      memo.set(value as object, out); // memoize BEFORE recursing → cycle-safe
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        out[key] = this.deepExtractSchematicHandles(item, depth + 1, memo, collectedIds);
      }
      return out;
    }
    return value;
  }

  /**
   * Store schematic WASM objects in the data store and return handle IDs
   */
  private storeSchematicsAsHandles(schematics: Record<string, unknown>): Record<string, string> {
    const handleIds: Record<string, string> = {};

    for (const [key, value] of Object.entries(schematics)) {
      if (this.isSchematicWrapper(value)) {
        const handle = workerDataStore.store(value, 'schem', {
          name: key,
          pinned: true, // Keep in memory for subsequent nodes
        });
        handleIds[key] = handle.id;
      }
    }

    return handleIds;
  }

  /**
   * Resolve any DataHandle inputs to actual WASM objects from the store
   */
  private resolveHandleInputs(inputs: Record<string, unknown>): Record<string, unknown> {
    const memo = new WeakMap<object, unknown>();
    const resolve = (value: unknown, depth = 0): unknown => {
      if (!value || typeof value !== 'object' || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return value;
      if (depth > 64) throw new Error('Input nesting is too deep.');
      const id = this.isDataHandle(value) ? value.id : this.isSchematicHandle(value) ? value._schematicHandle : null;
      if (id) {
        const resident = workerDataStore.get(id);
        if (resident === null || resident === undefined) throw new Error('This result is no longer in the worker. Run the upstream node again.');
        return resident;
      }
      if (memo.has(value)) return memo.get(value);
      if (Array.isArray(value)) {
        const out: unknown[] = []; memo.set(value, out);
        for (const item of value) out.push(resolve(item, depth + 1));
        return out;
      }
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) return value;
      const out: Record<string, unknown> = {}; memo.set(value, out);
      for (const [key, item] of Object.entries(value)) out[key] = resolve(item, depth + 1);
      return out;
    };
    return resolve(inputs) as Record<string, unknown>;
  }

  /**
   * Check if a value is a DataHandle
   */
  private isDataHandle(value: unknown): value is DataHandle {
    if (!value || typeof value !== 'object') return false;
    const obj = value as Record<string, unknown>;
    return typeof obj.id === 'string' &&
           typeof obj.category === 'string' &&
           typeof obj.format === 'string';
  }

  /**
   * Check if a value is a schematic handle reference (simpler format from client)
   */
  private isSchematicHandle(value: unknown): value is { _schematicHandle: string } {
    if (!value || typeof value !== 'object') return false;
    const obj = value as Record<string, unknown>;
    return typeof obj._schematicHandle === 'string';
  }

  /**
   * Handle subflow execution - executes multiple nodes within the worker
   * without crossing worker boundaries between nodes. This keeps WASM objects
   * in memory and only serializes at the final output.
   */
  private async handleExecuteSubflow(payload: ExecuteSubflowPayload): Promise<ExecuteSubflowResult> {
    if (!this.isInitialized || !this.synthaseService) {
      throw new Error('Service not initialized');
    }

    const { nodes, edges, inputs, outputNodeIds, options } = payload;
    const startTime = performance.now();

    // Cancel any previous execution
    if (this.currentExecution) {
      this.currentExecution.cancelled = true;
    }
    this.currentExecution = { cancelled: false };
    const executionId = this.currentExecution;

    this.postProgress('Starting subflow execution...', undefined, { level: 'info' });

    try {
      // Store outputs for each node (including WASM objects)
      const nodeOutputs = new Map<string, Record<string, unknown>>();

      // Process initial inputs (convert SchematicData to WASM if needed)
      const processedInputs = await processInputSchematics(inputs);

      // Topological sort to get execution order
      const executionOrder = this.getSubflowExecutionOrder(nodes, edges);

      // Initialize input nodes with their values
      for (const node of nodes) {
        if (node.type?.includes('input') && !node.type?.includes('schematic')) {
          const externalValue = processedInputs[node.id];
          if (externalValue !== undefined) {
            nodeOutputs.set(node.id, { default: externalValue });
          } else if (node.data.value !== undefined) {
            nodeOutputs.set(node.id, { default: node.data.value });
          }
        }
      }

      // Execute code nodes in order
      for (const node of executionOrder) {
        if (executionId.cancelled) {
          throw new Error('Execution cancelled');
        }

        if (node.type === 'code' && node.data.code) {
          this.postProgress(`Executing node: ${node.data.label || node.id}`, undefined, { level: 'info' });

          // Start from the block's contract defaults — unconnected inputs get
          // their declared default instead of undefined.
          const contract = (node.data as { contract?: BlockContract }).contract;
          const codeInputs: Record<string, unknown> = contract
            ? defaultInputsForContract(contract)
            : {};
          const incomingEdges = edges.filter(e => e.target === node.id);

          console.log(`[Subflow] Node ${node.id} incoming edges:`, incomingEdges.map(e => ({
            source: e.source,
            sourceHandle: e.sourceHandle,
            targetHandle: e.targetHandle
          })));

          for (const edge of incomingEdges) {
            const srcOutput = nodeOutputs.get(edge.source);
            console.log(`[Subflow] Edge ${edge.source} -> ${node.id}: srcOutput =`,
              srcOutput ? Object.keys(srcOutput) : 'NOT FOUND');

            if (srcOutput) {
              const inputName = edge.targetHandle || 'default';
              const outputKey = edge.sourceHandle || inputName;
              let val = srcOutput[outputKey];
              if (val === undefined && Object.keys(srcOutput).length === 1) {
                val = srcOutput[Object.keys(srcOutput)[0]];
              }
              console.log(`[Subflow] Mapping ${outputKey} -> ${inputName}:`,
                val && typeof val === 'object' ? `[${val.constructor?.name || typeof val}]` : val);
              if (val !== undefined) {
                codeInputs[inputName] = val;
              }
            }
          }

          console.log(`[Subflow] Executing ${node.id} with inputs:`, Object.keys(codeInputs));

          // Execute the script (within the same worker, no serialization)
          const result = await this.synthaseService.executeScript(
            node.data.code,
            codeInputs,
            { timeout: options?.timeout || 60000 }
          );

          console.log(`[Subflow] ${node.id} result:`, {
            success: result.success,
            hasSchematic: result.hasSchematic,
            resultKeys: result.result ? Object.keys(result.result) : [],
            schematicKeys: result.schematics ? Object.keys(result.schematics) : []
          });

          if (!result.success) {
            throw Object.assign(new Error(result.error?.message || 'Script execution failed'), {
              nodeId: node.id
            });
          }

          // Store outputs - keep WASM objects as-is (no serialization!)
          const nodeResult: Record<string, unknown> = {};

          // If there are schematics in the result, include them directly
          if (result.hasSchematic && result.schematics) {
            for (const [key, value] of Object.entries(result.schematics)) {
              if (value) nodeResult[key] = value;
            }
          }

          // Also include any other result values
          if (result.result) {
            for (const [key, value] of Object.entries(result.result)) {
              if (!(key in nodeResult)) {
                nodeResult[key] = value;
              }
            }
          }

          // Ensure there's a default output
          if (Object.keys(nodeResult).length === 1 && !('default' in nodeResult)) {
            nodeResult['default'] = nodeResult[Object.keys(nodeResult)[0]];
          }

          nodeOutputs.set(node.id, nodeResult);
        }
      }

      // Collect final outputs from output nodes
      const finalOutputs: Record<string, unknown> = {};
      const finalSchematics: Record<string, unknown> = {};

      for (const outputId of outputNodeIds) {
        // Find edges leading to this output node
        const outputEdge = edges.find(e => e.target === outputId);
        if (outputEdge) {
          const srcOutput = nodeOutputs.get(outputEdge.source);
          if (srcOutput) {
            // Try to get a single value - prefer 'default', then single key, then sourceHandle
            let value: unknown;
            const sourceKey = outputEdge.sourceHandle || 'default';

            if (sourceKey in srcOutput) {
              value = srcOutput[sourceKey];
            } else if ('default' in srcOutput) {
              value = srcOutput['default'];
            } else {
              const keys = Object.keys(srcOutput);
              value = keys.length === 1 ? srcOutput[keys[0]] : srcOutput;
            }

            finalOutputs[outputId] = value;

            // Check if it's a schematic (could be direct or nested)
            if (this.isSchematicWrapper(value)) {
              finalSchematics[outputId] = value;
            } else if (value && typeof value === 'object') {
              // Check for schematics in nested object
              for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
                if (this.isSchematicWrapper(v)) {
                  finalSchematics[`${outputId}_${k}`] = v;
                  // Also use this as the main output if it's the only schematic
                  if (!finalSchematics[outputId]) {
                    finalSchematics[outputId] = v;
                    finalOutputs[outputId] = v;
                  }
                }
              }
            }
          }
        }
      }

      // Add default output if there's only one
      if (Object.keys(finalOutputs).length === 1 && !('default' in finalOutputs)) {
        const key = Object.keys(finalOutputs)[0];
        finalOutputs['default'] = finalOutputs[key];
        if (finalSchematics[key]) {
          finalSchematics['default'] = finalSchematics[key];
        }
      }

      // Only serialize schematics at the final output boundary
      let processedSchematics = null;
      if (Object.keys(finalSchematics).length > 0) {
        processedSchematics = await this.processSchematicsForTransfer(finalSchematics);
      }

      const executionTime = Math.round(performance.now() - startTime);
      this.currentExecution = null;
      this.postProgress(`Subflow completed in ${executionTime}ms`, undefined, { level: 'success' });

      return {
        success: true,
        // Deep-serialize so WASM schematics nested in lists/objects survive
        // the worker boundary (top-level ones are also in `schematics`).
        outputs: this.deepSerializeSchematics(finalOutputs) as Record<string, unknown>,
        schematics: processedSchematics,
        executionTime,
      };
    } catch (error) {
      this.currentExecution = null;
      const err = error as Error & { nodeId?: string };
      this.postProgress('Subflow execution failed: ' + err.message, undefined, { level: 'error' });
      return {
        success: false,
        outputs: {},
        error: { message: err.message, nodeId: err.nodeId },
      };
    }
  }

  /**
   * Check if value is a SchematicWrapper (nucleation WASM object)
   */
  private isSchematicWrapper(value: unknown): boolean {
    if (!value || typeof value !== 'object') return false;
    const obj = value as Record<string, unknown>;
    return isNativeSchematic(value) || typeof obj.to_schematic === 'function' ||
           typeof obj.set_block === 'function';
  }

  /**
   * Topological sort for subflow execution order
   */
  private getSubflowExecutionOrder(nodes: SubflowNode[], edges: SubflowEdge[]): SubflowNode[] {
    const nodeMap = new Map(nodes.map(n => [n.id, n]));
    const inDegree = new Map<string, number>();
    const adjacency = new Map<string, string[]>();

    // Initialize
    for (const node of nodes) {
      inDegree.set(node.id, 0);
      adjacency.set(node.id, []);
    }

    // Build graph
    for (const edge of edges) {
      const targets = adjacency.get(edge.source) || [];
      targets.push(edge.target);
      adjacency.set(edge.source, targets);
      inDegree.set(edge.target, (inDegree.get(edge.target) || 0) + 1);
    }

    // Kahn's algorithm
    const queue: string[] = [];
    const result: SubflowNode[] = [];

    for (const [id, degree] of inDegree) {
      if (degree === 0) queue.push(id);
    }

    while (queue.length > 0) {
      const id = queue.shift()!;
      const node = nodeMap.get(id);
      if (node) result.push(node);

      for (const target of adjacency.get(id) || []) {
        const newDegree = (inDegree.get(target) || 0) - 1;
        inDegree.set(target, newDegree);
        if (newDegree === 0) queue.push(target);
      }
    }

    return result;
  }

  /**
   * Handle script validation
   */
  private async handleValidateScript(payload: ValidateScriptPayload): Promise<IODefinition | null> {
    if (!this.isInitialized || !this.synthaseService) {
      return null;
    }

    try {
      const validation = await this.synthaseService.validateScript(payload.code);
      return validation.valid ? (validation.io ?? null) : null;
    } catch (error) {
      console.warn('Validation failed:', error);
      return null;
    }
  }

  /**
   * Handle getting context providers
   */
  private handleGetContextProviders(): Record<string, unknown> {
    if (!this.isInitialized || !this.synthaseService) {
      return {};
    }
    return this.synthaseService.getContextProviders() || {};
  }

  /**
   * Handle execution cancellation
   */
  private handleCancelExecution(): { cancelled: boolean; message?: string } {
    if (this.currentExecution) {
      this.currentExecution.cancelled = true;
      this.postProgress('Execution cancelled by user', undefined, { level: 'warn' });
      return { cancelled: true };
    }
    return { cancelled: false, message: 'No execution in progress' };
  }

  // ==========================================================================
  // Data Store Operations
  // ==========================================================================

  /**
   * Store data in the worker and return a handle
   */
  private handleStoreData(payload: StoreDataPayload): DataHandle {
    const { value, format, options } = payload;
    return workerDataStore.store(value, format, options);
  }

  /**
   * Get serialized data from a handle
   */
  private handleGetData(payload: GetDataPayload): DataValue | null {
    const { handleId, options } = payload;
    return workerDataStore.serialize(handleId, { fullData: true, ...options });
  }

  /**
   * Get a preview of data from a handle (may be lower quality/smaller)
   */
  private handleGetPreview(payload: GetDataPayload): DataValue | null {
    const { handleId, options } = payload;
    return workerDataStore.serialize(handleId, { fullData: false, ...options });
  }

  /**
   * Release a data handle
   */
  private handleReleaseData(payload: ReleaseDataPayload): { released: boolean } {
    const released = workerDataStore.release(payload.handleId);
    return { released };
  }

  /**
   * List all data handles
   */
  private handleListHandles(): { handles: DataHandle[]; stats: ReturnType<typeof workerDataStore.stats> } {
    return {
      handles: workerDataStore.list(),
      stats: workerDataStore.stats(),
    };
  }

  /**
   * Send a message to the main thread
   */
  private sendMessage(
    type: MessageType,
    payload: unknown,
    id?: number,
    transfer?: Transferable[],
  ): void {
    if (transfer && transfer.length > 0) {
      this.postMessage({ type, payload, id }, transfer);
    } else {
      this.postMessage({ type, payload, id });
    }
  }

  /**
   * Process schematics for transfer to main thread.
   * Serializes SchematicWrapper WASM objects to SchematicData objects
   * since WASM objects cannot be transferred across worker boundaries.
   */
  private async processSchematicsForTransfer(
    schematics: Record<string, unknown>
  ): Promise<Record<string, SchematicData>> {
    const processed: Record<string, SchematicData> = {};

    for (const [key, schematic] of Object.entries(schematics)) {
      try {
        if (isNativeSchematic(schematic)) {
          processed[key] = { format: 'schem', data: nativeSchematicBytes(schematic), metadata: { name: key } };
          continue;
        }
        const schem = schematic as { to_schematic?: () => Uint8Array; name?: () => string };

        if (!schem) continue;

        // Serialize to binary using to_schematic()
        if (typeof schem.to_schematic === 'function') {
          const binaryData = schem.to_schematic();

          // Wrap in SchematicData for proper typing
          // to_schematic() outputs .schem format (Sponge schematic)
          processed[key] = {
            format: 'schem',
            data: binaryData,
            metadata: {
              name: typeof schem.name === 'function' ? schem.name() : key,
            }
          };

          this.postProgress(`Serialized schematic: ${key} (${binaryData.byteLength} bytes)`, undefined, { level: 'info' });
        }
      } catch (error) {
        console.error(`Failed to serialize schematic ${key}:`, error);
      }
    }

    return processed;
  }
}

// Payload types
interface InitializePayload {
  customContextProviders?: Record<string, unknown>;
}

interface InitializeResult {
  status: string;
  contextProviders?: string[];
}

interface ExecuteScriptPayload {
  code: string;
  inputs: Record<string, unknown>;
  options?: {
    timeout?: number;
    /** When true, returns handles for schematics instead of serialized data */
    returnHandles?: boolean;
  };
}

interface ExecuteScriptResult {
  success: boolean;
  result?: Record<string, unknown>;
  schematics?: Record<string, SchematicData> | null;
  /** Handles to schematics stored in worker (when returnHandles is true) */
  schematicHandles?: Record<string, string>;
  executionTime?: number;
}

interface ValidateScriptPayload {
  code: string;
}

// Data store payload types
interface StoreDataPayload {
  value: unknown;
  format: DataFormat;
  options?: StoreDataOptions;
}

interface GetDataPayload {
  handleId: string;
  options?: SerializeOptions;
}

interface ReleaseDataPayload {
  handleId: string;
}

// Subflow execution types
interface SubflowNode {
  id: string;
  type: string;
  data: {
    code?: string;
    value?: unknown;
    label?: string;
  };
}

interface SubflowEdge {
  id: string;
  source: string;
  target: string;
  sourceHandle?: string;
  targetHandle?: string;
}

interface ExecuteSubflowPayload {
  nodes: SubflowNode[];
  edges: SubflowEdge[];
  inputs: Record<string, unknown>;
  outputNodeIds: string[];
  options?: {
    timeout?: number;
  };
}

interface ExecuteSubflowResult {
  success: boolean;
  outputs: Record<string, unknown>;
  schematics?: Record<string, SchematicData> | null;
  executionTime?: number;
  error?: { message: string; nodeId?: string };
}
