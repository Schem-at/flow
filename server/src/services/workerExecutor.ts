import { runInContainer } from './containerExecutor.js';
/**
 * Worker executor — runs user code in a pool of warm Bun workers so the main
 * server thread never executes user code and Nucleation's WASM module stays
 * compiled & resident across healthy requests.
 *
 * Isolation & killability guarantees:
 * - Each job runs in a fresh confined Psychoscript VM with `useNodeCache: false`
 *   so zero user data leaks across requests.
 * - Any hard timeout, explicit cancellation, or worker crash IMMEDIATELY
 *   calls `worker.terminate()` and evicts the worker from the pool — runaway
 *   or compromised workers are NEVER reused.
 * - Idle workers are `unref()`ed so they never keep test runners or CLI exits alive.
 * - Set `TOOLS_ONE_SHOT_WORKERS=1` to force legacy spawn-and-terminate per job.
 */

import type {
  ExecutionWorkerRequest,
  ExecutionWorkerResponse,
  ExecutionWorkerEvent,
} from '../worker/execution.worker.js';

export type {
  ExecutionWorkerRequest,
  ExecutionWorkerEvent,
  FlowWorkerResult,
  ScriptWorkerResult,
} from '../worker/execution.worker.js';

/**
 * Extra budget on top of the script/flow timeout for worker startup
 * (nucleation WASM init) and result serialization. The engine inside the
 * worker enforces the soft timeout; this is the hard-kill deadline.
 */
export const EXECUTION_WORKER_GRACE_MS = 15_000;

export class ExecutionTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExecutionTimeoutError';
  }
}

export class ExecutionCancelledError extends Error {
  constructor(message = 'Execution cancelled') {
    super(message);
    this.name = 'ExecutionCancelledError';
  }
}

/**
 * Resolve the worker entry next to this file. In dev the server runs from
 * TS sources (Bun executes .ts workers natively); the tsc build emits the
 * compiled .js sibling.
 */
function resolveWorkerUrl(): URL {
  const ext = import.meta.url.endsWith('.ts') ? 'ts' : 'js';
  return new URL(`../worker/execution.worker.${ext}`, import.meta.url);
}

export interface RunInWorkerOptions {
  signal?: AbortSignal;
  /** Hard-kill deadline in ms (worker is terminated when it elapses). */
  timeoutMs: number;
  /** Streamed events from the worker (logs, node progress). */
  onEvent?: (event: ExecutionWorkerEvent) => void;
  /**
   * Receives a kill function that terminates the worker and rejects the
   * pending execution with ExecutionCancelledError (used by cancelRun).
   */
  registerKill?: (kill: () => void) => void;
}

type BunRefableWorker = Worker & { ref?: () => void; unref?: () => void };

interface PooledWorker {
  id: number;
  worker: BunRefableWorker;
  busy: boolean;
  jobsRun: number;
}

const MAX_JOBS_PER_WORKER = 250;

class WarmWorkerPool {
  private slots = new Set<PooledWorker>();
  private idle: PooledWorker[] = [];
  private waiters: Array<{
    resolve: (slot: PooledWorker) => void;
    reject: (err: Error) => void;
    signal?: AbortSignal;
    onAbort?: () => void;
  }> = [];
  private nextWorkerId = 1;
  private nextJobId = 1;

  private maxSize(): number {
    const raw = Number(process.env.TOOLS_MAX_CONCURRENCY);
    return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 2;
  }

  private spawnSlot(): PooledWorker {
    // smol: a smaller heap per Worker. Bun has no per-Worker resourceLimits; the
    // job store's RSS guard + the container mem_limit bound memory instead.
    const worker = new Worker(resolveWorkerUrl(), {
      type: 'module',
      smol: true,
    } as WorkerOptions) as BunRefableWorker;
    const slot: PooledWorker = {
      id: this.nextWorkerId++,
      worker,
      busy: true,
      jobsRun: 0,
    };
    this.slots.add(slot);
    return slot;
  }

