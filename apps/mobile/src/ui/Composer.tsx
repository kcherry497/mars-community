import { ActivityIndicator, Image, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { formatBytes } from "../lib/composer";
import { plainError } from "../lib/errors";
import { pickDocuments, pickPhotos, readClipboard, stageText, takePhoto } from "../platform/native";
import { useChat, useDraftRevision, useServices } from "./hooks";
import { useColors, themed } from "./theme";

/** Text, paste (text or image), photo library, camera, files; chips with thumbnails, retry and remove; Send / Stop. */
export function Composer() {
  const colors = useColors();
  const st = useStyles();
  const { controller } = useServices();
  useDraftRevision();
  const chat = useChat();
  const draft = controller.draft;
  const active = controller.runActive();
  // Send, or Retry while an unsent message waits (enabled even with an empty draft).
  const action = controller.sendAction();

  const guard = (fn: () => Promise<void>) => () => void fn().catch((err) => controller.toast(plainError(err)));

  const paste = guard(async () => {
    const r = await readClipboard();
    if (r.kind === "image") draft.addFiles([r.file]);
    else if (r.kind === "text") draft.pasteText(r.text, stageText);
    else controller.toast("The clipboard is empty.");
  });
  const photos = guard(async () => draft.addFiles(await pickPhotos()));
  const camera = guard(async () => {
    const r = await takePhoto();
    if (r === "denied") controller.toast("Allow camera access in the device settings for MARS.");
    else draft.addFiles(r);
  });
  const files = guard(async () => draft.addFiles(await pickDocuments()));

  return (
    <View style={st.root}>
      {draft.chips.length > 0 ? (
        <ScrollView horizontal style={st.chips} contentContainerStyle={st.chipsRow} keyboardShouldPersistTaps="handled">
          {draft.chips.map((c) => (
            <View key={c.key} style={[st.chip, c.state === "error" ? st.chipError : null]}>
              {c.file.mime.startsWith("image/") ? <Image source={{ uri: c.file.uri }} style={st.chipThumb} /> : <Text style={st.chipIcon}>📎</Text>}
              <View style={st.chipBody}>
                <Text style={st.chipName} numberOfLines={1}>
                  {c.file.name}
                </Text>
                <Text style={st.chipStatus} numberOfLines={1}>
                  {c.state === "uploading" ? `${Math.round(c.progress * 100)}%` : c.state === "error" ? (c.error ?? "failed") : formatBytes(c.file.size ?? 0)}
                </Text>
              </View>
              {c.state === "error" ? (
                <Pressable onPress={() => draft.retry(c.key)} hitSlop={8} accessibilityLabel={`Retry upload of ${c.file.name}`}>
                  <Text style={st.chipAction}>Retry</Text>
                </Pressable>
              ) : null}
              <Pressable onPress={() => draft.remove(c.key)} hitSlop={8} accessibilityLabel={`Remove ${c.file.name}`}>
                <Text style={st.chipRemove}>×</Text>
              </Pressable>
            </View>
          ))}
        </ScrollView>
      ) : null}
      <View style={st.tools}>
        <ToolButton label="Paste" onPress={paste} />
        <ToolButton label="Photos" onPress={photos} />
        <ToolButton label="Camera" onPress={camera} />
        <ToolButton label="Files" onPress={files} />
      </View>
      <View style={st.inputRow}>
        <TextInput
          style={st.input}
          value={draft.text}
          onChangeText={(t) => draft.setText(t)}
          placeholder="Message"
          placeholderTextColor={colors.muted}
          multiline
          accessibilityLabel="Message"
        />
        {active ? (
          <Pressable style={[st.send, st.stop]} onPress={() => void controller.stop()} accessibilityRole="button" accessibilityLabel="Stop the reply">
            <Text style={st.sendText}>Stop</Text>
          </Pressable>
        ) : (
          <Pressable
            style={[st.send, !action.enabled ? st.sendDisabled : null]}
            disabled={!action.enabled}
            onPress={() => void controller.send()}
            accessibilityRole="button"
            accessibilityLabel={action.label === "Retry" ? "Retry the unsent message" : "Send"}
          >
            {chat.inflight > 0 ? <ActivityIndicator color={colors.accentText} /> : <Text style={st.sendText}>{action.label}</Text>}
          </Pressable>
        )}
      </View>
    </View>
  );
}

function ToolButton({ label, onPress }: { label: string; onPress(): void }) {
  const st = useStyles();
  return (
    <Pressable onPress={onPress} style={st.tool} accessibilityRole="button" hitSlop={4}>
      <Text style={st.toolText}>{label}</Text>
    </Pressable>
  );
}

const useStyles = themed(colors => StyleSheet.create({
  root: { marginHorizontal: 10, marginVertical: 6, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border, borderRadius: 22, backgroundColor: colors.surface, padding: 6 },
  chips: { maxHeight: 72 },
  chipsRow: { paddingHorizontal: 8, paddingTop: 8, gap: 8 },
  chip: { flexDirection: "row", alignItems: "center", gap: 6, padding: 6, borderRadius: 8, backgroundColor: colors.panel, maxWidth: 240 },
  chipError: { backgroundColor: colors.badBg },
  chipThumb: { width: 44, height: 44, borderRadius: 6 },
  chipIcon: { fontSize: 22, width: 30, textAlign: "center" },
  chipBody: { flexShrink: 1 },
  chipName: { fontSize: 13, color: colors.text },
  chipStatus: { fontSize: 11, color: colors.muted },
  chipAction: { color: colors.accent, fontWeight: "600" },
  chipRemove: { fontSize: 20, color: colors.muted, paddingHorizontal: 4 },
  tools: { flexDirection: "row", flexWrap: "wrap", gap: 6, paddingHorizontal: 6, paddingTop: 5 },
  tool: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 14, backgroundColor: colors.panel },
  toolText: { fontSize: 13, color: colors.text },
  inputRow: { flexDirection: "row", alignItems: "flex-end", gap: 8, paddingHorizontal: 8, paddingTop: 6 },
  input: { flex: 1, maxHeight: 140, minHeight: 44, paddingHorizontal: 5, paddingVertical: 10, fontSize: 16, color: colors.text },
  send: { height: 40, minWidth: 64, borderRadius: 20, backgroundColor: colors.accent, alignItems: "center", justifyContent: "center", paddingHorizontal: 14 },
  sendDisabled: { opacity: 0.4 },
  stop: { backgroundColor: colors.danger },
  sendText: { color: colors.accentText, fontWeight: "700", fontSize: 15 },
}));
