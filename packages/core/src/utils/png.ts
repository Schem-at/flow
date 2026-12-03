/**
 * Minimal pure-JS PNG encoder — RGBA pixels → PNG bytes using stored
 * (uncompressed) zlib deflate blocks. No canvas, no dependencies, so it works
 * identically in browser workers, Bun workers, and SES-adjacent trusted scope.
 * Output is larger than a compressed PNG but perfectly valid; previews are
 * small (≤256²) so size is irrelevant.
 */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  // Batch modulo every 5552 bytes (largest chunk before 32-bit overflow) for ~5x speed.
  const len = bytes.length;
  let i = 0;
  while (i < len) {
    const end = Math.min(len, i + 5552);
    while (i < end) {
      a += bytes[i++];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function writeU32BE(out: Uint8Array, offset: number, value: number): void {
  out[offset] = (value >>> 24) & 0xff;
  out[offset + 1] = (value >>> 16) & 0xff;
  out[offset + 2] = (value >>> 8) & 0xff;
  out[offset + 3] = value & 0xff;
}

function crc32Chunk(typeBytes: readonly number[], data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < 4; i++) {
    crc = CRC_TABLE[(crc ^ typeBytes[i]) & 0xff] ^ (crc >>> 8);
  }
  for (let i = 0; i < data.length; i++) {
    crc = CRC_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function writeChunk(out: Uint8Array, offset: number, type: string, data: Uint8Array): number {
  const t0 = type.charCodeAt(0);
  const t1 = type.charCodeAt(1);
  const t2 = type.charCodeAt(2);
  const t3 = type.charCodeAt(3);
  writeU32BE(out, offset, data.length);
  out[offset + 4] = t0;
  out[offset + 5] = t1;
  out[offset + 6] = t2;
  out[offset + 7] = t3;
  out.set(data, offset + 8);
  writeU32BE(out, offset + 8 + data.length, crc32Chunk([t0, t1, t2, t3], data));
  return offset + 12 + data.length;
}

/** Wrap raw bytes in a zlib stream using stored (type-0) deflate blocks. */
function zlibStored(raw: Uint8Array): Uint8Array {
  const MAX_BLOCK = 65535;
  const blockCount = Math.max(1, Math.ceil(raw.length / MAX_BLOCK));
  const out = new Uint8Array(2 + blockCount * 5 + raw.length + 4);
  let offset = 0;
  out[offset++] = 0x78; // CMF: deflate, 32K window
  out[offset++] = 0x01; // FLG: no preset dict, fastest
  for (let i = 0; i < blockCount; i++) {
    const start = i * MAX_BLOCK;
    const len = Math.min(MAX_BLOCK, raw.length - start);
    out[offset++] = i === blockCount - 1 ? 1 : 0; // BFINAL
    out[offset++] = len & 0xff;
    out[offset++] = (len >>> 8) & 0xff;
    out[offset++] = ~len & 0xff;
    out[offset++] = (~len >>> 8) & 0xff;
    out.set(raw.subarray(start, start + len), offset);
    offset += len;
  }
  writeU32BE(out, offset, adler32(raw));
  return out;
}

/** Encode width×height RGBA pixels (4 bytes per pixel) as a PNG file (zero JS array spreads). */
export function encodePng(width: number, height: number, rgba: Uint8Array): Uint8Array {
  if (rgba.length !== width * height * 4) {
    throw new Error(`encodePng: expected ${width * height * 4} bytes, got ${rgba.length}`);
  }
  const rowBytes = width * 4;
  const raw = new Uint8Array(height * (1 + rowBytes));
  for (let y = 0; y < height; y++) {
    const dst = y * (1 + rowBytes);
    raw[dst] = 0;
    raw.set(rgba.subarray(y * rowBytes, (y + 1) * rowBytes), dst + 1);
  }

  const ihdr = new Uint8Array(13);
  writeU32BE(ihdr, 0, width);
  writeU32BE(ihdr, 4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const idat = zlibStored(raw);
  const empty = new Uint8Array(0);

  const out = new Uint8Array(8 + (12 + ihdr.length) + (12 + idat.length) + 12);
  out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  let off = 8;
  off = writeChunk(out, off, 'IHDR', ihdr);
  off = writeChunk(out, off, 'IDAT', idat);
  writeChunk(out, off, 'IEND', empty);
  return out;
}
