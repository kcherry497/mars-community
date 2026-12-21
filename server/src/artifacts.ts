// Session outputs: watch for new files (fs.watch + periodic scan), announce each once per name+mtime, list and serve safely.
import type { Database } from "bun:sqlite";
import { watch, type FSWatcher } from "node:fs";
import { lstat, mkdir, open, readdir, realpath } from "node:fs/promises";
import { join, sep } from "node:path";
import type { Artifact } from "@ia/shared";
import { kvGet, kvSet } from "./db.ts";
import { ApiError } from "./http.ts";
import { isPlainText, sniffBinary } from "./uploads.ts";

export const outputsDir = (workspace: string, sessionId: string): string => join(workspace, "sessions", sessionId, "outputs");

const INLINE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif", "application/pdf"]);
const TEXT_BY_EXT: Record<string, string> = {
  ".md": "text/markdown",
  ".csv": "text/csv",
  ".json": "application/json",
};

/** Content type from bytes; extension only refines text that is already valid UTF-8. */
export function sniffArtifact(head: Uint8Array, name: string): string {
  const binary = sniffBinary(head);
  if (binary) return binary;
  if (!isPlainText(head.subarray(0, Math.max(0, head.byteLength - 4)))) return "application/octet-stream";
  const text = new TextDecoder().decode(head).trimStart().slice(0, 512).toLowerCase();
  if (text.startsWith("<svg") || (text.startsWith("<?xml") && text.includes("<svg"))) return "image/svg+xml";
  if (text.startsWith("<!doctype html") || text.startsWith("<html")) return "text/html";
  const ext = name.slice(name.lastIndexOf(".")).toLowerCase();
  return TEXT_BY_EXT[ext] ?? "text/plain";
}

/** Rejects anything that is not a plain single path component. */
export function assertSafeName(name: string): void {
  if (!name || name === "." || name.includes("/") || name.includes("\\") || name.includes("..") || name.includes("\0")) {
    throw new ApiError(400, "invalid_name", "invalid file name");
  }
}

