import { extname } from "node:path";
import type { ToolsConfig } from "./config.ts";
import { ToolError } from "./errors.ts";
import { encodeImage, type JimpImage, loadImage, MAX_PIXELS } from "./images.ts";
import { type OutputTarget, resolveInput, resolveOutput, writeOutput } from "./paths.ts";
import { serialQueue } from "./queue.ts";

const MAX_SIDE = 10_000;

/** Decoded bitmaps can reach 240 MB (60 MP x 4 B), so transforms run one at a time. */
const enqueue = serialQueue();

export interface TransformOptions {
  resize?: { width?: number; height?: number; fit: "contain" | "cover" | "fill" };
  crop?: { x: number; y: number; width: number; height: number };
  /** clockwise degrees */
  rotate?: 90 | 180 | 270;
  format?: "png" | "jpeg";
  quality?: number;
}

function formatFor(outputPath: string, requested?: "png" | "jpeg"): "png" | "jpeg" {
  const ext = extname(outputPath).toLowerCase();
  const fromExt = ext === ".png" ? "png" : ext === ".jpg" || ext === ".jpeg" ? "jpeg" : undefined;
  if (requested && fromExt && requested !== fromExt) {
    throw new ToolError(`format "${requested}" does not match the output extension ${ext}`);
  }
  return requested ?? fromExt ?? "png";
}

/** The resized bitmap is allocated in full, so cap its pixel count like a decoded input. */
function checkResult(w: number, h: number): void {
  if (w * h > MAX_PIXELS) throw new ToolError(`resized image would be too large (${w}x${h}, limit ${MAX_PIXELS / 1_000_000} megapixels)`);
}

function checkSide(value: number, name: string): void {
  if (!Number.isInteger(value) || value < 1 || value > MAX_SIDE) {
    throw new ToolError(`${name} must be an integer between 1 and ${MAX_SIDE}`);
  }
}

/** Apply crop → rotate → resize, then encode. Returns the final relative output path. */
export function transformImage(
  cfg: ToolsConfig,
  inputPath: string,
  outputPath: string,
  opts: TransformOptions,
): Promise<{ path: string; width: number; height: number }> {
  return enqueue(() => transformNow(cfg, inputPath, outputPath, opts));
}

async function transformNow(
  cfg: ToolsConfig,
  inputPath: string,
  outputPath: string,
  opts: TransformOptions,
): Promise<{ path: string; width: number; height: number }> {
  const format = formatFor(outputPath, opts.format);
  const target = await resolveOutput(cfg, outputPath, format === "png" ? [".png"] : [".jpg", ".jpeg"]);
  const input = await resolveInput(cfg, inputPath);
  const { image } = await loadImage(input.abs);

  if (opts.crop) {
    const { x, y, width, height } = opts.crop;
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0) {
      throw new ToolError("crop x and y must be non-negative integers");
    }
    checkSide(width, "crop.width");
    checkSide(height, "crop.height");
    if (x + width > image.width || y + height > image.height) {
      throw new ToolError(`crop rectangle exceeds the image (${image.width}x${image.height})`);
    }
    image.crop({ x, y, w: width, h: height });
  }
  if (opts.rotate) image.rotate(360 - opts.rotate); // jimp rotates counter-clockwise

  if (opts.resize) resizeImage(image, opts.resize);
  return finish(image, target, format, opts.quality);
}

/** Every bitmap jimp allocates here is at most the requested size, which is capped like a decoded input. */
function resizeImage(image: JimpImage, { width, height, fit }: NonNullable<TransformOptions["resize"]>): void {
  if (width === undefined && height === undefined) throw new ToolError("resize needs width and/or height");
  if (width !== undefined) checkSide(width, "resize.width");
  if (height !== undefined) checkSide(height, "resize.height");
  if (width === undefined || height === undefined) {
    const scale = width !== undefined ? width / image.width : (height ?? 1) / image.height;
    const w = Math.max(1, Math.round(image.width * scale));
    const h = Math.max(1, Math.round(image.height * scale));
    checkResult(w, h);
    image.resize({ w, h });
    return;
  }
  checkResult(width, height);
  if (fit === "contain") {
    image.contain({ w: width, h: height });
  } else if (fit === "cover") {
    // jimp cover() scales the whole image before cropping, which for extreme aspect
    // ratios allocates far more than width x height; crop the kept region first.
    image.crop(image.coverRect({ w: width, h: height }));
    image.resize({ w: width, h: height });
  } else {
    image.resize({ w: width, h: height });
  }
}

async function finish(
  image: JimpImage,
  target: OutputTarget,
  format: "png" | "jpeg",
  requestedQuality: number | undefined,
): Promise<{ path: string; width: number; height: number }> {
  const quality = requestedQuality ?? 90;
  if (!Number.isInteger(quality) || quality < 1 || quality > 100) throw new ToolError("quality must be 1..100");
  const bytes = await encodeImage(image, format, quality);
  return { path: await writeOutput(target, bytes), width: image.width, height: image.height };
}
