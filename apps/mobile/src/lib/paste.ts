import { LIMITS } from "@ia/shared";
import { decodeDataUri, extForMime, pasteFileName } from "./composer";

// Pasting an image from the iOS clipboard. expo-clipboard re-encodes the image in
// the format we ask for and hands it over as one base64 string.

export interface ClipboardImage {
  /** "data:image/...;base64,..." */
  data: string;
  size: { width: number; height: number };
}

export interface ClipboardImageSource {
  getImage(format: "png" | "jpeg"): Promise<ClipboardImage | null>;
}

/**
 * Images up to this many pixels are read again as PNG: screenshots (an iPhone
 * screen is 3.7 MP at most), diagrams and stickers stay sharp and keep their
 * transparency. Camera photos (12 MP and up) stay JPEG.
 */
export const PASTE_PNG_MAX_PIXELS = 4_200_000;
export const PASTE_JPEG_QUALITY = 0.9;

export interface PastedImage {
  name: string;
  mime: string;
  bytes: Uint8Array;
}

/**
 * Reads a clipboard image as JPEG first. A photo re-encoded as PNG is several
 * times the size of its JPEG, so asking for PNG pushed many photos past the
 * 25 MB upload limit and decoded a huge base64 string in JS. Small images are
 * read again as PNG unless that PNG would be over the limit.
 */
export async function readClipboardImage(src: ClipboardImageSource, maxBytes: number = LIMITS.maxUploadBytes, now: Date = new Date()): Promise<PastedImage | null> {
  const jpeg = await src.getImage("jpeg");
  if (!jpeg) return null;
  const pixels = jpeg.size.width * jpeg.size.height;
  if (pixels > 0 && pixels <= PASTE_PNG_MAX_PIXELS) {
    const png = await src.getImage("png").catch(() => null);
    const decoded = png ? decodeDataUri(png.data) : null;
    if (decoded && decoded.bytes.byteLength <= maxBytes) return { name: pasteFileName(extForMime(decoded.mime), now), ...decoded };
  }
  const decoded = decodeDataUri(jpeg.data);
  return decoded ? { name: pasteFileName(extForMime(decoded.mime), now), ...decoded } : null;
}
