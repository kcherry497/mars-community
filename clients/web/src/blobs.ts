/**
 * Object-URL cache for authenticated downloads. <img src> and plain links cannot
 * send the Authorization header, so files are fetched with the token and shown
 * through blob: URLs.
 *
 * Safety: a blob: URL lives on the gateway origin and drops the server's
 * Content-Disposition, so a text/html or image/svg+xml blob opened in a tab would
 * run as a same-origin document able to read the stored token. Every fetched blob
 * is therefore re-typed: only the types the gateway itself serves `inline`
 * (png/jpeg/webp/gif/pdf) keep their type; everything else becomes
 * application/octet-stream, which a browser downloads instead of rendering.
 *
 * Memory: entries are kept in LRU order under a byte and entry budget; evicted
 * URLs are revoked. Call revokeAll() on session switch.
 */

/** Types that are safe to render from a same-origin blob: URL (they cannot run script). */
export const SAFE_INLINE_MIMES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/webp", "image/gif", "application/pdf"]);
export const INLINE_IMAGE_MIMES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
export const NEUTRAL_MIME = "application/octet-stream";

/** MIME essence ("Image/PNG; charset=x" → "image/png"). */
export function mimeEssence(type: string): string {
  return (type.split(";")[0] ?? "").trim().toLowerCase();
}

/** The type a blob may carry into a blob: URL: its own if it is safe inline, otherwise octet-stream. */
export function safeBlobType(type: string): string {
  const essence = mimeEssence(type);
  return SAFE_INLINE_MIMES.has(essence) ? essence : NEUTRAL_MIME;
}

/** Re-wraps a blob so its type is one of SAFE_INLINE_MIMES or application/octet-stream. */
export function safeBlob(b: Blob): Blob {
  const type = safeBlobType(b.type);
  return b.type === type ? b : new Blob([b], { type });
}

export interface CachedBlob {
  url: string;
  /** The (safe) type the blob URL carries. */
  type: string;
  size: number;
}

export interface BlobCacheOptions {
  maxBytes?: number;
  maxEntries?: number;
  createUrl?: (b: Blob) => string;
  revokeUrl?: (url: string) => void;
}

/** Thrown to callers whose fetch finished after revokeAll() (their view is gone). */
export class BlobCacheCleared extends Error {
  constructor() {
    super("Blob cache was cleared");
    this.name = "BlobCacheCleared";
  }
}

interface Entry {
  promise: Promise<CachedBlob>;
  value: CachedBlob | null;
}

export const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
export const DEFAULT_MAX_ENTRIES = 120;

export class BlobCache {
  private readonly entries = new Map<string, Entry>();
  private readonly created: string[] = [];
  private bytes = 0;
  private generation = 0;
  private readonly maxBytes: number;
  private readonly maxEntries: number;
  private readonly createUrl: (b: Blob) => string;
  private readonly revokeUrl: (url: string) => void;

  constructor(
    private readonly fetchBlob: (path: string) => Promise<Blob>,
    opts: BlobCacheOptions = {},
  ) {
    this.maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
    this.maxEntries = opts.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.createUrl = opts.createUrl ?? ((b) => URL.createObjectURL(b));
    this.revokeUrl = opts.revokeUrl ?? ((u) => URL.revokeObjectURL(u));
  }

  /** Bytes currently held by resolved entries. */
  get size(): number {
    return this.bytes;
  }

  get count(): number {
    return this.entries.size;
  }

  /**
   * Fetches `path` once per `version` (e.g. an artifact's createdAt+size, so a
   * rewritten file with the same name is fetched again) and returns its blob URL.
   */
  get(path: string, version = ""): Promise<CachedBlob> {
    const key = `${path}\n${version}`;
    const hit = this.entries.get(key);
    if (hit) {
      // LRU touch: move to the newest position.
      this.entries.delete(key);
      this.entries.set(key, hit);
      return hit.promise;
    }
    const gen = this.generation;
    const entry = { value: null } as Entry;
    entry.promise = this.fetchBlob(path).then((raw) => {
      const blob = safeBlob(raw);
      const value: CachedBlob = { url: this.createUrl(blob), type: blob.type, size: blob.size };
      if (gen !== this.generation || this.entries.get(key) !== entry) {
        this.revokeUrl(value.url);
        throw new BlobCacheCleared();
      }
      entry.value = value;
      this.bytes += value.size;
      this.evict(key);
      return value;
    });
    entry.promise.catch(() => {
      if (this.entries.get(key) === entry) this.entries.delete(key);
    });
    this.entries.set(key, entry);
    return entry.promise;
  }

  /** Registers a locally created object URL (e.g. a paste preview) for revocation. */
  track(url: string): string {
    this.created.push(url);
    return url;
  }

  revokeAll(): void {
    this.generation++;
    for (const u of this.created) this.revokeUrl(u);
    this.created.length = 0;
    for (const e of this.entries.values()) if (e.value) this.revokeUrl(e.value.url);
    this.entries.clear();
    this.bytes = 0;
  }

  /** Drops least-recently-used resolved entries (never `keep`) until within budget. */
  private evict(keep: string): void {
    for (const [key, e] of this.entries) {
      if (this.bytes <= this.maxBytes && this.entries.size <= this.maxEntries) return;
      if (key === keep || !e.value) continue;
      this.entries.delete(key);
      this.bytes -= e.value.size;
      this.revokeUrl(e.value.url);
    }
  }
}
