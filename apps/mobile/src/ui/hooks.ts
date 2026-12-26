import { createContext, useContext, useEffect, useState, useSyncExternalStore } from "react";
import type { Services, StartupView } from "../wiring/services";
import type { ConnectionStatus } from "../lib/connection";
import type { ChatState } from "../lib/controller";

export const ServicesContext = createContext<Services | null>(null);

export function useServices(): Services {
  const s = useContext(ServicesContext);
  if (!s) throw new Error("ServicesContext missing");
  return s;
}

export function useChat(): ChatState {
  const { controller } = useServices();
  return useSyncExternalStore(
    (fn) => controller.subscribe(fn),
    () => controller.state,
  );
}

export function useDraftRevision(): number {
  const { controller } = useServices();
  return useSyncExternalStore(
    (fn) => controller.draft.subscribe(fn),
    () => controller.draft.revision,
  );
}

export function useConnection(): ConnectionStatus {
  const { connection } = useServices();
  return useSyncExternalStore(
    (fn) => connection.subscribe(fn),
    () => connection.status,
  );
}

export function useStartup(): StartupView {
  const services = useServices();
  return useSyncExternalStore(
    (fn) => services.subscribeStartup(fn),
    () => services.startupView(),
  );
}

/** Local file URI for a gateway file, fetched with the token into the cache dir; null while loading or on failure. */
export function useCachedFile(load: (() => Promise<string>) | null, key: string): { uri: string | null; failed: boolean } {
  const [state, setState] = useState<{ uri: string | null; failed: boolean }>({ uri: null, failed: false });
  useEffect(() => {
    if (!load) return;
    let live = true;
    setState({ uri: null, failed: false });
    load().then(
      (uri) => live && setState({ uri, failed: false }),
      () => live && setState({ uri: null, failed: true }),
    );
    return () => {
      live = false;
    };
  }, [key]);
  return state;
}
