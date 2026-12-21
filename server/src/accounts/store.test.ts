import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { Accounts } from "./store";
test("local enrollment is single-use and cannot reset an existing password", async () => {
  const db = new Database(":memory:");
  try {
    let now = Date.now();
    const accounts = new Accounts(db, async () => { throw Error("mail offline"); }, () => now);
    const code = accounts.issueEnrollment("alpha");
    await expect(accounts.requestCode("alpha")).rejects.toThrow();
    await expect(accounts.setPassword("bravo",code,"example test passphrase")).rejects.toThrow();
    await accounts.setPassword("alpha",code,"example test passphrase");
    expect(() => accounts.issueEnrollment("alpha")).toThrow();
    await expect(accounts.setPassword("alpha",code,"second test passphrase")).rejects.toThrow();
    const expired = accounts.issueEnrollment("bravo");
    now += 24*3600_000;
    await expect(accounts.setPassword("bravo",expired,"example test passphrase")).rejects.toThrow();
  } finally { db.close(); }
});
test("mail proves ownership for first password and recovery; reset revokes only that user's devices", async () => {
  const codes = new Map<string, string>();
  let now = 100;
  const auth = new Accounts(
    new Database(":memory:"),
    async (name, code) => {
      codes.set(name, code);
    },
    () => now,
  );
  for (const name of ["alpha", "bravo"]) {
    await auth.requestCode(name);
    await auth.setPassword(name, codes.get(name), "a long example password");
    await expect(auth.setPassword(name, codes.get(name), "another long password")).rejects.toThrow(
      "invalid or expired",
    );
  }
  const a = await auth.login("ALPHA", "a long example password"),
    b = await auth.login("bravo", "a long example password");
  expect(auth.owner(a.token)).toBe("alpha");
  await auth.requestCode("alpha");
  await expect(auth.setPassword("charlie", codes.get("alpha"), "another long password")).rejects.toThrow();
  await auth.setPassword("alpha", codes.get("alpha"), "another long password");
  expect(auth.owner(a.token)).toBeUndefined();
  expect(auth.owner(b.token)).toBe("bravo");
  await auth.requestCode("charlie");
  now += 16 * 60000;
  await expect(auth.setPassword("charlie", codes.get("charlie"), "another long password")).rejects.toThrow();
  auth.logout(b.token);
  expect(auth.owner(b.token)).toBeUndefined();
});

import { accountHandler, type Backend } from "./front";
import { accountNames, type Username } from "./store";
test("every authenticated API path reaches only the signed-in account's gateway", async () => {
  const codes = new Map<string, string>();
  const accounts = new Accounts(new Database(":memory:"), async (n, c) => {
    codes.set(n, c);
  });
  const servers = accountNames.map((name) =>
    Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        return Response.json({
          name,
          path: new URL(req.url).pathname,
          valid: req.headers.get("authorization") === "Bearer internal-" + name,
        });
      },
    }),
  );
  try {
    const backends = Object.fromEntries(
      accountNames.map((n, i) => [n, { port: servers[i]!.port, token: "internal-" + n }]),
    ) as Record<Username, Backend>;
    const origin = "https://mars.example.test",
      handle = accountHandler(accounts, backends, origin);
    for (const name of accountNames) {
      await accounts.requestCode(name);
      await accounts.setPassword(name, codes.get(name), "my disposable password");
      const { token } = await accounts.login(name, "my disposable password");
      for (const path of [
        "/v1/sessions",
        "/v1/sessions/s_other/contents",
        "/v1/runs/r_other",
        "/v1/sessions/s_other/inputs/photo.png",
      ]) {
        const r = await handle(
          new Request(origin + path, { headers: { authorization: "Bearer " + token, "X-User": "other" } }),
        );
        expect(await r.json()).toEqual({ name, path, valid: true });
      }
    }
    expect((await handle(new Request(origin + "/v1/sessions"))).status).toBe(401);
  } finally {
    for (const server of servers) server.stop(true);
  }
});
