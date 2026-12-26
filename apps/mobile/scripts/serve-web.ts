// Serves the web export (dist/) and forwards /v1/* to a gateway, so the page and
// the API share one origin. The gateway sends no CORS headers, and the web build
// talks to the origin that served it (src/platform/native.web.ts).
//
// Listens on 127.0.0.1 only: the gateway's address allowlist sees this machine for
// every forwarded request, so the forwarder must not be reachable from elsewhere.
// Request headers (Authorization included) are forwarded, never logged.
//
// Usage (from apps/mobile, after `bunx expo export --platform web`):
//   bun run serve:web -- --gateway http://127.0.0.1:8811 [--port 8090] [--dist dist]
import { existsSync, statSync } from "node:fs";
import { join, normalize, resolve, sep } from "node:path";
import type { Server } from "bun";

export interface WebServerOptions {
  dist: string;
  gateway: string;
  port?: number;
}

/** Hop-by-hop headers that must not be copied between connections. */
// content-encoding too: Bun decompresses upstream bodies, so the header would no longer be true.
const HOP = new Set(["connection", "keep-alive", "transfer-encoding", "upgrade", "proxy-connection", "te", "trailer", "host", "content-length", "content-encoding"]);

function forwardHeaders(from: Headers): Headers {
  const out = new Headers();
  from.forEach((v, k) => {
    if (!HOP.has(k.toLowerCase())) out.set(k, v);
  });
  return out;
}

/** dist/<path>, or index.html for app routes; never a file outside dist/. */
function staticFile(dist: string, pathname: string): string {
  const rel = normalize(decodeURIComponent(pathname)).replace(/^([/\\])+/, "");
  const full = resolve(dist, rel);
  if (full !== dist && !full.startsWith(dist + sep)) return join(dist, "index.html");
  if (existsSync(full) && statSync(full).isFile()) return full;
  return join(dist, "index.html");
}

export function serveWeb(opts: WebServerOptions): Server<unknown> {
  const dist = resolve(opts.dist);
  if (!existsSync(join(dist, "index.html"))) throw new Error(`${dist}/index.html is missing: run \`bunx expo export --platform web\` first.`);
  const gateway = opts.gateway.replace(/\/+$/, "");
  return Bun.serve({
    hostname: "127.0.0.1",
    port: opts.port ?? 0,
    idleTimeout: 0,
    async fetch(req, server) {
      const url = new URL(req.url);
      if (url.pathname === "/v1" || url.pathname.startsWith("/v1/")) {
        server.timeout(req, 0); // event streams stay open; the gateway sends heartbeats
        const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
        try {
          const upstream = await fetch(`${gateway}${url.pathname}${url.search}`, { method: req.method, headers: forwardHeaders(req.headers), body, signal: req.signal, redirect: "manual" });
          return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: forwardHeaders(upstream.headers) });
        } catch {
          return Response.json({ error: { code: "bad_gateway", message: "The gateway did not answer." } }, { status: 502 });
        }
      }
      if (req.method !== "GET" && req.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
      return new Response(Bun.file(staticFile(dist, url.pathname)));
    },
  });
}

if (import.meta.main) {
  const arg = (name: string, fallback: string): string => {
    const i = process.argv.indexOf(`--${name}`);
    return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
  };
  const server = serveWeb({
    dist: arg("dist", resolve(import.meta.dir, "..", "dist")),
    gateway: arg("gateway", "http://127.0.0.1:8811"),
    port: Number(arg("port", "8090")),
  });
  console.log(`Web export on http://127.0.0.1:${server.port}/ (API forwarded to ${arg("gateway", "http://127.0.0.1:8811")})`);
}
