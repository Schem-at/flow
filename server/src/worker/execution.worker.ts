/**
 * Execution worker — runs user code (single scripts and full Format-3 flows)
 * OFF the main server thread so the server can hard-kill runaway executions by
 * terminating the worker. Never run user code on the main server thread.
 *
 * Uses the unified Psychoscript + Release-profile AOT pipeline (`flowExecutor.ts`)
 * for all flow, tool, script, and validation requests — no legacy `PolymeraseEngine`
 * or `value.to_schematic()` code paths remain.
 */

import {
  compileBlock,
  executeInPsychoscript,
  exportSchematicBytes,
  extractScriptContract,
  isSimpleScriptSource,
  type CompileProfile,
  type FlowLike,
  type SchematicExportFormat,
} from '@flow/core';
import {
  createServerExecutionContext,
  executeFlowCore,
  FlowExecutionError,
  isNativeSchematicLike,
  toBytes,
  type FlowExecutionLog,
  type FlowExecutionStats,
  type FlowTraceNodeResult,
  type SerializedApiArtifact,
} from '../services/flowExecutor.js';
import type { SkinProfiles } from '../services/skinPrefetch.js';

declare const self: Worker;

// ============================================================================
// Protocol types (imported type-only by the spawner)
// ============================================================================

export type ExecutionWorkerRequest =
  | { kind: 'ping'; jobId?: number }
  | {
      kind: 'tool';
      jobId?: number;
      general?: boolean;
      skinProfiles?: SkinProfiles;
      graph: unknown;
      inputs: Record<string, unknown>;
      timeout: number;
    }
  | {
      kind: 'script';
      jobId?: number;
      code: string;
      inputs: Record<string, unknown>;
      timeout: number;
    }
  | {
      kind: 'flow';
      jobId?: number;
      /** Format-3 flow object, JSON string, or `.flow` ZIP bytes. */
      flow: FlowLike | string | Uint8Array;
      inputs?: Record<string, unknown>;
      timeout: number;
      strictInputs?: boolean;
      trace?: boolean;
      profile?: CompileProfile;
      outputFormat?: SchematicExportFormat;
      maxOutputBytes?: number | null;
      skinProfiles?: SkinProfiles;
    }
  | { kind: 'validate'; jobId?: number; code: string };

export type ExecutionWorkerEventName =
  | 'log'
  | 'progress'
  | 'node:start'
  | 'node:finish'
  | 'node:error';

export interface ExecutionWorkerEvent {
  kind: 'event';
  jobId?: number;
  event: ExecutionWorkerEventName;
  payload: Record<string, unknown>;
}

export type ExecutionWorkerResult =
  | { kind: 'result'; jobId?: number; ok: true; payload: unknown }
  | {
      kind: 'result';
      jobId?: number;
      ok: false;
      error: { message: string; stack?: string; code?: string; details?: unknown };
    };

export type ExecutionWorkerResponse = ExecutionWorkerEvent | ExecutionWorkerResult;

/** Structured result returned by `kind: 'flow'` executions. */
export interface FlowWorkerResult {
  status: 'completed' | 'failed' | 'timeout' | 'cancelled';
  startTime: number;
  endTime: number;
  outputs: Record<string, unknown>;
  artifacts: SerializedApiArtifact[];
  logs: FlowExecutionLog[];
  nodeResults?: Record<string, FlowTraceNodeResult>;
  stats?: FlowExecutionStats;
  error?: {
    code: string;
    message: string;
    details?: unknown;
    nodeId?: string;
    stack?: string;
  };
}

export interface ScriptWorkerResult {
  success: boolean;
  result: Record<string, unknown>;
  /** base64-encoded .schem data per output key */
  schematics: Record<string, string> | null;
  hasSchematic: boolean;
  executionTime?: number;
  error?: string;
}

// ============================================================================
// Helpers
// ============================================================================

let activeJobId: number | undefined;

function post(message: ExecutionWorkerResponse): void {
  self.postMessage(activeJobId !== undefined ? { ...message, jobId: activeJobId } : message);
}

function emit(event: ExecutionWorkerEventName, payload: Record<string, unknown>): void {
  post({ kind: 'event', event, payload });
}

function safeJson<T = unknown>(value: unknown): T | undefined {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(JSON.stringify(value)) as T;
  } catch {
    return String(value) as unknown as T;
  }
}

// ============================================================================
// Handlers
// ============================================================================

async function handleScript(
  req: Extract<ExecutionWorkerRequest, { kind: 'script' }>,
): Promise<ScriptWorkerResult> {
  const startTime = performance.now();
  const context = await createServerExecutionContext({
    onLog: (entry) => emit('log', { ...entry }),
  });

  try {
    const compiled = compileBlock(req.code);
    const raw = (await executeInPsychoscript(compiled.functionCode, req.inputs ?? {}, context, {
      timeout: req.timeout,
      useNodeCache: false,
    })) as Record<string, unknown>;

    const schematicData: Record<string, string> = {};
    const processedResult: Record<string, unknown> = {};

    const exportSchem = (key: string, val: unknown) => {
      const rawSchem = (val as { native?: unknown })?.native ?? val;
      const bytes = exportSchematicBytes(rawSchem, 'schem');
      schematicData[key] = Buffer.from(bytes).toString('base64');
    };

    if (isNativeSchematicLike(raw)) {
      exportSchem('default', raw);
      processedResult['default'] = '[Schematic Object]';
    } else if (raw && typeof raw === 'object') {
      for (const [key, value] of Object.entries(raw)) {
        if (isNativeSchematicLike(value)) {
          try {
            exportSchem(key, value);
          } catch (err) {
            console.error(`[Execute] Failed to export schematic "${key}":`, err);
          }
          processedResult[key] = '[Schematic Object]';
        } else {
          const bytes = toBytes(value);
          processedResult[key] = bytes ? { kind: 'bytes', byteLength: bytes.byteLength } : safeJson(value);
        }
      }
    }

    const hasSchematic = Object.keys(schematicData).length > 0;
    return {
      success: true,
      result: processedResult,
      schematics: hasSchematic ? schematicData : null,
      hasSchematic,
      executionTime: Math.round(performance.now() - startTime),
    };
  } catch (err) {
    return {
      success: false,
      result: {},
      schematics: null,
      hasSchematic: false,
      executionTime: Math.round(performance.now() - startTime),
      error: (err as Error)?.message ?? String(err),
    };
  }
}

