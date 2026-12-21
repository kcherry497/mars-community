// Child process for PDF text extraction (spawned by pdftext.ts). Reads PDF bytes on stdin, writes one JSON line:
// { totalPages, pages: string[], truncated } or { error }. Runs apart from the MCP server so a hostile or
// pathological PDF can be killed on a timeout without stalling every other chat's tool calls.
import { getDocumentProxy } from "unpdf";

export interface PdfTextResult {
  totalPages: number;
  /** Text of pages 1..pages.length (at most maxPages). */
  pages: string[];
  /** True when extraction stopped early because maxChars was reached. */
  truncated: boolean;
}

function message(err: unknown): string {
  const name = err instanceof Error ? err.name : "";
  if (name === "PasswordException") return "the PDF is password-protected";
  if (name === "InvalidPDFException") return "the file is not a readable PDF";
  return err instanceof Error ? (err.message.split("\n")[0] ?? "unknown error").slice(0, 200) : String(err).slice(0, 200);
}

async function main(): Promise<void> {
  const maxPages = Number(process.argv[2]);
  const maxChars = Number(process.argv[3]);
  if (!(maxPages > 0) || !(maxChars > 0)) throw new Error("usage: pdftext-child.ts <maxPages> <maxChars>");
  const data = new Uint8Array(await Bun.stdin.arrayBuffer());
  const doc = await getDocumentProxy(data, {
    useSystemFonts: false,
    disableFontFace: true,
    stopAtErrors: false,
    verbosity: 0, // PDF.js prints its warnings with console.log, which would land on stdout before the result
  });
  const pages: string[] = [];
  let chars = 0;
  let truncated = false;
  for (let n = 1; n <= Math.min(doc.numPages, maxPages); n++) {
    const content = await (await doc.getPage(n)).getTextContent();
    let text = "";
    for (const item of content.items) {
      if ("str" in item) text += item.str + (item.hasEOL ? "\n" : "");
    }
    if (chars + text.length > maxChars) {
      pages.push(text.slice(0, Math.max(0, maxChars - chars)));
      truncated = true;
      break;
    }
    chars += text.length;
    pages.push(text);
  }
  const result: PdfTextResult = { totalPages: doc.numPages, pages, truncated };
  await Bun.write(Bun.stdout, JSON.stringify(result) + "\n");
}

if (import.meta.main) {
  main().then(
    () => process.exit(0),
    async (err: unknown) => {
      await Bun.write(Bun.stdout, JSON.stringify({ error: message(err) }) + "\n");
      process.exit(2);
    },
  );
}
