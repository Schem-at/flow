/**
 * Unified Server Flow Executor — single modern execution core for all server
 * API routes (`/api/v1/*`, `/api/execute/*`, `/api/tool-jobs/*`).
 *
 * Runs inside a killable Bun execution Worker (never on the main HTTP thread)
 * and uses the Format-3 + Psychoscript + Release-profile AOT pipeline:
 *   1. Format-3 validation (`assertFlowFormat`) + `.flow` ZIP / AOT `compiled.json` unpacking
 *   2. Release-profile compilation (`profile: 'release'`, DCE, const folding) cached by structure hash
 *   3. Contract-driven input normalization (JSON, base64, multipart `Uint8Array`) + `validateInputs`
 *      against Nucleation's live `blockCatalog`
 *   4. Direct `executeInPsychoscript(compiled.functionCode, ...)` (zero double-sucrase pass)
 *   5. Unified multi-type output & artifact serialization (schematics, PNG images, NGRD grids,
 *      export envelopes, output-section ZIP bundles, text/mcfunction, JSON)
 */

import sharp from 'sharp';
import {
  assertFlowFormat,
  blockCatalog,
  compileFlow,
  createDefaultRegistry,
  createLogger,
  createZipArchive,
  encodeGridBytes,
  encodePng,
  executeInPsychoscript,
  exportSchematicBytes,
  extractScriptContract,
  extractWireMeta,
  getFlowContract,
  hashFlowStructure,
  isFieldNode,
  isSimpleScriptSource,
  loadedNucleationModule,
  normalizeInterface,
  toolOutputPorts,
  unpackFlowBundleWithCompiled,
  validateInputs,
  type CompileProfile,
  type FlowData,
  type FlowLike,
  type NodeTraceEntry,
  type PrecompiledFlowArtifact,
  type SchematicExportFormat,
  type ToolOutputPort,
  type ZipEntryInput,
} from '@flow/core';
import type { SkinProfiles } from './skinPrefetch.js';

export const DEFAULT_MAX_OUTPUT_BYTES = 20 * 1024 * 1024;

export type ApiArtifactType = 'schematic' | 'image' | 'data' | 'file';

export interface SerializedApiArtifact {
  name: string;
  type: ApiArtifactType;
  format: string;
  filename: string;
  mimeType: string;
  size: number;
  base64: string;
}

export interface FlowExecutionStats {
  compileMs: number;
  runMs: number;
  totalMs: number;
  nodeCount: number;
  hash: string;
  profile: CompileProfile;
  aotHit: boolean;
  prunedNodes: number;
}

export interface FlowTraceNodeResult {
  nodeId: string;
  status: 'completed' | 'failed' | 'skipped';
  executionTimeMs?: number;
  output?: unknown;
  error?: { code: string; message: string; nodeId?: string };
}

export interface FlowExecutionLog {
  timestamp: number;
  level: 'debug' | 'info' | 'warn' | 'error';
  message: string;
}

export interface ExecuteFlowCoreRequest {
  /** Format-3 Flow JSON object, JSON string, or `.flow` ZIP `Uint8Array`. */
  flow: FlowLike | string | Uint8Array;
  /** Input overrides keyed by field name, node id, or unique label. */
  inputs?: Record<string, unknown>;
  /** Execution timeout in ms (default 60_000). */
  timeout?: number;
  /** Reject unknown input keys (default true). */
  strictInputs?: boolean;
  /** Record per-node trace & timings (default false for peak speed). */
  trace?: boolean;
  /** Explicit compile profile override (`release` when !trace, `interactive` when trace). */
  profile?: CompileProfile;
  /** Override schematic export format (`schem` | `litematic` | `mcstructure` | `snapshot`). */
  outputFormat?: SchematicExportFormat;
  /** Max total serialized artifact bytes (default 20 MB; null disables). */
  maxOutputBytes?: number | null;
  /** Skin profiles prefetched on the trusted host before entering sandbox. */
  skinProfiles?: SkinProfiles;
  /** Optional progress callback (0..1 fraction + message). */
  onProgress?: (fraction: number, message?: string) => void;
  /** Optional log callback. */
  onLog?: (entry: FlowExecutionLog) => void;
}

export interface ExecuteFlowCoreResult {
  flowId: string;
  flowName: string;
  outputs: Record<string, unknown>;
  artifacts: SerializedApiArtifact[];
  logs: FlowExecutionLog[];
  nodeResults?: Record<string, FlowTraceNodeResult>;
  stats: FlowExecutionStats;
  /** Raw unserialized outputs (only populated when `returnRawOutputs` is requested internally). */
  rawOutputs?: Record<string, unknown>;
  /** Validated input values used during execution. */
  validatedInputs: Record<string, unknown>;
}

