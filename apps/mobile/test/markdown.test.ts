import { describe, expect, test } from "bun:test";
import { decodeEntities, parseMarkdown, plainText, safeHref, type MdBlock, type MdInline } from "../src/lib/markdown";

const para = (src: string): MdInline[] => {
  const b = parseMarkdown(src)[0];
  if (b?.t !== "paragraph") throw new Error(`expected paragraph, got ${b?.t}`);
  return b.children;
};

describe("markdown → native tree (no raw HTML)", () => {
  test("raw HTML blocks and inline tags are literal text", () => {
    const blocks = parseMarkdown('<div onclick="x()">hi</div>\n\n<img src=x onerror=alert(1)>');
    expect(blocks).toEqual([
      { t: "paragraph", children: [{ t: "text", text: '<div onclick="x()">hi</div>' }] },
      { t: "paragraph", children: [{ t: "text", text: "<img src=x onerror=alert(1)>" }] },
    ]);
    expect(plainText(para("a <b>bold</b> <script>x</script>"))).toBe("a <b>bold</b> <script>x</script>");
  });

  test("links keep only http(s) targets; images become links that are never loaded", () => {
    const nodes = para("[ok](https://example.com/a) [js](javascript:alert(1)) [rel](/v1/x) ![pic](http://x/y.png) ![bad](data:image/png;base64,AA)");
    const links = nodes.filter((n): n is Extract<MdInline, { t: "link" }> => n.t === "link");
    expect(links.map((l) => l.href)).toEqual(["https://example.com/a", null, null, "http://x/y.png"]);
    expect(plainText(nodes)).toContain("[image: pic]");
    expect(plainText(nodes)).toContain("[image: bad]");
    expect(safeHref("HTTPS://Example.com")).toBe("https://example.com/");
    expect(safeHref("mailto:a@b")).toBeNull();
  });

  test("inline styles, code, escapes and entities", () => {
    expect(para("**b** _i_ ~~d~~ `x<y` \\*lit\\* a &amp; b &lt;c&gt; &#39;q&#39;")).toEqual([
      { t: "strong", children: [{ t: "text", text: "b" }] },
      { t: "text", text: " " },
      { t: "em", children: [{ t: "text", text: "i" }] },
      { t: "text", text: " " },
      { t: "del", children: [{ t: "text", text: "d" }] },
      { t: "text", text: " " },
      { t: "code", text: "x<y" },
      { t: "text", text: " *lit* a & b <c> 'q'" },
    ]);
    expect(decodeEntities("&#x1F600; &unknown; &#0;")).toBe("😀 &unknown; &#0;");
  });

  test("blocks: headings, code fences, quotes, lists with tasks, tables, rules, line breaks", () => {
    const src = "# Title\n\n```ts\nconst a = 1 < 2;\n```\n\n> quoted\n> more\n\n- [x] done\n- todo\n\n3. three\n4. four\n\n| a | b |\n|---|---|\n| 1 | **2** |\n\n---\nline1\nline2";
    const blocks = parseMarkdown(src);
    expect(blocks.map((b) => b.t)).toEqual(["heading", "code", "quote", "list", "list", "table", "hr", "paragraph"]);
    expect(blocks[1]).toEqual({ t: "code", lang: "ts", text: "const a = 1 < 2;" });
    const tasks = blocks[3] as Extract<MdBlock, { t: "list" }>;
    expect(tasks.items.map((i) => i.checked)).toEqual([true, null]);
    expect(plainText((tasks.items[0]!.children[0] as Extract<MdBlock, { t: "paragraph" }>).children)).toBe("done");
    const ordered = blocks[4] as Extract<MdBlock, { t: "list" }>;
    expect(ordered.ordered && ordered.start).toBe(3);
    const table = blocks[5] as Extract<MdBlock, { t: "table" }>;
    expect(table.header.map(plainText)).toEqual(["a", "b"]);
    expect(table.rows[0]![1]).toEqual([{ t: "strong", children: [{ t: "text", text: "2" }] }]);
    expect((blocks[7] as Extract<MdBlock, { t: "paragraph" }>).children).toEqual([{ t: "text", text: "line1" }, { t: "br" }, { t: "text", text: "line2" }]);
  });

  test("streaming partial markdown never throws", () => {
    const full = "Here is **bold and `code` and [a link](https://x.y) and\n\n```\nunterminated";
    for (let i = 0; i <= full.length; i++) expect(() => parseMarkdown(full.slice(0, i))).not.toThrow();
  });
});
