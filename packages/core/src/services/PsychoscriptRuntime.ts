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
 *   - Marshals native Nucleation objects (`Schematic`, `Grid2D`, `Field`, `TickSimulation`)
 *     transparently across the VM boundary so multi-node graphs, viewers, and exporters
 *     work with zero raw WASM pointer leakage.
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
import { isSchematicData } from '../types/index.js';
import { base64ToBytes } from '../utils/base64.js';
import type { ContextProviders } from './SynthaseService.js';

export interface PsychoscriptExecuteOptions {
  timeout?: number;
  signal?: AbortSignal;
  maxOutputBytes?: number;
  onAsk?: (prompt: string, options: string[], call: { key: string }) => unknown;
}

/**
 * Pure-JS helpers injected right after Nucleation's `SCRIPT_PRELUDE`:
 * - `__hydrateValue`: turns host-registered `{ __nucHandle, __nucKind }` into `Build`/`Grid`/`Field`/`Sim`
 * - `__makeInput`: powers `input.slider(...)`, `input.block(...)`, `input.build(...)`, etc.
 * - `__normalizeNodeReturn`: turns `return house` into `{ output: house }` while preserving `{ a, b }`
 * - `Random`, `Progress`, `progress`, `Logger`, `Table`, `Calculator`, `Easing`, `Vec2`, `Vec3`
 */
