/**
 * PsychoscriptRuntime — Confined, resumable bytecode JS runtime powered by
 * `psychoscript` + `nucleation/script` (zero SES, zero `lockdown()`, zero `Blob` eval).
 *
 * Runs identically in browser Web Workers, Bun (`flow-server`), and Node:
 *   - Strict zero-ambient-I/O confinement (no fetch/fs/process/window/eval).
 *   - Deterministic VM `timeoutMs` that cleanly interrupts synchronous `while (true) {}`.
 *   - Exposes Nucleation's kid-friendly + pro-capable classes (`Build`, `Grid`, `Field`,
 *     `Material`, `Palette`, `Sim`, `world`, `input.*`, `preview`, `ask`) with automatic
 *     4,096-block write-batching (`prepareBlock` + `setBlocksRaw`).
 *   - Exposes confined Flow host bridges (`Schemati`, `Blocks`, `Image`, `Bytes`,
 *     `Mcfunction`, `Progress`/`progress`, `Logger`, `Random`, `Calculator`, `Easing`, `Table`).
 *   - Remaps Psychoscript prelude/folded-flow line numbers back to exact 1-based line
 *     numbers inside each user code node.
 */

import { Runtime, Host } from 'psychoscript';
// @ts-ignore — subpath export provided by local/published nucleation package (`nucleation/script`)
import {
  NucleationScriptSession,
  SCRIPT_PRELUDE,
  buildPsychoscriptGlobals,
  normalizeBlockId,
} from 'nucleation/script';
import { loadedNucleationModule, initializeSchematicProvider } from '../utils/schematic.js';
import { isNativeSchematic, nativeValueType } from '../utils/native-values.js';
import { encodeWireBlob, createZipArchive } from '../serialization/index.js';
import { isSchematicData } from '../types/index.js';
import { base64ToBytes, bytesToBase64 } from '../utils/base64.js';
import { resolvePalette } from '../tools/palette.js';
import { assetBytes } from '../tools/assets.js';
import type { ContextProviders } from './SynthaseService.js';

export interface PsychoscriptExecuteOptions {
  timeout?: number;
  signal?: AbortSignal;
  maxOutputBytes?: number;
  /** Enable worker-resident per-node incremental memoization (default true). */
  useNodeCache?: boolean;
  onAsk?: (prompt: string, options: string[], call: { key: string }) => unknown;
}

// ---------------------------------------------------------------------------
// Compiled Psychoscript bytecode cache + worker-resident per-node memo cache
// ---------------------------------------------------------------------------

interface CachedCompiledProgram {
  compiled: unknown;
  lineIndex: LineSpanIndex;
}

const MAX_COMPILED_PROGRAMS = 24;
const compiledProgramCache = new Map<string, CachedCompiledProgram>();

function getOrCompileProgram(
  runtime: { compile(code: string): { ok: true; compiled: unknown } | { ok: false; error: unknown } },
  fullProgram: string,
): CachedCompiledProgram {
  const hit = compiledProgramCache.get(fullProgram);
  if (hit) {
    // Refresh LRU position
    compiledProgramCache.delete(fullProgram);
    compiledProgramCache.set(fullProgram, hit);
    return hit;
  }
  const lineIndex = buildLineSpanIndex(fullProgram);
  const res = runtime.compile(fullProgram);
  if (!res || !res.ok) {
    // Let runtime.program(fullProgram) surface the standard ParseError outcome (not cached).
    return { compiled: fullProgram, lineIndex };
  }
  const entry: CachedCompiledProgram = {
    compiled: res.compiled,
    lineIndex,
  };
  compiledProgramCache.set(fullProgram, entry);
  if (compiledProgramCache.size > MAX_COMPILED_PROGRAMS) {
    const oldest = compiledProgramCache.keys().next().value;
    if (oldest !== undefined) compiledProgramCache.delete(oldest);
  }
  return entry;
}

interface NodeMemoEntry {
  codeHash: string;
  inputSig: string;
  /** Stable content token propagated to downstream nodes so chained cache hits work. */
  contentToken: string;
  /** Estimated block count across cached Schematics (for memory-bounded LRU eviction). */
  blockCount: number;
  /**
   * Pristine host-side output. Native Schematics are shared via Copy-on-Write
   * (`session.markSchematicShared` / `registerSchematic(..., { shared: true })`)
   * so read-only downstream consumers pay 0 copy cost even for huge schematics,
   * while any mutating call lazily clones once before writing.
   */
  value: unknown;
}

const MAX_NODE_MEMO_ENTRIES = 48;
/** Total resident block budget across memoized node outputs (~4M blocks). */
const MAX_NODE_MEMO_BLOCKS = 4_000_000;
const nodeMemoCache = new Map<string, NodeMemoEntry>();
let nodeMemoTotalBlocks = 0;
let nodeMemoCounter = 1;

/** Clear all worker-resident cached node outputs (e.g. when switching flows or resetting a session). */
export function clearNodeMemoCache(): void {
  nodeMemoCache.clear();
  nodeMemoTotalBlocks = 0;
}

/** Fast Rust-to-Rust clone of a native Nucleation Schematic (fallback when CoW isn't available). */
function cloneNativeSchematic(src: any, nuc: any): unknown {
  if (!src) return src;
  if (typeof src.deepClone === 'function') return src.deepClone();
  if (!nuc?.Schematic) return src;
  let name = '';
  try {
    name = src.name?.() ?? '';
  } catch {
    name = '';
  }
  const dst = nuc.Schematic.create(name);
  try {
    const count = typeof src.blockCount === 'function' ? src.blockCount() : 1;
    if (count > 0 && typeof src.boundingBoxJson === 'function' && typeof dst.copyRegion === 'function') {
      const [x0, y0, z0, x1, y1, z1] = JSON.parse(src.boundingBoxJson()) as number[];
      dst.copyRegion(src, x0, y0, z0, x1, y1, z1, x0, y0, z0, '[]');
      return dst;
    }
  } catch {
    try {
      const b64 = src.toSchematicB64?.();
      if (b64) return nuc.Schematic.fromData(base64ToBytes(b64));
    } catch {
      /* empty schematic */
    }
  }
  return dst;
}

/** Return true if a host value tree contains a mutable native handle (Sim / BuildAnimation) that must not be memoized across runs. */
function containsMutableNativeHandle(value: unknown, depth = 0, seen: WeakSet<object> = new WeakSet()): boolean {
  if (depth > 16 || value === null || value === undefined || typeof value !== 'object') return false;
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return false;
  if (seen.has(value as object)) return false;
  seen.add(value as object);
  const ntype = nativeValueType(value);
  if (ntype === 'TickSimulation' || ntype === 'BuildAnimation') return true;
  if (ntype) return false;
  if (Array.isArray(value)) return value.some((item) => containsMutableNativeHandle(item, depth + 1, seen));
  const proto = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null) {
    return Object.values(value as Record<string, unknown>).some((v) => containsMutableNativeHandle(v, depth + 1, seen));
  }
  return false;
}

/** Estimate total blocks stored inside a host value tree for memory-bounded memo eviction. */
function estimateValueBlocks(value: unknown, depth = 0, seen: WeakSet<object> = new WeakSet()): number {
  if (depth > 16 || value === null || value === undefined || typeof value !== 'object') return 0;
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return 0;
  if (seen.has(value as object)) return 0;
  seen.add(value as object);
  if (isNativeSchematic(value)) {
    try {
      return typeof value.blockCount === 'function' ? Math.max(0, Number(value.blockCount())) : 0;
    } catch {
      return 0;
    }
  }
  if (nativeValueType(value)) return 0;
  let total = 0;
  if (Array.isArray(value)) {
    for (const item of value) total += estimateValueBlocks(item, depth + 1, seen);
    return total;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null) {
    for (const v of Object.values(value as Record<string, unknown>)) {
      total += estimateValueBlocks(v, depth + 1, seen);
    }
  }
  return total;
}

/** Mark every VM schematic/grid handle inside `outputVal` as shared (Copy-on-Write) so downstream mutations detach lazily. */
function markVmOutputHandlesShared(
  value: unknown,
  session: any,
  sharedGrids: Set<string>,
  depth = 0,
): void {
  if (depth > 16 || value === null || value === undefined || typeof value !== 'object') return;
  if (value instanceof Uint8Array) return;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length === 1 && keys[0] === 'id' && typeof obj.id === 'string') {
    if (typeof session?.markSchematicShared === 'function' && session.schematics?.has(obj.id)) {
      session.markSchematicShared(obj.id);
    } else if (session?.grids?.has(obj.id)) {
      sharedGrids.add(obj.id);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) markVmOutputHandlesShared(item, session, sharedGrids, depth + 1);
    return;
  }
  for (const k of keys) markVmOutputHandlesShared(obj[k], session, sharedGrids, depth + 1);
}

/** Snapshot host value tree for cache storage (zero-copy for CoW Schematics, defensive copy for Uint8Arrays). */
function snapshotValueForCache(value: unknown, nuc: any, cowSupported: boolean, depth = 0): unknown {
  if (depth > 16 || value === null || value === undefined || typeof value !== 'object') return value;
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    const u8 = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    return new Uint8Array(u8);
  }
  if (isNativeSchematic(value)) {
    return cowSupported ? value : cloneNativeSchematic(value, nuc);
  }
  if (nativeValueType(value)) return value; // Grid2D, Field, Palette are immutable
  if (Array.isArray(value)) return value.map((item) => snapshotValueForCache(item, nuc, cowSupported, depth + 1));
  const proto = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = snapshotValueForCache(v, nuc, cowSupported, depth + 1);
    }
    return out;
  }
  return value;
}

/** Compute a deterministic signature for a node's VM input object (resolving handle IDs to content tokens). */
function computeInputSignature(
  value: unknown,
  handleTokens: Map<string, string>,
  depth = 0,
): string | null {
  if (depth > 12) return null;
  if (value === null) return 'null';
  if (value === undefined) return 'undef';
  const t = typeof value;
  if (t === 'number' || t === 'boolean' || t === 'string') return JSON.stringify(value);
  if (value instanceof Uint8Array) {
    // FNV-1a hash over binary bytes
    let h = 0x811c9dc5;
    for (let i = 0; i < value.length; i++) {
      h ^= value[i];
      h = Math.imul(h, 0x01000193);
    }
    return `u8:${value.length}:${(h >>> 0).toString(36)}`;
  }
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const item of value) {
      const s = computeInputSignature(item, handleTokens, depth + 1);
      if (s === null) return null;
      parts.push(s);
    }
    return `[${parts.join(',')}]`;
  }
  if (t === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj);
    if (keys.length === 1 && keys[0] === 'id' && typeof obj.id === 'string') {
      const tok = handleTokens.get(obj.id);
      if (tok) return `hdl:${tok}`;
      // Never falsely cache-hit on an untagged native handle (e.g. non-memoized upstream node).
      if (/^(sch|grd|fld|pal|sim|anim)_/.test(obj.id)) return null;
      return `hdl:${obj.id}`;
    }
    keys.sort();
    const parts: string[] = [];
    for (const k of keys) {
      const s = computeInputSignature(obj[k], handleTokens, depth + 1);
      if (s === null) return null;
      parts.push(`${JSON.stringify(k)}:${s}`);
    }
    return `{${parts.join(',')}}`;
  }
  return null;
}

