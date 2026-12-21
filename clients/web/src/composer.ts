import { ACCEPTED_UPLOAD_MIMES, LIMITS, type Attachment, type UploadResponse } from "@ia/shared";
import { formatBytes, h } from "./dom.ts";
import { localId } from "./ids.ts";

// ---------- Pure decisions ----------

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

const EXT_BY_MIME: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/heic": "heic",
};

/** Client-side pre-check; the server sniffs bytes and has the final word. Empty type is allowed (e.g. HEIC on Linux). */
export function uploadRejection(file: { type: string; size: number }): string | null {
  if (file.size > LIMITS.maxUploadBytes) return `File is larger than ${formatBytes(LIMITS.maxUploadBytes)}`;
  const ok = file.type === "" || file.type.startsWith("text/") || (ACCEPTED_UPLOAD_MIMES as readonly string[]).includes(file.type);
  return ok ? null : `Unsupported file type ${file.type}`;
}

// ---------- Draft rules (pure) ----------

export type ChipState = "uploading" | "ready" | "error";

export interface DraftChip {
  state: ChipState;
  attachment: Attachment | null;
  file: { name: string };
}

export type SendCheck =
  | { ok: true; text: string; attachments: Attachment[] }
  | { ok: false; reason: "empty" | "uploading" | "failed"; message: string | null };

/**
 * Whether the draft can be sent. Attachments that failed to upload block the
 * send (they would otherwise be dropped silently): retry or remove them first.
 */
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

/**
 * Puts a rejected draft back without losing anything typed or attached since:
 * the saved text comes first, then any new text; saved chips first, then new ones.
 */
export function mergeDraft<C>(saved: DraftSnapshot<C>, current: DraftSnapshot<C>): DraftSnapshot<C> {
  const text = [saved.text, current.text === saved.text ? "" : current.text].filter((t) => t.length > 0).join("\n");
  const chips = [...saved.chips, ...current.chips.filter((c) => !saved.chips.includes(c))];
  return { text, chips };
}

// ---------- Composer ----------

interface Chip extends DraftChip {
  key: string;
  file: File;
  progress: number;
  previewUrl: string | null;
  error: string | null;
}

export interface ComposerDeps {
  ensureSession(): Promise<string>;
  upload(sessionId: string, file: File, onProgress: (f: number) => void): Promise<UploadResponse>;
  /** Registers an object URL for revocation on session switch. */
  trackUrl(url: string): string;
  onSubmit(): void;
  notify(message: string): void;
}

export interface ComposerElements {
  textarea: HTMLTextAreaElement;
  chips: HTMLElement;
  fileInput: HTMLInputElement;
  attachButton: HTMLElement;
  dropZone: HTMLElement;
}

export class Composer {
  private chips: Chip[] = [];
  private onChange: () => void = () => {};

