import { Api } from "../lib/api";
import { FileCache } from "../lib/artifacts";
import { Startup, type StartupPhase, TokenVault } from "../lib/boot";
import type { AccountSession } from "../ui/AccountGate";
import { accountScope } from "../lib/account-server";
import { Connection } from "../lib/connection";
import { ChatController } from "../lib/controller";
import { ENDPOINTS_KEY, loadEndpoints } from "../lib/endpoints";
import type { KeyValueStore } from "../lib/kv";
import { cacheStore, createAppStore, createTokenVault, defaultEndpoints, fetchImpl, nativeUpload, newKey, newUuid, probeFetch } from "../platform/native";

export interface StartupView {
  phase: StartupPhase | "booting";
  message: string | null;
  retryAt: number | null;
}

/** Everything the screens talk to, created once per app launch. */
export interface Services {
  username?: string;
  vault: TokenVault;
  store: KeyValueStore;
  connection: Connection;
  api: Api;
  controller: ChatController;
  cache: FileCache;
  startup: Startup;
  endpoints(): string[];
  /** The built-in list (the three gateway paths on the phone, the page origin on the web build). */
  defaultEndpoints(): string[];
  setEndpoints(list: string[]): void;
  startupView(): StartupView;
  subscribeStartup(fn: () => void): () => void;
  boot(): Promise<void>;
  signOut(message?: string): Promise<void>;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export function createServices(account?: AccountSession, onSignOut?:()=>void): Services {
  const vault = account ? new TokenVault({
    getItemAsync:async()=>account.token, setItemAsync:async()=>{}, deleteItemAsync:async()=>{},
  }) : createTokenVault();
  const scope = account && accountScope(createAppStore("server-settings"), account.origin, account.username, process.env.EXPO_PUBLIC_MARS_ACCOUNT_ORIGIN, newUuid);
  const store = createAppStore(scope);
  let endpoints = account ? [account.origin] : loadEndpoints(store, defaultEndpoints());
  const connection = new Connection({ endpoints: () => endpoints, fetchImpl: probeFetch, store, sleep, now: Date.now });

  let view: StartupView = { phase: "booting", message: null, retryAt: null };
  const startupListeners = new Set<() => void>();
  const setView = (v: StartupView): void => {
    view = v;
    for (const l of startupListeners) l();
  };

  let startup: Startup;
  const api = new Api({
    endpoints: connection,
    getToken: () => vault.get(),
    // A 401 anywhere is the only automatic path back to the token screen.
    onUnauthorized: () => void signOut("The server did not accept the token. Enter it again."),
    fetchImpl,
  });
  const controller = new ChatController({
    clearSessionCache: (id) => cache.clearSession(id),
    api,
    connection,
    store,
    uuid: newUuid,
    newKey,
    random: Math.random,
    sleep,
    schedule: (fn) => requestAnimationFrame(() => fn()),
    upload: (sid, file, onProgress) => nativeUpload(api, sid, file, onProgress),
  });
  const cache = new FileCache(cacheStore, (p) => api.authorized(p), {
    username: scope,
    onStatus: (s) => api.noteStatus(s),
    onNetworkFailure: (url) => api.reportNetworkFailure(url),
  });
  startup = new Startup({
    vault,
    load: () => controller.load(),
    onPhase: (phase, info) => setView({ phase, message: info.message ?? null, retryAt: info.retryInMs ? Date.now() + info.retryInMs : null }),
    schedule: (fn, ms) => {
      const t = setTimeout(fn, ms);
      return () => clearTimeout(t);
    },
    random: Math.random,
  });

  async function signOut(message?: string): Promise<void> {
    controller.teardown();
    await startup.signOut(message);
    onSignOut?.();
  }

  return {
    username: account?.username,
    vault,
    store,
    connection,
    api,
    controller,
    cache,
    startup,
    endpoints: () => endpoints,
    defaultEndpoints,
    setEndpoints(list) {
      if (account) return;
      endpoints = list;
      store.setItem(ENDPOINTS_KEY, JSON.stringify(list));
      void connection.select().catch(() => {});
    },
    startupView: () => view,
    subscribeStartup(fn) {
      startupListeners.add(fn);
      return () => startupListeners.delete(fn);
    },
    async boot() {
      await vault.load();
      await startup.start();
      if (vault.loadFailed && view.phase === "signed-out") {
        setView({ ...view, message: "The saved token could not be read. Enter it again." });
      }
    },
    signOut,
  };
}
