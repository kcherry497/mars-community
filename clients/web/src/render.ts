import type { AppEvent, Artifact, Attachment, ChatMessage, ChatPart, ModelInfo, ModelRef, RunStatus, Session, StopReason } from "@ia/shared";
import { inputUrl } from "./api.ts";
import { BlobCacheCleared, INLINE_IMAGE_MIMES, type BlobCache, type CachedBlob } from "./blobs.ts";
import { formatBytes, h } from "./dom.ts";
import { renderMarkdown } from "./markdown.ts";
import { describeRun, needsRunNote, statusLabel } from "./status.ts";

// ---------- Sidebar ----------

export interface SessionListHandlers {
  select(id: string): void;
  rename(id: string, title: string): void;
  archive(id: string): void;
  erase(id: string): void;
}

export function renderSessionList(list: HTMLElement, sessions: Session[], activeId: string | null, on: SessionListHandlers): void {
  list.replaceChildren(
    ...sessions.map((s) => {
      const title = h("span", { class: "session-title", title: "Double-click to rename" }, s.title || "Untitled");
      const archive = h("button", { class: "icon-btn session-archive", title: "Archive", "aria-label": "Archive chat" }, "×");
      const erase = h("button", { class: "icon-btn", title: "Permanently delete chat", "aria-label": "Delete chat" }, "Delete");
      erase.addEventListener("click", (e) => {
        e.stopPropagation();
        if (confirm(`Permanently delete "${s.title || "Untitled"}" and its messages, uploads and generated files? Copies saved elsewhere are kept.`)) on.erase(s.id);
      });
      const item = h("li", { class: s.id === activeId ? "session active" : "session", "data-id": s.id }, title, archive, erase);
      item.addEventListener("click", () => on.select(s.id));
      archive.addEventListener("click", (e) => {
        e.stopPropagation();
        if (confirm(`Archive "${s.title || "Untitled"}"?`)) on.archive(s.id);
      });
      title.addEventListener("dblclick", (e) => {
        e.stopPropagation();
        startRename(title, s, on);
      });
      return item;
    }),
  );
}

function startRename(title: HTMLElement, s: Session, on: SessionListHandlers): void {
  const input = h("input", { class: "session-rename", value: s.title, "aria-label": "Chat title" });
  title.replaceWith(input);
  input.focus();
  input.select();
  let done = false;
  const finish = (save: boolean): void => {
    if (done) return;
    done = true;
    const next = input.value.trim();
    input.replaceWith(title);
    if (save && next && next !== s.title) on.rename(s.id, next);
  };
  input.addEventListener("click", (e) => e.stopPropagation());
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") finish(true);
    if (e.key === "Escape") finish(false);
  });
  input.addEventListener("blur", () => finish(true));
}

// ---------- Header ----------

export const modelKey = (m: ModelRef): string => `${m.providerID}/${m.modelID}`;

export function renderModelPicker(select: HTMLSelectElement, models: ModelInfo[], current: ModelRef | null): void {
  select.replaceChildren(
    ...models.map((m) => h("option", { value: modelKey(m) }, `${m.name}${m.vision ? " · vision" : ""}`)),
  );
  if (current) select.value = modelKey(current);
}

export interface RunBadgeView {
  status: RunStatus;
  stopReason: StopReason | null;
  detail: string | null;
}

/** Header badge: short status, with the stop-reason explanation as tooltip / accessible label. */
export function renderBadge(badge: HTMLElement, run: RunBadgeView | null): void {
  badge.hidden = run === null;
  badge.className = `badge badge-${run?.status ?? "none"}`;
  badge.textContent = run ? statusLabel(run.status) : "";
  const text = run ? describeRun(run.status, run.stopReason, run.detail) : "";
  badge.title = text;
  if (text) badge.setAttribute("aria-label", `Run status. ${text}`);
  else badge.removeAttribute("aria-label");
}

// ---------- Transcript ----------

interface PartView {
  kind: "text" | "reasoning";
  text: string;
  body: HTMLElement;
  scheduled: boolean;
}

interface MessageView {
  root: HTMLElement;
  body: HTMLElement;
  parts: Map<string, PartView>;
}

/** Renders one session's conversation: history snapshot plus live events. */
export class Transcript {
  private readonly messages = new Map<string, MessageView>();
  private readonly runBlocks = new Map<string, MessageView>();
  private readonly tools = new Map<string, HTMLElement>();
  /** Local object URLs for images this client uploaded, keyed by attachment id. */
  readonly previews = new Map<string, string>();
  /** Session whose inputs/ the attachment thumbnails are fetched from. */
  sessionId: string | null = null;
  private observer: IntersectionObserver | null = null;
  private readonly lazy = new Map<Element, () => void>();

