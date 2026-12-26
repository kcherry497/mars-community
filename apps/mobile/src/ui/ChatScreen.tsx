import { useCallback, useEffect, useMemo, useState } from "react";
import { Alert, BackHandler, FlatList, KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { RenameChat } from "./RenameChat";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { modelKey } from "../lib/controller";
import type { TMessage } from "../lib/transcript";
import { Composer } from "./Composer";
import { ConnectionLine } from "./ConnectionLine";
import { useChat, useServices } from "./hooks";
import { ImageViewer } from "./ImageViewer";
import { MessageView, PendingBubble, type ImageOpen } from "./MessageView";
import { useSharedStyles, themed } from "./theme";

export function ChatScreen({ onBack }: { onBack(): void }) {
  const s = useSharedStyles();
  const st = useStyles();
  const { controller } = useServices();
  const chat = useChat();
  const insets = useSafeAreaInsets();
  const [image, setImage] = useState<ImageOpen | null>(null);
  const [picker, setPicker] = useState(false);
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    if (Platform.OS !== "android") return;
    const back = BackHandler.addEventListener("hardwareBackPress", () => { onBack(); return true; });
    return () => back.remove();
  }, [onBack]);
  const phase = controller.phase();
  const sessionId = chat.currentId ?? "";
  // Inverted list: newest at the bottom, stays pinned while a reply streams.
  const data = useMemo(() => [...chat.transcript.messages].reverse(), [chat.transcript.messages]);
  const modelName = chat.models.find((m) => chat.model && modelKey(m) === modelKey(chat.model))?.name ?? "Model";
  const toast = useCallback((t: string) => controller.toast(t), [controller]);

  const rename = () => {
    if (Platform.OS === "android") { setEditing(true); return; }
    if (Platform.OS !== "ios" || !chat.currentId) return;
    const id = chat.currentId;
    Alert.prompt("Rename chat", undefined, (t) => void controller.rename(id, t), "plain-text", chat.title);
  };

  return (
    <View style={[s.fill, { paddingTop: insets.top }]}>
      <View style={s.header}>
        <Pressable onPress={onBack} hitSlop={8} accessibilityRole="button" accessibilityLabel="Back to chats">
          <Text style={s.link}>‹ Chats</Text>
        </Pressable>
        <Pressable style={st.titleBox} onPress={rename} accessibilityRole="button" accessibilityHint="Rename this chat">
          <Text style={s.headerTitle} numberOfLines={1}>
            {chat.title || "Untitled"}
          </Text>
        </Pressable>
        <Pressable onPress={() => setPicker(true)} style={st.modelBtn} accessibilityRole="button" accessibilityLabel={`Model: ${modelName}`}>
          <Text style={st.modelText} numberOfLines={1}>
            {modelName} ▾
          </Text>
        </Pressable>
      </View>
      <ConnectionLine compact />
      {editing && <RenameChat title={chat.title} close={() => setEditing(false)} save={(value) => void controller.rename(sessionId, value)} />}
      {phase.phase !== "idle" ? (
        <Pressable onPress={() => phase.sentence && toast(phase.sentence)} style={[st.phase, phaseStyle(phase.phase, st)]} accessibilityLabel={phase.sentence ?? phase.label}>
          <Text style={st.phaseLabel}>{phase.label}</Text>
          {phase.sentence ? (
            <Text style={st.phaseSentence} numberOfLines={3}>
              {phase.sentence}
            </Text>
          ) : null}
        </Pressable>
      ) : null}
      <KeyboardAvoidingView style={s.fill} behavior={Platform.OS === "ios" ? "padding" : undefined}>
        <FlatList<TMessage>
          inverted
          data={data}
          keyExtractor={(m) => m.id}
          renderItem={({ item }) => <MessageView message={item} sessionId={sessionId} localPreviews={chat.localPreviews} onOpenImage={setImage} onError={toast} />}
          keyboardDismissMode="interactive"
          // Inverted: the header renders at the bottom, under the newest message.
          ListHeaderComponent={
            chat.pending ? (
              <PendingBubble
                pending={chat.pending}
                sending={chat.inflight > 0}
                canRetry={controller.sendAction().enabled}
                localPreviews={chat.localPreviews}
                onRetry={() => void controller.send()}
              />
            ) : undefined
          }
          ListEmptyComponent={chat.pending ? undefined : <Text style={st.empty}>Type a message, paste an image, or attach a file.</Text>}
        />
        <View style={{ paddingBottom: insets.bottom }}>
          <Composer />
        </View>
      </KeyboardAvoidingView>
      <ImageViewer image={image} onClose={() => setImage(null)} onNotice={toast} />
      <Modal visible={picker} transparent animationType="slide" onRequestClose={() => setPicker(false)}>
        <Pressable style={st.scrim} onPress={() => setPicker(false)} />
        <View style={[st.sheet, { paddingBottom: insets.bottom + 8 }]}>
          <Text style={st.sheetTitle}>Model for this chat</Text>
          <ScrollView>{chat.models.map((m) => {
            const selected = chat.model !== null && modelKey(m) === modelKey(chat.model);
            return (
              <Pressable
                key={modelKey(m)}
                style={st.option}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                onPress={() => {
                  setPicker(false);
                  void controller.setModel({ providerID: m.providerID, modelID: m.modelID });
                }}
              >
                <Text style={[st.optionText, selected ? st.optionSelected : null]}>
                  {selected ? "✓ " : ""}
                  {m.name}
                </Text>
                <Text style={s.small}>{m.vision ? "Chat · Image input" : "Chat"}</Text>
              </Pressable>
            );
          })}</ScrollView>
        </View>
      </Modal>
    </View>
  );
}

function phaseStyle(p: string, st: ReturnType<typeof useStyles>) {
  if (p === "failed" || p === "interrupted" || p === "uncertain") return st.phaseBad;
  if (p === "recovering" || p === "connecting" || p === "stopping") return st.phaseWarn;
  if (p === "completed") return st.phaseOk;
  return st.phaseBusy;
}

const useStyles = themed(colors => StyleSheet.create({
  titleBox: { flex: 1 },
  modelBtn: { maxWidth: "42%", paddingHorizontal: 10, paddingVertical: 8, borderRadius: 16, backgroundColor: colors.panel },
  modelText: { fontSize: 12, color: colors.text },
  phase: { alignSelf: "flex-start", marginHorizontal: 16, marginTop: 6, paddingHorizontal: 12, paddingVertical: 5, borderRadius: 12 },
  phaseLabel: { fontSize: 13, fontWeight: "600", color: colors.text },
  phaseSentence: { fontSize: 12, color: colors.text },
  phaseBusy: { backgroundColor: colors.busyBg },
  phaseWarn: { backgroundColor: colors.warnBg },
  phaseBad: { backgroundColor: colors.badBg },
  phaseOk: { backgroundColor: colors.okBg },
  empty: { textAlign: "center", color: colors.muted, padding: 24, transform: [{ scaleY: -1 }] },
  scrim: { flex: 1, backgroundColor: "rgba(0,0,0,0.3)" },
  sheet: { maxHeight: "80%", backgroundColor: colors.bg, padding: 12, borderTopLeftRadius: 14, borderTopRightRadius: 14 },
  sheetTitle: { fontSize: 15, fontWeight: "600", marginBottom: 8, color: colors.text },
  option: { gap: 3, paddingVertical: 10 },
  optionText: { fontSize: 16, color: colors.text },
  optionSelected: { fontWeight: "700", color: colors.accent },
}));
