import { useState } from "react";
import { Alert, Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { parseEndpointList } from "../lib/endpoints";
import { maskToken } from "../lib/token";
import { BrandHeader } from "./Brand";
import { ConnectionLine } from "./ConnectionLine";
import { useChat, useServices } from "./hooks";
import { modelKey } from "../lib/controller";
import { useSharedStyles, useColors, themed } from "./theme";

/** Server addresses (tried in order), connection status, sign out, and the About row (name, subtitle, version). */
export function SettingsSheet({ visible, onClose }: { visible: boolean; onClose(): void }) {
  const s = useSharedStyles();
  const colors = useColors();
  const st = useStyles();
  const services = useServices();
  const chat = useChat();
  const [savingModel, setSavingModel] = useState(false);
  const insets = useSafeAreaInsets();
  const [text, setText] = useState(services.endpoints().join("\n"));
  const [error, setError] = useState<string | null>(null);
  const token = services.vault.get();

  const save = () => {
    const { endpoints, invalid } = parseEndpointList(text);
    if (invalid.length) return setError(`Not an http(s) address: ${invalid.join(", ")}`);
    if (!endpoints.length) return setError("Enter at least one address.");
    setError(null);
    services.setEndpoints(endpoints);
    setText(endpoints.join("\n"));
  };

  return (
    <Modal visible={visible} animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose} onShow={() => setText(services.endpoints().join("\n"))}>
      <View style={[s.fill, { paddingBottom: insets.bottom }]}>
        <View style={s.header}>
          <Text style={s.headerTitle}>Settings</Text>
          <Pressable onPress={onClose} hitSlop={8} accessibilityRole="button">
            <Text style={s.link}>Done</Text>
          </Pressable>
        </View>
        <ConnectionLine />
        <ScrollView contentContainerStyle={st.body} keyboardShouldPersistTaps="handled">
          {services.username ? <Text style={st.label}>Signed in as {services.username}</Text> : <><Text style={st.label}>Server addresses, tried in order (the last one that worked is tried first):</Text>
          <TextInput style={[s.input, st.list]} value={text} onChangeText={setText} multiline autoCapitalize="none" autoCorrect={false} keyboardType="url" />
          {error ? <Text style={s.error}>{error}</Text> : null}
          <View style={st.row}>
            <Pressable style={s.button} onPress={save} accessibilityRole="button">
              <Text style={s.buttonText}>Save addresses</Text>
            </Pressable>
            <Pressable style={s.buttonGhost} onPress={() => setText(services.defaultEndpoints().join("\n"))} accessibilityRole="button">
              <Text style={s.buttonGhostText}>Defaults</Text>
            </Pressable>
          </View>
          <Text style={st.label}>Device token: {token ? maskToken(token) : "none"}</Text></>}
          {chat.defaultModel !== undefined && <View style={st.models}>
            <Text style={st.label}>Default model for new chats</Text>
            {chat.models.map(m => {
              const selected = !!chat.defaultModel && modelKey(m) === modelKey(chat.defaultModel);
              return <Pressable key={modelKey(m)} accessibilityRole="radio" accessibilityState={{ checked: selected }}
                disabled={savingModel} style={s.buttonGhost} onPress={async () => {
                  setSavingModel(true);
                  try { await services.controller.setDefaultModel({ providerID: m.providerID, modelID: m.modelID }); }
                  catch { Alert.alert("Could not save default model", "Check your connection and try again."); }
                  finally { setSavingModel(false); }
                }}>
                <Text style={s.buttonGhostText}>{selected ? "✓ " : ""}{m.name}</Text>
                <Text style={s.small}>{m.vision ? "Chat · Image input" : "Chat"}</Text>
              </Pressable>;
            })}
          </View>}
          <Pressable
            style={[s.buttonGhost, st.signOut]}
            accessibilityRole="button"
            onPress={() =>
              Alert.alert("Sign out?", "You will need to sign in again to see your chats.", [
                { text: "Cancel", style: "cancel" },
                {
                  text: "Sign out",
                  style: "destructive",
                  onPress: () => {
                    onClose();
                    void services.signOut();
                  },
                },
              ])
            }
          >
            <Text style={[s.buttonGhostText, { color: colors.danger }]}>Sign out</Text>
          </Pressable>
          <View style={st.about}>
            <Text style={st.aboutLabel}>About</Text>
            <BrandHeader variant="compact" />
          </View>
        </ScrollView>
      </View>
    </Modal>
  );
}

const useStyles = themed(colors => StyleSheet.create({
  body: { padding: 16, gap: 10 },
  label: { fontSize: 14, color: colors.text },
  list: { minHeight: 100, fontFamily: "Menlo", fontSize: 13 },
  row: { flexDirection: "row", gap: 10 },
  models: { gap: 6 },
  signOut: { marginTop: 16, borderColor: colors.danger },
  about: { marginTop: 24, paddingTop: 16, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border, gap: 10 },
  aboutLabel: { fontSize: 13, fontWeight: "600", color: colors.muted, textTransform: "uppercase" },
}));