export type ExecutionErrorCode =
  | 'INVALID_FLOW_FORMAT'
  | 'INVALID_INPUT'
  | 'COMPILE_ERROR'
  | 'EXECUTION_FAILED'
  | 'EXECUTION_TIMEOUT'
  | 'OUTPUT_TOO_LARGE';

export class FlowExecutionError extends Error {
  constructor(
    public readonly code: ExecutionErrorCode,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'FlowExecutionError';
  }
}

// ============================================================================
// Worker-resident caches (immutable compiled code & stateless registry)
// ============================================================================

const sharedRegistry = createDefaultRegistry();

interface CachedCompilation {
  functionCode: string;
  inputs: Record<string, unknown>;
  hash: string;
  nodeOrder: string[];
  prunedNodes: number;
  profile: CompileProfile;
}

const MAX_COMPILED_CACHE = 64;
const compiledCache = new Map<string, CachedCompilation>();
const precompiledByFlow = new WeakMap<object, PrecompiledFlowArtifact>();

export function isFlowZipBytes(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    bytes[2] === 0x03 &&
    bytes[3] === 0x04
  );
}

/**
 * Parse a Format-3 Flow JSON object, JSON string, or `.flow` ZIP bundle.
 * Strictly enforces `format === 3` and attaches any embedded AOT artifact.
 */
export function parseServerFlow(source: FlowLike | string | Uint8Array): FlowData {
  let raw: unknown;
  let precompiled: PrecompiledFlowArtifact | null = null;

  if (source instanceof Uint8Array) {
    if (isFlowZipBytes(source)) {
      try {
        const unpacked = unpackFlowBundleWithCompiled(source);
        raw = unpacked.flow;
        precompiled = unpacked.precompiled;
      } catch (err) {
        throw new FlowExecutionError(
          'INVALID_FLOW_FORMAT',
          `Invalid .flow bundle: ${(err as Error).message}`,
        );
      }
    } else {
      try {
        raw = JSON.parse(new TextDecoder().decode(source));
      } catch (err) {
        throw new FlowExecutionError(
          'INVALID_FLOW_FORMAT',
          `Invalid flow JSON: ${(err as Error).message}`,
        );
      }
    }
  } else if (typeof source === 'string') {
    try {
      raw = JSON.parse(source);
    } catch (err) {
      throw new FlowExecutionError(
        'INVALID_FLOW_FORMAT',
        `Invalid flow JSON: ${(err as Error).message}`,
      );
    }
  } else {
    raw = source;
    if (source && typeof source === 'object') {
      precompiled = precompiledByFlow.get(source as object) ?? null;
    }
  }

  if (!raw || typeof raw !== 'object' || !Array.isArray((raw as FlowLike).nodes)) {
    throw new FlowExecutionError(
      'INVALID_FLOW_FORMAT',
      'Invalid flow document: expected an object with a `nodes` array.',
    );
  }

  try {
    assertFlowFormat(raw);
  } catch (err) {
    throw new FlowExecutionError('INVALID_FLOW_FORMAT', (err as Error).message);
  }

  const flow = {
    ...(raw as Record<string, unknown>),
    nodes: (raw as FlowLike).nodes.map((node) => {
      if (
        (node.type === 'code' || node.type === 'script') &&
        typeof node.data?.code === 'string' &&
        !node.data.contract &&
        isSimpleScriptSource(node.data.code)
      ) {
        try {
          const extracted = extractScriptContract(node.data.code);
          return { ...node, data: { ...node.data, contract: extracted.contract } };
        } catch {
          return node;
        }
      }
      return node;
    }),
    edges: Array.isArray((raw as FlowLike).edges) ? (raw as FlowLike).edges : [],
  } as FlowData;

  if (precompiled) {
    precompiledByFlow.set(flow, precompiled);
  }
  return flow;
}