async function readHead(path: string): Promise<Uint8Array> {
  const fh = await open(path, "r");
  try {
    const buf = new Uint8Array(4096);
    const { bytesRead } = await fh.read(buf, 0, buf.byteLength, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

const fileUrl = (sessionId: string, name: string): string => `/v1/sessions/${sessionId}/files/${encodeURIComponent(name)}`;

async function describe(dir: string, sessionId: string, name: string): Promise<Artifact | null> {
  const path = join(dir, name);
  const st = await lstat(path).catch(() => null);
  if (!st?.isFile()) return null;
  return { name, mime: sniffArtifact(await readHead(path), name), size: st.size, createdAt: Math.round(st.mtimeMs), url: fileUrl(sessionId, name) };
}

export async function listArtifacts(workspace: string, sessionId: string): Promise<Artifact[]> {
  const dir = outputsDir(workspace, sessionId);
  const names = await readdir(dir).catch(() => [] as string[]);
  const out: Artifact[] = [];
  for (const name of names.sort()) {
    const a = await describe(dir, sessionId, name);
    if (a) out.push(a);
  }
  return out;
}

export function serveArtifact(workspace: string, sessionId: string, name: string): Promise<Response> {
  return serveSessionFile(outputsDir(workspace, sessionId), name);
}

/**
 * Serves one file from a session folder (outputs/ or inputs/): plain single-component names only, symlinks may not
 * leave the folder, type sniffed from bytes, nosniff, inline only for png/jpeg/webp/gif/pdf.
 */
export async function serveSessionFile(dir: string, name: string): Promise<Response> {
  assertSafeName(name);
  const notFound = new ApiError(404, "not_found", "no such file");
  const root = await realpath(dir).catch(() => null);
  const real = await realpath(join(dir, name)).catch(() => null);
  if (!root || !real || !real.startsWith(root + sep)) throw notFound;
  const st = await lstat(real).catch(() => null);
  if (!st?.isFile()) throw notFound;
  const mime = sniffArtifact(await readHead(real), name);
  const disposition = INLINE_MIMES.has(mime) ? "inline" : "attachment";
  const ascii = name.replace(/[^A-Za-z0-9._-]/g, "_");
  return new Response(Bun.file(real), {
    headers: {
      "Content-Type": mime.startsWith("text/") || mime === "application/json" ? `${mime}; charset=utf-8` : mime,
      "Content-Length": String(st.size),
      "X-Content-Type-Options": "nosniff",
      "Content-Disposition": `${disposition}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`,
      "Cache-Control": "private, no-cache",
    },
  });
}

interface Candidate {
  size: number;
  mtimeMs: number;
  since: number;
  /** Run active when the file was first seen; kept while the file is still being written. */
  runId: string | null;
}

interface Watched {
  watcher: FSWatcher | null;
  candidates: Map<string, Candidate>;
  recheck: ReturnType<typeof setTimeout> | null;
}

export interface ArtifactWatcherOptions {
  db: Database;
  workspace: string;
  now: () => number;
  /** Called once per new/changed stable file, with the run that was active when the file first appeared. */
  onArtifact: (sessionId: string, artifact: Artifact, runIdAtFirstSight: string | null) => void;
  /** Run currently active in a session (sampled when a file is first seen, so a turn that ends meanwhile still owns it). */
  activeRunId?: (sessionId: string) => string | null;
  log: (line: string) => void;
  scanMs?: number;
  stableMs?: number;
}

export class ArtifactWatcher {
  private sessions = new Map<string, Watched>();
  private interval: ReturnType<typeof setInterval>;
  private scanning = new Set<string>();
  private readonly stableMs: number;

  constructor(private o: ArtifactWatcherOptions) {
    this.stableMs = o.stableMs ?? 500;
    this.interval = setInterval(() => {
      for (const sid of this.sessions.keys()) void this.scan(sid);
    }, o.scanMs ?? 2000);
  }

  async watch(sessionId: string): Promise<void> {
    if (this.sessions.has(sessionId)) return;
    const dir = outputsDir(this.o.workspace, sessionId);
    await mkdir(dir, { recursive: true });
    const entry: Watched = { watcher: null, candidates: new Map(), recheck: null };
    this.sessions.set(sessionId, entry);
    try {
      entry.watcher = watch(dir, () => void this.scan(sessionId));
      entry.watcher.on("error", () => {
        entry.watcher?.close();
        entry.watcher = null;
      });
    } catch (err) {
      this.o.log(`artifact watch unavailable for ${sessionId}, scanning only: ${(err as Error).message}`);
    }
    await this.scan(sessionId);
  }

  unwatch(sessionId: string): void {
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    entry.watcher?.close();
    if (entry.recheck) clearTimeout(entry.recheck);
    this.sessions.delete(sessionId);
  }

  close(): void {
    clearInterval(this.interval);
    for (const sid of [...this.sessions.keys()]) this.unwatch(sid);
  }

  private async scan(sessionId: string): Promise<void> {
    if (this.scanning.has(sessionId)) return;
    this.scanning.add(sessionId);
    try {
      await this.scanOnce(sessionId);
    } catch (err) {
      this.o.log(`artifact scan failed for ${sessionId}: ${(err as Error).message}`);
    } finally {
      this.scanning.delete(sessionId);
    }
  }

  private async scanOnce(sessionId: string): Promise<void> {
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    const dir = outputsDir(this.o.workspace, sessionId);
    const now = this.o.now();
    let pending = false;
    for (const name of await readdir(dir).catch(() => [] as string[])) {
      const st = await lstat(join(dir, name)).catch(() => null);
      if (!st?.isFile()) continue;
      const key = `artifact:${sessionId}:${name}`;
      if (kvGet(this.o.db, key) === String(st.mtimeMs)) continue;
      const prev = entry.candidates.get(name);
      if (!prev || prev.size !== st.size || prev.mtimeMs !== st.mtimeMs) {
        const runId = prev ? prev.runId : (this.o.activeRunId?.(sessionId) ?? null);
        entry.candidates.set(name, { size: st.size, mtimeMs: st.mtimeMs, since: now, runId });
        pending = true;
        continue;
      }
      if (now - prev.since < this.stableMs) {
        pending = true;
        continue;
      }
      entry.candidates.delete(name);
      const artifact = await describe(dir, sessionId, name);
      if (this.sessions.get(sessionId) !== entry) return;
      if (!artifact) continue;
      kvSet(this.o.db, key, String(st.mtimeMs));
      this.o.onArtifact(sessionId, artifact, prev.runId);
    }
    if (pending && !entry.recheck) {
      entry.recheck = setTimeout(() => {
        entry.recheck = null;
        void this.scan(sessionId);
      }, this.stableMs + 20);
    }
  }
}
