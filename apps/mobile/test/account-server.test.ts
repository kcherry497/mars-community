import { expect, test } from "bun:test";
import { accountScope, serverOrigin } from "../src/lib/account-server";
import { MemoryStore } from "../src/lib/kv";

test("server addresses are HTTPS origins and retain a custom port", () => {
  expect(serverOrigin(" https://SERVER.example:8443/ ")).toBe("https://server.example:8443");
  for (const bad of ["http://example.com", "https://user@example.com", "https://example.com/downloads/", "https://example.com/?token=x", "https://example.com/#x"]) {
    expect(() => serverOrigin(bad)).toThrow();
  }
});

test("switching servers cannot reuse a namesake's drafts or artifact cache", () => {
  const store = new MemoryStore();
  let next = 0;
  const scope = (server: string, username: string) => accountScope(store, server, username, "https://first.test", () => String(++next));
  expect(scope("https://first.test", "owner")).toBe("owner");
  const remote = scope("https://second.test", "owner");
  expect(remote).not.toBe("owner");
  expect(scope("https://second.test", "owner")).toBe(remote);
  expect(scope("https://third.test", "owner")).not.toBe(remote);
  expect(scope("https://second.test", "another")).not.toBe(remote);
});
