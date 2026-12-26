import { useState } from "react";
import { Modal, Pressable, Text, TextInput, View } from "react-native";
import { useSharedStyles, useColors } from "./theme";

export function RenameChat({ title, save, close }: { title: string; save(value: string): void; close(): void }) {
  const s = useSharedStyles();
  const colors = useColors();
  const [value, setValue] = useState(title);
  const submit = () => {
    if (value.trim()) { save(value.trim()); close(); }
  };
  return <Modal visible transparent animationType="fade" onRequestClose={close}>
    <View style={{ flex: 1, justifyContent: "center", padding: 24, backgroundColor: "#0009" }}>
      <View style={{ padding: 20, backgroundColor: colors.bg, gap: 12 }}>
        <Text style={s.headerTitle}>Rename chat</Text>
        <TextInput accessibilityLabel="Chat title" autoFocus selectTextOnFocus style={s.input} value={value} onChangeText={setValue} onSubmitEditing={submit}/>
        <Pressable accessibilityRole="button" style={s.button} disabled={!value.trim()} onPress={submit}><Text style={s.buttonText}>Save</Text></Pressable>
        <Pressable accessibilityRole="button" onPress={close}><Text style={s.link}>Cancel</Text></Pressable>
      </View>
    </View>
  </Modal>;
}
