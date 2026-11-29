/**
 * @flow/runtime — Portable, zero-UI, isomorphic runtime for Flow graphs.
 *
 * Runs Flow v1/v2 `.json` graphs and `.flow` ZIP bundles identically in:
 *   - Browser / Web Workers
 *   - Node.js / Bun
 *   - The standalone `flow-run` and `nucleation flow` CLIs
 *
 * Uses `@flow/core`'s folding compiler (`compileFlow` + `migrateFlowToV2`),
 * Psychoscript bytecode VM + CoW schematic handles (`executeInPsychoscript`),
 * and unified zero-Base64 wire/bundle codecs.
 */

import {
  compileFlow,
  createLogger,
  createZipArchive,
  encodeGridBytes,
  encodePng,
  executeInPsychoscript,
  exportSchematicBytes,
  extractScriptContract,
  extractWireMeta,
  getFlowContract,
  assertFlowFormat,
  blockCatalog,
  validateInputs,
  fieldLabel,
  hashFlowStructure,
  initializeSchematicProvider,
  isSimpleScriptSource,
  loadedNucleationModule,
  packFlowBundle,
  setNucleationModule,
  unpackFlowBundle,
  unpackFlowBundleWithCompiled,
  type CompileProfile,
  type CompiledFlow,
  type ContextProviders,
  type ExportFormat,
  type FlowLike,
  type LogEntry,
  type NodeTraceEntry,
  type PackFlowBundleOptions,
  type PrecompiledFlowArtifact,
  type SchematicExportFormat,
  type ZipEntryInput,
} from '@flow/core';

export {
  compileFlow,
  packFlowBundle,
  unpackFlowBundle,
  unpackFlowBundleWithCompiled,
  exportSchematicBytes,
  setNucleationModule,
  loadedNucleationModule,
  type FlowLike,
  type CompileProfile,
  type CompiledFlow,
  type PackFlowBundleOptions,
  type PrecompiledFlowArtifact,
  type ExportFormat,
  type SchematicExportFormat,
  type NodeTraceEntry,
  type LogEntry,
};

export interface FlowInputPortInfo {
  id: string;
  name: string;
  label: string;
  description?: string;
  type: string;
  defaultValue: unknown;
  required: boolean;
  /** Label of the section the input belongs to, if any. */
  section?: string;
}

export interface FlowOutputPortInfo {
  id: string;
  name: string;
  kind: 'output' | 'export';
  format?: string;
}

export interface FlowAssetInfo {
  id: string;
  label: string;
  kind: string;
  filename?: string;
}

export interface FlowInspection {
  name: string;
  description?: string;
  format: number;
  nodeCount: number;
  edgeCount: number;
  nodeTypes: Record<string, number>;
  inputs: FlowInputPortInfo[];
  outputs: FlowOutputPortInfo[];
  assets: FlowAssetInfo[];
}

export interface RunFlowOptions {
  /** Input overrides keyed by input node name, label, or id. */
  inputs?: Record<string, unknown>;
  /** Reject override keys that match no flow input (default true). */
  strictInputs?: boolean;
  /** Execution timeout in milliseconds (default 30_000). */
  timeout?: number;
  /** Optional abort signal. */
  signal?: AbortSignal;
  /** Record per-node execution trace & timings (default false for peak speed). */
  trace?: boolean;
  /** Compilation profile (`'release'` default when `!trace`, `'interactive'` when tracing). */
  profile?: CompileProfile;
  /** Use embedded AOT `compiled.json` from `.flow` bundles when present (default true). */
  usePrecompiled?: boolean;
  /** Reuse worker-resident per-node memo cache across runs (default true). */
  useNodeCache?: boolean;
  /** Pre-loaded `nucleation` WASM module (optional; auto-loaded if omitted). */
  nucleation?: unknown;
  /** Additional host context providers. */
  providers?: ContextProviders;
  /** Optional log sink. */
  onLog?: (entry: LogEntry) => void;
  /** Optional progress sink. */
  onProgress?: (progress: { percent: number; message?: string }) => void;
}

