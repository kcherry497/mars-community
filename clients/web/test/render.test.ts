import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { AppEvent, Artifact, ChatMessage } from "@ia/shared";
import { BlobCache, NEUTRAL_MIME } from "../src/blobs.ts";
import { artifactVersion, renderBadge, Transcript } from "../src/render.ts";
import { FakeElement, FakeIntersectionObserver, fakeDocument, flush, installFakeDom, type DomEnv } from "./fakedom.ts";

const SID = "s_1";

interface Fetched {
  path: string;
}

/** A Transcript wired to a BlobCache whose "network" is a map of path → Blob. */
function setup(files: Record<string, Blob>) {
  const fetched: Fetched[] = [];
  const urls = new Map<string, Blob>();
  let n = 0;
  const blobs = new BlobCache(
    async (path) => {
      fetched.push({ path });
      const b = files[path];
      if (!b) throw new Error(`404 ${path}`);
      return b;
    },
    {
      createUrl: (b) => {
        const u = `blob:test/${++n}`;
        urls.set(u, b);
        return u;
      },
      revokeUrl: (u) => void urls.delete(u),
    },
  );
  const container = new FakeElement("section");
  fakeDocument.body.append(container);
  const notes: string[] = [];
  const t = new Transcript(container as unknown as HTMLElement, blobs, (m) => notes.push(m));
  t.sessionId = SID;
  return { t, container, fetched, urls, notes, blobs };
}

const artifact = (name: string, mime: string, extra: Partial<Artifact> = {}): Artifact => ({
  name,
  mime,
  size: 10,
  createdAt: 1000,
  url: `/v1/sessions/${SID}/files/${encodeURIComponent(name)}`,
  ...extra,
});

const artifactEvent = (a: Artifact, seq = 1): AppEvent => ({ type: "artifact", seq, sessionId: SID, at: 0, runId: "r_1", artifact: a });

function buttonByText(root: FakeElement, text: string): FakeElement {
  const b = root.querySelectorAll("button").find((x) => x.textContent === text);
  if (!b) throw new Error(`no button "${text}"`);
  return b;
}

let env: DomEnv;
afterEach(() => env.restore());

describe("artifacts", () => {
  beforeEach(() => {
    env = installFakeDom();
  });

  test("non-image artifacts are not fetched until clicked (no prefetch of every file in history)", async () => {
    const files: Record<string, Blob> = {};
    const history: ChatMessage[] = [];
    for (let i = 0; i < 20; i++) {
      const a = artifact(`report-${i}.csv`, "text/csv");
      files[a.url] = new Blob(["a,b"], { type: "text/csv" });
      history.push({ id: `m${i}`, role: "assistant", createdAt: i, parts: [{ type: "artifact", artifact: a }] });
    }
    const { t, container, fetched } = setup(files);
    t.load(history);
    await flush();
    expect(fetched).toEqual([]);
    expect(container.querySelectorAll("a")).toEqual([]); // no blob: anchors sitting in the page

    buttonByText(container, "Download").click();
    await flush();
    expect(fetched.map((f) => f.path)).toEqual([`/v1/sessions/${SID}/files/report-0.csv`]);
  });

  test("an HTML artifact downloads as application/octet-stream through a transient anchor", async () => {
    const a = artifact("page.html", "text/html");
    const { t, container, urls } = setup({ [a.url]: new Blob(["<script>steal(localStorage)</script>"], { type: "text/html; charset=utf-8" }) });
    t.apply(artifactEvent(a));
    buttonByText(container, "Download").click();
    await flush();
    const anchor = FakeElement.clicks.find((e) => e.tagName === "A");
    expect(anchor).toBeDefined();
    expect(anchor!.getAttribute("download")).toBe("page.html");
    expect(urls.get(anchor!.href)?.type).toBe(NEUTRAL_MIME);
    expect(anchor!.isConnected).toBe(false); // removed right after the click
  });

  test("Open PDF opens the tab synchronously in the click, then navigates it to the blob", async () => {
    const a = artifact("doc.pdf", "application/pdf");
    const { t, container, urls } = setup({ [a.url]: new Blob(["%PDF-1.7"], { type: "application/pdf" }) });
    t.apply(artifactEvent(a));
    buttonByText(container, "Open PDF").click();
    expect(env.opened.length).toBe(1); // before any await: not popup-blocked
    expect(env.opened[0]!.opener).toBeNull();
    await flush();
    expect(urls.get(env.opened[0]!.location.href)?.type).toBe("application/pdf");
  });

  test("an image artifact whose bytes come back as SVG is not rendered", async () => {
    const a = artifact("chart.png", "image/png");
    const { t, container, urls } = setup({ [a.url]: new Blob(["<svg onload=alert(1)>"], { type: "image/svg+xml" }) });
    t.apply(artifactEvent(a));
    await flush();
    const img = container.querySelector(".artifact-img")!;
    expect(img.src).toBe("");
    expect(container.textContent).toContain("Could not load image");
    for (const b of urls.values()) expect(b.type).toBe(NEUTRAL_MIME);
  });

  test("a rewritten artifact (same name, new createdAt) is fetched again, not served stale", async () => {
    const a1 = artifact("plot.png", "image/png", { createdAt: 1000, size: 3 });
    const a2 = artifact("plot.png", "image/png", { createdAt: 2000, size: 4 });
    expect(artifactVersion(a1)).not.toBe(artifactVersion(a2));
    const { t, fetched } = setup({ [a1.url]: new Blob(["png"], { type: "image/png" }) });
    t.apply(artifactEvent(a1, 1));
    await flush();
    t.apply(artifactEvent(a2, 2));
    await flush();
    expect(fetched.length).toBe(2);
  });
});

