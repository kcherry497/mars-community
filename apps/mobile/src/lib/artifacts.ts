import type { Artifact } from "@ia/shared";
import { isApiPath, type AuthorizedTarget } from "./api";
import { safeFileName } from "./composer";
import { ApiHttpError } from "./errors";

// Artifacts and uploaded inputs are fetched WITH the Authorization header into
// the app's cache folder first; the UI only ever shows local file:// URIs
// (inline image, QuickLook for PDFs, share sheet for everything else).

export type ArtifactKind = "image" | "pdf" | "other";

/** Types shown inline as images (the gateway serves exactly these + PDF as `inline`). */
export const INLINE_IMAGE_MIMES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

/** MIME essence ("Image/PNG; charset=x" → "image/png"). */
export function mimeEssence(type: string): string {
  return (type.split(";")[0] ?? "").trim().toLowerCase();
}

/**
 * Whether a sent attachment (an input, not a server artifact) is shown as an image.
 * iOS renders HEIC natively, and photos picked at full quality are HEIC, so on iOS
 * they get a thumbnail like any other image; browsers other than Safari cannot draw
 * HEIC, so the web build keeps the file line for them.
 */
export function attachmentPreviewable(mime: string, platform: string): boolean {
  const m = mimeEssence(mime);
  return INLINE_IMAGE_MIMES.has(m) || (m === "image/heic" && platform === "ios");
}

export function artifactKind(mime: string): ArtifactKind {
  const m = mimeEssence(mime);
  if (INLINE_IMAGE_MIMES.has(m)) return "image";
  if (m === "application/pdf") return "pdf";
  return "other";
}

/** Uniform Type Identifier for the iOS share sheet (falls back to the MIME type there). */
export function utiFor(mime: string): string | undefined {
  switch (mimeEssence(mime)) {
    case "image/png":
      return "public.png";
    case "image/jpeg":
      return "public.jpeg";
    case "image/gif":
      return "com.compuserve.gif";
    case "image/webp":
      return "org.webmproject.webp";
    case "application/pdf":
      return "com.adobe.pdf";
    case "text/plain":
      return "public.plain-text";
    case "image/svg+xml":
      return "public.svg-image";
    case "text/csv":
      return "public.comma-separated-values-text";
    default:
      return undefined;
  }
}

/**
 * Cache location: <session>/<kind>/<version>/<name>. The version changes when the
 * server rewrites a file with the same name, and the real file name stays last so
 * QuickLook and the share sheet show it.
 */
export function cacheSegments(sessionId: string, kind: "files" | "inputs", version: string, name: string): string[] {
  return [safeFileName(sessionId, "session"), kind, safeFileName(version, "v"), safeFileName(name)];
}

export function artifactVersion(a: Pick<Artifact, "createdAt" | "size">): string {
  return `${a.createdAt}-${a.size}`;
}

export interface CacheStore {
  removeSession?(segment: string, stagedSession?: string): void;
  /** Local URI when the file is already cached, else null. */
  lookup(segments: string[]): string | null;
  /** Downloads `target` into the cache path and resolves to its local URI. */
  download(target: AuthorizedTarget, segments: string[]): Promise<string>;
}

export interface FileCacheHooks {
  username?: string;
  /** HTTP status of a failed download (401 → sign out). */
  onStatus?(status: number): void;
  /** No HTTP response: the endpoint may be dead. */
  onNetworkFailure?(url: string): void;
}

/** "response has status 404" / "server returned HTTP 401" → 404 / 401. */
export function httpStatusOf(err: unknown): number | null {
  const msg = err instanceof Error ? err.message : String(err);
  const m = /(?:status|HTTP)\s+(\d{3})\b/i.exec(msg);
  return m ? Number(m[1]) : null;
}

export class FileCache {
  private readonly inflight = new Map<string, Promise<string>>();

  constructor(
    private readonly store: CacheStore,
    private readonly authorize: (path: string) => Promise<AuthorizedTarget>,
    private readonly hooks: FileCacheHooks = {},
  ) {}

  /** Local URI of an artifact, downloading it once (concurrent callers share the download). */
  async clearSession(id: string): Promise<void> {
    const segment = this.sessionSegment(id);
    const pending = [...this.inflight].filter(([key]) => key.startsWith(segment + "/"));
    await Promise.allSettled(pending.map(([, request]) => request));
    this.store.removeSession?.(segment, safeFileName(id, "session"));
  }

  artifact(sessionId: string, a: Artifact): Promise<string> {
    return this.get(a.url, cacheSegments(this.sessionSegment(sessionId), "files", artifactVersion(a), a.name));
  }

  /** Local URI of an uploaded input (`version` = attachment id). */
  input(sessionId: string, path: string, attachmentId: string, name: string): Promise<string> {
    return this.get(path, cacheSegments(this.sessionSegment(sessionId), "inputs", attachmentId, name));
  }

  private sessionSegment(id: string): string {
    return (this.hooks.username ? safeFileName(this.hooks.username) + "." : "") + safeFileName(id, "session");
  }

  private get(path: string, segments: string[]): Promise<string> {
    if (!isApiPath(path)) return Promise.reject(new Error("Refusing to fetch a non-gateway URL."));
    const hit = this.store.lookup(segments);
    if (hit) return Promise.resolve(hit);
    const key = segments.join("/");
    let p = this.inflight.get(key);
    if (!p) {
      p = this.fetch(path, segments).finally(() => this.inflight.delete(key));
      this.inflight.set(key, p);
    }
    return p;
  }

  private async fetch(path: string, segments: string[]): Promise<string> {
    const target = await this.authorize(path);
    try {
      return await this.store.download(target, segments);
    } catch (err) {
      const status = httpStatusOf(err);
      if (status) {
        this.hooks.onStatus?.(status);
        throw new ApiHttpError(status, `http_${status}`, `Download failed (HTTP ${status}).`);
      }
      this.hooks.onNetworkFailure?.(target.url);
      throw new ApiHttpError(0, "network", "Download failed: could not reach the server.");
    }
  }
}