function compileServerFlow(
  flow: FlowLike,
  profile: CompileProfile,
  trace: boolean,
): CachedCompilation & { aotHit: boolean; compileMs: number } {
  const t0 = performance.now();
  const structureHash = hashFlowStructure(flow);

  // 1. Embedded AOT artifact from a `.flow` bundle (0ms graph fold/sucrase)
  if (!trace) {
    const aot = precompiledByFlow.get(flow as object);
    if (aot && aot.profile === profile && aot.structureHash === structureHash) {
      return {
        functionCode: aot.functionCode,
        inputs: aot.inputs,
        hash: aot.structureHash,
        nodeOrder: aot.nodeOrder,
        prunedNodes: aot.prunedNodes ?? 0,
        profile,
        aotHit: true,
        compileMs: Math.round((performance.now() - t0) * 100) / 100,
      };
    }
  }

  // 2. Worker-resident compiled LRU cache
  const cacheKey = `${structureHash}:${profile}:${trace ? 1 : 0}`;
  const hit = compiledCache.get(cacheKey);
  if (hit) {
    compiledCache.delete(cacheKey);
    compiledCache.set(cacheKey, hit);
    return {
      ...hit,
      aotHit: false,
      compileMs: Math.round((performance.now() - t0) * 100) / 100,
    };
  }

  // 3. Compile fresh
  try {
    const compiled = compileFlow(flow, { profile, trace });
    const entry: CachedCompilation = {
      functionCode: compiled.functionCode,
      inputs: compiled.inputs,
      hash: compiled.hash,
      nodeOrder: compiled.nodeOrder,
      prunedNodes: compiled.prunedNodes,
      profile,
    };
    compiledCache.set(cacheKey, entry);
    if (compiledCache.size > MAX_COMPILED_CACHE) {
      const oldest = compiledCache.keys().next().value;
      if (oldest !== undefined) compiledCache.delete(oldest);
    }
    return {
      ...entry,
      aotHit: false,
      compileMs: Math.round((performance.now() - t0) * 100) / 100,
    };
  } catch (err) {
    throw new FlowExecutionError(
      'COMPILE_ERROR',
      `Failed to compile flow: ${(err as Error).message}`,
    );
  }
}

// ============================================================================
// Input Normalization & Format-3 Validation
// ============================================================================

const SCHEMATIC_EXTENSIONS = new Set([
  '.schem',
  '.schematic',
  '.litematic',
  '.mcstructure',
  '.nbt',
  '.snapshot',
]);

function isSchematicFilename(filename?: string): boolean {
  if (!filename) return false;
  const dot = filename.lastIndexOf('.');
  return dot >= 0 && SCHEMATIC_EXTENSIONS.has(filename.slice(dot).toLowerCase());
}

function detectFormatFromFilename(filename?: string, fallback?: string): string | undefined {
  if (!filename) return fallback;
  const dot = filename.lastIndexOf('.');
  if (dot < 0 || dot === filename.length - 1) return fallback;
  return filename.slice(dot + 1).toLowerCase();
}

export function toBytes(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (value && typeof value === 'object') {
    const keys = Object.keys(value);
    if (keys.length && keys.every((k, i) => k === String(i))) {
      const vals = Object.values(value as Record<string, unknown>);
      if (vals.every((v) => typeof v === 'number')) {
        return Uint8Array.from(vals as number[]);
      }
    }
  }
  return null;
}

function normalizeFileInputValue(value: unknown, kind: string): unknown {
  const isFileKind = kind === 'file' || kind === 'schematic' || kind === 'image';
  if (!isFileKind) return value;

  // Raw base64 string (e.g., from OpenAPI `type: string, format: byte` callers)
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return value;
    const dataUrlMatch = /^data:([^;,]+)?;base64,(.+)$/i.exec(trimmed);
    const base64 = dataUrlMatch ? dataUrlMatch[2]! : trimmed;
    const mime = dataUrlMatch?.[1]?.toLowerCase();
    const format =
      kind === 'schematic'
        ? 'schem'
        : mime === 'image/png'
          ? 'png'
          : mime === 'image/jpeg'
            ? 'jpg'
            : mime === 'image/webp'
              ? 'webp'
              : kind === 'image'
                ? 'png'
                : undefined;
    const bytes = new Uint8Array(Buffer.from(base64, 'base64'));
    return {
      ...(format ? { format } : {}),
      data: bytes,
      base64,
      metadata: { fileSize: bytes.byteLength },
    };
  }

  // Raw Uint8Array (e.g., from multipart/form-data upload)
  const rawBytes = toBytes(value);
  if (rawBytes) {
    const format = kind === 'schematic' ? 'schem' : kind === 'image' ? 'png' : undefined;
    return {
      ...(format ? { format } : {}),
      data: rawBytes,
      metadata: { fileSize: rawBytes.byteLength },
    };
  }

  // File object ({ base64 | data, format?, filename?, metadata? })
  if (value && typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    const filename =
      typeof rec.filename === 'string'
        ? rec.filename
        : typeof (rec.metadata as { name?: unknown } | undefined)?.name === 'string'
          ? ((rec.metadata as { name: string }).name)
          : undefined;
    const existingBytes = toBytes(rec.data);
    if (existingBytes) {
      const format =
        typeof rec.format === 'string' && rec.format
          ? rec.format.toLowerCase().replace(/^\./, '')
          : kind === 'schematic' || isSchematicFilename(filename)
            ? detectFormatFromFilename(filename, 'schem')
            : detectFormatFromFilename(filename, kind === 'image' ? 'png' : undefined);
      return {
        ...rec,
        ...(format ? { format } : {}),
        data: existingBytes,
        ...(filename ? { filename } : {}),
      };
    }
    if (typeof rec.base64 === 'string') {
      const format =
        typeof rec.format === 'string' && rec.format
          ? rec.format.toLowerCase().replace(/^\./, '')
          : kind === 'schematic' || isSchematicFilename(filename)
            ? detectFormatFromFilename(filename, 'schem')
            : detectFormatFromFilename(filename, kind === 'image' ? 'png' : undefined);
      return {
        ...rec,
        ...(format ? { format } : {}),
        ...(filename ? { filename } : {}),
      };
    }
  }

  return value;
}