/** Dehydrate a cached host output back into fresh VM handles, cloning mutable Schematics & recording content tokens. */
function dehydrateCachedOutputForVm(
  value: unknown,
  session: NucleationScriptSession,
  nuc: any,
  handleTokens: Map<string, string>,
  sharedGrids: Set<string>,
  tokenPrefix: string,
  depth = 0,
): unknown {
  if (depth > 16 || value === null || value === undefined || typeof value !== 'object') return value;
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (isNativeSchematic(value)) {
    const cowSupported = typeof (session as any).markSchematicShared === 'function';
    const target = cowSupported ? value : cloneNativeSchematic(value, nuc);
    const id = (session as any).registerSchematic(target, cowSupported ? { shared: true } : undefined);
    handleTokens.set(id, tokenPrefix);
    return { __nucHandle: id, __nucKind: 'build' };
  }
  const ntype = nativeValueType(value);
  if (ntype === 'Grid2D') {
    const id = `grd_${session.nextId++}`;
    session.grids.set(id, value);
    sharedGrids.add(id);
    handleTokens.set(id, tokenPrefix);
    return { __nucHandle: id, __nucKind: 'grid' };
  }
  if (ntype === 'Field') {
    const id = `fld_${session.nextId++}`;
    session.fields.set(id, value);
    handleTokens.set(id, tokenPrefix);
    return { __nucHandle: id, __nucKind: 'field' };
  }
  if (ntype === 'Palette') {
    const id = `pal_${session.nextId++}`;
    session.palettes.set(id, value);
    handleTokens.set(id, tokenPrefix);
    return { __nucHandle: id, __nucKind: 'palette' };
  }
  if (ntype === 'TickSimulation') {
    const id = `sim_${session.nextId++}`;
    session.sims.set(id, value);
    handleTokens.set(id, tokenPrefix);
    return { __nucHandle: id, __nucKind: 'sim' };
  }
  if (ntype === 'BuildAnimation') {
    const animations = ((session as any).animations ??= new Map<string, unknown>());
    const id = `anim_${session.nextId++}`;
    animations.set(id, value);
    handleTokens.set(id, tokenPrefix);
    return { __nucHandle: id, __nucKind: 'animation' };
  }
  if (Array.isArray(value)) {
    return value.map((item, idx) =>
      dehydrateCachedOutputForVm(item, session, nuc, handleTokens, sharedGrids, `${tokenPrefix}[${idx}]`, depth + 1),
    );
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = dehydrateCachedOutputForVm(v, session, nuc, handleTokens, sharedGrids, `${tokenPrefix}.${k}`, depth + 1);
  }
  return out;
}

/** Tag all newly produced VM handle IDs from a node's output with stable content tokens. */
function tagVmOutputHandles(
  value: unknown,
  handleTokens: Map<string, string>,
  tokenPrefix: string,
  depth = 0,
): void {
  if (depth > 16 || value === null || value === undefined || typeof value !== 'object') return;
  if (value instanceof Uint8Array) return;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length === 1 && keys[0] === 'id' && typeof obj.id === 'string') {
    handleTokens.set(obj.id, tokenPrefix);
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      tagVmOutputHandles(value[i], handleTokens, `${tokenPrefix}[${i}]`, depth + 1);
    }
    return;
  }
  for (const k of keys) {
    tagVmOutputHandles(obj[k], handleTokens, `${tokenPrefix}.${k}`, depth + 1);
  }
}

// ---------------------------------------------------------------------------
// Line-number remapping (prelude + folded multi-node spans -> exact user lines)
// ---------------------------------------------------------------------------

interface NodeLineSpan {
  id: string;
  label?: string;
  /** 1-based line in fullProgram of the FIRST line of user source inside this node. */
  startLine: number;
  /** 1-based line in fullProgram of the LAST line of user source inside this node. */
  endLine: number;
}

interface LineSpanIndex {
  spans: NodeLineSpan[];
  entryLine: number;
}

const NODE_START_RE = /^\s*\/\/\s*@flow-node-start:(\{.*\})\s*$/;
const NODE_END_RE = /^\s*\/\/\s*@flow-node-end:(.+)\s*$/;

function buildLineSpanIndex(fullProgram: string): LineSpanIndex {
  const lines = fullProgram.split('\n');
  const spans: NodeLineSpan[] = [];
  const stack: Array<{ id: string; label?: string; startLine: number }> = [];
  let entryLine = 0;

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1; // 1-based
    const line = lines[i];
    if (!entryLine && line.startsWith('const __entry =')) {
      entryLine = lineNo;
    }
    const startMatch = NODE_START_RE.exec(line);
    if (startMatch) {
      try {
        const meta = JSON.parse(startMatch[1]) as { id?: string; label?: string };
        stack.push({ id: String(meta.id ?? 'self'), label: meta.label, startLine: lineNo + 1 });
      } catch {
        stack.push({ id: 'self', startLine: lineNo + 1 });
      }
      continue;
    }
    if (NODE_END_RE.test(line) && stack.length > 0) {
      const top = stack.pop()!;
      spans.push({
        id: top.id,
        label: top.label,
        startLine: top.startLine,
        endLine: Math.max(top.startLine, lineNo - 1),
      });
    }
  }
  return { spans, entryLine };
}

function mapProgramLine(
  lineNo: number,
  index: LineSpanIndex,
): { line: number; nodeId?: string; label?: string } {
  // Prefer the innermost matching span (if nested in a group/map subgraph).
  let best: NodeLineSpan | null = null;
  for (const span of index.spans) {
    if (lineNo >= span.startLine && lineNo <= span.endLine) {
      if (!best || span.endLine - span.startLine < best.endLine - best.startLine) {
        best = span;
      }
    }
  }
  if (best) {
    return {
      line: lineNo - best.startLine + 1,
      nodeId: best.id !== 'self' ? best.id : undefined,
      label: best.label,
    };
  }
  if (index.entryLine > 0 && lineNo >= index.entryLine) {
    return { line: Math.max(1, lineNo - index.entryLine + 1) };
  }
  return { line: lineNo };
}

function remapVmText(
  text: string,
  index: LineSpanIndex,
): { text: string; nodeId?: string; label?: string; lineNumber?: number } {
  let nodeId: string | undefined;
  let label: string | undefined;
  let lineNumber: number | undefined;

  const remapped = text
    .replace(/\b(line\s+)(\d+)\b/gi, (_full, prefix: string, rawLine: string) => {
      const orig = Number(rawLine);
      if (!Number.isFinite(orig) || orig <= 0) return _full;
      const hit = mapProgramLine(orig, index);
      if (lineNumber === undefined) lineNumber = hit.line;
      if (!nodeId && hit.nodeId) nodeId = hit.nodeId;
      if (!label && hit.label) label = hit.label;
      return `${prefix}${hit.line}`;
    })
    .replace(/(:)(\d+)(:\d+)/g, (_full, colon: string, rawLine: string, colPart: string) => {
      const orig = Number(rawLine);
      if (!Number.isFinite(orig) || orig <= 0) return _full;
      const hit = mapProgramLine(orig, index);
      if (lineNumber === undefined) lineNumber = hit.line;
      if (!nodeId && hit.nodeId) nodeId = hit.nodeId;
      if (!label && hit.label) label = hit.label;
      return `${colon}${hit.line}${colPart}`;
    });

  return { text: remapped, nodeId, label, lineNumber };
}

function remapTraceErrors(value: unknown, index: LineSpanIndex): void {
  if (!value || typeof value !== 'object') return;
  const trace = (
    value as {
      __trace?: Record<string, { status?: string; message?: string; stack?: string }>;
    }
  ).__trace;
  if (!trace || typeof trace !== 'object') return;
  for (const entry of Object.values(trace)) {
    if (!entry || entry.status !== 'error') continue;
    let lineFromStack: number | undefined;
    if (typeof entry.stack === 'string') {
      const mapped = remapVmText(entry.stack, index);
      entry.stack = mapped.text;
      lineFromStack = mapped.lineNumber;
    }
    if (typeof entry.message === 'string') {
      const mapped = remapVmText(entry.message, index);
      entry.message =
        mapped.lineNumber === undefined && lineFromStack !== undefined
          ? `${mapped.text} (line ${lineFromStack})`
          : mapped.text;
    }
  }
}

// ---------------------------------------------------------------------------
// Pure-JS prelude injected right after Nucleation's SCRIPT_PRELUDE
// ---------------------------------------------------------------------------

