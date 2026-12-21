import type { Tokens } from "marked";
import { drawable } from "./glyphs.ts";
import { plainText } from "./inline.ts";
import { contentBottom, contentLeft, type Doc, ensureSpace, INK, RULE, setFont } from "./layout.ts";

const SIZE = 9;
const PAD = 4;
const MIN_COL = 36;
const MAX_CELL_CHARS = 1500;

function cellText(cell: Tokens.TableCell, header: boolean): string {
  const text = plainText(cell.tokens).slice(0, MAX_CELL_CHARS);
  return header ? drawable(text, "bold") : text;
}

/** Natural column widths, scaled down proportionally when the table is wider than the page. */
function columnWidths(doc: Doc, rows: string[][], available: number): number[] {
  const cols = rows[0]?.length ?? 0;
  const natural = Array.from({ length: cols }, (_, c) => {
    const widest = Math.max(...rows.map((r, i) => setFont(doc, i === 0 ? "bold" : "body", SIZE).widthOfString(r[c] ?? "")));
    return Math.max(MIN_COL, Math.min(widest, available * 0.6) + PAD * 2);
  });
  const total = natural.reduce((a, b) => a + b, 0);
  if (total <= available) return natural;
  const shrinkable = natural.map((w) => w - MIN_COL);
  const excess = total - available;
  const room = shrinkable.reduce((a, b) => a + b, 0);
  return natural.map((w, i) => w - (excess * (shrinkable[i] ?? 0)) / Math.max(room, 1));
}

function rowHeight(doc: Doc, cells: string[], widths: number[], header: boolean): number {
  setFont(doc, header ? "bold" : "body", SIZE);
  const heights = cells.map((t, i) => doc.heightOfString(t || " ", { width: (widths[i] ?? MIN_COL) - PAD * 2 }));
  return Math.max(...heights) + PAD * 2;
}

function drawRow(doc: Doc, cells: string[], widths: number[], x0: number, header: boolean): void {
  const height = rowHeight(doc, cells, widths, header);
  const y = doc.y;
  let x = x0;
  cells.forEach((text, i) => {
    const w = widths[i] ?? MIN_COL;
    if (header) doc.rect(x, y, w, height).fill("#e9e9e9");
    doc.lineWidth(0.5).rect(x, y, w, height).stroke(RULE);
    setFont(doc, header ? "bold" : "body", SIZE, INK).text(text, x + PAD, y + PAD, { width: w - PAD * 2 });
    x += w;
  });
  doc.y = y + height;
}

export function drawTable(doc: Doc, token: Tokens.Table, indent: number, available: number): void {
  const header = token.header.map((c) => cellText(c, true));
  const body = token.rows.map((row) => header.map((_, i) => (row[i] ? cellText(row[i], false) : "")));
  const widths = columnWidths(doc, [header, ...body], available);
  const x0 = contentLeft(doc) + indent;

  ensureSpace(doc, rowHeight(doc, header, widths, true) * 2);
  drawRow(doc, header, widths, x0, true);
  for (const row of body) {
    const h = rowHeight(doc, row, widths, false);
    if (doc.y + h > contentBottom(doc)) {
      doc.addPage();
      drawRow(doc, header, widths, x0, true);
    }
    drawRow(doc, row, widths, x0, false);
  }
  doc.x = contentLeft(doc);
  doc.y += 8;
}