export interface SerializedOutput {
  bytes: Uint8Array;
  filename: string;
  format: string;
  mimeType: string;
}

export interface FlowRunStats {
  compileMs: number;
  runMs: number;
  totalMs: number;
  nodeCount: number;
  hash: string;
  /** True when execution used an AOT pre-compiled `.flow` artifact (0ms graph fold/sucrase). */
  aotHit: boolean;
  /** Number of unreachable/dead nodes eliminated by release-profile DCE. */
  prunedNodes: number;
}

export interface FlowRunResult {
  flow: FlowLike;
  outputs: Record<string, unknown>;
  primaryKey: string | null;
  primaryOutput: unknown;
  trace?: Record<string, NodeTraceEntry>;
  logs: LogEntry[];
  stats: FlowRunStats;
}

const SCHEMATIC_FORMATS = new Set<string>(['schem', 'litematic', 'mcstructure', 'snapshot']);
const TEXT_FORMATS = new Set<string>(['txt', 'mcfunction', 'json']);

/** Returns true if `bytes` starts with the PKZIP local file header (`PK\x03\x04`). */
export function isFlowZipBytes(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    bytes[2] === 0x03 &&
    bytes[3] === 0x04
  );
}

/** Non-mutating WeakMap associating unpacked `.flow` objects with their embedded AOT artifact. */
const precompiledByFlow = new WeakMap<object, PrecompiledFlowArtifact>();

/** Return any embedded AOT pre-compiled artifact associated with a parsed Flow object. */
export function getPrecompiledArtifact(flow: FlowLike): PrecompiledFlowArtifact | null {
  return precompiledByFlow.get(flow) ?? null;
}

/**
 * Parse any Flow input (`.flow` ZIP bytes, UTF-8 JSON bytes/string, or Flow object)
 * Only format 3 documents are accepted.
 */
export function parseFlowInput(source: FlowLike | string | Uint8Array): FlowLike {
  let raw: unknown;
  let precompiled: PrecompiledFlowArtifact | null = null;
  if (source instanceof Uint8Array) {
    if (isFlowZipBytes(source)) {
      const unpacked = unpackFlowBundleWithCompiled(source);
      raw = unpacked.flow;
      precompiled = unpacked.precompiled;
    } else {
      const text = new TextDecoder().decode(source);
      raw = JSON.parse(text);
    }
  } else if (typeof source === 'string') {
    raw = JSON.parse(source);
  } else {
    raw = source;
    precompiled = precompiledByFlow.get(source as object) ?? null;
  }

  if (!raw || typeof raw !== 'object' || !Array.isArray((raw as FlowLike).nodes)) {
    throw new Error('Invalid flow document: expected an object with a `nodes` array');
  }
  assertFlowFormat(raw);
  const migrated = {
    ...(raw as Record<string, unknown>),
    nodes: (raw as FlowLike).nodes,
    edges: Array.isArray((raw as FlowLike).edges) ? (raw as FlowLike).edges : [],
  } as FlowLike & { metadata?: Record<string, unknown> };
  // Auto-derive missing contracts for hand-authored SimpleScript code/script
  // nodes so CLI/headless callers don't need the editor to pre-parse them.
  for (const node of migrated.nodes) {
    if (
      (node.type === 'code' || node.type === 'script') &&
      typeof node.data?.code === 'string' &&
      !node.data.contract &&
      isSimpleScriptSource(node.data.code)
    ) {
      try {
        const extracted = extractScriptContract(node.data.code);
        node.data = { ...node.data, contract: extracted.contract };
      } catch {
        // Let compileFlow surface any detailed syntax/contract error downstream.
      }
    }
  }
  if (precompiled) {
    precompiledByFlow.set(migrated, precompiled);
  }
  return migrated;
}

