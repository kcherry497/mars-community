// Upload intake: byte sniffing, name sanitizing, never-overwrite storage under sessions/<sid>/inputs/, and the
// workspace storage quota.
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import { lstat, mkdir, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { ACCEPTED_UPLOAD_MIMES, type Attachment } from "@ia/shared";
import { ApiError } from "./http.ts";
import { newAttachmentId } from "./ids.ts";

export type UploadMime = (typeof ACCEPTED_UPLOAD_MIMES)[number];

const startsWith = (b: Uint8Array, sig: readonly number[], offset = 0): boolean => sig.every((v, i) => b[offset + i] === v);
const ascii = (b: Uint8Array, from: number, to: number): string => String.fromCharCode(...b.subarray(from, to));
const HEIC_BRANDS = new Set(["heic", "heix", "mif1"]);

/** Binary formats recognised by magic bytes. */
export function sniffBinary(b: Uint8Array): Exclude<UploadMime, "text/plain"> | null {
  if (startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith(b, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (ascii(b, 0, 6) === "GIF87a" || ascii(b, 0, 6) === "GIF89a") return "image/gif";
  if (ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 12) === "WEBP") return "image/webp";
  if (ascii(b, 4, 8) === "ftyp" && HEIC_BRANDS.has(ascii(b, 8, 12))) return "image/heic";
  if (ascii(b, 0, 5) === "%PDF-") return "application/pdf";
  if (startsWith(b, [80, 75, 3, 4])) {
    // Identify OOXML from bounded ZIP central-directory names, without inflating user data.
    const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
    for (let end = b.length - 22; end >= Math.max(0, b.length - 65557); end--) {
      if (view.getUint32(end, true) !== 0x06054b50 || end + 22 + view.getUint16(end + 20, true) !== b.length) continue;
      const names = new Set<string>();
      let at = view.getUint32(end + 16, true);
      const count = view.getUint16(end + 10, true);
      if (count > 4096) return null;
      for (let i = 0; i < count; i++) {
        if (at + 46 > end || view.getUint32(at, true) !== 0x02014b50) return null;
        const n = view.getUint16(at + 28, true);
        if (n > 1024 || at + 46 + n > end) return null;
        names.add(ascii(b, at + 46, at + 46 + n));
        at += 46 + n + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
      }
      if (at !== end || !names.has("[Content_Types].xml")) return null;
      if (names.has("word/document.xml")) return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
      if (names.has("xl/workbook.xml")) return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
      break;
    }
  }
  return null;
}

/** True when bytes are valid UTF-8 and contain no NUL. */
export function isPlainText(b: Uint8Array): boolean {
  if (b.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(b);
    return true;
  } catch {
    return false;
  }
}

export function sniffUpload(b: Uint8Array): UploadMime | null {
  return sniffBinary(b) ?? (isPlainText(b) ? "text/plain" : null);
}

/** Accepted extensions per type; the first is used when a name lacks a fitting one. */
const EXTENSIONS: Record<Exclude<UploadMime, "text/plain">, readonly string[]> = {
  "image/png": [".png"],
  "image/jpeg": [".jpg", ".jpeg"],
  "image/webp": [".webp"],
  "image/gif": [".gif"],
  "image/heic": [".heic", ".heif"],
  "application/pdf": [".pdf"],
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": [".docx"],
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": [".xlsx"],
};
const BINARY_EXTENSIONS = new Set(Object.values(EXTENSIONS).flat());

const extensionOf = (name: string): string => {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot).toLowerCase() : "";
};

/** A name with an image/PDF extension whose bytes are text is a spoof, not a text file. */
const claimsBinary = (name: string): boolean => BINARY_EXTENSIONS.has(extensionOf(name));

/** Binary files get an extension matching their real type; text keeps any short extension that is not a binary one. */
function fittingExtension(ext: string, mime: UploadMime): string {
  if (mime === "text/plain") return ext && ext.length <= 16 && !BINARY_EXTENSIONS.has(ext) ? ext : ".txt";
  const allowed = EXTENSIONS[mime];
  return allowed.includes(ext) ? ext : (allowed[0] ?? "");
}

/** Basename only, control chars stripped, [A-Za-z0-9._-] kept, no leading dots, max 100 chars (extension kept). */
export function sanitizeName(raw: string, mime: UploadMime): string {
  const base = raw.split(/[/\\]/).pop() ?? "";
  const name = base
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^[._]+/, "");
  const ext = extensionOf(name);
  const stem = (ext ? name.slice(0, -ext.length) : name) || "file";
  const finalExt = fittingExtension(ext, mime);
  return stem.slice(0, 100 - finalExt.length) + finalExt;
}

