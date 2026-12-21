# Gateway HTTP API (v1)

Types are in `shared/src/index.ts` and are the source of truth. All JSON. Errors use `ApiError` (`{ error: { code, message } }`).

## Access

- The installer binds every internal gateway to loopback. The account service exposes HTTPS on the private address selected during installation.
- Every `/v1/*` route except `GET /v1/health` requires `Authorization: Bearer <token>`. Missing or unknown token → **401** `unauthorized`. Tokens are stored only as SHA-256 hex digests. No token in URLs or query strings, ever.
- JSON bodies over `LIMITS.maxJsonBodyBytes` → **413**. Uploads over `LIMITS.maxUploadBytes` → **413**.

## Routes

| Method & path | Body / query | Response |
|---|---|---|
| `GET /v1/health` | — | `{ ok: true }` (no auth, no config details) |
| `GET /v1/ready` | — | `ReadyResponse`; 200 if DB + harness OK, else 503. `checks.vision` is informational and never changes `ready` (see below) |
| `GET /v1/models` | — | Catalog plus the account’s effective `defaultModel`. |
| `PUT /v1/preferences/default-model` | `{ providerID, modelID }` | Saves the default for this account’s new chats. Returns `{ defaultModel }`. |
| `GET /v1/sessions` | — | `{ sessions: Session[] }` newest `updatedAt` first, non-archived |
| `POST /v1/sessions` | `CreateSessionRequest` | `{ session: Session }` (201) |
| `GET /v1/sessions/:id` | — | `{ session: Session, run: Run \| null }` (latest run) |
| `PATCH /v1/sessions/:id` | `UpdateSessionRequest` | `{ session: Session }` |
| `DELETE /v1/sessions/:id` | — | `{ session: Session }` (archived=true) |
| `DELETE /v1/sessions/:id/contents` | — | `{ deleted: true }` after deleting live history, uploads and outputs. Idempotent. Returns 409 while a reply or upload is active. Exported copies and existing backups have independent retention. |
| `GET /v1/sessions/:id/messages` | — | `{ messages: ChatMessage[] }` (projected from harness history + attachments/artifacts) |
| `POST /v1/sessions/:id/uploads` | `multipart/form-data`, field `file` (one file) | `UploadResponse` (201). Mime sniffed from bytes; must be in `ACCEPTED_UPLOAD_MIMES` else 415. Workspace quota reached → **507** `storage_full` |
| `POST /v1/sessions/:id/messages` | `SubmitMessageRequest` | `SubmitMessageResponse` (202). Same `clientRequestId` + same payload → original run, `deduplicated: true`. Same id + different payload → 409 `request_id_conflict`. Another run active in session → 409 `session_busy`. Too many runs active across all sessions → **429** `server_busy`; daily cap reached → **429** `daily_limit` |
| `GET /v1/runs/:id` | — | `{ run: Run }` |
| `POST /v1/runs/:id/cancel` | — | `{ run: Run }` (idempotent; terminal runs returned unchanged) |
| `GET /v1/sessions/:id/events` | `?after=<seq>` or header `Last-Event-ID` | `text/event-stream`. Each frame: `id: <seq>\ndata: <AppEvent JSON>\n\n`. Heartbeat frames `data: {"type":"heartbeat","at":...}` every ≤15 s (no `id`). Starts with all events where `seq > after`, then live |
| `GET /v1/sessions/:id/events.json` | `?after=<seq>&limit=<n≤1000>` | `EventsPage` |
| `GET /v1/sessions/:id/files` | — | `{ artifacts: Artifact[] }` |
| `GET /v1/sessions/:id/inputs/:name` | — | an uploaded attachment, same headers and rules as the files route (so clients can show sent images after a reload) |
| `GET /v1/sessions/:id/files/:name` | — | file bytes, sniffed `Content-Type`, `X-Content-Type-Options: nosniff`, `Content-Disposition: inline` for png/jpeg/webp/gif/pdf, `attachment` for everything else (SVG and HTML are always `attachment`) |
| `GET /` and static assets | — | browser test client (no auth for static files; the client asks for the token) |

Clients consume the event stream with `fetch` + `readSse()` from `shared` (not `EventSource`, which cannot send the Authorization header).

## Limits

The gateway bounds what one owner (or a stolen token) can make it spend. Every refusal is an `ApiError` whose `message` is a complete sentence a client can show as is.

