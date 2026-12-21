import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { ApiError, errorResponse, json, readJson } from "../http";
import { bearerToken } from "../auth";
import { Accounts, accountNames, type Username } from "./store";

export interface Backend {
  port: number;
  token: string;
}
export interface AccountConfig {
  origin: string;
  port: number;
  database: string;
  sender: string;
  sendmail?: string;
  users: Record<Username, { port: number; tokenFile: string; email?: string }>;
}
export function accountHandler(accounts: Accounts, backends: Record<Username, Backend>, origin: string, emailRecovery = true) {
  if (new URL(origin).protocol !== "https:") throw Error("Account origin requires HTTPS");
  if (new Set(Object.values(backends).map((b) => b.port)).size !== accountNames.length)
    throw Error("Each account needs a separate gateway");
  return async (req: Request): Promise<Response> => {
    try {
      const u = new URL(req.url);
      const requestOrigin = req.headers.get("origin");
      if (requestOrigin && requestOrigin !== origin)
        throw new ApiError(403, "origin", "Request origin is not allowed.");
      const token = bearerToken(req.headers.get("authorization")) ?? "";
      if (u.pathname === "/v1/health") return json({ ok: true, accounts: true, emailRecovery });
      if (u.pathname.startsWith("/v1/account/")) {
        if (req.method !== "POST") throw new ApiError(405, "method", "Use POST.");
        const body = await readJson<Record<string, unknown>>(req, 4096);
        if (!body || typeof body !== "object") throw new ApiError(400, "request", "Invalid request.");
        switch (u.pathname) {
          case "/v1/account/login":
            return json(await accounts.login(body.username, body.password));
          case "/v1/account/request-code":
            await accounts.requestCode(body.username);
            return json({ ok: true });
          case "/v1/account/password":
            await accounts.setPassword(body.username, body.code, body.password);
            return json({ ok: true });
          case "/v1/account/logout":
            accounts.logout(token);
            return json({ ok: true });
          default:
            throw new ApiError(404, "not_found", "No such route.");
        }
      }
      const api = u.pathname.startsWith("/v1/");
      if (
        !api &&
        !(
          (req.method === "GET" || req.method === "HEAD") &&
          (u.pathname === "/" || /^\/[a-zA-Z0-9_.-]+\.(html|js|css|png|ico)$/.test(u.pathname))
        )
      )
        throw new ApiError(404, "not_found", "No such route.");
      const owner = api ? accounts.owner(token) : accountNames[0]!;
      if (!owner) throw new ApiError(401, "unauthorized", "Sign in.");
      const backend = backends[owner];
      const headers = new Headers();
      for (const key of ["content-type", "accept", "last-event-id", "if-none-match", "range"]) {
        const value = req.headers.get(key);
        if (value) headers.set(key, value);
      }
      if (api) headers.set("Authorization", "Bearer " + backend.token);
      const target = new URL("http://127.0.0.1:" + backend.port);
      target.pathname = u.pathname;
      target.search = u.search;
      const response = await fetch(target, {
        method: req.method,
        headers,
        body: req.body,
        redirect: "error",
        signal: req.signal,
      });
      if (!api || !response.body || !response.headers.get("content-type")?.startsWith("text/event-stream"))
        return response;
      const reader = response.body.getReader();
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const chunk = await reader.read();
            if (chunk.done || accounts.owner(token) !== owner) {
              controller.close();
              await reader.cancel();
            } else controller.enqueue(chunk.value);
          } catch (err) {
            controller.error(err);
          }
        },
        cancel(reason) {
          return reader.cancel(reason);
        },
      });
      return new Response(stream, { status: response.status, headers: response.headers });
    } catch (err) {
      return errorResponse(
        err instanceof ApiError ? err : new ApiError(503, "unavailable", "MARS is temporarily unavailable."),
      );
    }
  };
}

if (import.meta.main) {
  const cfg: AccountConfig = JSON.parse(readFileSync(process.argv[2]!, "utf8"));
  const backends = {} as Record<Username, Backend>;
  const emails = new Set<string>();
  for (const name of accountNames) {
    const user = cfg.users[name];
    if (
      !user ||
      !Number.isInteger(user.port) ||
      (user.email !== undefined && (!/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(user.email) ||
      emails.has(user.email.toLowerCase())))
    )
      throw Error("Configure one distinct recovery mailbox and gateway per account.");
    if(user.email) emails.add(user.email.toLowerCase());
    const token = readFileSync(user.tokenFile, "utf8").trim();
    if (!bearerToken("Bearer " + token)) throw Error("Invalid gateway credential");
    backends[name] = { port: user.port, token };
  }
  if (!/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(cfg.sender)) throw Error("Invalid sender address");
  const accounts = new Accounts(new Database(cfg.database, { create: true }), async (name, code) => {
    const to = cfg.users[name].email;
    if(!to || !cfg.sendmail)throw Error("Email recovery is not configured.");
    const message = [
      "From: " + cfg.sender,
      "To: " + to,
      "Subject: Your MARS password code",
      "Content-Type: text/plain; charset=UTF-8",
      "",
      "Enter this single-use code in MARS to set your password for " + name + ":",
      code,
      "It expires in 15 minutes.",
      "If you did not request this code, you can ignore this message.",
      "",
    ].join("\r\n");
    const child = Bun.spawn([cfg.sendmail, "-t", "-i"], {
      stdin: new Blob([message]),
      stdout: "ignore",
      stderr: "ignore",
    });
    const timer = setTimeout(() => child.kill(), 15000);
    try {
      if ((await child.exited) !== 0) throw Error("Mail transport failed");
    } finally {
      clearTimeout(timer);
    }
  });
  const handle = accountHandler(accounts, backends, cfg.origin, Boolean(cfg.sendmail && emails.size));
  Bun.serve({
    hostname: process.env.MARS_BIND ?? new URL(cfg.origin).hostname,
    tls: { cert: Bun.file("/etc/mars/tls/server.crt"), key: Bun.file("/etc/mars/tls/server.key") },
    port: cfg.port,
    idleTimeout: 0,
    maxRequestBodySize: 40 * 1024 * 1024,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/downloads") return Response.redirect(cfg.origin + "/downloads/", 302);
      if (!path.startsWith("/downloads/")) return handle(req);
      if (req.method !== "GET" && req.method !== "HEAD") return new Response(null, {status:405});
      const files: Record<string,string> = {"/downloads/":"index.html","/downloads/MARS-Setup.exe":"MARS-Setup.exe","/downloads/mars-desktop-amd64.deb":"mars-desktop-amd64.deb","/downloads/SHA256SUMS":"SHA256SUMS"};
      if (!Object.hasOwn(files,path)) return new Response(null,{status:404});
      const file = Bun.file("/opt/mars/current/downloads/" + files[path]);
      return new Response(req.method === "HEAD" ? null : file,{headers:{"Content-Length":String(file.size),"Content-Type":path === "/downloads/" ? "text/html; charset=utf-8" : "application/octet-stream","X-Content-Type-Options":"nosniff"}});
    },
  });
}
