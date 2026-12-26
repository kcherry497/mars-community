import { afterAll, describe, expect, test } from "bun:test";
import type { Artifact } from "@ia/shared";
import { Api, type AuthorizedTarget } from "../src/lib/api";
import { artifactKind, attachmentPreviewable, cacheSegments, FileCache, httpStatusOf, mimeEssence, utiFor, type CacheStore } from "../src/lib/artifacts";
import { Connection } from "../src/lib/connection";
import { ApiHttpError } from "../src/lib/errors";
import { MemoryStore } from "../src/lib/kv";
import { buildUploadForm, parseUploadResult, planUpload, UPLOAD_FIELD } from "../src/lib/upload";
import { FakeGateway, PNG, TOKEN } from "./fakeGateway";

const gw = new FakeGateway();
afterAll(() => gw.stop());

function api(): Api {
  const connection = new Connection({ endpoints: () => [gw.base], fetchImpl: (u, i) => fetch(u, i), store: new MemoryStore(), sleep: async () => {}, now: () => 0 });
  return new Api({ endpoints: connection, getToken: () => TOKEN, onUnauthorized: () => {}, fetchImpl: (u, i) => fetch(u, i) });
}

describe("uploads", () => {
  test("the plan names multipart field 'file' and keeps the token in headers only", () => {
    const plan = planUpload({ url: "http://h:1/v1/sessions/s_1/uploads", headers: { Authorization: "Bearer t" } }, { name: "a.png", mime: "image/png" });
    expect(plan.fieldName).toBe("file");
    expect(UPLOAD_FIELD).toBe("file");
    expect(plan.url).not.toContain("Bearer");
    expect(plan.headers).toEqual({ Authorization: "Bearer t" });
  });

  test("parseUploadResult: 201 → attachment; errors keep the gateway code", () => {
    const att = { id: "a_1", sessionId: "s", name: "a.png", mime: "image/png", size: 1, sha256: "", createdAt: 0 };
    expect(parseUploadResult(201, JSON.stringify({ attachment: att })).attachment.id).toBe("a_1");
    const e415 = (() => {
      try {
        parseUploadResult(415, JSON.stringify({ error: { code: "unsupported_media_type", message: "nope" } }));
      } catch (e) {
        return e as ApiHttpError;
      }
    })();
    expect(e415?.status).toBe(415);
    expect(e415?.code).toBe("unsupported_media_type");
    expect(() => parseUploadResult(500, "<html>")).toThrow("HTTP 500");
    expect(() => parseUploadResult(200, "{}")).toThrow("not understood");
  });

  test("a multipart upload through fetch reaches the gateway as field 'file' with name and type", async () => {
    const a = api();
    const { session } = await a.createSession({});
    const res = await a.uploadForm(session.id, buildUploadForm(PNG, { name: "probe.png", mime: "image/png" }));
    expect(res.attachment.name).toBe("probe.png");
    expect(res.attachment.mime).toBe("image/png");
    expect(res.attachment.size).toBe(PNG.length);
  });
});

describe("artifacts", () => {
  test("kinds: inline images, PDF, everything else via the share sheet", () => {
    expect(artifactKind("image/png")).toBe("image");
    expect(artifactKind("IMAGE/JPEG; q=1")).toBe("image");
    expect(artifactKind("application/pdf")).toBe("pdf");
    expect(artifactKind("image/svg+xml")).toBe("other");
    expect(artifactKind("text/html")).toBe("other");
    expect(mimeEssence("Text/Plain; charset=utf-8")).toBe("text/plain");
    expect(utiFor("application/pdf")).toBe("com.adobe.pdf");
    expect(utiFor("application/x-unknown")).toBeUndefined();
  });

  test("sent HEIC photos get a thumbnail on iOS (native HEIC), not in browsers; server artifacts stay png/jpeg/webp/gif", () => {
    expect(attachmentPreviewable("image/heic", "ios")).toBe(true);
    expect(attachmentPreviewable("IMAGE/HEIC", "ios")).toBe(true);
    expect(attachmentPreviewable("image/heic", "web")).toBe(false);
    expect(attachmentPreviewable("image/jpeg", "web")).toBe(true);
    expect(attachmentPreviewable("application/pdf", "ios")).toBe(false);
    expect(artifactKind("image/heic")).toBe("other");
  });

  test("cache paths are safe segments that keep the real file name last", () => {
    expect(cacheSegments("s_1", "files", "5-10", "../evil/name.png")).toEqual(["s_1", "files", "5-10", "_evil_name.png"]);
  });

  test("httpStatusOf reads the native downloader's error text", () => {
    expect(httpStatusOf(new Error("UnableToDownloadException: response has status 404"))).toBe(404);
    expect(httpStatusOf(new Error("server returned HTTP 401"))).toBe(401);
    expect(httpStatusOf(new Error("The network connection was lost."))).toBeNull();
  });

  /** CacheStore backed by a Map, downloading with fetch + the given headers (what the phone does natively). */
  function memStore() {
    const files = new Map<string, Uint8Array>();
    const downloads: AuthorizedTarget[] = [];
    const store: CacheStore = {
      lookup: (segs) => (files.has(segs.join("/")) ? `file:///cache/${segs.join("/")}` : null),
      download: async (target, segs) => {
        downloads.push(target);
        const res = await fetch(target.url, { headers: target.headers });
        if (!res.ok) throw new Error(`UnableToDownloadException: response has status ${res.status}`);
        files.set(segs.join("/"), new Uint8Array(await res.arrayBuffer()));
        return `file:///cache/${segs.join("/")}`;
      },
    };
    return { store, files, downloads };
  }

  test("an artifact is fetched once WITH the Authorization header into the cache, then served locally", async () => {
    const a = api();
    const { session } = await a.createSession({});
    const ev = gw.emit(session.id, { type: "artifact", runId: null, artifact: { name: "chart.png", mime: "image/png", size: PNG.length, createdAt: 7, url: "" } });
    const artifact = (ev as { artifact: Artifact }).artifact;
    const m = memStore();
    const cache = new FileCache(m.store, (p) => a.authorized(p));
    const [u1, u2] = await Promise.all([cache.artifact(session.id, artifact), cache.artifact(session.id, artifact)]);
    const u3 = await cache.artifact(session.id, artifact);
    expect(u1).toBe(`file:///cache/${session.id}/files/7-${PNG.length}/chart.png`);
    expect(u2).toBe(u1);
    expect(u3).toBe(u1);
    expect(m.downloads.length).toBe(1);
    expect(m.downloads[0]!.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(m.downloads[0]!.url).not.toContain(TOKEN);
    expect(Array.from(m.files.values())[0]).toEqual(PNG);
  });

  test("download failures map to ApiHttpError; 401 reaches the sign-out hook; bad URLs are refused", async () => {
    const a = api();
    const statuses: number[] = [];
    const m = memStore();
    const cache = new FileCache(m.store, (p) => a.authorized(p), { onStatus: (s) => statuses.push(s) });
    const missing: Artifact = { name: "nope.png", mime: "image/png", size: 1, createdAt: 1, url: "/v1/sessions/s_missing/files/nope.png" };
    const err = (await cache.artifact("s_missing", missing).catch((e) => e)) as ApiHttpError;
    expect(err.status).toBe(404);
    expect(statuses).toEqual([404]);
    await expect(cache.artifact("s", { ...missing, url: "https://evil.example/v1/x" })).rejects.toThrow("non-gateway");
    expect(m.downloads.length).toBe(1);
  });
});