/** Creates the file exclusively, trying name, name-1, name-2, ... so nothing is ever overwritten. */
async function writeUnique(dir: string, name: string, bytes: Uint8Array): Promise<string> {
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  for (let i = 0; i < 10_000; i++) {
    const candidate = i === 0 ? name : `${stem.slice(0, 100 - ext.length - String(i).length - 1)}-${i}${ext}`;
    try {
      const fh = await open(join(dir, candidate), "wx", 0o640);
      try {
        await fh.writeFile(bytes);
      } finally {
        await fh.close();
      }
      return candidate;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
  throw new ApiError(409, "name_exhausted", "too many files with this name");
}

export const inputsDir = (workspace: string, sessionId: string): string => join(workspace, "sessions", sessionId, "inputs");

interface AttachmentRow {
  id: string;
  session_id: string;
  name: string;
  mime: string;
  size: number;
  sha256: string;
  created: number;
}

const toAttachment = (r: AttachmentRow): Attachment => ({
  id: r.id,
  sessionId: r.session_id,
  name: r.name,
  mime: r.mime,
  size: r.size,
  sha256: r.sha256,
  createdAt: r.created,
});

export async function storeUpload(
  db: Database,
  workspace: string,
  sessionId: string,
  file: { name: string; bytes: Uint8Array },
  maxBytes: number,
  now: number,
  usage?: WorkspaceUsage,
): Promise<Attachment> {
  if (file.bytes.byteLength > maxBytes) throw new ApiError(413, "payload_too_large", "file exceeds the upload limit");
  if (file.bytes.byteLength === 0) throw new ApiError(400, "empty_file", "file is empty");
  const mime = sniffUpload(file.bytes);
  if (!mime || (mime === "text/plain" && claimsBinary(file.name))) throw new ApiError(415, "unsupported_media_type", "file type not accepted");
  // Quota before anything touches the disk (not even the inputs folder).
  const reservation = usage ? await usage.reserve(file.bytes.byteLength) : null;
  const dir = inputsDir(workspace, sessionId);
  let name: string;
  try {
    await mkdir(dir, { recursive: true });
    name = await writeUnique(dir, sanitizeName(file.name, mime), file.bytes);
  } catch (err) {
    reservation?.release();
    throw err;
  }
  reservation?.commit();
  const row: AttachmentRow = {
    id: newAttachmentId(),
    session_id: sessionId,
    name,
    mime,
    size: file.bytes.byteLength,
    sha256: createHash("sha256").update(file.bytes).digest("hex"),
    created: now,
  };
  db.query("INSERT INTO attachments(id, session_id, name, mime, size, sha256, created) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    row.id, row.session_id, row.name, row.mime, row.size, row.sha256, row.created,
  );
  return toAttachment(row);
}

/** Loads attachments by id in the given order; every id must belong to the session. */
export function loadAttachments(db: Database, sessionId: string, ids: readonly string[]): Attachment[] {
  const q = db.query<AttachmentRow, [string, string]>("SELECT * FROM attachments WHERE id = ? AND session_id = ?");
  return ids.map((id) => {
    const row = q.get(id, sessionId);
    if (!row) throw new ApiError(400, "invalid_attachment", `unknown attachment ${id}`);
    return toAttachment(row);
  });
}

// ---------- workspace storage quota ----------

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

/** "20 GiB", "512 MiB", "900 bytes" */
export function formatBytes(n: number): string {
  if (n >= GIB) return `${+(n / GIB).toFixed(1)} GiB`;
  if (n >= MIB) return `${+(n / MIB).toFixed(1)} MiB`;
  return `${n} bytes`;
}

export const storageFullMessage = (quotaBytes: number): string =>
  `The assistant's file storage is full (limit ${formatBytes(quotaBytes)}). Free space on the server before uploading more.`;

/** Called for every entry a scan could not read. An entry that vanished mid-walk is not an error. */
export type ScanErrorHandler = (path: string, err: unknown) => void;

/**
 * Total size of the regular files below root (symlinks are neither followed nor counted). Entries that vanish or
 * cannot be read mid-walk are skipped, the unreadable ones reported through onError, so a scan always finishes.
 */
export async function measureTree(root: string, onError: ScanErrorHandler = () => {}): Promise<number> {
  let total = 0;
  const stack = [root];
  for (let dir = stack.pop(); dir !== undefined; dir = stack.pop()) {
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") onError(dir, err);
      continue;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) stack.push(path);
      else if (entry.isFile()) {
        try {
          total += (await lstat(path)).size;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") onError(path, err);
        }
      }
    }
  }
  return total;
}

