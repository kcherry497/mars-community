// Thin adapters from the pure modules in src/lib to Expo's native modules.
// No decisions live here: naming, validation, parsing and error mapping are in src/lib.
import { fetch as expoFetch } from "expo/fetch";
import * as Clipboard from "expo-clipboard";
import * as Crypto from "expo-crypto";
import * as DocumentPicker from "expo-document-picker";
import { Directory, File, Paths, UploadType } from "expo-file-system";
import * as ImagePicker from "expo-image-picker";
import * as MediaLibrary from "expo-media-library";
import * as SecureStore from "expo-secure-store";
import * as Sharing from "expo-sharing";
import type { UploadResponse } from "@ia/shared";
import type { Api, FetchImpl } from "../lib/api";
import type { CacheStore } from "../lib/artifacts";
import { utiFor } from "../lib/artifacts";
import { TokenVault } from "../lib/boot";
import { DOCUMENT_PICKER_TYPES, mimeForFile, nameWithExt, safeFileName, type LocalFile } from "../lib/composer";
import { ApiHttpError } from "../lib/errors";
import { DEFAULT_ENDPOINTS, type ProbeFetch } from "../lib/endpoints";
import { localId, uuidV4 } from "../lib/ids";
import { createJsonFileStore, type JsonFileStore } from "../lib/kv";
import { PASTE_JPEG_QUALITY, readClipboardImage, type ClipboardImageSource } from "../lib/paste";
import { parseUploadResult, planUpload } from "../lib/upload";

// ---------- Randomness ----------

const fill = (bytes: Uint8Array): Uint8Array => Crypto.getRandomValues(bytes);
export const newUuid = (): string => uuidV4(fill);
export const newKey = (): string => localId(fill);

// ---------- Network: expo/fetch streams response bodies (RN's legacy fetch does not) ----------

export const fetchImpl: FetchImpl = (url, init) => expoFetch(url, init as Parameters<typeof expoFetch>[1]) as unknown as ReturnType<FetchImpl>;
export const probeFetch: ProbeFetch = (url, init) => expoFetch(url, init);

/** Tailscale MagicDNS, Tailscale IP, home LAN (docs/IOS_REQUIREMENTS.md). */
export function defaultEndpoints(): string[] {
  return [...DEFAULT_ENDPOINTS];
}

// ---------- Storage ----------

/** Keychain, readable after first unlock (background reconnects), never synced to other devices. */
const KEYCHAIN = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY };

export function createTokenVault(): TokenVault {
  return new TokenVault({
    getItemAsync: (k) => SecureStore.getItemAsync(k, KEYCHAIN),
    setItemAsync: (k, v) => SecureStore.setItemAsync(k, v, KEYCHAIN),
    deleteItemAsync: (k) => SecureStore.deleteItemAsync(k, KEYCHAIN),
  });
}

/**
 * Non-secret app state (last good endpoint, unsent messages) in Documents/app-state.json.
 * expo-file-system writes in place (FileSystemFile.swift: atomically: false), so every
 * change is written to app-state.json.tmp and then moved over the real file (kv.ts).
 */
export function createAppStore(username?:string): JsonFileStore {
  const at = (name: string): File => new File(Paths.document, name);
  return createJsonFileStore(
    {
      exists: (name) => at(name).exists,
      read: (name) => at(name).textSync(),
      write: (name, text) => at(name).writeSync(text),
      remove: (name) => at(name).delete(),
      rename: (from, to) => at(from).rename(to),
    },
    username ? "app-state."+safeFileName(username)+".json" : "app-state.json",
  );
}

// ---------- Artifact cache (Caches/ia-files/...) ----------

function cacheDir(segments: string[]): Directory {
  return new Directory(Paths.cache, "ia-files", ...segments.slice(0, -1));
}

export const cacheStore: CacheStore = {
  removeSession(segment, stagedSession = segment) {
    const dir = new Directory(Paths.cache, "ia-files", segment);
    if (dir.exists) dir.delete();
    const staged = stagedBySession.get(stagedSession);
    for (const path of staged ?? []) {
      const file = new File(path);
      if (file.exists) file.delete();
    }
    stagedBySession.delete(stagedSession);
    stagingRoot(); // Reclaim abandoned temporary uploads from older app launches.
  },
  lookup(segments) {
    const f = new File(cacheDir(segments), segments[segments.length - 1]!);
    return f.exists && f.size > 0 ? f.uri : null;
  },
  async download(target, segments) {
    const dir = cacheDir(segments);
    dir.create({ intermediates: true, idempotent: true });
    const dest = new File(dir, segments[segments.length - 1]!);
    // The Authorization header goes in the request headers; the URL never carries the token.
    const out = await File.downloadFileAsync(target.url, dest, { headers: target.headers, idempotent: true });
    return out.uri;
  },
};

// ---------- Staging files for upload (the multipart filename is the staged file's name) ----------

const stagedBySession = new Map<string, Set<string>>();
let stagingInitialized = false;
function stagingRoot(): Directory {
  const root = new Directory(Paths.cache, "ia-staging");
  // Draft files and previews live only in memory. Persisted retries use server attachment IDs.
  if (!stagingInitialized) {
    if (root.exists) root.delete();
    stagingInitialized = true;
  }
  return root;
}

function stagingFile(name: string): File {
  const dir = new Directory(stagingRoot(), newKey());
  dir.create({ intermediates: true, idempotent: true });
  return new File(dir, safeFileName(name));
}

