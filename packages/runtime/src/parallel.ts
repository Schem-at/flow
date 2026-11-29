/**
 * Multi-core Flow Worker Pool (`node:worker_threads` — works in Node.js and Bun).
 *
 * Keeps single-program zero-copy execution for sequential pipelines, while
 * fanning out heavy `map` workloads and independent DAG branches across real
 * CPU cores (each with its own warm 4.57 MiB Nucleation WASM instance) using
 * zero-copy `Transferable` `snapshot` buffers.
 */

import { existsSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import {
  compileFlow,
  decodeGridBytes,
  decodeSchematicBytes,
  loadedNucleationModule,
  type FlowLike,
} from '@flow/core';
import { ensureNucleationLoaded } from './node.js';

export interface FlowWorkerPoolOptions {
  /** Number of worker threads (default `Math.min(availableParallelism(), 4)`). */
  size?: number;
  /** Optional explicit path to Nucleation ESM module. */
  nucleationPath?: string;
  /** Optional explicit path to the bundled `parallel.worker.mjs` script. */
  workerPath?: string;
}

export interface ParallelRunOptions {
  timeout?: number;
  /**
   * When true (default), transferred snapshot/NGRD buffers are decoded back
   * into live Nucleation `Schematic`/`Grid2D` instances on the host thread.
   * Set false to keep raw zero-copy snapshot bytes (ideal when immediately
   * exporting or piping).
   */
  decodeNative?: boolean;
}

interface PendingJob {
  id: number;
  payload: Record<string, unknown>;
  decodeNative: boolean;
  resolve: (value: { result: unknown; execMs: number; packMs: number }) => void;
  reject: (err: Error) => void;
}

interface WorkerSlot {
  worker: Worker;
  busy: boolean;
  activeJob: PendingJob | null;
}

function resolveWorkerScript(explicit?: string): string {
  if (explicit && existsSync(explicit)) return resolve(explicit);
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, 'parallel.worker.mjs'),
    resolve(here, '../dist/parallel.worker.mjs'),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  throw new Error(
    `Could not locate bundled parallel.worker.mjs (looked in ${candidates.join(', ')}). Run \`bun run --filter @flow/runtime build\` first.`,
  );
}