/** Inspect a Flow graph or `.flow` bundle without executing it. */
export function inspectFlow(source: FlowLike | string | Uint8Array): FlowInspection {
  const flow = parseFlowInput(source) as FlowLike & {
    name?: string;
    description?: string;
    metadata?: { name?: string; description?: string; schemaVersion?: number };
  };

  const nodeTypes: Record<string, number> = {};
  const outputs: FlowOutputPortInfo[] = [];
  const assets: FlowAssetInfo[] = [];

  for (const node of flow.nodes) {
    nodeTypes[node.type] = (nodeTypes[node.type] ?? 0) + 1;
    if (node.type === 'output') {
      outputs.push({
        id: node.id,
        name: String(node.data?.label || node.data?.name || node.id),
        kind: 'output',
        format: typeof node.data?.format === 'string' ? node.data.format : undefined,
      });
    } else if (node.type === 'export') {
      outputs.push({
        id: node.id,
        name: String(node.data?.filename || node.data?.label || node.id),
        kind: 'export',
        format: typeof node.data?.format === 'string' ? node.data.format : 'schem',
      });
    } else if (node.type === 'asset') {
      assets.push({
        id: node.id,
        label: String(node.data?.label || node.id),
        kind: String(node.data?.kind || 'bytes'),
        filename: typeof node.data?.filename === 'string' ? node.data.filename : undefined,
      });
    }
  }

  const contract = getFlowContract(flow as any);
  const sectionLabels = new Map<string, string>();
  for (const item of contract.interface.inputs) if ('section' in item) sectionLabels.set(item.section.id, item.section.label);
  const inputs: FlowInputPortInfo[] = contract.fields.map((f) => ({
    id: f.nodeId,
    name: f.name,
    label: fieldLabel(f.field),
    ...(f.field.description ? { description: f.field.description } : {}),
    type: String(f.type.kind),
    defaultValue: f.default,
    required: Boolean(f.field.required),
    ...(f.section ? { section: sectionLabels.get(f.section) } : {}),
  }));

  return {
    name: flow.metadata?.name || flow.name || 'Untitled Flow',
    description: flow.metadata?.description || flow.description,
    format: (flow as { format?: number }).format ?? 3,
    nodeCount: flow.nodes.length,
    edgeCount: flow.edges.length,
    nodeTypes,
    inputs,
    outputs,
    assets,
  };
}

const SCHEMATIC_EXTENSIONS = new Set(['.schem', '.schematic', '.litematic', '.mcstructure', '.nbt', '.snapshot']);

function isSchematicFilename(filename?: string): boolean {
  if (!filename) return false;
  const dot = filename.lastIndexOf('.');
  return dot >= 0 && SCHEMATIC_EXTENSIONS.has(filename.slice(dot).toLowerCase());
}

// Only 'litematic' needs its own label: core loads every other schematic
// format through `Schematic.fromData`, which sniffs the bytes itself.
function detectSchematicFormatFromFilename(filename?: string): 'schem' | 'litematic' {
  if (filename && filename.toLowerCase().endsWith('.litematic')) return 'litematic';
  return 'schem';
}

function normalizeOverrideValue(value: unknown, inputType?: string): unknown {
  if (value instanceof Uint8Array && inputType === 'schematic') {
    return { format: 'schem', data: value };
  }
  if (
    value &&
    typeof value === 'object' &&
    'data' in value &&
    (value as { data: unknown }).data instanceof Uint8Array
  ) {
    const rec = value as { data: Uint8Array; filename?: string; format?: string };
    if (!rec.format && (inputType === 'schematic' || isSchematicFilename(rec.filename))) {
      return {
        format: detectSchematicFormatFromFilename(rec.filename),
        data: rec.data,
        filename: rec.filename,
      };
    }
  }
  return value;
}

/**
 * Compile and execute a Flow graph (`.flow` ZIP, JSON string, or Flow object)
 * in a confined Psychoscript VM backed by Nucleation WASM.
 */
