/**
 * What a tool's outputs download as: one file per output, and a section of
 * outputs as one zip. Pure (no React, no DOM), so the viewers, the tool player
 * and the tests all go through the same code.
 */
import { createZipArchive } from '@flow/core';

export interface OutputFile {
  name: string;
  bytes: Uint8Array;
}

const SCHEMATIC_FORMATS = ['schem', 'schematic', 'litematic', 'nbt', 'mcstructure'];

/** The bytes a value carries: raw, base64, or an array of numbers, bare or under `data`. */
export function bytesOf(value: any): Uint8Array | null {
  const data = value?.data ?? value?.base64 ?? value;
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (typeof data === 'string') {
    try {
      return Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    } catch {
      return null;
    }
  }
  if (Array.isArray(data)) return Uint8Array.from(data);
  return null;
}

export const isChartOutput = (value: any): boolean =>
  value?.kind === 'chart' || (Array.isArray(value?.labels) && Array.isArray(value?.values));

/** A schematic: a handle to one resident in the worker, or serialized in a schematic format. */
export const isSchematicOutput = (value: any, resolved?: any): boolean =>
  !!value?._schematicHandle || SCHEMATIC_FORMATS.includes((resolved ?? value)?.format);

/**
 * The file an output downloads as, or null when it has none (nothing produced,
 * a native value or chart with its own viewer, a schematic handle not resolved
 * yet). `resolved` is the data behind a worker handle, once fetched.
 */
export function outputFile(name: string, value: any, resolved?: any): OutputFile | null {
  const obj = resolved ?? value;
  if (obj === undefined || obj === null) return null;
  if (value?.metadata?.nativeType || isChartOutput(value)) return null;
  const bytes = bytesOf(obj);
  if (isSchematicOutput(value, resolved)) return bytes ? { name: `${name}.${obj?.format ?? 'schem'}`, bytes } : null;
  if (bytes && (obj?.format || value instanceof Uint8Array)) {
    return { name: obj?.metadata?.name ?? `${name}.${obj?.format ?? 'bin'}`, bytes };
  }
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  if (typeof text !== 'string') return null;
  return { name: `${name}.${typeof value === 'string' ? 'txt' : 'json'}`, bytes: new TextEncoder().encode(text) };
}

/** The same files with no two sharing a name: `a.txt`, `a_2.txt`, `a_3.txt`… */
export function uniqueFileNames(files: OutputFile[]): OutputFile[] {
  const used = new Set<string>();
  return files.map((file) => {
    const dot = file.name.lastIndexOf('.');
    const [stem, ext] = dot > 0 ? [file.name.slice(0, dot), file.name.slice(dot)] : [file.name, ''];
    let name = file.name;
    // Compared without case: the archive is unpacked on file systems that ignore it.
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${stem}_${n}${ext}`;
    used.add(name.toLowerCase());
    return { name, bytes: file.bytes };
  });
}

/** The file name of a section's archive. */
export function zipFileName(label: string): string {
  const safe = label.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').trim();
  return `${safe || 'outputs'}.zip`;
}

export interface BundleOutput {
  name: string;
  value: unknown;
  /** The data behind a worker handle, when the value is one. */
  resolved?: unknown;
}

/** The files of a section's outputs, as they go into its archive. */
export function bundleFiles(outputs: BundleOutput[]): OutputFile[] {
  return uniqueFileNames(outputs
    .map((output) => outputFile(output.name, output.value, output.resolved))
    .filter((file): file is OutputFile => file !== null));
}

/** A section's outputs as one zip; null when none of them has a file. */
export function bundleOutputs(outputs: BundleOutput[]): Uint8Array | null {
  const files = bundleFiles(outputs);
  return files.length ? createZipArchive(files) : null;
}
