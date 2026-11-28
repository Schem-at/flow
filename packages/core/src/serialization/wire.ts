/**
 * Unified Flow wire serialization layer (`@flow/core/serialization`).
 *
 * Replaces ad-hoc formats across Worker ↔ Main Thread, Server ↔ HTTP, and CLI
 * with one clean tagged envelope:
 *   - `FlowWireRef`: lightweight resident handle (`{ $ref, kind, meta }`)
 *   - `FlowWireBlob`: materialized binary (`{ kind, format, bytes, filename?, meta? }`)
 *
 * Supports:
 *   - Schematic: fast uncompressed `snapshot` for internal interchange +
 *     zero-Base64 `schem` / `litematic` / `mcstructure` for final export.
 *   - Grid2D: lossless binary float32 (`NGRD` header + width + height + f32[]).
 *   - Image: PNG via `encodePng` or raw RGBA.
 *   - Bytes / Text / JSON: uniform UTF-8 / binary blobs.
 */

import { base64ToBytes, bytesToBase64 } from '../utils/base64.js';
import { isNativeSchematic, nativeSchematicBytes, nativeValueType, type NativeSchematicLike } from '../utils/native-values.js';
import { encodePng } from '../utils/png.js';

export type FlowWireKind = 'schematic' | 'grid' | 'image' | 'bytes' | 'text' | 'json' | 'native';

export type SchematicExportFormat = 'schem' | 'litematic' | 'mcstructure' | 'snapshot';

export interface FlowWireMeta {
  name?: string;
  blockCount?: number;
  dimensions?: [number, number, number];
  width?: number;
  height?: number;
  byteLength?: number;
  nativeType?: string;
}

/** Lightweight resident handle sent across Worker ↔ Main Thread with zero serialization. */
export interface FlowWireRef {
  $ref: string;
  kind: FlowWireKind;
  meta?: FlowWireMeta;
}

/** Materialized binary payload (Transferable `ArrayBuffer` in Worker, raw file on CLI). */
export interface FlowWireBlob {
  kind: FlowWireKind;
  format: string;
  bytes: Uint8Array;
  filename?: string;
  meta?: FlowWireMeta;
}

