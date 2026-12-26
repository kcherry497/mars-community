import { useState } from "react";
import { Image, Modal, Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { plainError } from "../lib/errors";
import { saveToPhotos, shareFile } from "../platform/native";
import type { ImageOpen } from "./MessageView";

/** Full-screen image with Save to Photos and Share. The image is already a local cached file. */
export function ImageViewer({ image, onClose, onNotice }: { image: ImageOpen | null; onClose(): void; onNotice(text: string): void }) {
  const insets = useSafeAreaInsets();
  const [busy, setBusy] = useState(false);
  if (!image) return null;
  const act = (fn: () => Promise<string | void>) => {
    setBusy(true);
    fn()
      .then((msg) => msg && onNotice(msg))
      .catch((err) => onNotice(plainError(err)))
      .finally(() => setBusy(false));
  };
  return (
    <Modal visible animationType="fade" onRequestClose={onClose} supportedOrientations={["portrait", "landscape"]}>
      <View style={[st.root, { paddingTop: insets.top, paddingBottom: insets.bottom }]}>
        <Image source={{ uri: image.uri }} style={st.image} resizeMode="contain" accessibilityLabel={image.name} />
        <View style={st.bar}>
          <Pressable onPress={onClose} style={st.btn} accessibilityRole="button">
            <Text style={st.btnText}>Close</Text>
          </Pressable>
          <Pressable
            disabled={busy}
            style={st.btn}
            accessibilityRole="button"
            onPress={() =>
              act(async () =>
                (await saveToPhotos(image.uri)) === "saved" ? (Platform.OS === "web" ? "Downloaded." : "Saved to Photos.") : "Allow photo access in the device settings for MARS.",
              )
            }
          >
            <Text style={st.btnText}>Save to Photos</Text>
          </Pressable>
          <Pressable disabled={busy} style={st.btn} accessibilityRole="button" onPress={() => act(() => shareFile(image.uri, image.mime))}>
            <Text style={st.btnText}>Share</Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

const st = StyleSheet.create({
  root: { flex: 1, backgroundColor: "#000" },
  image: { flex: 1, width: "100%" },
  bar: { flexDirection: "row", justifyContent: "space-around", paddingVertical: 12 },
  btn: { paddingHorizontal: 14, paddingVertical: 10 },
  btnText: { color: "#fff", fontSize: 16, fontWeight: "600" },
});
