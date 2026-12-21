import { Resvg } from "@resvg/resvg-js";
import { FONTS } from "./config.ts";
import { ToolError } from "./errors.ts";

export const MAX_SVG_BYTES = 2 * 1024 * 1024;
const MAX_WIDTH = 8192;
const MAX_PIXELS = 40_000_000;

/** Elements removed together with everything inside them. */
const DROPPED_ELEMENTS = new Set(["script", "foreignobject"]);
/** The only external-looking references resvg may see: inline PNG, JPEG or GIF. */
const RASTER_DATA_URL = /^data:image\/(?:png|jpe?g|gif)(?:;[^,]*)?,/i;
/** XML Name, minus anything that could change how the re-serialized markup parses. */
const NAME = /[^\s<>"'=/&]+/y;
const SPACE = /\s*/y;
const END_TAG = /<\/([^\s<>"'=/&]+)\s*>/y;

function invalid(reason: string): ToolError {
  return new ToolError(`invalid SVG: ${reason}`);
}

function matchAt(re: RegExp, text: string, at: number): RegExpExecArray | null {
  re.lastIndex = at;
  return re.exec(text);
}

/** Local part of a possibly prefixed name, lower-cased: "q:HREF" → "href". */
function localName(name: string): string {
  return name.slice(name.lastIndexOf(":") + 1).toLowerCase();
}

/** Decode the predefined XML entities and character references, as the XML parser will. */
function decodeXml(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#[0-9]+|amp|lt|gt|quot|apos);/gi, (whole, ref: string) => {
    const r = ref.toLowerCase();
    const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
    if (named[r] !== undefined) return named[r];
    const code = r.startsWith("#x") ? Number.parseInt(r.slice(2), 16) : Number.parseInt(r.slice(1), 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

/**
 * resvg resolves any href that is not a data: URL as a file path (absolute, or relative to
 * the process cwd), so keep only raster data: URLs and in-document #fragments. An <image>
 * never gets a fragment: it is meaningless there and would be looked up as a file name.
 */
function hrefAllowed(element: string, rawValue: string): boolean {
  const value = decodeXml(rawValue).replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, "");
  if (RASTER_DATA_URL.test(value)) return true;
  return element !== "image" && /^#[^\s/\\]*$/.test(value);
}

function keepAttribute(element: string, name: string, value: string): boolean {
  const local = localName(name);
  if (local.startsWith("on")) return false; // event handlers
  if (local === "href") return hrefAllowed(element, value); // whatever prefix is bound to XLink
  return true;
}

/** Skip <!DOCTYPE ...>; an internal subset could declare entities that expand to markup, so refuse it. */
function skipDoctype(svg: string, start: number): number {
  let p = start + "<!DOCTYPE".length;
  while (p < svg.length) {
    const c = svg[p];
    if (c === '"' || c === "'") {
      const close = svg.indexOf(c, p + 1);
      if (close === -1) break;
      p = close + 1;
    } else if (c === "[") {
      throw invalid("DTD internal subsets (entity declarations) are not allowed");
    } else if (c === ">") {
      return p + 1;
    } else {
      p += 1;
    }
  }
  throw invalid("unterminated DOCTYPE");
}

/**
 * Re-serialize the SVG from a strict tokenization, keeping only safe markup: no DTD,
 * comments, processing instructions, scripts, foreignObject or event handlers, and no
 * href (under any namespace prefix) other than a raster data: URL or a #fragment.
 * Anything the tokenizer does not understand is rejected rather than passed through,
 * so resvg only ever parses markup this function has inspected.
 */
export function sanitizeSvg(svg: string): string {
  let out = "";
  let skipDepth = 0; // > 0 while inside a dropped element
  let i = 0;
  while (i < svg.length) {
    const lt = svg.indexOf("<", i);
    const textEnd = lt === -1 ? svg.length : lt;
    if (skipDepth === 0) out += svg.slice(i, textEnd);
    if (lt === -1) break;

    if (svg.startsWith("<!--", lt)) {
      const end = svg.indexOf("-->", lt + 4);
      if (end === -1) throw invalid("unterminated comment");
      i = end + 3;
    } else if (svg.startsWith("<![CDATA[", lt)) {
      const end = svg.indexOf("]]>", lt + 9);
      if (end === -1) throw invalid("unterminated CDATA section");
      if (skipDepth === 0) out += svg.slice(lt, end + 3);
      i = end + 3;
    } else if (svg.startsWith("<?", lt)) {
      const end = svg.indexOf("?>", lt + 2);
      if (end === -1) throw invalid("unterminated processing instruction");
      i = end + 2; // the XML declaration and stylesheet PIs are dropped
    } else if (svg.startsWith("<!DOCTYPE", lt)) {
      i = skipDoctype(svg, lt);
    } else if (svg.startsWith("<!", lt)) {
      throw invalid("unsupported <! declaration");
    } else if (svg.startsWith("</", lt)) {
      const m = matchAt(END_TAG, svg, lt);
      if (!m?.[1]) throw invalid("malformed end tag");
      if (skipDepth > 0) skipDepth -= 1;
      else out += `</${m[1]}>`;
      i = lt + m[0].length;
    } else {
      const tag = startTag(svg, lt);
      i = tag.end;
      if (skipDepth > 0) {
        if (!tag.selfClosing) skipDepth += 1;
      } else if (DROPPED_ELEMENTS.has(localName(tag.name))) {
        if (!tag.selfClosing) skipDepth = 1;
      } else {
        out += `<${tag.name}${tag.attributes}${tag.selfClosing ? "/>" : ">"}`;
      }
    }
  }
  return out;
}

function startTag(svg: string, lt: number): { name: string; attributes: string; selfClosing: boolean; end: number } {
  const nameMatch = matchAt(NAME, svg, lt + 1);
  if (!nameMatch) throw invalid("malformed tag");
  const name = nameMatch[0];
  const element = localName(name);
  let p = lt + 1 + name.length;
  let attributes = "";
  for (;;) {
    p += matchAt(SPACE, svg, p)?.[0].length ?? 0;
    if (svg.startsWith("/>", p)) return { name, attributes, selfClosing: true, end: p + 2 };
    if (svg[p] === ">") return { name, attributes, selfClosing: false, end: p + 1 };
    const attr = matchAt(NAME, svg, p);
    if (!attr) throw invalid(`malformed attribute in <${name.slice(0, 40)}>`);
    p += attr[0].length;
    p += matchAt(SPACE, svg, p)?.[0].length ?? 0;
    if (svg[p] !== "=") throw invalid(`attribute without a value in <${name.slice(0, 40)}>`);
    p += 1;
    p += matchAt(SPACE, svg, p)?.[0].length ?? 0;
    const quote = svg[p];
    if (quote !== '"' && quote !== "'") throw invalid(`unquoted attribute value in <${name.slice(0, 40)}>`);
    const close = svg.indexOf(quote, p + 1);
    if (close === -1) throw invalid("unterminated attribute value");
    const value = svg.slice(p + 1, close);
    p = close + 1;
    if (keepAttribute(element, attr[0], value)) attributes += ` ${attr[0]}=${quote}${value}${quote}`;
  }
}

export function renderSvgToPng(svg: string, width?: number): Buffer {
  if (Buffer.byteLength(svg, "utf8") > MAX_SVG_BYTES) throw new ToolError("SVG is larger than 2 MB");
  if (width !== undefined && (!Number.isInteger(width) || width < 1 || width > MAX_WIDTH)) {
    throw new ToolError(`width must be an integer between 1 and ${MAX_WIDTH}`);
  }
  const clean = sanitizeSvg(svg);
  let resvg: Resvg;
  try {
    // resvg-js 2.6 exposes no resourcesDir or resolver switch (its options are font, dpi,
    // languages, *Rendering, fitTo, background, crop, logLevel), and usvg joins absolute
    // hrefs onto any base dir anyway, so sanitizeSvg is what keeps files out.
    resvg = new Resvg(clean, {
      font: {
        fontFiles: [FONTS.body, FONTS.bold, FONTS.mono],
        loadSystemFonts: false,
        defaultFontFamily: "DejaVu Sans",
        sansSerifFamily: "DejaVu Sans",
        monospaceFamily: "DejaVu Sans Mono",
      },
      fitTo: width === undefined ? { mode: "original" } : { mode: "width", value: width },
      logLevel: "off",
    });
  } catch (err) {
    throw new ToolError(`invalid SVG: ${err instanceof Error ? err.message.slice(0, 200) : "parse error"}`);
  }
  const scale = width === undefined ? 1 : width / resvg.width;
  const pixels = resvg.width * scale * resvg.height * scale;
  if (!Number.isFinite(pixels) || pixels < 1 || pixels > MAX_PIXELS) {
    throw new ToolError("rendered image would be empty or too large");
  }
  return resvg.render().asPng();
}
