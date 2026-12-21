import { describe, expect, test } from "bun:test";
import { localId, uuidV4 } from "../src/ids.ts";

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("ids", () => {
  test("uuidV4 works without crypto.randomUUID (insecure context)", () => {
    const original = crypto.randomUUID;
    Object.defineProperty(crypto, "randomUUID", { value: undefined, configurable: true });
    try {
      const id = uuidV4();
      expect(id).toMatch(UUID_V4);
    } finally {
      Object.defineProperty(crypto, "randomUUID", { value: original, configurable: true });
    }
  });

  test("version and variant bits are forced even for all-0xff bytes", () => {
    expect(uuidV4((b) => b.fill(0xff))).toBe("ffffffff-ffff-4fff-bfff-ffffffffffff");
    expect(uuidV4((b) => b.fill(0))).toBe("00000000-0000-4000-8000-000000000000");
  });

  test("ids are unique across many draws", () => {
    const seen = new Set(Array.from({ length: 2000 }, () => uuidV4()));
    expect(seen.size).toBe(2000);
    expect(localId()).toMatch(/^[0-9a-f]{16}$/);
  });
});
