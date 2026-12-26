import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { connectionLine } from "../lib/connection";
import { LOCAL_NETWORK_HINT } from "../lib/endpoints";
import { useConnection, useServices } from "./hooks";
import { useColors, themed } from "./theme";

/** Which path is in use (Tailscale or home Wi-Fi), the last error in plain words, and the Local Network help when needed. */
export function ConnectionLine({ compact = false }: { compact?: boolean }) {
  const colors = useColors();
  const st = useStyles();
  const status = useConnection();
  const { connection } = useServices();
  const line = connectionLine(status);
  const dot = status.state === "connected" ? colors.ok : status.state === "connecting" ? colors.warn : colors.danger;
  return (
    <Pressable onPress={() => void connection.select().catch(() => {})} accessibilityRole="button" accessibilityHint="Tries the server addresses again">
      <View style={st.root}>
        <View style={st.row}>
          <View style={[st.dot, { backgroundColor: dot }]} />
          <Text style={st.primary} numberOfLines={1}>
            {line.primary}
          </Text>
        </View>
        {line.secondary && !compact ? (
          <Text style={st.secondary} numberOfLines={3}>
            {line.secondary}
          </Text>
        ) : null}
        {status.localNetworkHint ? <Text style={st.hint}>{Platform.OS === "android"
          ? "Check home Wi-Fi or Tailscale. If Android asked for local network access, allow it in MARS app permissions."
          : LOCAL_NETWORK_HINT}</Text> : null}
      </View>
    </Pressable>
  );
}

const useStyles = themed(colors => StyleSheet.create({
  root: { paddingHorizontal: 12, paddingVertical: 6, backgroundColor: colors.panel, gap: 2 },
  row: { flexDirection: "row", alignItems: "center", gap: 6 },
  dot: { width: 8, height: 8, borderRadius: 4 },
  primary: { fontSize: 12, color: colors.text, flex: 1 },
  secondary: { fontSize: 11, color: colors.muted },
  hint: { fontSize: 12, color: colors.warn },
}));
