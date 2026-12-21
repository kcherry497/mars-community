// App sessions: each maps 1:1 to a harness session and owns a workspace folder with inputs/ and outputs/.
import type { Database } from "bun:sqlite";
import { mkdir, rm } from "node:fs/promises";
import { dirname } from "node:path";
import type { Artifact, Attachment, ChatMessage, ChatPart, CreateSessionRequest, ModelInfo, ModelRef, Session, UpdateSessionRequest } from "@ia/shared";
import { outputsDir } from "./artifacts.ts";
import { ApiError } from "./http.ts";
import { newSessionId } from "./ids.ts";
import type { Harness } from "./opencode/types.ts";
import { inputsDir } from "./uploads.ts";

export const ACTIVE_STATUSES = ["queued", "running", "cancelling", "recovering"] as const;
const ACTIVE_SQL = ACTIVE_STATUSES.map((s) => `'${s}'`).join(",");

export interface SessionRow {
  id: string;
  harness_session_id: string;
  title: string;
  provider_id: string;
  model_id: string;
  created: number;
  updated: number;
  archived: number;
  last_seq: number;
}

export interface SessionStoreOptions {
  db: Database;
  harness: Harness;
  workspace: string;
  models: readonly ModelInfo[];
  defaultModel: ModelRef | null;
  now: () => number;
}

const MAX_TITLE = 200;

function checkTitle(title: unknown): string | undefined {
  if (title === undefined) return undefined;
  if (typeof title !== "string" || title.trim().length === 0 || title.length > MAX_TITLE) {
    throw new ApiError(400, "bad_request", `title must be 1-${MAX_TITLE} characters`);
  }
  return title.trim();
}

export class SessionStore {
  private byHarness = new Map<string, string>();

  constructor(private o: SessionStoreOptions) {}

  /** Validates a requested model against the configured allowlist (any model when the list is empty). */
  resolveModel(ref: unknown, fallback: ModelRef | null): ModelRef {
    if (ref === undefined || ref === null) {
      if (!fallback) throw new ApiError(400, "no_model", "no model given and no default configured");
      return fallback;
    }
    const r = ref as Partial<ModelRef>;
    if (typeof r.providerID !== "string" || typeof r.modelID !== "string") throw new ApiError(400, "bad_request", "model needs providerID and modelID");
    if (this.o.models.length && !this.modelInfo(r as ModelRef)) throw new ApiError(400, "unknown_model", "model is not in the allowed list");
    return { providerID: r.providerID, modelID: r.modelID };
  }

  modelInfo(ref: ModelRef): ModelInfo | undefined {
    return this.o.models.find((m) => m.providerID === ref.providerID && m.modelID === ref.modelID);
  }

  row(id: string): SessionRow {
    const row = this.o.db.query<SessionRow, [string]>("SELECT * FROM sessions WHERE id = ?").get(id);
    if (!row || row.archived === 2) throw new ApiError(404, "not_found", "no such session");
    return row;
  }

  toApi(row: SessionRow): Session {
    const active = this.o.db
      .query<{ id: string }, [string]>(`SELECT id FROM runs WHERE session_id = ? AND status IN (${ACTIVE_SQL}) ORDER BY created DESC LIMIT 1`)
      .get(row.id);
    return {
      id: row.id,
      title: row.title,
      model: { providerID: row.provider_id, modelID: row.model_id },
      createdAt: row.created,
      updatedAt: row.updated,
      archived: row.archived === 1,
      lastSeq: row.last_seq,
      activeRunId: active?.id ?? null,
    };
  }

  get(id: string): Session {
    return this.toApi(this.row(id));
  }

  list(): Session[] {
    return this.o.db
      .query<SessionRow, []>("SELECT * FROM sessions WHERE archived IN (0,2) ORDER BY updated DESC, created DESC")
      .all()
      .map((r) => this.toApi(r));
  }

  /** Ids of every non-archived session (used to start artifact watchers). */
  liveIds(): string[] {
    return this.o.db.query<{ id: string }, []>("SELECT id FROM sessions WHERE archived = 0").all().map((r) => r.id);
  }

  defaultModel(): ModelRef | null {
    const stored = this.o.db.query<{ value: string }, []>("SELECT value FROM kv WHERE key = 'default_model'").get();
    if (stored) {
      try {
        return this.resolveModel(JSON.parse(stored.value), null);
      } catch {
        // An older, removed or malformed preference should not block new chats.
      }
    }
    return this.o.defaultModel;
  }

