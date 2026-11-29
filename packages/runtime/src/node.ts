/**
 * @flow/runtime/node — Node.js & Bun file-system runner helpers.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, extname, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createZipArchive, getFlowContract, type ZipEntryInput } from '@flow/core';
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
 * 1. Explicit `customPath` (throws if it does not exist),
 * 2. `process.env.NUCLEATION_MODULE` (throws if it does not exist),
 * 3. Bundled sibling `./nucleation/index.bundle.mjs` (alongside `dist/flow-cli.mjs`),
 * 4. Standard `import('nucleation')`.
 */
export async function ensureNucleationLoaded(customPath?: string): Promise<unknown> {
  if (!customPath) {
    const existing = loadedNucleationModule();
    if (existing) return existing;
  }
  // A location the caller named must be used or fail: falling back to the
  // bundled copy would silently run a different Nucleation build.
  const named: Array<[string, string]> = [];
  if (customPath) named.push(['nucleation path', customPath]);
  if (process.env.NUCLEATION_MODULE) named.push(['NUCLEATION_MODULE', process.env.NUCLEATION_MODULE]);
  for (const [source, location] of named) {
    let href = location;
    if (!location.startsWith('file://')) {
      const abs = resolve(location);
      if (!existsSync(abs)) {
        throw new Error(`Nucleation module not found at ${abs} (from ${source})`);
      }
      href = pathToFileURL(abs).href;
    }
    const mod = await import(href);
    setNucleationModule(mod);
    return mod;
  }

  const candidates: string[] = [];
  const here = dirname(fileURLToPath(import.meta.url));
  candidates.push(
    resolve(here, 'nucleation/index.bundle.mjs'),
    resolve(here, 'nucleation/index.mjs'),
    resolve(here, '../nucleation/index.bundle.mjs'),
    resolve(here, '../dist/nucleation/index.bundle.mjs'),
  );

  for (const candidate of candidates) {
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

/**
 * Load a flow file (or take an already-loaded flow), resolve `@file` inputs,
 * initialize Nucleation, and execute.
 */
export async function runFlowFile(
  source: string | FlowLike,
  options: RunFlowFileOptions = {},
): Promise<FlowRunResult> {
  let nuc = options.nucleation;
  if (!nuc) {
    const named = Boolean(options.nucleationPath || process.env.NUCLEATION_MODULE);
    try {
      nuc = await ensureNucleationLoaded(options.nucleationPath);
    } catch (err) {
      // Pure-JS flows can run without WASM; `runFlow` reports the load
      // failure if the run then fails. A location the caller named must work.
      if (named) throw err;
    }
  }

  const flow = typeof source === 'string' ? await loadFlowFile(source) : source;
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

/** Reduce a flow-supplied filename to a single safe path segment. */
function safeFileName(name: string, fallback: string): string {
  const last = name.split(/[\\/]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex
  const cleaned = last.replace(/[\u0000-\u001f]/g, '').trim();
  if (cleaned && cleaned !== '.' && cleaned !== '..') return cleaned;
  const fb = (fallback.split(/[\\/]/).pop() ?? '').trim();
  return fb && fb !== '.' && fb !== '..' ? fb : 'output';
}

/** Pick a name not yet in `used` (case-insensitively), suffixing `-2`, `-3`, … */
function uniqueFileName(name: string, used: Set<string>): string {
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  let candidate = name;
  for (let n = 2; used.has(candidate.toLowerCase()); n++) candidate = `${stem}-${n}${ext}`;
  used.add(candidate.toLowerCase());
  return candidate;
}

/**
 * Write one output (`out`, or `-` for stdout) and/or every output (`outDir`)
 * from a FlowRunResult. With several outputs, `out` needs `outputKey`.
 */
export function writeFlowOutputs(
  result: FlowRunResult,
  options: { out?: string; outDir?: string; format?: ExportFormat; outputKey?: string; zip?: boolean },
): WrittenOutput[] {
  const written: WrittenOutput[] = [];

  if (options.out) {
    const keys = Object.keys(result.outputs);
    let key = options.outputKey;
    if (key !== undefined) {
      if (!Object.prototype.hasOwnProperty.call(result.outputs, key)) {
        throw new Error(`Unknown output "${key}". Available outputs: ${keys.join(', ') || '(none)'}`);
      }
    } else if (keys.length === 0) {
      throw new Error('Flow produced no outputs to write');
    } else if (keys.length > 1) {
      throw new Error(
        `Flow produced ${keys.length} outputs (${keys.join(', ')}); choose one with --output-key NAME or write them all with --out-dir`,
      );
    } else {
      key = keys[0];
    }
    const fmt = options.format ?? (options.out === '-' ? undefined : formatFromExtension(options.out));
    const serialized = serializeOutput(result.outputs[key], fmt, key);
    if (options.out === '-') {
      process.stdout.write(serialized.bytes);
    } else {
      const abs = resolve(options.out);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, serialized.bytes);
    }
    written.push({
      key,
      path: options.out,
      format: serialized.format,
      byteLength: serialized.bytes.byteLength,
    });
  }

  if (options.outDir) {
    const dir = resolve(options.outDir);
    mkdirSync(dir, { recursive: true });
    const used = new Set<string>();
    // With --zip, an output section marked "bundle as zip" is written as one
    // archive instead of its individual files.
    const bundles = options.zip ? zipSections(result.flow) : [];
    for (const [key, val] of Object.entries(result.outputs)) {
      const serialized = serializeOutput(val, options.format, key);
      const bundle = bundles.find((b) => b.keys.has(key));
      if (bundle) {
        bundle.entries.push({ name: uniqueFileName(safeFileName(serialized.filename, key), bundle.used), bytes: serialized.bytes });
        continue;
      }
      // Filenames come from the flow, which may be untrusted: keep only the
      // final path segment so nothing can be written outside `dir`.
      const name = uniqueFileName(safeFileName(serialized.filename, key), used);
      const dest = resolve(dir, name);
      if (!dest.startsWith(dir + sep)) {
        throw new Error(`Refusing to write output "${key}" outside ${dir}`);
      }
      writeFileSync(dest, serialized.bytes);
      written.push({
        key,
        path: dest,
        format: serialized.format,
        byteLength: serialized.bytes.byteLength,
      });
    }
    for (const bundle of bundles) {
      if (!bundle.entries.length) continue;
      const bytes = createZipArchive(bundle.entries);
      const name = uniqueFileName(safeFileName(`${bundle.label}.zip`, 'outputs.zip'), used);
      const dest = resolve(dir, name);
      if (!dest.startsWith(dir + sep)) {
        throw new Error(`Refusing to write output group "${bundle.label}" outside ${dir}`);
      }
      writeFileSync(dest, bytes);
      written.push({ key: bundle.label, path: dest, format: 'zip', byteLength: bytes.byteLength });
    }
  }

  return written;
}

interface ZipBundle {
  label: string;
  keys: Set<string>;
  entries: ZipEntryInput[];
  used: Set<string>;
}

/** The flow's output sections that are marked to be bundled as a zip. */
function zipSections(flow: FlowLike): ZipBundle[] {
  let contract;
  try {
    contract = getFlowContract(flow as any);
  } catch {
    return [];
  }
  const bundles: ZipBundle[] = [];
  for (const item of contract.interface.outputs) {
    if ('section' in item && item.section.bundle === 'zip') {
      bundles.push({ label: item.section.label, keys: new Set(item.section.outputs.map((o) => o.name)), entries: [], used: new Set() });
    }
  }
  return bundles;
}
