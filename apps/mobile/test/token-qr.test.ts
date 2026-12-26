import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { prepareZXingModule, readBarcodes } from "zxing-wasm/reader";
import { parseTokenInput } from "../src/lib/token";
import { readEnrollmentQr } from "../src/lib/enrollment-qr";
import { qrMatrix, QUIET_ZONE, renderQR } from "../scripts/token-qr";

// The decoder's wasm comes from node_modules (no CDN fetch).
const wasm = readFileSync(join(import.meta.dir, "..", "node_modules", "zxing-wasm", "dist", "reader", "zxing_reader.wasm"));
const ready = prepareZXingModule({ overrides: { wasmBinary: wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength) as ArrayBuffer }, fireImmediately: true });

test.skipIf(!Bun.which("qrencode"))("enrollment PNG fills the account and code only on its issuing server", async () => {
  const origin = "https://test.example:8443";
  const code = "0123456789abcdef01234567";
  const proc = Bun.spawn(["bun", join(import.meta.dir, "../scripts/enrollment-qr.ts"), origin, "tester"], {
    stdin: new Blob([code]), stdout: "pipe", stderr: "pipe",
  });
  const png = await new Response(proc.stdout).blob();
  expect(await proc.exited).toBe(0);
  await ready;
  const [symbol] = await readBarcodes(png, { formats:["QRCode"] });
  expect(readEnrollmentQr(symbol!.text, origin)).toEqual({ username:"tester", code });
  expect(() => readEnrollmentQr(symbol!.text, "https://other.example")).toThrow("different");
  expect(() => readEnrollmentQr(code, origin)).toThrow();
});

/** The modules a terminal shows for `text` (half blocks back to two rows per line). */
function fromTerminal(text: string): boolean[][] {
  const rows: boolean[][] = [];
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\x1b\[[0-9;]*m/g, "");
    const chars = [...line];
    rows.push(chars.map((c) => c === "█" || c === "▀"));
    rows.push(chars.map((c) => c === "█" || c === "▄"));
  }
  return rows;
}

/** Decodes a module grid like a camera would: 6 px per module, black on white. */
async function decode(modules: boolean[][]): Promise<string[]> {
  await ready;
  const scale = 6;
  const h = modules.length * scale;
  const w = modules[0]!.length * scale;
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const v = modules[Math.floor(y / scale)]![Math.floor(x / scale)] ? 0 : 255;
      data.set([v, v, v, 255], (y * w + x) * 4);
    }
  const results = await readBarcodes({ data, width: w, height: h, colorSpace: "srgb" } as ImageData, { formats: ["QRCode"] });
  return results.map((r) => r.text);
}

const token = "0123456789abcdef".repeat(4);

describe("token QR for the phone's Scan QR button", () => {
  test("the terminal rendering decodes to the token, and the app's parser accepts what it reads", async () => {
    const out = renderQR(qrMatrix(token));
    const read = await decode(fromTerminal(out));
    expect(read).toEqual([token]);
    expect(parseTokenInput(read[0]!)).toBe(token);
    expect(out).not.toContain(token);
  });

  test("black on white with a 4-module quiet zone on every side, whatever the terminal theme", () => {
    const m = qrMatrix(token);
    const grid = fromTerminal(renderQR(m));
    expect(QUIET_ZONE).toBe(4);
    const n = m.length + 2 * QUIET_ZONE;
    expect(grid[0]!.length).toBe(n);
    for (let i = 0; i < QUIET_ZONE; i++) {
      expect(grid[i]!.every((d) => !d)).toBe(true);
      expect(grid.every((row) => !row[i] && !row[n - 1 - i])).toBe(true);
    }
    for (const line of renderQR(m).split("\n")) expect(line.startsWith("\x1b[38;2;0;0;0m\x1b[48;2;255;255;255m")).toBe(true);
  });

  test("the script reads `token create` output and prints only the QR and the last 4 characters", async () => {
    const cliOutput = `id:    tok_1\nname:  iphone\ntoken: ${token}\n(shown once; store it on the device now)\n`;
    const proc = Bun.spawn(["bun", "run", join(import.meta.dir, "..", "scripts", "token-qr.ts")], { stdin: new Blob([cliOutput]), stdout: "pipe", stderr: "pipe" });
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    expect(code).toBe(0);
    expect(out).not.toContain(token);
    expect(out).toContain("••••cdef");
    expect(await decode(fromTerminal(out.split("\n\n")[0]!))).toEqual([token]);
  });
});