  setDefaultModel(value: unknown): ModelRef {
    const model = this.resolveModel(value, null);
    this.o.db.query("INSERT OR REPLACE INTO kv(key,value) VALUES('default_model',?)").run(JSON.stringify(model));
    return model;
  }

  async create(req: CreateSessionRequest): Promise<Session> {
    const title = checkTitle(req.title) ?? DEFAULT_SESSION_TITLE;
    const model = this.resolveModel(req.model, this.defaultModel());
    const { harnessSessionId } = await this.o.harness.createSession({ title, model });
    const id = newSessionId();
    await mkdir(inputsDir(this.o.workspace, id), { recursive: true });
    await mkdir(outputsDir(this.o.workspace, id), { recursive: true });
    const now = this.o.now();
    this.o.db
      .query("INSERT INTO sessions(id, harness_session_id, title, provider_id, model_id, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(id, harnessSessionId, title, model.providerID, model.modelID, now, now);
    this.byHarness.set(harnessSessionId, id);
    return this.get(id);
  }

  update(id: string, req: UpdateSessionRequest): Session {
    const row = this.row(id);
    const title = checkTitle(req.title) ?? row.title;
    const model = req.model === undefined ? { providerID: row.provider_id, modelID: row.model_id } : this.resolveModel(req.model, null);
    this.o.db
      .query("UPDATE sessions SET title = ?, provider_id = ?, model_id = ?, updated = ? WHERE id = ?")
      .run(title, model.providerID, model.modelID, this.o.now(), id);
    return this.get(id);
  }

  archive(id: string): Session {
    this.row(id);
    this.o.db.query("UPDATE sessions SET archived = 1, updated = ? WHERE id = ?").run(this.o.now(), id);
    return this.get(id);
  }

  private deleting = new Set<string>();

  async erase(id: string, stopWatching: (id: string) => void): Promise<void> {
    if (!/^s_[A-Za-z0-9]{20}$/.test(id)) throw new ApiError(400, "bad_request", "invalid session id");
    if (this.deleting.has(id)) throw new ApiError(409, "session_busy", "Deletion is in progress");
    const db = this.o.db;
    const row = db.query<SessionRow, [string]>("SELECT * FROM sessions WHERE id = ?").get(id);
    if (!row) return;
    if (this.toApi(row).activeRunId) throw new ApiError(409, "session_busy", "Stop the reply before deleting this chat");
    // Keep the entry available for a Delete retry if either backing store is unavailable.
    db.query("UPDATE sessions SET archived = 2 WHERE id = ?").run(id);
    this.deleting.add(id);
    try {
      stopWatching(id);
      await this.o.harness.deleteSession(row.harness_session_id);
      await rm(dirname(inputsDir(this.o.workspace, id)), { recursive: true, force: true });
      db.transaction(() => {
        const since = this.o.now() - 86_400_000;
        db.query("DELETE FROM deleted_run_times WHERE created <= ?").run(since);
        db.query("INSERT INTO deleted_run_times SELECT created FROM runs WHERE session_id = ? AND created > ?").run(id, since);
        db.query("DELETE FROM kv WHERE key GLOB ? OR key GLOB ?").run(correctiveKey(id, "*"), `artifact:${id}:*`);
        for (const table of ["events", "attachments", "runs"]) db.query(`DELETE FROM ${table} WHERE session_id = ?`).run(id);
        db.query("DELETE FROM sessions WHERE id = ?").run(id);
      })();
      this.byHarness.delete(row.harness_session_id);
    } catch {
      throw new ApiError(503, "delete_failed", "Chat deletion did not finish. Retry Delete.");
    } finally {
      this.deleting.delete(id);
    }
  }

  sessionIdForHarness(harnessSessionId: string): string | null {
    const cached = this.byHarness.get(harnessSessionId);
    if (cached) return cached;
    const row = this.o.db.query<{ id: string }, [string]>("SELECT id FROM sessions WHERE harness_session_id = ?").get(harnessSessionId);
    if (row) this.byHarness.set(harnessSessionId, row.id);
    return row?.id ?? null;
  }

  /** Harness history with the original user text/attachments restored, corrective prompts hidden, artifacts appended per run. */
  async messages(id: string): Promise<ChatMessage[]> {
    const row = this.row(id);
    let history: ChatMessage[];
    try {
      history = await this.o.harness.messages(row.harness_session_id);
    } catch {
      throw new ApiError(503, "harness_unavailable", "conversation history is temporarily unavailable");
    }
    const { byRun, unattributed } = this.readArtifacts(id);
    return weaveHistory(history, this.readUserEvents(id), this.readCorrective(id), byRun, unattributed);
  }

  private readUserEvents(id: string): Map<string, UserTurn> {
    const rows = this.o.db
      .query<{ payload: string }, [string]>("SELECT payload FROM events WHERE session_id = ? AND type = 'message.user'")
      .all(id);
    const out = new Map<string, UserTurn>();
    for (const r of rows) {
      const p = JSON.parse(r.payload) as { runId: string; messageId: string; text: string; attachments: Attachment[] };
      out.set(p.messageId, { runId: p.runId, text: p.text, attachments: p.attachments });
    }
    return out;
  }

  private readCorrective(id: string): Map<string, string> {
    const prefix = correctiveKey(id, "");
    const rows = this.o.db
      .query<{ key: string; value: string }, [number, string]>("SELECT key, value FROM kv WHERE substr(key, 1, ?) = ?")
      .all(prefix.length, prefix);
    return new Map(rows.map((r) => [r.key.slice(prefix.length), r.value]));
  }

  private readArtifacts(id: string): { byRun: Map<string, Artifact[]>; unattributed: Artifact[] } {
    const rows = this.o.db
      .query<{ run_id: string | null; payload: string }, [string]>(
        "SELECT run_id, payload FROM events WHERE session_id = ? AND type = 'artifact' ORDER BY seq",
      )
      .all(id);
    const byRun = new Map<string, Artifact[]>();
    const unattributed: Artifact[] = [];
    for (const r of rows) {
      const artifact = (JSON.parse(r.payload) as { artifact: Artifact }).artifact;
      if (r.run_id === null) {
        unattributed.push(artifact);
        continue;
      }
      const list = byRun.get(r.run_id) ?? [];
      list.push(artifact);
      byRun.set(r.run_id, list);
    }
    return { byRun, unattributed };
  }
}

interface UserTurn {
  runId: string;
  text: string;
  attachments: Attachment[];
}

export function correctiveKey(sessionId: string, messageId: string): string {
  return `corrective:${sessionId}:${messageId}`;
}

export function weaveHistory(
  history: readonly ChatMessage[],
  userTurns: ReadonlyMap<string, UserTurn>,
  corrective: ReadonlyMap<string, string>,
  artifacts: ReadonlyMap<string, Artifact[]>,
  unattributed: readonly Artifact[] = [],
): ChatMessage[] {
  const out: ChatMessage[] = [];
  const lastAssistant = new Map<string, ChatMessage>();
  let currentRun: string | null = null;
  for (const msg of history) {
    if (msg.role === "user") {
      const correctiveRun = corrective.get(msg.id);
      if (correctiveRun) {
        currentRun = correctiveRun;
        continue;
      }
      const turn = userTurns.get(msg.id);
      currentRun = turn?.runId ?? null;
      if (!turn) {
        out.push(msg);
        continue;
      }
      const parts: ChatPart[] = turn.text ? [{ type: "text", text: turn.text }] : [];
      for (const a of turn.attachments) parts.push({ type: "attachment", attachment: { id: a.id, name: a.name, mime: a.mime, size: a.size } });
      out.push({ ...msg, parts });
      continue;
    }
    const copy: ChatMessage = { ...msg, parts: [...msg.parts] };
    out.push(copy);
    if (currentRun) lastAssistant.set(currentRun, copy);
  }
  for (const [runId, msg] of lastAssistant) {
    const byName = new Map((artifacts.get(runId) ?? []).map((a) => [a.name, a]));
    for (const artifact of byName.values()) msg.parts.push({ type: "artifact", artifact });
  }
  // Files no run could be credited with go to the last assistant message created before them (else the first one).
  const assistants = out.filter((m) => m.role === "assistant");
  for (const artifact of unattributed) {
    const target = assistants.filter((m) => m.createdAt <= artifact.createdAt).at(-1) ?? assistants[0];
    if (target) target.parts.push({ type: "artifact", artifact });
  }
  return out;
}

export const DEFAULT_SESSION_TITLE = "New chat";

/** Title for an untitled chat from its first message: first line, at most 60 chars, cut at a word. */
export function autoTitle(text: string, attachmentNames: string[] = []): string | null {
  const line = text.split("\n").map((l) => l.trim()).find((l) => l.length > 0) ?? "";
  const clean = line.replace(/[#*_`>]/g, "").replace(/\s+/g, " ").trim();
  if (clean) {
    if (clean.length <= 60) return clean;
    const cut = clean.slice(0, 60);
    const sp = cut.lastIndexOf(" ");
    return (sp > 30 ? cut.slice(0, sp) : cut).replace(/[,.;:!?-]+$/, "") + "…";
  }
  const first = attachmentNames[0];
  return first ? first.slice(0, 60) : null;
}
