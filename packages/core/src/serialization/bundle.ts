/**
 * Zero-dependency isomorphic ZIP archive + `.flow` portable bundle format.
 *
 * Works identically in browsers, Web Workers, Bun, and Node with zero external
 * deps (uses standard PKZIP STORE entries + IEEE CRC-32 — Minecraft `.schem`,
 * `.litematic`, and `.png` payloads are already compressed, so STORE avoids
 * wasting CPU re-compressing incompressible bytes).
 *
 * Powers two features from one tiny implementation:
 *   1. `.flow` portable bundles (`packFlowBundle` / `unpackFlowBundle`):
 *      `flow.json` + extracted `assets/<id>_<hash>.<ext>` files (with raw RGBA
 *      asset images automatically converted to compact PNGs).
 *   2. Multi-file `.zip` exports (`createZipArchive`) for `export` nodes & CLI.
 */

import {
  compileFlow,
  hashFlowStructure,
  type CompileProfile,
  type FlowLike,
} from '../compile/flow-compiler.js';
import { isAssetNodeData, type AssetNodeData } from '../utils/assets.js';
import { base64ToBytes, bytesToBase64 } from '../utils/base64.js';
import { encodePng } from '../utils/png.js';

export interface PrecompiledFlowArtifact {
  version: 1;
  structureHash: string;
  profile: CompileProfile;
  functionCode: string;
  inputs: Record<string, unknown>;
  outputs: string[];
  nodeOrder: string[];
  prunedNodes: number;
}

export interface PackFlowBundleOptions {
  /**
   * Embed AOT pre-compiled folded JS (`compiled.json`, keyed by `hashFlowStructure`)
   * inside the `.flow` ZIP so cold CLI/server runs skip `compileFlow` and `sucrase`.
   * Default: true.
   */
  precompile?: boolean;
  /** Compile profile for the embedded AOT artifact. Default: `'release'`. */
  profile?: CompileProfile;
}

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

// Standard IEEE 802.3 CRC-32 lookup table
const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[i] = c >>> 0;
}

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc = CRC32_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export interface ZipEntryInput {
  name: string;
  bytes: Uint8Array;
}

/** Build a spec-compliant PKZIP (STORE) archive in memory. */
export function createZipArchive(entries: ZipEntryInput[]): Uint8Array {
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = utf8Encoder.encode(entry.name.replace(/^\/+/, ''));
    const data = entry.bytes;
    const checksum = crc32(data);
    const size = data.byteLength;

    // Local file header (30 bytes + filename + data)
    const local = new Uint8Array(30 + nameBytes.length + size);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true); // local header signature
    lv.setUint16(4, 20, true);         // version needed (2.0)
    lv.setUint16(6, 0x0800, true);     // UTF-8 filename flag
    lv.setUint16(8, 0, true);          // method 0 = STORE
    lv.setUint16(10, 0, true);         // mod time
    lv.setUint16(12, 0x21, true);      // mod date (1980-01-01)
    lv.setUint32(14, checksum, true);  // CRC-32
    lv.setUint32(18, size, true);      // compressed size
    lv.setUint32(22, size, true);      // uncompressed size
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);         // extra length
    local.set(nameBytes, 30);
    local.set(data, 30 + nameBytes.length);
    localParts.push(local);

    // Central directory entry (46 bytes + filename)
    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true); // central dir signature
    cv.setUint16(4, 20, true);         // version made by
    cv.setUint16(6, 20, true);         // version needed
    cv.setUint16(8, 0x0800, true);     // UTF-8 flag
    cv.setUint16(10, 0, true);         // method = STORE
    cv.setUint16(12, 0, true);         // mod time
    cv.setUint16(14, 0x21, true);      // mod date
    cv.setUint32(16, checksum, true);  // CRC-32
    cv.setUint32(20, size, true);      // compressed size
    cv.setUint32(24, size, true);      // uncompressed size
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);         // extra len
    cv.setUint16(32, 0, true);         // comment len
    cv.setUint16(34, 0, true);         // disk start
    cv.setUint16(36, 0, true);         // internal attrs
    cv.setUint32(38, 0, true);         // external attrs
    cv.setUint32(42, offset, true);    // local header offset
    central.set(nameBytes, 46);
    centralParts.push(central);

    offset += local.byteLength;
  }

  const centralSize = centralParts.reduce((s, p) => s + p.byteLength, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true); // EOCD signature
  ev.setUint16(4, 0, true);          // disk number
  ev.setUint16(6, 0, true);          // central dir start disk
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);    // central dir offset
  ev.setUint16(20, 0, true);         // comment length

  const total = offset + centralSize + eocd.byteLength;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const part of localParts) {
    out.set(part, pos);
    pos += part.byteLength;
  }
  for (const part of centralParts) {
    out.set(part, pos);
    pos += part.byteLength;
  }
  out.set(eocd, pos);
  return out;
}

