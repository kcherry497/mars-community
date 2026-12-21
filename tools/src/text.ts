// read_text: read a text file or a PDF's text from inside one session folder, a window of lines at a time.
import { readFile } from "node:fs/promises";
import type { ToolsConfig } from "./config.ts";
import { ToolError } from "./errors.ts";
import { sniffImage } from "./images.ts";
import { readOffice } from "./office.ts";
import { ocrPdfPage, OCR_PAGE_LIMIT } from "./ocr.ts";
import { resolveInput } from "./paths.ts";
import { extractPdfText, PDF_DEFAULTS, type PdfTextOptions } from "./pdftext.ts";

// The two caps below are set by the harness, not by taste. OpenCode 1.19.6 cuts any tool result of more than 2,000
// lines or more than 50 KiB (measured: 2,000 lines and 51,142 bytes pass, 2,001 lines and 51,242 bytes are cut) and
// tells the model to open the saved copy with its Read or Grep tool. Both are denied here (ISC-153), so a cut result
// would silently lose the rest of the window, including the note that says where to continue. A full answer (header +
// window + notes) must therefore stay under both limits. tests/isolation.e2e.test.ts checks this against OpenCode.
export const DEFAULT_MAX_LINES = 400;
/** Header and notes add at most 3 lines, so a full answer stays under OpenCode's 2,000-line limit. */
export const MAX_LINES_CAP = 1990;
/** Content bytes per call (UTF-8). Header and notes come on top and stay far below the 3,200 bytes left. */
export const MAX_OUTPUT_BYTES = 48_000;
/** Longer lines are split into pieces of this many characters, so every part of a one-line file can be reached. */
export const WRAP_CHARS = 2_000;
/** Larger files are refused before they are read (uploads are capped at 25 MB). */
export const MAX_FILE_BYTES = 32 * 1024 * 1024;

export interface ReadTextOptions {
  startLine?: number;
  maxLines?: number;
  pdf?: PdfTextOptions;
}

function isPdf(bytes: Uint8Array): boolean {
  return bytes.length >= 5 && String.fromCharCode(...bytes.subarray(0, 5)) === "%PDF-";
}

/** UTF-8 text without NUL bytes, or null. A leading BOM is dropped. */
function decodeText(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return null;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return text.startsWith("\uFEFF") ? text.slice(1) : text;
  } catch {
    return null;
  }
}