export async function runFlow(
  source: FlowLike | string | Uint8Array,
  options: RunFlowOptions = {},
): Promise<FlowRunResult> {
  const t0 = performance.now();

  // Pure-JS flows can run without Nucleation, so a failed load is only
  // reported if the run itself then fails.
  let nucleationLoadError: unknown;
  if (options.nucleation) {
    if (options.nucleation !== loadedNucleationModule()) {
      setNucleationModule(options.nucleation as any);
    }
  } else if (!loadedNucleationModule()) {
    try {
      await initializeSchematicProvider();
    } catch (err) {
      nucleationLoadError = err;
    }
  }

  const flow = parseFlowInput(source);
  const wantTrace = options.trace ?? false;
  const profile: CompileProfile = options.profile ?? (wantTrace ? 'interactive' : 'release');
  const aotCandidate =
    !wantTrace && options.usePrecompiled !== false ? precompiledByFlow.get(flow) ?? null : null;
  const aotHit = Boolean(
    aotCandidate &&
      aotCandidate.profile === profile &&
      aotCandidate.structureHash === hashFlowStructure(flow),
  );

  let functionCode: string;
  let defaultInputs: Record<string, unknown>;
  let flowHash: string;
  let prunedNodes: number;

  if (aotHit && aotCandidate) {
    functionCode = aotCandidate.functionCode;
    defaultInputs = aotCandidate.inputs;
    flowHash = aotCandidate.structureHash;
    prunedNodes = aotCandidate.prunedNodes ?? 0;
  } else {
    const compiled = compileFlow(flow, { trace: wantTrace, profile });
    functionCode = compiled.functionCode;
    defaultInputs = compiled.inputs;
    flowHash = compiled.hash;
    prunedNodes = compiled.prunedNodes;
  }
  const tCompile = performance.now();

  // Merge flow defaults with caller overrides (matching by contract name, label, or node id).
  const mergedInputs: Record<string, unknown> = { ...defaultInputs };
  const inputContract = getFlowContract(flow as any).fields;
  const byName = new Map(inputContract.map((f) => [f.name, f]));
  const byId = new Map(inputContract.map((f) => [f.nodeId, f]));
  // A label only identifies an input when exactly one input carries it.
  const byLabel = new Map<string, (typeof inputContract)[number] | null>();
  for (const f of inputContract) {
    for (const label of new Set([f.field.label])) {
      if (typeof label !== 'string' || !label) continue;
      byLabel.set(label, byLabel.has(label) ? null : f);
    }
  }

  if (options.inputs) {
    for (const [key, rawVal] of Object.entries(options.inputs)) {
      const field = byName.get(key) ?? byId.get(key) ?? byLabel.get(key) ?? undefined;
      if (
        !field &&
        (options.strictInputs ?? true) &&
        !Object.prototype.hasOwnProperty.call(defaultInputs, key)
      ) {
        const known = [...byName.keys()].join(', ') || '(none)';
        throw new Error(`Unknown input "${key}". Available inputs: ${known}`);
      }
      const targetKey = field ? field.name : key;
      mergedInputs[targetKey] = normalizeOverrideValue(rawVal, field?.type?.kind);
    }
  }

  // Enforce the contract on what will actually run: ranges, choices, required
  // fields, and (when Nucleation is loaded) block ids and palette presets
  // against its block table.
  let catalog;
  try {
    const nuc = loadedNucleationModule();
    catalog = nuc ? blockCatalog(nuc) : undefined;
  } catch {
    catalog = undefined;
  }
  const contractValues = Object.fromEntries(Object.entries(mergedInputs).filter(([key]) => byName.has(key)));
  Object.assign(mergedInputs, validateInputs(flow as any, contractValues, { catalog }));

  const logs: LogEntry[] = [];
  const logger = createLogger((entry) => {
    logs.push(entry);
    options.onLog?.(entry);
  });

  const providers: ContextProviders = {
    logger,
    ...(options.onProgress
      ? {
          progress: {
            report: (percent: number, message?: string) => options.onProgress?.({ percent, message }),
          },
        }
      : {}),
    ...(options.providers ?? {}),
  };

  let rawResult: unknown;
  try {
    rawResult = await executeInPsychoscript(functionCode, mergedInputs, providers, {
      timeout: options.timeout ?? 30_000,
      signal: options.signal,
      useNodeCache: options.useNodeCache ?? true,
    });
  } catch (err) {
    if (nucleationLoadError === undefined) throw err;
    const describe = (e: unknown) => (e instanceof Error ? e.message : String(e));
    throw new Error(
      `${describe(err)}\nNote: the Nucleation WASM module failed to load (${describe(nucleationLoadError)}), so flows that use schematics cannot run.`,
      { cause: err },
    );
  }
  const tRun = performance.now();

  let outputs: Record<string, unknown>;
  let trace: Record<string, NodeTraceEntry> | undefined;

  if (
    options.trace &&
    rawResult &&
    typeof rawResult === 'object' &&
    '__outputs' in (rawResult as Record<string, unknown>)
  ) {
    const traced = rawResult as { __outputs: Record<string, unknown>; __trace?: Record<string, NodeTraceEntry> };
    outputs = traced.__outputs ?? {};
    trace = traced.__trace;
  } else if (rawResult && typeof rawResult === 'object' && !Array.isArray(rawResult)) {
    outputs = rawResult as Record<string, unknown>;
  } else {
    outputs = { output: rawResult };
  }

  const outputKeys = Object.keys(outputs);
  const primaryKey = outputKeys.length > 0 ? outputKeys[0] : null;
  const primaryOutput = primaryKey !== null ? outputs[primaryKey] : undefined;

  return {
    flow,
    outputs,
    primaryKey,
    primaryOutput,
    trace,
    logs,
    stats: {
      compileMs: Math.round((tCompile - t0) * 100) / 100,
      runMs: Math.round((tRun - tCompile) * 100) / 100,
      totalMs: Math.round((tRun - t0) * 100) / 100,
      nodeCount: flow.nodes.length,
      hash: flowHash,
      aotHit,
      prunedNodes,
    },
  };
}

