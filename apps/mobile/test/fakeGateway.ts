// A small in-process gateway speaking the docs/API.md contract over real HTTP + SSE,
// so the mobile client modules are tested end to end without the real server.
import type { AppEvent, Artifact, Attachment, ChatMessage, ChatPart, ModelInfo, Run, Session, SubmitMessageRequest } from "@ia/shared";
import type { Server } from "bun";

export const TOKEN = "test-token-abcdefghijklmnopqrstuvwxyz";
export const MODELS: ModelInfo[] = [
  { providerID: "p", modelID: "text", name: "Text model", vision: false },
  { providerID: "ollama", modelID: "qwythos-9b", name: "Qwythos 9B (local, vision)", vision: true },
];
export const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

/** One scripted step of a run: an event body (seq/session/at/runId filled in) or a pause. */
export type Step =
  | { kind: "event"; ev: Record<string, unknown> }
  | { kind: "wait"; promise: Promise<void> }
  | { kind: "sleep"; ms: number };

export function defaultScript(runId: string): Step[] {
  const m = `m_${runId}`;
  return [
    { kind: "event", ev: { type: "run.status", status: "running" } },
    { kind: "event", ev: { type: "text.delta", messageId: m, partId: "p1", delta: "Hello" } },
    { kind: "event", ev: { type: "tool.start", callId: `c_${runId}`, tool: "ia_render_chart", title: "chart" } },
    { kind: "event", ev: { type: "tool.end", callId: `c_${runId}`, tool: "ia_render_chart", ok: true, title: "chart" } },
    { kind: "event", ev: { type: "artifact", artifact: { name: "chart.png", mime: "image/png", size: PNG.length, createdAt: 1, url: "" } } },
    { kind: "event", ev: { type: "text.delta", messageId: m, partId: "p1", delta: ", world" } },
    { kind: "event", ev: { type: "text.delta", messageId: m, partId: "p1", delta: "!" } },
    { kind: "event", ev: { type: "run.status", status: "completed" } },
  ];
}

interface SessionRec {
  session: Session;
  events: AppEvent[];
  subs: Set<ReadableStreamDefaultController<Uint8Array>>;
  files: Map<string, { bytes: Uint8Array; mime: string }>;
  inputs: Map<string, { bytes: Uint8Array; mime: string }>;
}

export interface RequestLog {
  method: string;
  path: string;
  url: string;
  auth: string | null;
  lastEventId: string | null;
}

export class FakeGateway {
  readonly server: Server<unknown>;
  readonly sessions = new Map<string, SessionRec>();
  readonly runs = new Map<string, Run>();
  readonly requests: RequestLog[] = [];
  readonly byRequestId = new Map<string, { run: Run; body: string }>();
  readonly cancelled = new Set<string>();
  private readonly cancelHooks = new Map<string, () => void>();
  script: (runId: string) => Step[] = defaultScript;
  private ids = 0;
  private readonly enc = new TextEncoder();

  constructor() {
    this.server = Bun.serve({ port: 0, idleTimeout: 0, fetch: (req, server) => this.handle(req, server) });
  }

  get base(): string {
    return `http://127.0.0.1:${this.server.port}`;
  }

  stop(): void {
    for (const s of this.sessions.values()) for (const c of s.subs) closeQuietly(c);
    this.server.stop(true);
  }

  /** Closes every open SSE stream (the client must reconnect from its cursor). */
  dropStreams(): number {
    let n = 0;
    for (const s of this.sessions.values()) {
      for (const c of s.subs) {
        closeQuietly(c);
        n++;
      }
      s.subs.clear();
    }
    return n;
  }

  openStreams(): number {
    let n = 0;
    for (const s of this.sessions.values()) n += s.subs.size;
    return n;
  }

  private id(prefix: string): string {
    return `${prefix}_${++this.ids}`;
  }

