// A minimal PNG reader: header fields, chunk names, and the pixels of 8-bit, non-interlaced
// RGB / RGBA files (what ImageMagick and Expo write). Used by the prebuild gate
// (scripts/prebuild-ios.ts checks the generated app icon) and by the brand-asset tests.
import { inflateSync } from "node:zlib";

export interface PngInfo {
  width: number;
  height: number;
  bitDepth: number;
  /** 0 grey, 2 RGB, 3 palette, 4 grey+alpha, 6 RGB+alpha. */
  colorType: number;
  interlace: number;
  chunks: string[];
  /** True when any pixel can be transparent: an alpha channel, or a tRNS chunk. */
  hasAlpha: boolean;
}

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function* chunksOf(bytes: Uint8Array): Generator<{ type: string; data: Uint8Array }> {
  if (!SIGNATURE.every((b, i) => bytes[i] === b)) throw new Error("not a PNG file");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let o = 8; o + 12 <= bytes.length; ) {
    const len = view.getUint32(o);
    yield { type: String.fromCharCode(...bytes.subarray(o + 4, o + 8)), data: bytes.subarray(o + 8, o + 8 + len) };
    o += 12 + len;
  }
}

export function pngInfo(bytes: Uint8Array): PngInfo {
  const chunks = [...chunksOf(bytes)];
  const ihdr = chunks[0];
  if (!ihdr || ihdr.type !== "IHDR" || ihdr.data.length !== 13) throw new Error("PNG has no IHDR");
  const view = new DataView(ihdr.data.buffer, ihdr.data.byteOffset, 13);
  const colorType = ihdr.data[9]!;
  const names = chunks.map((c) => c.type);
  return {
    width: view.getUint32(0),
    height: view.getUint32(4),
    bitDepth: ihdr.data[8]!,
    colorType,
    interlace: ihdr.data[12]!,
    chunks: names,
    hasAlpha: colorType === 4 || colorType === 6 || names.includes("tRNS"),
  };
}

/** Decoded pixels, `channels` bytes each (3 for RGB, 4 for RGBA), row by row. */
export function pngPixels(bytes: Uint8Array): { info: PngInfo; channels: number; data: Uint8Array } {
  const info = pngInfo(bytes);
  if (info.bitDepth !== 8 || info.interlace !== 0 || (info.colorType !== 2 && info.colorType !== 6)) {
    throw new Error(`unsupported PNG (bit depth ${info.bitDepth}, colour type ${info.colorType}, interlace ${info.interlace})`);
  }
  const channels = info.colorType === 2 ? 3 : 4;
  const stride = info.width * channels;
  const raw = inflateSync(Buffer.concat([...chunksOf(bytes)].filter((c) => c.type === "IDAT").map((c) => c.data)));
  const data = new Uint8Array(stride * info.height);
  for (let y = 0; y < info.height; y++) {
    const filter = raw[y * (stride + 1)]!;
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? data[dst + x - channels]! : 0; // left
      const b = y > 0 ? data[dst + x - stride]! : 0; // above
      const c = x >= channels && y > 0 ? data[dst + x - stride - channels]! : 0; // above left
      let predicted = 0;
      if (filter === 1) predicted = a;
      else if (filter === 2) predicted = b;
      else if (filter === 3) predicted = (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        predicted = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      } else if (filter !== 0) throw new Error(`bad PNG filter ${filter}`);
      data[dst + x] = (raw[src + x]! + predicted) & 0xff;
    }
  }
  return { info, channels, data };
}

/** Mean colour of the `size`×`size` patch whose top-left pixel is (x0, y0), as [r, g, b]. */
export function meanColor(px: { info: PngInfo; channels: number; data: Uint8Array }, x0: number, y0: number, size: number): [number, number, number] {
  const sum = [0, 0, 0];
  for (let y = y0; y < y0 + size; y++) {
    for (let x = x0; x < x0 + size; x++) {
      const o = (y * px.info.width + x) * px.channels;
      for (let c = 0; c < 3; c++) sum[c]! += px.data[o + c]!;
    }
  }
  const n = size * size;
  return [Math.round(sum[0]! / n), Math.round(sum[1]! / n), Math.round(sum[2]! / n)];
}
