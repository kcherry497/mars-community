import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { ApiError } from "../http";

export const accountNames = (process.env.MARS_USERS || "owner").split(",");
export type Username = (typeof accountNames)[number];
export function username(input: unknown): Username | undefined {
  return typeof input === "string"
    ? accountNames.find((n) => n.toLowerCase() === input.trim().toLowerCase())
    : undefined;
}
const digest = (secret: string) => createHash("sha256").update(secret).digest("hex");
const badCode = () => new ApiError(400, "invalid_code", "The code is invalid or expired. Request a new one.");
const hour = 3600_000;
export type MailCode = (name: Username, code: string) => Promise<void>;

/** Service-owned identity database. Per-user gateways and model tools have no access to this file. */
export class Accounts {
  constructor(
    private db: Database,
    private mail: MailCode,
    private now = Date.now,
  ) {
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS accounts(name TEXT PRIMARY KEY, hash TEXT, epoch INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS devices(digest TEXT PRIMARY KEY, name TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS codes(name TEXT PRIMARY KEY, digest TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS enrollment(name TEXT PRIMARY KEY, digest TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS attempts(bucket TEXT PRIMARY KEY, count INTEGER NOT NULL, until INTEGER NOT NULL);`);
    for (const name of accountNames) db.query("INSERT OR IGNORE INTO accounts(name) VALUES (?)").run(name);
  }

  private limit(bucket: string, max: number, period: number) {
    const now = this.now();
    this.db.query("DELETE FROM attempts WHERE until<=?").run(now);
    const row = this.db
      .query<{ count: number }, [string, number]>(
        "INSERT INTO attempts VALUES(?,1,?) ON CONFLICT(bucket) DO UPDATE SET count=count+1 RETURNING count",
      )
      .get(bucket, now + period);
    if (!row || row.count > max) throw new ApiError(429, "slow_down", "Too many attempts. Try again later.");
  }

  async login(raw: unknown, pass: unknown) {
    const name = username(raw);
    this.limit("login:" + (name ?? "unknown"), 12, 10 * 60_000);
    const row =
      name &&
      this.db
        .query<{ hash: string | null; epoch: number }, [string]>("SELECT hash,epoch FROM accounts WHERE name=?")
        .get(name);
    if (typeof pass !== "string" || pass.length > 256 || !row?.hash || !(await Bun.password.verify(pass, row.hash)))
      throw new ApiError(401, "invalid_login", "Username or password is incorrect.");
    const token = randomBytes(32).toString("base64url");
    const result = this.db
      .query("INSERT INTO devices SELECT ?,name,? FROM accounts WHERE name=? AND epoch=?")
      .run(digest(token), this.now() + 30 * 24 * hour, name!, row.epoch);
    if (!result.changes) throw new ApiError(401, "changed", "Password changed. Sign in again.");
    this.db.query("DELETE FROM devices WHERE expires<=?").run(this.now());
    this.db.query("DELETE FROM attempts WHERE bucket=?").run("login:" + name);
    return { token, username: name };
  }

  owner(token: string): Username | undefined {
    return this.db
      .query<{ name: Username }, [string, number]>("SELECT name FROM devices WHERE digest=? AND expires>?")
      .get(digest(token), this.now())?.name;
  }
  logout(token: string) {
    this.db.query("DELETE FROM devices WHERE digest=?").run(digest(token));
  }

  /** Local administrator only. Once a password exists, enrollment cannot reset it. */
  issueEnrollment(raw: unknown): string {
    const name = username(raw);
    const code = randomBytes(12).toString("hex");
    if (!name || !this.db.query("INSERT OR REPLACE INTO enrollment SELECT name,?,? FROM accounts WHERE name=? AND hash IS NULL")
      .run(digest(code),this.now()+24*hour,name).changes) throw Error("Account is unknown or already enrolled.");
    return code;
  }

  async requestCode(raw: unknown) {
    const name = username(raw);
    if (!name) return;
    this.limit("mail:" + name, 3, hour);
    const code = randomBytes(12).toString("hex");
    const hash = digest(code);
    this.db.query("INSERT OR REPLACE INTO codes VALUES(?,?,?)").run(name, hash, this.now() + 15 * 60_000);
    try {
      await this.mail(name, code);
    } catch {
      this.db.query("DELETE FROM codes WHERE name=? AND digest=?").run(name, hash);
      throw new ApiError(503, "mail_unavailable", "Email delivery is unavailable.");
    }
  }

  async setPassword(raw: unknown, code: unknown, pass: unknown) {
    const name = username(raw);
    this.limit("code:" + (name ?? "unknown"), 12, 10 * 60_000);
    if (!name || typeof code !== "string" || !/^[a-fA-F0-9]{24}$/.test(code.trim())) throw badCode();
    if (typeof pass !== "string" || pass.length < 15 || pass.length > 256)
      throw new ApiError(400, "password_length", "Use a password between 15 and 256 characters.");
    const hash = digest(code.trim().toLowerCase());
    const args = [name, hash, this.now()] as const;
    const eligible=this.db.query("SELECT 1 FROM enrollment JOIN accounts USING(name) WHERE name=? AND digest=? AND expires>? AND hash IS NULL");
    if (!eligible.get(...args) && !this.db.query("SELECT 1 FROM codes WHERE name=? AND digest=? AND expires>?").get(...args)) throw badCode();
    const passwordHash = await Bun.password.hash(pass, { algorithm: "argon2id", memoryCost: 65536, timeCost: 3 });
    this.db.transaction(() => {
      if (
        !eligible.get(name,hash,this.now()) && !this.db.query("DELETE FROM codes WHERE name=? AND digest=? AND expires>?").run(name, hash, this.now()).changes
      )
        throw badCode();
      this.db.query("UPDATE accounts SET hash=?,epoch=epoch+1 WHERE name=?").run(passwordHash, name);
      this.db.query("DELETE FROM enrollment WHERE name=?").run(name);
      this.db.query("DELETE FROM codes WHERE name=?").run(name);
      this.db.query("DELETE FROM devices WHERE name=?").run(name);
      this.db.query("DELETE FROM attempts WHERE bucket IN (?,?)").run("login:" + name, "code:" + name);
    })();
  }
}
