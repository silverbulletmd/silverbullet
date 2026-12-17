// @vitest-environment happy-dom
import { expect, test, vi } from "vitest";
import {
  Client,
  INDEX_ENGINE_UNAVAILABLE,
  initIndexTransport,
  purgeLegacyKvIndexOnce,
} from "./client.ts";
import type { IndexTransport } from "./data/index_engine/query_plan.ts";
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

test("initIndexTransport reports and rethrows when the engine can't start", async () => {
  const err = new Error("IndexedDB: QuotaExceededError");
  const transport = {
    init: () => Promise.reject(err),
  } as unknown as IndexTransport;
  const reports: string[] = [];
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await expect(
      initIndexTransport(transport, (m) => reports.push(m)),
    ).rejects.toBe(err);
    // The log names the index engine, not only Wasm, and carries the error,
    // so an IndexedDB failure reads as one
    expect(logged).toHaveBeenCalledTimes(1);
    const [message, logErr] = logged.mock.calls[0];
    expect(message).toMatch(/^\[index\] The index engine failed to start/);
    expect(message).toContain("IndexedDB: QuotaExceededError");
    expect(logErr).toBe(err);
  } finally {
    logged.mockRestore();
  }
  expect(reports).toEqual([INDEX_ENGINE_UNAVAILABLE]);
});

test("initIndexTransport reports nothing when the engine starts", async () => {
  const transport = {
    init: () => Promise.resolve(),
  } as unknown as IndexTransport;
  const reports: string[] = [];
  await initIndexTransport(transport, (m) => reports.push(m));
  expect(reports).toEqual([]);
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
