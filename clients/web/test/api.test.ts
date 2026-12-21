import { describe, expect, test } from "bun:test";
import { Api, inputUrl, isApiPath } from "../src/api.ts";

describe("inputs route", () => {
  test("inputUrl encodes the session id and the file name", () => {
    expect(inputUrl("s_1", "photo.png")).toBe("/v1/sessions/s_1/inputs/photo.png");
    expect(inputUrl("s_1", "my photo #1?.png")).toBe("/v1/sessions/s_1/inputs/my%20photo%20%231%3F.png");
    expect(inputUrl("s_1", "../x/y.png")).toBe("/v1/sessions/s_1/inputs/..%2Fx%2Fy.png");
  });
});

describe("authenticated blob fetches stay on the gateway", () => {
  test("isApiPath accepts only same-origin /v1/ paths", () => {
    expect(isApiPath("/v1/sessions/s_1/files/a.png")).toBe(true);
    for (const bad of ["https://evil.example/v1/x", "//evil.example/v1/x", "/\\evil.example", "v1/x", "/v2/x", "/v1/\nx", "blob:http://h/x"]) {
      expect(isApiPath(bad)).toBe(false);
    }
  });

  test("Api.blob never sends the token to a non-gateway URL", async () => {
    const seen: Array<{ path: string; auth: string | undefined }> = [];
    const api = new Api({
      getToken: () => "secret-token",
      onUnauthorized: () => {},
      fetchImpl: async (path, init) => {
        seen.push({ path, auth: (init.headers as Record<string, string>).Authorization });
        return new Response(new Blob(["png"], { type: "image/png" }));
      },
    });
    await expect(api.blob("https://evil.example/v1/sessions/s/files/x")).rejects.toThrow("non-gateway");
    expect(seen).toEqual([]);
    const b = await api.blob("/v1/sessions/s_1/inputs/x.png");
    expect(b.type).toBe("image/png");
    expect(seen).toEqual([{ path: "/v1/sessions/s_1/inputs/x.png", auth: "Bearer secret-token" }]);
  });
});