function splitLines(text: string): string[] {
  const lines = text.split(/\r\n|\n|\r/);
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** Split every line longer than WRAP_CHARS into pieces (never inside a surrogate pair). */
function wrapLongLines(lines: string[]): { lines: string[]; wrapped: boolean } {
  if (!lines.some((l) => l.length > WRAP_CHARS)) return { lines, wrapped: false };
  const out: string[] = [];
  for (const line of lines) {
    if (line.length <= WRAP_CHARS) {
      out.push(line);
      continue;
    }
    for (let at = 0; at < line.length; ) {
      let end = Math.min(line.length, at + WRAP_CHARS);
      const last = line.charCodeAt(end - 1);
      if (end < line.length && last >= 0xd800 && last <= 0xdbff) end -= 1;
      out.push(line.slice(at, end));
      at = end;
    }
  }
  return { lines: out, wrapped: true };
}

/** Lines startLine.. that fit in maxLines and MAX_OUTPUT_BYTES. Every line is at most 3 x WRAP_CHARS bytes, so at least one fits. */
function windowOf(lines: string[], startLine: number, maxLines: number): { body: string; last: number } {
  const out: string[] = [];
  let bytes = 0;
  const end = Math.min(lines.length, startLine - 1 + maxLines);
  for (let i = startLine - 1; i < end; i++) {
    const line = lines[i] ?? "";
    const size = Buffer.byteLength(line, "utf8") + 1;
    if (bytes + size > MAX_OUTPUT_BYTES) break;
    out.push(line);
    bytes += size;
  }
  return { body: out.join("\n"), last: startLine + out.length - 1 };
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

export async function readText(cfg: ToolsConfig, rawPath: string, opts: ReadTextOptions = {}): Promise<string> {
  const startLine = opts.startLine ?? 1;
  const maxLines = Math.min(opts.maxLines ?? DEFAULT_MAX_LINES, MAX_LINES_CAP);
  if (!Number.isInteger(startLine) || startLine < 1) throw new ToolError("start_line must be a whole number of at least 1");
  if (!Number.isInteger(maxLines) || maxLines < 1) throw new ToolError("max_lines must be a whole number of at least 1");

  const file = await resolveInput(cfg, rawPath);
  if (file.size > MAX_FILE_BYTES) throw new ToolError(`${file.rel} is larger than 32 MB; read_text cannot open it`);
  const bytes = new Uint8Array(await readFile(file.abs));
  if (bytes.length === 0) return `${file.rel} is empty.`;

  let kind: string;
  let rawLines: string[];
  let note = "";
  if (isPdf(bytes)) {
    const limits = opts.pdf ?? PDF_DEFAULTS;
    const pdf = await extractPdfText(bytes, limits);
    let remaining = Math.max(0, limits.maxChars - pdf.pages.reduce((n, page) => n + page.length, 0));
    let scanned = 0;
    let skipped = false;
    const failed: number[] = [];
    for (let i = 0; i < pdf.pages.length; i++) {
      if (pdf.pages[i]?.trim()) continue;
      if (!remaining) { pdf.truncated = true; break; }
      if (scanned >= OCR_PAGE_LIMIT) { skipped = true; continue; }
      scanned++;
      try {
        const text = await ocrPdfPage(file.abs, i + 1);
        pdf.pages[i] = text.slice(0, remaining);
        if (text.length > remaining) pdf.truncated = true;
        remaining -= pdf.pages[i]!.length;
      } catch { failed.push(i + 1); }
    }
    if (pdf.pages.every((t) => t.trim() === "")) {
      if (failed.length) throw new ToolError(`PDF OCR failed on pages ${failed.join(", ")}. Check that poppler-utils and tesseract-ocr are installed or upload a page image.`);
      return `${file.rel}: PDF with ${plural(pdf.totalPages, "page")} but no extractable text (it may be a scan or contain only images).` + (skipped ? ` OCR examined the first ${OCR_PAGE_LIMIT} scanned pages.` : "");
    }
    kind = `PDF, ${plural(pdf.totalPages, "page")}`;
    if (pdf.pages.length < pdf.totalPages || pdf.truncated) {
      note = `\n[Only the text of the first ${pdf.pages.length} of ${pdf.totalPages} pages could be read${pdf.truncated ? " (text limit reached)" : ""}.]`;
    }
    rawLines = splitLines(pdf.pages.map((text, i) => `[page ${i + 1}]\n${text.trimEnd()}`).join("\n"));
    if (skipped) note += `\n[OCR limited to the first ${OCR_PAGE_LIMIT} scanned pages. Upload further pages separately.]`;
    if (failed.length) note += `\n[OCR failed on pages ${failed.join(", ")}. Upload those pages as images if needed.]`;
  } else if (/\.(docx|xlsx)$/i.test(file.rel) && bytes[0] === 80 && bytes[1] === 75) {
    const spreadsheet = /\.xlsx$/i.test(file.rel);
    kind = spreadsheet ? "spreadsheet" : "document";
    rawLines = splitLines(await readOffice(file.abs, spreadsheet));
  } else {
    const image = sniffImage(bytes);
    if (image) throw new ToolError(`${file.rel} is an image (${image}), not text; use describe_image to look at it`);
    const text = decodeText(bytes);
    if (text === null) {
      throw new ToolError(`${file.rel} is a binary file, not text; read_text reads text files (txt, md, csv, json, ...) and PDFs`);
    }
    kind = "text";
    rawLines = splitLines(text);
  }

  const { lines, wrapped } = wrapLongLines(rawLines);
  if (wrapped) kind += `, long lines split every ${WRAP_CHARS} characters`;
  const total = lines.length;
  if (startLine > total) throw new ToolError(`start_line ${startLine} is past the end of ${file.rel} (${plural(total, "line")})`);
  const w = windowOf(lines, startLine, maxLines);
  const parts = [`${file.rel} (${kind}) lines ${startLine}-${w.last} of ${total}:`, w.body];
  if (w.last < total) parts.push(`[${plural(total - w.last, "more line")}: call read_text with start_line=${w.last + 1} to continue]`);
  return parts.join("\n") + note;
}
