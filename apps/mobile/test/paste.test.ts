import { describe, expect, test } from "bun:test";
import { PASTE_JPEG_QUALITY, PASTE_PNG_MAX_PIXELS, readClipboardImage, type ClipboardImage, type ClipboardImageSource } from "../src/lib/paste";

const b64 = (n: number): string => Buffer.alloc(n, 7).toString("base64");
const uri = (mime: string, n: number): string => `data:${mime};base64,${b64(n)}`;

/** A clipboard holding one image: `jpegBytes` / `pngBytes` are the sizes of each encoding. */
function clipboard(width: number, height: number, jpegBytes: number, pngBytes: number) {
  const asked: string[] = [];
  const src: ClipboardImageSource = {
    async getImage(format): Promise<ClipboardImage> {
      asked.push(format);
      return { data: format === "jpeg" ? uri("image/jpeg", jpegBytes) : uri("image/png", pngBytes), size: { width, height } };
    },
  };
  return { src, asked };
}

const at = new Date("2026-12-19T10:00:00Z");

describe("pasting an image from the clipboard", () => {
  test("a camera photo is read as JPEG only (its PNG would be several times larger)", async () => {
    const c = clipboard(4032, 3024, 3_000_000, 30_000_000);
    const img = await readClipboardImage(c.src, 25 * 1024 * 1024, at);
    expect(c.asked).toEqual(["jpeg"]);
    expect(img?.mime).toBe("image/jpeg");
    expect(img?.bytes.byteLength).toBe(3_000_000);
    expect(img?.name).toBe("paste-2026-12-19T10-00-00-000.jpg");
  });

  test("a screenshot is read again as PNG (sharp text, keeps transparency)", async () => {
    const c = clipboard(1179, 2556, 400_000, 900_000);
    const img = await readClipboardImage(c.src, 25 * 1024 * 1024, at);
    expect(c.asked).toEqual(["jpeg", "png"]);
    expect(img?.mime).toBe("image/png");
    expect(img?.name.endsWith(".png")).toBe(true);
  });

  test("a small image whose PNG is over the upload limit falls back to the JPEG", async () => {
    const c = clipboard(2000, 2000, 1_000, 5_000);
    const img = await readClipboardImage(c.src, 2_000, at);
    expect(img?.mime).toBe("image/jpeg");
  });

  test("thresholds: JPEG quality 0.9; screenshots of every current iPhone fit under the PNG pixel cap", () => {
    expect(PASTE_JPEG_QUALITY).toBe(0.9);
    expect(1290 * 2796).toBeLessThanOrEqual(PASTE_PNG_MAX_PIXELS);
    expect(4032 * 3024).toBeGreaterThan(PASTE_PNG_MAX_PIXELS);
  });

  test("no image, or an undecodable one, gives null", async () => {
    expect(await readClipboardImage({ getImage: async () => null })).toBeNull();
    expect(await readClipboardImage({ getImage: async () => ({ data: "not a data uri", size: { width: 9000, height: 9000 } }) })).toBeNull();
  });
});
