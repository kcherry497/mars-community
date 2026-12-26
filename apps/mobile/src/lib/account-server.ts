import type { KeyValueStore } from "./kv";

export function serverOrigin(input: string): string {
  const value = input.trim();
  const invalid = () => new Error("Enter the server’s HTTPS address, including its port if needed.");
  if (!/^https:\/\//i.test(value) || /[\\\s?#@]/.test(value)) throw invalid();
  let url: URL;
  try { url = new URL(value); } catch { throw invalid(); }
  if (url.pathname !== "/" || url.username || url.password) throw invalid();
  return url.origin;
}

// Preserve existing drafts for the original server. A different server gets
// its own local files even when its account names and session IDs match.
export function accountScope(store: KeyValueStore, origin: string, username: string, original: string | undefined, uuid: () => string) {
  if (original && origin === serverOrigin(original)) return username;
  const key = "mars.scope." + JSON.stringify([origin, username]);
  let scope = store.getItem(key);
  if (!scope) {
    scope = "server." + uuid();
    store.setItem(key, scope);
  }
  return scope;
}
