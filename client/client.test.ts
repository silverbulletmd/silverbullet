// @vitest-environment happy-dom
import { expect, test } from "vitest";
import {
  Client,
  purgeLegacyKvIndexOnce,
  resetLegacyKvIndexCleanup,
  resolveIndexEngineMode,
} from "./client.ts";
import { DataStore } from "./data/datastore.ts";
import { MemoryKvPrimitives } from "./data/memory_kv_primitives.ts";

test("a completed full sync refreshes write access", async () => {
  let refreshes = 0;
  const client = Object.assign(Object.create(Client.prototype), {
    fullSyncCompleted: true,
    syncedPaths: new Set(),
    versionsInSync: false,
    recentSyncFlashes: new Map(),
    eventHook: { dispatchEvent: async () => {} },
    refreshWriteAccess: async () => {
      refreshes++;
    },
  }) as Client;
  await client.handleServiceWorkerMessage({
    type: "space-sync-complete",
    operations: 0,
  });
  expect(refreshes).toBe(1);
});

test("resolveIndexEngineMode defaults to wasm and honors ?indexEngine=kv", () => {
  expect(resolveIndexEngineMode("")).toBe("wasm");
  expect(resolveIndexEngineMode("?foo=bar")).toBe("wasm");
  expect(resolveIndexEngineMode("?indexEngine=wasm")).toBe("wasm");
  expect(resolveIndexEngineMode("?indexEngine=kv")).toBe("kv");
});

test("purgeLegacyKvIndexOnce removes legacy idx/ridx/version keys once while preserving user data", async () => {
  const ds = new DataStore(new MemoryKvPrimitives());
  await ds.batchSet<unknown>([
    { key: ["idx", "page", "Note", "Note"], value: { tag: "page" } },
    { key: ["ridx", "Note", "page", "Note"], value: true },
    { key: ["$indexVersion"], value: 16 },
    { key: ["$reindexInProgress"], value: true },
    { key: ["user", "keep"], value: "important" },
  ]);

  expect(await purgeLegacyKvIndexOnce(ds)).toBe(true);
  expect(await ds.get(["idx", "page", "Note", "Note"])).toBeUndefined();
  expect(await ds.get(["ridx", "Note", "page", "Note"])).toBeUndefined();
  expect(await ds.get(["$indexVersion"])).toBeUndefined();
  expect(await ds.get(["$reindexInProgress"])).toBeUndefined();
  expect(await ds.get(["user", "keep"])).toBe("important");
  expect(await ds.get(["$legacyIndexCleaned"])).toBe(true);

  // Second run is a no-op because ["$legacyIndexCleaned"] is recorded.
  await ds.set(["idx", "page", "Later", "Later"], { tag: "page" });
  expect(await purgeLegacyKvIndexOnce(ds)).toBe(false);
  expect(await ds.get(["idx", "page", "Later", "Later"])).toEqual({
    tag: "page",
  });
});

test("running on the KV index re-arms the legacy purge for the next switch to wasm", async () => {
  const ds = new DataStore(new MemoryKvPrimitives());
  expect(await purgeLegacyKvIndexOnce(ds)).toBe(true);

  // Back on kv: the KV index is rebuilt, then the user returns to wasm.
  await resetLegacyKvIndexCleanup(ds);
  await ds.set(["idx", "page", "Rebuilt", "Rebuilt"], { tag: "page" });
  expect(await purgeLegacyKvIndexOnce(ds)).toBe(true);
  expect(await ds.get(["idx", "page", "Rebuilt", "Rebuilt"])).toBeUndefined();
});
