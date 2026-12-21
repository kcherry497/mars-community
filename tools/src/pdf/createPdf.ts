import PDFDocument from "pdfkit";
import type { ToolsConfig } from "../config.ts";
import { ToolError } from "../errors.ts";
import { resolveOutput, writeOutput } from "../paths.ts";
import { drawable } from "./glyphs.ts";
import { contentLeft, contentWidth, type Doc, MUTED, registerFonts, setFont } from "./layout.ts";
import { lexMarkdown } from "./lex.ts";
import { MarkdownPdfRenderer, PageLimitError } from "./render.ts";

export const MAX_MARKDOWN_BYTES = 1024 * 1024;
export const MAX_PAGES = 500;
const MARGIN = 54;

export interface CreatePdfResult {
  path: string;
  pages: number;
  warnings: string[];
}

function addPageNumbers(doc: Doc): number {
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    const bottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0; // writing inside the margin must not trigger a new page
    setFont(doc, "body", 8.5, MUTED).text(`Page ${i + 1} of ${range.count}`, contentLeft(doc), doc.page.height - 34, {
      width: contentWidth(doc),
      align: "center",
      lineBreak: false,
    });
    doc.page.margins.bottom = bottom;
  }
  return range.count;
}

function collect(doc: Doc): Promise<Buffer> {
  const chunks: Buffer[] = [];
  return new Promise((resolve, reject) => {
    doc.on("data", (c: Buffer) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });
}

export async function createPdf(
  cfg: ToolsConfig,
  markdown: string,
  outputPath: string,
  options: { title?: string; pageSize?: "letter" | "a4" } = {},
): Promise<CreatePdfResult> {
  if (Buffer.byteLength(markdown, "utf8") > MAX_MARKDOWN_BYTES) throw new ToolError("markdown is larger than 1 MB");
  const target = await resolveOutput(cfg, outputPath, [".pdf"]);
  const title = options.title ? drawable(options.title, "bold").slice(0, 300) : undefined;

  const doc: Doc = new PDFDocument({
    size: options.pageSize === "a4" ? "A4" : "LETTER",
    margin: MARGIN,
    bufferPages: true,
    info: title ? { Title: title } : {},
  });
  const done = collect(doc);
  // pdfkit keeps every buffered page in memory (measured: 10,592 pages from 1 MB of
  // one-word paragraphs peaked at 1.27 GB RSS), so stop as soon as the limit is crossed.
  let pageCount = 1;
  doc.on("pageAdded", () => {
    pageCount += 1;
    if (pageCount > MAX_PAGES) throw new PageLimitError(`the PDF would be longer than ${MAX_PAGES} pages`);
  });
  registerFonts(doc);
  if (title) {
    setFont(doc, "bold", 22).text(title, contentLeft(doc), doc.y, { width: contentWidth(doc) });
    doc.y += 12;
  }
  const renderer = new MarkdownPdfRenderer(doc, cfg, target.sessionId);
  await renderer.blocks(dropDuplicateTitle(lexMarkdown(markdown), title));
  const pages = addPageNumbers(doc);
  doc.end();
  const path = await writeOutput(target, await done);
  return { path, pages, warnings: renderer.warnings };
}

/** Models often repeat the title as the first heading; drawing both prints the title twice. */
export function dropDuplicateTitle<T extends { type: string; text?: string; depth?: number }>(tokens: T[], title: string | undefined): T[] {
  if (!title) return tokens;
  const norm = (s: string) => s.replace(/[*_`#]/g, "").replace(/\s+/g, " ").trim().toLowerCase();
  const i = tokens.findIndex((tk) => tk.type !== "space");
  const first = tokens[i];
  if (first && first.type === "heading" && (first.depth ?? 1) <= 2 && norm(first.text ?? "") === norm(title)) return [...tokens.slice(0, i), ...tokens.slice(i + 1)];
  return tokens;
}