async function handleFlow(
  req: Extract<ExecutionWorkerRequest, { kind: 'flow' }>,
): Promise<FlowWorkerResult> {
  const startTime = Date.now();
  try {
    const result = await executeFlowCore({
      flow: req.flow,
      inputs: req.inputs,
      timeout: req.timeout,
      strictInputs: req.strictInputs,
      trace: req.trace,
      profile: req.profile,
      outputFormat: req.outputFormat,
      maxOutputBytes: req.maxOutputBytes,
      skinProfiles: req.skinProfiles,
      onProgress: (fraction, message) =>
        emit('progress', { fraction, percent: Math.round(fraction * 100), message: message ?? null }),
      onLog: (entry) => emit('log', { ...entry }),
    });

    const failedTraceNode = result.nodeResults
      ? Object.values(result.nodeResults).find((n) => n.status === 'failed')
      : undefined;

    if (failedTraceNode) {
      return {
        status: 'failed',
        startTime,
        endTime: Date.now(),
        outputs: result.outputs,
        artifacts: result.artifacts,
        logs: result.logs,
        nodeResults: result.nodeResults,
        stats: result.stats,
        error: {
          code: 'EXECUTION_FAILED',
          message: failedTraceNode.error?.message || `Node "${failedTraceNode.nodeId}" failed`,
          nodeId: failedTraceNode.nodeId,
        },
      };
    }

    return {
      status: 'completed',
      startTime,
      endTime: Date.now(),
      outputs: result.outputs,
      artifacts: result.artifacts,
      logs: result.logs,
      ...(result.nodeResults ? { nodeResults: result.nodeResults } : {}),
      stats: result.stats,
    };
  } catch (error) {
    const endTime = Date.now();
    if (error instanceof FlowExecutionError) {
      return {
        status: error.code === 'EXECUTION_TIMEOUT' ? 'timeout' : 'failed',
        startTime,
        endTime,
        outputs: {},
        artifacts: [],
        logs: [],
        error: {
          code: error.code,
          message: error.message,
          ...(error.details !== undefined ? { details: error.details } : {}),
        },
      };
    }
    const err = error as Error;
    const isTimeout = /time\s*(?:out|limit)|timed?\s*out/i.test(err.message);
    return {
      status: isTimeout ? 'timeout' : 'failed',
      startTime,
      endTime,
      outputs: {},
      artifacts: [],
      logs: [],
      error: {
        code: isTimeout ? 'EXECUTION_TIMEOUT' : 'EXECUTION_FAILED',
        message: err.message || 'Flow execution failed.',
        stack: err.stack,
      },
    };
  }
}

async function handleValidate(
  req: Extract<ExecutionWorkerRequest, { kind: 'validate' }>,
): Promise<{ valid: boolean; io?: unknown; dependencies?: string[]; error?: string }> {
  try {
    const compiled = compileBlock(req.code);
    let io: unknown;
    if (isSimpleScriptSource(req.code)) {
      const extracted = extractScriptContract(req.code);
      io = {
        inputs: Object.fromEntries(
          Object.entries(extracted.contract.inputs ?? {}).map(([name, type]) => [name, { type: type.kind }]),
        ),
        outputs: Object.fromEntries(
          Object.entries(extracted.contract.outputs ?? {}).map(([name, type]) => [name, { type: type.kind }]),
        ),
      };
    }
    return {
      valid: true,
      io: safeJson(io),
      dependencies: [],
      ...(compiled ? {} : {}),
    };
  } catch (err) {
    return {
      valid: false,
      error: (err as Error)?.message ?? String(err),
    };
  }
}

// ============================================================================
// Entry point
// ============================================================================

self.onmessage = async (event: MessageEvent<ExecutionWorkerRequest>) => {
  const req = event.data;
  activeJobId = req.jobId;
  try {
    let payload: unknown;
    switch (req.kind) {
      case 'ping':
        await createServerExecutionContext({});
        payload = { ready: true };
        break;
      case 'tool': {
        const { executeTool } = await import('../services/toolExecution.js');
        payload = await executeTool(req.graph, req.inputs, req.timeout, {
          general: req.general,
          skinProfiles: req.skinProfiles,
          onProgress: (fraction, message) => emit('progress', { fraction, message: message ?? null }),
        });
        break;
      }
      case 'script':
        payload = await handleScript(req);
        break;
      case 'flow':
        payload = await handleFlow(req);
        break;
      case 'validate':
        payload = await handleValidate(req);
        break;
      default:
        throw new Error(`Unknown execution worker request: ${(req as { kind?: string }).kind}`);
    }
    post({ kind: 'result', ok: true, payload });
  } catch (error) {
    const err = error as Error;
    const code = (error as { code?: unknown })?.code;
    const details = (error as { details?: unknown })?.details;
    post({
      kind: 'result',
      ok: false,
      error: {
        message: err.message,
        stack: err.stack,
        ...(typeof code === 'string' ? { code } : {}),
        ...(details !== undefined ? { details } : {}),
      },
    });
  } finally {
    activeJobId = undefined;
  }
};
