import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Animated, PanResponder, Platform, StyleSheet, Text, View } from "react-native";
import { themed } from "./theme";

/** Claim horizontal drags only. Taps, long presses and vertical scrolling stay with the list. */
export function SessionSwipe({ children, onArchive, onDelete }: { children: ReactNode; onArchive(): void; onDelete(): void }) {
  const st = useStyles();
  const [offset] = useState(() => new Animated.Value(0));
  const actions = useRef({ onArchive, onDelete });
  useLayoutEffect(() => { actions.current = { onArchive, onDelete }; }, [onArchive, onDelete]);
  const [responder] = useState(() => {
    const reset = () => Animated.timing(offset, { toValue: 0, duration: 140, useNativeDriver: Platform.OS !== "web" }).start();
    return PanResponder.create({
      onMoveShouldSetPanResponderCapture: (_, g) => g.numberActiveTouches === 1 && Math.abs(g.dx) > 12 && Math.abs(g.dx) > 1.5 * Math.abs(g.dy),
      onPanResponderGrant: () => offset.stopAnimation(),
      onPanResponderMove: (_, g) => offset.setValue(Math.max(-90, Math.min(90, g.dx))),
      onPanResponderRelease: (_, g) => {
        reset();
        if (Math.abs(g.dx) < 68 || Math.abs(g.dx) <= 1.5 * Math.abs(g.dy)) return;
        if (g.dx < 0) actions.current.onDelete();
        else actions.current.onArchive();
      },
      onPanResponderTerminate: reset,
    });
  });
  return <View style={st.clip} {...responder.panHandlers}>
    <View style={st.actions} pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants" aria-hidden>
      <View style={st.archive}><Text style={st.archiveText}>Archive</Text></View>
      <View style={st.remove}><Text style={st.deleteText}>Delete</Text></View>
    </View>
    <Animated.View style={{ transform: [{ translateX: offset }] }}>{children}</Animated.View>
  </View>;
}

const useStyles = themed(c => StyleSheet.create({
  clip: { overflow: "hidden", borderRadius: 16, ...(Platform.OS === "web" ? { touchAction: "pan-y" } : {}) },
  actions: { position: "absolute", left: 0, right: 0, top: 0, bottom: 0, flexDirection: "row" },
  archive: { flex: 1, justifyContent: "center", paddingLeft: 14, backgroundColor: c.panel },
  remove: { flex: 1, alignItems: "flex-end", justifyContent: "center", paddingRight: 14, backgroundColor: c.badBg },
  archiveText: { color: c.text, fontWeight: "600" },
  deleteText: { color: c.danger, fontWeight: "600" },
}));
