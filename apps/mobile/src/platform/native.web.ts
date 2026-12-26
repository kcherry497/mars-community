// Browser versions of the adapters in native.ts. Metro picks this file over
// native.ts when bundling for web (`expo export --platform web`), so the web export
// is the same app with browser storage, fetch uploads and blob: URLs:
//
//   - token: sessionStorage (gone when the tab closes; never in a URL)
//   - app state (endpoints, unsent messages): localStorage, same atomic JSON store
//   - uploads: Api.uploadForm (multipart through fetch, field "file")
//   - artifacts and inputs: fetched WITH the Authorization header into blob: URLs
//   - pickers: <input type=file>; paste: the async Clipboard API
//
// The gateway sends no CORS headers, so the page must come from the gateway's own
// origin: scripts/serve-web.ts serves dist/ and forwards /v1/* to the gateway, and
// the endpoint list defaults to the page's origin. No decisions live here either.
import type { UploadResponse } from "@ia/shared";
import type { Api, FetchImpl } from "../lib/api";
import type { CacheStore } from "../lib/artifacts";
import { TokenVault } from "../lib/boot";
import { DOCUMENT_PICKER_TYPES, extForMime, mimeForFile, pasteFileName, safeFileName, type LocalFile } from "../lib/composer";
import type { ProbeFetch } from "../lib/endpoints";
import { localId, uuidV4 } from "../lib/ids";
import { createJsonFileStore, type JsonFileStore } from "../lib/kv";
import { UPLOAD_FIELD } from "../lib/upload";
import type * as Native from "./native";

// ---------- Randomness ----------

const fill = (bytes: Uint8Array): Uint8Array => crypto.getRandomValues(bytes);
export const newUuid = (): string => uuidV4(fill);
export const newKey = (): string => localId(fill);

// ---------- Network: browser fetch streams response bodies ----------

export const fetchImpl: FetchImpl = (url, init) => fetch(url, init) as unknown as ReturnType<FetchImpl>;
export const probeFetch: ProbeFetch = (url, init) => fetch(url, init);

/** The page's own origin: the gateway, or serve-web.ts forwarding to it (no CORS needed). */
export function defaultEndpoints(): string[] {
  return [window.location.origin];
}

// ---------- Storage ----------

export function createTokenVault(): TokenVault {
  return new TokenVault({
    getItemAsync: async (k) => sessionStorage.getItem(k),
    setItemAsync: async (k, v) => sessionStorage.setItem(k, v),
    deleteItemAsync: async (k) => sessionStorage.removeItem(k),
  });
}

const FILE_PREFIX = "ia.file.";

export function createAppStore(username?:string): JsonFileStore {
  const key = (name: string): string => FILE_PREFIX + name;
  return createJsonFileStore(
    {
      exists: (name) => localStorage.getItem(key(name)) !== null,
      read: (name) => localStorage.getItem(key(name)) ?? "",
      write: (name, text) => localStorage.setItem(key(name), text),
      remove: (name) => localStorage.removeItem(key(name)),
      rename: (from, to) => {
        localStorage.setItem(key(to), localStorage.getItem(key(from)) ?? "");
        localStorage.removeItem(key(from));
      },
    },
    username ? "app-state."+safeFileName(username)+".json" : "app-state.json",
  );
}

// ---------- Artifact cache: blob: URLs for this page's lifetime ----------

const cached = new Map<string, string>();

export const cacheStore: CacheStore = {
  removeSession(segment, stagedSession = segment) {
    for (const uri of stagedBySession.get(stagedSession) ?? []) {
      URL.revokeObjectURL(uri);
      staged.delete(uri);
    }
    stagedBySession.delete(stagedSession);
    for (const [key, url] of cached) if (key.startsWith(segment + "/")) {
      URL.revokeObjectURL(url);
      cached.delete(key);
    }
  },
  lookup(segments) {
    return cached.get(segments.join("/")) ?? null;
  },
  async download(target, segments) {
    // The Authorization header goes in the request headers; the URL never carries the token.
    const res = await fetch(target.url, { headers: target.headers });
    if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
    const url = URL.createObjectURL(await res.blob());
    cached.set(segments.join("/"), url);
    return url;
  },
};

// ---------- Staged files: blob: URL → Blob ----------

const staged = new Map<string, Blob>();
const stagedBySession = new Map<string, Set<string>>();