describe("attachment thumbnails after a reload", () => {
  test("image attachments in history are fetched from the inputs route into blob URLs", async () => {
    env = installFakeDom();
    const path = `/v1/sessions/${SID}/inputs/${encodeURIComponent("my photo #1.png")}`;
    const { t, container, fetched, urls } = setup({ [path]: new Blob(["png"], { type: "image/png" }) });
    t.load([
      {
        id: "u1",
        role: "user",
        createdAt: 0,
        parts: [
          { type: "attachment", attachment: { id: "a_1", name: "my photo #1.png", mime: "image/png", size: 3 } },
          { type: "attachment", attachment: { id: "a_2", name: "notes.pdf", mime: "application/pdf", size: 9 } },
        ],
      },
    ]);
    await flush();
    expect(fetched.map((f) => f.path)).toEqual([path]); // the PDF chip is not fetched
    const img = container.querySelector(".attachment-thumb")!;
    expect(urls.get(img.src)?.type).toBe("image/png");
    const [photoChip, pdfChip] = container.querySelectorAll(".attachment");
    const btn = container.querySelector(".thumb-btn")!;
    expect(btn.hidden).toBe(true); // 📎 icon until decoded
    expect(photoChip!.querySelector(".file-icon")).not.toBeNull();
    img.dispatch("load");
    expect(btn.hidden).toBe(false);
    expect(photoChip!.querySelector(".file-icon")).toBeNull();
    expect(pdfChip!.querySelector(".file-icon")).not.toBeNull(); // non-images keep the icon, no thumbnail
    expect(pdfChip!.querySelector(".thumb-btn")).toBeNull();
    // Tapping the thumbnail opens the cached image (no second fetch).
    btn.click();
    await flush();
    expect(fetched.length).toBe(1);
    expect(env.opened[0]!.location.href).toBe(img.src);
  });

  test("a thumbnail whose blob URL was revoked (LRU eviction) before decoding is fetched once more", async () => {
    env = installFakeDom();
    const path = `/v1/sessions/${SID}/inputs/a.png`;
    const { t, container, fetched, blobs } = setup({ [path]: new Blob(["png"], { type: "image/png" }) });
    t.load([{ id: "u1", role: "user", createdAt: 0, parts: [{ type: "attachment", attachment: { id: "a_1", name: "a.png", mime: "image/png", size: 3 } }] }]);
    await flush();
    const img = container.querySelector(".attachment-thumb")!;
    // Simulate the browser failing to decode a revoked URL: the cache entry is gone, so it refetches.
    blobs.revokeAll();
    img.dispatch("error");
    await flush();
    expect(fetched.length).toBe(2);
    expect(img.src).not.toBe("");
  });

  test("thumbnails load lazily: nothing is fetched until the chip scrolls into view", async () => {
    env = installFakeDom({ intersectionObserver: true });
    const path = `/v1/sessions/${SID}/inputs/cat.jpg`;
    const { t, container, fetched } = setup({ [path]: new Blob(["jpg"], { type: "image/jpeg" }) });
    t.load([{ id: "u1", role: "user", createdAt: 0, parts: [{ type: "attachment", attachment: { id: "a_1", name: "cat.jpg", mime: "image/jpeg", size: 3 } }] }]);
    await flush();
    expect(fetched).toEqual([]);
    FakeIntersectionObserver.reveal(container.querySelector(".attachment")!);
    await flush();
    expect(fetched.map((f) => f.path)).toEqual([path]);
  });

  test("a local preview from this tab is used without fetching", async () => {
    env = installFakeDom();
    const { t, container, fetched } = setup({});
    t.previews.set("a_1", "blob:local/preview");
    t.load([{ id: "u1", role: "user", createdAt: 0, parts: [{ type: "attachment", attachment: { id: "a_1", name: "x.png", mime: "image/png", size: 3 } }] }]);
    await flush();
    expect(fetched).toEqual([]);
    expect(container.querySelector(".attachment-thumb")!.src).toBe("blob:local/preview");
  });
});

