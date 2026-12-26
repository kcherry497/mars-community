import { Image, StyleSheet, Text, View } from "react-native";
import logo from "../../assets/logo.png";
import { APP_NAME, APP_SUBTITLE, APP_VERSION } from "../lib/brand";
import { themed } from "./theme";

/**
 * The app icon with the name and subtitle. `large` heads the sign-in screen; `compact`
 * is the "About" row in Settings and also shows the version.
 */
export function BrandHeader({ variant = "large", onIconLoadEnd }: { variant?: "large" | "compact" | "banner"; onIconLoadEnd?: () => void }) {
  const st = useStyles();
  if (variant === "banner") return (
    <View style={st.banner}>
      <Image source={logo} style={st.planet} accessibilityLabel={`${APP_NAME} icon`} />
      <View style={st.bannerText}>
        <Text accessibilityRole="header" style={st.wordmark}>{APP_NAME}</Text>
        <Text style={st.caption}>{APP_SUBTITLE}</Text>
      </View>
    </View>
  );
  const compact = variant === "compact";
  const size = compact ? 56 : 96;
  return (
    <View style={compact ? st.rowCompact : st.column}>
      {/* iOS rounds the home-screen icon itself; inside the app the same curve is drawn here (22 % of the side). */}
      <Image source={logo} onLoadEnd={onIconLoadEnd} style={{ width: size, height: size, borderRadius: size * 0.22 }} accessibilityLabel={`${APP_NAME} icon`} />
      <View style={compact ? st.textCompact : st.textLarge}>
        <Text style={compact ? st.nameCompact : st.name} accessibilityRole="header">
          {APP_NAME}
        </Text>
        <Text style={compact ? st.subtitleCompact : st.subtitle}>{APP_SUBTITLE}</Text>
        {compact ? <Text style={st.version}>Version {APP_VERSION}</Text> : null}
      </View>
    </View>
  );
}

const useStyles = themed(colors => StyleSheet.create({
  banner: { backgroundColor: "#00041F", borderRadius: 22, minHeight: 132, overflow: "hidden", justifyContent: "center" },
  planet: { position: "absolute", width: 168, height: 168, right: -12, bottom: -48 },
  bannerText: { marginLeft: 22, marginRight: 118, paddingVertical: 22, alignSelf: "flex-start" },
  wordmark: { color: "#FFF6EB", fontSize: 34, fontWeight: "800", letterSpacing: 4 },
  caption: { color: "#F6BA98", fontSize: 13, fontWeight: "500", marginTop: 3 },
  column: { alignItems: "center", gap: 12, paddingVertical: 8 },
  rowCompact: { flexDirection: "row", alignItems: "center", gap: 12 },
  textLarge: { alignItems: "center", gap: 2 },
  textCompact: { flex: 1, gap: 1 },
  name: { fontSize: 30, fontWeight: "700", letterSpacing: 2, color: colors.text },
  nameCompact: { fontSize: 18, fontWeight: "700", letterSpacing: 1, color: colors.text },
  subtitle: { fontSize: 15, color: colors.muted },
  subtitleCompact: { fontSize: 14, color: colors.muted },
  version: { fontSize: 12, color: colors.muted },
}));