const FLOW_SCRIPT_PRELUDE = `
if (typeof Build === "function") {
  Build.fromBytes = (data, format) => {
    if (data instanceof Build) return data;
    const raw = (data && typeof data === "object" && !(data instanceof Uint8Array))
      ? (data.data !== undefined ? data.data : data.base64)
      : data;
    const fmt = format !== undefined ? format : (data && typeof data === "object" ? data.format : undefined);
    const payload = typeof raw === "string"
      ? raw
      : (raw instanceof Uint8Array ? __u8ToB64(raw) : raw);
    return new Build(__flow.decodeSchematic(payload, fmt));
  };
  if (typeof Build.prototype.rotateX !== "function") {
    Build.prototype.rotateX = function(deg = 90) { __flow.buildRotate(this.id, "x", Number(deg)); return this; };
  }
  if (typeof Build.prototype.rotateZ !== "function") {
    Build.prototype.rotateZ = function(deg = 90) { __flow.buildRotate(this.id, "z", Number(deg)); return this; };
  }
  if (typeof Build.prototype.setBlocks !== "function") {
    Build.prototype.setBlocks = function(positions, block) { __flow.buildSetBlocks(this.id, positions, String(block)); return this; };
  }
  if (typeof Build.prototype.setBlockEntity !== "function") {
    Build.prototype.setBlockEntity = function(x, y, z, id, snbt) {
      __flow.buildSetBlockEntity(this.id, x | 0, y | 0, z | 0, String(id), String(snbt));
      return this;
    };
  }
  if (typeof Build.prototype.setBarrelSignal !== "function") {
    Build.prototype.setBarrelSignal = function(x, y, z, signal, facing = "up") {
      __flow.buildSetBarrelSignal(this.id, x | 0, y | 0, z | 0, Number(signal), String(facing));
      return this;
    };
  }
}
if (typeof Grid === "function") {
  // Transparent lazy JS buffer for Grid.get/set so simple kid-friendly loops
  // (grid.get(x, z) / grid.set(x, z, h)) run at bulk speed with zero FFI
  // overhead per cell, automatically flushing back to Rust before native ops.
  Grid.prototype.__ensureBuf = function() {
    if (!this._buf) {
      const snap = __flow.gridReadBuf(this.id);
      this._w = snap.w;
      this._h = snap.h;
      this._buf = snap.data;
      this._dirty = false;
    }
    return this._buf;
  };
  Grid.prototype.__flush = function() {
    if (this._dirty && this._buf) {
      __flow.gridWriteBuf(this.id, this._w, this._h, this._buf);
      this._dirty = false;
    }
    return this;
  };
  Object.defineProperty(Grid.prototype, "width", {
    get() { return this._w !== undefined ? this._w : __nuc.gridWidth(this.id); },
    configurable: true,
  });
  Object.defineProperty(Grid.prototype, "height", {
    get() { return this._h !== undefined ? this._h : __nuc.gridHeight(this.id); },
    configurable: true,
  });
  Grid.prototype.get = function(x, z) {
    const buf = this.__ensureBuf();
    const ix = x | 0, iz = z | 0;
    if (ix < 0 || iz < 0 || ix >= this._w || iz >= this._h) return 0;
    return buf[iz * this._w + ix];
  };
  Grid.prototype.set = function(x, z, value) {
    const buf = this.__ensureBuf();
    const ix = x | 0, iz = z | 0;
    if (ix >= 0 && iz >= 0 && ix < this._w && iz < this._h) {
      buf[iz * this._w + ix] = +value;
      this._dirty = true;
    }
    return this;
  };
  for (const m of ["normalize", "clamp", "scaleOffset", "terrace", "blur", "erode", "toHeightmap"]) {
    const orig = Grid.prototype[m];
    if (typeof orig === "function") {
      Grid.prototype[m] = function(...args) {
        this.__flush();
        return orig.apply(this, args);
      };
    }
  }
  for (const m of ["add", "sub", "mul", "min", "max", "lerp", "toBiomes"]) {
    const orig = Grid.prototype[m];
    if (typeof orig === "function") {
      Grid.prototype[m] = function(other, ...rest) {
        this.__flush();
        if (other && typeof other.__flush === "function") other.__flush();
        return orig.call(this, other, ...rest);
      };
    }
  }
  if (typeof Grid.prototype.toArray !== "function") {
    Grid.prototype.toArray = function() {
      this.__flush();
      return __flow.gridToArray(this.id);
    };
  }
  if (typeof Grid.fromArray !== "function") {
    Grid.fromArray = function(width, height, values) {
      return new Grid(__flow.gridFromArray(width | 0, height | 0, values));
    };
  }
}
if (typeof Palette === "function") {
  if (typeof Palette.prototype.forMaterial !== "function") {
    Palette.prototype.forMaterial = function(transparent = false) {
      return new Palette(__flow.palForMaterial(this.id, Boolean(transparent)));
    };
  }
  if (typeof Palette.prototype.len !== "function") {
    Palette.prototype.len = function() { return __flow.palLen(this.id); };
  }
  if (typeof Palette.prototype.closestBlock !== "function") {
    Palette.prototype.closestBlock = function(r, g, b) { return this.closest(r, g, b); };
  }
}
if (typeof Sim === "function") {
  if (typeof Sim.prototype.recordTimeline !== "function") {
    Sim.prototype.recordTimeline = function() { __flow.simRecordTimeline(this.id); return this; };
  }
  if (typeof Sim.prototype.stopTimeline !== "function") {
    Sim.prototype.stopTimeline = function() { __flow.simStopTimeline(this.id); return this; };
  }
  if (typeof Sim.prototype.tickCount !== "function") {
    Sim.prototype.tickCount = function() { return __flow.simTickCount(this.id); };
  }
  if (typeof Sim.prototype.machineGraph !== "function") {
    Sim.prototype.machineGraph = function() { return JSON.parse(__flow.simMachineGraphJson(this.id)); };
  }
  if (typeof Sim.prototype.timelineActivity !== "function") {
    Sim.prototype.timelineActivity = function() { return JSON.parse(__flow.simTimelineActivityJson(this.id)); };
  }
  if (typeof Sim.prototype.bakeTo !== "function") {
    Sim.prototype.bakeTo = function(build) {
      const bid = build instanceof Build ? build.id : String(build);
      __flow.simBakeTo(this.id, bid);
      return build;
    };
  }
}
class BuildAnimation {
  constructor(id) { this.id = id; }
  static create(name = "animation") { return new BuildAnimation(__flow.animCreate(String(name))); }
  setDropAndPop(durationMs = 600, height = 8) { __flow.animSetDropAndPop(this.id, Number(durationMs), Number(height)); return this; }
  setStepMs(ms) { __flow.animSetStepMs(this.id, Number(ms)); return this; }
  setBlock(x, y, z, block) { __flow.animSetBlock(this.id, x | 0, y | 0, z | 0, String(block)); return this; }
  groupCount() { return __flow.animGroupCount(this.id); }
  durationMs() { return __flow.animDurationMs(this.id); }
  frame(timeMs) { return JSON.parse(__flow.animFrameJson(this.id, Number(timeMs))); }
  frameJson(timeMs) { return __flow.animFrameJson(this.id, Number(timeMs)); }
  toBuild() { return new Build(__flow.animToBuild(this.id)); }
}
function __hydrateValue(v) {
  if (v === null || v === undefined || typeof v !== "object") return v;
  if (v.__nucHandle) {
    if (v.__nucKind === "build") return new Build(v.__nucHandle);
    if (v.__nucKind === "grid") return new Grid(v.__nucHandle);
    if (v.__nucKind === "field") return new Field(v.__nucHandle);
    if (v.__nucKind === "sim") return new Sim(v.__nucHandle);
    if (v.__nucKind === "palette") return new Palette(v.__nucHandle);
    if (v.__nucKind === "animation") return new BuildAnimation(v.__nucHandle);
  }
  if (Array.isArray(v)) return v.map(__hydrateValue);
  if (v instanceof Uint8Array) return v;
  const out = {};
  for (const k of Object.keys(v)) out[k] = __hydrateValue(v[k]);
  return out;
}

function __isDomainInstance(v) {
  return (
    v instanceof Build ||
    v instanceof Grid ||
    v instanceof Field ||
    v instanceof Material ||
    v instanceof Palette ||
    v instanceof Sim ||
    v instanceof BuildAnimation ||
    v instanceof Image ||
    v instanceof McfunctionBuilder
  );
}

function __normalizeScriptReturn(v) {
  if (v === undefined || v === null) return { output: v };
  if (typeof v !== "object" || Array.isArray(v) || v instanceof Uint8Array || __isDomainInstance(v)) {
    return { output: v };
  }
  // Pixel image object { width, height, data } or file asset { format, data | base64 } is a single value.
  if (("width" in v && "height" in v && "data" in v) || ("format" in v && ("data" in v || "base64" in v))) {
    return { output: v };
  }
  return v;
}

function __normalizeBlock(name) {
  const s = String(name ?? "stone").trim();
  if (!s) return "minecraft:stone";
  const b = s.indexOf("[");
  const head = b >= 0 ? s.slice(0, b) : s;
  return head.includes(":") ? s : "minecraft:" + s;
}

function __makeInput(raw) {
  const bag = raw && typeof raw === "object" ? raw : {};
  const has = (name) => Object.prototype.hasOwnProperty.call(bag, name) && bag[name] !== undefined && bag[name] !== null;
  const optObj = (a, b) => (a && typeof a === "object" && !Array.isArray(a) ? a : b && typeof b === "object" && !Array.isArray(b) ? b : {});
  return {
    slider(name, opts) {
      const o = optObj(opts);
      const def = typeof o.default === "number" ? o.default : typeof opts === "number" ? opts : (typeof o.min === "number" ? o.min : 10);
      return has(name) ? Number(bag[name]) : def;
    },
    number(name, opts) {
      const o = optObj(opts);
      const def = typeof o.default === "number" ? o.default : typeof opts === "number" ? opts : 0;
      return has(name) ? Number(bag[name]) : def;
    },
    int(name, opts) { return Math.round(this.number(name, opts)); },
    float(name, opts) { return this.number(name, opts); },
    text(name, opts) {
      const o = optObj(opts);
      const def = typeof o.default === "string" ? o.default : typeof opts === "string" ? opts : "";
      return has(name) ? String(bag[name]) : def;
    },
    string(name, opts) { return this.text(name, opts); },
    toggle(name, opts) {
      const o = optObj(opts);
      const def = typeof o.default === "boolean" ? o.default : typeof opts === "boolean" ? opts : false;
      return has(name) ? Boolean(bag[name]) : def;
    },
    bool(name, opts) { return this.toggle(name, opts); },
    boolean(name, opts) { return this.toggle(name, opts); },
    choice(name, options, defaultVal) {
      const list = Array.isArray(options) ? options : (options && Array.isArray(options.options) ? options.options : []);
      const def = defaultVal !== undefined ? defaultVal : (options && typeof options === "object" && !Array.isArray(options) ? options.default : list[0]);
      return has(name) ? bag[name] : def;
    },
    select(name, options, defaultVal) { return this.choice(name, options, defaultVal); },
    block(name, defaultBlock) {
      const o = optObj(defaultBlock);
      const def = __normalizeBlock(typeof o.default === "string" ? o.default : typeof defaultBlock === "string" ? defaultBlock : "stone");
      return has(name) ? __normalizeBlock(bag[name]) : def;
    },
    palette(name, opts) {
      const o = optObj(opts);
      const def = o.default ?? (o.preset ? { preset: String(o.preset), include: [], exclude: [], replace: {} } : { preset: "solid", include: [], exclude: [], replace: {} });
      return has(name) ? bag[name] : def;
    },
    file(name) { return has(name) ? bag[name] : null; },
    username(name, def = "") { return has(name) ? String(bag[name]) : String(def); },
    vec3(name, def = [0, 0, 0]) { return has(name) ? bag[name] : def; },
    build(name) { return has(name) ? bag[name] : Build.create(name); },
    schematic(name) { return this.build(name); },
    grid(name) { return has(name) ? bag[name] : null; },
    field(name) { return has(name) ? bag[name] : null; },
    image(name) { return has(name) ? bag[name] : null; },
    any(name, def = null) { return has(name) ? bag[name] : def; },
    object(name, def = {}) { return has(name) && bag[name] && typeof bag[name] === "object" ? bag[name] : def; },
  };
}

const Progress = {
  report(percent, message = "") { __flow.progress(Number(percent), String(message)); },
  tick(index, total, message = "") {
    if (total > 0) __flow.progress((index / total) * 100, String(message));
  },
  step(current, total, message = "") { this.tick(current, total, message); },
  log(message) { __flow.log("info", String(message)); },
};
function progress(fraction, message = "") {
  __flow.progress(Math.max(0, Math.min(1, Number(fraction))) * 100, String(message));
}
const Logger = {
  log(...args) { __flow.log("info", args.map(String).join(" ")); },
  info(...args) { __flow.log("info", args.map(String).join(" ")); },
  warn(...args) { __flow.log("warn", args.map(String).join(" ")); },
  error(...args) { __flow.log("error", args.map(String).join(" ")); },
  debug(...args) { __flow.log("debug", args.map(String).join(" ")); },
};
const Random = {
  hash2(x, z, seed = 0) {
    let h = (Math.imul(x | 0, 374761393) + Math.imul(z | 0, 668265263) + Math.imul(seed | 0, 1442695041)) | 0;
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
  },
  hash3(x, y, z, seed = 0) {
    let h = (Math.imul(x | 0, 374761393) + Math.imul(y | 0, 668265263) + Math.imul(z | 0, 2147483647) + Math.imul(seed | 0, 1442695041)) | 0;
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
  },
  seeded(seed = 1) {
    let s = (seed | 0) || 1;
    return () => {
      s = (s + 0x6D2B79F5) | 0;
      let t = Math.imul(s ^ (s >>> 15), 1 | s);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  },
};
const Calculator = {
  PI: Math.PI,
  E: Math.E,
  TAU: Math.PI * 2,
  clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); },
  lerp(a, b, t) { return a + (b - a) * t; },
  remap(v, inMin, inMax, outMin, outMax) {
    const t = inMax === inMin ? 0 : (v - inMin) / (inMax - inMin);
    return outMin + (outMax - outMin) * t;
  },
  degToRad(d) { return (d * Math.PI) / 180; },
  radToDeg(r) { return (r * 180) / Math.PI; },
  distance2D(x1, y1, x2, y2) { return Math.hypot(x2 - x1, y2 - y1); },
  distance3D(x1, y1, z1, x2, y2, z2) { return Math.hypot(x2 - x1, y2 - y1, z2 - z1); },
};
const Easing = {
  linear: (t) => t,
  easeInQuad: (t) => t * t,
  easeOutQuad: (t) => t * (2 - t),
  easeInOutQuad: (t) => (t < 0.5 ? 2 * t * t : -1 + (4 - 2 * t) * t),
  smoothstep: (t) => { const c = Math.max(0, Math.min(1, t)); return c * c * (3 - 2 * c); },
};
const Table = {
  toCsv(rows) {
    if (!Array.isArray(rows) || rows.length === 0) return "";
    const cols = Object.keys(rows[0]);
    const esc = (v) => {
      const s = v == null ? "" : String(v);
      return /[",\\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    return [cols.join(","), ...rows.map((r) => cols.map((c) => esc(r[c])).join(","))].join("\\n");
  },
};
function __u8ToB64(bytes) {
  return __flow.bytesToBase64(bytes);
}
function __encodeForHost(v, depth, seen) {
  if (depth > 20 || v === null || v === undefined || typeof v !== "object") return v;
  if (typeof Grid === "function" && v instanceof Grid) {
    v.__flush();
    return { id: v.id };
  }
  if (v instanceof Uint8Array) {
    if (!seen) seen = new Map();
    let id = seen.get(v);
    if (!id) {
      id = __flow.registerBytes(v);
      seen.set(v, id);
    }
    return { __flowBytesId: id };
  }
  if (!seen) seen = new Map();
  if (Array.isArray(v)) return v.map((item) => __encodeForHost(item, depth + 1, seen));
  const out = {};
  for (const k of Object.keys(v)) out[k] = __encodeForHost(v[k], depth + 1, seen);
  return out;
}
const Blocks = {
  image: (file, width) => __flow.blocksImage(__encodeForHost(file, 0), width),
  skin: (username) => __flow.blocksSkin(username),
  palette(choice) {
    const res = __flow.blocksPalette(choice ?? {});
    return { palette: new Palette(res.paletteId), ids: res.ids, replace: res.replace };
  },
  pixelArt(image, palette, orientationOrOpts, dither) {
    const palArg = palette instanceof Palette
      ? { paletteId: palette.id, replace: {} }
      : (palette && typeof palette === "object"
          ? { paletteId: palette.palette instanceof Palette ? palette.palette.id : palette.palette, replace: palette.replace ?? {} }
          : { paletteId: palette, replace: {} });
    return new Build(__flow.blocksPixelArt(__encodeForHost(image, 0), palArg, orientationOrOpts, dither));
  },
  measure(build) {
    const bid = build instanceof Build ? build.id : (build && typeof build === "object" && typeof build.id === "string" ? build.id : String(build));
    return __flow.blocksMeasure(bid);
  },
  export(build, format = "schem") {
    const bid = build instanceof Build ? build.id : (build && typeof build === "object" && typeof build.id === "string" ? build.id : String(build));
    return __flow.blocksExport(bid, String(format ?? "schem"));
  },
  voxelizeModel(file, palette, opts = {}) {
    const palArg = palette instanceof Palette
      ? { paletteId: palette.id, ids: [], replace: {} }
      : (palette && typeof palette === "object"
          ? {
              paletteId: palette.palette instanceof Palette ? palette.palette.id : palette.palette,
              ids: Array.isArray(palette.ids) ? palette.ids : [],
              replace: palette.replace ?? {},
            }
          : { paletteId: palette, ids: [], replace: {} });
    const res = __flow.blocksVoxelizeModel(__encodeForHost(file, 0), palArg, opts ?? {});
    return { schematic: new Build(res.schematicId), planned_dimensions: res.planned_dimensions };
  },
  extrudeFootprints(buildings, baseBlock = "minecraft:grass_block", name = "Building footprints") {
    return new Build(__flow.blocksExtrudeFootprints(buildings, String(baseBlock), String(name)));
  },
};
const Bytes = {
  read(file) {
    if (file instanceof Uint8Array) return file;
    if (typeof file === "string") return __flow.bytesFromBase64(file);
    if (!file || typeof file !== "object") throw new Error("Choose a file first.");
    if (file.data instanceof Uint8Array) return file.data;
    if (typeof file.data === "string") return __flow.bytesFromBase64(file.data);
    if (typeof file.base64 === "string") return __flow.bytesFromBase64(file.base64);
    if (Array.isArray(file.data)) return Uint8Array.from(file.data);
    throw new Error("The file has no readable bytes.");
  },
  text: (bytes) => (bytes instanceof Uint8Array ? __flow.bytesToUtf8(__u8ToB64(bytes), true) : __flow.bytesToUtf8(bytes, false)),
  fromBase64: (b64) => __flow.bytesFromBase64(String(b64 ?? "")),
  toBase64: (bytes) => (bytes instanceof Uint8Array ? __u8ToB64(bytes) : __flow.bytesToBase64(bytes)),
  fromUtf8: (text) => __flow.bytesFromUtf8(String(text ?? "")),
  toUtf8: (bytes) => (bytes instanceof Uint8Array ? __flow.bytesToUtf8(__u8ToB64(bytes), true) : __flow.bytesToUtf8(bytes, false)),
  fromHex: (hex) => {
    const clean = String(hex ?? "").replace(/[^0-9a-fA-F]/g, "");
    const out = new Uint8Array(Math.floor(clean.length / 2));
    for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    return out;
  },
  toHex: (bytes) => {
    const arr = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes ?? []);
    let out = "";
    for (let i = 0; i < arr.length; i++) out += arr[i].toString(16).padStart(2, "0");
    return out;
  },
  concat: (...chunks) => {
    let total = 0;
    const list = chunks.map((c) => (c instanceof Uint8Array ? c : Uint8Array.from(c ?? [])));
    for (const c of list) total += c.length;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of list) { out.set(c, offset); offset += c.length; }
    return out;
  },
};
const Schemati = {
  searchSchematics: (opts) => __flow.schematiSearch(opts ?? {}),
  async getSchematic(idOrSlug, opts) {
    const id = await __flow.schematiGetSchematic(String(idOrSlug), opts ?? {});
    return new Build(id);
  },
  getSchematicData: (idOrSlug, opts) => __flow.schematiGetSchematicData(String(idOrSlug), opts ?? {}),
  getTags: () => __flow.schematiGetTags(),
  uploadSchematic(schematic, opts) {
    const payload = schematic instanceof Build ? { __buildId: schematic.id } : schematic;
    return __flow.schematiUploadSchematic(payload, opts ?? {});
  },
  async loadSchematic(idOrSlug) {
    const res = await __flow.schematiLoadSchematic(String(idOrSlug));
    return { schematic: new Build(res.schematicId), name: res.name };
  },
  displayId: (item) => (item && (item.shortId || item.id)) ? String(item.shortId || item.id) : "",
};
const __IMAGE_PALETTES = {
  grayscale: [[0, 0, 0, 0], [1, 255, 255, 255]],
  viridis: [[0, 68, 1, 84], [0.25, 59, 82, 139], [0.5, 33, 145, 140], [0.75, 94, 201, 98], [1, 253, 231, 37]],
  terrain: [[0, 18, 49, 89], [0.35, 60, 110, 160], [0.45, 194, 178, 128], [0.6, 76, 140, 74], [0.8, 110, 95, 80], [1, 245, 245, 245]],
  magma: [[0, 0, 0, 4], [0.33, 87, 16, 110], [0.66, 222, 73, 104], [1, 252, 253, 191]],
};
function __samplePalette(stops, t) {
  const c = Math.max(0, Math.min(1, t));
  for (let i = 1; i < stops.length; i++) {
    if (c <= stops[i][0]) {
      const [t0, r0, g0, b0] = stops[i - 1];
      const [t1, r1, g1, b1] = stops[i];
      const f = t1 === t0 ? 0 : (c - t0) / (t1 - t0);
      return [Math.round(r0 + (r1 - r0) * f), Math.round(g0 + (g1 - g0) * f), Math.round(b0 + (b1 - b0) * f)];
    }
  }
  const last = stops[stops.length - 1];
  return [last[1], last[2], last[3]];
}
class Image {
  constructor(width, height, data) {
    this.width = width | 0;
    this.height = height | 0;
    if (this.width <= 0 || this.height <= 0) {
      throw new RangeError("Image dimensions must be positive (" + this.width + "x" + this.height + ")");
    }
    const byteLen = this.width * this.height * 4;
    if (data instanceof Uint8Array) {
      this.data = data;
    } else if (byteLen <= 10_000_000) {
      this.data = new Uint8Array(byteLen);
    } else if (byteLen <= 64_000_000) {
      this.data = __flow.allocBytes(byteLen);
    } else {
      throw new RangeError(
        "Image " + this.width + "x" + this.height + " (" + Math.round(byteLen / 1048576) +
        " MiB) exceeds the 64 MB image buffer limit (~4000x4000 max)."
      );
    }
  }
  static create(width, height) { return new Image(width, height); }
  static blank(width = 1, height = 1) { return new Image(Math.max(1, width), Math.max(1, height)); }
  static palettes() { return Object.keys(__IMAGE_PALETTES); }
  static ramp(stops, t) {
    if (!stops || stops.length === 0) return [0, 0, 0];
    if (stops.length === 1) return stops[0];
    const c = Math.max(0, Math.min(1, t));
    const s = c * (stops.length - 1);
    const i = Math.min(stops.length - 2, Math.floor(s));
    const f = s - i;
    const a = stops[i], b = stops[i + 1];
    return [Math.round(a[0] + (b[0] - a[0]) * f), Math.round(a[1] + (b[1] - a[1]) * f), Math.round(a[2] + (b[2] - a[2]) * f)];
  }
  static fromField(field, palette = "viridis", options = {}) {
    if (field instanceof Grid) {
      field.__flush();
      const rgba = __flow.gridToRgba(field.id, String(palette || "viridis"));
      return new Image(field.width, field.height, rgba);
    }
    const h = Array.isArray(field) ? field.length : 0;
    const w = h > 0 && Array.isArray(field[0]) ? field[0].length : 0;
    if (w === 0 || h === 0) return Image.blank();
    let lo = Infinity, hi = -Infinity;
    if (options.normalize !== false) {
      for (let z = 0; z < h; z++) for (let x = 0; x < w; x++) {
        const v = field[z][x];
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
    } else { lo = 0; hi = 1; }
    const span = hi === lo ? 1 : hi - lo;
    const stops = __IMAGE_PALETTES[palette] || __IMAGE_PALETTES.viridis;
    const img = new Image(w, h);
    for (let z = 0; z < h; z++) {
      for (let x = 0; x < w; x++) {
        const [r, g, b] = __samplePalette(stops, (field[z][x] - lo) / span);
        img.setPixel(x, z, r, g, b, 255);
      }
    }
    return img;
  }
  setPixel(x, y, r, g, b, a = 255) {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) return this;
    const i = (y * this.width + x) * 4;
    this.data[i] = r & 255; this.data[i + 1] = g & 255; this.data[i + 2] = b & 255; this.data[i + 3] = a & 255;
    return this;
  }
  getPixel(x, y) {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) return [0, 0, 0, 0];
    const i = (y * this.width + x) * 4;
    return [this.data[i], this.data[i + 1], this.data[i + 2], this.data[i + 3]];
  }
  fill(r, g, b, a = 255) {
    for (let i = 0; i < this.data.length; i += 4) {
      this.data[i] = r & 255; this.data[i + 1] = g & 255; this.data[i + 2] = b & 255; this.data[i + 3] = a & 255;
    }
    return this;
  }
  fillRect(x, y, w, h, r, g, b, a = 255) {
    const x0 = Math.max(0, x | 0);
    const y0 = Math.max(0, y | 0);
    const x1 = Math.min(this.width, (x | 0) + (w | 0));
    const y1 = Math.min(this.height, (y | 0) + (h | 0));
    const rb = r & 255, gb = g & 255, bb = b & 255, ab = a & 255;
    const d = this.data;
    const stride = this.width * 4;
    for (let py = y0; py < y1; py++) {
      let idx = py * stride + x0 * 4;
      for (let px = x0; px < x1; px++) {
        d[idx] = rb; d[idx + 1] = gb; d[idx + 2] = bb; d[idx + 3] = ab;
        idx += 4;
      }
    }
    return this;
  }
}
function __mcXyz(pos) { return Array.isArray(pos) ? pos : [pos.x, pos.y, pos.z]; }
function __snbt(v) {
  if (Array.isArray(v)) return "[" + v.map(__snbt).join(",") + "]";
  if (v && typeof v === "object") return "{" + Object.entries(v).map(([k, val]) => k + ":" + __snbt(val)).join(",") + "}";
  if (typeof v === "number") return Number.isInteger(v) ? String(v) : v + "f";
  return '"' + String(v).replace(/"/g, '\\\\"') + '"';
}
class McfunctionBuilder {
  constructor() { this._lines = []; }
  comment(text) { this._lines.push("# " + String(text)); return this; }
  raw(cmd) { this._lines.push(String(cmd)); return this; }
  setblock(pos, block, relative = true) {
    const [x, y, z] = __mcXyz(pos);
    const p = relative ? ("~" + x + " ~" + y + " ~" + z) : (x + " " + y + " " + z);
    this._lines.push("setblock " + p + " " + __normalizeBlock(block));
    return this;
  }
  fill(from, to, block, relative = true) {
    const [x1, y1, z1] = __mcXyz(from);
    const [x2, y2, z2] = __mcXyz(to);
    const fmt = (x, y, z) => (relative ? ("~" + x + " ~" + y + " ~" + z) : (x + " " + y + " " + z));
    this._lines.push("fill " + fmt(x1, y1, z1) + " " + fmt(x2, y2, z2) + " " + __normalizeBlock(block));
    return this;
  }
  summonBlockDisplay(pos, block, scale = 0.1, tag) {
    const [x, y, z] = __mcXyz(pos);
    const nbt = {
      block_state: { Name: __normalizeBlock(block) },
      transformation: { left_rotation: [0, 0, 0, 1], right_rotation: [0, 0, 0, 1], translation: [x, y, z], scale: [scale, scale, scale] },
    };
    if (tag) nbt.Tags = [tag];
    this._lines.push("summon block_display ~ ~ ~ " + __snbt(nbt));
    return this;
  }
  killTagged(tag) { this._lines.push("kill @e[tag=" + String(tag) + "]"); return this; }
  size() { return this._lines.length; }
  toString() { return this._lines.join("\\n") + "\\n"; }
}
const Mcfunction = { builder: () => new McfunctionBuilder() };
function __memoSafeInput(v, depth) {
  if (depth > 12 || v === null || v === undefined || typeof v !== "object") return v;
  if (typeof Grid === "function" && v instanceof Grid) {
    v.__flush();
    return { id: v.id };
  }
  if (v instanceof Uint8Array) {
    return { __u8Sig: __flow.bytesHash(v) };
  }
  if (Array.isArray(v)) return v.map((item) => __memoSafeInput(item, depth + 1));
  const out = {};
  for (const k of Object.keys(v)) out[k] = __memoSafeInput(v[k], depth + 1);
  return out;
}
function __hasUint8Array(v, depth) {
  if (depth > 12 || v === null || v === undefined || typeof v !== "object") return false;
  if (typeof Grid === "function" && v instanceof Grid) return false;
  if (v instanceof Uint8Array) return true;
  if (Array.isArray(v)) return v.some((item) => __hasUint8Array(item, depth + 1));
  for (const k of Object.keys(v)) {
    if (__hasUint8Array(v[k], depth + 1)) return true;
  }
  return false;
}
async function __export_value(value, format, filename) {
  return __flow.exportValue(__encodeForHost(value, 0), String(format || "schem"), String(filename || "output"));
}
async function __node_memo(nodeId, codeHash, inputVal, fn) {
  const safeIn = __memoSafeInput(inputVal, 0);
  const hit = __flow.cacheLookup(nodeId, codeHash, safeIn);
  if (hit && hit.hit) return __hydrateValue(hit.value);
  const out = await fn();
  if (!__hasUint8Array(out, 0)) {
    __flow.cacheStore(nodeId, codeHash, safeIn, __memoSafeInput(out, 0));
  }
  return out;
}
const __hostNow = () => __flow.now();
const globalThis = Object.freeze({
  Math,
  JSON,
  Number,
  String,
  Boolean,
  Array,
  Object,
  Date,
  Map,
  Set,
  Uint8Array,
});
`;

