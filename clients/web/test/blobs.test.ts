import { describe, expect, test } from "bun:test";
import { BlobCache, BlobCacheCleared, mimeEssence, NEUTRAL_MIME, safeBlob, safeBlobType } from "../src/blobs.ts";

function cache(opts: { maxBytes?: number; maxEntries?: number } = {}, fetchBlob?: (path: string) => Promise<Blob>) {
  const live = new Map<string, Blob>();
  const revoked: string[] = [];
  const fetched: string[] = [];
  let n = 0;
  const c = new BlobCache(
    fetchBlob ??
      (async (path) => {
        fetched.push(path);
        return new Blob(["x".repeat(Number(path.split("/").pop()) || 1)], { type: "image/png" });
      }),
    {
      ...opts,
      createUrl: (b) => {
        const u = `blob:t/${++n}`;
        live.set(u, b);
        return u;
      },
      revokeUrl: (u) => {
        live.delete(u);
        revoked.push(u);
      },
    },
  );
  return { c, live, revoked, fetched };
}

describe("safe blob types (blob: URLs run on the gateway origin)", () => {
  test("script-capable types become application/octet-stream", () => {
    for (const t of ["text/html", "text/html; charset=utf-8", "image/svg+xml", "application/xhtml+xml", "text/xml", "application/javascript", "text/plain", "", "TEXT/HTML"]) {
      expect(safeBlobType(t)).toBe(NEUTRAL_MIME);
    }
  });

  test("the inline types the gateway serves keep their (normalized) type", () => {
    expect(safeBlobType("image/png")).toBe("image/png");
    expect(safeBlobType("Image/JPEG; foo=bar")).toBe("image/jpeg");
    expect(safeBlobType("application/pdf")).toBe("application/pdf");
    expect(mimeEssence(" image/webp ;x")).toBe("image/webp");
  });

  test("safeBlob re-wraps the bytes unchanged under the safe type", async () => {
    const html = new Blob(["<script>alert(1)</script>"], { type: "text/html" });
    const out = safeBlob(html);
    expect(out.type).toBe(NEUTRAL_MIME);
    expect(await out.text()).toBe("<script>alert(1)</script>");
    const png = new Blob(["png"], { type: "image/png" });
    expect(safeBlob(png)).toBe(png);
  });

  test("every URL the cache creates carries a safe type", async () => {
    const { c, live } = cache({}, async () => new Blob(["<svg/>"], { type: "image/svg+xml" }));
    const r = await c.get("/v1/sessions/s/files/x.svg");
    expect(r.type).toBe(NEUTRAL_MIME);
    expect(live.get(r.url)?.type).toBe(NEUTRAL_MIME);
  });
});

describe("BlobCache bounds and keys", () => {
  test("one fetch per path+version; a new version is fetched again", async () => {
    const { c, fetched } = cache();
    const [a, b] = await Promise.all([c.get("/v1/a/1", "v1"), c.get("/v1/a/1", "v1")]);
    expect(a.url).toBe(b.url);
    await c.get("/v1/a/1", "v2");
    expect(fetched).toEqual(["/v1/a/1", "/v1/a/1"]);
  });

  test("evicts least-recently-used entries past the byte budget and revokes their URLs", async () => {
    const { c, live, revoked } = cache({ maxBytes: 250 });
    const a = await c.get("/v1/a/100");
    const b = await c.get("/v1/b/100");
    await c.get("/v1/a/100"); // touch a: b is now least recent
    const d = await c.get("/v1/d/100");
    expect(revoked).toEqual([b.url]);
    expect(live.has(a.url) && live.has(d.url)).toBe(true);
    expect(c.size).toBe(200);
    expect(c.count).toBe(2);
  });

  test("evicts past the entry budget", async () => {
    const { c, revoked } = cache({ maxEntries: 2 });
    const first = await c.get("/v1/x/1");
    await c.get("/v1/y/1");
    await c.get("/v1/z/1");
    expect(revoked).toEqual([first.url]);
    expect(c.count).toBe(2);
  });

  test("a single file over the budget is still returned (and evicted on the next insert)", async () => {
    const { c, live } = cache({ maxBytes: 10 });
    const big = await c.get("/v1/big/50");
    expect(live.has(big.url)).toBe(true);
    await c.get("/v1/small/5");
    expect(live.has(big.url)).toBe(false);
  });

  test("failed fetches are not cached", async () => {
    let fail = true;
    const { c } = cache({}, async () => {
      if (fail) throw new Error("503");
      return new Blob(["ok"], { type: "image/png" });
    });
    await expect(c.get("/v1/f")).rejects.toThrow("503");
    fail = false;
    expect((await c.get("/v1/f")).type).toBe("image/png");
  });

  test("revokeAll revokes everything, and a fetch finishing afterwards is revoked, not leaked", async () => {
    let release!: (b: Blob) => void;
    const { c, live } = cache({}, (path) =>
      path === "/v1/slow" ? new Promise<Blob>((r) => (release = r)) : Promise.resolve(new Blob(["p"], { type: "image/png" })),
    );
    const fast = await c.get("/v1/fast");
    const local = c.track("blob:t/local");
    live.set(local, new Blob());
    const slow = c.get("/v1/slow");
    c.revokeAll();
    expect(live.has(fast.url)).toBe(false);
    expect(live.has(local)).toBe(false);
    release(new Blob(["late"], { type: "image/png" }));
    await expect(slow).rejects.toBeInstanceOf(BlobCacheCleared);
    expect(live.size).toBe(0);
    expect(c.size).toBe(0);
  });
});
