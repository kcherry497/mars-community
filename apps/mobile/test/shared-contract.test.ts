import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import * as viaAlias from "@ia/shared";
import * as viaPath from "../../../shared/src/index.ts";

// The app must use the SAME types and readSse as shared/src/index.ts. It imports
// the repo file directly (tsconfig paths for tsc/Bun, a resolver alias for Metro),
// so there is no copy that could drift. These tests fail if that wiring changes.

const appRoot = resolve(import.meta.dir, "..");
const sharedEntry = resolve(appRoot, "../../shared/src/index.ts");

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

describe("shared contract wiring", () => {
  test("Bun resolves @ia/shared to the repo's shared/src/index.ts (same module instance)", () => {
    expect(viaAlias.readSse).toBe(viaPath.readSse);
    expect(viaAlias.LIMITS).toBe(viaPath.LIMITS);
  });

  test("tsconfig maps @ia/shared to that file and includes it in the program", () => {
    const tsconfig = JSON.parse(readFileSync(join(appRoot, "tsconfig.json"), "utf8")) as { compilerOptions: { paths: Record<string, string[]> }; include: string[] };
    expect(tsconfig.compilerOptions.paths["@ia/shared"]).toEqual(["../../shared/src/index.ts"]);
    expect(resolve(appRoot, tsconfig.compilerOptions.paths["@ia/shared"]![0]!)).toBe(sharedEntry);
    expect(tsconfig.include).toContain("../../shared/src/index.ts");
  });

  test("Metro resolves @ia/shared to the same file and watches its folder", () => {
    const require = createRequire(join(appRoot, "package.json"));
    const config = require("./metro.config.js") as {
      watchFolders: string[];
      resolver: { resolveRequest: (ctx: unknown, name: string, platform: string | null) => { type: string; filePath: string } };
    };
    expect(config.watchFolders).toContain(resolve(appRoot, "../../shared/src"));
    const resolved = config.resolver.resolveRequest({ resolveRequest: () => ({ type: "empty" }) }, "@ia/shared", "ios");
    expect(resolved).toEqual({ type: "sourceFile", filePath: sharedEntry });
  });

  test("no copy of the contract lives in the app", () => {
    const files = walk(join(appRoot, "src")).filter((f) => /\.(ts|tsx)$/.test(f));
    expect(files.length).toBeGreaterThan(5);
    for (const f of files) {
      const src = readFileSync(f, "utf8");
      expect(src.includes("function* readSse")).toBe(false);
      expect(/export\s+(type|interface)\s+(AppEvent|Session|Run|StopReason)\b/.test(src)).toBe(false);
    }
  });
});