/** Convert any host input value (native Schematic, SchematicData, Grid2D, Field, etc.) into a Psychoscript-safe value. */
function dehydrateInputsForVm(
  value: unknown,
  session: NucleationScriptSession,
  nuc: any,
  handleTokens?: Map<string, string>,
  depth = 0,
): unknown {
  if (depth > 16 || value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }

  // Serialized SchematicData ({ format, data: Uint8Array | string }) -> load into native Schematic handle
  if (isSchematicData(value) && nuc?.Schematic) {
    const rawData = value.data as unknown;
    const bytes =
      rawData instanceof Uint8Array
        ? rawData
        : typeof rawData === 'string'
          ? base64ToBytes(rawData)
          : new Uint8Array(rawData as ArrayBuffer);
    const native =
      value.format === 'litematic'
        ? nuc.Schematic.fromLitematic(bytes)
        : nuc.Schematic.fromData(bytes);
    const id = session.registerSchematic(native);
    if (handleTokens) {
      let h = 0x811c9dc5;
      for (let i = 0; i < bytes.length; i++) {
        h ^= bytes[i];
        h = Math.imul(h, 0x01000193);
      }
      handleTokens.set(id, `in:${value.format}:${bytes.length}:${(h >>> 0).toString(36)}`);
    }
    return { __nucHandle: id, __nucKind: 'build' };
  }

  // Compat SchematicWrapper ({ native }) or raw native Schematic
  const maybeRaw = (value as { native?: unknown }).native ?? value;
  if (isNativeSchematic(maybeRaw)) {
    const cowSupported = typeof (session as any).markSchematicShared === 'function';
    const id = (session as any).registerSchematic(maybeRaw, cowSupported ? { shared: true } : undefined);
    return { __nucHandle: id, __nucKind: 'build' };
  }

  const ntype = nativeValueType(maybeRaw);
  if (ntype === 'Grid2D') {
    const id = `grd_${session.nextId++}`;
    session.grids.set(id, maybeRaw);
    return { __nucHandle: id, __nucKind: 'grid' };
  }
  if (ntype === 'Field') {
    const id = `fld_${session.nextId++}`;
    session.fields.set(id, maybeRaw);
    return { __nucHandle: id, __nucKind: 'field' };
  }
  if (ntype === 'TickSimulation') {
    const id = `sim_${session.nextId++}`;
    session.sims.set(id, maybeRaw);
    return { __nucHandle: id, __nucKind: 'sim' };
  }
  if (ntype === 'Palette') {
    const id = `pal_${session.nextId++}`;
    session.palettes.set(id, maybeRaw);
    return { __nucHandle: id, __nucKind: 'palette' };
  }
  if (ntype === 'BuildAnimation') {
    const animations = ((session as any).animations ??= new Map<string, unknown>());
    const id = `anim_${session.nextId++}`;
    animations.set(id, maybeRaw);
    return { __nucHandle: id, __nucKind: 'animation' };
  }

  if (Array.isArray(value)) {
    return value.map((item) => dehydrateInputsForVm(item, session, nuc, handleTokens, depth + 1));
  }

  const proto = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = dehydrateInputsForVm(v, session, nuc, handleTokens, depth + 1);
    }
    return out;
  }
  return value;
}

