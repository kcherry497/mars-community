import { readFile } from "node:fs/promises";
import type { Token, Tokens } from "marked";
import type { ToolsConfig } from "../config.ts";
import { ToolError } from "../errors.ts";
import { checkImageSize, sniffImage } from "../images.ts";
import { type InputFile, resolveSessionInput } from "../paths.ts";
import { drawable } from "./glyphs.ts";
import { decodeEntities, inlineRuns } from "./inline.ts";
import {
  atPageTop,
  BODY_SIZE,
  CODE_BG,
  contentBottom,
  contentLeft,
  contentWidth,
  type Doc,
  ensureSpace,
  INK,
  MUTED,
  RULE,
  setFont,
  writeRuns,
} from "./layout.ts";
import { drawTable } from "./table.ts";

const HEADING_SIZES = [20, 16, 13.5, 12, 11, 10.5] as const;
const LIST_INDENT = 18;
const MAX_LIST_DEPTH = 3;
const PX_TO_PT = 0.75;

/** Per embedded file. */
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
/** Distinct image bytes embedded in one document. */
const MAX_TOTAL_IMAGE_BYTES = 60 * 1024 * 1024;
/** Image references drawn in one document (repeats of one file share a single embedded copy). */
const MAX_IMAGE_DRAWS = 100;
/**
 * pdfkit copies JPEG data into the PDF as-is, but inflates the pixels of PNGs with alpha,
 * transparency or interlacing (measured: peak RSS 403 MB for one 4096x4096 RGBA PNG,
 * 819 MB for 6000x6000), so PNGs get a much lower pixel limit than JPEGs.
 */
const MAX_PNG_PIXELS = 12_000_000;
const MAX_JPEG_PIXELS = 50_000_000;
const MAX_WARNINGS = 20;

/** Thrown from pdfkit's pageAdded event; must abort the document, never become an image warning. */
export class PageLimitError extends ToolError {}

/** pdfkit's opened image; doc.image() accepts it in place of a source and reuses its XObject. */
interface OpenedImage {
  width: number;
  height: number;
  orientation?: number;
  /** The XObject reference; pdfkit creates it before decoding the pixels. */
  obj?: { end(): void } | null;
  embed(doc: Doc): void;
}

function openImage(doc: Doc, bytes: Buffer): OpenedImage {
  return (doc as unknown as { openImage(src: Buffer): OpenedImage }).openImage(bytes);
}

interface Ctx {
  indent: number;
  color: string;
}

/** Renders marked block tokens onto a pdfkit document. Problems with images become warnings. */
export class MarkdownPdfRenderer {
  private readonly warningList: string[] = [];
  private hiddenWarnings = 0;
  /** By absolute path: the embedded image, or why it could not be embedded (never retried). */
  private readonly embedded = new Map<string, OpenedImage | ToolError>();
  private embeddedBytes = 0;
  private draws = 0;

  constructor(
    private readonly doc: Doc,
    private readonly cfg: ToolsConfig,
    private readonly sessionId: string,
  ) {}

  async blocks(tokens: Token[], ctx: Ctx = { indent: 0, color: INK }): Promise<void> {
    for (const token of tokens) await this.block(token, ctx);
  }

  /** At most MAX_WARNINGS messages, then a count of the rest. */
  get warnings(): string[] {
    const more = this.hiddenWarnings ? [`${this.hiddenWarnings} more image warnings not shown`] : [];
    return [...this.warningList, ...more];
  }

  private warn(message: string): void {
    if (this.warningList.length < MAX_WARNINGS) this.warningList.push(message);
    else this.hiddenWarnings += 1;
  }

  private width(ctx: Ctx): number {
    return contentWidth(this.doc) - ctx.indent;
  }

  private async block(token: Token, ctx: Ctx): Promise<void> {
    switch (token.type) {
      case "heading":
        return this.heading(token as Tokens.Heading, ctx);
      case "paragraph":
      case "text":
        return this.paragraph(token as Tokens.Paragraph | Tokens.Text, ctx);
      case "list":
        return this.list(token as Tokens.List, ctx, 0);
      case "code":
        return this.code((token as Tokens.Code).text);
      case "table":
        drawTable(this.doc, token as Tokens.Table, ctx.indent, this.width(ctx));
        return;
      case "hr":
        return this.rule();
      case "blockquote":
        return this.blocks((token as Tokens.Blockquote).tokens, { indent: ctx.indent + 14, color: MUTED });
      case "html":
        return this.plain(decodeEntities((token as Tokens.HTML).text.replace(/<[^>]*>/g, "")).trim(), ctx);
      default:
        return;
    }
  }

