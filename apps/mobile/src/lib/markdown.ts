import { Lexer, type Token, type Tokens } from "marked";

// Markdown → a small, display-only tree the native views render with <Text>/<View>.
// There is no HTML renderer anywhere: raw HTML (block or inline) becomes literal
// text, links keep only http/https targets, and images become links (never loaded).

export type MdInline =
  | { t: "text"; text: string }
  | { t: "strong"; children: MdInline[] }
  | { t: "em"; children: MdInline[] }
  | { t: "del"; children: MdInline[] }
  | { t: "code"; text: string }
  /** href is null when the target is not http/https: shown as plain text. */
  | { t: "link"; href: string | null; children: MdInline[] }
  | { t: "br" };

export type MdBlock =
  | { t: "paragraph"; children: MdInline[] }
  | { t: "heading"; level: number; children: MdInline[] }
  | { t: "code"; lang: string | null; text: string }
  | { t: "quote"; children: MdBlock[] }
  | { t: "list"; ordered: boolean; start: number; items: MdListItem[] }
  | { t: "table"; header: MdInline[][]; rows: MdInline[][][] }
  | { t: "hr" };

export interface MdListItem {
  checked: boolean | null;
  children: MdBlock[];
}

const SAFE_PROTOCOLS = new Set(["http:", "https:"]);

/** The URL if it is absolute http(s), otherwise null. */
export function safeHref(href: string): string | null {
  const s = href.trim();
  if (!/^https?:\/\//i.test(s)) return null;
  try {
    const u = new URL(s);
    return SAFE_PROTOCOLS.has(u.protocol) ? u.href : null;
  } catch {
    return null;
  }
}

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0" };

/** Decodes the few entities models actually emit, so "&amp;" shows as "&". */
export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,6});/gi, (whole, body: string) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return NAMED[body.toLowerCase()] ?? whole;
  });
}

const lexer = (): Lexer => new Lexer({ gfm: true, breaks: true });

export function parseMarkdown(src: string): MdBlock[] {
  return blocks(lexer().lex(src));
}

function blocks(tokens: Token[]): MdBlock[] {
  const out: MdBlock[] = [];
  for (const tok of tokens) {
    const b = block(tok);
    if (b) out.push(b);
  }
  return out;
}

function block(tok: Token): MdBlock | null {
  switch (tok.type) {
    case "space":
    case "def":
      return null;
    case "paragraph":
      return { t: "paragraph", children: inlines((tok as Tokens.Paragraph).tokens) };
    case "text": {
      const t = tok as Tokens.Text;
      return { t: "paragraph", children: t.tokens ? inlines(t.tokens) : [{ t: "text", text: decodeEntities(t.text) }] };
    }
    case "heading": {
      const h = tok as Tokens.Heading;
      return { t: "heading", level: h.depth, children: inlines(h.tokens) };
    }
    case "code": {
      const c = tok as Tokens.Code;
      return { t: "code", lang: c.lang ? c.lang : null, text: c.text };
    }
    case "blockquote":
      return { t: "quote", children: blocks((tok as Tokens.Blockquote).tokens) };
    case "list": {
      const l = tok as Tokens.List;
      const start = typeof l.start === "number" ? l.start : 1;
      return {
        t: "list",
        ordered: l.ordered,
        start,
        items: l.items.map((it) => ({
          checked: it.task ? Boolean(it.checked) : null,
          children: blocks(it.tokens.filter((x) => x.type !== "checkbox")),
        })),
      };
    }
    case "table": {
      const tb = tok as Tokens.Table;
      return { t: "table", header: tb.header.map((c) => inlines(c.tokens)), rows: tb.rows.map((r) => r.map((c) => inlines(c.tokens))) };
    }
    case "hr":
      return { t: "hr" };
    case "html":
      // Raw HTML is shown as the literal source text, never interpreted.
      return { t: "paragraph", children: [{ t: "text", text: (tok as Tokens.HTML).text.replace(/\n+$/, "") }] };
    default: {
      const raw = (tok as { raw?: string }).raw;
      return raw && raw.trim() ? { t: "paragraph", children: [{ t: "text", text: raw.trim() }] } : null;
    }
  }
}

function inlines(tokens: Token[] | undefined): MdInline[] {
  const out: MdInline[] = [];
  for (const tok of tokens ?? []) {
    for (const n of inline(tok)) {
      const prev = out[out.length - 1];
      if (n.t === "text" && prev?.t === "text") out[out.length - 1] = { t: "text", text: prev.text + n.text };
      else out.push(n);
    }
  }
  return out;
}

function inline(tok: Token): MdInline[] {
  switch (tok.type) {
    case "text": {
      const t = tok as Tokens.Text;
      // A text token can wrap inline children (tight list items); flatten them in place.
      if (t.tokens && t.tokens.length > 0) return inlines(t.tokens);
      return [{ t: "text", text: decodeEntities(t.text) }];
    }
    case "escape":
      return [{ t: "text", text: (tok as Tokens.Escape).text }];
    case "strong":
      return [{ t: "strong", children: inlines((tok as Tokens.Strong).tokens) }];
    case "em":
      return [{ t: "em", children: inlines((tok as Tokens.Em).tokens) }];
    case "del":
      return [{ t: "del", children: inlines((tok as Tokens.Del).tokens) }];
    case "codespan":
      return [{ t: "code", text: (tok as Tokens.Codespan).text }];
    case "br":
      return [{ t: "br" }];
    case "link": {
      const l = tok as Tokens.Link;
      return [{ t: "link", href: safeHref(l.href), children: inlines(l.tokens) }];
    }
    case "image": {
      const im = tok as Tokens.Image;
      const label = `[image: ${im.text || "untitled"}]`;
      const href = safeHref(im.href);
      return [href ? { t: "link", href, children: [{ t: "text", text: label }] } : { t: "text", text: label }];
    }
    case "html":
      // Inline HTML tags are shown literally.
      return [{ t: "text", text: (tok as Tokens.Tag).text }];
    case "checkbox":
      return [];
    default: {
      const raw = (tok as { raw?: string }).raw;
      return raw ? [{ t: "text", text: raw }] : [];
    }
  }
}

/** Plain text of a tree (accessibility labels, copy). */
export function plainText(nodes: MdInline[]): string {
  return nodes
    .map((n) => {
      switch (n.t) {
        case "text":
        case "code":
          return n.text;
        case "br":
          return "\n";
        default:
          return plainText(n.children);
      }
    })
    .join("");
}