export function stageBytes(bytes: Uint8Array, name: string, mime: string): LocalFile {
  const f = stagingFile(name);
  f.writeSync(bytes);
  return { uri: f.uri, name: f.name, mime, size: bytes.byteLength };
}

export function stageText(text: string, name: string): LocalFile {
  const f = stagingFile(name);
  f.writeSync(text);
  return { uri: f.uri, name: f.name, mime: "text/plain", size: f.size };
}

/** Copies a picked file so its name (and extension) is what the server will see. */
function stageCopy(uri: string, name: string, mime: string, size: number | null): LocalFile {
  const src = new File(uri);
  const dest = stagingFile(nameWithExt(name, mime));
  src.copySync(dest);
  return { uri: dest.uri, name: dest.name, mime, size: size ?? dest.size };
}

/** Multipart upload (field "file") with progress, streamed from disk by the native uploader. */
export async function nativeUpload(api: Api, sessionId: string, file: LocalFile, onProgress: (fraction: number) => void): Promise<UploadResponse> {
  if (file.uri.startsWith(stagingRoot().uri.replace(/\/$/, "") + "/")) {
    const paths = stagedBySession.get(sessionId) ?? new Set<string>();
    paths.add(file.uri);
    stagedBySession.set(sessionId, paths);
  }
  const plan = planUpload(await api.uploadTarget(sessionId), file);
  let result: { status: number; body: string };
  try {
    result = await new File(file.uri).upload(plan.url, {
      uploadType: UploadType.MULTIPART,
      fieldName: plan.fieldName,
      mimeType: plan.mimeType,
      headers: plan.headers,
      sessionType: "foreground",
      onProgress: (p) => {
        if (p.totalBytes > 0) onProgress(Math.min(1, p.bytesSent / p.totalBytes));
      },
    });
  } catch (err) {
    api.reportNetworkFailure(plan.url);
    throw new ApiHttpError(0, "network", err instanceof Error ? err.message : "Upload failed: network error");
  }
  api.noteStatus(result.status);
  return parseUploadResult(result.status, result.body);
}

// ---------- Composer sources ----------

export type PasteResult = { kind: "image"; file: LocalFile } | { kind: "text"; text: string } | { kind: "empty" };

const clipboardImages: ClipboardImageSource = {
  async getImage(format) {
    const img = await Clipboard.getImageAsync(format === "jpeg" ? { format, jpegQuality: PASTE_JPEG_QUALITY } : { format });
    return img ? { data: img.data, size: img.size } : null;
  },
};

/** Paste button: an image on the clipboard wins (JPEG, or PNG when small: lib/paste.ts); otherwise its text. */
export async function readClipboard(): Promise<PasteResult> {
  if (await Clipboard.hasImageAsync()) {
    const img = await readClipboardImage(clipboardImages);
    if (img) return { kind: "image", file: stageBytes(img.bytes, img.name, img.mime) };
  }
  const text = await Clipboard.getStringAsync();
  return text ? { kind: "text", text } : { kind: "empty" };
}

function fromImageAssets(assets: ImagePicker.ImagePickerAsset[]): LocalFile[] {
  return assets.map((a) => {
    const name = a.fileName || a.uri.split("/").pop() || "photo.jpg";
    const mime = mimeForFile(name, a.mimeType);
    return stageCopy(a.uri, name, mime, a.fileSize ?? null);
  });
}

export async function pickPhotos(): Promise<LocalFile[]> {
  const res = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ["images"], allowsMultipleSelection: true, selectionLimit: 10, quality: 1 });
  return res.canceled ? [] : fromImageAssets(res.assets);
}

export async function takePhoto(): Promise<LocalFile[] | "denied"> {
  const perm = await ImagePicker.requestCameraPermissionsAsync();
  if (!perm.granted) return "denied";
  const res = await ImagePicker.launchCameraAsync({ mediaTypes: ["images"], quality: 0.9 });
  return res.canceled ? [] : fromImageAssets(res.assets);
}

export async function pickDocuments(): Promise<LocalFile[]> {
  const res = await DocumentPicker.getDocumentAsync({ type: DOCUMENT_PICKER_TYPES, multiple: true, copyToCacheDirectory: true });
  if (res.canceled) return [];
  return res.assets.map((a) => stageCopy(a.uri, a.name, mimeForFile(a.name, a.mimeType), a.size ?? null));
}

// ---------- Outputs: Photos, QuickLook, share sheet ----------

export async function saveToPhotos(localUri: string): Promise<"saved" | "denied"> {
  const perm = await MediaLibrary.requestPermissionsAsync(true); // add-only: NSPhotoLibraryAddUsageDescription
  if (!perm.granted) return "denied";
  await MediaLibrary.Asset.create(localUri);
  return "saved";
}

/** Share sheet (also "Save to Files"). */
export async function shareFile(localUri: string, mime: string): Promise<void> {
  const uti = utiFor(mime);
  await Sharing.shareAsync(localUri, { mimeType: mime, ...(uti ? { UTI: uti } : {}) });
}

/** Native viewer (QuickLook on iOS) with its own share/save button; falls back to the share sheet. */
export async function openInViewer(localUri: string, mime: string, title: string): Promise<void> {
  const f = new File(localUri);
  if (await f.canPreview({ mimeType: mime }).catch(() => false)) {
    await f.preview({ title, mimeType: mime });
    return;
  }
  await shareFile(localUri, mime);
}