export function isFlowWireRef(value: unknown): value is FlowWireRef {
  if (!value || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  return typeof obj.$ref === 'string' && typeof obj.kind === 'string';
}

export function isFlowWireBlob(value: unknown): value is FlowWireBlob {
  if (!value || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.kind === 'string' &&
    typeof obj.format === 'string' &&
    obj.bytes instanceof Uint8Array
  );
}

interface SchematicExportable extends NativeSchematicLike {
  toLitematicB64?: () => string;
  toSnapshotB64?: () => string;
  toMcstructureB64?: () => string;
  toSnapshotBytes?: () => { len(): number; copyInto(offset: number, out: Uint8Array): number; clear?: () => void };
  to_schematic?: () => Uint8Array;
  to_litematic?: () => Uint8Array;
  name?: () => string;
}

function drainSchematicBytesBuf(buf: {
  len(): number;
  copyInto(offset: number, out: Uint8Array): number;
  clear?: () => void;
}): Uint8Array {
  try {
    const len = Number(buf.len());
    const out = new Uint8Array(len);
    if (len > 0) buf.copyInto(0, out);
    return out;
  } finally {
    buf.clear?.();
  }
}

/**
 * Serialize a Nucleation Schematic directly to raw bytes in the requested format.
 * Uses zero-Base64 `SchematicBytes` buffers (`toSchematicBytes`, `toLitematicBytes`,
 * `toSnapshotBytes`) whenever available.
 */
export function exportSchematicBytes(
  schematic: unknown,
  format: SchematicExportFormat = 'schem'
): Uint8Array {
  const raw = ((schematic as { native?: unknown })?.native ?? schematic) as SchematicExportable;
  if (!raw || typeof raw !== 'object') {
    throw new Error('exportSchematicBytes: expected a Schematic instance');
  }

  switch (format) {
    case 'snapshot':
      if (typeof raw.toSnapshotBytes === 'function') {
        return drainSchematicBytesBuf(raw.toSnapshotBytes());
      }
      if (typeof raw.toSnapshotB64 === 'function') {
        return base64ToBytes(raw.toSnapshotB64());
      }
      return nativeSchematicBytes(raw);

    case 'litematic':
      if (typeof raw.toLitematicBytes === 'function') {
        return drainSchematicBytesBuf(raw.toLitematicBytes());
      }
      if (typeof raw.toLitematicB64 === 'function') {
        return base64ToBytes(raw.toLitematicB64());
      }
      if (typeof raw.to_litematic === 'function') {
        return raw.to_litematic();
      }
      throw new Error('Schematic does not support litematic export');

    case 'mcstructure':
      if (typeof raw.toMcstructureB64 === 'function') {
        return base64ToBytes(raw.toMcstructureB64());
      }
      throw new Error('Schematic does not support mcstructure export');

    case 'schem':
    default:
      if (typeof raw.toSchematicBytes === 'function') {
        return drainSchematicBytesBuf(raw.toSchematicBytes());
      }
      if (typeof raw.toSchematicB64 === 'function') {
        return base64ToBytes(raw.toSchematicB64());
      }
      if (typeof raw.to_schematic === 'function') {
        return raw.to_schematic();
      }
      throw new Error('Schematic does not support .schem export');
  }
}

/** Decode raw schematic bytes back into a native Nucleation `Schematic`. */
export function decodeSchematicBytes(
  bytes: Uint8Array,
  format: string | undefined,
  nuc: Record<string, any>
): unknown {
  if (!nuc?.Schematic) throw new Error('Nucleation WASM is not loaded');
  const fmt = String(format ?? '').toLowerCase();
  if (fmt === 'snapshot' && typeof nuc.Schematic.fromSnapshot === 'function') {
    return nuc.Schematic.fromSnapshot(bytes);
  }
  if (fmt === 'litematic' && typeof nuc.Schematic.fromLitematic === 'function') {
    return nuc.Schematic.fromLitematic(bytes);
  }
  if (fmt === 'mcstructure' && typeof nuc.Schematic.fromMcstructure === 'function') {
    return nuc.Schematic.fromMcstructure(bytes);
  }
  return nuc.Schematic.fromData(bytes);
}

/** Magic bytes `"NGRD"` for Nucleation Grid2D binary wire format. */
const GRID_MAGIC = [0x4e, 0x47, 0x52, 0x44] as const;

/**
 * Encode a Nucleation `Grid2D` into a compact lossless binary buffer:
 * `[0..4]: "NGRD", [4..8]: width u32 LE, [8..12]: height u32 LE, [12..]: f32 LE samples`.
 */
export function encodeGridBytes(grid: {
  width(): number;
  height(): number;
  copyDataInto(out: Float32Array): number;
}): Uint8Array {
  const w = Number(grid.width());
  const h = Number(grid.height());
  const count = w * h;
  const samples = new Float32Array(count);
  if (count > 0) grid.copyDataInto(samples);

  const out = new Uint8Array(12 + count * 4);
  out[0] = GRID_MAGIC[0];
  out[1] = GRID_MAGIC[1];
  out[2] = GRID_MAGIC[2];
  out[3] = GRID_MAGIC[3];
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(4, w, true);
  view.setUint32(8, h, true);
  for (let i = 0; i < count; i++) {
    view.setFloat32(12 + i * 4, samples[i], true);
  }
  return out;
}

/** Decode an `"NGRD"` binary buffer back into a native Nucleation `Grid2D`. */
export function decodeGridBytes(bytes: Uint8Array, nuc: Record<string, any>): unknown {
  if (!nuc?.Grid2D) throw new Error('Nucleation Grid2D is not loaded');
  if (
    bytes.byteLength < 12 ||
    bytes[0] !== GRID_MAGIC[0] ||
    bytes[1] !== GRID_MAGIC[1] ||
    bytes[2] !== GRID_MAGIC[2] ||
    bytes[3] !== GRID_MAGIC[3]
  ) {
    throw new Error('Invalid NGRD grid binary header');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const w = view.getUint32(4, true);
  const h = view.getUint32(8, true);
  const count = w * h;
  if (bytes.byteLength < 12 + count * 4) {
    throw new Error(`Truncated NGRD payload: expected ${12 + count * 4} bytes, got ${bytes.byteLength}`);
  }
  const values = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    values[i] = view.getFloat32(12 + i * 4, true);
  }
  return nuc.Grid2D.fromSlice(w, h, values);
}

/** Extract lightweight O(1) metadata for a native value without serializing it. */
export function extractWireMeta(value: unknown): FlowWireMeta | undefined {
  if (!value || typeof value !== 'object') return undefined;
  if (isNativeSchematic(value)) {
    const meta: FlowWireMeta = {};
    try {
      if (typeof value.blockCount === 'function') meta.blockCount = Number(value.blockCount());
      if (meta.blockCount && meta.blockCount > 0 && typeof value.boundingBoxJson === 'function') {
        const [x0, y0, z0, x1, y1, z1] = JSON.parse(value.boundingBoxJson()) as number[];
        meta.dimensions = [x1 - x0 + 1, y1 - y0 + 1, z1 - z0 + 1];
      }
    } catch {
      /* best-effort metadata */
    }
    return meta;
  }
  const ntype = nativeValueType(value);
  if (ntype === 'Grid2D') {
    const g = value as { width?: () => number; height?: () => number };
    return {
      nativeType: 'Grid2D',
      width: typeof g.width === 'function' ? Number(g.width()) : undefined,
      height: typeof g.height === 'function' ? Number(g.height()) : undefined,
    };
  }
  if (ntype) return { nativeType: ntype };
  const obj = value as Record<string, unknown>;
  if (typeof obj.width === 'number' && typeof obj.height === 'number' && obj.data) {
    return { width: obj.width, height: obj.height };
  }
  return undefined;
}

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

/** Encode any Flow runtime value into a canonical `FlowWireBlob`. */
export function encodeWireBlob(
  value: unknown,
  options: { format?: string; name?: string } = {}
): FlowWireBlob {
  if (isFlowWireBlob(value)) return value;

  const baseName = options.name || 'output';

  // Native Schematic or compat SchematicWrapper
  const raw = (value as { native?: unknown } | null)?.native ?? value;
  if (
    isNativeSchematic(raw) ||
    (raw && typeof raw === 'object' && typeof (raw as { to_schematic?: unknown }).to_schematic === 'function')
  ) {
    const fmt = (options.format || 'schem').toLowerCase() as SchematicExportFormat;
    const bytes = exportSchematicBytes(raw, fmt);
    const meta = extractWireMeta(raw);
    return {
      kind: 'schematic',
      format: fmt,
      bytes,
      filename: `${baseName}.${fmt}`,
      meta: { ...meta, byteLength: bytes.byteLength },
    };
  }

  // Native Grid2D
  if (nativeValueType(raw) === 'Grid2D') {
    const g = raw as { width(): number; height(): number; copyDataInto(out: Float32Array): number };
    const bytes = encodeGridBytes(g);
    return {
      kind: 'grid',
      format: 'ngrd',
      bytes,
      filename: `${baseName}.ngrd`,
      meta: { width: Number(g.width()), height: Number(g.height()), byteLength: bytes.byteLength },
    };
  }

  // Pixel image { width, height, data } -> PNG
  if (
    value &&
    typeof value === 'object' &&
    typeof (value as { width?: unknown }).width === 'number' &&
    typeof (value as { height?: unknown }).height === 'number' &&
    (value as { data?: unknown }).data !== undefined
  ) {
    const img = value as { width: number; height: number; data: Uint8Array | Uint8ClampedArray };
    const rgba =
      img.data instanceof Uint8Array
        ? img.data
        : new Uint8Array(img.data.buffer, img.data.byteOffset, img.data.byteLength);
    const fmt = (options.format || 'png').toLowerCase();
    const bytes = fmt === 'rgba' ? new Uint8Array(rgba) : encodePng(img.width, img.height, rgba);
    return {
      kind: 'image',
      format: fmt === 'rgba' ? 'rgba' : 'png',
      bytes,
      filename: `${baseName}.${fmt === 'rgba' ? 'rgba' : 'png'}`,
      meta: { width: img.width, height: img.height, byteLength: bytes.byteLength },
    };
  }

  // Raw bytes
  if (value instanceof Uint8Array || ArrayBuffer.isView(value)) {
    const bytes =
      value instanceof Uint8Array
        ? value
        : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    const fmt = (options.format || 'bin').toLowerCase();
    return {
      kind: 'bytes',
      format: fmt,
      bytes,
      filename: `${baseName}.${fmt}`,
      meta: { byteLength: bytes.byteLength },
    };
  }

  // File-like object { format, data | base64 }
  if (
    value &&
    typeof value === 'object' &&
    typeof (value as { format?: unknown }).format === 'string' &&
    ((value as { data?: unknown }).data !== undefined || typeof (value as { base64?: unknown }).base64 === 'string')
  ) {
    const file = value as { format: string; data?: unknown; base64?: string; filename?: string };
    const bytes =
      file.data instanceof Uint8Array
        ? file.data
        : typeof file.base64 === 'string'
          ? base64ToBytes(file.base64)
          : typeof file.data === 'string'
            ? utf8Encoder.encode(file.data)
            : new Uint8Array(0);
    const fmt = (options.format || file.format).toLowerCase().replace(/^\./, '');
    return {
      kind: ['schem', 'litematic', 'mcstructure', 'snapshot', 'nbt'].includes(fmt) ? 'schematic' : 'bytes',
      format: fmt,
      bytes,
      filename: file.filename || `${baseName}.${fmt}`,
      meta: { byteLength: bytes.byteLength },
    };
  }

  // Plain string (text / mcfunction / csv / svg)
  if (typeof value === 'string') {
    const fmt = (options.format || 'txt').toLowerCase();
    const bytes = utf8Encoder.encode(value);
    return {
      kind: 'text',
      format: fmt,
      bytes,
      filename: `${baseName}.${fmt}`,
      meta: { byteLength: bytes.byteLength },
    };
  }

  // Default: JSON
  const fmt = (options.format || 'json').toLowerCase();
  const bytes = utf8Encoder.encode(JSON.stringify(value ?? null, null, 2));
  return {
    kind: 'json',
    format: fmt,
    bytes,
    filename: `${baseName}.${fmt}`,
    meta: { byteLength: bytes.byteLength },
  };
}

/** Decode a `FlowWireBlob` back into its native runtime value. */
export function decodeWireBlob(blob: FlowWireBlob, nuc?: Record<string, any> | null): unknown {
  switch (blob.kind) {
    case 'schematic':
      if (!nuc) throw new Error('Nucleation WASM is required to decode schematic wire blobs');
      return decodeSchematicBytes(blob.bytes, blob.format, nuc);
    case 'grid':
      if (!nuc) throw new Error('Nucleation WASM is required to decode grid wire blobs');
      return decodeGridBytes(blob.bytes, nuc);
    case 'text':
      return utf8Decoder.decode(blob.bytes);
    case 'json':
      return JSON.parse(utf8Decoder.decode(blob.bytes));
    case 'image':
      if (blob.format === 'rgba' && blob.meta?.width && blob.meta?.height) {
        return {
          width: blob.meta.width,
          height: blob.meta.height,
          data: new Uint8ClampedArray(blob.bytes.buffer, blob.bytes.byteOffset, blob.bytes.byteLength),
        };
      }
      return { format: blob.format, data: blob.bytes, base64: bytesToBase64(blob.bytes), meta: blob.meta };
    default:
      return blob.bytes;
  }
}
