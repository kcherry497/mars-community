import { ACCEPTED_UPLOAD_MIMES, LIMITS, type Attachment, type UploadResponse } from "@ia/shared";
import type { DraftLike } from "./send";

// ---------- Formatting ----------

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

// ---------- Paste decisions (ported from clients/web/src/composer.ts) ----------

export function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** Pasted text above the inline limit becomes a .txt attachment instead of composer text. */
export function pastedTextAction(text: string, limit: number = LIMITS.inlinePasteMaxBytes): "inline" | "upload" {
  return utf8Length(text) > limit ? "upload" : "inline";
}

export function pasteFileName(ext: string, now: Date = new Date()): string {
  const stamp = now.toISOString().replace(/[:.]/g, "-").replace(/Z$/, "");
  return `paste-${stamp}.${ext}`;
}

// ---------- Types ----------

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
export const DOCUMENT_PICKER_TYPES = ["application/pdf", "text/*", "image/*", DOCX, XLSX];

const MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  heic: "image/heic",
  heif: "image/heic",
  pdf: "application/pdf",
  docx: DOCX,
  xlsx: XLSX,
  txt: "text/plain",
  md: "text/plain",
  markdown: "text/plain",
  csv: "text/plain",
  json: "text/plain",
  log: "text/plain",
};

const EXT_BY_MIME: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/heic": "heic",
  "application/pdf": "pdf",
  [DOCX]: "docx",
  [XLSX]: "xlsx",
  "text/plain": "txt",
};

export function extOf(name: string): string {
  const m = /\.([A-Za-z0-9]{1,10})$/.exec(name);
  return m ? m[1]!.toLowerCase() : "";
}

/** Best-effort type for a picked file; the server sniffs the bytes and has the final word. */
export function mimeForFile(name: string, reported?: string | null): string {
  const r = (reported ?? "").split(";")[0]!.trim().toLowerCase();
  if (r && r !== "application/octet-stream") return r === "image/heif" ? "image/heic" : r;
  return MIME_BY_EXT[extOf(name)] ?? "application/octet-stream";
}

export function extForMime(mime: string): string {
  return EXT_BY_MIME[mime] ?? "bin";
}

/** A safe single path segment for the cache/staging folders. */
export function safeFileName(name: string, fallback = "file"): string {
  const cleaned = name
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[/\\:]/g, "_")
    .replace(/^\.+/, "")
    .trim();
  const limited = cleaned.length > 120 ? `${cleaned.slice(0, 100)}…${cleaned.slice(-19)}` : cleaned;
  return limited || fallback;
}

/** Ensures the name's extension matches the type (picked HEIC renamed to .jpg by iOS, pasted images, …). */
export function nameWithExt(name: string, mime: string): string {
  const want = EXT_BY_MIME[mime];
  if (!want) return name;
  const have = extOf(name);
  if (have === want || (want === "jpg" && have === "jpeg") || (want === "heic" && have === "heif")) return name;
  return `${name.replace(/\.[A-Za-z0-9]{1,10}$/, "")}.${want}`;
}

/** Client-side pre-check; the server sniffs bytes and has the final word. */
export function uploadRejection(file: { mime: string; size: number | null }): string | null {
  if (file.size !== null && file.size > LIMITS.maxUploadBytes) return `File is larger than ${formatBytes(LIMITS.maxUploadBytes)}`;
  const ok = file.mime === "" || file.mime === "application/octet-stream" || file.mime.startsWith("text/") || (ACCEPTED_UPLOAD_MIMES as readonly string[]).includes(file.mime);
  return ok ? null : `Unsupported file type ${file.mime}`;
}

/** Decodes a clipboard image data URI ("data:image/png;base64,...") into bytes. */
export function decodeDataUri(uri: string): { mime: string; bytes: Uint8Array } | null {
  const m = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+)?(;[^,]*)?,([\s\S]*)$/i.exec(uri);
  if (!m || !m[2]?.includes("base64")) return null;
  try {
    const bin = atob(m[3]!.replace(/\s/g, ""));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return { mime: (m[1] ?? "application/octet-stream").toLowerCase(), bytes };
  } catch {
    return null;
  }
}

// ---------- Draft rules (ported) ----------

export type ChipState = "uploading" | "ready" | "error";

export interface DraftChip {
  state: ChipState;
  attachment: Attachment | null;
  file: { name: string };
}

export type SendCheck =
  | { ok: true; text: string; attachments: Attachment[] }
  | { ok: false; reason: "empty" | "uploading" | "failed"; message: string | null };

/** Attachments that failed to upload block the send (they would otherwise be dropped silently). */
export function sendCheck(text: string, chips: readonly DraftChip[]): SendCheck {
  if (chips.some((c) => c.state === "uploading")) return { ok: false, reason: "uploading", message: null };
  const failed = chips.filter((c) => c.state === "error");
  if (failed.length > 0) {
    const names = failed.map((c) => c.file.name).join(", ");
    return { ok: false, reason: "failed", message: `Upload failed for ${names}. Retry or remove it before sending.` };
  }
  const attachments = chips.flatMap((c) => (c.state === "ready" && c.attachment ? [c.attachment] : []));
  if (!text.trim() && attachments.length === 0) return { ok: false, reason: "empty", message: null };
  return { ok: true, text, attachments };
}

export interface DraftSnapshot<C> {
  text: string;
  chips: C[];
}