/**
 * Resolve input overrides (by field name, node id, or unique label) and
 * validate against the Flow Format-3 contract + Nucleation block catalog.
 */
export function resolveAndValidateFlowInputs(
  flow: FlowData,
  defaultInputs: Record<string, unknown>,
  rawInputs: Record<string, unknown> | undefined,
  options: { strictInputs?: boolean } = {},
): Record<string, unknown> {
  const contract = getFlowContract(flow as any);
  const fields = contract.fields;
  const byName = new Map(fields.map((f) => [f.name, f]));
  const byId = new Map(fields.map((f) => [f.nodeId, f]));
  const byLabel = new Map<string, (typeof fields)[number] | null>();
  for (const f of fields) {
    const lbl = f.field.label;
    if (typeof lbl !== 'string' || !lbl) continue;
    byLabel.set(lbl, byLabel.has(lbl) ? null : f);
  }

  // Constant input nodes keep their baked values and cannot be overridden.
  const constantNames = new Set(
    flow.nodes
      .filter((n) => isFieldNode(n) && Boolean((n.data as { isConstant?: boolean })?.isConstant))
      .map((n) => ((n.data as { field?: { name?: string } })?.field?.name) ?? n.id),
  );

  const merged: Record<string, unknown> = { ...defaultInputs };

  if (rawInputs) {
    for (const [key, rawVal] of Object.entries(rawInputs)) {
      if (constantNames.has(key)) continue;
      const field = byName.get(key) ?? byId.get(key) ?? byLabel.get(key) ?? undefined;
      if (
        !field &&
        (options.strictInputs ?? true) &&
        !Object.prototype.hasOwnProperty.call(defaultInputs, key)
      ) {
        const known = [...byName.keys()].join(', ') || '(none)';
        throw new FlowExecutionError(
          'INVALID_INPUT',
          `Unknown input "${key}". Available inputs: ${known}`,
          { field: key, available: [...byName.keys()] },
        );
      }
      const targetKey = field ? field.name : key;
      merged[targetKey] = field ? normalizeFileInputValue(rawVal, field.type.kind) : rawVal;
    }
  }

  let catalog;
  try {
    const nuc = loadedNucleationModule();
    catalog = nuc ? blockCatalog(nuc) : undefined;
  } catch {
    catalog = undefined;
  }

  const contractValues = Object.fromEntries(
    Object.entries(merged).filter(([k]) => byName.has(k)),
  );
  try {
    const validated = validateInputs(flow as any, contractValues, { catalog });
    Object.assign(merged, validated);
  } catch (err) {
    throw new FlowExecutionError('INVALID_INPUT', (err as Error).message);
  }

  return merged;
}

// ============================================================================
// Unified Context Creation
// ============================================================================

async function decodeImageWithSharp(bytes: Uint8Array, width?: number) {
  const image = sharp(bytes, { limitInputPixels: 67_108_864 });
  const meta = await image.metadata();
  if (
    !['png', 'jpeg', 'webp'].includes(meta.format ?? '') ||
    !meta.width ||
    !meta.height
  ) {
    throw new Error('Unsupported image format (expected PNG, JPEG, or WebP).');
  }
  const w = width ?? meta.width;
  const h = Math.max(1, Math.round((w * meta.height) / meta.width));
  if (w * h > 262_144) {
    throw new Error('The image is too tall at this width. Reduce the width or crop it.');
  }
  const result = await image
    .resize(w, h, { fit: 'fill' })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return {
    width: result.info.width,
    height: result.info.height,
    data: new Uint8Array(result.data),
  };
}