function isExportEnvelope(
  value: unknown,
): value is { data: Uint8Array; filename?: string; format?: string } {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    (value as { data?: unknown }).data instanceof Uint8Array &&
    ('format' in (value as object) || 'filename' in (value as object))
  );
}

function isRgbaImage(value: unknown): value is { width: number; height: number; data: Uint8Array | Uint8ClampedArray } {
  if (!value || typeof value !== 'object') return false;
  const v = value as { width?: unknown; height?: unknown; data?: unknown };
  return (
    typeof v.width === 'number' &&
    typeof v.height === 'number' &&
    (v.data instanceof Uint8Array || v.data instanceof Uint8ClampedArray) &&
    v.data.byteLength === v.width * v.height * 4
  );
}

function isNativeSchematicLike(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const raw = (value as { native?: unknown }).native ?? value;
  const obj = raw as Record<string, unknown>;
  return (
    typeof obj.toSchematicBytes === 'function' ||
    typeof obj.toLitematicBytes === 'function' ||
    typeof obj.toSchematic === 'function' ||
    typeof obj.getBlock === 'function'
  );
}

function isGrid2DLike(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  return typeof obj.width === 'number' && typeof obj.height === 'number' && typeof obj.palette === 'function';
}

function mimeForFormat(format: string): string {
  switch (format) {
    case 'png':
      return 'image/png';
    case 'json':
      return 'application/json';
    case 'txt':
    case 'mcfunction':
      return 'text/plain';
    case 'zip':
      return 'application/zip';
    default:
      return 'application/octet-stream';
  }
}

/**
 * Serialize any Flow output value (native Schematic, Grid2D, RGBA Image, Export envelope,
 * Uint8Array, string, JSON object, or multi-file map) to bytes + filename.
 */
