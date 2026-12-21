import { Marked, type Tokens } from "marked";

const SAFE_PROTOCOLS = new Set(["http:", "https:", "blob:"]);

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Returns the href if it is an absolute http/https/blob URL, otherwise null. */
export function safeHref(href: string): string | null {
  try {
    const url = new URL(href.trim());
    return SAFE_PROTOCOLS.has(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

const md = new Marked({ gfm: true, breaks: true, async: false });

md.use({
  renderer: {
    // Raw HTML (block or inline) is shown as text, never interpreted.
    html({ text }: Tokens.HTML | Tokens.Tag): string {
      return escapeHtml(text);
    },
    link(token: Tokens.Link): string {
      const inner = this.parser.parseInline(token.tokens);
      const href = safeHref(token.href);
      if (!href) return inner;
      const title = token.title ? ` title="${escapeHtml(token.title)}"` : "";
      return `<a href="${escapeHtml(href)}"${title} rel="noopener noreferrer" target="_blank">${inner}</a>`;
    },
    // Remote images are blocked by CSP anyway; show them as links instead.
    image({ href, text }: Tokens.Image): string {
      const safe = safeHref(href);
      const label = escapeHtml(text || "image");
      return safe ? `<a href="${escapeHtml(safe)}" rel="noopener noreferrer" target="_blank">[${label}]</a>` : `[${label}]`;
    },
  },
});

/** Markdown → HTML safe for innerHTML: no raw HTML, only http/https/blob links. */
export function renderMarkdown(src: string): string {
  return md.parse(src, { async: false });
}
