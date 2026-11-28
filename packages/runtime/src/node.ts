/**
 * @flow/runtime/node — Node.js & Bun file-system runner helpers.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, extname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  loadedNucleationModule,
  parseFlowInput,
  runFlow,
  serializeOutput,
  setNucleationModule,
  type ExportFormat,
  type FlowLike,
  type FlowRunResult,
  type RunFlowOptions,
} from './index.js';

export interface RunFlowFileOptions extends RunFlowOptions {
  /** Path to a custom `nucleation` ESM entrypoint (`index.bundle.mjs` or `index.mjs`). */
  nucleationPath?: string;
  /** Input file overrides: `{ portName: '/path/to/file.schem' }`. */
  inputFiles?: Record<string, string>;
}

export interface WrittenOutput {
  key: string;
  path: string;
  format: string;
  byteLength: number;
}

/**
 * Load the Nucleation WASM module from:
 * 1. Explicit `customPath`,
 * 2. `process.env.NUCLEATION_MODULE`,
 * 3. Bundled sibling `./nucleation/index.bundle.mjs` (alongside `dist/flow-cli.mjs`),
 * 4. Standard `import('nucleation')`.
 */
export async function ensureNucleationLoaded(customPath?: string): Promise<unknown> {
  if (!customPath) {
    const existing = loadedNucleationModule();
    if (existing) return existing;
  }
  const candidates: string[] = [];
  if (customPath) candidates.push(customPath);
  if (process.env.NUCLEATION_MODULE) candidates.push(process.env.NUCLEATION_MODULE);

  const here = dirname(fileURLToPath(import.meta.url));
  candidates.push(
    resolve(here, 'nucleation/index.bundle.mjs'),
    resolve(here, 'nucleation/index.mjs'),
    resolve(here, '../nucleation/index.bundle.mjs'),
    resolve(here, '../dist/nucleation/index.bundle.mjs'),
  );

  for (const candidate of candidates) {
    if (!candidate) continue;
    if (candidate.startsWith('file://')) {
      const mod = await import(candidate);
      setNucleationModule(mod);
      return mod;
    }
    const abs = resolve(candidate);
    if (existsSync(abs)) {
      const mod = await import(pathToFileURL(abs).href);
      setNucleationModule(mod);
      return mod;
    }
  }

  const mod = await import('nucleation');
  setNucleationModule(mod as any);
  return mod;
}

/** Read all bytes from stdin. */
export async function readStdinBytes(): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

/** Load a `.flow` ZIP bundle or `.json` graph from disk (or `-` for stdin). */
export async function loadFlowFile(filePath: string): Promise<FlowLike> {
  const bytes =
    filePath === '-'
      ? await readStdinBytes()
      : new Uint8Array(readFileSync(resolve(filePath)));
  return parseFlowInput(bytes);
}

/** Infer an ExportFormat from an output file extension if not explicitly provided. */
export function formatFromExtension(filePath: string): ExportFormat | undefined {
  const ext = extname(filePath).toLowerCase().replace(/^\./, '');
  switch (ext) {
    case 'schem':
    case 'schematic':
      return 'schem';
    case 'litematic':
      return 'litematic';
    case 'mcstructure':
      return 'mcstructure';
    case 'snapshot':
      return 'snapshot';
    case 'png':
      return 'png';
    case 'mcfunction':
      return 'mcfunction';
    case 'json':
      return 'json';
    case 'txt':
      return 'txt';
    case 'zip':
      return 'zip';
    default:
      return undefined;
  }
}

/** Load a flow file, resolve `@file` inputs, initialize Nucleation, and execute. */
export async function runFlowFile(
  filePath: string,
  options: RunFlowFileOptions = {},
): Promise<FlowRunResult> {
  let nuc = options.nucleation;
  if (!nuc) {
    try {
      nuc = await ensureNucleationLoaded(options.nucleationPath);
    } catch {
      // Allow pure-JS flows to run even without WASM available.
    }
  }

  const flow = await loadFlowFile(filePath);
  const inputs: Record<string, unknown> = { ...(options.inputs ?? {}) };

  if (options.inputFiles) {
    for (const [key, pathVal] of Object.entries(options.inputFiles)) {
      const abs = resolve(pathVal);
      const data = new Uint8Array(readFileSync(abs));
      const ext = extname(abs).toLowerCase();
      if (ext === '.json') {
        inputs[key] = JSON.parse(new TextDecoder().decode(data));
      } else if (ext === '.txt' || ext === '.mcfunction' || ext === '.md') {
        inputs[key] = new TextDecoder().decode(data);
      } else {
        inputs[key] = { data, filename: abs.split(/[\\/]/).pop() ?? abs };
      }
    }
  }

  return runFlow(flow, {
    ...options,
    nucleation: nuc,
    inputs,
  });
}

/** Write primary or all outputs from a FlowRunResult to disk (or `-` stdout). */
export function writeFlowOutputs(
  result: FlowRunResult,
  options: { out?: string; outDir?: string; format?: ExportFormat },
): WrittenOutput[] {
  const written: WrittenOutput[] = [];

  if (options.out) {
    if (result.primaryKey === null) {
      throw new Error('Flow produced no outputs to write');
    }
    const fmt = options.format ?? (options.out === '-' ? undefined : formatFromExtension(options.out));
    const serialized = serializeOutput(result.primaryOutput, fmt, result.primaryKey);
    if (options.out === '-') {
      process.stdout.write(serialized.bytes);
    } else {
      const abs = resolve(options.out);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, serialized.bytes);
    }
    written.push({
      key: result.primaryKey,
      path: options.out,
      format: serialized.format,
      byteLength: serialized.bytes.byteLength,
    });
  }

  if (options.outDir) {
    const dir = resolve(options.outDir);
    mkdirSync(dir, { recursive: true });
    for (const [key, val] of Object.entries(result.outputs)) {
      const serialized = serializeOutput(val, options.format, key);
      const dest = resolve(dir, serialized.filename);
      writeFileSync(dest, serialized.bytes);
      written.push({
        key,
        path: dest,
        format: serialized.format,
        byteLength: serialized.bytes.byteLength,
      });
    }
  }

  return written;
}
