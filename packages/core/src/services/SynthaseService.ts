/**
 * SynthaseService — Clean Psychoscript + Nucleation execution service.
 *
 * Replaces the legacy `@flow/synthase` (SES `lockdown()` + `Blob` eval) backend
 * while keeping the existing `@flow/core` service API so `MessageHandler`,
 * `FlowRunner`, and `flow-server` continue working seamlessly.
 */

import { isNativeSchematic } from '../utils/native-values.js';
import type { ExecutionResult, IODefinition } from '../types/index.js';
import { EXECUTION_LIMITS } from '../utils/constants.js';
import { compileBlock, extractScriptContract, isSimpleScriptSource } from '../compile/index.js';
import { executeInPsychoscript } from './PsychoscriptRuntime.js';

export interface SynthaseOptions {
  timeout?: number;
  signal?: AbortSignal;
  maxRecursionDepth?: number;
  maxImportedScripts?: number;
  /** Enable worker-resident per-node incremental memoization (default true). */
  useNodeCache?: boolean;
}

export interface ValidationResult {
  valid: boolean;
  io?: IODefinition;
  dependencies?: string[];
  error?: string;
}

export interface ReusableExecutor {
  execute: (inputs?: Record<string, unknown>) => Promise<ExecutionResult>;
  io: IODefinition;
}

export type ContextProviders = Record<string, unknown>;

export class SynthaseService {
  private contextProviders: ContextProviders;
  private initialized = true;

  constructor(contextProviders: ContextProviders = {}) {
    this.contextProviders = contextProviders;
  }

  private isSchematicWrapper(value: unknown): boolean {
    if (!value || typeof value !== 'object') return false;
    const obj = value as Record<string, unknown>;
    return (
      isNativeSchematic(value) ||
      typeof obj.to_schematic === 'function' ||
      typeof obj.toSchematicB64 === 'function' ||
      typeof obj.set_block === 'function'
    );
  }

  async executeScript(
    scriptContent: string,
    inputs: Record<string, unknown> = {},
    options: SynthaseOptions = {}
  ): Promise<ExecutionResult> {
    const { timeout = EXECUTION_LIMITS.DEFAULT_TIMEOUT, signal, useNodeCache } = options;

    try {
      const startTime = performance.now();
      const compiled = compileBlock(scriptContent);

      // PsychoscriptRuntime.dehydrateInputsForVm decodes SchematicData directly
      // into native Nucleation handles with content hashes (no redundant compat wrap).
      const result = (await executeInPsychoscript(
        compiled.functionCode,
        inputs,
        this.contextProviders,
        { timeout, signal, useNodeCache }
      )) as Record<string, unknown>;

      const executionTime = Math.round(performance.now() - startTime);

      const schematics: Record<string, unknown> = {};
      if (this.isSchematicWrapper(result)) {
        schematics['default'] = result;
      } else if (result && typeof result === 'object') {
        for (const [key, value] of Object.entries(result)) {
          if (this.isSchematicWrapper(value)) {
            schematics[key] = value;
          }
        }
      }

      return {
        success: true,
        result,
        schematics: schematics as ExecutionResult['schematics'],
        hasSchematic: Object.keys(schematics).length > 0,
        executionTime,
      };
    } catch (error) {
      const err = error as Error & { nodeId?: string; label?: string };
      return {
        success: false,
        error: {
          message: err.message,
          type: err.name || 'ScriptExecutionError',
          stack: err.stack,
          ...(err.nodeId ? { nodeId: err.nodeId } : {}),
        },
      };
    }
  }

  async validateScript(scriptContent: string): Promise<ValidationResult> {
    try {
      compileBlock(scriptContent, { contextKeys: Object.keys(this.contextProviders) });
      if (isSimpleScriptSource(scriptContent)) {
        const extracted = extractScriptContract(scriptContent);
        const inputs: IODefinition['inputs'] = {};
        const outputs: IODefinition['outputs'] = {};
        for (const [k, t] of Object.entries(extracted.contract.inputs)) {
          inputs[k] = { type: t.kind };
        }
        for (const [k, t] of Object.entries(extracted.contract.outputs)) {
          outputs[k] = { type: t.kind };
        }
        return { valid: true, io: { inputs, outputs }, dependencies: [] };
      }
      return { valid: true, io: { inputs: {}, outputs: {} }, dependencies: [] };
    } catch (error) {
      return { valid: false, error: (error as Error).message };
    }
  }

  async createReusableExecutor(
    scriptContent: string
  ): Promise<{ success: boolean; executor?: ReusableExecutor; error?: string }> {
    const validation = await this.validateScript(scriptContent);
    if (!validation.valid) {
      return { success: false, error: validation.error };
    }
    return {
      success: true,
      executor: {
        io: validation.io ?? { inputs: {}, outputs: {} },
        execute: (inputs = {}) => this.executeScript(scriptContent, inputs),
      },
    };
  }

  getContextProviders(): ContextProviders {
    return { ...this.contextProviders };
  }

  setContextProviders(providers: ContextProviders): void {
    this.contextProviders = { ...this.contextProviders, ...providers };
  }

  isInitialized(): boolean {
    return this.initialized;
  }
}

export default SynthaseService;