describe("stop-reason explanations", () => {
  beforeEach(() => {
    env = installFakeDom();
  });

  test("the run note for an interrupted run explains its stop reason and keeps the detail as text", () => {
    const { t, container } = setup({});
    t.apply({
      type: "run.status",
      seq: 1,
      sessionId: SID,
      at: 0,
      runId: "r_1",
      status: "interrupted",
      stopReason: "turn_deadline",
      detail: "<b>stopped</b> after 10 minutes",
    });
    const note = container.querySelector(".run-note")!;
    expect(note.textContent).toContain("whole turn, including any recovery attempt");
    expect(note.textContent).toContain("<b>stopped</b> after 10 minutes"); // text node, not HTML
    expect(note.innerHTML).toBe("");
  });

  test("a recovering run says a corrective attempt is under way", () => {
    const { t, container } = setup({});
    t.apply({ type: "run.status", seq: 1, sessionId: SID, at: 0, runId: "r_1", status: "recovering", stopReason: "generation_deadline", detail: null });
    expect(container.querySelector(".run-note")!.textContent).toBe("Recovering: One attempt ran past its time limit. Trying a corrective attempt.");
  });

  test("the badge tooltip and label carry the explanation", () => {
    const badge = new FakeElement("span");
    renderBadge(badge as unknown as HTMLElement, { status: "interrupted", stopReason: "restart_reconcile", detail: "gateway restarted before dispatch was confirmed" });
    expect(badge.textContent).toBe("Interrupted");
    expect(badge.title).toContain("The gateway restarted before it could confirm");
    expect(badge.getAttribute("aria-label")).toContain(badge.title);
    renderBadge(badge as unknown as HTMLElement, null);
    expect(badge.hidden).toBe(true);
  });
});

import { toolLabel } from "../src/render.ts";
describe("tool labels", () => {
  test("MCP prefix is stripped and known tools get readable labels", () => {
    expect(toolLabel("ia_create_pdf", "running")).toBe("Creating PDF");
    expect(toolLabel("ia_describe_image", "completed")).toBe("Looked at the image");
    expect(toolLabel("read", "completed")).toBe("Read file");
  });
  test("unknown tools fall back to spaced names", () => {
    expect(toolLabel("ia_new_tool", "running")).toBe("new tool");
  });
});
