import { readFile } from "node:fs/promises";
import webp from "@jimp/wasm-webp";
import decodeHeic from "heic-decode";
import { Jimp } from "jimp";
import { ToolError } from "./errors.ts";

export type ImageMime = "image/png" | "image/jpeg" | "image/gif" | "image/webp" | "image/heic";
export type JimpImage = Awaited<ReturnType<typeof Jimp.read>>;

export interface Size {
  width: number;
  height: number;
}

const MAX_INPUT_BYTES = 50 * 1024 * 1024;
export const MAX_PIXELS = 60_000_000;
const MAX_MP = MAX_PIXELS / 1_000_000;
const HEIC_BRANDS = new Set(["heic", "heix", "heim", "heis", "hevc", "hevx", "mif1", "msf1"]);
const webpCodec = webp();

function ascii(bytes: Uint8Array, start: number, end: number): string {
  return String.fromCharCode(...bytes.subarray(start, end));
}

function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export function sniffImage(bytes: Uint8Array): ImageMime | null {
  if (bytes.length < 12) return null;
  if (bytes[0] === 0x89 && ascii(bytes, 1, 4) === "PNG") return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (ascii(bytes, 0, 4) === "GIF8") return "image/gif";
  if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WEBP") return "image/webp";
  if (ascii(bytes, 4, 8) === "ftyp" && HEIC_BRANDS.has(ascii(bytes, 8, 12))) return "image/heic";
  return null;
}

export interface LoadedImage {
  mime: ImageMime;
  bytes: Uint8Array;
  image: JimpImage;
}

export async function readImageFile(absPath: string): Promise<{ mime: ImageMime; bytes: Uint8Array }> {
  const bytes = new Uint8Array(await readFile(absPath));
  if (bytes.length > MAX_INPUT_BYTES) throw new ToolError("image is larger than 50 MB");
  const mime = sniffImage(bytes);
  if (!mime) throw new ToolError("unsupported image format (expected PNG, JPEG, GIF, WebP or HEIC)");
  return { mime, bytes };
}

/**
 * Check the pixel count from the file header before any decoder allocates a bitmap,
 * so a small, highly compressed file cannot make us allocate gigabytes.
 */
export function checkImageSize(mime: ImageMime, bytes: Uint8Array, maxPixels = MAX_PIXELS): Size {
  const size = imageSize(mime, bytes);
  if (!size || size.width < 1 || size.height < 1) throw new ToolError("could not read the image dimensions");
  if (size.width * size.height > maxPixels) {
    throw new ToolError(`image is too large (${size.width}x${size.height}, limit ${maxPixels / 1_000_000} megapixels)`);
  }
  return size;
}

/** Decode PNG/JPEG/GIF via jimp, WebP via @jimp/wasm-webp and HEIC via heic-decode, after a header size check. */
export async function decodeImage(mime: ImageMime, bytes: Uint8Array): Promise<JimpImage> {
  checkImageSize(mime, bytes);
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (mime === "image/webp") {
    const bitmap = await webpCodec.decode(buffer, { maxResolutionInMP: MAX_MP }).catch(() => {
      throw new ToolError("could not decode the WebP image");
    });
    return Jimp.fromBitmap(bitmap);
  }
  if (mime === "image/heic") {
    const { width, height, data } = await decodeHeic({ buffer: bytes });
    checkPixels(width, height);
    return Jimp.fromBitmap({ width, height, data: Buffer.from(data.buffer, data.byteOffset, data.byteLength) });
  }
  // Decoder-side limits as a second line of defence behind checkImageSize.
  const limit = { maxResolutionInMP: MAX_MP };
  const image = await Jimp.read(buffer, { "image/png": limit, "image/jpeg": limit, "image/gif": limit });
  checkPixels(image.width, image.height);
  return image;
}

export async function loadImage(absPath: string): Promise<LoadedImage> {
  const { mime, bytes } = await readImageFile(absPath);
  return { mime, bytes, image: await decodeImage(mime, bytes) };
}

function checkPixels(width: number, height: number): void {
  if (width * height > MAX_PIXELS) throw new ToolError(`image is too large (${width}x${height})`);
}

/** Scale down so the longest side is at most maxSide; returns whether it changed. */
export function fitLongSide(image: JimpImage, maxSide: number): boolean {
  const long = Math.max(image.width, image.height);
  if (long <= maxSide) return false;
  const scale = maxSide / long;
  image.resize({ w: Math.max(1, Math.round(image.width * scale)), h: Math.max(1, Math.round(image.height * scale)) });
  return true;
}

/** JPEG has no alpha: composite onto white first so transparent areas do not turn black. */
export async function encodeImage(image: JimpImage, format: "png" | "jpeg", quality = 90): Promise<Buffer> {
  if (format === "png") return image.getBuffer("image/png");
  const flat = new Jimp({ width: image.width, height: image.height, color: 0xffffffff });
  flat.composite(image, 0, 0);
  return flat.getBuffer("image/jpeg", { quality });
}

