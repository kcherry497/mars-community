// SQLite storage: WAL, foreign keys, numbered idempotent migrations.
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

const MIGRATIONS: readonly string[] = [
  `CREATE TABLE tokens(
     id TEXT PRIMARY KEY, name TEXT NOT NULL, digest TEXT NOT NULL UNIQUE,
     created INTEGER NOT NULL, revoked INTEGER);
   CREATE TABLE sessions(
     id TEXT PRIMARY KEY, harness_session_id TEXT NOT NULL UNIQUE, title TEXT NOT NULL,
     provider_id TEXT NOT NULL, model_id TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL,
     archived INTEGER NOT NULL DEFAULT 0, last_seq INTEGER NOT NULL DEFAULT 0);
   CREATE TABLE attachments(
     id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id), name TEXT NOT NULL,
     mime TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL, created INTEGER NOT NULL);
   CREATE TABLE runs(
     id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id), client_request_id TEXT NOT NULL,
     payload_digest TEXT NOT NULL, status TEXT NOT NULL, provider_id TEXT NOT NULL, model_id TEXT NOT NULL,
     attempt INTEGER NOT NULL DEFAULT 1, tool_calls INTEGER NOT NULL DEFAULT 0, monitor_state TEXT,
     created INTEGER NOT NULL, started INTEGER, ended INTEGER, stop_reason TEXT, detail TEXT,
     harness_message_id TEXT, user_stop INTEGER NOT NULL DEFAULT 0,
     UNIQUE(session_id, client_request_id));
   CREATE INDEX runs_by_session ON runs(session_id, created);
   CREATE INDEX runs_by_status ON runs(status);
   CREATE TABLE events(
     session_id TEXT NOT NULL REFERENCES sessions(id), seq INTEGER NOT NULL, run_id TEXT,
     type TEXT NOT NULL, payload TEXT NOT NULL, at INTEGER NOT NULL,
     PRIMARY KEY(session_id, seq)) WITHOUT ROWID;
   CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT NOT NULL);`,
  `CREATE TABLE deleted_run_times(created INTEGER NOT NULL);`,
];

export function openDb(path: string): Database {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true, strict: true });
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;");
  migrate(db);
  return db;
}

export function migrate(db: Database): void {
  db.exec("CREATE TABLE IF NOT EXISTS schema_migrations(version INTEGER PRIMARY KEY, applied INTEGER NOT NULL)");
  const row = db.query<{ v: number | null }, []>("SELECT MAX(version) AS v FROM schema_migrations").get();
  const current = row?.v ?? 0;
  MIGRATIONS.forEach((sql, i) => {
    const version = i + 1;
    if (version <= current) return;
    db.transaction(() => {
      db.exec(sql);
      db.query("INSERT INTO schema_migrations(version, applied) VALUES (?, ?)").run(version, Date.now());
    }).immediate();
  });
}

export function kvGet(db: Database, key: string): string | null {
  return db.query<{ value: string }, [string]>("SELECT value FROM kv WHERE key = ?").get(key)?.value ?? null;
}

export function kvSet(db: Database, key: string, value: string): void {
  db.query("INSERT INTO kv(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
}
