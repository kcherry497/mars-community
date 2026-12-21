import { expect, test } from "bun:test";
import { newAttachmentId, newMessageId, newRunId, newSessionId } from "./ids.ts";

test("message ids are OpenCode-shaped and ascending within and across milliseconds", () => {
  const ids = [newMessageId(1_700_000_000_000), newMessageId(1_700_000_000_000), newMessageId(1_700_000_000_001)];
  for (const id of ids) expect(id).toMatch(/^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
  const prefixes = ids.map((id) => id.slice(0, 16));
  expect([...prefixes].sort()).toEqual(prefixes);
  expect(new Set(prefixes).size).toBe(3);
});

test("entity ids carry their prefixes", () => {
  expect(newSessionId()).toMatch(/^s_[0-9A-Za-z]{20}$/);
  expect(newRunId()).toMatch(/^r_/);
  expect(newAttachmentId()).toMatch(/^a_/);
});
