import { afterEach, expect, test, vi } from "vitest";
import type { ClientCore } from "./client_core.ts";
import { ClientSystem } from "./client_system.ts";
import { Config } from "./config.ts";
import { DataStore } from "./data/datastore.ts";
import { MemoryKvPrimitives } from "./data/memory_kv_primitives.ts";
import { DataStoreMQ } from "./data/mq.datastore.ts";
import { ObjectIndex } from "./data/object_index.ts";
import { EventInterest } from "./event_interest.ts";
import { EventHook } from "./plugos/hooks/event.ts";
import { evalRuntimeLuaExpression } from "./runtime_eval.ts";
import type { Space } from "./space.ts";
import type { Tooling } from "./tooling_fetch.ts";

const domGlobals = ["document", "window"] as const;

// Absent rather than throwing: dependencies such as @codemirror/view probe
// `typeof document` at load, which is fine without a DOM.
function removeDomGlobals(): () => void {
  const saved = domGlobals.map(
    (name) =>
      [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  for (const name of domGlobals) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      get: () => undefined,
    });
  }
  return () => {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (globalThis as Record<string, unknown>)[name];
    }
  };
}

let restoreDom: (() => void) | undefined;
afterEach(() => {
  restoreDom?.();
  restoreDom = undefined;
});

test("client_system.ts loads without document or window", async () => {
  vi.resetModules();
  restoreDom = removeDomGlobals();
  await expect(import("./client_system.ts")).resolves.toBeDefined();
});

/** A ClientSystem over a made-up headless client, booted with `tooling`. */
async function bootClientSystem(
  tooling: Tooling,
  extra: Record<string, unknown> = {},
) {
  const config = new Config();
  const eventHook = new EventHook(config);
  const ds = new DataStore(new MemoryKvPrimitives());
  const mq = new DataStoreMQ(ds, eventHook);
  const objectIndex = new ObjectIndex(ds, config, eventHook, mq);
  const space = {
    readPage: async (name: string) => {
      if (name !== "index") throw new Error("Not found");
      return { text: "# Hello", meta: { name: "index" } };
    },
  } as unknown as Space;
  const core = {
    baseUrl: "http://localhost:3000/",
    bootConfig: {},
    config,
    space,
    objectIndex,
    eventHook,
    eventInterest: new EventInterest(eventHook),
    mq,
    pageListSource: "none",
    fullIndexCompleted: false,
    fullSyncCompleted: false,
    fetchTooling: async () => tooling,
    adoptIndexedPageList: async () => {},
    settleIndexedRender: () => {},
    loadCustomStyles: async () => {},
    ...extra,
  } as unknown as ClientCore;

  const clientSystem = new ClientSystem(
    core,
    mq,
    ds,
    eventHook,
    objectIndex,
    false,
  );
  core.clientSystem = clientSystem;
  clientSystem.init();
  await clientSystem.loadLuaScripts(tooling);
  return { env: clientSystem.spaceLuaEnv.env, config };
}

function toolingWith(code: string): Tooling {
  return {
    scripts: [
      {
        ref: "Library/Example@0",
        page: "Library/Example",
        pos: 0,
        code,
        priority: 0,
        boot: false,
        lazy: false,
      },
    ],
    styles: [],
    themeStyles: [],
    themes: [],
    files: [],
  };
}

test("ClientSystem boots without a DOM", async () => {
  restoreDom = removeDomGlobals();
  const { env } = await bootClientSystem(toolingWith("answer = 41"));
  expect(await evalRuntimeLuaExpression("1 + 1", env)).toBe(2);
  expect(await evalRuntimeLuaExpression("answer + 1", env)).toBe(42);
  expect(await evalRuntimeLuaExpression("space.readPage('index')", env)).toBe(
    "# Hello",
  );
});

test("net and queries use the ClientSystem's client, with no global one", async () => {
  restoreDom = removeDomGlobals();
  expect((globalThis as { client?: unknown }).client).toBeUndefined();
  const authenticatedFetch = vi.fn(
    async (_url: string) =>
      new Response("hello", {
        headers: {
          "x-proxy-status-code": "200",
          "x-proxy-header-content-type": "text/plain",
        },
      }),
  );
  const { env, config } = await bootClientSystem(toolingWith(""), {
    httpSpacePrimitives: {
      url: "http://localhost:3000/.fs",
      authenticatedFetch,
    },
  });
  expect(
    await evalRuntimeLuaExpression(
      'net.proxyFetch("https://example.com/x").body',
      env,
    ),
  ).toBe("hello");
  expect(authenticatedFetch.mock.calls[0][0]).toBe(
    "http://localhost:3000/.proxy/example.com/x",
  );
  // An aggregate defined in the space's config, as the Std library does
  config.set("aggregates.total", { alias: "sum" });
  expect(
    await evalRuntimeLuaExpression(
      "(query[[from x = {1, 2, 3} group by 1 select total(x)]])[1]",
      env,
    ),
  ).toBe(6);
});
