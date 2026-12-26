import type { AppEvent, Artifact, Attachment, ChatMessage, ChatPart, RunStatus, StopReason } from "@ia/shared";
import { describeRun, needsRunNote } from "./status";

// The conversation as plain data: the server's projected history plus live
// events, with the same placement rules as the web client's Transcript
// (clients/web/src/render.ts). Every update returns a new state object, so React
// re-renders only what changed.

export type ToolStatus = "running" | "completed" | "error";

export type TPart =
  | { kind: "text"; key: string; text: string }
  | { kind: "reasoning"; key: string; text: string }
  | { kind: "tool"; key: string; tool: string; status: ToolStatus; title?: string | undefined }
  | { kind: "attachment"; key: string; attachment: Pick<Attachment, "id" | "name" | "mime" | "size"> }
  | { kind: "artifact"; key: string; artifact: Artifact }
  | { kind: "note"; key: string; status: RunStatus; text: string }
  | { kind: "error"; key: string; text: string };

export interface TMessage {
  id: string;
  role: "user" | "assistant";
  parts: TPart[];
  error?: string;
  /** Came from the projected history snapshot, not from live events. */
  history?: true;
}

export interface TranscriptState {
  messages: TMessage[];
  /** runId → id of the message that receives that run's tool/artifact/status lines. */
  runBlocks: Readonly<Record<string, string>>;
  /** callId → id of the message holding that tool line. */
  tools: Readonly<Record<string, string>>;
  /** Tool calls started and not yet ended, per run (for the "running a tool" phase). */
  openTools: Readonly<Record<string, { runId: string; tool: string; title?: string | undefined }>>;
  /** Runs that have streamed text or reasoning. */
  receivedRuns: Readonly<Record<string, true>>;
  counter: number;
}

export function emptyTranscript(): TranscriptState {
  return { messages: [], runBlocks: {}, tools: {}, openTools: {}, receivedRuns: {}, counter: 0 };
}

function historyPart(p: ChatPart, key: string): TPart {
  switch (p.type) {
    case "text":
      return { kind: "text", key, text: p.text };
    case "reasoning":
      return { kind: "reasoning", key, text: p.text };
    case "tool":
      return { kind: "tool", key, tool: p.tool, status: p.status, title: p.title };
    case "attachment":
      return { kind: "attachment", key, attachment: p.attachment };
    case "artifact":
      return { kind: "artifact", key, artifact: p.artifact };
  }
}

/** Replaces everything with the server's projected history. */
export function fromHistory(history: ChatMessage[]): TranscriptState {
  const messages = history.map((m) => {
    const out: TMessage = { id: m.id, role: m.role, parts: m.parts.map((p, i) => historyPart(p, `${m.id}:${i}`)), history: true };
    if (m.error) out.error = m.error;
    return out;
  });
  return { ...emptyTranscript(), messages };
}

// ---------- Live events ----------

function indexOf(s: TranscriptState, id: string): number {
  for (let i = s.messages.length - 1; i >= 0; i--) if (s.messages[i]!.id === id) return i;
  return -1;
}

function withMessage(s: TranscriptState, id: string, role: "user" | "assistant"): { s: TranscriptState; idx: number } {
  const idx = indexOf(s, id);
  if (idx >= 0) return { s, idx };
  return { s: { ...s, messages: [...s.messages, { id, role, parts: [] }] }, idx: s.messages.length };
}

function updateMessage(s: TranscriptState, idx: number, fn: (m: TMessage) => TMessage): TranscriptState {
  const messages = s.messages.slice();
  messages[idx] = fn(messages[idx]!);
  return { ...s, messages };
}