export async function createServerExecutionContext(options: {
  skinProfiles?: SkinProfiles;
  onLog?: (entry: FlowExecutionLog) => void;
  onProgress?: (percent: number, message?: string) => void;
}) {
  const logger = createLogger((entry) => {
    options.onLog?.({
      timestamp: Date.now(),
      level: entry.level,
      message: entry.message,
    });
  });

  const context = await sharedRegistry.createContext({
    kind: 'node',
    skinProfiles: options.skinProfiles,
    progressCallback: (message, percent) => {
      if (typeof percent === 'number' && Number.isFinite(percent)) {
        options.onProgress?.(Math.max(0, Math.min(100, percent)), message);
      }
    },
    decodeImage: decodeImageWithSharp,
  });

  // Never allow sandboxed user flows to inherit server upload credentials.
  context.Schemati = {
    ...(context.Schemati as object),
    uploadSchematic: () => {
      throw new Error('Upload results using the explicit sharing action.');
    },
  };
  context.logger = logger;
  return context;
}

// ============================================================================
// Unified Multi-Type Output & Artifact Serializer
// ============================================================================

const SCHEMATIC_FORMATS = new Set<string>([
  'schem',
  'litematic',
  'schematic',
  'nbt',
  'mcstructure',
  'snapshot',
]);

const IMAGE_FORMATS: Record<string, string> = {
  png: 'png',
  jpg: 'jpg',
  jpeg: 'jpg',
  webp: 'webp',
  gif: 'gif',
};

const TEXT_FORMATS = new Set<string>(['txt', 'md', 'csv', 'mcfunction', 'svg']);

export function mimeForFormat(format: string): string {
  switch (format.toLowerCase()) {
    case 'png':
      return 'image/png';
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'webp':
      return 'image/webp';
    case 'gif':
      return 'image/gif';
    case 'svg':
      return 'image/svg+xml';
    case 'json':
      return 'application/json';
    case 'csv':
      return 'text/csv';
    case 'txt':
    case 'md':
    case 'mcfunction':
      return 'text/plain; charset=utf-8';
    case 'zip':
      return 'application/zip';
    default:
      return 'application/octet-stream';
  }
}

