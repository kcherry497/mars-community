import { describe, expect, test } from "bun:test";
import { createAllowlist, parseIp } from "./net.ts";

describe("allowlist", () => {
  const allow = createAllowlist(["127.0.0.0/8", "192.168.1.0/24", "100.64.0.0/10", "::1"]);

  test("admits configured ranges", () => {
    for (const ip of ["127.0.0.1", "127.9.9.9", "192.168.1.5", "100.90.120.13", "100.127.255.255", "::1"]) expect(allow(ip)).toBe(true);
  });

  test("rejects everything else", () => {
    for (const ip of ["192.168.2.5", "100.128.0.1", "8.8.8.8", "::2", "fe80::1", "", "garbage", "1.2.3"]) expect(allow(ip)).toBe(false);
    expect(allow(null)).toBe(false);
  });

  test("folds IPv4-mapped IPv6 to IPv4", () => {
    expect(allow("::ffff:192.168.1.5")).toBe(true);
    expect(allow("::ffff:10.0.0.1")).toBe(false);
    expect(parseIp("::ffff:127.0.0.1")).toEqual({ v6: false, value: 0x7f000001n });
  });

  test("parses IPv6 CIDRs", () => {
    const v6 = createAllowlist(["fd7a:115c:a1e0::/48"]);
    expect(v6("fd7a:115c:a1e0:ab12::1")).toBe(true);
    expect(v6("fd7a:115c:a1e1::1")).toBe(false);
  });

  test("rejects invalid entries at construction", () => {
    expect(() => createAllowlist(["10.0.0.0/33"])).toThrow();
    expect(() => createAllowlist(["nonsense"])).toThrow();
  });
});
