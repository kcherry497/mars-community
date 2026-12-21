import { expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { sniffUpload } from "../server/src/uploads";
import { readText } from "../tools/src/text";
import { loadConfig } from "../tools/src/config";

test("Office and scanned PDF uploads reach the document reader", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "mars-read-"));
  const inputs = "sessions/s_fixture/inputs";
  try {
    await mkdir(join(workspace, inputs), {recursive:true});
    for (const [name, type, value] of [
      ["doc.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "Hello & Mars"],
      ["sheet.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "B2: 42"],
      ["scan.pdf", "application/pdf", "MARS SAMPLE 4817"],
    ] as const) {
      const file = join(import.meta.dir, "fixtures/documents", name);
      expect(sniffUpload(new Uint8Array(await Bun.file(file).arrayBuffer()))).toBe(type);
      await cp(file, join(workspace, inputs, name));
      expect(await readText(loadConfig({IA_WORKSPACE:workspace}), join(inputs, name))).toContain(value);
    }
  } finally {
    await rm(workspace, {recursive:true, force:true});
  }
});
