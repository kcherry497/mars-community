import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { ToolsConfig } from "./config.ts";
import { resolveSessionDir } from "./paths.ts";

interface Listed {
  name: string;
  size: number;
}

/**
 * List regular files in dir. "missing" if absent; "not a plain folder" if dir is a symlink
 * (which could point outside the workspace) or anything other than a real directory.
 */
async function listFolder(dir: string): Promise<Listed[] | "missing" | "not a plain folder"> {
  let names: string[];
  try {
    if (!(await lstat(dir)).isDirectory()) return "not a plain folder";
    names = await readdir(dir);
  } catch {
    return "missing";
  }
  const files: Listed[] = [];
  for (const name of names.sort()) {
    const info = await lstat(join(dir, name)).catch(() => null); // removed since readdir
    if (info?.isFile()) files.push({ name, size: info.size });
  }
  return files;
}

export async function listSessionFiles(cfg: ToolsConfig, sessionDir: string): Promise<string> {
  const { dir, sessionId } = await resolveSessionDir(cfg, sessionDir);
  const lines: string[] = [];
  for (const folder of ["inputs", "outputs"] as const) {
    const files = await listFolder(join(dir, folder));
    const prefix = `sessions/${sessionId}/${folder}/`;
    if (typeof files === "string") lines.push(`${prefix} (${files})`);
    else if (files.length === 0) lines.push(`${prefix} (empty)`);
    else lines.push(`${prefix}`, ...files.map((f) => `  ${f.name}  ${f.size} bytes`));
  }
  return lines.join("\n");
}
