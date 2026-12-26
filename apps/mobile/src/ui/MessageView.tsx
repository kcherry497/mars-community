import type { Artifact, Attachment } from "@ia/shared";
import type { PendingSend } from "../lib/send";
import { memo, useState } from "react";
import { ActivityIndicator, Image, Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { inputPath } from "../lib/api";
import { artifactKind, attachmentPreviewable } from "../lib/artifacts";
import { formatBytes } from "../lib/composer";
import { plainError } from "../lib/errors";
import { toolLine, type TMessage, type TPart } from "../lib/transcript";
import { openInViewer, shareFile } from "../platform/native";
import { useCachedFile, useServices } from "./hooks";
import { Markdown } from "./Markdown";
import { themed } from "./theme";

export interface ImageOpen {
  uri: string;
  name: string;
  mime: string;
}

interface Props {
  message: TMessage;
  sessionId: string;
  localPreviews: Readonly<Record<string, string>>;
  onOpenImage(img: ImageOpen): void;
  onError(text: string): void;
}

export const MessageView = memo(function MessageView({ message, sessionId, localPreviews, onOpenImage, onError }: Props) {
  const st = useStyles();
  const user = message.role === "user";
  return (
    <View style={[st.msg, user ? st.user : st.assistant]}>
      {message.parts.map((p) => (
        <PartView key={p.key} part={p} user={user} sessionId={sessionId} localPreviews={localPreviews} onOpenImage={onOpenImage} onError={onError} />
      ))}
      {message.error ? <Text style={st.error}>{message.error}</Text> : null}
    </View>
  );
});

function PartView({ part, user, sessionId, localPreviews, onOpenImage, onError }: { part: TPart; user: boolean } & Omit<Props, "message">) {
  const st = useStyles();
  switch (part.kind) {
    case "text":
      return user ? (
        <Text style={st.userText} selectable>
          {part.text}
        </Text>
      ) : (
        <Markdown text={part.text} />
      );
    case "reasoning":
      return <Reasoning text={part.text} />;
    case "tool":
      return <Text style={[st.tool, part.status === "error" ? st.toolError : null]}>{toolLine(part.tool, part.status)}</Text>;
    case "attachment":
      return <AttachmentView a={part.attachment} sessionId={sessionId} localUri={localPreviews[part.attachment.id] ?? null} onOpenImage={onOpenImage} />;
    case "artifact":
      return <ArtifactView a={part.artifact} sessionId={sessionId} onOpenImage={onOpenImage} onError={onError} />;
    case "note":
      return <Text style={[st.note, part.status === "recovering" ? st.noteWarn : st.noteBad]}>{part.text}</Text>;
    case "error":
      return <Text style={st.error}>{part.text}</Text>;
  }
}

/** A message the gateway has not acknowledged: kept on the device, resent with the same clientRequestId. */
export function PendingBubble({
  pending,
  sending,
  canRetry,
  localPreviews,
  onRetry,
}: {
  pending: PendingSend;
  sending: boolean;
  canRetry: boolean;
  localPreviews: Readonly<Record<string, string>>;
  onRetry(): void;
}) {
  const st = useStyles();
  const ids = pending.payload.attachmentIds ?? [];
  const thumbs = ids.flatMap((id) => (localPreviews[id] ? [localPreviews[id]!] : []));
  const others = ids.length - thumbs.length;
  return (
    <View style={[st.msg, st.user, st.unsent]} accessibilityLabel="Unsent message">
      {pending.payload.text ? (
        <Text style={st.userText} selectable>
          {pending.payload.text}
        </Text>
      ) : null}
      {thumbs.length ? (
        <View style={st.attachment}>
          {thumbs.map((uri) => (
            <Image key={uri} source={{ uri }} style={st.unsentThumb} />
          ))}
        </View>
      ) : null}
      {others > 0 ? <Text style={st.fileSize}>{others === 1 ? "1 attachment" : `${others} attachments`}</Text> : null}
      <View style={st.unsentBar}>
        <Text style={st.unsentLabel}>{sending ? "Sending…" : "Not sent"}</Text>
        {sending ? (
          <ActivityIndicator />
        ) : (
          <Pressable onPress={onRetry} disabled={!canRetry} hitSlop={8} accessibilityRole="button" accessibilityLabel="Retry sending this message">
            <Text style={[st.unsentRetry, !canRetry ? st.unsentRetryOff : null]}>Retry</Text>
          </Pressable>
        )}
      </View>
    </View>
  );
}

/** Reasoning is collapsed by default. */
function Reasoning({ text }: { text: string }) {
  const st = useStyles();
  const [open, setOpen] = useState(false);
  return (
    <View style={st.reasoning}>
      <Pressable onPress={() => setOpen(!open)} accessibilityRole="button" accessibilityState={{ expanded: open }}>
        <Text style={st.reasoningHead}>{open ? "▾ Reasoning" : "▸ Reasoning"}</Text>
      </Pressable>
      {open ? (
        <Text style={st.reasoningText} selectable>
          {text}
        </Text>
      ) : null}
    </View>
  );
}

function AttachmentView({ a, sessionId, localUri, onOpenImage }: { a: Pick<Attachment, "id" | "name" | "mime" | "size">; sessionId: string; localUri: string | null; onOpenImage(i: ImageOpen): void }) {
  const st = useStyles();
  const { cache } = useServices();
  const isImage = attachmentPreviewable(a.mime, Platform.OS);
  const remote = useCachedFile(isImage && !localUri ? () => cache.input(sessionId, inputPath(sessionId, a.name), a.id, a.name) : null, `${sessionId}/${a.id}`);
  const uri = localUri ?? remote.uri;
  return (
    <View style={st.attachment}>
      {isImage && uri ? (
        <Pressable onPress={() => onOpenImage({ uri, name: a.name, mime: a.mime })} accessibilityLabel={`Open ${a.name}`}>
          <Image source={{ uri }} style={st.thumb} />
        </Pressable>
      ) : (
        <Text style={st.fileIcon}>📎</Text>
      )}
      <Text style={st.fileName} numberOfLines={1}>
        {a.name}
      </Text>
      <Text style={st.fileSize}>{formatBytes(a.size)}</Text>
    </View>
  );
}

function ArtifactView({ a, sessionId, onOpenImage, onError }: { a: Artifact; sessionId: string; onOpenImage(i: ImageOpen): void; onError(t: string): void }) {
  const st = useStyles();
  const { cache } = useServices();
  const kind = artifactKind(a.mime);
  const image = useCachedFile(kind === "image" ? () => cache.artifact(sessionId, a) : null, `${sessionId}/${a.name}/${a.createdAt}/${a.size}`);
  const [busy, setBusy] = useState(false);

  if (kind === "image") {
    return (
      <View style={st.artifact}>
        {image.uri ? (
          <Pressable onPress={() => onOpenImage({ uri: image.uri!, name: a.name, mime: a.mime })} accessibilityLabel={`Open ${a.name} full screen`}>
            <Image source={{ uri: image.uri }} style={st.artifactImage} resizeMode="contain" />
          </Pressable>
        ) : image.failed ? (
          <Text style={st.error}>Could not load {a.name}</Text>
        ) : (
          <ActivityIndicator style={st.artifactImage} />
        )}
        <Text style={st.fileSize}>{a.name}</Text>
      </View>
    );
  }

  // PDFs and other files are fetched (with the token) only when tapped.
  const run = (what: "open" | "share") => {
    setBusy(true);
    cache
      .artifact(sessionId, a)
      .then((uri) => (what === "open" ? openInViewer(uri, a.mime, a.name) : shareFile(uri, a.mime)))
      .catch((err) => onError(`Could not ${what} ${a.name}: ${plainError(err)}`))
      .finally(() => setBusy(false));
  };
  return (
    <View style={st.card}>
      <Text style={st.fileIcon}>{kind === "pdf" ? "📄" : "📁"}</Text>
      <View style={st.cardBody}>
        <Text style={st.fileName} numberOfLines={1}>
          {a.name}
        </Text>
        <Text style={st.fileSize}>{formatBytes(a.size)}</Text>
      </View>
      {busy ? <ActivityIndicator /> : null}
      {kind === "pdf" ? (
        <Pressable style={st.cardBtn} onPress={() => run("open")} disabled={busy} accessibilityRole="button">
          <Text style={st.cardBtnText}>Open</Text>
        </Pressable>
      ) : null}
      <Pressable style={st.cardBtn} onPress={() => run("share")} disabled={busy} accessibilityRole="button">
        <Text style={st.cardBtnText}>Share</Text>
      </Pressable>
    </View>
  );
}

const useStyles = themed(colors => StyleSheet.create({
  msg: { marginHorizontal: 16, marginVertical: 8, gap: 6 },
  user: { alignSelf: "flex-end", maxWidth: "85%", backgroundColor: colors.userBubble, borderRadius: 18, borderBottomRightRadius: 5, paddingHorizontal: 15, paddingVertical: 10 },
  assistant: { alignSelf: "stretch" },
  userText: { fontSize: 16, lineHeight: 22, color: colors.text },
  tool: { fontSize: 13, color: colors.muted },
  toolError: { color: colors.danger },
  note: { fontSize: 14, padding: 8, borderRadius: 8 },
  noteWarn: { backgroundColor: colors.warnBg, color: colors.warn },
  noteBad: { backgroundColor: colors.badBg, color: colors.danger },
  error: { color: colors.danger, fontSize: 14 },
  reasoning: { borderLeftWidth: 2, borderLeftColor: colors.border, paddingLeft: 8 },
  reasoningHead: { fontSize: 13, color: colors.muted, paddingVertical: 2 },
  reasoningText: { fontSize: 13, color: colors.muted, lineHeight: 18 },
  attachment: { flexDirection: "row", alignItems: "center", gap: 6 },
  thumb: { width: 120, height: 120, borderRadius: 8, backgroundColor: colors.panel },
  unsent: { borderWidth: 1, borderStyle: "dashed", borderColor: colors.danger, opacity: 0.85 },
  unsentThumb: { width: 60, height: 60, borderRadius: 6, backgroundColor: colors.panel },
  unsentBar: { flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: 10 },
  unsentLabel: { fontSize: 12, color: colors.danger },
  unsentRetry: { fontSize: 14, fontWeight: "700", color: colors.accent },
  unsentRetryOff: { opacity: 0.4 },
  fileIcon: { fontSize: 20 },
  fileName: { fontSize: 14, color: colors.text, flexShrink: 1 },
  fileSize: { fontSize: 12, color: colors.muted },
  artifact: { gap: 4 },
  artifactImage: { width: "100%", height: 240, borderRadius: 8, backgroundColor: colors.panel },
  card: { flexDirection: "row", alignItems: "center", gap: 8, padding: 10, borderRadius: 10, borderWidth: 1, borderColor: colors.border },
  cardBody: { flex: 1 },
  cardBtn: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 6, backgroundColor: colors.panel },
  cardBtnText: { color: colors.accent, fontWeight: "600" },
}));
