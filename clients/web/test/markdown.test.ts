import { describe, expect, test } from "bun:test";
import { renderMarkdown, safeHref } from "../src/markdown.ts";

describe("markdown sanitization", () => {
  test("script blocks are escaped, not emitted", () => {
    const out = renderMarkdown("<script>alert(1)</script>");
    expect(out).not.toContain("<script");
    expect(out).toContain("&lt;script&gt;");
  });

  test("inline <img onerror> is neutralized", () => {
    const out = renderMarkdown("hi <img src=x onerror=alert(1)> there");
    expect(out).not.toContain("<img");
    expect(out).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });

  test("javascript: links lose their href, any casing", () => {
    for (const src of ["[x](javascript:alert(1))", "[x](JaVaScRiPt:alert(1))", "[x](data:text/html,<b>)", "[x](vbscript:1)"]) {
      const out = renderMarkdown(src);
      expect(out).not.toContain("href");
      expect(out).toContain("x");
    }
  });

  test("raw <a href=javascript:> html is escaped", () => {
    expect(renderMarkdown('<a href="javascript:1">z</a>')).not.toContain("<a ");
  });

  test("markdown images never become <img> (remote origins are blocked)", () => {
    expect(renderMarkdown("![p](https://evil.example/x.png)")).not.toContain("<img");
    expect(renderMarkdown("![p](javascript:1)")).not.toContain("href");
  });

  test("http(s) links get noopener noreferrer and _blank", () => {
    const out = renderMarkdown("[ok](https://example.com/a?b=1&c=2)");
    expect(out).toContain('href="https://example.com/a?b=1&amp;c=2"');
    expect(out).toContain('rel="noopener noreferrer"');
    expect(out).toContain('target="_blank"');
  });

  test("code is escaped", () => {
    expect(renderMarkdown("`<b>`")).toContain("&lt;b&gt;");
    expect(renderMarkdown("```\n<b>x</b>\n```")).not.toContain("<b>");
  });

  test("safeHref allows only absolute http/https/blob", () => {
    expect(safeHref("https://a.b/")).toBe("https://a.b/");
    expect(safeHref("blob:http://host/uuid")).toBe("blob:http://host/uuid");
    expect(safeHref("/v1/relative")).toBeNull();
    expect(safeHref(" javascript:alert(1)")).toBeNull();
    expect(safeHref("mailto:a@b")).toBeNull();
  });
});