  private json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }

  private error(status: number, code: string, message: string): Response {
    return this.json({ error: { code, message } }, status);
  }

  createSession(title = "Untitled", model = MODELS[0]!): Session {
    const now = Date.now();
    const session: Session = { id: this.id("s"), title, model: { providerID: model.providerID, modelID: model.modelID }, createdAt: now, updatedAt: now, archived: false, lastSeq: 0, activeRunId: null };
    this.sessions.set(session.id, { session, events: [], subs: new Set(), files: new Map(), inputs: new Map() });
    return session;
  }

  emit(sessionId: string, body: Record<string, unknown>): AppEvent {
    const rec = this.sessions.get(sessionId)!;
    const ev = { ...body, seq: rec.session.lastSeq + 1, sessionId, at: Date.now() } as AppEvent;
    rec.session.lastSeq = ev.seq;
    rec.session.updatedAt = ev.at;
    if (ev.type === "artifact") {
      const a = ev.artifact as Artifact;
      a.url = `/v1/sessions/${sessionId}/files/${encodeURIComponent(a.name)}`;
      rec.files.set(a.name, { bytes: PNG, mime: a.mime });
    }
    if (ev.type === "run.status") {
      const run = this.runs.get(ev.runId);
      if (run) {
        run.status = ev.status;
        run.stopReason = ev.stopReason ?? null;
        run.detail = ev.detail ?? null;
        if (["completed", "interrupted", "failed", "uncertain"].includes(ev.status)) rec.session.activeRunId = null;
      }
    }
    rec.events.push(ev);
    const frame = this.enc.encode(`id: ${ev.seq}\ndata: ${JSON.stringify(ev)}\n\n`);
    for (const c of rec.subs) {
      try {
        c.enqueue(frame);
      } catch {
        rec.subs.delete(c);
      }
    }
    return ev;
  }

  private async runScript(sessionId: string, run: Run): Promise<void> {
    for (const step of this.script(run.id)) {
      if (this.cancelled.has(run.id)) {
        this.emit(sessionId, { type: "run.status", runId: run.id, status: "interrupted", stopReason: "user_stop", detail: null });
        return;
      }
      if (step.kind === "wait") await Promise.race([step.promise, new Promise<void>((r) => this.cancelHooks.set(run.id, r))]);
      else if (step.kind === "sleep") await Bun.sleep(step.ms);
      else {
        await Bun.sleep(2);
        if (this.cancelled.has(run.id)) continue;
        this.emit(sessionId, { runId: run.id, ...step.ev });
      }
    }
  }

  messagesOf(sessionId: string): ChatMessage[] {
    const rec = this.sessions.get(sessionId)!;
    const out: ChatMessage[] = [];
    const byId = new Map<string, ChatMessage>();
    const runMsg = new Map<string, ChatMessage>();
    const msg = (id: string, role: "user" | "assistant", at: number): ChatMessage => {
      let m = byId.get(id);
      if (!m) {
        m = { id, role, createdAt: at, parts: [] };
        byId.set(id, m);
        out.push(m);
      }
      return m;
    };
    for (const ev of rec.events) {
      switch (ev.type) {
        case "message.user": {
          const m = msg(ev.messageId, "user", ev.at);
          if (ev.text) m.parts.push({ type: "text", text: ev.text });
          for (const a of ev.attachments) m.parts.push({ type: "attachment", attachment: { id: a.id, name: a.name, mime: a.mime, size: a.size } });
          break;
        }
        case "text.delta": {
          const m = msg(ev.messageId, "assistant", ev.at);
          runMsg.set(ev.runId, m);
          const last = m.parts[m.parts.length - 1] as ChatPart | undefined;
          if (last?.type === "text") last.text += ev.delta;
          else m.parts.push({ type: "text", text: ev.delta });
          break;
        }
        case "tool.end": {
          const m = runMsg.get(ev.runId) ?? msg(`m_${ev.runId}`, "assistant", ev.at);
          m.parts.push({ type: "tool", tool: ev.tool, status: ev.ok ? "completed" : "error", ...(ev.title ? { title: ev.title } : {}) });
          break;
        }
        case "artifact": {
          const m = runMsg.get(ev.runId ?? "") ?? msg(`m_${ev.runId}`, "assistant", ev.at);
          m.parts.push({ type: "artifact", artifact: ev.artifact });
          break;
        }
      }
    }
    return out;
  }

  private async handle(req: Request, server: Server<unknown>): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    const auth = req.headers.get("authorization");
    this.requests.push({ method: req.method, path, url: req.url, auth, lastEventId: req.headers.get("last-event-id") });
    if (path === "/v1/health") return this.json({ ok: true });
    if (auth !== `Bearer ${TOKEN}`) return this.error(401, "unauthorized", "Missing or unknown token");
    const parts = path.split("/").filter(Boolean).map(decodeURIComponent); // v1, sessions, :id, ...
    if (path === "/v1/models") return this.json({ models: MODELS });
    if (path === "/v1/sessions" && req.method === "GET") {
      const sessions = [...this.sessions.values()].map((r) => r.session).filter((s) => !s.archived).sort((a, b) => b.updatedAt - a.updatedAt);
      return this.json({ sessions });
    }
    if (path === "/v1/sessions" && req.method === "POST") {
      const body = (await req.json()) as { title?: string; model?: { providerID: string; modelID: string } };
      const model = MODELS.find((m) => m.modelID === body.model?.modelID) ?? MODELS[0]!;
      return this.json({ session: this.createSession(body.title ?? "Untitled", model) }, 201);
    }
    if (parts[0] === "v1" && parts[1] === "runs" && parts[3] === "cancel") {
      const run = this.runs.get(parts[2]!);
      if (!run) return this.error(404, "not_found", "No such run");
      if (!["completed", "interrupted", "failed", "uncertain"].includes(run.status)) {
        this.cancelled.add(run.id);
        run.status = "cancelling";
        this.cancelHooks.get(run.id)?.();
      }
      return this.json({ run });
    }
    if (parts[0] !== "v1" || parts[1] !== "sessions" || !parts[2]) return this.error(404, "not_found", "No route");
    const rec = this.sessions.get(parts[2]);
    if (!rec) return this.error(404, "not_found", "No such session");
    const sub = parts[3];
    if (sub === "contents" && req.method === "DELETE") {
      if (rec.session.activeRunId) return this.error(409, "session_busy", "Stop the reply before deleting this chat");
      this.sessions.delete(rec.session.id);
      return this.json({ deleted: true });
    }
    if (!sub) {
      if (req.method === "GET") {
        const run = [...this.runs.values()].filter((r) => r.sessionId === rec.session.id).at(-1) ?? null;
        return this.json({ session: rec.session, run });
      }
      if (req.method === "PATCH") {
        const body = (await req.json()) as { title?: string; model?: { providerID: string; modelID: string } };
        if (body.title) rec.session.title = body.title;
        if (body.model) rec.session.model = body.model;
        rec.session.updatedAt = Date.now();
        return this.json({ session: rec.session });
      }
      if (req.method === "DELETE") {
        rec.session.archived = true;
        return this.json({ session: rec.session });
      }
    }
    if (sub === "messages" && req.method === "GET") return this.json({ messages: this.messagesOf(rec.session.id) });
    if (sub === "messages" && req.method === "POST") {
      const raw = await req.text();
      const body = JSON.parse(raw) as SubmitMessageRequest;
      const prior = this.byRequestId.get(body.clientRequestId);
      if (prior) {
        if (prior.body !== raw) return this.error(409, "request_id_conflict", "Same id, different payload");
        return this.json({ run: prior.run, deduplicated: true }, 202);
      }
      if (rec.session.activeRunId) return this.error(409, "session_busy", "Another run is active");
      const run: Run = {
        id: this.id("r"),
        sessionId: rec.session.id,
        clientRequestId: body.clientRequestId,
        status: "queued",
        model: rec.session.model,
        attempt: 1,
        toolCalls: 0,
        createdAt: Date.now(),
        startedAt: null,
        endedAt: null,
        stopReason: null,
        detail: null,
      };
      this.runs.set(run.id, run);
      this.byRequestId.set(body.clientRequestId, { run, body: raw });
      rec.session.activeRunId = run.id;
      const attachments: Attachment[] = (body.attachmentIds ?? []).map((id) => ({ id, sessionId: rec.session.id, name: `${id}.png`, mime: "image/png", size: PNG.length, sha256: "", createdAt: 0 }));
      this.emit(rec.session.id, { type: "message.user", runId: run.id, messageId: `u_${run.id}`, text: body.text, attachments });
      void this.runScript(rec.session.id, run);
      return this.json({ run, deduplicated: false }, 202);
    }
    if (sub === "uploads" && req.method === "POST") {
      const form = await req.formData();
      const file = (form as unknown as { get(name: string): unknown }).get("file");
      if (!(file instanceof Blob)) return this.error(400, "bad_request", "Field 'file' missing");
      const bytes = new Uint8Array(await file.arrayBuffer());
      const name = (file as File).name || "upload.bin";
      const att: Attachment = { id: this.id("a"), sessionId: rec.session.id, name, mime: file.type || "application/octet-stream", size: bytes.length, sha256: "", createdAt: Date.now() };
      rec.inputs.set(name, { bytes, mime: att.mime });
      return this.json({ attachment: att }, 201);
    }
    if (sub === "files" && parts[4]) {
      const f = rec.files.get(parts[4]);
      return f ? new Response(f.bytes.slice().buffer, { headers: { "Content-Type": f.mime } }) : this.error(404, "not_found", "No such file");
    }
    if (sub === "inputs" && parts[4]) {
      const f = rec.inputs.get(parts[4]);
      return f ? new Response(f.bytes.slice().buffer, { headers: { "Content-Type": f.mime } }) : this.error(404, "not_found", "No such file");
    }
    if (sub === "events.json") {
      // Same paging as the gateway (server/src/main.ts): default 500, at most 1000.
      const after = Number(url.searchParams.get("after") ?? 0);
      const limit = Math.max(1, Math.min(Number(url.searchParams.get("limit") ?? 500), 1000));
      const events = rec.events.filter((e) => e.seq > after).slice(0, limit);
      return this.json({ events, cursor: events.at(-1)?.seq ?? after, expired: false });
    }
    if (sub === "events") {
      server.timeout(req, 0);
      const after = Number(url.searchParams.get("after") ?? req.headers.get("last-event-id") ?? 0);
      let ctl!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({
        start: (c) => {
          ctl = c;
          for (const ev of rec.events.filter((e) => e.seq > after)) c.enqueue(this.enc.encode(`id: ${ev.seq}\ndata: ${JSON.stringify(ev)}\n\n`));
          c.enqueue(this.enc.encode(`data: ${JSON.stringify({ type: "heartbeat", at: Date.now() })}\n\n`));
          rec.subs.add(c);
        },
        cancel: () => {
          rec.subs.delete(ctl);
        },
      });
      return new Response(body, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } });
    }
    return this.error(404, "not_found", "No route");
  }
}

function closeQuietly(c: ReadableStreamDefaultController<Uint8Array>): void {
  try {
    c.close();
  } catch {
    // already closed
  }
}