  constructor(
    private readonly el: ComposerElements,
    private readonly deps: ComposerDeps,
  ) {
    el.textarea.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        deps.onSubmit();
      }
    });
    el.textarea.addEventListener("input", () => this.autosize());
    el.textarea.addEventListener("paste", (e) => this.handlePaste(e));
    el.attachButton.addEventListener("click", () => el.fileInput.click());
    el.fileInput.addEventListener("change", () => {
      this.addFiles(Array.from(el.fileInput.files ?? []));
      el.fileInput.value = "";
    });
    this.bindDrop(el.dropZone);
  }

  /** Called whenever upload state changes (to enable/disable Send). */
  setOnChange(fn: () => void): void {
    this.onChange = fn;
  }

  get text(): string {
    return this.el.textarea.value;
  }

  get uploading(): boolean {
    return this.chips.some((c) => c.state === "uploading");
  }

  /** Whether the current draft can be sent, and what it would send. */
  check(): SendCheck {
    return sendCheck(this.text, this.chips);
  }

  previewFor(attachmentId: string): string | null {
    return this.chips.find((c) => c.attachment?.id === attachmentId)?.previewUrl ?? null;
  }

  setText(text: string): void {
    this.el.textarea.value = text;
    this.autosize();
  }

  /** Clears draft text and chips (object URLs are revoked by the BlobCache). */
  reset(): void {
    this.chips = [];
    this.setText("");
    this.renderChips();
  }

  // DraftLike (send.ts): taken before a send, restored if the gateway rejects it.
  snapshot(): DraftSnapshot<Chip> {
    return { text: this.text, chips: [...this.chips] };
  }

  clear(): void {
    this.reset();
  }

  restore(saved: DraftSnapshot<Chip>): void {
    const merged = mergeDraft(saved, this.snapshot());
    this.chips = merged.chips;
    this.setText(merged.text);
    this.renderChips();
  }

  focus(): void {
    this.el.textarea.focus();
  }

  addFiles(files: File[]): void {
    for (const f of files) this.addFile(f);
  }

  private handlePaste(e: ClipboardEvent): void {
    const data = e.clipboardData;
    if (!data) return;
    // navigator.clipboard.read() needs a secure context; the paste event's items work over HTTP.
    const files: File[] = [];
    for (const item of Array.from(data.items)) {
      if (item.kind !== "file") continue;
      const f = item.getAsFile();
      if (f) files.push(f.type.startsWith("image/") ? renamePasted(f) : f);
    }
    if (files.length > 0) {
      e.preventDefault();
      this.addFiles(files);
      return;
    }
    const text = data.getData("text/plain");
    if (text && pastedTextAction(text) === "upload") {
      e.preventDefault();
      this.addFile(new File([text], pasteFileName("txt"), { type: "text/plain" }));
      this.deps.notify(`Large paste (${formatBytes(utf8Length(text))}) attached as a text file`);
    }
  }

  private bindDrop(zone: HTMLElement): void {
    let depth = 0;
    const hasFiles = (e: DragEvent): boolean => Array.from(e.dataTransfer?.types ?? []).includes("Files");
    zone.addEventListener("dragenter", (e) => {
      if (!hasFiles(e)) return;
      depth++;
      zone.classList.add("dragging");
    });
    zone.addEventListener("dragleave", () => {
      depth = Math.max(0, depth - 1);
      if (depth === 0) zone.classList.remove("dragging");
    });
    zone.addEventListener("dragover", (e) => {
      if (hasFiles(e)) e.preventDefault();
    });
    zone.addEventListener("drop", (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      zone.classList.remove("dragging");
      this.addFiles(Array.from(e.dataTransfer?.files ?? []));
    });
  }

  private addFile(file: File): void {
    const rejection = uploadRejection(file);
    if (rejection) {
      this.deps.notify(`${file.name}: ${rejection}`);
      return;
    }
    const chip: Chip = {
      key: localId(),
      file,
      state: "uploading",
      progress: 0,
      attachment: null,
      previewUrl: file.type.startsWith("image/") ? this.deps.trackUrl(URL.createObjectURL(file)) : null,
      error: null,
    };
    this.chips.push(chip);
    this.renderChips();
    void this.startUpload(chip);
  }

  private async startUpload(chip: Chip): Promise<void> {
    try {
      const sessionId = await this.deps.ensureSession();
      const res = await this.deps.upload(sessionId, chip.file, (f) => {
        chip.progress = f;
        this.renderChips();
      });
      chip.attachment = res.attachment;
      chip.state = "ready";
    } catch (err) {
      chip.state = "error";
      chip.error = err instanceof Error ? err.message : "Upload failed";
    }
    this.renderChips();
  }

  private remove(key: string): void {
    this.chips = this.chips.filter((c) => c.key !== key);
    this.renderChips();
  }

  private retry(key: string): void {
    const chip = this.chips.find((c) => c.key === key);
    if (!chip || chip.state !== "error") return;
    chip.state = "uploading";
    chip.progress = 0;
    chip.error = null;
    this.renderChips();
    void this.startUpload(chip);
  }

  private renderChips(): void {
    this.el.chips.replaceChildren(
      ...this.chips.map((c) => {
        const status =
          c.state === "uploading" ? `${Math.round(c.progress * 100)}%` : c.state === "error" ? (c.error ?? "failed") : formatBytes(c.file.size);
        const remove = h("button", { type: "button", class: "chip-remove", title: "Remove", "aria-label": `Remove ${c.file.name}` }, "×");
        remove.addEventListener("click", () => this.remove(c.key));
        let retry: HTMLButtonElement | null = null;
        if (c.state === "error") {
          retry = h("button", { type: "button", class: "chip-retry", "aria-label": `Retry upload of ${c.file.name}` }, "Retry");
          retry.addEventListener("click", () => this.retry(c.key));
        }
        return h(
          "div",
          { class: `chip chip-${c.state}` },
          c.previewUrl ? h("img", { class: "chip-thumb", src: c.previewUrl, alt: "" }) : h("span", { class: "file-icon" }, "📎"),
          h("span", { class: "chip-name", title: c.file.name }, c.file.name),
          h("span", { class: "chip-status", title: status }, status),
          retry,
          remove,
        );
      }),
    );
    this.el.chips.hidden = this.chips.length === 0;
    this.onChange();
  }

  private autosize(): void {
    const t = this.el.textarea;
    t.style.height = "auto";
    t.style.height = `${Math.min(t.scrollHeight, 240)}px`;
    t.style.overflowY = t.scrollHeight > 240 ? "auto" : "hidden";
  }
}

function renamePasted(f: File): File {
  const ext = EXT_BY_MIME[f.type] ?? "png";
  return new File([f], pasteFileName(ext), { type: f.type });
}