  private heading(token: Tokens.Heading, ctx: Ctx): void {
    const size = HEADING_SIZES[Math.min(token.depth, 6) - 1] ?? BODY_SIZE;
    if (!atPageTop(this.doc)) this.doc.y += size * 0.5;
    ensureSpace(this.doc, size * 3.5);
    const runs = inlineRuns(token.tokens, "bold");
    writeRuns(this.doc, runs, { x: contentLeft(this.doc) + ctx.indent, width: this.width(ctx), size, color: ctx.color });
    this.doc.y += size * 0.35;
  }

  /** Inline content, with any images split out and drawn as blocks in reading order. */
  private async paragraph(token: Tokens.Paragraph | Tokens.Text, ctx: Ctx): Promise<void> {
    const inline = token.tokens ?? [{ type: "text", raw: token.text, text: token.text } as Tokens.Text];
    let pending: Token[] = [];
    const flush = (): void => {
      const runs = inlineRuns(pending);
      if (runs.some((r) => r.text.trim() !== "")) {
        writeRuns(this.doc, runs, { x: contentLeft(this.doc) + ctx.indent, width: this.width(ctx), size: BODY_SIZE, color: ctx.color });
      }
      pending = [];
    };
    for (const t of inline) {
      if (t.type === "image") {
        flush();
        await this.image(t as Tokens.Image, ctx);
      } else {
        pending.push(t);
      }
    }
    flush();
    this.doc.y += BODY_SIZE * 0.6;
  }

  private plain(text: string, ctx: Ctx): void {
    if (!text) return;
    writeRuns(this.doc, [{ text: drawable(text, "body"), font: "body" }], {
      x: contentLeft(this.doc) + ctx.indent,
      width: this.width(ctx),
      size: BODY_SIZE,
      color: ctx.color,
    });
    this.doc.y += BODY_SIZE * 0.6;
  }

  private async list(token: Tokens.List, ctx: Ctx, depth: number): Promise<void> {
    const start = typeof token.start === "number" ? token.start : 1;
    for (const [i, item] of token.items.entries()) {
      const marker = item.task ? (item.checked ? "☑" : "☐") : token.ordered ? `${start + i}.` : depth === 0 ? "•" : "◦";
      setFont(this.doc, "body", BODY_SIZE, ctx.color);
      ensureSpace(this.doc, this.doc.currentLineHeight(true) + 2);
      const y = this.doc.y;
      this.doc.text(marker, contentLeft(this.doc) + ctx.indent, y, { width: LIST_INDENT, lineBreak: false });
      this.doc.y = y;
      const inner: Ctx = { indent: ctx.indent + LIST_INDENT, color: ctx.color };
      for (const child of item.tokens) {
        if (child.type === "list") {
          const nested = depth + 1 < MAX_LIST_DEPTH ? inner : { ...inner, indent: ctx.indent };
          await this.list(child as Tokens.List, nested, depth + 1);
        } else if (child.type === "text") {
          this.listText(child as Tokens.Text, inner);
        } else {
          await this.block(child, inner);
        }
      }
    }
    this.doc.y += BODY_SIZE * 0.3;
  }

  private listText(token: Tokens.Text, ctx: Ctx): void {
    const runs = inlineRuns(token.tokens ?? [{ type: "text", raw: token.text, text: token.text } as Tokens.Text]);
    writeRuns(this.doc, runs, { x: contentLeft(this.doc) + ctx.indent, width: this.width(ctx), size: BODY_SIZE, color: ctx.color });
    this.doc.y += 2;
  }