/** Message receiving tool/artifact/note lines for a run (events carry no messageId). */
function blockFor(s: TranscriptState, runId: string | null): { s: TranscriptState; idx: number } {
  const key = runId ?? "none";
  const existing = s.runBlocks[key];
  if (existing) {
    const idx = indexOf(s, existing);
    if (idx >= 0) return { s, idx };
  }
  const id = `run:${key}:${s.counter}`;
  const next: TranscriptState = { ...s, counter: s.counter + 1, runBlocks: { ...s.runBlocks, [key]: id }, messages: [...s.messages, { id, role: "assistant", parts: [] }] };
  return { s: next, idx: next.messages.length - 1 };
}

/**
 * Drops the snapshot's copy of a turn: the history message at `idx` and every
 * history message after it. Messages built from live events are kept.
 */
function dropHistoryFrom(s: TranscriptState, idx: number): TranscriptState {
  return { ...s, messages: [...s.messages.slice(0, idx), ...s.messages.slice(idx + 1).filter((m) => !m.history)] };
}

function hasArtifact(s: TranscriptState, a: Artifact): boolean {
  return s.messages.some((m) => m.parts.some((p) => p.kind === "artifact" && p.artifact.name === a.name && p.artifact.createdAt === a.createdAt && p.artifact.size === a.size));
}

function appendPart(s: TranscriptState, idx: number, part: TPart): TranscriptState {
  return updateMessage(s, idx, (m) => ({ ...m, parts: [...m.parts, part] }));
}

function appendDelta(s: TranscriptState, idx: number, partId: string, kind: "text" | "reasoning", delta: string): TranscriptState {
  return updateMessage(s, idx, (m) => {
    const pi = m.parts.findIndex((p) => p.key === partId);
    if (pi < 0) return { ...m, parts: [...m.parts, { kind, key: partId, text: delta }] };
    const parts = m.parts.slice();
    const p = parts[pi]!;
    parts[pi] = p.kind === "text" || p.kind === "reasoning" ? { ...p, text: p.text + delta } : p;
    return { ...m, parts };
  });
}

export function applyEvent(state: TranscriptState, ev: AppEvent): TranscriptState {
  switch (ev.type) {
    case "message.user": {
      const at = indexOf(state, ev.messageId);
      if (at >= 0 && !state.messages[at]!.history) return state; // replay of a turn already built from events
      // The history snapshot was taken after this turn started. A projection has no
      // part ids, so deltas replayed on top of it would be rendered twice (and split
      // into separate Markdown blocks). Drop the snapshot's copy of this turn and of
      // everything after it; the stream delivers all of their events from here on.
      const base = at >= 0 ? dropHistoryFrom(state, at) : state;
      const parts: TPart[] = [];
      if (ev.text) parts.push({ kind: "text", key: `${ev.messageId}:text`, text: ev.text });
      for (const a of ev.attachments) parts.push({ kind: "attachment", key: `${ev.messageId}:${a.id}`, attachment: { id: a.id, name: a.name, mime: a.mime, size: a.size } });
      return { ...base, messages: [...base.messages, { id: ev.messageId, role: "user", parts }] };
    }
    case "text.delta":
    case "reasoning.delta": {
      const { s, idx } = withMessage(state, ev.messageId, "assistant");
      const next = { ...s, runBlocks: { ...s.runBlocks, [ev.runId]: ev.messageId }, receivedRuns: { ...s.receivedRuns, [ev.runId]: true as const } };
      return appendDelta(next, idx, ev.partId, ev.type === "text.delta" ? "text" : "reasoning", ev.delta);
    }
    case "tool.start":
    case "tool.end": {
      const status: ToolStatus = ev.type === "tool.start" ? "running" : ev.ok ? "completed" : "error";
      const openTools = { ...state.openTools };
      if (ev.type === "tool.start") openTools[ev.callId] = { runId: ev.runId, tool: ev.tool, title: ev.title };
      else delete openTools[ev.callId];
      const line: TPart = { kind: "tool", key: `tool:${ev.callId}`, tool: ev.tool, status, title: ev.title };
      const holder = state.tools[ev.callId];
      const hidx = holder ? indexOf(state, holder) : -1;
      if (hidx >= 0) {
        const s = { ...state, openTools };
        return updateMessage(s, hidx, (m) => ({ ...m, parts: m.parts.map((p) => (p.key === line.key ? line : p)) }));
      }
      const { s, idx } = blockFor({ ...state, openTools }, ev.runId);
      const placed = appendPart(s, idx, line);
      return { ...placed, tools: { ...placed.tools, [ev.callId]: placed.messages[idx]!.id } };
    }
    case "artifact": {
      // Already shown from the history snapshot (same file version): replayed events must not add it twice.
      if (hasArtifact(state, ev.artifact)) return state;
      const { s, idx } = blockFor(state, ev.runId);
      return appendPart(s, idx, { kind: "artifact", key: `artifact:${ev.seq}`, artifact: ev.artifact });
    }
    case "error": {
      const { s, idx } = blockFor(state, ev.runId);
      return appendPart(s, idx, { kind: "error", key: `error:${ev.seq}`, text: ev.message });
    }
    case "run.status": {
      let s = state;
      if (ev.status !== "running" && ev.status !== "queued") {
        // A finished or stopping run has no tools in flight any more.
        const openTools = Object.fromEntries(Object.entries(s.openTools).filter(([, t]) => t.runId !== ev.runId));
        s = { ...s, openTools };
      }
      return needsRunNote(ev.status) ? addRunNote(s, ev.runId, ev.status, ev.stopReason ?? null, ev.detail ?? null) : s;
    }
  }
}