function unpackFromTransfer(value: unknown, nuc: any, depth = 0): unknown {
  if (depth > 16 || value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  const rec = value as Record<string, unknown>;
  if (rec.__flowTransfer === 'schematic' && rec.bytes instanceof Uint8Array) {
    return nuc ? decodeSchematicBytes(rec.bytes, 'snapshot', nuc) : rec.bytes;
  }
  if (rec.__flowTransfer === 'grid' && rec.bytes instanceof Uint8Array) {
    return nuc ? decodeGridBytes(rec.bytes, nuc) : rec.bytes;
  }
  if (value instanceof Uint8Array) return value;
  if (Array.isArray(value)) {
    return value.map((item) => unpackFromTransfer(item, nuc, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    out[k] = unpackFromTransfer(v, nuc, depth + 1);
  }
  return out;
}

export class FlowWorkerPool {
  readonly size: number;
  private readonly slots: WorkerSlot[] = [];
  private readonly queue: PendingJob[] = [];
  private readonly nucleationPath?: string;
  private nextId = 1;
  private closed = false;

  constructor(options: FlowWorkerPoolOptions = {}) {
    const defaultSize = Math.max(1, Math.min(availableParallelism(), 4));
    this.size = Math.max(1, options.size ?? defaultSize);
    this.nucleationPath = options.nucleationPath;
    const workerScript = resolveWorkerScript(options.workerPath);

    for (let i = 0; i < this.size; i++) {
      const worker = new Worker(workerScript, {
        workerData: { nucleationPath: options.nucleationPath },
      });
      const slot: WorkerSlot = { worker, busy: false, activeJob: null };
      worker.on('message', (msg: any) => {
        const job = slot.activeJob;
        slot.activeJob = null;
        slot.busy = false;
        if (job) {
          if (msg.ok) {
            const nuc = job.decodeNative ? loadedNucleationModule() : null;
            const value = job.decodeNative ? unpackFromTransfer(msg.result, nuc) : msg.result;
            job.resolve({
              result: value,
              execMs: msg.execMs ?? 0,
              packMs: msg.packMs ?? 0,
            });
          } else {
            job.reject(new Error(msg.error || 'Worker execution failed'));
          }
        }
        this.drain();
      });
      worker.on('error', (err) => {
        const job = slot.activeJob;
        slot.activeJob = null;
        slot.busy = false;
        job?.reject(err instanceof Error ? err : new Error(String(err)));
        this.drain();
      });
      this.slots.push(slot);
    }
  }

  /** Pre-warm every worker so Nucleation WASM is already instantiated before timed work. */
  async warmUp(): Promise<void> {
    if (!loadedNucleationModule()) {
      await ensureNucleationLoaded(this.nucleationPath).catch(() => null);
    }
    await Promise.all(
      this.slots.map((slot) =>
        new Promise<void>((resolveJob, rejectJob) => {
          const id = this.nextId++;
          const job: PendingJob = {
            id,
            payload: { id, type: 'warmup' },
            decodeNative: false,
            resolve: () => resolveJob(),
            reject: rejectJob,
          };
          slot.busy = true;
          slot.activeJob = job;
          slot.worker.postMessage(job.payload);
        }),
      ),
    );
  }

  private drain(): void {
    if (this.closed) return;
    for (const slot of this.slots) {
      if (slot.busy) continue;
      const next = this.queue.shift();
      if (!next) return;
      slot.busy = true;
      slot.activeJob = next;
      slot.worker.postMessage(next.payload);
    }
  }

  /** Execute pre-compiled `functionCode` with `inputs` on the next available CPU-core worker. */
  async runCompiled(
    functionCode: string,
    inputs: Record<string, unknown> = {},
    options: ParallelRunOptions = {},
  ): Promise<{ result: unknown; execMs: number; packMs: number }> {
    if (this.closed) throw new Error('FlowWorkerPool has been terminated');
    const decodeNative = options.decodeNative ?? true;
    if (decodeNative && !loadedNucleationModule()) {
      await ensureNucleationLoaded(this.nucleationPath).catch(() => null);
    }
    return new Promise((resolveJob, rejectJob) => {
      const id = this.nextId++;
      this.queue.push({
        id,
        payload: {
          id,
          type: 'run',
          functionCode,
          inputs,
          timeout: options.timeout ?? 30_000,
        },
        decodeNative,
        resolve: resolveJob,
        reject: rejectJob,
      });
      this.drain();
    });
  }

  /**
   * Fan out a flow (or pre-compiled `functionCode`) over an array of input bags
   * across all warm CPU-core workers, preserving exact item order.
   */
  async mapFlow(
    flowOrCode: FlowLike | string,
    itemInputs: Array<Record<string, unknown>>,
    options: ParallelRunOptions = {},
  ): Promise<unknown[]> {
    const functionCode =
      typeof flowOrCode === 'string'
        ? flowOrCode
        : compileFlow(flowOrCode, { profile: 'release', trace: false }).functionCode;
    const results = await Promise.all(
      itemInputs.map((inputs) => this.runCompiled(functionCode, inputs, options)),
    );
    return results.map((r) => r.result);
  }

  /**
   * Execute independent sub-flows in parallel across real CPU cores and return
   * a keyed map of their outputs.
   */
  async runBranches(
    branches: Array<{ key: string; flow: FlowLike | string; inputs?: Record<string, unknown> }>,
    options: ParallelRunOptions = {},
  ): Promise<Record<string, unknown>> {
    const entries = await Promise.all(
      branches.map(async (b) => {
        const functionCode =
          typeof b.flow === 'string'
            ? b.flow
            : compileFlow(b.flow, { profile: 'release', trace: false }).functionCode;
        const res = await this.runCompiled(functionCode, b.inputs ?? {}, options);
        return [b.key, res.result] as const;
      }),
    );
    return Object.fromEntries(entries);
  }

  async terminate(): Promise<void> {
    this.closed = true;
    await Promise.all(this.slots.map((s) => s.worker.terminate()));
  }
}