/** Read a PKZIP (STORE) archive into a `Map<filename, Uint8Array>`. */
export function readZipArchive(zipBytes: Uint8Array): Map<string, Uint8Array> {
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  // Find End of Central Directory (scan backwards up to 64 KiB + 22 bytes)
  const minOffset = Math.max(0, zipBytes.byteLength - 65557);
  let eocdPos = -1;
  for (let i = zipBytes.byteLength - 22; i >= minOffset; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos < 0) {
    throw new Error('Invalid ZIP archive: End of Central Directory not found');
  }

  const entryCount = view.getUint16(eocdPos + 10, true);
  const cdOffset = view.getUint32(eocdPos + 16, true);
  const files = new Map<string, Uint8Array>();

  let pos = cdOffset;
  for (let i = 0; i < entryCount; i++) {
    if (pos + 46 > zipBytes.byteLength || view.getUint32(pos, true) !== 0x02014b50) {
      throw new Error('Invalid ZIP archive: corrupt central directory entry');
    }
    const method = view.getUint16(pos + 10, true);
    const compSize = view.getUint32(pos + 20, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localOffset = view.getUint32(pos + 42, true);
    const name = utf8Decoder.decode(zipBytes.subarray(pos + 46, pos + 46 + nameLen));

    if (method !== 0) {
      throw new Error(`Unsupported ZIP compression method ${method} for "${name}" (expected STORE)`);
    }
    if (localOffset + 30 > zipBytes.byteLength || view.getUint32(localOffset, true) !== 0x04034b50) {
      throw new Error(`Invalid ZIP archive: corrupt local header for "${name}"`);
    }
    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    files.set(name, zipBytes.slice(dataStart, dataStart + compSize));

    pos += 46 + nameLen + extraLen + commentLen;
  }

  return files;
}

function shortBytesHash(bytes: Uint8Array): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

/**
 * Pack a Flow graph into a portable `.flow` ZIP bundle (`flow.json` +
 * `assets/<hash>.<ext>` + optional AOT `compiled.json`). Raw RGBA image assets
 * are automatically PNG-encoded so bundles stay tiny and clean.
 */
export function packFlowBundle<T extends FlowLike>(
  flow: T,
  options: PackFlowBundleOptions = {},
): Uint8Array {
  const entries: ZipEntryInput[] = [];
  const seenAssets = new Map<string, string>(); // assetPath -> already added

  const cloned = JSON.parse(JSON.stringify(flow)) as T & { metadata?: Record<string, unknown> };

  const extractAssetsInGraph = (graph: FlowLike): void => {
    for (const node of graph.nodes) {
      if (node.type === 'asset' && isAssetNodeData(node.data)) {
        const asset = node.data as unknown as AssetNodeData & { assetRef?: string };
        let bytes = base64ToBytes(asset.base64);
        let format = asset.format || 'bin';

        // Compress uncompressed RGBA image assets into PNG inside the bundle
        if (asset.assetKind === 'image' && format === 'rgba' && asset.width && asset.height) {
          if (bytes.byteLength === asset.width * asset.height * 4) {
            bytes = encodePng(asset.width, asset.height, bytes);
            format = 'png';
          }
        }

        const ext = format.replace(/[^a-zA-Z0-9]/g, '') || 'bin';
        const assetPath = `assets/${shortBytesHash(bytes)}_${bytes.byteLength}.${ext}`;
        if (!seenAssets.has(assetPath)) {
          seenAssets.set(assetPath, assetPath);
          entries.push({ name: assetPath, bytes });
        }

        node.data = {
          ...node.data,
          format,
          size: bytes.byteLength,
          assetRef: assetPath,
          base64: '',
        };
      }

      // Recurse into nested subgraphs (group, map, branch, repeat)
      const d = node.data as Record<string, unknown>;
      for (const key of ['subgraph', 'thenSubgraph', 'elseSubgraph']) {
        const sub = d[key] as FlowLike | undefined;
        if (sub && Array.isArray(sub.nodes) && Array.isArray(sub.edges)) {
          extractAssetsInGraph(sub);
        }
      }
    }
  };

  // Optional AOT pre-compilation: run on `cloned` BEFORE assets are replaced
  // with `assetRef` stubs so derived SimpleScript contracts are persisted into
  // `flow.json` and `structureHash` matches identically on unpack without
  // mutating the caller's `flow` object.
  if (options.precompile !== false) {
    const profile: CompileProfile = options.profile ?? 'release';
    try {
      const compiled = compileFlow(cloned, { profile, trace: false });
      const artifact: PrecompiledFlowArtifact = {
        version: 1,
        structureHash: hashFlowStructure(cloned),
        profile,
        functionCode: compiled.functionCode,
        inputs: compiled.inputs,
        outputs: compiled.outputs,
        nodeOrder: compiled.nodeOrder,
        prunedNodes: compiled.prunedNodes,
      };
      entries.push({
        name: 'compiled.json',
        bytes: utf8Encoder.encode(JSON.stringify(artifact)),
      });
    } catch {
      // Partial / non-executable flows still pack cleanly without compiled.json.
    }
  }

  extractAssetsInGraph(cloned);
  cloned.metadata = { ...(cloned.metadata ?? {}), bundleVersion: 1 };

  entries.unshift({
    name: 'flow.json',
    bytes: utf8Encoder.encode(JSON.stringify(cloned, null, 2)),
  });

  return createZipArchive(entries);
}

/**
 * Unpack a `.flow` ZIP bundle into both the runnable Flow graph and any valid
 * AOT `compiled.json` artifact embedded at pack time.
 */
export function unpackFlowBundleWithCompiled<T extends FlowLike = FlowLike>(
  bundleBytes: Uint8Array,
): { flow: T; precompiled: PrecompiledFlowArtifact | null } {
  const files = readZipArchive(bundleBytes);
  const flowBytes = files.get('flow.json');
  if (!flowBytes) {
    throw new Error('Invalid .flow bundle: missing flow.json');
  }
  const flow = JSON.parse(utf8Decoder.decode(flowBytes)) as T;

  const restoreAssetsInGraph = (graph: FlowLike): void => {
    for (const node of graph.nodes) {
      const d = node.data as Record<string, unknown>;
      if (node.type === 'asset' && typeof d.assetRef === 'string') {
        const bytes = files.get(d.assetRef);
        if (!bytes) {
          throw new Error(`Invalid .flow bundle: missing referenced asset "${d.assetRef}"`);
        }
        const { assetRef: _drop, ...rest } = d;
        node.data = {
          ...rest,
          base64: bytesToBase64(bytes),
          size: bytes.byteLength,
        };
      }
      for (const key of ['subgraph', 'thenSubgraph', 'elseSubgraph']) {
        const sub = d[key] as FlowLike | undefined;
        if (sub && Array.isArray(sub.nodes) && Array.isArray(sub.edges)) {
          restoreAssetsInGraph(sub);
        }
      }
    }
  };

  restoreAssetsInGraph(flow);

  let precompiled: PrecompiledFlowArtifact | null = null;
  const compiledBytes = files.get('compiled.json');
  if (compiledBytes) {
    try {
      const parsed = JSON.parse(utf8Decoder.decode(compiledBytes)) as PrecompiledFlowArtifact;
      if (
        parsed &&
        parsed.version === 1 &&
        typeof parsed.structureHash === 'string' &&
        typeof parsed.functionCode === 'string' &&
        parsed.structureHash === hashFlowStructure(flow)
      ) {
        precompiled = parsed;
      }
    } catch {
      precompiled = null;
    }
  }

  return { flow, precompiled };
}

/** Unpack a `.flow` ZIP bundle back into a self-contained runnable Flow graph. */
export function unpackFlowBundle<T extends FlowLike = FlowLike>(bundleBytes: Uint8Array): T {
  return unpackFlowBundleWithCompiled<T>(bundleBytes).flow;
}
