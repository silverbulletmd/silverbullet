import { expect, test, vi } from "vitest";
import type { SyscallDefinition } from "../system.ts";
import { netSyscalls, proxyFetch } from "./net.ts";

type Registry = Record<string, ReturnType<typeof vi.fn>>;

/** Calls `name` from `netSyscalls`, over a client with these services. */
function net(serviceRegistry: Registry) {
  const syscalls = netSyscalls({
    clientSystem: { serviceRegistry },
    httpSpacePrimitives: { url: "https://sb/.fs", authenticatedFetch: vi.fn() },
  } as any);
  return (name: string, ...args: unknown[]) =>
    (syscalls[name] as SyscallDefinition).callback({}, ...args);
}

test("net.writeURI passes its options on to the service", async () => {
  const invokeBestMatch = vi.fn(async () => undefined);
  const call = net({ invokeBestMatch });
  await call("net.writeURI", "https://h/P", "text", { conditional: true });
  await call("net.writeURI", "https://h/Q", "more");
  expect(invokeBestMatch.mock.calls).toEqual([
    [
      "net.writeURI:https://h/P",
      { conditional: true, uri: "https://h/P", content: "text" },
    ],
    ["net.writeURI:https://h/Q", { uri: "https://h/Q", content: "more" }],
  ]);
});

test("net.readURI passes the URI and options, leaving the options as they were", async () => {
  const invokeBestMatch = vi.fn(async () => "content");
  const options = { encoding: "utf-8" };
  expect(
    await net({ invokeBestMatch })("net.readURI", "https://h/R", options),
  ).toBe("content");
  expect(invokeBestMatch.mock.calls).toEqual([
    ["net.readURI:https://h/R", { encoding: "utf-8", uri: "https://h/R" }],
  ]);
  expect(options).toEqual({ encoding: "utf-8" });
});

test("net.listURI and net.deleteURI pass their options on to the service", async () => {
  const match = { id: "lister" };
  const discover = vi.fn(async () => [match]);
  const invoke = vi.fn(async () => []);
  const invokeBestMatch = vi.fn(async () => undefined);
  const call = net({ discover, invoke, invokeBestMatch });
  await call("net.listURI", "https://h/dir", { deep: true });
  await call("net.listURI", "https://h/other");
  await call("net.deleteURI", "https://h/dir/a", { force: true });
  await call("net.deleteURI", "https://h/dir/b");
  expect(discover.mock.calls).toEqual([
    ["net.listURI:https://h/dir", { deep: true, uri: "https://h/dir" }],
    ["net.listURI:https://h/other", { uri: "https://h/other" }],
  ]);
  expect(invoke.mock.calls).toEqual([
    [match, { deep: true, uri: "https://h/dir" }],
    [match, { uri: "https://h/other" }],
  ]);
  expect(invokeBestMatch.mock.calls).toEqual([
    ["net.deleteURI:https://h/dir/a", { force: true, uri: "https://h/dir/a" }],
    ["net.deleteURI:https://h/dir/b", { uri: "https://h/dir/b" }],
  ]);
});

test("net.listURI returns nil when no service can list", async () => {
  const invoke = vi.fn();
  const call = net({ discover: vi.fn(async () => []), invoke });
  expect(await call("net.listURI", "https://h/dir")).toBeNull();
  expect(invoke).not.toHaveBeenCalled();
});

test("proxyFetch's ok and status are the upstream's", async () => {
  const upstream = (code: string) =>
    new Response("Not here", {
      status: 200,
      headers: {
        "x-proxy-status-code": code,
        "x-proxy-header-content-type": "text/plain",
      },
    });
  const authenticatedFetch = vi.fn(async (_url: string) => upstream("404"));
  const client = {
    httpSpacePrimitives: { url: "https://sb/.fs", authenticatedFetch },
  };
  expect(await proxyFetch(client, "https://example.com/x")).toMatchObject({
    ok: false,
    status: 404,
    body: "Not here",
  });
  expect(authenticatedFetch.mock.calls[0][0]).toBe(
    "https://sb/.proxy/example.com/x",
  );
  authenticatedFetch.mockImplementation(async () => upstream("201"));
  expect(await proxyFetch(client, "https://example.com/x")).toMatchObject({
    ok: true,
    status: 201,
  });
});