/** Unwrap any Psychoscript-returned Build/Grid/Field/Sim/Palette wrapper back to the real native Nucleation object. */
function rehydrateOutputsFromVm(
  value: unknown,
  session: NucleationScriptSession,
  depth = 0,
): unknown {
  if (depth > 20 || value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (value instanceof Uint8Array || ArrayBuffer.isView(value)) return value;

  // Prelude class instances (`Build`, `Grid`, `Field`, `Sim`, `Palette`) come back from Psychoscript as `{ id: "sch_1" }`.
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length === 1 && keys[0] === 'id' && typeof obj.id === 'string') {
    const id = obj.id;
    if (session.schematics.has(id)) return session.getSchematic(id); // auto-flushes setBlocksRaw!
    if (session.grids.has(id)) return session.getGrid(id);
    if (session.fields.has(id)) return session.getField(id);
    if (session.sims.has(id)) return session.getSim(id);
    if (session.palettes.has(id)) return session.getPalette(id);
    const animations = (session as any).animations as Map<string, unknown> | undefined;
    if (animations?.has(id)) return animations.get(id);
  }
  // Host-registered VM Uint8Array (`{ __flowBytesId }`) -> real Uint8Array (zero-base64 fast path)
  if (keys.length === 1 && keys[0] === '__flowBytesId' && typeof obj.__flowBytesId === 'string') {
    const store = (session as any).bytes as Map<string, Uint8Array> | undefined;
    const hit = store?.get(obj.__flowBytesId);
    if (hit) return hit;
  }
  // Legacy base64-encoded VM Uint8Array (`{ __flowBytesB64 }`) -> real Uint8Array
  if (keys.length === 1 && keys[0] === '__flowBytesB64' && typeof obj.__flowBytesB64 === 'string') {
    return base64ToBytes(obj.__flowBytesB64);
  }
  // McfunctionBuilder returned directly as `{ _lines: [...] }` -> string
  if (keys.length === 1 && keys[0] === '_lines' && Array.isArray(obj._lines)) {
    return (obj._lines as string[]).join('\n') + '\n';
  }
  // Image returned as `{ width, height, data: Uint8Array | { __flowBytesId } | { __flowBytesB64 } }` -> normalize to Uint8ClampedArray for viewers
  if (
    typeof obj.width === 'number' &&
    typeof obj.height === 'number' &&
    obj.data &&
    typeof obj.data === 'object'
  ) {
    const dataObj = obj.data as { __flowBytesId?: unknown; __flowBytesB64?: unknown };
    const rawData =
      obj.data instanceof Uint8Array
        ? obj.data
        : typeof dataObj.__flowBytesId === 'string'
          ? (((session as any).bytes as Map<string, Uint8Array> | undefined)?.get(dataObj.__flowBytesId) ?? null)
          : typeof dataObj.__flowBytesB64 === 'string'
            ? base64ToBytes(dataObj.__flowBytesB64)
            : null;
    if (rawData) {
      return {
        width: obj.width,
        height: obj.height,
        data: new Uint8ClampedArray(rawData.buffer, rawData.byteOffset, rawData.byteLength),
      };
    }
  }

  if (Array.isArray(value)) {
    return value.map((item) => rehydrateOutputsFromVm(item, session, depth + 1));
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k] = rehydrateOutputsFromVm(v, session, depth + 1);
  }
  return out;
}

/**
 * Execute compiled JS block/flow code inside a confined Psychoscript VM backed by
 * Nucleation WASM (`nucleation/script`) and optional host providers (`Blocks`, `Schemati`, `Progress`, `Logger`).
 */