/** Pixel dimensions from the file header, without decoding. Null if the header is unreadable. */
export function imageSize(mime: ImageMime, bytes: Uint8Array): Size | null {
  switch (mime) {
    case "image/png":
      return pngSize(bytes);
    case "image/jpeg":
      return jpegSize(bytes);
    case "image/gif":
      return gifSize(bytes);
    case "image/webp":
      return webpSize(bytes);
    case "image/heic":
      return heicSize(bytes);
  }
}

function pngSize(bytes: Uint8Array): Size | null {
  if (bytes.length < 24 || ascii(bytes, 12, 16) !== "IHDR") return null;
  const view = viewOf(bytes);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

/** Walk the JPEG markers up to the first SOFn (which must precede the scan data). */
function jpegSize(bytes: Uint8Array): Size | null {
  const view = viewOf(bytes);
  let i = 2;
  while (i + 1 < bytes.length) {
    if (bytes[i] !== 0xff) return null;
    const marker = bytes[i + 1] ?? 0;
    if (marker === 0xff) {
      i += 1; // fill byte
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      i += 2; // standalone markers carry no length
      continue;
    }
    if (marker === 0xda || marker === 0xd9) return null; // scan or end before any frame header
    if (i + 4 > bytes.length) return null;
    const length = view.getUint16(i + 2);
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      if (i + 9 > bytes.length) return null;
      return { width: view.getUint16(i + 7), height: view.getUint16(i + 5) };
    }
    if (length < 2) return null;
    i += 2 + length;
  }
  return null;
}

/** The larger of the logical screen and the first frame (jimp decodes only frame 0). */
function gifSize(bytes: Uint8Array): Size | null {
  if (bytes.length < 13) return null;
  const view = viewOf(bytes);
  let width = view.getUint16(6, true);
  let height = view.getUint16(8, true);
  const packed = bytes[10] ?? 0;
  let i = 13 + (packed & 0x80 ? 3 * 2 ** ((packed & 0x07) + 1) : 0);
  while (i < bytes.length) {
    const block = bytes[i];
    if (block === 0x2c) {
      if (i + 10 > bytes.length) return null;
      width = Math.max(width, view.getUint16(i + 5, true));
      height = Math.max(height, view.getUint16(i + 7, true));
      return { width, height };
    }
    if (block !== 0x21 || i + 2 > bytes.length) return null; // extension blocks are the only other thing allowed before a frame
    i += 2;
    while (i < bytes.length && bytes[i] !== 0) i += (bytes[i] ?? 0) + 1;
    i += 1;
  }
  return null;
}

/** First chunk of a WebP: VP8 (lossy), VP8L (lossless) or VP8X (extended canvas). */
function webpSize(bytes: Uint8Array): Size | null {
  if (bytes.length < 30) return null;
  const b = (k: number): number => bytes[k] ?? 0;
  switch (ascii(bytes, 12, 16)) {
    case "VP8 ":
      if (b(23) !== 0x9d || b(24) !== 0x01 || b(25) !== 0x2a) return null;
      return { width: (b(26) | (b(27) << 8)) & 0x3fff, height: (b(28) | (b(29) << 8)) & 0x3fff };
    case "VP8L": {
      if (b(20) !== 0x2f) return null;
      const bits = (b(21) | (b(22) << 8) | (b(23) << 16) | (b(24) << 24)) >>> 0;
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    case "VP8X":
      return { width: (b(24) | (b(25) << 8) | (b(26) << 16)) + 1, height: (b(27) | (b(28) << 8) | (b(29) << 16)) + 1 };
    default:
      return null;
  }
}

interface Box {
  type: string;
  start: number;
  end: number;
}

/** ISO-BMFF boxes between start and end (content offsets exclude the box header). */
function boxes(bytes: Uint8Array, start: number, end: number): Box[] {
  const view = viewOf(bytes);
  const out: Box[] = [];
  let p = start;
  while (p + 8 <= end) {
    let size = view.getUint32(p);
    let header = 8;
    if (size === 1) {
      if (p + 16 > end) break;
      size = Number(view.getBigUint64(p + 8));
      header = 16;
    } else if (size === 0) {
      size = end - p;
    }
    if (size < header || p + size > end) break;
    out.push({ type: ascii(bytes, p + 4, p + 8), start: p + header, end: p + size });
    p += size;
  }
  return out;
}

/** Largest 'ispe' (image spatial extents) property in meta/iprp/ipco; every HEIF image item must have one. */
function heicSize(bytes: Uint8Array): Size | null {
  const view = viewOf(bytes);
  let best: Size | null = null;
  for (const meta of boxes(bytes, 0, bytes.length).filter((b) => b.type === "meta")) {
    for (const iprp of boxes(bytes, meta.start + 4, meta.end).filter((b) => b.type === "iprp")) {
      for (const ipco of boxes(bytes, iprp.start, iprp.end).filter((b) => b.type === "ipco")) {
        for (const ispe of boxes(bytes, ipco.start, ipco.end).filter((b) => b.type === "ispe")) {
          if (ispe.start + 12 > ispe.end) continue;
          const size = { width: view.getUint32(ispe.start + 4), height: view.getUint32(ispe.start + 8) };
          if (!best || size.width * size.height > best.width * best.height) best = size;
        }
      }
    }
  }
  return best;
}