| Code | Status | When | Setting (default) |
|---|---|---|---|
| `server_busy` | 429 | A new message would make more runs active at once, across all sessions, than allowed. Active means `queued`, `running`, `cancelling` or `recovering`. | `IA_MAX_ACTIVE_RUNS` (2) |
| `daily_limit` | 429 | The rolling last 24 hours already hold the allowed number of runs. One user message is one run; the supervisor's corrective retry of a run does not count. The message says how long until the next slot frees, e.g. "Try again in 21 h." | `IA_MAX_RUNS_PER_DAY` (300) |
| `storage_full` | 507 | The upload would take the bytes stored under `$IA_WORKSPACE/sessions/` (uploads and the files the tools write) past the quota. Nothing is written. | `IA_WORKSPACE_QUOTA_BYTES` (21474836480, 20 GiB) |

Order on `POST /v1/sessions/:id/messages`: a repeated `clientRequestId` is answered first, so a retry of an accepted message always gets its original run back, even at a limit. Then `session_archived` (409), `session_busy` (409), `invalid_attachment` (400), `daily_limit` (429) and `server_busy` (429). The limit checks and the insert of the new run happen in one SQLite `BEGIN IMMEDIATE` transaction, so two submits can never both take the last slot. A refused message is not stored, so the client may retry later with the same `clientRequestId`.

Storage is counted by a full scan at startup (in the background; an upload that arrives before it finishes waits for it), plus the size of each accepted upload as it is stored, plus a full rescan every 5 minutes that picks up tool outputs and space freed by hand. Only regular files count; symlinks are neither followed nor counted. The startup scan logs one line, `workspace storage: <used> of <quota> in use`.

Where the count has to guess, it errs high. An upload that is being written while a scan runs is added on top of that scan's total, so it can be counted twice until the next scan. A scan that could not read a folder never lowers the total, and logs the path. Tool outputs between rescans are not checked, so the stored total can pass the quota by what the tools wrote in that time; uploads are refused until it is back under.

Nothing in the API deletes files: archiving a chat keeps its folder. Space is freed only by removing files under `$IA_WORKSPACE/sessions/` on the server, and the next rescan (at most 5 minutes later) sees it.

## Readiness checks

`GET /v1/ready` returns `{ ready, checks }`:

- `checks.db`: the gateway database answers (the token table is readable).
- `checks.harness`: OpenCode answers its health check within 2 s.
- `checks.vision`: Ollama at `IA_OLLAMA_URL` (default `http://127.0.0.1:11434`) answered `GET /api/tags` within 1.5 s and lists `IA_VISION_MODEL` (default `qwythos-9b:latest`; a name without a tag means `:latest`). When it is false, chat still works but `describe_image` cannot look at images, so clients may warn before an image upload. It never changes `ready` or the status code.

`ready` is `checks.db && checks.harness` (200), otherwise 503. OpenCode and Ollama are asked at the same time, so the answer takes about 2 s at worst. When the token store could not check the caller's token, the answer is 503 with `ready: false` and only `checks.db`; nothing else is probed.

## Workspace layout (shared with the MCP tools)

`$IA_WORKSPACE/sessions/<sessionId>/inputs/` — uploads (sanitized names, never overwritten: `name`, `name-1`, …)
`$IA_WORKSPACE/sessions/<sessionId>/outputs/` — files the assistant creates; every new file becomes an `artifact` event.

The OpenCode instance runs with `$IA_WORKSPACE` as its single project directory.

## Prompt construction (gateway → harness)

For each user turn the gateway sends a text part containing the user text, followed by an attachment note when files are attached:

```
[Attached files — session folder sessions/<sessionId>/]
- inputs/<name> (<mime>, <size> bytes)
Use the describe_image tool to look at images. Save any files you create under sessions/<sessionId>/outputs/.
```

Models with `vision: true` additionally receive image attachments as `file` parts.

Every prompt also carries a short `system` line naming the session folder (`sessions/<sessionId>/`, outputs in `outputs/`), so the model knows where to save files even when nothing is attached.

## Upload type rules

The type is sniffed from bytes. A file whose bytes are text but whose name claims an image or PDF extension is rejected with 415. A binary file with a wrong extension is stored under the sniffed extension.

## Stop reasons clients should explain

`user_stop`, `turn_deadline` (whole turn incl. recovery — final), `generation_deadline` (one attempt too long — may recover), `no_progress`, `tool_budget`, `repeated_tool`, `tool_cycle`, `repeated_text`, `provider_error`, `harness_error`, `restart_reconcile` (detail: "gateway restarted before dispatch was confirmed"). `Run.detail` is a fixed human-readable sentence, never raw harness output.