export async function executeInPsychoscript(
  functionCode: string,
  inputs: Record<string, unknown> = {},
  contextProviders: ContextProviders = {},
  options: PsychoscriptExecuteOptions = {},
): Promise<unknown> {
  // Ensure Nucleation WASM is loaded once in trusted host scope before running user bytecode.
  let nuc = loadedNucleationModule() as Record<string, any> | null;
  if (!nuc) {
    try {
      await initializeSchematicProvider();
      nuc = loadedNucleationModule() as Record<string, any> | null;
    } catch {
      // Allow pure-JS scripts to run in unit tests even when WASM isn't loaded.
    }
  }

  const session = new NucleationScriptSession({ nuc: nuc ?? undefined });
  const handleTokens = new Map<string, string>();
  const vmInputs = dehydrateInputsForVm(inputs, session, nuc, handleTokens) as Record<string, unknown>;

  const logger = contextProviders.Logger as
    | { info?: (m: string) => void; warn?: (m: string) => void; error?: (m: string) => void; debug?: (m: string) => void; log?: (m: string) => void }
    | undefined;
  const progressObj = contextProviders.Progress as
    | { report?: (pct: number, msg?: string) => void }
    | undefined;
  const blocksHost = contextProviders.Blocks as Record<string, any> | undefined;
  const schematiHost = contextProviders.Schemati as Record<string, any> | undefined;

  const { __nuc } = buildPsychoscriptGlobals(session, Host as any, { onAsk: options.onAsk });
  const sharedGrids = new Set<string>();
  // CoW guard for Grid.set(): detach a memoized Grid2D before mutating a cell.
  __nuc.gridSet = Host.fn(([id, x, z, v]) => {
    const gid = String(id);
    if (sharedGrids.has(gid)) {
      const cur = session.getGrid(gid) as { scaleOffset?: (m: number, a: number) => unknown };
      if (typeof cur.scaleOffset === 'function') {
        session.grids.set(gid, cur.scaleOffset(1, 0));
      }
      sharedGrids.delete(gid);
    }
    const g = session.getGrid(gid) as { set(x: number, z: number, v: number): boolean };
    return Boolean(g.set(Number(x), Number(z), Number(v)));
  });

  const hostNowFn =
    typeof contextProviders.__hostNow === 'function'
      ? (contextProviders.__hostNow as () => number)
      : () => performance.now();

  const textEncoder = new TextEncoder();
  const textDecoder = new TextDecoder();
  const useNodeCache = options.useNodeCache !== false;

  const __flow = {
    getInputs: Host.fn(() => vmInputs),
    decodeSchematic: Host.fn(([bytes, format]) => {
      if (!nuc?.Schematic) throw Host.fail('Unavailable', 'Nucleation WASM is not loaded');
      const arr =
        bytes instanceof Uint8Array
          ? bytes
          : typeof bytes === 'string'
            ? base64ToBytes(bytes)
            : Uint8Array.from((bytes as ArrayLike<number>) ?? []);
      const fmt = String(format ?? '').toLowerCase();
      const native =
        fmt === 'snapshot' && typeof nuc.Schematic.fromSnapshot === 'function'
          ? nuc.Schematic.fromSnapshot(arr)
          : fmt === 'litematic'
            ? nuc.Schematic.fromLitematic(arr)
            : fmt === 'mcstructure' && typeof nuc.Schematic.fromMcstructure === 'function'
              ? nuc.Schematic.fromMcstructure(arr)
              : nuc.Schematic.fromData(arr);
      return session.registerSchematic(native);
    }),
    exportValue: Host.fn(([rawValue, rawFormat, rawFilename]) => {
      session.flushAll();
      const format = String(rawFormat ?? 'schem').toLowerCase().replace(/^\./, '');
      const baseName = String(rawFilename ?? 'output').replace(/\.[^/.]+$/, '') || 'output';
      const value = rehydrateOutputsFromVm(rawValue, session);

      if (format === 'zip') {
        const entries: Array<{ name: string; bytes: Uint8Array }> = [];
        if (Array.isArray(value)) {
          value.forEach((item, idx) => {
            if (item && typeof item === 'object' && 'name' in (item as object) && 'value' in (item as object)) {
              const e = item as { name: string; value: unknown; format?: string };
              const blob = encodeWireBlob(e.value, { format: e.format, name: e.name });
              entries.push({ name: e.name.includes('.') ? e.name : blob.filename || e.name, bytes: blob.bytes });
            } else {
              const blob = encodeWireBlob(item, { name: `item_${idx}` });
              entries.push({ name: blob.filename || `item_${idx}.${blob.format}`, bytes: blob.bytes });
            }
          });
        } else if (value && typeof value === 'object' && !isNativeSchematic(value) && !nativeValueType(value)) {
          for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
            if (v === undefined || v === null) continue;
            const extMatch = /\.([a-zA-Z0-9]+)$/.exec(k);
            const blob = encodeWireBlob(v, {
              format: extMatch ? extMatch[1] : undefined,
              name: k.replace(/\.[^/.]+$/, ''),
            });
            entries.push({ name: extMatch ? k : blob.filename || `${k}.${blob.format}`, bytes: blob.bytes });
          }
        } else {
          const blob = encodeWireBlob(value, { name: baseName });
          entries.push({ name: blob.filename || `${baseName}.${blob.format}`, bytes: blob.bytes });
        }
        const zipBytes = createZipArchive(entries);
        return {
          format: 'zip',
          filename: `${baseName}.zip`,
          data: zipBytes,
          base64: bytesToBase64(zipBytes),
          metadata: { name: `${baseName}.zip`, files: entries.map((e) => e.name), byteLength: zipBytes.byteLength },
        };
      }

      const blob = encodeWireBlob(value, { format, name: baseName });
      return {
        format: blob.format,
        filename: blob.filename || `${baseName}.${blob.format}`,
        data: blob.bytes,
        base64: bytesToBase64(blob.bytes),
        metadata: { name: blob.filename || `${baseName}.${blob.format}`, ...blob.meta },
      };
    }),
    cacheLookup: Host.fn(([nodeId, codeHash, inputVal]) => {
      if (!useNodeCache) return { hit: false };
      const id = String(nodeId);
      const hash = String(codeHash);
      const entry = nodeMemoCache.get(id);
      if (!entry || entry.codeHash !== hash) return { hit: false };
      const sig = computeInputSignature(inputVal, handleTokens);
      if (sig === null || sig !== entry.inputSig) return { hit: false };
      // Refresh LRU
      nodeMemoCache.delete(id);
      nodeMemoCache.set(id, entry);
      const dehydrated = dehydrateCachedOutputForVm(
        entry.value,
        session,
        nuc,
        handleTokens,
        sharedGrids,
        entry.contentToken,
      );
      return { hit: true, value: dehydrated };
    }),
    cacheStore: Host.fn(([nodeId, codeHash, inputVal, outputVal]) => {
      if (!useNodeCache) return false;
      const id = String(nodeId);
      const hash = String(codeHash);
      const sig = computeInputSignature(inputVal, handleTokens);
      if (sig === null) return false;
      session.flushAll();
      const cowSupported = typeof (session as any).markSchematicShared === 'function';
      const rehydrated = rehydrateOutputsFromVm(outputVal, session);
      if (containsMutableNativeHandle(rehydrated)) {
        return false;
      }
      const entryBlocks = estimateValueBlocks(rehydrated);
      if (entryBlocks > MAX_NODE_MEMO_BLOCKS) {
        // Huge schematic exceeds memo block budget: keep zero-copy passthrough
        // within this run without pinning it across future runs.
        const existing = nodeMemoCache.get(id);
        if (existing) {
          nodeMemoTotalBlocks = Math.max(0, nodeMemoTotalBlocks - existing.blockCount);
          nodeMemoCache.delete(id);
        }
        return false;
      }
      markVmOutputHandlesShared(outputVal, session, sharedGrids);
      const snapshot = snapshotValueForCache(rehydrated, nuc, cowSupported);
      const contentToken = `m${nodeMemoCounter++}`;
      tagVmOutputHandles(outputVal, handleTokens, contentToken);

      const prev = nodeMemoCache.get(id);
      if (prev) {
        nodeMemoTotalBlocks = Math.max(0, nodeMemoTotalBlocks - prev.blockCount);
        nodeMemoCache.delete(id);
      }
      while (
        nodeMemoCache.size >= MAX_NODE_MEMO_ENTRIES ||
        (nodeMemoCache.size > 0 && nodeMemoTotalBlocks + entryBlocks > MAX_NODE_MEMO_BLOCKS)
      ) {
        const oldestKey = nodeMemoCache.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = nodeMemoCache.get(oldestKey);
        if (oldest) nodeMemoTotalBlocks = Math.max(0, nodeMemoTotalBlocks - oldest.blockCount);
        nodeMemoCache.delete(oldestKey);
      }
      nodeMemoCache.set(id, {
        codeHash: hash,
        inputSig: sig,
        contentToken,
        blockCount: entryBlocks,
        value: snapshot,
      });
      nodeMemoTotalBlocks += entryBlocks;
      return true;
    }),
    now: Host.fn(() => {
      try {
        return Number(hostNowFn());
      } catch (e) {
        throw Host.fail('ClockError', (e as Error)?.message ?? 'clock unavailable');
      }
    }),
    progress: Host.fn(([percent, message]) => {
      progressObj?.report?.(Number(percent), String(message ?? ''));
      return true;
    }),
    log: Host.fn(([level, message]) => {
      const msg = String(message ?? '');
      const lvl = String(level ?? 'info');
      if (lvl === 'error') logger?.error?.(msg);
      else if (lvl === 'warn') logger?.warn?.(msg);
      else if (lvl === 'debug') logger?.debug?.(msg);
      else (logger?.info ?? logger?.log)?.(msg);
      return true;
    }),
    allocBytes: Host.fn(([byteLen]) => {
      const n = Math.max(0, Math.trunc(Number(byteLen)));
      if (n > 64_000_000) throw Host.fail('RangeError', `Image buffer too large (${n} bytes)`);
      return new Uint8Array(n);
    }),
    registerBytes: Host.fn(([bytes]) => {
      const store: Map<string, Uint8Array> = ((session as any).bytes ??= new Map());
      const arr = bytes instanceof Uint8Array ? bytes : Uint8Array.from((bytes as ArrayLike<number>) ?? []);
      const id = `u8_${session.nextId++}`;
      store.set(id, arr);
      return id;
    }),
    bytesHash: Host.fn(([bytes]) => {
      const arr = bytes instanceof Uint8Array ? bytes : Uint8Array.from((bytes as ArrayLike<number>) ?? []);
      let h = 2166136261;
      for (let i = 0; i < arr.length; i++) {
        h ^= arr[i];
        h = Math.imul(h, 16777619);
      }
      return `${arr.length}:${(h >>> 0).toString(36)}`;
    }),
    bytesFromBase64: Host.fn(([b64]) => base64ToBytes(String(b64 ?? ''))),
    bytesToBase64: Host.fn(([bytes]) => {
      const arr = bytes instanceof Uint8Array ? bytes : Uint8Array.from((bytes as ArrayLike<number>) ?? []);
      return bytesToBase64(arr);
    }),
    bytesFromUtf8: Host.fn(([text]) => textEncoder.encode(String(text ?? ''))),
    bytesToUtf8: Host.fn(([bytes, isB64]) => {
      const arr = isB64 && typeof bytes === 'string'
        ? base64ToBytes(bytes)
        : bytes instanceof Uint8Array
          ? bytes
          : Uint8Array.from((bytes as ArrayLike<number>) ?? []);
      return textDecoder.decode(arr);
    }),
    gridReadBuf: Host.fn(([gridId]) => {
      const grid = session.getGrid(String(gridId)) as {
        width(): number;
        height(): number;
        copyDataInto(out: Float32Array): number;
      };
      const w = grid.width();
      const h = grid.height();
      const buf = new Float32Array(w * h);
      grid.copyDataInto(buf);
      return { w, h, data: Array.from(buf) };
    }),
    gridWriteBuf: Host.fn(([gridId, width, height, values]) => {
      if (!nuc?.Grid2D) throw Host.fail('Unavailable', 'Nucleation Grid2D is not loaded');
      const id = String(gridId);
      const w = Math.max(1, Math.trunc(Number(width)));
      const h = Math.max(1, Math.trunc(Number(height)));
      const arr = values instanceof Float32Array ? values : Float32Array.from((values as ArrayLike<number>) ?? []);
      const next = nuc.Grid2D.fromSlice(w, h, arr);
      session.grids.set(id, next);
      return true;
    }),
    gridToArray: Host.fn(([gridId]) => {
      const grid = session.getGrid(String(gridId)) as {
        width(): number;
        height(): number;
        copyDataInto(out: Float32Array): number;
      };
      const len = grid.width() * grid.height();
      const buf = new Float32Array(len);
      grid.copyDataInto(buf);
      return Array.from(buf);
    }),
    gridFromArray: Host.fn(([width, height, values]) => {
      if (!nuc?.Grid2D) throw Host.fail('Unavailable', 'Nucleation Grid2D is not loaded');
      const w = Math.max(1, Math.trunc(Number(width)));
      const h = Math.max(1, Math.trunc(Number(height)));
      const arr = values instanceof Float32Array ? values : Float32Array.from((values as ArrayLike<number>) ?? []);
      const grid = nuc.Grid2D.fromSlice(w, h, arr);
      const id = `grd_${session.nextId++}`;
      session.grids.set(id, grid);
      return id;
    }),
    gridToRgba: Host.fn(([gridId, paletteName]) => {
      const grid = session.getGrid(String(gridId)) as {
        width(): number;
        height(): number;
        copyRgbaInto(buf: Uint8Array, colormap: unknown): number;
      };
      const cm = nuc?.GridColormap;
      const p = String(paletteName ?? 'viridis').toLowerCase();
      const colormap =
        p === 'terrain'
          ? cm?.Terrain
          : p === 'grayscale' || p === 'gray'
            ? cm?.Grayscale
            : p === 'magma' || p === 'heat'
              ? cm?.Heat
              : cm?.Viridis;
      const buf = new Uint8Array(grid.width() * grid.height() * 4);
      grid.copyRgbaInto(buf, colormap ?? cm?.Viridis);
      return buf;
    }),
    schematiSearch: Host.fn(
      async ([opts]) => {
        if (!schematiHost?.searchSchematics) {
          throw Host.fail('Unavailable', 'Schemati.searchSchematics is not available in this environment');
        }
        return await schematiHost.searchSchematics(opts ?? {});
      },
      { type: 'async' },
    ),
    schematiGetSchematic: Host.fn(
      async ([idOrSlug, opts]) => {
        if (!schematiHost?.getSchematicData) {
          throw Host.fail('Unavailable', 'Schemati.getSchematic is not available in this environment');
        }
        if (!nuc?.Schematic) throw Host.fail('Unavailable', 'Nucleation WASM is not loaded');
        const { data, format } = await schematiHost.getSchematicData(String(idOrSlug), opts ?? {});
        const native =
          format === 'litematic'
            ? nuc.Schematic.fromLitematic(data)
            : nuc.Schematic.fromData(data);
        return session.registerSchematic(native);
      },
      { type: 'async' },
    ),
    schematiGetSchematicData: Host.fn(
      async ([idOrSlug, opts]) => {
        if (!schematiHost?.getSchematicData) {
          throw Host.fail('Unavailable', 'Schemati.getSchematicData is not available in this environment');
        }
        return await schematiHost.getSchematicData(String(idOrSlug), opts ?? {});
      },
      { type: 'async' },
    ),
    schematiGetTags: Host.fn(
      async () => {
        if (!schematiHost?.getTags) {
          throw Host.fail('Unavailable', 'Schemati.getTags is not available in this environment');
        }
        return await schematiHost.getTags();
      },
      { type: 'async' },
    ),
    schematiUploadSchematic: Host.fn(
      async ([payload, opts]) => {
        if (!schematiHost?.uploadSchematic) {
          throw Host.fail('Unavailable', 'Schemati.uploadSchematic is not available in this environment');
        }
        let target: unknown = payload;
        if (payload && typeof payload === 'object' && typeof (payload as { __buildId?: string }).__buildId === 'string') {
          const native = session.getSchematic((payload as { __buildId: string }).__buildId) as { toSchematicB64(): string };
          const bytes = base64ToBytes(native.toSchematicB64());
          target = { data: bytes };
        }
        return await schematiHost.uploadSchematic(target, opts ?? {});
      },
      { type: 'async' },
    ),
    schematiLoadSchematic: Host.fn(
      async ([idOrSlug]) => {
        if (!schematiHost?.getSchematicData) {
          throw Host.fail('Unavailable', 'Schemati.loadSchematic is not available in this environment');
        }
        if (!nuc?.Schematic) throw Host.fail('Unavailable', 'Nucleation WASM is not loaded');
        const { data, format, metadata } = await schematiHost.getSchematicData(String(idOrSlug));
        const native =
          format === 'litematic'
            ? nuc.Schematic.fromLitematic(data)
            : nuc.Schematic.fromData(data);
        return {
          schematicId: session.registerSchematic(native),
          name: metadata?.name ?? String(idOrSlug),
        };
      },
      { type: 'async' },
    ),
    blocksImage: Host.fn(
      async ([file, width]) => {
        if (!blocksHost?.image) throw Host.fail('Unavailable', 'Blocks.image is not available in this environment');
        const decoded = rehydrateOutputsFromVm(file, session);
        const img = await blocksHost.image(decoded, width);
        if (img && img.data && ArrayBuffer.isView(img.data) && !(img.data instanceof Uint8Array)) {
          return {
            width: img.width,
            height: img.height,
            data: new Uint8Array(img.data.buffer, img.data.byteOffset, img.data.byteLength),
          };
        }
        return img;
      },
      { type: 'async' },
    ),
    blocksSkin: Host.fn(
      async ([username]) => {
        if (!blocksHost?.skin) throw Host.fail('Unavailable', 'Blocks.skin is not available in this environment');
        const profile = await blocksHost.skin(String(username));
        if (profile?.image?.data && ArrayBuffer.isView(profile.image.data) && !(profile.image.data instanceof Uint8Array)) {
          return {
            ...profile,
            image: {
              width: profile.image.width,
              height: profile.image.height,
              data: new Uint8Array(
                profile.image.data.buffer,
                profile.image.data.byteOffset,
                profile.image.data.byteLength,
              ),
            },
          };
        }
        return profile;
      },
      { type: 'async' },
    ),
    blocksPalette: Host.fn(([choice]) => {
      try {
        let resolved: { palette: unknown; ids: string[]; replace: Record<string, string> } | null = null;
        if (blocksHost?.palette) {
          resolved = blocksHost.palette(choice ?? {});
        } else if (nuc?.Palette) {
          resolved = resolvePalette(nuc, choice ?? {});
        }
        if (!resolved?.palette) throw new Error('Nucleation Palette is not loaded');
        const id = `pal_${session.nextId++}`;
        session.palettes.set(id, resolved.palette);
        return {
          paletteId: id,
          ids: Array.isArray(resolved.ids) ? resolved.ids : [],
          replace: resolved.replace && typeof resolved.replace === 'object' ? resolved.replace : {},
        };
      } catch (err) {
        throw Host.fail('PaletteError', err instanceof Error ? err.message : String(err));
      }
    }),
    blocksPixelArt: Host.fn(([image, palArg, orientationOrOpts, ditherArg]) => {
      try {
        const decImage = rehydrateOutputsFromVm(image, session) as {
          width?: number;
          height?: number;
          data?: Uint8Array | Uint8ClampedArray | number[];
        } | null;
        if (!decImage || !decImage.data || !decImage.width || !decImage.height) {
          throw new Error('Blocks.pixelArt requires an image { width, height, data }');
        }
        if (!nuc) throw new Error('Nucleation WASM is not loaded');
        const palId =
          typeof palArg === 'string'
            ? palArg
            : palArg && typeof palArg === 'object'
              ? String((palArg as { paletteId?: string; id?: string }).paletteId ?? (palArg as { id?: string }).id ?? '')
              : '';
        const replace =
          palArg && typeof palArg === 'object' && (palArg as { replace?: Record<string, string> }).replace
            ? (palArg as { replace: Record<string, string> }).replace
            : {};
        const pal = palId && session.palettes.has(palId) ? session.getPalette(palId) : nuc.Palette?.concrete();
        if (!pal) throw new Error('Palette not available');

        const isOptsObj = orientationOrOpts && typeof orientationOrOpts === 'object';
        const orientStr = String(
          isOptsObj
            ? (orientationOrOpts as { orientation?: string }).orientation ?? 'wall'
            : orientationOrOpts ?? 'wall',
        ).toLowerCase();

        if (
          blocksHost?.pixelArt &&
          !isOptsObj &&
          (orientStr === 'wall' || orientStr === 'floor') &&
          typeof ditherArg !== 'string'
        ) {
          const res = blocksHost.pixelArt(
            decImage,
            { palette: pal, replace },
            orientStr,
            Boolean(ditherArg),
          );
          const native = (res as { native?: unknown })?.native ?? res;
          return session.registerSchematic(native);
        }

        const o = (isOptsObj ? orientationOrOpts : {}) as Record<string, unknown>;
        const orientation =
          orientStr === 'floor' || orientStr === 'floor_xz'
            ? nuc.ImageOrientation.FloorXz
            : orientStr === 'wall_zy'
              ? nuc.ImageOrientation.WallZy
              : nuc.ImageOrientation.WallXy;
        const rawDither = isOptsObj ? o.dither : ditherArg;
        const ditherStr = String(rawDither ?? 'none').toLowerCase();
        const dither =
          rawDither === false || ditherStr === 'none'
            ? nuc.ImageDither.None
            : ditherStr === 'bayer' || ditherStr === 'bayer4'
              ? nuc.ImageDither.Bayer4
              : nuc.ImageDither.FloydSteinberg;
        const raw = decImage.data;
        const bytes =
          raw instanceof Uint8Array
            ? raw
            : ArrayBuffer.isView(raw)
              ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
              : Uint8Array.from(raw);
        const schem = pal.quantizeRgbaToSchematic(
          bytes,
          Number(decImage.width),
          Number(decImage.height),
          orientation,
          dither,
          Number(o.alphaThreshold ?? 128),
        );
        if (Object.keys(replace).length > 0 && typeof schem.replaceBlocksJson === 'function') {
          schem.replaceBlocksJson(JSON.stringify(replace));
        }
        return session.registerSchematic(schem);
      } catch (err) {
        throw Host.fail('PixelArtError', err instanceof Error ? err.message : String(err));
      }
    }),
    blocksMeasure: Host.fn(([buildId]) => {
      try {
        const s = session.getSchematic(String(buildId)) as {
          tightDimensions(): { x: number; y: number; z: number };
          countBlocksJson(): string;
          blockCount(): number;
        };
        const d = s.tightDimensions();
        const blocks = JSON.parse(s.countBlocksJson()) as Record<string, number>;
        const count = Number(s.blockCount());
        return {
          dimensions: [d.x, d.y, d.z],
          block_count: count,
          blocks_used: blocks,
          palette_size: Object.keys(blocks).length,
          placed: count,
        };
      } catch (err) {
        throw Host.fail('MeasureError', err instanceof Error ? err.message : String(err));
      }
    }),
    blocksExport: Host.fn(([buildId, format]) => {
      try {
        const fmt = String(format ?? 'schem');
        if (!['schem', 'litematic'].includes(fmt)) throw new Error('Unsupported output format.');
        const s = session.getSchematic(String(buildId)) as {
          toSchematicB64(): string;
          toLitematicB64(): string;
        };
        return {
          base64: fmt === 'litematic' ? s.toLitematicB64() : s.toSchematicB64(),
          format: fmt,
        };
      } catch (err) {
        throw Host.fail('ExportError', err instanceof Error ? err.message : String(err));
      }
    }),
    blocksVoxelizeModel: Host.fn(([fileArg, palArg, optsArg]) => {
      try {
        if (!nuc?.Voxelizer) throw new Error('Nucleation Voxelizer is not loaded');
        const decodedFile = rehydrateOutputsFromVm(fileArg, session);
        const bytes = assetBytes(decodedFile);
        const glb = bytes.length >= 4 && bytes[0] === 0x67 && bytes[1] === 0x6c && bytes[2] === 0x54 && bytes[3] === 0x46;
        const text = glb ? '' : textDecoder.decode(bytes);
        if (!glb && !/^v\s/m.test(text)) throw new Error('That file is neither a GLB nor an OBJ.');

        const palId =
          typeof palArg === 'string'
            ? palArg
            : palArg && typeof palArg === 'object'
              ? String((palArg as { paletteId?: string; id?: string }).paletteId ?? (palArg as { id?: string }).id ?? '')
              : '';
        const pal = palId && session.palettes.has(palId) ? session.getPalette(palId) : nuc.Palette.materials();
        const ids =
          palArg && typeof palArg === 'object' && Array.isArray((palArg as { ids?: string[] }).ids)
            ? (palArg as { ids: string[] }).ids
            : [];
        const replace =
          palArg && typeof palArg === 'object' && (palArg as { replace?: Record<string, string> }).replace
            ? (palArg as { replace: Record<string, string> }).replace
            : {};

        const opts = (optsArg && typeof optsArg === 'object' ? optsArg : {}) as Record<string, unknown>;
        const model = glb ? nuc.Voxelizer.loadGlb(bytes) : nuc.Voxelizer.loadObj(text);
        const optionsJson = JSON.stringify({
          target_size: Number(opts.target_size ?? opts.size ?? 64),
          axis: String(opts.axis ?? opts.size_axis ?? 'longest'),
          hollow: opts.hollow !== undefined ? Boolean(opts.hollow) : opts.shell !== undefined ? Boolean(opts.shell) : true,
          lighting: opts.lighting ?? null,
          untextured_block: opts.untextured_block ?? ids[0] ?? 'minecraft:stone',
        });
        const plan = JSON.parse(model.planJson(optionsJson)) as { dimensions: number[]; error?: string };
        if (plan.error) throw new Error(plan.error);
        const schematic = model.toSchematic(optionsJson, pal, String(opts.name ?? 'model'));
        if (Object.keys(replace).length > 0 && typeof schematic.replaceBlocksJson === 'function') {
          schematic.replaceBlocksJson(JSON.stringify(replace));
        }
        return {
          schematicId: session.registerSchematic(schematic),
          planned_dimensions: plan.dimensions,
        };
      } catch (err) {
        throw Host.fail('VoxelizerError', err instanceof Error ? err.message : String(err));
      }
    }),
    blocksExtrudeFootprints: Host.fn(([buildingsArg, baseBlock, name]) => {
      try {
        if (!nuc?.Geo) throw new Error('Nucleation Geo is not loaded');
        const buildings = typeof buildingsArg === 'string' ? JSON.parse(buildingsArg) : buildingsArg;
        if (!Array.isArray(buildings)) {
          throw new Error('Footprints must be a JSON array of { polygon, height, block }.');
        }
        const schem = nuc.Geo.extrudeFootprints(
          JSON.stringify(buildings),
          normalizeBlockId(String(baseBlock ?? 'minecraft:grass_block')),
          String(name ?? 'Building footprints'),
        );
        return session.registerSchematic(schem);
      } catch (err) {
        throw Host.fail('GeoError', err instanceof Error ? err.message : String(err));
      }
    }),
    buildRotate: Host.fn(([buildId, axis, deg]) => {
      try {
        const id = String(buildId);
        const entry =
          typeof (session as any).ensureSchematicMutable === 'function'
            ? (session as any).ensureSchematicMutable(id)
            : { schem: session.getSchematic(id) };
        session.flushSchematic(id);
        const schem = entry.schem;
        const d = Number(deg);
        if (axis === 'x') schem.rotateSchematicX(d);
        else if (axis === 'z') schem.rotateSchematicZ(d);
        else schem.rotateSchematicY(d);
        return true;
      } catch (err) {
        throw Host.fail('BuildError', err instanceof Error ? err.message : String(err));
      }
    }),
    buildSetBlocks: Host.fn(([buildId, positions, block]) => {
      try {
        const id = String(buildId);
        const entry =
          typeof (session as any).ensureSchematicMutable === 'function'
            ? (session as any).ensureSchematicMutable(id)
            : { schem: session.getSchematic(id) };
        session.flushSchematic(id);
        const raw = Array.isArray(positions) ? positions : [];
        const flat: number[] = [];
        for (const item of raw) {
          if (Array.isArray(item)) {
            flat.push(Math.trunc(Number(item[0])), Math.trunc(Number(item[1])), Math.trunc(Number(item[2])));
          } else {
            flat.push(Math.trunc(Number(item)));
          }
        }
        if (flat.length > 0) {
          entry.schem.setBlocks(flat, normalizeBlockId(String(block)));
        }
        return true;
      } catch (err) {
        throw Host.fail('BuildError', err instanceof Error ? err.message : String(err));
      }
    }),
    buildSetBlockEntity: Host.fn(([buildId, x, y, z, entityId, snbt]) => {
      try {
        const id = String(buildId);
        const entry =
          typeof (session as any).ensureSchematicMutable === 'function'
            ? (session as any).ensureSchematicMutable(id)
            : { schem: session.getSchematic(id) };
        session.flushSchematic(id);
        entry.schem.setBlockEntity(
          Math.trunc(Number(x)),
          Math.trunc(Number(y)),
          Math.trunc(Number(z)),
          normalizeBlockId(String(entityId)),
          String(snbt ?? '{}'),
        );
        return true;
      } catch (err) {
        throw Host.fail('BuildError', err instanceof Error ? err.message : String(err));
      }
    }),
    buildSetBarrelSignal: Host.fn(([buildId, x, y, z, rawSignal, rawFacing]) => {
      try {
        const id = String(buildId);
        const entry =
          typeof (session as any).ensureSchematicMutable === 'function'
            ? (session as any).ensureSchematicMutable(id)
            : { schem: session.getSchematic(id) };
        session.flushSchematic(id);
        const ix = Math.trunc(Number(x));
        const iy = Math.trunc(Number(y));
        const iz = Math.trunc(Number(z));
        const sig = Math.max(0, Math.min(15, Math.round(Number(rawSignal) || 0)));
        const facing = ['up', 'down', 'north', 'south', 'east', 'west'].includes(String(rawFacing ?? 'up'))
          ? String(rawFacing ?? 'up')
          : 'up';
        entry.schem.setBlockFromString(ix, iy, iz, `minecraft:barrel[facing=${facing},open=false]`);
        // Exact 64-stack item counts in a 27-slot barrel for comparator signals 0..15
        // (valid in both Vanilla Minecraft and Nucleation mc-tick).
        const BARREL_ITEMS = [0, 1, 124, 247, 371, 494, 618, 741, 865, 988, 1111, 1235, 1358, 1482, 1605, 1728];
        let rem = BARREL_ITEMS[sig] ?? 0;
        const slots: string[] = [];
        let slot = 0;
        while (rem > 0 && slot < 27) {
          const cnt = Math.min(64, rem);
          slots.push(`{Slot:${slot}b,id:"minecraft:redstone",count:${cnt}b,Count:${cnt}b}`);
          rem -= cnt;
          slot++;
        }
        entry.schem.setBlockEntity(ix, iy, iz, 'minecraft:barrel', `{Items:[${slots.join(',')}]}`);
        return true;
      } catch (err) {
        throw Host.fail('BuildError', err instanceof Error ? err.message : String(err));
      }
    }),
    palForMaterial: Host.fn(([palId, transparent]) => {
      try {
        const pal = session.getPalette(String(palId)) as { forMaterial(t: boolean): unknown };
        const filtered = pal.forMaterial(Boolean(transparent));
        const id = `pal_${session.nextId++}`;
        session.palettes.set(id, filtered);
        return id;
      } catch (err) {
        throw Host.fail('PaletteError', err instanceof Error ? err.message : String(err));
      }
    }),
    palLen: Host.fn(([palId]) => {
      const pal = session.getPalette(String(palId)) as { len(): number };
      return Number(pal.len());
    }),
    simRecordTimeline: Host.fn(([simId]) => {
      (session.getSim(String(simId)) as { recordTimeline(): void }).recordTimeline();
      return true;
    }),
    simStopTimeline: Host.fn(([simId]) => {
      (session.getSim(String(simId)) as { stopTimeline(): void }).stopTimeline();
      return true;
    }),
    simTickCount: Host.fn(([simId]) => Number((session.getSim(String(simId)) as { tickCount(): number }).tickCount())),
    simMachineGraphJson: Host.fn(([simId]) =>
      String((session.getSim(String(simId)) as { machineGraphJson(): string }).machineGraphJson()),
    ),
    simTimelineActivityJson: Host.fn(([simId]) =>
      String((session.getSim(String(simId)) as { timelineActivityJson(): string }).timelineActivityJson()),
    ),
    simBakeTo: Host.fn(([simId, buildId]) => {
      const bid = String(buildId);
      const entry =
        typeof (session as any).ensureSchematicMutable === 'function'
          ? (session as any).ensureSchematicMutable(bid)
          : { schem: session.getSchematic(bid) };
      session.flushSchematic(bid);
      (session.getSim(String(simId)) as { bakeTo(s: unknown): void }).bakeTo(entry.schem);
      return true;
    }),
    animCreate: Host.fn(([name]) => {
      if (!nuc?.BuildAnimation) throw Host.fail('Unavailable', 'Nucleation BuildAnimation is not loaded');
      const animations = ((session as any).animations ??= new Map<string, any>());
      const id = `anim_${session.nextId++}`;
      animations.set(id, nuc.BuildAnimation.create(String(name ?? 'animation')));
      return id;
    }),
    animSetDropAndPop: Host.fn(([animId, durationMs, height]) => {
      const anim = ((session as any).animations as Map<string, any> | undefined)?.get(String(animId));
      if (!anim) throw Host.fail('InvalidHandle', `Unknown BuildAnimation handle: ${animId}`);
      anim.setDefaultEffect(nuc!.AnimationEffect.dropAndPop(Number(durationMs), Number(height)));
      return true;
    }),
    animSetStepMs: Host.fn(([animId, ms]) => {
      const anim = ((session as any).animations as Map<string, any> | undefined)?.get(String(animId));
      if (!anim) throw Host.fail('InvalidHandle', `Unknown BuildAnimation handle: ${animId}`);
      anim.setStepMs(Number(ms));
      return true;
    }),
    animSetBlock: Host.fn(([animId, x, y, z, block]) => {
      const anim = ((session as any).animations as Map<string, any> | undefined)?.get(String(animId));
      if (!anim) throw Host.fail('InvalidHandle', `Unknown BuildAnimation handle: ${animId}`);
      anim.setBlock(Math.trunc(Number(x)), Math.trunc(Number(y)), Math.trunc(Number(z)), normalizeBlockId(String(block)));
      return true;
    }),
    animGroupCount: Host.fn(([animId]) => {
      const anim = ((session as any).animations as Map<string, any> | undefined)?.get(String(animId));
      if (!anim) throw Host.fail('InvalidHandle', `Unknown BuildAnimation handle: ${animId}`);
      return Number(anim.groupCount());
    }),
    animDurationMs: Host.fn(([animId]) => {
      const anim = ((session as any).animations as Map<string, any> | undefined)?.get(String(animId));
      if (!anim) throw Host.fail('InvalidHandle', `Unknown BuildAnimation handle: ${animId}`);
      return Number(anim.durationMs());
    }),
    animFrameJson: Host.fn(([animId, timeMs]) => {
      const anim = ((session as any).animations as Map<string, any> | undefined)?.get(String(animId));
      if (!anim) throw Host.fail('InvalidHandle', `Unknown BuildAnimation handle: ${animId}`);
      return String(anim.frameJson(Number(timeMs)));
    }),
    animToBuild: Host.fn(([animId]) => {
      const anim = ((session as any).animations as Map<string, any> | undefined)?.get(String(animId));
      if (!anim) throw Host.fail('InvalidHandle', `Unknown BuildAnimation handle: ${animId}`);
      if (!nuc?.Schematic) throw Host.fail('Unavailable', 'Nucleation Schematic is not loaded');
      const schem = nuc.Schematic.fromData(base64ToBytes(anim.toSchemB64()));
      return session.registerSchematic(schem);
    }),
  };

  const maxOutputBytes = options.maxOutputBytes ?? 32_000_000;
  const runtime = Runtime.make({
    limits: {
      timeoutMs: options.timeout ?? 60_000,
      maxOutputBytes,
    },
    globals: () => ({ __nuc, __flow }),
  });

  // Assemble the confined program: Nucleation prelude + Flow prelude + compiled block/flow runner.
  const fullProgram = `${SCRIPT_PRELUDE}\n${FLOW_SCRIPT_PRELUDE}\nconst __entry = ${functionCode};\nconst __hydrated = __hydrateValue(__flow.getInputs());\nreturn __encodeForHost(await __entry(__hydrated), 0);\n`;
  const { compiled, lineIndex } = getOrCompileProgram(runtime as any, fullProgram);

  const prog = runtime.program(compiled as any);
  const outcome = (await prog.run({ signal: options.signal })) as any;

  // Flush any remaining auto-batched setBlocksRaw writes before unwrapping handles.
  session.flushAll();

  if (outcome && 'state' in outcome && !('ok' in outcome)) {
    throw new Error('Script suspended awaiting interactive input (not supported in non-interactive run)');
  }

  // Forward console.log captured by Psychoscript to the host logger.
  if (Array.isArray(outcome?.logs)) {
    for (const line of outcome.logs) {
      (logger?.info ?? logger?.log)?.(String(line));
    }
  }

  if (!outcome?.ok) {
    const errObj = outcome?.error as { message?: string; name?: string; stack?: string } | undefined;
    const rawMsg = errObj?.message || String(outcome?.error ?? 'Psychoscript execution failed');
    const mappedMsg = remapVmText(rawMsg, lineIndex);
    const mappedStack = errObj?.stack ? remapVmText(errObj.stack, lineIndex) : undefined;
    const err = new Error(mappedMsg.text) as Error & { nodeId?: string; label?: string; lineNumber?: number };
    if (errObj?.name) err.name = errObj.name;
    if (mappedStack?.text) err.stack = mappedStack.text;
    const hitNodeId = mappedMsg.nodeId ?? mappedStack?.nodeId;
    const hitLabel = mappedMsg.label ?? mappedStack?.label;
    const hitLine = mappedMsg.lineNumber ?? mappedStack?.lineNumber;
    if (hitNodeId) err.nodeId = hitNodeId;
    if (hitLabel) err.label = hitLabel;
    if (hitLine) err.lineNumber = hitLine;
    throw err;
  }

  if (
    typeof outcome.value === 'string' &&
    outcome.value.length >= maxOutputBytes &&
    outcome.value.startsWith('{"__outputs":')
  ) {
    throw new Error(
      `Flow output exceeded the ${Math.round(maxOutputBytes / 1_000_000)} MB transfer limit and was truncated. Reduce output/preview data size.`,
    );
  }

  const rehydrated = rehydrateOutputsFromVm(outcome.value, session);
  remapTraceErrors(rehydrated, lineIndex);
  return rehydrated;
}

export { normalizeBlockId };