  constructor(
    private readonly container: HTMLElement,
    private readonly blobs: BlobCache,
    private readonly notify: (message: string) => void = () => {},
  ) {}

  clear(): void {
    this.container.replaceChildren();
    this.messages.clear();
    this.runBlocks.clear();
    this.tools.clear();
    this.previews.clear();
    this.observer?.disconnect();
    this.lazy.clear();
  }

  /** Replaces everything with the server's projected history. */
  load(history: ChatMessage[]): void {
    const previews = new Map(this.previews);
    this.clear();
    for (const [k, v] of previews) this.previews.set(k, v);
    for (const m of history) {
      const view = this.addMessage(m.id, m.role);
      m.parts.forEach((p, i) => this.renderHistoryPart(view, p, `${m.id}:${i}`));
      if (m.error) view.body.append(h("div", { class: "msg-error" }, m.error));
    }
    this.scrollToEnd(true);
  }

  showEmpty(text: string): void {
    this.clear();
    this.container.append(h("div", { class: "empty" }, text));
  }

  apply(ev: AppEvent): void {
    const stick = this.nearBottom();
    switch (ev.type) {
      case "message.user":
        if (!this.messages.has(ev.messageId)) {
          const view = this.addMessage(ev.messageId, "user");
          this.renderUser(view, ev.text, ev.attachments);
        }
        break;
      case "text.delta":
      case "reasoning.delta": {
        const view = this.messages.get(ev.messageId) ?? this.addMessage(ev.messageId, "assistant");
        this.runBlocks.set(ev.runId, view);
        this.appendDelta(view, ev.partId, ev.type === "text.delta" ? "text" : "reasoning", ev.delta);
        break;
      }
      case "tool.start":
      case "tool.end":
        this.renderTool(ev.callId, ev.runId, ev.tool, ev.type === "tool.start" ? "running" : ev.ok ? "completed" : "error", ev.title);
        break;
      case "artifact":
        this.blockFor(ev.runId).body.append(this.artifactView(ev.artifact));
        break;
      case "error":
        this.blockFor(ev.runId).body.append(h("div", { class: "msg-error" }, ev.message));
        break;
      case "run.status":
        if (needsRunNote(ev.status)) this.showRunNote(ev.runId, ev.status, ev.stopReason ?? null, ev.detail ?? null);
        break;
    }
    this.scrollToEnd(stick);
  }

  /**
   * Inline explanation for a recovering/interrupted/failed/uncertain run. Also
   * called after a history reload for the latest run, because notes are not part
   * of the projected history.
   */
  showRunNote(runId: string, status: RunStatus, stopReason: StopReason | null, detail: string | null): void {
    if (!needsRunNote(status)) return;
    const stick = this.nearBottom();
    this.blockFor(runId).body.append(h("div", { class: `run-note run-note-${status}` }, describeRun(status, stopReason, detail)));
    this.scrollToEnd(stick);
  }

  private addMessage(id: string, role: "user" | "assistant"): MessageView {
    const body = h("div", { class: "msg-body" });
    const root = h("article", { class: `msg msg-${role}`, "data-id": id }, body);
    this.container.querySelector(".empty")?.remove();
    this.container.append(root);
    const view: MessageView = { root, body, parts: new Map() };
    this.messages.set(id, view);
    return view;
  }

  /** Block that receives tool/artifact/status lines for a run (events carry no messageId). */
  private blockFor(runId: string | null): MessageView {
    const key = runId ?? "none";
    const existing = this.runBlocks.get(key);
    if (existing) return existing;
    const view = this.addMessage(`run:${key}:${this.messages.size}`, "assistant");
    this.runBlocks.set(key, view);
    return view;
  }

  private renderHistoryPart(view: MessageView, p: ChatPart, key: string): void {
    switch (p.type) {
      case "text":
      case "reasoning":
        this.appendDelta(view, key, p.type, p.text);
        break;
      case "tool":
        view.body.append(toolLine(p.tool, p.status, p.title));
        break;
      case "attachment":
        view.body.append(this.attachmentChip(p.attachment));
        break;
      case "artifact":
        view.body.append(this.artifactView(p.artifact));
        break;
    }
  }

  private renderUser(view: MessageView, text: string, attachments: Attachment[]): void {
    if (text) view.body.append(h("div", { class: "user-text" }, text));
    for (const a of attachments) view.body.append(this.attachmentChip(a));
  }

  private appendDelta(view: MessageView, partId: string, kind: PartView["kind"], delta: string): void {
    let part = view.parts.get(partId);
    if (!part) {
      const body = h("div", { class: "md" });
      if (kind === "reasoning") {
        view.body.append(h("details", { class: "reasoning" }, h("summary", {}, "Reasoning"), body));
      } else {
        view.body.append(body);
      }
      part = { kind, text: "", body, scheduled: false };
      view.parts.set(partId, part);
    }
    part.text += delta;
    this.scheduleRender(part);
  }

