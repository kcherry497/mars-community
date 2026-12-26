import { useEffect, useRef, useState } from "react";
import { AppState, Platform, Pressable, ScrollView, Switch, Text, TextInput, View } from "react-native";
import * as SecureStore from "expo-secure-store";
import * as LocalAuthentication from "expo-local-authentication";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useSharedStyles } from "./theme";
import { BrandHeader } from "./Brand";
import { QrScanner } from "./TokenScreen";
import { readEnrollmentQr } from "../lib/enrollment-qr";
import { createAppStore } from "../platform/native";
import { serverOrigin } from "../lib/account-server";

export interface AccountSession {
  origin: string;
  username: string;
  token: string;
}
const key = "mars.account.faceid.v1";
const options = {
  requireAuthentication: true,
  keychainService: "mars.account.faceid",
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
  authenticationPrompt: "Unlock your MARS account",
};

export async function accountCall(origin: string, action: string, body: object, token?: string) {
  if (new URL(origin).protocol !== "https:") throw Error("MARS account sign-in requires HTTPS.");
  const r = await fetch(origin + "/v1/account/" + action, {
    method: "POST",
    redirect: "error",
    headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },
    body: JSON.stringify(body),
  });
  const data = await r.json();
  if (!r.ok) throw Error(data.error?.message ?? "MARS could not complete the request.");
  return data;
}

type SignedIn = (s: AccountSession, end: () => void) => React.ReactNode;

export function ServerSignIn({ initialOrigin, children }: { initialOrigin?: string; children: SignedIn }) {
  const s = useSharedStyles();
  const insets = useSafeAreaInsets();
  const [store] = useState(() => createAppStore("server-settings"));
  const [origin, setOrigin] = useState(() => {
    try { return serverOrigin(store.getItem("origin") || initialOrigin || ""); } catch { return ""; }
  });
  const [editing, setEditing] = useState(!origin);
  const [draft, setDraft] = useState(origin);
  const [error, setError] = useState("");
  if (!editing) return <AccountGate key={origin} origin={origin} changeServer={() => {
    setDraft(origin); setError(""); setEditing(true);
  }}>{children}</AccountGate>;
  return <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingHorizontal: 24, paddingTop: insets.top + 24, gap: 12 }}>
    <BrandHeader variant="banner" />
    <Text style={s.headerTitle}>Connect to your MARS server</Text>
    <Text style={s.small}>Use the HTTPS address from your server installer, including the port.</Text>
    <TextInput accessibilityLabel="Server address" style={s.input} keyboardType="url" autoCapitalize="none" autoCorrect={false}
      placeholder="https://server.example:8443" value={draft} onChangeText={setDraft} />
    <Pressable accessibilityRole="button" style={s.button} onPress={() => {
      try {
        const next = serverOrigin(draft);
        store.setItem("origin", next); setOrigin(next); setEditing(false);
      } catch (e) { setError(e instanceof Error ? e.message : "Could not save the server."); }
    }}><Text style={s.buttonText}>Use this server</Text></Pressable>
    {error ? <Text accessibilityLiveRegion="polite" style={s.small}>{error}</Text> : null}
  </ScrollView>;
}