export function isNativeSchematicLike(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const raw = (value as { native?: unknown }).native ?? value;
  if (!raw || typeof raw !== 'object') return false;
  const obj = raw as Record<string, unknown>;
  return (
    typeof obj.toSchematicBytes === 'function' ||
    typeof obj.toLitematicBytes === 'function' ||
    typeof obj.toSchematicB64 === 'function' ||
    typeof obj.to_schematic === 'function' ||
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

function isRgbaImageLike(
  value: unknown,
): value is { width: number; height: number; data: Uint8Array | Uint8ClampedArray } {
  if (!value || typeof value !== 'object') return false;
  const v = value as { width?: unknown; height?: unknown; data?: unknown };
  if (!Number.isInteger(v.width) || !Number.isInteger(v.height) || v.data === undefined) {
    return false;
  }
  const bytes = toBytes(v.data);
  return Boolean(bytes && bytes.byteLength === (v.width as number) * (v.height as number) * 4);
}

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
}

function safeJsonValue(value: unknown, depth = 0): unknown {
  if (depth > 20) return '[Max Depth]';
  if (value === null || value === undefined) return value;
  if (typeof value !== 'object') return value;
  if (isNativeSchematicLike(value) || isGrid2DLike(value) || isRgbaImageLike(value)) {
    return extractWireMeta(value);
  }
  const bytes = toBytes(value);
  if (bytes) {
    return { kind: 'bytes', byteLength: bytes.byteLength };
  }
  if (Array.isArray(value)) return value.map((v) => safeJsonValue(v, depth + 1));
  try {
    return JSON.parse(
      JSON.stringify(value, (_k, v) =>
        v instanceof Uint8Array ? { kind: 'bytes', byteLength: v.byteLength } : v,
      ),
    );
  } catch {
    return String(value);
  }
}

function resolveSchematicFormat(
  port: ToolOutputPort | undefined,
  requested: SchematicExportFormat | undefined,
  values: Record<string, unknown>,
  flow: FlowData,
): SchematicExportFormat {
  const candidate =
    requested ??
    port?.format ??
    (typeof values.format === 'string' ? values.format : undefined) ??
    (flow.metadata as { tool?: { format?: string } } | undefined)?.tool?.format;
  if (
    candidate === 'litematic' ||
    candidate === 'mcstructure' ||
    candidate === 'snapshot' ||
    candidate === 'schem'
  ) {
    return candidate;
  }
  return 'schem';
}

function makeArtifact(
  name: string,
  type: ApiArtifactType,
  format: string,
  bytes: Uint8Array,
  filename?: string,
): SerializedApiArtifact {
  const safeName = name.replace(/\.[^.]+$/, '') || 'output';
  const finalFilename = filename || `${safeName}.${format}`;
  return {
    name,
    type,
    format,
    filename: finalFilename,
    mimeType: mimeForFormat(format),
    size: bytes.byteLength,
    base64: toBase64(bytes),
  };
}

/**
 * Serialize raw execution outputs into:
 *   - `outputs`: clean JSON-safe summaries (no giant base64 strings inline)
 *   - `artifacts`: typed downloadable files (schematics, PNGs, NGRD grids, exports, ZIP bundles)
 */
export function serializeApiOutputs(
  flow: FlowData,
  rawOutputs: Record<string, unknown>,
  validatedInputs: Record<string, unknown>,
  options: {
    outputFormat?: SchematicExportFormat;
    maxOutputBytes?: number | null;
    blocks?: { export?: (s: unknown, fmt: string) => { base64: string } };
  } = {},
): { outputs: Record<string, unknown>; artifacts: SerializedApiArtifact[] } {
  const ports = new Map(toolOutputPorts(flow as any).map((p) => [p.name, p]));
  const outputs: Record<string, unknown> = {};
  const artifacts: SerializedApiArtifact[] = [];
  const artifactsByName = new Map<string, SerializedApiArtifact>();
  const maxBytes = options.maxOutputBytes === undefined ? DEFAULT_MAX_OUTPUT_BYTES : options.maxOutputBytes;
  let totalArtifactBytes = 0;

  const pushArtifact = (art: SerializedApiArtifact) => {
    totalArtifactBytes += art.size;
    if (maxBytes !== null && totalArtifactBytes > maxBytes) {
      throw new FlowExecutionError(
        'OUTPUT_TOO_LARGE',
        `Flow outputs exceed the ${Math.round(maxBytes / (1024 * 1024))} MB limit.`,
      );
    }
    artifacts.push(art);
    artifactsByName.set(art.name, art);
  };

  for (const [name, value] of Object.entries(rawOutputs)) {
    if (value === undefined || value === null) {
      outputs[name] = value;
      continue;
    }

    const port = ports.get(name);

    // 1. Native Schematic
    if (isNativeSchematicLike(value)) {
      const fmt = resolveSchematicFormat(port, options.outputFormat, validatedInputs, flow);
      const raw = (value as { native?: unknown }).native ?? value;
      let bytes: Uint8Array;
      try {
        bytes = exportSchematicBytes(raw, fmt);
      } catch {
        if (options.blocks?.export) {
          bytes = new Uint8Array(Buffer.from(options.blocks.export(value, fmt).base64, 'base64'));
        } else {
          throw new FlowExecutionError('EXECUTION_FAILED', `Failed to export schematic "${name}" as .${fmt}`);
        }
      }
      const art = makeArtifact(name, 'schematic', fmt, bytes);
      pushArtifact(art);
      const meta = extractWireMeta(raw);
      outputs[name] = {
        ...meta,
        kind: 'schematic',
        format: fmt,
        filename: art.filename,
        size: art.size,
      };
      continue;
    }

    // 2. Native Grid2D (NGRD)
    if (isGrid2DLike(value)) {
      const bytes = encodeGridBytes(value as any);
      const art = makeArtifact(name, 'data', 'ngrd', bytes);
      pushArtifact(art);
      outputs[name] = {
        ...extractWireMeta(value),
        kind: 'grid',
        format: 'ngrd',
        filename: art.filename,
        size: art.size,
      };
      continue;
    }

    // 3. RGBA Pixel Image
    if (isRgbaImageLike(value)) {
      const rgba = toBytes(value.data)!;
      const bytes = encodePng(value.width, value.height, new Uint8Array(rgba));
      const art = makeArtifact(name, 'image', 'png', bytes);
      pushArtifact(art);
      outputs[name] = {
        kind: 'image',
        width: value.width,
        height: value.height,
        format: 'png',
        filename: art.filename,
        size: art.size,
      };
      continue;
    }

    // 4. Editor-only native handles (animations, simulations)
    if (port?.dataType === 'native') {
      outputs[name] = extractWireMeta(value);
      continue;
    }

    // 5. Export node envelope or file-like object ({ data | base64, format, filename? })
    if (
      typeof value === 'object' &&
      typeof (value as { format?: unknown }).format === 'string' &&
      (typeof (value as { base64?: unknown }).base64 === 'string' ||
        (value as { data?: unknown }).data !== undefined)
    ) {
      const v = value as { format: string; base64?: string; data?: unknown; filename?: string };
      const fmt = v.format.toLowerCase().replace(/^\./, '');
      const bytes =
        typeof v.base64 === 'string'
          ? new Uint8Array(Buffer.from(v.base64, 'base64'))
          : toBytes(v.data);
      if (bytes) {
        const artType: ApiArtifactType = SCHEMATIC_FORMATS.has(fmt)
          ? 'schematic'
          : IMAGE_FORMATS[fmt]
            ? 'image'
            : fmt === 'json' || fmt === 'ngrd'
              ? 'data'
              : 'file';
        const art = makeArtifact(name, artType, IMAGE_FORMATS[fmt] ?? fmt, bytes, v.filename);
        pushArtifact(art);
        outputs[name] = {
          kind: artType,
          format: art.format,
          filename: art.filename,
          size: art.size,
        };
        continue;
      }
    }

    // 6. Raw binary bytes
    const rawBytes = toBytes(value);
    if (rawBytes) {
      const isSchem = port?.dataType === 'schematic';
      const fmt = isSchem ? 'schem' : 'bin';
      const art = makeArtifact(name, isSchem ? 'schematic' : 'file', fmt, rawBytes);
      pushArtifact(art);
      outputs[name] = {
        kind: art.type,
        format: fmt,
        filename: art.filename,
        size: art.size,
      };
      continue;
    }

    // 7. Strings (including `.mcfunction` / text outputs)
    if (typeof value === 'string') {
      outputs[name] = value;
      const fmt = port?.format && TEXT_FORMATS.has(port.format) ? port.format : 'txt';
      const bytes = new TextEncoder().encode(value);
      // Emit text artifact when explicitly formatted (e.g. mcfunction/csv) or large text
      if (port?.format || bytes.byteLength > 256) {
        pushArtifact(makeArtifact(name, 'file', fmt, bytes));
      }
      continue;
    }

    // 8. Primitives & JSON-safe structured objects
    outputs[name] = safeJsonValue(value);
  }

  // 9. Format-3 output sections with `bundle: 'zip'`
  try {
    const iface = normalizeInterface(flow as any);
    const nodeById = new Map(flow.nodes.map((n) => [n.id, n]));
    for (const item of iface.outputs) {
      if (!('section' in item) || item.section.bundle !== 'zip') continue;
      const entries: ZipEntryInput[] = [];
      for (const ref of item.section.items) {
        const node = nodeById.get(ref.field);
        const key = String(node?.data?.label || node?.data?.name || ref.field);
        const existing = artifactsByName.get(key);
        if (existing) {
          entries.push({
            name: existing.filename,
            bytes: new Uint8Array(Buffer.from(existing.base64, 'base64')),
          });
        } else if (key in outputs && outputs[key] !== undefined) {
          const text =
            typeof outputs[key] === 'string'
              ? (outputs[key] as string)
              : JSON.stringify(outputs[key], null, 2) + '\n';
          const ext = typeof outputs[key] === 'string' ? 'txt' : 'json';
          entries.push({ name: `${key}.${ext}`, bytes: new TextEncoder().encode(text) });
        }
      }
      if (entries.length > 0) {
        const zipBytes = createZipArchive(entries);
        const slug =
          item.section.label
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-|-$/g, '') || item.section.id;
        pushArtifact(makeArtifact(slug, 'file', 'zip', zipBytes, `${slug}.zip`));
      }
    }
  } catch {
    // Non-fatal if flow has no interface metadata.
  }

  return { outputs, artifacts };
}