  /** Line-by-line so the grey background follows the block across page breaks. */
  private code(text: string): void {
    const doc = this.doc;
    const x = contentLeft(doc);
    const width = contentWidth(doc);
    const pad = 6;
    setFont(doc, "mono", 8.5);
    ensureSpace(doc, pad * 2 + doc.currentLineHeight(true) * 2);
    doc.rect(x, doc.y, width, pad).fill(CODE_BG);
    doc.y += pad;
    for (const raw of text.split("\n")) {
      const line = drawable(raw, "mono") || " ";
      setFont(doc, "mono", 8.5);
      const h = doc.heightOfString(line, { width: width - 16 });
      if (doc.y + h > contentBottom(doc)) doc.addPage();
      const y = doc.y;
      doc.rect(x, y, width, h).fill(CODE_BG);
      setFont(doc, "mono", 8.5).text(line, x + 8, y, { width: width - 16 });
      doc.y = y + h;
    }
    doc.rect(x, doc.y, width, pad).fill(CODE_BG);
    doc.y += pad + BODY_SIZE * 0.8;
    doc.x = x;
  }

  private rule(): void {
    ensureSpace(this.doc, 16);
    const y = this.doc.y + 6;
    const x = contentLeft(this.doc);
    this.doc.lineWidth(0.75).moveTo(x, y).lineTo(x + contentWidth(this.doc), y).stroke(RULE);
    this.doc.y = y + 10;
  }

  private async image(token: Tokens.Image, ctx: Ctx): Promise<void> {
    const alt = token.text || token.href;
    try {
      if (/^[a-z][a-z0-9+.-]*:/i.test(token.href)) throw new ToolError("only session files can be embedded");
      if (this.draws >= MAX_IMAGE_DRAWS) throw new ToolError(`more than ${MAX_IMAGE_DRAWS} images in one document`);
      const file = await resolveSessionInput(this.cfg, this.sessionId, decodeURI(token.href));
      const img = await this.open(file);
      const rotated = (img.orientation ?? 1) > 4; // pdfkit honours the JPEG EXIF orientation
      const pxW = rotated ? img.height : img.width;
      const pxH = rotated ? img.width : img.height;
      const maxW = this.width(ctx);
      const maxH = contentBottom(this.doc) - this.doc.page.margins.top;
      const scale = Math.min(1, maxW / (pxW * PX_TO_PT), maxH / (pxH * PX_TO_PT));
      const w = pxW * PX_TO_PT * scale;
      const h = pxH * PX_TO_PT * scale;
      ensureSpace(this.doc, h);
      this.doc.image(img as unknown as Buffer, contentLeft(this.doc) + ctx.indent, this.doc.y, { fit: [w, h] });
      this.draws += 1;
      this.doc.y += h + 6;
    } catch (err) {
      if (err instanceof PageLimitError) throw err;
      const reason = err instanceof ToolError ? err.message : "could not be read";
      this.warn(`image "${alt}": ${reason}`);
      this.plain(`[image unavailable: ${alt}]`, { ...ctx, color: MUTED });
    }
  }

  /**
   * Read, check and embed each file once per document. Later references reuse the
   * embedded copy, or fail at once with the first failure, so repeating a bad or huge
   * image is never re-read or re-decoded.
   */
  private async open(file: InputFile): Promise<OpenedImage> {
    const known = this.embedded.get(file.abs);
    if (known instanceof ToolError) throw known;
    if (known) return known;
    try {
      const img = await this.embed(file);
      this.embedded.set(file.abs, img);
      return img;
    } catch (err) {
      const failure = err instanceof ToolError ? err : new ToolError("could not be read");
      this.embedded.set(file.abs, failure);
      throw failure;
    }
  }

  private async embed(file: InputFile): Promise<OpenedImage> {
    if (file.size > MAX_IMAGE_BYTES) throw new ToolError("file is larger than 20 MB");
    if (this.embeddedBytes + file.size > MAX_TOTAL_IMAGE_BYTES) {
      throw new ToolError("images in this document would exceed 60 MB in total");
    }
    const bytes = await readFile(file.abs);
    if (bytes.length > MAX_IMAGE_BYTES) throw new ToolError("file is larger than 20 MB");
    const mime = sniffImage(bytes);
    if (mime !== "image/png" && mime !== "image/jpeg") throw new ToolError("only PNG and JPEG can be embedded");
    checkImageSize(mime, bytes, mime === "image/png" ? MAX_PNG_PIXELS : MAX_JPEG_PIXELS);
    const img = openImage(this.doc, bytes);
    try {
      img.embed(this.doc);
    } catch {
      // pdfkit opened the XObject before decoding; left open, doc.end() would wait for it forever.
      img.obj?.end();
      throw new ToolError("could not be decoded");
    }
    this.embeddedBytes += bytes.length;
    return img;
  }
}