  /** Re-renders streamed markdown at most once per frame. */
  private scheduleRender(part: PartView): void {
    if (part.scheduled) return;
    part.scheduled = true;
    requestAnimationFrame(() => {
      part.scheduled = false;
      const stick = this.nearBottom();
      part.body.innerHTML = renderMarkdown(part.text);
      this.scrollToEnd(stick);
    });
  }

  private renderTool(callId: string, runId: string, tool: string, status: "running" | "completed" | "error", title?: string): void {
    const line = toolLine(tool, status, title);
    const prev = this.tools.get(callId);
    if (prev) prev.replaceWith(line);
    else this.blockFor(runId).body.append(line);
    this.tools.set(callId, line);
  }

  // ---------- Files ----------

  /**
   * Sent attachment. Images show a thumbnail: the local paste/upload preview when
   * this tab has one, otherwise fetched (with auth, lazily when scrolled into view)
   * from GET /v1/sessions/:id/inputs/:name, so thumbnails survive a reload.
   */
  private attachmentChip(a: Pick<Attachment, "id" | "name" | "mime" | "size">): HTMLElement {
    const label = [h("span", { class: "attachment-name" }, a.name), h("span", { class: "muted" }, formatBytes(a.size))];
    const preview = this.previews.get(a.id);
    if (preview) return h("div", { class: "attachment" }, h("img", { class: "attachment-thumb", src: preview, alt: a.name }), ...label);
    const icon = h("span", { class: "file-icon" }, "📎");
    const sid = this.sessionId;
    if (!sid || !INLINE_IMAGE_MIMES.has(a.mime)) return h("div", { class: "attachment" }, icon, ...label);
    const path = inputUrl(sid, a.name);
    const img = h("img", { class: "attachment-thumb", alt: a.name });
    // Hidden until decoded; the 📎 icon shows meanwhile and stays if loading fails.
    const open = h("button", { type: "button", class: "thumb-btn", title: `${a.name} — open full size`, "aria-label": `Open ${a.name}`, hidden: true }, img);
    open.addEventListener("click", () => this.openInTab(path, a.id, () => this.notify(`Could not open ${a.name}`)));
    const chip = h("div", { class: "attachment" }, icon, open, ...label);
    // Attachments are never overwritten (name, name-1, …): the id is a stable version.
    this.lazyImage(img, path, a.id, {
      watch: chip,
      onShown: () => {
        open.hidden = false;
        icon.remove();
      },
      onFail: () => open.remove(),
    });
    return chip;
  }

  private artifactView(a: Artifact): HTMLElement {
    if (INLINE_IMAGE_MIMES.has(a.mime)) return this.imageArtifact(a);
    const isPdf = a.mime === "application/pdf";
    const version = artifactVersion(a);
    const card = h(
      "div",
      { class: isPdf ? "artifact-card artifact-pdf" : "artifact-card" },
      h("span", { class: "file-icon" }, isPdf ? "📄" : "📁"),
      h("span", { class: "artifact-name" }, a.name),
      h("span", { class: "muted" }, formatBytes(a.size)),
    );
    const fail = (what: string) => () => this.notify(`Could not ${what} ${a.name}`);
    // Nothing is fetched until a click: a long session must not pull every file into memory.
    if (isPdf) {
      const open = h("button", { type: "button", class: "btn" }, "Open PDF");
      open.addEventListener("click", () => this.openInTab(a.url, version, fail("open")));
      card.append(open);
    }
    const download = h("button", { type: "button", class: "btn" }, "Download");
    download.addEventListener("click", () => {
      download.disabled = true;
      this.blobs
        .get(a.url, version)
        .then((r) => saveBlobUrl(r.url, a.name))
        .catch(fail("download"))
        .finally(() => (download.disabled = false));
    });
    card.append(download);
    return card;
  }

  private imageArtifact(a: Artifact): HTMLElement {
    const version = artifactVersion(a);
    const img = h("img", { class: "artifact-img", alt: a.name });
    const open = h("button", { type: "button", class: "artifact-image", title: `${a.name} — open full size`, "aria-label": `Open ${a.name}` }, img);
    const figure = h("figure", { class: "artifact" }, open, h("figcaption", { class: "muted" }, a.name));
    open.addEventListener("click", () => this.openInTab(a.url, version, () => this.notify(`Could not open ${a.name}`)));
    this.lazyImage(img, a.url, version, {
      watch: figure,
      onFail: () => figure.append(h("span", { class: "msg-error" }, "Could not load image")),
    });
    return figure;
  }

