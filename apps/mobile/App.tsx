import { StatusBar } from "expo-status-bar";
import { useEffect, useState } from "react";
import { ActivityIndicator, AppState, PermissionsAndroid, Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { SafeAreaProvider, useSafeAreaInsets } from "react-native-safe-area-context";
import { createServices, type Services } from "./src/wiring/services";
import { ChatScreen } from "./src/ui/ChatScreen";
import { ConnectionLine } from "./src/ui/ConnectionLine";
import { ServicesContext, useChat, useServices, useStartup } from "./src/ui/hooks";
import { SessionsScreen } from "./src/ui/SessionsScreen";
import { useSharedStyles, themed } from "./src/ui/theme";
import { Toast } from "./src/ui/Toast";
import { TokenScreen } from "./src/ui/TokenScreen";
import { AccountGate, ServerSignIn, type AccountSession } from "./src/ui/AccountGate";
import { BrandHeader } from "./src/ui/Brand";

export default function App() {
  const [iconReady, setIconReady] = useState(false);
  const [showBrand, setShowBrand] = useState(true);
  const styles = useSharedStyles();
  useEffect(() => {
    if (!iconReady) return;
    const timer = setTimeout(() => setShowBrand(false), 1000);
    return () => clearTimeout(timer);
  }, [iconReady]);
  const origin = process.env.EXPO_PUBLIC_MARS_ACCOUNT_ORIGIN;
  return <SafeAreaProvider>{showBrand
    ? <View style={[styles.fill, { alignItems: "center", justifyContent: "center" }]}>
        <BrandHeader onIconLoadEnd={() => setIconReady(true)} />
      </View>
    : Platform.OS !== "web" && (origin || process.env.EXPO_PUBLIC_MARS_SELF_HOSTED === "1")
    ? <ServerSignIn initialOrigin={origin}>{(account,end) => <ChatApp key={JSON.stringify([account.origin, account.username])} account={account} onSignOut={end}/>}</ServerSignIn>
    : origin
    ? <AccountGate origin={origin}>{(account,end) => <ChatApp key={account.username} account={account} onSignOut={end}/>}</AccountGate>
    : <ChatApp/>}</SafeAreaProvider>;
}

function ChatApp({ account, onSignOut }: { account?: AccountSession; onSignOut?: () => void }) {
  const [services] = useState<Services>(() => createServices(account,onSignOut));

  useEffect(() => {
    async function boot() {
      if (Platform.OS === "android" && Platform.Version >= 37) {
        await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.ACCESS_LOCAL_NETWORK);
      }
      await services.boot();
    }
    void boot();
    // Back in the foreground: retry startup, or re-check the path and reopen the stream
    // from the saved cursor. Going to the background never cancels the server-side run.
    const sub = AppState.addEventListener("change", (state) => {
      if (state !== "active") return;
      if (services.startup.phase === "offline") services.startup.retryNow();
      else if (services.startup.phase === "ready") void services.controller.resume();
    });
    return () => { sub.remove(); services.controller.teardown(); };
  }, [services]);

  return (
      <ServicesContext.Provider value={services}>
        <StatusBar style="auto" />
        <Root />
        <Toast />
      </ServicesContext.Provider>
  );
}

function Root() {
  const view = useStartup();
  const services = useServices();
  const chat = useChat();
  switch (view.phase) {
    case "booting":
    case "loading":
      return <Loading />;
    case "signed-out":
      return <TokenScreen />;
    case "offline":
      return <Offline message={view.message} retryAt={view.retryAt} />;
    case "ready":
      return chat.currentId ? (
        <ChatScreen
          onBack={() => {
            services.controller.closeChat();
            void services.controller.refreshSessions();
          }}
        />
      ) : (
        <SessionsScreen onOpen={(id) => void services.controller.selectSession(id)} />
      );
  }
}

function Loading() {
  const s = useSharedStyles();
  const st = useStyles();
  const insets = useSafeAreaInsets();
  return (
    <View style={[s.fill, st.center, { paddingTop: insets.top }]}>
      <ActivityIndicator size="large" />
      <View style={st.bottom}>
        <ConnectionLine />
      </View>
    </View>
  );
}

/** Server unreachable at startup: the token is kept and startup retries with backoff. */
function Offline({ message, retryAt }: { message: string | null; retryAt: number | null }) {
  const s = useSharedStyles();
  const st = useStyles();
  const services = useServices();
  const insets = useSafeAreaInsets();
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, []);
  const secs = retryAt ? Math.max(0, Math.round((retryAt - Date.now()) / 1000)) : null;
  return (
    <View style={[s.fill, { paddingTop: insets.top + 24, paddingBottom: insets.bottom }]}>
      <View style={st.body}>
        <Text style={st.title}>Can't reach the assistant</Text>
        <Text style={st.text}>{message ?? "No server address answered."}</Text>
        {secs !== null ? <Text style={s.muted}>Retrying automatically in {secs} s.</Text> : null}
        <View style={st.row}>
          <Pressable style={s.button} onPress={() => services.startup.retryNow()} accessibilityRole="button">
            <Text style={s.buttonText}>Retry now</Text>
          </Pressable>
          <Pressable style={s.buttonGhost} onPress={() => void services.signOut()} accessibilityRole="button">
            <Text style={s.buttonGhostText}>Sign out</Text>
          </Pressable>
        </View>
      </View>
      <ConnectionLine />
    </View>
  );
}

const useStyles = themed(colors => StyleSheet.create({
  center: { alignItems: "center", justifyContent: "center" },
  bottom: { position: "absolute", left: 0, right: 0, bottom: 0 },
  body: { flex: 1, padding: 20, gap: 12 },
  title: { fontSize: 22, fontWeight: "700", color: colors.text },
  text: { fontSize: 15, color: colors.text },
  row: { flexDirection: "row", gap: 10 },
}));