/** Applies a batch of events in order (one React update per batch). */
export function applyEvents(state: TranscriptState, events: readonly AppEvent[]): TranscriptState {
  let s = state;
  for (const ev of events) s = applyEvent(s, ev);
  return s;
}

/**
 * Inline explanation for a recovering/interrupted/failed/uncertain run. Also used
 * after a history reload for the latest run, because notes are not part of the
 * projected history.
 */
export function addRunNote(state: TranscriptState, runId: string, status: RunStatus, stopReason: StopReason | null, detail: string | null): TranscriptState {
  if (!needsRunNote(status)) return state;
  const { s, idx } = blockFor(state, runId);
  return appendPart({ ...s, counter: s.counter + 1 }, idx, { kind: "note", key: `note:${runId}:${s.counter}`, status, text: describeRun(status, stopReason, detail) });
}

/** The most recent open tool call of `runId`, for the run-phase line. */
export function activeTool(state: TranscriptState, runId: string | null): { tool: string; title?: string | undefined } | null {
  if (!runId) return null;
  let last: { tool: string; title?: string | undefined } | null = null;
  for (const t of Object.values(state.openTools)) if (t.runId === runId) last = { tool: t.tool, title: t.title };
  return last;
}

// ---------- Display helpers ----------

const TOOL_LABELS: Record<string, [running: string, done: string]> = {
  describe_image: ["Looking at the image", "Looked at the image"],
  create_pdf: ["Creating PDF", "Created PDF"],
  render_chart: ["Drawing chart", "Drew chart"],
  render_svg: ["Rendering drawing", "Rendered drawing"],
  image_transform: ["Editing image", "Edited image"],
  list_files: ["Checking files", "Checked files"],
  read: ["Reading file", "Read file"],
  glob: ["Finding files", "Found files"],
  grep: ["Searching files", "Searched files"],
  list: ["Listing folder", "Listed folder"],
  todowrite: ["Planning", "Planned"],
};

/** Human label for a tool; MCP tools arrive prefixed with their server name ("ia_create_pdf"). */
export function toolLabel(tool: string, status: ToolStatus): string {
  const bare = tool.replace(/^ia_/, "");
  const pair = TOOL_LABELS[bare];
  if (!pair) return bare.replace(/_/g, " ");
  return status === "running" ? pair[0] : pair[1];
}

export function toolLine(tool: string, status: ToolStatus): string {
  const mark = status === "running" ? "…" : status === "completed" ? " ✓" : " — failed";
  return `${toolLabel(tool, status)}${mark}`;
}