/** Package a set of serialized artifacts into a single PKZIP buffer. */
export function buildArtifactsZip(artifacts: Array<{ filename?: string; name: string; format: string; data?: string; base64?: string }>): Uint8Array {
  const used = new Set<string>();
  const entries: ZipEntryInput[] = [];
  for (const a of artifacts) {
    const b64 = a.base64 ?? a.data;
    if (!b64) continue;
    let entryName = a.filename || `${a.name}.${a.format}`;
    if (used.has(entryName)) {
      let i = 2;
      const dot = entryName.lastIndexOf('.');
      const stem = dot >= 0 ? entryName.slice(0, dot) : entryName;
      const ext = dot >= 0 ? entryName.slice(dot) : '';
      while (used.has(`${stem}_${i}${ext}`)) i++;
      entryName = `${stem}_${i}${ext}`;
    }
    used.add(entryName);
    entries.push({
      name: entryName,
      bytes: new Uint8Array(Buffer.from(b64, 'base64')),
    });
  }
  return createZipArchive(entries);
}

// ============================================================================
// Main Entrypoint
// ============================================================================

const EXECUTE_FROM = 0.1;
const EXECUTE_SPAN = 0.8;

/**
 * Execute any Format-3 flow (or `.flow` ZIP bundle) through the unified
 * Psychoscript + Release-profile AOT pipeline inside the worker.
 */
