import { afterEach, expect, test, vi } from "vitest";
import { api } from "./api.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

test("login displays the retry message while other 429s still reject", async () => {
  const body = { status: "error", error: "Try again in 30 seconds." };
  vi.stubGlobal("fetch", () =>
    Promise.resolve(Response.json(body, { status: 429 })),
  );
  await expect(api("POST", "api/login", {})).resolves.toEqual(body);
  await expect(api("GET", "api/spaces")).rejects.toBeDefined();
});
