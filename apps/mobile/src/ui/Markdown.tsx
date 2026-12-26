import { memo, useMemo } from "react";
import { Linking, ScrollView, StyleSheet, Text, View } from "react-native";
import { parseMarkdown, type MdBlock, type MdInline } from "../lib/markdown";
import { themed } from "./theme";

// Renders the display tree from lib/markdown with native Text/View only.
// There is no HTML path: raw HTML arrives here as plain text.

function Inline({ nodes }: { nodes: MdInline[] }) {
  const st = useStyles();
  return (
    <>
      {nodes.map((n, i) => {
        switch (n.t) {
          case "text":
            return n.text;
          case "br":
            return "\n";
          case "code":
            return (
              <Text key={i} style={st.codeSpan}>
                {n.text}
              </Text>
            );
          case "strong":
            return (
              <Text key={i} style={st.strong}>
                <Inline nodes={n.children} />
              </Text>
            );
          case "em":
            return (
              <Text key={i} style={st.em}>
                <Inline nodes={n.children} />
              </Text>
            );
          case "del":
            return (
              <Text key={i} style={st.del}>
                <Inline nodes={n.children} />
              </Text>
            );
          case "link": {
            const href = n.href;
            if (!href) return <Inline key={i} nodes={n.children} />;
            return (
              <Text key={i} style={st.link} accessibilityRole="link" onPress={() => void Linking.openURL(href)}>
                <Inline nodes={n.children} />
              </Text>
            );
          }
        }
      })}
    </>
  );
}

function Block({ b }: { b: MdBlock }) {
  const st = useStyles();
  switch (b.t) {
    case "paragraph":
      return (
        <Text style={st.p} selectable>
          <Inline nodes={b.children} />
        </Text>
      );
    case "heading":
      return (
        <Text style={[st.p, st.h, b.level <= 2 ? st.h1 : null]} selectable accessibilityRole="header">
          <Inline nodes={b.children} />
        </Text>
      );
    case "code":
      return (
        <ScrollView horizontal style={st.codeBlock}>
          <Text style={st.codeText} selectable>
            {b.text}
          </Text>
        </ScrollView>
      );
    case "quote":
      return (
        <View style={st.quote}>
          {b.children.map((c, i) => (
            <Block key={i} b={c} />
          ))}
        </View>
      );
    case "list":
      return (
        <View style={st.list}>
          {b.items.map((it, i) => (
            <View key={i} style={st.li}>
              <Text style={st.bullet}>{it.checked === null ? (b.ordered ? `${b.start + i}.` : "•") : it.checked ? "☑" : "☐"}</Text>
              <View style={st.liBody}>
                {it.children.map((c, j) => (
                  <Block key={j} b={c} />
                ))}
              </View>
            </View>
          ))}
        </View>
      );
    case "table":
      return (
        <ScrollView horizontal style={st.tableWrap}>
          <View>
            {[b.header, ...b.rows].map((row, r) => (
              <View key={r} style={[st.tr, r === 0 ? st.th : null]}>
                {row.map((cell, c) => (
                  <Text key={c} style={[st.td, r === 0 ? st.strong : null]} selectable>
                    <Inline nodes={cell} />
                  </Text>
                ))}
              </View>
            ))}
          </View>
        </ScrollView>
      );
    case "hr":
      return <View style={st.hr} />;
  }
}

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  const blocks = useMemo(() => parseMarkdown(text), [text]);
  return (
    <View>
      {blocks.map((b, i) => (
        <Block key={i} b={b} />
      ))}
    </View>
  );
});

const mono = "Menlo";
const useStyles = themed(colors => StyleSheet.create({
  p: { fontSize: 16, lineHeight: 22, color: colors.text, marginVertical: 3 },
  h: { fontWeight: "700", fontSize: 17, marginTop: 8 },
  h1: { fontSize: 19 },
  strong: { fontWeight: "700" },
  em: { fontStyle: "italic" },
  del: { textDecorationLine: "line-through" },
  link: { color: colors.accent, textDecorationLine: "underline" },
  codeSpan: { fontFamily: mono, fontSize: 14, backgroundColor: colors.codeBg },
  codeBlock: { backgroundColor: colors.codeBg, borderRadius: 6, padding: 10, marginVertical: 6 },
  codeText: { fontFamily: mono, fontSize: 13, color: colors.text },
  quote: { borderLeftWidth: 3, borderLeftColor: colors.border, paddingLeft: 10, marginVertical: 4 },
  list: { marginVertical: 3 },
  li: { flexDirection: "row", gap: 6 },
  bullet: { fontSize: 16, lineHeight: 22, color: colors.muted, minWidth: 18 },
  liBody: { flex: 1 },
  tableWrap: { marginVertical: 6 },
  tr: { flexDirection: "row", borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
  th: { backgroundColor: colors.panel },
  td: { minWidth: 80, maxWidth: 220, padding: 6, fontSize: 14, color: colors.text },
  hr: { height: StyleSheet.hairlineWidth, backgroundColor: colors.border, marginVertical: 10 },
}));
