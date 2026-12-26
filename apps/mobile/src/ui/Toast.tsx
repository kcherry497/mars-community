import { useEffect } from "react";
import { Pressable, StyleSheet, Text } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useChat, useServices } from "./hooks";

/** Short notices from the controller; tap to dismiss, gone after 6 s. */
export function Toast() {
  const { controller } = useServices();
  const { toast } = useChat();
  const insets = useSafeAreaInsets();
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => controller.dismissToast(toast.id), 6000);
    return () => clearTimeout(t);
  }, [toast, controller]);
  if (!toast) return null;
  return (
    <Pressable style={[st.toast, { bottom: insets.bottom + 120 }]} onPress={() => controller.dismissToast(toast.id)} accessibilityRole="alert" accessibilityLiveRegion="polite">
      <Text style={st.text}>{toast.text}</Text>
    </Pressable>
  );
}

const st = StyleSheet.create({
  toast: { position: "absolute", left: 16, right: 16, backgroundColor: "rgba(30,30,30,0.92)", borderRadius: 10, padding: 12 },
  text: { color: "#fff", fontSize: 14, lineHeight: 19 },
});