  private acquire(signal?: AbortSignal): Promise<PooledWorker> {
    if (signal?.aborted) {
      return Promise.reject(new ExecutionCancelledError());
    }
    const existing = this.idle.pop();
    if (existing) {
      existing.busy = true;
      existing.worker.ref?.();
      return Promise.resolve(existing);
    }
    if (this.slots.size < this.maxSize()) {
      return Promise.resolve(this.spawnSlot());
    }
    return new Promise<PooledWorker>((resolve, reject) => {
      const waiter: {
        resolve: (slot: PooledWorker) => void;
        reject: (err: Error) => void;
        signal?: AbortSignal;
        onAbort?: () => void;
      } = { resolve, reject, signal };
      if (signal) {
        const onAbort = () => {
          const idx = this.waiters.indexOf(waiter);
          if (idx >= 0) this.waiters.splice(idx, 1);
          reject(new ExecutionCancelledError());
        };
        waiter.onAbort = onAbort;
        signal.addEventListener('abort', onAbort, { once: true });
      }
      this.waiters.push(waiter);
    });
  }

  private release(slot: PooledWorker, healthy: boolean): void {
    slot.worker.onmessage = null;
    slot.worker.onerror = null;

    const recycle = !healthy || slot.jobsRun >= MAX_JOBS_PER_WORKER;
    if (recycle) {
      this.slots.delete(slot);
      try {
        slot.worker.terminate();
      } catch {
        /* ignore */
      }
      const next = this.waiters.shift();
      if (next) {
        if (next.signal && next.onAbort) {
          next.signal.removeEventListener('abort', next.onAbort);
        }
        next.resolve(this.spawnSlot());
      }
      return;
    }

    const next = this.waiters.shift();
    if (next) {
      if (next.signal && next.onAbort) {
        next.signal.removeEventListener('abort', next.onAbort);
      }
      slot.busy = true;
      slot.worker.ref?.();
      next.resolve(slot);
      return;
    }

    slot.busy = false;
    slot.worker.unref?.();
    this.idle.push(slot);
  }

  async run<T>(request: ExecutionWorkerRequest, options: RunInWorkerOptions): Promise<T> {
    const slot = await this.acquire(options.signal);
    const jobId = this.nextJobId++;
    let healthy = false;

    try {
      const result = await new Promise<T>((resolve, reject) => {
        let settled = false;
        const finish = (ok: boolean, val: unknown) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (options.signal) options.signal.removeEventListener('abort', onAbort);
          if (ok) {
            healthy = true;
            resolve(val as T);
          } else {
            reject(val);
          }
        };

        const timer = setTimeout(() => {
          finish(
            false,
            new ExecutionTimeoutError(
              `Execution killed after ${options.timeoutMs}ms (hard timeout)`
            )
          );
        }, options.timeoutMs);

        const onAbort = () => {
          finish(false, new ExecutionCancelledError());
        };
        if (options.signal) {
          if (options.signal.aborted) {
            onAbort();
            return;
          }
          options.signal.addEventListener('abort', onAbort, { once: true });
        }

        options.registerKill?.(() => {
          finish(false, new ExecutionCancelledError());
        });

        slot.worker.onmessage = (event: MessageEvent<ExecutionWorkerResponse>) => {
          const message = event.data;
          if (message.jobId !== undefined && message.jobId !== jobId) return;
          if (message.kind === 'event') {
            try {
              options.onEvent?.(message);
            } catch (err) {
              console.error('Execution event handler failed:', err);
            }
            return;
          }
          if (message.ok) {
            finish(true, message.payload);
          } else {
            // Normal script/validation error inside the worker: worker itself is still healthy!
            healthy = true;
            const error = new Error(message.error.message) as Error & { code?: string };
            if (message.error.code) error.code = message.error.code;
            settled = true;
            clearTimeout(timer);
            if (options.signal) options.signal.removeEventListener('abort', onAbort);
            reject(error);
          }
        };

        slot.worker.onerror = (event: ErrorEvent) => {
          finish(false, new Error(event?.message || 'Execution worker crashed'));
        };

        slot.worker.postMessage({ ...request, jobId });
      });

      slot.jobsRun++;
      return result;
    } catch (err) {
      if (healthy) slot.jobsRun++;
      throw err;
    } finally {
      this.release(slot, healthy);
    }
  }

  async warm(count = 1): Promise<void> {
    const n = Math.min(Math.max(1, count), this.maxSize());
    await Promise.all(
      Array.from({ length: n }, () =>
        this.run({ kind: 'ping' }, { timeoutMs: EXECUTION_WORKER_GRACE_MS })
      )
    );
  }

  stats(): { total: number; idle: number; busy: number; max: number } {
    const total = this.slots.size;
    const idle = this.idle.length;
    return { total, idle, busy: total - idle, max: this.maxSize() };
  }

  dispose(): void {
    const waiters = this.waiters.splice(0);
    for (const w of waiters) {
      if (w.signal && w.onAbort) w.signal.removeEventListener('abort', w.onAbort);
      w.reject(new ExecutionCancelledError('Worker pool disposed'));
    }
    this.idle.length = 0;
    for (const slot of this.slots) {
      slot.worker.onmessage = null;
      slot.worker.onerror = null;
      try {
        slot.worker.terminate();
      } catch {
        /* ignore */
      }
    }
    this.slots.clear();
  }
}

