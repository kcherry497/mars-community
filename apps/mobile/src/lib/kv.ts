// Small synchronous key-value store for non-secret app state (last good endpoint,
// unacknowledged sends, Local Network proof). The token never goes here: it lives
// in the iOS Keychain (expo-secure-store).

export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export class MemoryStore implements KeyValueStore {
  readonly map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
}

/** Synchronous text file access (expo-file-system File.textSync/write on the phone, fs in tests). */
export interface TextFile {
  exists(): boolean;
  read(): string;
  write(text: string): void;
}

/**
 * A KeyValueStore persisted as one JSON file. Every write goes to disk before
 * setItem returns, so a record saved before a network call survives an app kill.
 * A corrupt or unreadable file starts empty instead of crashing the app.
 */
export class JsonFileStore implements KeyValueStore {
  private readonly data: Record<string, string>;

  constructor(private readonly file: TextFile) {
    this.data = JsonFileStore.load(file);
  }

  private static load(file: TextFile): Record<string, string> {
    try {
      if (!file.exists()) return {};
      const parsed: unknown = JSON.parse(file.read());
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed)) if (typeof v === "string") out[k] = v;
      return out;
    } catch {
      return {};
    }
  }

  getItem(key: string): string | null {
    return has(this.data, key) ? (this.data[key] ?? null) : null;
  }

  setItem(key: string, value: string): void {
    this.data[key] = value;
    this.flush();
  }

  removeItem(key: string): void {
    if (!has(this.data, key)) return;
    delete this.data[key];
    this.flush();
  }

  private flush(): void {
    this.file.write(JSON.stringify(this.data));
  }
}

/** File operations inside one folder (expo-file-system on the phone, a Map in tests). */
export interface FileOps {
  exists(name: string): boolean;
  read(name: string): string;
  /** Not atomic: an app kill in the middle can leave the file cut short. */
  write(name: string, text: string): void;
  remove(name: string): void;
  /** `to` must not exist. */
  rename(from: string, to: string): void;
}

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * A TextFile that an app kill can never leave half written: each write goes to
 * `<name>.tmp` first, then replaces `<name>` (remove + rename, which is what
 * expo-file-system offers). Reads take `<name>` and fall back to a complete
 * `<name>.tmp` (a kill between the remove and the rename), so a torn write loses
 * at most that one write, never the unsent messages saved before it.
 */
export function atomicTextFile(ops: FileOps, name: string): TextFile {
  const tmp = `${name}.tmp`;
  const valid = (n: string): boolean => ops.exists(n) && isJson(ops.read(n));
  return {
    exists: () => ops.exists(name) || ops.exists(tmp),
    read: () => (valid(name) ? ops.read(name) : valid(tmp) ? ops.read(tmp) : ""),
    write: (text) => {
      // A kill last time between remove and rename left the only good copy in tmp: keep it.
      if (!ops.exists(name) && valid(tmp)) ops.rename(tmp, name);
      ops.write(tmp, text);
      if (ops.exists(name)) ops.remove(name);
      ops.rename(tmp, name);
    },
  };
}

/** The app-state store: one JSON file, replaced atomically on every change. */
export function createJsonFileStore(ops: FileOps, name: string): JsonFileStore {
  return new JsonFileStore(atomicTextFile(ops, name));
}

function has(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}