const FLOW_SCRIPT_PRELUDE = `
function __hydrateValue(v) {
  if (v === null || v === undefined || typeof v !== "object") return v;
  if (v.__nucHandle) {
    if (v.__nucKind === "build") return new Build(v.__nucHandle);
    if (v.__nucKind === "grid") return new Grid(v.__nucHandle);
    if (v.__nucKind === "field") return new Field(v.__nucHandle);
    if (v.__nucKind === "sim") return new Sim(v.__nucHandle);
    if (v.__nucKind === "palette") return new Palette(v.__nucHandle);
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
    v instanceof Sim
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
const Blocks = {
  image: (file, width) => __flow.blocksImage(file, width),
  skin: (username) => __flow.blocksSkin(username),
  palette: (choice) => new Palette(__flow.blocksPalette(choice)),
  pixelArt: (image, palette, opts) => new Build(__flow.blocksPixelArt(image, palette instanceof Palette ? palette.id : palette, opts)),
};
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
    return { __nucHandle: session.registerSchematic(native), __nucKind: 'build' };
  }

  // Compat SchematicWrapper ({ native }) or raw native Schematic
  const maybeRaw = (value as { native?: unknown }).native ?? value;
  if (isNativeSchematic(maybeRaw)) {
    return { __nucHandle: session.registerSchematic(maybeRaw), __nucKind: 'build' };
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

  if (Array.isArray(value)) {
    return value.map((item) => dehydrateInputsForVm(item, session, nuc, depth + 1));
  }

  const proto = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = dehydrateInputsForVm(v, session, nuc, depth + 1);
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
 * Nucleation WASM (`nucleation/script`) and optional host providers (`Blocks`, `Progress`, `Logger`).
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
  const vmInputs = dehydrateInputsForVm(inputs, session, nuc) as Record<string, unknown>;

  const logger = contextProviders.Logger as
    | { info?: (m: string) => void; warn?: (m: string) => void; error?: (m: string) => void; debug?: (m: string) => void; log?: (m: string) => void }
    | undefined;
  const progressObj = contextProviders.Progress as
    | { report?: (pct: number, msg?: string) => void }
    | undefined;
  const blocksHost = contextProviders.Blocks as Record<string, any> | undefined;

  const { __nuc } = buildPsychoscriptGlobals(session, Host as any, { onAsk: options.onAsk });

  const hostNowFn =
    typeof contextProviders.__hostNow === 'function'
      ? (contextProviders.__hostNow as () => number)
      : () => performance.now();

  const __flow = {
    getInputs: Host.fn(() => vmInputs),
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
    blocksImage: Host.fn(
      async ([file, width]) => {
        if (!blocksHost?.image) throw Host.fail('Unavailable', 'Blocks.image is not available in this environment');
        return await blocksHost.image(file, width);
      },
      { type: 'async' },
    ),
    blocksSkin: Host.fn(
      async ([username]) => {
        if (!blocksHost?.skin) throw Host.fail('Unavailable', 'Blocks.skin is not available in this environment');
        return await blocksHost.skin(String(username));
      },
      { type: 'async' },
    ),
    blocksPalette: Host.fn(([choice]) => {
      if (blocksHost?.palette) {
        const resolved = blocksHost.palette(choice ?? {});
        const pal = resolved?.palette ?? resolved;
        if (pal) {
          const id = `pal_${session.nextId++}`;
          session.palettes.set(id, pal);
          return id;
        }
      }
      if (!nuc?.Palette) throw Host.fail('Unavailable', 'Nucleation Palette is not loaded');
      const id = `pal_${session.nextId++}`;
      session.palettes.set(id, nuc.Palette.concrete());
      return id;
    }),
    blocksPixelArt: Host.fn(([image, palId, opts]) => {
      if (!image || !image.data || !image.width || !image.height) {
        throw Host.fail('InvalidArgument', 'Blocks.pixelArt requires an image { width, height, data }');
      }
      if (!nuc) throw Host.fail('Unavailable', 'Nucleation WASM is not loaded');
      const pal = typeof palId === 'string' && session.palettes.has(palId)
        ? session.getPalette(palId)
        : nuc.Palette?.concrete();
      if (!pal) throw Host.fail('Unavailable', 'Palette not available');
      const o = (opts && typeof opts === 'object' ? opts : {}) as Record<string, unknown>;
      const orientStr = String(o.orientation ?? (typeof opts === 'string' ? opts : 'wall_xy')).toLowerCase();
      const orientation =
        orientStr === 'floor' || orientStr === 'floor_xz'
          ? nuc.ImageOrientation.FloorXz
          : orientStr === 'wall_zy'
            ? nuc.ImageOrientation.WallZy
            : nuc.ImageOrientation.WallXy;
      const ditherStr = String(o.dither ?? 'floyd_steinberg').toLowerCase();
      const dither =
        ditherStr === 'none' || o.dither === false
          ? nuc.ImageDither.None
          : ditherStr === 'bayer' || ditherStr === 'bayer4'
            ? nuc.ImageDither.Bayer4
            : nuc.ImageDither.FloydSteinberg;
      const bytes = image.data instanceof Uint8Array ? image.data : Uint8Array.from(image.data);
      const schem = pal.quantizeRgbaToSchematic(
        bytes,
        Number(image.width),
        Number(image.height),
        orientation,
        dither,
        Number(o.alphaThreshold ?? 128),
      );
      return session.registerSchematic(schem);
    }),
  };

  const runtime = Runtime.make({
    limits: {
      timeoutMs: options.timeout ?? 60_000,
      maxOutputBytes: options.maxOutputBytes ?? 1_000_000,
    },
    globals: () => ({ __nuc, __flow }),
  });

  // Assemble the confined program: Nucleation prelude + Flow prelude + compiled block/flow runner.
  const fullProgram = `${SCRIPT_PRELUDE}\n${FLOW_SCRIPT_PRELUDE}\nconst __entry = ${functionCode};\nconst __hydrated = __hydrateValue(__flow.getInputs());\nreturn await __entry(__hydrated);\n`;

  const prog = runtime.program(fullProgram);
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
    const msg = errObj?.message || String(outcome?.error ?? 'Psychoscript execution failed');
    const err = new Error(msg);
    if (errObj?.name) err.name = errObj.name;
    if (errObj?.stack) err.stack = errObj.stack;
    throw err;
  }

  return rehydrateOutputsFromVm(outcome.value, session);
}

export { normalizeBlockId };