const workerPool = new WarmWorkerPool();

/** Pre-warm one or more execution workers (compiles & loads nucleation.wasm eagerly). */
export function warmExecutionWorkerPool(count = 1): Promise<void> {
  return workerPool.warm(count);
}

/** Terminate all pooled execution workers (used on graceful shutdown / test teardown). */
export function disposeExecutionWorkerPool(): void {
  workerPool.dispose();
}

/** Snapshot of current warm worker pool occupancy. */
export function getExecutionWorkerPoolStats(): {
  total: number;
  idle: number;
  busy: number;
  max: number;
} {
  return workerPool.stats();
}

async function runInOneShotWorker<T>(
  request: ExecutionWorkerRequest,
  options: RunInWorkerOptions
): Promise<T> {
  const worker = new Worker(resolveWorkerUrl(), { type: 'module', smol: true } as WorkerOptions);
  try {
    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(
          new ExecutionTimeoutError(
            `Execution killed after ${options.timeoutMs}ms (hard timeout)`
          )
        );
      }, options.timeoutMs);

      options.registerKill?.(() => {
        clearTimeout(timer);
        reject(new ExecutionCancelledError());
      });

      worker.onmessage = (event: MessageEvent<ExecutionWorkerResponse>) => {
        const message = event.data;
        if (message.kind === 'event') {
          try {
            options.onEvent?.(message);
          } catch (err) {
            console.error('Execution event handler failed:', err);
          }
          return;
        }
        clearTimeout(timer);
        if (message.ok) {
          resolve(message.payload as T);
        } else {
          const error = new Error(message.error.message) as Error & { code?: string };
          if (message.error.code) error.code = message.error.code;
          reject(error);
        }
      };

      worker.onerror = (event: ErrorEvent) => {
        clearTimeout(timer);
        reject(new Error(event?.message || 'Execution worker crashed'));
      };

      worker.postMessage(request);
    });
  } finally {
    worker.terminate();
  }
}

/**
 * Run a single request in a killable execution worker (reusing a warm pooled
 * worker on healthy completion, or spawning one-shot when `TOOLS_ONE_SHOT_WORKERS=1`).
 */
export async function runInExecutionWorker<T>(
  request: ExecutionWorkerRequest,
  options: RunInWorkerOptions
): Promise<T> {
  // Skin assets resolve here, on the trusted side, before user code runs —
  // for both the isolated Worker and the docker sandbox (which has no network).
  if (request.kind === 'tool' && !request.skinProfiles) {
    const { prefetchSkinProfiles } = await import('./skinPrefetch.js');
    const skinProfiles = await prefetchSkinProfiles(request.graph, request.inputs ?? {}, options.signal);
    if (skinProfiles) request = { ...request, skinProfiles };
  } else if (request.kind === 'flow' && !request.skinProfiles && typeof request.flow === 'object' && !(request.flow instanceof Uint8Array)) {
    const { prefetchSkinProfiles } = await import('./skinPrefetch.js');
    const skinProfiles = await prefetchSkinProfiles(request.flow, request.inputs ?? {}, options.signal);
    if (skinProfiles) request = { ...request, skinProfiles };
  }
  if (process.env.TOOLS_ISOLATED_JOB !== '1' && process.env.TOOLS_BACKEND_ENABLED === 'true') {
    return runInContainer<T>(request, options);
  }
  if (process.env.TOOLS_ONE_SHOT_WORKERS === '1') {
    return runInOneShotWorker<T>(request, options);
  }
  return workerPool.run<T>(request, options);
}