  /**
   * Loads an authenticated image into `img` once it scrolls near the viewport.
   * The blob must come back as an inline image type (BlobCache re-types anything
   * else to octet-stream). If the cached URL was revoked by LRU eviction before
   * the image decoded, it is fetched again once.
   */
  private lazyImage(
    img: HTMLImageElement,
    path: string,
    version: string,
    on: { watch: Element; onShown?: () => void; onFail: () => void },
  ): void {
    let retried = false;
    let failed = false;
    const fail = (): void => {
      if (failed) return;
      failed = true;
      on.onFail();
    };
    const load = (): void => {
      this.blobs
        .get(path, version)
        .then((r) => {
          if (!INLINE_IMAGE_MIMES.has(r.type)) return fail();
          img.src = r.url;
        })
        .catch((err) => {
          if (!(err instanceof BlobCacheCleared)) fail();
        });
    };
    img.addEventListener("load", () => on.onShown?.());
    img.addEventListener("error", () => {
      if (!img.getAttribute("src")) return;
      if (retried) return fail();
      retried = true;
      img.removeAttribute("src");
      load();
    });
    this.whenVisible(on.watch, load);
  }

  /**
   * Opens a cached blob in a new tab. The tab is opened synchronously inside the
   * click (no popup blocking after the await) and navigated once the bytes arrive.
   * Only SAFE_INLINE_MIMES keep their type, so an HTML/SVG file can never render here.
   */
  private openInTab(path: string, version: string, onFail: () => void): void {
    const win = window.open("", "_blank");
    if (win) win.opener = null;
    this.blobs
      .get(path, version)
      .then((r: CachedBlob) => {
        if (win) win.location.href = r.url;
        else saveBlobUrl(r.url, "");
      })
      .catch(() => {
        win?.close();
        onFail();
      });
  }

  /** Runs `load` when `el` comes within a screen of the transcript viewport. */
  private whenVisible(el: Element, load: () => void): void {
    if (typeof IntersectionObserver === "undefined") return load();
    this.observer ??= new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (!e.isIntersecting) continue;
          const fn = this.lazy.get(e.target);
          this.lazy.delete(e.target);
          this.observer?.unobserve(e.target);
          fn?.();
        }
      },
      { root: this.container, rootMargin: "800px 0px" },
    );
    this.lazy.set(el, load);
    // Observe after the caller has attached the element to the transcript.
    queueMicrotask(() => {
      if (this.lazy.get(el) === load) this.observer?.observe(el);
    });
  }

  private nearBottom(): boolean {
    const c = this.container;
    return c.scrollHeight - c.scrollTop - c.clientHeight < 80;
  }

  private scrollToEnd(when: boolean): void {
    if (when) this.container.scrollTop = this.container.scrollHeight;
  }
}

/** Cache version for an artifact: a rewritten file with the same name gets new bytes. */
export function artifactVersion(a: Pick<Artifact, "createdAt" | "size">): string {
  return `${a.createdAt}:${a.size}`;
}

/** Saves a blob URL through a transient anchor (the anchor never stays in the page). */
function saveBlobUrl(url: string, name: string): void {
  const a = h("a", { href: url, download: name || true, hidden: true });
  document.body.append(a);
  a.click();
  a.remove();
}

const TOOL_LABELS: Record<string, [running: string, done: string]> = {
  describe_image: ["Looking at the image", "Looked at the image"],
  create_pdf: ["Creating PDF", "Created PDF"],
  render_chart: ["Drawing chart", "Drew chart"],
  render_svg: ["Rendering drawing", "Rendered drawing"],
  image_transform: ["Editing image", "Edited image"],
  list_files: ["Checking files", "Checked files"],
  read: ["Reading file", "Read file"],
  glob: ["Finding files", "Found files"],
  grep: ["Searching files", "Searched files"],
  list: ["Listing folder", "Listed folder"],
  todowrite: ["Planning", "Planned"],
};

/** Human label for a tool; MCP tools arrive prefixed with their server name ("ia_create_pdf"). */
export function toolLabel(tool: string, status: "running" | "completed" | "error"): string {
  const bare = tool.replace(/^ia_/, "");
  const pair = TOOL_LABELS[bare];
  if (!pair) return bare.replace(/_/g, " ");
  return status === "running" ? pair[0] : pair[1];
}

function toolLine(tool: string, status: "running" | "completed" | "error", title?: string): HTMLElement {
  const mark = status === "running" ? "…" : status === "completed" ? " ✓" : " — failed";
  return h("div", { class: `tool tool-${status}`, title: title ?? tool }, `${toolLabel(tool, status)}${mark}`);
}
