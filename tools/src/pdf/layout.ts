import type PDFDocument from "pdfkit";
import { FONTS, type FontName } from "../config.ts";
import type { Run } from "./inline.ts";

export type Doc = InstanceType<typeof PDFDocument>;

export const INK = "#1a1a1a";
export const MUTED = "#666666";
export const RULE = "#9a9a9a";
export const CODE_BG = "#f2f2f2";
export const BODY_SIZE = 10.5;

export function registerFonts(doc: Doc): void {
  for (const [name, path] of Object.entries(FONTS)) doc.registerFont(name, path);
}

export function contentLeft(doc: Doc): number {
  return doc.page.margins.left;
}

export function contentWidth(doc: Doc): number {
  return doc.page.width - doc.page.margins.left - doc.page.margins.right;
}

export function contentBottom(doc: Doc): number {
  return doc.page.height - doc.page.margins.bottom;
}

export function atPageTop(doc: Doc): boolean {
  return doc.y <= doc.page.margins.top + 1;
}

/** Start a new page unless `height` points still fit on this one. */
export function ensureSpace(doc: Doc, height: number): void {
  if (doc.y + height > contentBottom(doc) && !atPageTop(doc)) doc.addPage();
}

export interface RunStyle {
  x: number;
  width: number;
  size: number;
  color: string;
}

/** Write font runs as one flowing paragraph (pdfkit continued text). */
export function writeRuns(doc: Doc, runs: Run[], style: RunStyle): void {
  if (runs.length === 0) return;
  doc.fontSize(style.size);
  ensureSpace(doc, doc.font(runs[0]?.font ?? "body").currentLineHeight(true));
  runs.forEach((run, i) => {
    const options = {
      width: style.width,
      continued: i < runs.length - 1,
      lineGap: 2,
      link: run.link ?? null,
      underline: run.link !== undefined,
    } as const;
    doc.font(run.font).fontSize(style.size).fillColor(run.link ? "#1b64be" : style.color);
    if (i === 0) doc.text(run.text, style.x, doc.y, options);
    else doc.text(run.text, options);
  });
  doc.x = contentLeft(doc);
}

export function setFont(doc: Doc, font: FontName, size: number, color = INK): Doc {
  return doc.font(font).fontSize(size).fillColor(color);
}