export async function executeFlowCore(
  req: ExecuteFlowCoreRequest,
  internal: { returnRawOutputs?: boolean; skipSerialize?: boolean } = {},
): Promise<ExecuteFlowCoreResult> {
  const t0 = performance.now();
  const report = (fraction: number, message?: string) => {
    try {
      req.onProgress?.(fraction, message);
    } catch {
      /* best-effort progress */
    }
  };

  report(0.01, 'Starting runtime');
  const logs: FlowExecutionLog[] = [];
  const context = await createServerExecutionContext({
    skinProfiles: req.skinProfiles,
    onLog: (entry) => {
      logs.push(entry);
      req.onLog?.(entry);
    },
    onProgress: (percent, message) => {
      const f = Math.max(0, Math.min(100, percent)) / 100;
      report(EXECUTE_FROM + EXECUTE_SPAN * f, message);
    },
  });

  const flow = parseServerFlow(req.flow);
  const wantTrace = Boolean(req.trace);
  const profile: CompileProfile = req.profile ?? (wantTrace ? 'interactive' : 'release');

  report(0.04, 'Compiling graph');
  const compiled = compileServerFlow(flow, profile, wantTrace);

  report(0.06, 'Checking inputs');
  const validatedInputs = resolveAndValidateFlowInputs(flow, compiled.inputs, req.inputs, {
    strictInputs: req.strictInputs ?? true,
  });

  report(EXECUTE_FROM, 'Running');
  const tRunStart = performance.now();
  let rawResult: unknown;
  try {
    rawResult = await executeInPsychoscript(compiled.functionCode, validatedInputs, context, {
      timeout: req.timeout ?? 60_000,
      useNodeCache: false,
    });
  } catch (err) {
    const message = (err as Error)?.message || 'Flow execution failed.';
    const isTimeout = /time\s*(?:out|limit)|timed?\s*out/i.test(message);
    throw new FlowExecutionError(
      isTimeout ? 'EXECUTION_TIMEOUT' : 'EXECUTION_FAILED',
      message,
    );
  }
  const runMs = Math.round((performance.now() - tRunStart) * 100) / 100;

  let rawOutputs: Record<string, unknown>;
  let nodeResults: Record<string, FlowTraceNodeResult> | undefined;

  if (
    wantTrace &&
    rawResult &&
    typeof rawResult === 'object' &&
    '__outputs' in (rawResult as Record<string, unknown>)
  ) {
    const traced = rawResult as {
      __outputs?: Record<string, unknown>;
      __trace?: Record<string, NodeTraceEntry>;
    };
    rawOutputs = traced.__outputs ?? {};
    if (traced.__trace) {
      nodeResults = {};
      for (const [nodeId, entry] of Object.entries(traced.__trace)) {
        nodeResults[nodeId] = {
          nodeId,
          status: entry.status === 'error' ? 'failed' : 'completed',
          executionTimeMs: Number.isFinite(entry.ms) ? Math.round(entry.ms) : undefined,
          output: entry.value !== undefined ? safeJsonValue(entry.value) : undefined,
          ...(entry.status === 'error'
            ? { error: { code: 'EXECUTION_FAILED', message: entry.message || 'Node failed', nodeId } }
            : {}),
        };
      }
    }
  } else if (rawResult && typeof rawResult === 'object' && !Array.isArray(rawResult)) {
    rawOutputs = rawResult as Record<string, unknown>;
  } else {
    rawOutputs = { output: rawResult };
  }

  report(0.92, 'Encoding outputs');
  const serialized = internal.skipSerialize
    ? { outputs: {}, artifacts: [] }
    : serializeApiOutputs(flow, rawOutputs, validatedInputs, {
        outputFormat: req.outputFormat,
        maxOutputBytes: req.maxOutputBytes,
        blocks: context.Blocks as any,
      });

  const totalMs = Math.round((performance.now() - t0) * 100) / 100;
  report(0.99, 'Done');

  return {
    flowId: flow.id || '',
    flowName: flow.name || 'Untitled Flow',
    outputs: serialized.outputs,
    artifacts: serialized.artifacts,
    logs,
    ...(nodeResults ? { nodeResults } : {}),
    stats: {
      compileMs: compiled.compileMs,
      runMs,
      totalMs,
      nodeCount: flow.nodes.length,
      hash: compiled.hash,
      profile: compiled.profile,
      aotHit: compiled.aotHit,
      prunedNodes: compiled.prunedNodes,
    },
    ...(internal.returnRawOutputs ? { rawOutputs } : {}),
    validatedInputs,
  };
}
