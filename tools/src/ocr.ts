import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serialQueue } from "./queue.ts";
import { ToolError } from "./errors.ts";

const execute = promisify(execFile);
const enqueue = serialQueue();
export const OCR_PAGE_LIMIT = 6;
export function ocrPdfPage(file: string, page: number): Promise<string> {
  return enqueue(async () => {
    const dir = await mkdtemp(join(tmpdir(), "mars-ocr-"));
    const prefix = join(dir, "page");
    const bounded = (args: string[]) => execute("/usr/bin/prlimit", [
      "--as=536870912", "--cpu=8", "--fsize=16777216", "--", ...args,
    ], { cwd: dir, timeout: 10000, killSignal: "SIGKILL", maxBuffer: 256000, env: { PATH: "/usr/bin:/bin", OMP_THREAD_LIMIT: "1" } });
    try {
      await bounded(["pdftoppm", "-f", String(page), "-l", String(page), "-scale-to", "1800", "-gray", "-singlefile", file, prefix]);
      return (await bounded(["tesseract", prefix + ".pgm", "stdout", "-l", "eng"])).stdout.trim();
    } catch { throw new ToolError("PDF OCR failed. Check that poppler-utils and tesseract-ocr are installed or upload a page image."); }
    finally { await rm(dir, { recursive: true, force: true }); }
  });
}
