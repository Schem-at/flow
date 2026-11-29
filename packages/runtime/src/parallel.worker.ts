/**
 * Multi-core Flow worker thread (`node:worker_threads` — works in Node.js and Bun).
 *
 * Each worker holds its own warm Nucleation 4.57 MiB WASM instance and executes
 * pre-compiled `functionCode` independently on its own CPU core. Native
 * `Schematic` and `Grid2D` outputs cross the thread boundary via zero-copy
 * `Transferable` snapshot/NGRD `ArrayBuffer`s.
 */

import { parentPort, workerData } from 'node:worker_threads';
import {
  encodeGridBytes,
  executeInPsychoscript,
  exportSchematicBytes,
} from '@flow/core';
import { ensureNucleationLoaded } from './node.js';

interface WorkerTask {
  id: number;
  type: 'warmup' | 'run';
  functionCode?: string;
  inputs?: Record<string, unknown>;
  timeout?: number;
}

function isNativeSchematicLike(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const raw = (value as { native?: unknown }).native ?? value;
  const obj = raw as Record<string, unknown>;
  return (
    typeof obj.toSnapshotBytes === 'function' ||
    typeof obj.toSchematicBytes === 'function' ||
    typeof obj.toSchematic === 'function'
  );
}

function isGrid2DLike(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.width === 'number' &&
    typeof obj.height === 'number' &&
    typeof obj.palette === 'function'
  );
}

/**
 * Pack native WASM values into compact zero-Base64 binary envelopes and gather
 * their owned `ArrayBuffer`s into `transfers` for zero-copy thread handoff.
 */
function packForTransfer(
  value: unknown,
  transfers: ArrayBuffer[],
  depth = 0,
): unknown {
  if (depth > 16 || value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (isNativeSchematicLike(value)) {
    const raw = (value as { native?: unknown }).native ?? value;
    const bytes = exportSchematicBytes(raw, 'snapshot');
    const owned =
      bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
        ? bytes
        : bytes.slice();
    transfers.push(owned.buffer as ArrayBuffer);
    return { __flowTransfer: 'schematic', format: 'snapshot', bytes: owned };
  }
  if (isGrid2DLike(value)) {
    const bytes = encodeGridBytes(value as any);
    const owned =
      bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
        ? bytes
        : bytes.slice();
    transfers.push(owned.buffer as ArrayBuffer);
    return { __flowTransfer: 'grid', bytes: owned };
  }
  if (value instanceof Uint8Array) {
    const owned =
      value.byteOffset === 0 && value.byteLength === value.buffer.byteLength
        ? value
        : value.slice();
    transfers.push(owned.buffer as ArrayBuffer);
    return owned;
  }
  if (Array.isArray(value)) {
    return value.map((item) => packForTransfer(item, transfers, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = packForTransfer(v, transfers, depth + 1);
  }
  return out;
}

const initPromise = ensureNucleationLoaded(
  (workerData as { nucleationPath?: string } | undefined)?.nucleationPath,
).catch(() => null);

parentPort?.on('message', async (msg: WorkerTask) => {
  try {
    await initPromise;
    if (msg.type === 'warmup') {
      parentPort?.postMessage({ id: msg.id, ok: true, warmed: true });
      return;
    }
    const t0 = performance.now();
    const raw = await executeInPsychoscript(
      msg.functionCode ?? '',
      msg.inputs ?? {},
      {},
      { timeout: msg.timeout ?? 30_000, useNodeCache: false },
    );
    const tExec = performance.now();
    const transfers: ArrayBuffer[] = [];
    const packed = packForTransfer(raw, transfers);
    const tPack = performance.now();
    parentPort?.postMessage(
      {
        id: msg.id,
        ok: true,
        result: packed,
        execMs: tExec - t0,
        packMs: tPack - tExec,
      },
      transfers,
    );
  } catch (err) {
    parentPort?.postMessage({
      id: msg.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});
