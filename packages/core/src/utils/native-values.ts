import { loadedNucleationModule } from './schematic.js';
import { base64ToBytes } from './base64.js';

/** Keep public Nucleation class instances alive in the worker, without inspecting pointers. */
export function nativeValueType(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null;
  const module = loadedNucleationModule();
  if (!module) return null;
  for (const [name, Type] of Object.entries(module)) {
    if (typeof Type === 'function' && Type.prototype && value instanceof Type) return name;
  }
  return null;
}

export interface NativeSchematicLike {
  toSchematicB64(): string;
  toSchematicBytes?: () => { len(): number; copyInto(offset: number, out: Uint8Array): number; clear?: () => void };
  toLitematicBytes?: () => { len(): number; copyInto(offset: number, out: Uint8Array): number; clear?: () => void };
  blockCount?: () => number;
  boundingBoxJson?: () => string;
  deepClone?: () => unknown;
}

export function isNativeSchematic(value: unknown): value is NativeSchematicLike {
  return nativeValueType(value) === 'Schematic';
}

/**
 * Serialize a native Nucleation Schematic directly into raw `.schem` bytes.
 * Uses the zero-Base64 `toSchematicBytes()` buffer when available, avoiding
 * the ~3.5x transient UTF-16 base64 string allocation for huge schematics.
 */
export function nativeSchematicBytes(value: NativeSchematicLike): Uint8Array {
  if (typeof value.toSchematicBytes === 'function') {
    const buf = value.toSchematicBytes();
    try {
      const len = Number(buf.len());
      const out = new Uint8Array(len);
      if (len > 0) buf.copyInto(0, out);
      return out;
    } finally {
      buf.clear?.();
    }
  }
  return base64ToBytes(value.toSchematicB64());
}
