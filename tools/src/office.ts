import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { SaxesParser } from "saxes";
import { ToolError } from "./errors.ts";

const execute = promisify(execFile);
export async function readOffice(path: string, workbook: boolean): Promise<string> {
  let remaining = 8 * 1024 * 1024;
  const deadline = Date.now() + 15000;
  async function unzip(...args: string[]) {
    try {
      const timeout = Math.min(5000, deadline - Date.now());
      if (timeout <= 0) throw new Error();
      const { stdout } = await execute("unzip", args, { maxBuffer: remaining, timeout, env: { PATH: "/usr/bin:/bin", LC_ALL: "C" } });
      remaining -= Buffer.byteLength(stdout);
      if (remaining <= 0) throw new Error();
      return stdout;
    } catch { throw new ToolError("Office document is invalid, encrypted, or exceeds the extraction limit"); }
  }
  async function parse(member: string, visit: (tag: string, text: string, attrs: Record<string,string>, opening: boolean) => void) {
    const xml = await unzip("-p", path, member);
    const parser = new SaxesParser();
    const stack: {tag:string; text:string; attrs:Record<string,string>}[] = [];
    parser.on("doctype", () => { throw new ToolError("Office XML cannot contain a DTD"); });
    parser.on("opentag", el => {
      if (stack.length > 256) throw new ToolError("Office XML nesting limit reached");
      const tag = el.name.split(":").pop()!;
      stack.push({tag, text:"", attrs:el.attributes});
      visit(tag, "", el.attributes, true);
    });
    parser.on("text", value => { if (stack.length) stack[stack.length - 1]!.text += value; });
    parser.on("closetag", () => { const el=stack.pop()!; visit(el.tag, el.text, el.attrs, false); });
    parser.write(xml).close();
  }
  const lines:string[] = [];
  let chars = 0;
  function append(text: string) {
    chars += text.length;
    if (chars > 4_000_000 || lines.length >= 200_000) throw new ToolError("Office document exceeds the text limit");
    lines.push(text);
  }
  if (!workbook) {
    await parse("word/document.xml", (tag,text,_attrs,opening) => {
      if (!opening && tag === "t") append(text);
      if (!opening && ["p","br"].includes(tag)) append("\n");
      if (!opening && tag === "tab") append("\t");
    });
    return lines.join("");
  }
  const members = (await unzip("-Z1", path)).split("\n");
  const sheets = members.filter(name => /^xl\/worksheets\/sheet\d+\.xml$/.test(name));
  if (!sheets.length || sheets.length > 128) throw new ToolError("Workbook requires 1–128 worksheets");
  const strings:string[] = [];
  let value = "";
  if (members.includes("xl/sharedStrings.xml")) {
    await parse("xl/sharedStrings.xml", (tag,text,_attrs,opening) => {
      if (opening && tag === "si") value = "";
      if (!opening && tag === "t") value += text;
      if (!opening && tag === "si") {
        if (strings.length >= 200_000) throw new ToolError("Workbook shared string limit exceeded");
        strings.push(value);
      }
    });
  }
  for (const member of sheets) {
    append("[" + member + "]");
    let ref = "", type = "";
    await parse(member, (tag,text,attrs,opening) => {
      if (opening && tag === "c") { ref = attrs.r || ""; type = attrs.t || ""; value = ""; }
      if (!opening && tag === "v") value = type === "s" ? (strings[Number(text)] ?? "") : text;
      if (!opening && tag === "t") value += text;
      if (!opening && tag === "c") append(ref + ": " + value);
    });
  }
  return lines.join("\n");
}