export interface WorkspaceUsageOptions {
  /** Directory whose bytes count against the quota: <workspace>/sessions. */
  root: string;
  quotaBytes: number;
  /** Full rescan interval; picks up what tools wrote under outputs/ and any space freed by hand. */
  rescanMs: number;
  log: (line: string) => void;
  /** Injectable for tests; defaults to measureTree. Every entry it cannot read goes to onError. */
  measure?: (root: string, onError: ScanErrorHandler) => Promise<number>;
}

/** Space held for one upload between the quota check and the end of its write. Settle it exactly once. */
export interface Reservation {
  /** The file is on disk: its bytes stay counted. */
  commit(): void;
  /** The write failed: the bytes are given back. */
  release(): void;
}

export const DEFAULT_STORAGE_RESCAN_MS = 5 * 60_000;
/** Unreadable paths logged per scan before only the count is reported. */
const MAX_SCAN_ERROR_LINES = 3;

const scanErrText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * Bytes stored under workspace/sessions: one full scan at startup (in the background, never on a request), the
 * size of every accepted upload added at once, and a full rescan every rescanMs.
 *
 * The figure errs on the high side where it has to guess: an upload whose write overlaps a scan is added on top of
 * that scan's total (the next scan corrects a double count), and a scan that could not read everything never lowers
 * the figure.
 */
export class WorkspaceUsage {
  private used = 0;
  /** Reserved bytes whose file is not finished yet. */
  private inFlight = 0;
  /**
   * Bytes of the uploads whose write overlaps the running scan: in flight when it started, or admitted since. The
   * scan may have missed them (or seen half a file), so they are added on top of its total.
   */
  private overlap = 0;
  private scanning: Promise<void> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private closed = false;
  /** Settles when the startup scan has finished. */
  readonly initialScan: Promise<void>;
  private resolveInitial!: () => void;

  constructor(private o: WorkspaceUsageOptions) {
    this.initialScan = new Promise((resolve) => (this.resolveInitial = resolve));
  }

  get usedBytes(): number {
    return this.used;
  }

  get quotaBytes(): number {
    return this.o.quotaBytes;
  }

  /** Starts the startup scan without waiting for it, then the periodic rescans. */
  start(): void {
    void this.rescan().finally(() => {
      if (!this.closed) this.o.log(`workspace storage: ${formatBytes(this.used)} of ${formatBytes(this.o.quotaBytes)} in use`);
      this.resolveInitial();
    });
    this.timer = setInterval(() => void this.rescan(), this.o.rescanMs);
  }

  /** Full scan; a call while one is running joins it. Never rejects. */
  rescan(): Promise<void> {
    if (this.scanning) return this.scanning;
    this.overlap = this.inFlight;
    let unreadable = 0;
    const onError: ScanErrorHandler = (path, err) => {
      if (++unreadable <= MAX_SCAN_ERROR_LINES) this.o.log(`storage scan could not read ${path}: ${scanErrText(err)}`);
    };
    const measure = this.o.measure ?? measureTree;
    this.scanning = Promise.resolve()
      .then(() => measure(this.o.root, onError))
      .then((total) => {
        if (this.closed) return;
        const measured = total + this.overlap;
        if (unreadable === 0) {
          this.used = measured;
          return;
        }
        // What was read is only a lower bound, so it may raise the figure but never lower it.
        this.used = Math.max(this.used, measured);
        this.o.log(`storage scan incomplete (${unreadable} unreadable); counting ${this.used} bytes, no less than before`);
      })
      .catch((err: unknown) => this.o.log(`storage scan failed, keeping the previous total: ${scanErrText(err)}`))
      .finally(() => {
        this.scanning = null;
        this.overlap = 0;
      });
    return this.scanning;
  }

  /**
   * Admits bytes or throws 507 storage_full. Waits for the startup scan once, so an upload is never measured against
   * an unknown total; the check and the reservation then happen without yielding, so two uploads cannot both take
   * the last space. The caller settles the reservation when its write has ended.
   */
  async reserve(bytes: number): Promise<Reservation> {
    await this.initialScan;
    // close() ends the wait above; nothing may be admitted against a total that was never measured.
    if (this.closed) throw new ApiError(503, "unavailable", "service temporarily unavailable");
    if (this.used + bytes > this.o.quotaBytes) throw new ApiError(507, "storage_full", storageFullMessage(this.o.quotaBytes));
    this.used += bytes;
    this.inFlight += bytes;
    if (this.scanning) this.overlap += bytes;
    let open = true;
    const settle = (stored: boolean): void => {
      if (!open) return;
      open = false;
      this.inFlight -= bytes;
      if (stored) return;
      this.used -= bytes;
      // A scan running now holds this reservation in its overlap: it was in flight when the scan started, or was
      // admitted during it.
      if (this.scanning) this.overlap -= bytes;
    };
    return { commit: () => settle(true), release: () => settle(false) };
  }

  close(): void {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    this.resolveInitial();
  }
}
