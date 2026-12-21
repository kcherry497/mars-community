// PDF → text for read_text. Extraction runs in a short-lived child Bun process (pdftext-child.ts, PDF.js via unpdf
// 2.2.3, whose bundled PDF.js build contains no eval and no Function constructor) with a hard timeout, so a hostile
// or pathological PDF cannot stall the shared MCP server. One extraction runs at a time per process.
import { join } from "node:path";
import { ToolError } from "./errors.ts";
import type { PdfTextResult } from "./pdftext-child.ts";
import { serialQueue } from "./queue.ts";

const CHILD = join(import.meta.dir, "pdftext-child.ts");

export interface PdfTextOptions {
  maxPages: number;
  /** Characters of text to extract at most (across pages). */
  maxChars: number;
  /** Counted from the moment the child starts, not from the moment the call is queued. */
  timeoutMs: number;
}

export const PDF_DEFAULTS: PdfTextOptions = { maxPages: 200, maxChars: 4_000_000, timeoutMs: 60_000 };

/** Concurrent calls never run several PDF.js children (each holds the whole document in memory) at once. */
const enqueue = serialQueue();

/** The child gets PATH and HOME only: it needs no workspace path, no Ollama URL and no secrets. */
function childEnv(): Record<string, string> {
  const env: Record<string, string> = { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin" };
  if (process.env.HOME) env.HOME = process.env.HOME;
  return env;
}

export function extractPdfText(bytes: Uint8Array<ArrayBuffer>, opts: PdfTextOptions = PDF_DEFAULTS): Promise<PdfTextResult> {
  return enqueue(() => runChild(bytes, opts));
}

async function runChild(bytes: Uint8Array<ArrayBuffer>, opts: PdfTextOptions): Promise<PdfTextResult> {
  const child = Bun.spawn([process.execPath, CHILD, String(opts.maxPages), String(opts.maxChars)], {
    stdin: new Blob([bytes]),
    stdout: "pipe",
    stderr: "ignore",
    env: childEnv(),
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, opts.timeoutMs);
  try {
    const [out] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    if (timedOut) throw new ToolError(`PDF text extraction took longer than ${Math.round(opts.timeoutMs / 1000)} s and was stopped`);
    let parsed: (PdfTextResult & { error?: undefined }) | { error: string };
    try {
      // The result is the last line: anything a library printed before it is ignored.
      parsed = JSON.parse(out.trim().split("\n").pop() ?? "") as typeof parsed;
    } catch {
      throw new ToolError(`PDF text extraction failed (exit code ${child.exitCode ?? child.signalCode ?? "unknown"})`);
    }
    if (parsed.error !== undefined) throw new ToolError(`could not read the PDF: ${parsed.error}`);
    return parsed;
  } finally {
    clearTimeout(timer);
  }
}
