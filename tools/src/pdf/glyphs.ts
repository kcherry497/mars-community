import { readFileSync } from "node:fs";
import { FONTS, type FontName } from "../config.ts";

/** Code points with a non-zero glyph in a TrueType font's Unicode cmap subtables (formats 4 and 12). */
export function cmapCoverage(font: Buffer): Set<number> {
  const covered = new Set<number>();
  const numTables = font.readUInt16BE(4);
  let cmap = -1;
  for (let i = 0; i < numTables; i++) {
    const rec = 12 + i * 16;
    if (font.toString("latin1", rec, rec + 4) === "cmap") cmap = font.readUInt32BE(rec + 8);
  }
  if (cmap < 0) return covered;
  const subtables = font.readUInt16BE(cmap + 2);
  for (let j = 0; j < subtables; j++) {
    const rec = cmap + 4 + j * 8;
    const platform = font.readUInt16BE(rec);
    const encoding = font.readUInt16BE(rec + 2);
    const isUnicode = platform === 0 || (platform === 3 && (encoding === 1 || encoding === 10));
    if (!isUnicode) continue;
    const sub = cmap + font.readUInt32BE(rec + 4);
    const format = font.readUInt16BE(sub);
    if (format === 4) readFormat4(font, sub, covered);
    else if (format === 12) readFormat12(font, sub, covered);
  }
  return covered;
}

function readFormat4(font: Buffer, sub: number, out: Set<number>): void {
  const segX2 = font.readUInt16BE(sub + 6);
  const ends = sub + 14;
  const starts = ends + segX2 + 2;
  const deltas = starts + segX2;
  const rangeOffsets = deltas + segX2;
  for (let s = 0; s < segX2; s += 2) {
    const start = font.readUInt16BE(starts + s);
    const end = font.readUInt16BE(ends + s);
    const delta = font.readUInt16BE(deltas + s);
    const ro = font.readUInt16BE(rangeOffsets + s);
    for (let c = start; c <= end && c !== 0xffff; c++) {
      let glyph: number;
      if (ro === 0) {
        glyph = (c + delta) & 0xffff;
      } else {
        glyph = font.readUInt16BE(rangeOffsets + s + ro + 2 * (c - start));
        if (glyph !== 0) glyph = (glyph + delta) & 0xffff;
      }
      if (glyph !== 0) out.add(c);
    }
  }
}

function readFormat12(font: Buffer, sub: number, out: Set<number>): void {
  const groups = font.readUInt32BE(sub + 12);
  for (let g = 0; g < groups; g++) {
    const rec = sub + 16 + g * 12;
    const start = font.readUInt32BE(rec);
    const end = font.readUInt32BE(rec + 4);
    const startGlyph = font.readUInt32BE(rec + 8);
    for (let c = start; c <= end; c++) if (startGlyph + (c - start) !== 0) out.add(c);
  }
}

const coverageCache = new Map<FontName, Set<number>>();

function coverage(font: FontName): Set<number> {
  let set = coverageCache.get(font);
  if (!set) {
    set = cmapCoverage(readFileSync(FONTS[font]));
    coverageCache.set(font, set);
  }
  return set;
}

const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });
const INVISIBLE = /[\u200b-\u200d\u2060\ufe00-\ufe0f\u{e0100}-\u{e01ef}\u{e0020}-\u{e007f}]/gu;
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/** Replace each grapheme the font cannot draw with "?" so pdfkit never emits missing glyphs. */
export function drawable(text: string, font: FontName): string {
  const cov = coverage(font);
  const clean = text.replace(/\t/g, "    ").replace(/\r\n?/g, "\n").replace(CONTROL, "");
  let out = "";
  for (const { segment } of segmenter.segment(clean)) {
    const visible = segment.replace(INVISIBLE, "");
    if (visible === "") continue;
    let ok = true;
    for (const ch of visible) {
      const cp = ch.codePointAt(0) ?? 0;
      if (cp !== 10 && !cov.has(cp)) {
        ok = false;
        break;
      }
    }
    out += ok ? visible : "?";
  }
  return out;
}
