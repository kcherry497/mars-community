import { CameraView, useCameraPermissions } from "expo-camera";
import * as Clipboard from "expo-clipboard";
import { useRef, useState } from "react";
import { ActivityIndicator, KeyboardAvoidingView, Modal, Platform, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { parseTokenInput } from "../lib/token";
import { BrandHeader } from "./Brand";
import { ConnectionLine } from "./ConnectionLine";
import { useServices, useStartup } from "./hooks";
import { useSharedStyles, useColors, themed } from "./theme";

/** First run / signed out: type, paste or scan the token. It goes to the Keychain only. */
export function TokenScreen() {
  const s = useSharedStyles();
  const colors = useColors();
  const st = useStyles();
  const services = useServices();
  const view = useStartup();
  const insets = useSafeAreaInsets();
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [scanning, setScanning] = useState(false);

  const submit = async (raw: string) => {
    const token = parseTokenInput(raw);
    if (!token) {
      setError("That does not look like a token. Paste the value after “token:” from `ia-token create`.");
      return;
    }
    setError(null);
    setBusy(true);
    setValue("");
    try {
      await services.startup.signIn(token);
    } catch {
      setError("The token could not be saved on this device. Try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <KeyboardAvoidingView style={[s.fill, { paddingTop: insets.top + 24, paddingBottom: insets.bottom }]} behavior={Platform.OS === "ios" ? "padding" : undefined}>
      <View style={st.body}>
        <BrandHeader />
        <Text style={st.text}>Enter your MARS device token, or scan its QR code.</Text>
        {view.message ? <Text style={s.error}>{view.message}</Text> : null}
        <TextInput
          style={s.input}
          value={value}
          onChangeText={setValue}
          placeholder="Token"
          placeholderTextColor={colors.muted}
          autoCapitalize="none"
          autoCorrect={false}
          secureTextEntry
          textContentType="password"
          onSubmitEditing={() => void submit(value)}
          accessibilityLabel="Token"
        />
        {error ? <Text style={s.error}>{error}</Text> : null}
        <View style={st.row}>
          <Pressable style={[s.button, st.grow]} onPress={() => void submit(value)} disabled={busy} accessibilityRole="button">
            {busy ? <ActivityIndicator color={colors.accentText} /> : <Text style={s.buttonText}>Sign in</Text>}
          </Pressable>
          <Pressable style={s.buttonGhost} onPress={() => void Clipboard.getStringAsync().then((t) => submit(t))} accessibilityRole="button">
            <Text style={s.buttonGhostText}>Paste</Text>
          </Pressable>
          <Pressable style={s.buttonGhost} onPress={() => setScanning(true)} accessibilityRole="button">
            <Text style={s.buttonGhostText}>Scan QR</Text>
          </Pressable>
        </View>
      </View>
      <ConnectionLine />
      <QrScanner
        visible={scanning}
        onClose={() => setScanning(false)}
        onCode={(code) => {
          setScanning(false);
          void submit(code);
        }}
      />
    </KeyboardAvoidingView>
  );
}

export function QrScanner({ visible, onClose, onCode }: { visible: boolean; onClose(): void; onCode(code: string): void }) {
  const s = useSharedStyles();
  const st = useStyles();
  const [perm, requestPerm] = useCameraPermissions();
  const done = useRef(false);
  const insets = useSafeAreaInsets();
  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose} onShow={() => {
        done.current = false;
      }}>
      <View style={[st.scanRoot, { paddingTop: insets.top, paddingBottom: insets.bottom }]}>
        {perm?.granted ? (
          <CameraView
            style={st.camera}
            facing="back"
            barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
            onBarcodeScanned={(r) => {
              if (done.current) return;
              done.current = true;
              onCode(r.data);
            }}
          />
        ) : (
          <View style={st.permBox}>
            <Text style={st.permText}>Allow camera access to scan your MARS QR code.</Text>
            <Pressable style={s.button} onPress={() => void requestPerm()} accessibilityRole="button">
              <Text style={s.buttonText}>Allow camera</Text>
            </Pressable>
          </View>
        )}
        <Pressable onPress={onClose} style={st.close} accessibilityRole="button">
          <Text style={st.closeText}>Cancel</Text>
        </Pressable>
      </View>
    </Modal>
  );
}

const useStyles = themed(colors => StyleSheet.create({
  body: { flex: 1, padding: 20, gap: 14 },
  text: { fontSize: 15, color: colors.text, lineHeight: 21 },
  row: { flexDirection: "row", gap: 8 },
  grow: { flex: 1 },
  scanRoot: { flex: 1, backgroundColor: "#000" },
  camera: { flex: 1 },
  permBox: { flex: 1, alignItems: "center", justifyContent: "center", gap: 16, padding: 24 },
  permText: { color: "#fff", fontSize: 16, textAlign: "center" },
  close: { padding: 16, alignItems: "center" },
  closeText: { color: "#fff", fontSize: 17, fontWeight: "600" },
}));