export function AccountGate({
  origin,
  changeServer,
  children,
}: {
  origin: string;
  changeServer?: () => void;
  children: SignedIn;
}) {
  const s = useSharedStyles(),
    insets = useSafeAreaInsets();
  const [session, setSession] = useState<AccountSession | null>(null);
  const [name, setName] = useState(""),
    [password, setPassword] = useState(""),
    [code, setCode] = useState("");
  const [reset, setReset] = useState(false),
    [notice, setNotice] = useState(""),
    [busy, setBusy] = useState(false),
    [biometric, setBiometric] = useState(false);
  const [canUnlock, setCanUnlock] = useState(false);
  const [scanning, setScanning] = useState(false);
  const generation = useRef(0);
  useEffect(() => {
    let mounted = true;
    if (Platform.OS === "ios" && SecureStore.canUseBiometricAuthentication()) {
      void LocalAuthentication.supportedAuthenticationTypesAsync()
        .then((types) => {
          if (mounted) setCanUnlock(types.includes(LocalAuthentication.AuthenticationType.FACIAL_RECOGNITION));
        })
        .catch(() => {});
    }
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "background") {
        generation.current++;
        setSession(null);
        setPassword("");
        setCode("");
        setScanning(false);
      }
    });
    return () => {
      mounted = false;
      generation.current++;
      sub.remove();
    };
  }, []);
  const end = () => {
    if (session) void accountCall(origin, "logout", {}, session.token).catch(() => {});
    if (Platform.OS === "ios") void SecureStore.deleteItemAsync(key, options).catch(() => {});
    setSession(null);
    setPassword("");
    setCode("");
    setNotice("");
  };
  if (session) return children(session, end);
  const run = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setNotice("");
    try {
      await fn();
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "Sign-in unavailable.");
    } finally {
      setBusy(false);
    }
  };
  const signIn = async () => {
    const started = generation.current;
    const result = await accountCall(origin, "login", { username: name, password });
    setPassword("");
    const account = { username: result.username, token: result.token, origin };
    if (Platform.OS === "ios") {
      await SecureStore.deleteItemAsync(key, options);
      if (biometric && canUnlock) await SecureStore.setItemAsync(key, JSON.stringify(account), options);
    }
    if (started === generation.current && AppState.currentState !== "background") setSession(account);
  };
  const unlock = async () => {
    const started = generation.current;
    const raw = await SecureStore.getItemAsync(key, options);
    if (!raw) throw Error("Sign in with your password and enable Face ID first.");
    const account = JSON.parse(raw) as AccountSession;
    if (account.origin !== origin) throw Error("Sign in again for this server.");
    const res = await fetch(origin + "/v1/ready", {
      headers: { authorization: "Bearer " + account.token },
      redirect: "error",
    });
    if (res.status === 401) throw Error("Your session expired. Sign in with your password.");
    if (!res.ok) throw Error("MARS is temporarily unavailable.");
    if (started === generation.current && AppState.currentState !== "background") setSession(account);
  };
  const button = (title: string, action: () => Promise<void>) => (
    <Pressable accessibilityRole="button" disabled={busy} style={title === "Sign in" || title === "Save password" ? s.button : s.buttonGhost} onPress={() => void run(action)}>
      <Text style={title === "Sign in" || title === "Save password" ? s.buttonText : s.buttonGhostText}>{title}</Text>
    </Pressable>
  );
  return (
    <ScrollView
      keyboardShouldPersistTaps="handled"
      style={s.fill}
      contentContainerStyle={{
        paddingHorizontal: 24,
        paddingTop: insets.top + 24,
        paddingBottom: insets.bottom + 24,
        gap: 12,
      }}
    >
      <BrandHeader variant="banner" />
      <Text style={s.headerTitle}>{reset ? "Set or reset password" : "Sign in"}</Text>
      {Platform.OS !== "web" && button("Scan enrollment QR", async () => { setScanning(true); })}
      {scanning && <QrScanner visible onClose={() => setScanning(false)} onCode={(raw) => {
        setScanning(false);
        try {
          const enrollment = readEnrollmentQr(raw, origin);
          setPassword(""); setName(enrollment.username); setCode(enrollment.code); setReset(true);
          setNotice("Code scanned. Choose your new password.");
        } catch (e) { setNotice(e instanceof Error ? e.message : "Invalid enrollment QR."); }
      }} />}
      {changeServer && <Pressable accessibilityRole="button" disabled={busy} onPress={changeServer}>
        <Text style={s.small}>{origin}</Text><Text style={s.buttonGhostText}>Change server</Text>
      </Pressable>}
      <Text style={s.small}>Username</Text>
      <TextInput
        style={s.input}
        accessibilityLabel="Username"
        autoCapitalize="none"
        autoCorrect={false}
        autoComplete="username"
        value={name}
        onChangeText={setName}
      />
      {reset && (
        <>
          {button("Email me a code", async () => {
            await accountCall(origin, "request-code", { username: name });
            setNotice("Check your recovery email for a 15-minute code.");
          })}
          <Text style={s.small}>Enrollment or email code</Text>
          <TextInput
            style={s.input}
            accessibilityLabel="Enrollment or email code"
            secureTextEntry
            autoCapitalize="none"
            autoComplete="one-time-code"
            value={code}
            onChangeText={setCode}
          />
        </>
      )}
      <Text style={s.small}>{reset ? "New password (15 or more characters)" : "Password"}</Text>
      <TextInput
        style={s.input}
        accessibilityLabel="Password"
        secureTextEntry
        autoCapitalize="none"
        autoComplete={reset ? "new-password" : "current-password"}
        value={password}
        onChangeText={setPassword}
      />
      {reset ? (
        button("Save password", async () => {
          await accountCall(origin, "password", { username: name, code, password });
          setPassword("");
          setCode("");
          setReset(false);
          setNotice("Password saved. Sign in.");
        })
      ) : (
        <>
          {canUnlock && (
            <View style={s.row}>
              <Switch value={biometric} onValueChange={setBiometric} />
              <Text style={s.small}> Enable Face ID on this iPhone</Text>
            </View>
          )}
          {button("Sign in", signIn)}
          {canUnlock && button("Unlock with Face ID", unlock)}
        </>
      )}
      {button(reset ? "Back to sign in" : "Set or reset password", async () => {
        setReset(!reset);
        setCode("");
        setPassword("");
      })}
      {notice ? (
        <Text accessibilityLiveRegion="polite" style={s.small}>
          {notice}
        </Text>
      ) : null}
    </ScrollView>
  );
}