export function serializeOutput(
  value: unknown,
  format?: ExportFormat | 'ngrd' | 'bin',
  baseName = 'output',
): SerializedOutput {
  const safeBase = baseName.replace(/\.[^.]+$/, '') || 'output';
  // A requested format the value cannot be encoded as is an error: writing
  // some other encoding under that name produces a corrupt file.
  const reject = (what: string, supported: string): never => {
    throw new Error(`Cannot write ${what} output "${safeBase}" as .${format} (supported: ${supported})`);
  };

  // Native Schematic (or SchematicWrapper)
  if (isNativeSchematicLike(value)) {
    if (format && !SCHEMATIC_FORMATS.has(format)) reject('schematic', [...SCHEMATIC_FORMATS].join(', '));
    const raw = (value as { native?: unknown }).native ?? value;
    const fmt = (format ?? 'schem') as SchematicExportFormat;
    const bytes = exportSchematicBytes(raw, fmt);
    return { bytes, filename: `${safeBase}.${fmt}`, format: fmt, mimeType: mimeForFormat(fmt) };
  }

  // Native Grid2D
  if (isGrid2DLike(value)) {
    if (format && format !== 'ngrd' && format !== 'bin') reject('grid', 'ngrd');
    const bytes = encodeGridBytes(value as any);
    return { bytes, filename: `${safeBase}.ngrd`, format: 'ngrd', mimeType: 'application/octet-stream' };
  }

  // RGBA image object. Checked before the export envelope because image
  // assets carry `format: 'rgba'` and would otherwise be written as raw pixels.
  if (isRgbaImage(value)) {
    if (format && format !== 'png') reject('image', 'png');
    const rgba =
      value.data instanceof Uint8Array
        ? value.data
        : new Uint8Array(value.data.buffer, value.data.byteOffset, value.data.byteLength);
    const bytes = encodePng(value.width, value.height, rgba);
    return { bytes, filename: `${safeBase}.png`, format: 'png', mimeType: 'image/png' };
  }

  // Already encoded by an `export` node
  if (isExportEnvelope(value)) {
    if (format && value.format && format !== value.format) {
      throw new Error(
        `Output "${safeBase}" is already encoded as .${value.format} and cannot be written as .${format}; ` +
          `write it as .${value.format} or change the export node's format`,
      );
    }
    const fmt = value.format || format || 'bin';
    const filename = value.filename || `${safeBase}.${fmt}`;
    return { bytes: value.data, filename, format: fmt, mimeType: mimeForFormat(fmt) };
  }

  // Raw bytes
  if (value instanceof Uint8Array) {
    const fmt = format || 'bin';
    return { bytes: value, filename: `${safeBase}.${fmt}`, format: fmt, mimeType: mimeForFormat(fmt) };
  }

  // Multi-file zip map
  if (format === 'zip' && value && typeof value === 'object' && !Array.isArray(value)) {
    const entries: ZipEntryInput[] = [];
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const encoded = serializeOutput(v, undefined, k);
      entries.push({ name: k.includes('.') ? k : encoded.filename, bytes: encoded.bytes });
    }
    const bytes = createZipArchive(entries);
    return { bytes, filename: `${safeBase}.zip`, format: 'zip', mimeType: 'application/zip' };
  }

  // String
  if (typeof value === 'string') {
    if (format && !TEXT_FORMATS.has(format)) reject('text', [...TEXT_FORMATS].join(', '));
    const fmt = format || 'txt';
    return {
      bytes: new TextEncoder().encode(value),
      filename: `${safeBase}.${fmt}`,
      format: fmt,
      mimeType: mimeForFormat(fmt),
    };
  }

  // Fallback JSON
  if (format && format !== 'json' && format !== 'txt') reject('JSON value', 'json, txt');
  const fmt = format || 'json';
  const jsonText = JSON.stringify(value, (_k, v) => (v instanceof Uint8Array ? `<Uint8Array ${v.byteLength}B>` : v), 2);
  return {
    bytes: new TextEncoder().encode(jsonText + '\n'),
    filename: `${safeBase}.${fmt}`,
    format: fmt,
    mimeType: mimeForFormat(fmt),
  };
}

/** Produce a lightweight JSON-safe summary of all outputs (no huge buffers). */
export function summarizeOutputs(outputs: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(outputs)) {
    if (isExportEnvelope(v)) {
      out[k] = {
        kind: 'file',
        filename: v.filename,
        format: v.format,
        byteLength: v.data.byteLength,
      };
    } else if (isNativeSchematicLike(v) || isGrid2DLike(v) || isRgbaImage(v) || v instanceof Uint8Array) {
      out[k] = extractWireMeta(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}