function stageBlob(blob: Blob, name: string, mime: string): LocalFile {
  const uri = URL.createObjectURL(blob);
  staged.set(uri, blob);
  return { uri, name: safeFileName(name), mime, size: blob.size };
}

export function stageBytes(bytes: Uint8Array, name: string, mime: string): LocalFile {
  return stageBlob(new Blob([bytes.slice()], { type: mime }), name, mime);
}

export function stageText(text: string, name: string): LocalFile {
  return stageBlob(new Blob([text], { type: "text/plain" }), name, "text/plain");
}

/** Multipart upload (field "file") through fetch; browsers give no upload progress for fetch. */
export async function nativeUpload(api: Api, sessionId: string, file: LocalFile, onProgress: (fraction: number) => void): Promise<UploadResponse> {
  if (staged.has(file.uri)) {
    const paths = stagedBySession.get(sessionId) ?? new Set<string>();
    paths.add(file.uri);
    stagedBySession.set(sessionId, paths);
  }
  const blob = staged.get(file.uri) ?? (await (await fetch(file.uri)).blob());
  const form = new FormData();
  form.append(UPLOAD_FIELD, blob, file.name);
  const res = await api.uploadForm(sessionId, form);
  onProgress(1);
  return res;
}

// ---------- Composer sources ----------

export type PasteResult = Native.PasteResult;

/** Paste button: an image on the clipboard wins; otherwise its text (the browser may ask for permission). */
export async function readClipboard(): Promise<PasteResult> {
  const clip = navigator.clipboard;
  if (clip?.read) {
    try {
      for (const item of await clip.read()) {
        const type = item.types.find((t) => t.startsWith("image/"));
        if (type) return { kind: "image", file: stageBlob(await item.getType(type), pasteFileName(extForMime(type)), type) };
      }
    } catch {
      // permission refused or no image support: fall back to text
    }
  }
  const text = clip?.readText ? await clip.readText().catch(() => "") : "";
  return text ? { kind: "text", text } : { kind: "empty" };
}

function chooseFiles(accept: string, multiple: boolean, capture?: string): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = accept;
    input.multiple = multiple;
    if (capture) input.setAttribute("capture", capture);
    input.style.display = "none";
    const done = (files: File[]): void => {
      input.remove();
      resolve(files);
    };
    input.addEventListener("change", () => done(Array.from(input.files ?? [])), { once: true });
    input.addEventListener("cancel", () => done([]), { once: true });
    document.body.appendChild(input);
    input.click();
  });
}

const fromFile = (f: File): LocalFile => stageBlob(f, f.name, mimeForFile(f.name, f.type));

export async function pickPhotos(): Promise<LocalFile[]> {
  return (await chooseFiles("image/*", true)).map(fromFile);
}

export async function takePhoto(): Promise<LocalFile[] | "denied"> {
  return (await chooseFiles("image/*", false, "environment")).map(fromFile);
}

export async function pickDocuments(): Promise<LocalFile[]> {
  return (await chooseFiles(DOCUMENT_PICKER_TYPES.join(","), true)).map(fromFile);
}

// ---------- Outputs: download, Web Share, new tab ----------

function download(uri: string, name: string): void {
  const a = document.createElement("a");
  a.href = uri;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/** Browsers have no photo library: the image is downloaded instead. */
export async function saveToPhotos(localUri: string): Promise<"saved" | "denied"> {
  download(localUri, "image");
  return "saved";
}

/** Web Share with the file where the browser supports it, else a download. */
export async function shareFile(localUri: string, mime: string): Promise<void> {
  const blob = staged.get(localUri) ?? (await (await fetch(localUri)).blob());
  const file = new File([blob], `file.${extForMime(mime)}`, { type: mime });
  if (navigator.canShare?.({ files: [file] })) {
    await navigator.share({ files: [file] });
    return;
  }
  download(localUri, file.name);
}

export async function openInViewer(localUri: string, _mime: string, _title: string): Promise<void> {
  window.open(localUri, "_blank", "noopener");
}

// Compile-time check that this file offers everything native.ts does, with the same types.
const surface: typeof Native = {
  newUuid,
  newKey,
  fetchImpl,
  probeFetch,
  defaultEndpoints,
  createTokenVault,
  createAppStore,
  cacheStore,
  stageBytes,
  stageText,
  nativeUpload,
  readClipboard,
  pickPhotos,
  takePhoto,
  pickDocuments,
  saveToPhotos,
  shareFile,
  openInViewer,
};
void surface;
