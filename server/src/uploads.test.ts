import { describe, expect, test } from "bun:test";
import { sanitizeName, sniffUpload } from "./uploads.ts";

const bytes = (...xs: number[]): Uint8Array => new Uint8Array(xs);
const text = (s: string): Uint8Array => new TextEncoder().encode(s);

describe("sniffUpload", () => {
  test("recognises accepted formats by magic bytes", () => {
    expect(sniffUpload(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0))).toBe("image/png");
    expect(sniffUpload(bytes(0xff, 0xd8, 0xff, 0xe0))).toBe("image/jpeg");
    expect(sniffUpload(text("GIF89a...."))).toBe("image/gif");
    expect(sniffUpload(text("RIFF\0\0\0\0WEBPVP8 "))).toBe("image/webp");
    expect(sniffUpload(text("\0\0\0\x18ftypheic\0\0"))).toBe("image/heic");
    expect(sniffUpload(text("\0\0\0\x18ftypmif1\0\0"))).toBe("image/heic");
    expect(sniffUpload(text("%PDF-1.7\n"))).toBe("application/pdf");
    expect(sniffUpload(text("hello — wörld\n"))).toBe("text/plain");
  });

  test("rejects binary that is not accepted", () => {
    expect(sniffUpload(bytes(0x7f, 0x45, 0x4c, 0x46, 0))).toBeNull();
    expect(sniffUpload(bytes(0xc3, 0x28))).toBeNull();
    expect(sniffUpload(text("text with\0nul"))).toBeNull();
  });
});

describe("sanitizeName", () => {
  test("strips directories and unsafe characters", () => {
    expect(sanitizeName("../../evil.png", "image/png")).toBe("evil.png");
    expect(sanitizeName("..\\..\\win.png", "image/png")).toBe("win.png");
    expect(sanitizeName("my photo (1).PNG", "image/png")).toBe("my_photo_1_.png");
    expect(sanitizeName("\u0001.hidden", "text/plain")).toBe("hidden.txt");
    expect(sanitizeName("", "application/pdf")).toBe("file.pdf");
  });

  test("binary types get an extension matching their bytes", () => {
    expect(sanitizeName("shot.jpg", "image/png")).toBe("shot.png");
    expect(sanitizeName("photo.jpeg", "image/jpeg")).toBe("photo.jpeg");
    expect(sanitizeName("paste", "image/png")).toBe("paste.png");
    expect(sanitizeName("notes.md", "text/plain")).toBe("notes.md");
  });

  test("caps length at 100 keeping the extension", () => {
    const name = sanitizeName(`${"a".repeat(300)}.pdf`, "application/pdf");
    expect(name.length).toBe(100);
    expect(name.endsWith(".pdf")).toBe(true);
  });
});