/** Puts a rejected draft back without losing anything typed or attached since. */
export function mergeDraft<C>(saved: DraftSnapshot<C>, current: DraftSnapshot<C>): DraftSnapshot<C> {
  const text = [saved.text, current.text === saved.text ? "" : current.text].filter((t) => t.length > 0).join("\n");
  const chips = [...saved.chips, ...current.chips.filter((c) => !saved.chips.includes(c))];
  return { text, chips };
}

// ---------- Draft (framework-free composer state) ----------

/** A file staged on the device, ready to upload. */
export interface LocalFile {
  uri: string;
  name: string;
  mime: string;
  size: number | null;
}

export interface Chip extends DraftChip {
  key: string;
  file: LocalFile;
  progress: number;
  error: string | null;
}

export interface DraftDeps {
  ensureSession(): Promise<string>;
  upload(sessionId: string, file: LocalFile, onProgress: (fraction: number) => void): Promise<UploadResponse>;
  notify(message: string): void;
  newKey(): string;
}

/**
 * Composer state without any UI: text, attachment chips and their uploads.
 * Uploads start as soon as a file is added (creating the chat if needed), so
 * Send only has to submit ids. Implements DraftLike for sendDraft().
 */
export class Draft implements DraftLike<DraftSnapshot<Chip>> {
  private textValue = "";
  private chipsValue: Chip[] = [];
  private readonly listeners = new Set<() => void>();
  private version = 0;

  constructor(private readonly deps: DraftDeps) {}

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Changes on every update (for useSyncExternalStore). */
  get revision(): number {
    return this.version;
  }

  private changed(): void {
    this.version++;
    for (const l of this.listeners) l();
  }

  get text(): string {
    return this.textValue;
  }

  get chips(): readonly Chip[] {
    return this.chipsValue;
  }

  get uploading(): boolean {
    return this.chipsValue.some((c) => c.state === "uploading");
  }

  setText(text: string): void {
    this.textValue = text;
    this.changed();
  }

  check(): SendCheck {
    return sendCheck(this.textValue, this.chipsValue);
  }

  /** Local preview for an attachment this device uploaded (shown in the transcript right after sending). */
  localUriFor(attachmentId: string): string | null {
    const c = this.chipsValue.find((x) => x.attachment?.id === attachmentId);
    return c && c.file.mime.startsWith("image/") ? c.file.uri : null;
  }

  /** Inline paste for short text; long text becomes a .txt attachment (staged by the caller). */
  pasteText(text: string, stageText: (text: string, name: string) => LocalFile): void {
    if (pastedTextAction(text) === "inline") {
      this.setText(this.textValue ? `${this.textValue}${this.textValue.endsWith("\n") ? "" : "\n"}${text}` : text);
      return;
    }
    this.addFiles([stageText(text, pasteFileName("txt"))]);
    this.deps.notify(`Large paste (${formatBytes(utf8Length(text))}) attached as a text file.`);
  }

  addFiles(files: LocalFile[]): void {
    for (const f of files) this.addFile(f);
  }

  private addFile(file: LocalFile): void {
    const rejection = uploadRejection(file);
    if (rejection) {
      this.deps.notify(`${file.name}: ${rejection}.`);
      return;
    }
    const chip: Chip = { key: this.deps.newKey(), file, state: "uploading", progress: 0, attachment: null, error: null };
    this.chipsValue = [...this.chipsValue, chip];
    this.changed();
    void this.startUpload(chip.key);
  }

  private patch(key: string, p: Partial<Chip>): void {
    let hit = false;
    this.chipsValue = this.chipsValue.map((c) => {
      if (c.key !== key) return c;
      hit = true;
      return { ...c, ...p };
    });
    if (hit) this.changed();
  }

  private async startUpload(key: string): Promise<void> {
    const chip = this.chipsValue.find((c) => c.key === key);
    if (!chip) return;
    try {
      const sessionId = await this.deps.ensureSession();
      const res = await this.deps.upload(sessionId, chip.file, (f) => this.patch(key, { progress: f }));
      this.patch(key, { state: "ready", attachment: res.attachment, progress: 1 });
    } catch (err) {
      this.patch(key, { state: "error", error: err instanceof Error ? err.message : "Upload failed" });
    }
  }

  remove(key: string): void {
    this.chipsValue = this.chipsValue.filter((c) => c.key !== key);
    this.changed();
  }

  retry(key: string): void {
    const chip = this.chipsValue.find((c) => c.key === key);
    if (!chip || chip.state !== "error") return;
    this.patch(key, { state: "uploading", progress: 0, error: null });
    void this.startUpload(key);
  }

  reset(): void {
    this.chipsValue = [];
    this.textValue = "";
    this.changed();
  }

  // DraftLike
  snapshot(): DraftSnapshot<Chip> {
    return { text: this.textValue, chips: [...this.chipsValue] };
  }

  clear(): void {
    this.reset();
  }

  restore(saved: DraftSnapshot<Chip>): void {
    // Chips are replaced on every progress update, so match them by key, not identity.
    const keys = new Set(saved.chips.map((c) => c.key));
    const merged = mergeDraft(saved, { text: this.textValue, chips: this.chipsValue.filter((c) => !keys.has(c.key)) });
    this.chipsValue = merged.chips;
    this.textValue = merged.text;
    this.changed();
  }
}
