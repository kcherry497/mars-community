import { StyleSheet, useColorScheme } from "react-native";

const light = {
  bg: "#FAF8F5",
  surface: "#FFFFFF",
  panel: "#F0ECE7",
  border: "#DCD5CF",
  text: "#231F24",
  muted: "#695F61",
  accent: "#A64021",
  accentText: "#ffffff",
  userBubble: "#F8DECB",
  danger: "#c62828",
  warn: "#9a6700",
  ok: "#1a7f37",
  codeBg: "#f6f8fa",
  busyBg: "#eef4ff", warnBg: "#fff8c5", badBg: "#ffebe9", okBg: "#dafbe1",
};

type Palette = typeof light;
const dark: Palette = {
  bg: "#10121C", surface: "#191C29", panel: "#242735", border: "#3B3D4B", text: "#F8F2EB", muted: "#BBB3B3",
  accent: "#FFAA7D", accentText: "#331C17", userBubble: "#493028", danger: "#ff928d",
  warn: "#ffd67c", ok: "#7adf9e", codeBg: "#202831",
  busyBg: "#23354b", warnBg: "#3b321f", badBg: "#402729", okBg: "#203b2b",
};

export function useColors() {
  return useColorScheme() === "dark" ? dark : light;
}

// Build both sheets once. Each mounted consumer follows system appearance changes.
export function themed<T>(create: (colors: Palette) => T) {
  const sheets = { light: create(light), dark: create(dark) };
  return function useStyles() {
    return useColorScheme() === "dark" ? sheets.dark : sheets.light;
  };
}

export const useSharedStyles = themed(colors => StyleSheet.create({
  fill: { flex: 1, backgroundColor: colors.bg },
  row: { flexDirection: "row", alignItems: "center" },
  header: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: colors.surface,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
    gap: 8,
  },
  headerTitle: { flex: 1, fontSize: 17, fontWeight: "600", color: colors.text },
  link: { color: colors.accent, fontSize: 16 },
  muted: { color: colors.muted, fontSize: 13 },
  small: { fontSize: 12, color: colors.muted },
  button: { backgroundColor: colors.accent, paddingHorizontal: 16, paddingVertical: 12, borderRadius: 16, alignItems: "center" },
  buttonText: { color: colors.accentText, fontWeight: "600", fontSize: 15 },
  buttonGhost: { paddingHorizontal: 10, paddingVertical: 8, borderRadius: 8, borderWidth: 1, borderColor: colors.border, alignItems: "center" },
  buttonGhostText: { color: colors.text, fontSize: 14 },
  input: { borderWidth: 1, borderColor: colors.border, borderRadius: 14, padding: 13, fontSize: 16, color: colors.text, backgroundColor: colors.surface },
  error: { color: colors.danger, fontSize: 14 },
}));
