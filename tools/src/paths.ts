import { lstat, mkdir, realpath, stat, writeFile } from "node:fs/promises";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ToolsConfig } from "./config.ts";
import { ToolError } from "./errors.ts";

export const SESSION_ID_RE = /^s_[A-Za-z0-9_-]+$/;
const MAX_NAME_LENGTH = 200;
const MAX_SUFFIX = 999;

export interface InputFile {
  abs: string;
  /** workspace-relative path for messages */
  rel: string;
  sessionId: string;
  size: number;
}

export interface OutputTarget {
  outputsDir: string;
  sessionId: string;
  stem: string;
  ext: string;
}

/** Lexically split a user path into workspace-relative segments, rejecting escapes. */
function workspaceSegments(cfg: ToolsConfig, raw: string): string[] {
  if (typeof raw !== "string" || raw.trim() === "") throw new ToolError("path is empty");
  if (raw.includes("\0")) throw new ToolError("path contains a NUL byte");
  let rel = raw;
  if (isAbsolute(raw)) {
    rel = relative(cfg.workspace, resolve(raw));
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
      throw new ToolError("absolute path is outside the workspace");
    }
  }
  const segments = rel.split("/").filter((s) => s !== "" && s !== ".");
  if (segments.some((s) => s === ".." || s.includes("\\"))) {
    throw new ToolError("path must not contain '..' or backslashes");
  }
  return segments;
}

function sessionIdOf(segments: string[]): string {
  const [root, id] = segments;
  if (root !== "sessions" || id === undefined) {
    throw new ToolError("path must be inside sessions/<sessionId>/");
  }
  if (!SESSION_ID_RE.test(id)) throw new ToolError(`invalid session id: ${id.slice(0, 64)}`);
  return id;
}

function isInside(child: string, parent: string): boolean {
  return child.startsWith(parent + sep);
}

function sessionDirOf(cfg: ToolsConfig, sessionId: string): string {
  return join(cfg.workspace, "sessions", sessionId);
}

/** Resolve an existing regular file that must live inside its session directory. */
export async function resolveInput(cfg: ToolsConfig, raw: string): Promise<InputFile> {
  const segments = workspaceSegments(cfg, raw);
  const sessionId = sessionIdOf(segments);
  const rel = segments.join("/");
  if (segments.length < 3) throw new ToolError(`not a file inside the session: ${rel}`);
  let real: string;
  try {
    real = await realpath(join(cfg.workspace, ...segments));
  } catch {
    throw new ToolError(`file not found: ${rel}`);
  }
  if (!isInside(real, sessionDirOf(cfg, sessionId))) {
    throw new ToolError(`path resolves outside the session folder: ${rel}`);
  }
  const info = await stat(real);
  if (!info.isFile()) throw new ToolError(`not a regular file: ${rel}`);
  return { abs: real, rel, sessionId, size: info.size };
}

/**
 * Resolve a path referenced from inside a session (e.g. a markdown image).
 * Paths not starting with "sessions/" are taken relative to the session folder.
 */
export async function resolveSessionInput(cfg: ToolsConfig, sessionId: string, raw: string): Promise<InputFile> {
  const workspaceRelative = isAbsolute(raw) || raw.startsWith("sessions/");
  const file = await resolveInput(cfg, workspaceRelative ? raw : `sessions/${sessionId}/${raw}`);
  if (file.sessionId !== sessionId) throw new ToolError(`file belongs to another session: ${file.rel}`);
  return file;
}

/** Resolve the session root from "s_x", "sessions/s_x" or an absolute path. */
export async function resolveSessionDir(cfg: ToolsConfig, raw: string): Promise<{ dir: string; sessionId: string }> {
  const segments = workspaceSegments(cfg, SESSION_ID_RE.test(raw) ? `sessions/${raw}` : raw);
  const sessionId = sessionIdOf(segments);
  if (segments.length !== 2) throw new ToolError("session_dir must be sessions/<sessionId>");
  const dir = sessionDirOf(cfg, sessionId);
  await requireRealDir(dir, `sessions/${sessionId}`);
  return { dir, sessionId };
}

async function requireRealDir(dir: string, rel: string): Promise<void> {
  let real: string;
  try {
    real = await realpath(dir);
  } catch {
    throw new ToolError(`folder not found: ${rel}`);
  }
  if (real !== dir || !(await lstat(dir)).isDirectory()) {
    throw new ToolError(`folder is not a plain directory: ${rel}`);
  }
}

/** Validate an output path: exactly sessions/<id>/outputs/<name> with an allowed extension. */
export async function resolveOutput(
  cfg: ToolsConfig,
  raw: string,
  allowedExts: readonly string[],
): Promise<OutputTarget> {
  const segments = workspaceSegments(cfg, raw);
  const sessionId = sessionIdOf(segments);
  const [, , folder, name] = segments;
  if (segments.length !== 4 || folder !== "outputs" || name === undefined) {
    throw new ToolError(`output_path must be sessions/${sessionId}/outputs/<filename>`);
  }
  if (name.startsWith(".") || name.length > MAX_NAME_LENGTH || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new ToolError("invalid output file name");
  }
  const defaultExt = allowedExts[0];
  if (defaultExt === undefined) throw new Error("allowedExts must not be empty");
  let ext = extname(name);
  let stem = name.slice(0, name.length - ext.length);
  if (ext === "") {
    ext = defaultExt;
  } else if (!allowedExts.includes(ext.toLowerCase())) {
    throw new ToolError(`output file must end in ${allowedExts.join(" or ")}`);
  }
  if (stem === "") stem = "output";

  const sessionDir = sessionDirOf(cfg, sessionId);
  await requireRealDir(sessionDir, `sessions/${sessionId}`);
  const outputsDir = join(sessionDir, "outputs");
  await mkdir(outputsDir).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "EEXIST") throw err;
  });
  await requireRealDir(outputsDir, `sessions/${sessionId}/outputs`);
  return { outputsDir, sessionId, stem, ext };
}

/** Write without ever overwriting: name.ext, name-1.ext, ... Returns the workspace-relative path. */
export async function writeOutput(target: OutputTarget, data: Uint8Array): Promise<string> {
  for (let n = 0; n <= MAX_SUFFIX; n++) {
    const fileName = n === 0 ? `${target.stem}${target.ext}` : `${target.stem}-${n}${target.ext}`;
    try {
      // "wx" = O_CREAT|O_EXCL: fails on any existing entry, including symlinks.
      await writeFile(join(target.outputsDir, fileName), data, { flag: "wx" });
      return `sessions/${target.sessionId}/outputs/${fileName}`;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
  throw new ToolError("too many files with the same name in outputs/");
}
