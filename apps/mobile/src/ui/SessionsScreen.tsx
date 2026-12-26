import type { Session } from "@ia/shared";
import { useState } from "react";
import { ActionSheetIOS, Alert, FlatList, Platform, Pressable, RefreshControl, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ConnectionLine } from "./ConnectionLine";
import { BrandHeader } from "./Brand";
import { useChat, useServices } from "./hooks";
import { SettingsSheet } from "./SettingsSheet";
import { RenameChat } from "./RenameChat";
import { SessionSwipe } from "./SessionSwipe";
import { useSharedStyles, themed } from "./theme";

function when(ms: number): string {
  const d = new Date(ms);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return d.toLocaleDateString();
}

/** Newest first, new chat, rename, archive, pull to refresh. */
export function SessionsScreen({ onOpen }: { onOpen(id: string): void }) {
  const s = useSharedStyles();
  const st = useStyles();
  const { controller } = useServices();
  const chat = useChat();
  const insets = useSafeAreaInsets();
  const [settings, setSettings] = useState(false);
  const [editing, setEditing] = useState<Session | null>(null);

  const newChat = async () => {
    const id = await controller.newChat();
    if (id) onOpen(id);
  };

  const confirmDelete = (item: Session) => {
    const message = "Permanently delete this chat, its messages, uploads and generated files? Copies saved to Photos or elsewhere are kept.";
    const erase = () => void controller.archive(item.id, true);
    if (Platform.OS === "web") {
      if (window.confirm(message)) erase();
    } else Alert.alert(item.title || "Untitled", message, [
      { text: "Cancel", style: "cancel" }, { text: "Delete", style: "destructive", onPress: erase },
    ]);
  };

  const confirmArchive = (item: Session) => {
    const title = item.title || "Untitled";
    if (Platform.OS === "web") {
      if (window.confirm(`Archive “${title}”?`)) void controller.archive(item.id);
    } else Alert.alert("Archive chat?", title, [
        { text: "Cancel", style: "cancel" },
        { text: "Archive", onPress: () => void controller.archive(item.id) },
      ]);
  };

  const actions = (item: Session) => {
    const rename = () => Alert.prompt("Rename chat", undefined, (t) => void controller.rename(item.id, t), "plain-text", item.title);
    const archive = () => confirmArchive(item);
    if (Platform.OS === "ios") {
      ActionSheetIOS.showActionSheetWithOptions({ options: ["Rename", "Archive", "Cancel"], destructiveButtonIndex: 1, cancelButtonIndex: 2, title: item.title || "Untitled" }, (i) => {
        if (i === 0) rename();
        if (i === 1) archive();
      });
    } else if (Platform.OS === "android") {
      Alert.alert(item.title || "Chat", undefined, [
        { text: "Cancel", style: "cancel" }, { text: "Rename", onPress: () => setEditing(item) }, { text: "Archive", onPress: archive },
      ]);
    } else archive();
  };

  return (
    <View style={[s.fill, { paddingTop: insets.top }]}>
      <FlatList
        contentContainerStyle={st.list}
        ListHeaderComponent={<View style={st.heading}>
          <BrandHeader variant="banner" />
          <View style={st.bar}>
            <Text accessibilityRole="header" style={st.headingText}>Chats</Text>
            <Pressable onPress={() => setSettings(true)} style={st.settings} accessibilityRole="button"><Text style={s.buttonGhostText}>Settings</Text></Pressable>
            <Pressable onPress={() => void newChat()} style={s.button} accessibilityRole="button"><Text style={s.buttonText}>New chat</Text></Pressable>
          </View>
        </View>}
        data={chat.sessions}
        keyExtractor={(x) => x.id}
        refreshControl={<RefreshControl refreshing={chat.refreshing} onRefresh={() => void controller.refreshSessions()} />}
        renderItem={({ item }) => (
          <SessionSwipe onDelete={() => confirmDelete(item)} onArchive={() => confirmArchive(item)}>
          <Pressable
            style={({pressed}) => [st.item, pressed && st.pressed]}
            onPress={() => onOpen(item.id)}
            onLongPress={() => actions(item)}
            accessibilityRole="button"
            accessibilityHint="Long press to rename or archive"
          >
            <View style={st.itemBody}>
              <Text style={st.title} numberOfLines={1}>
                {item.title || "Untitled"}
              </Text>
              <Text style={s.small}>
                {when(item.updatedAt)}
                {item.activeRunId ? " · replying…" : ""}
              </Text>
            </View>
            <Pressable accessibilityRole="button" accessibilityLabel={`Delete chat ${item.title || "Untitled"}`} onPress={(e) => { e.stopPropagation(); confirmDelete(item); }} style={{ padding: 8 }}>
              <Text style={s.error}>Delete</Text>
            </Pressable>
            <Pressable onPress={() => actions(item)} hitSlop={10} accessibilityLabel={`Options for ${item.title || "Untitled"}`}>
              <Text style={st.more}>⋯</Text>
            </Pressable>
          </Pressable>
          </SessionSwipe>
        )}
        ListEmptyComponent={<Text style={st.empty}>No chats yet. Tap New chat.</Text>}
      />
      <View style={{ paddingBottom: insets.bottom }}>
        <ConnectionLine />
      </View>
      <SettingsSheet visible={settings} onClose={() => setSettings(false)} />
      {editing && <RenameChat title={editing.title} close={() => setEditing(null)} save={(value) => void controller.rename(editing.id, value)} />}
    </View>
  );
}

const useStyles = themed(colors => StyleSheet.create({
  list: { padding: 16, gap: 8 },
  heading: { gap: 20, marginBottom: 6 },
  bar: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 },
  headingText: { flexGrow: 1, fontSize: 29, fontWeight: "700", letterSpacing: -1, color: colors.text },
  settings: { paddingHorizontal: 10, paddingVertical: 12 },
  item: { flexDirection: "row", alignItems: "center", paddingHorizontal: 16, paddingVertical: 15, borderRadius: 16, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border, backgroundColor: colors.surface },
  pressed: { backgroundColor: colors.panel },
  itemBody: { flex: 1, gap: 5 },
  title: { fontSize: 16, fontWeight: "600", color: colors.text },
  more: { fontSize: 20, color: colors.muted, paddingHorizontal: 6 },
  empty: { textAlign: "center", color: colors.muted, padding: 32 },
}));
