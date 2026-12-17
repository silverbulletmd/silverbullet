// @vitest-environment happy-dom
import { expect, test, vi } from "vitest";
import {
  Client,
  INDEX_ENGINE_FALLBACK,
  INDEX_ENGINE_LOCKDOWN,
  indexFallbackNotice,
  purgeLegacyKvIndexOnce,
  resetLegacyKvIndexCleanup,
  startIndexTransport,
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

function fakeTransport(
  init: () => Promise<void>,
): IndexTransport & { closed: boolean } {
  const t = {
    closed: false,
    init,
    close: async () => {
      t.closed = true;
    },
  };
  return t as unknown as IndexTransport & { closed: boolean };
}

test("startIndexTransport keeps the Wasm engine when it starts", async () => {
  const wasm = fakeTransport(() => Promise.resolve());
  const makeKv = vi.fn();
  const started = await startIndexTransport(wasm, makeKv);
  expect(started).toEqual({ transport: wasm, fellBack: false });
  expect(makeKv).not.toHaveBeenCalled();
});

test("startIndexTransport falls back to KV when the Wasm engine can't start", async () => {
  const err = new Error("IndexedDB: QuotaExceededError");
  const wasm = fakeTransport(() => Promise.reject(err));
  const kv = fakeTransport(() => Promise.resolve());
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const started = await startIndexTransport(wasm, () => kv);
    expect(started).toEqual({ transport: kv, fellBack: true });
    expect(wasm.closed).toBe(true);
    // The log names the index engine and carries the error, so an
    // IndexedDB failure reads as one
    expect(logged).toHaveBeenCalledTimes(1);
    const [message, logErr] = logged.mock.calls[0];
    expect(message).toMatch(/^\[index\] The index engine failed to start/);
    expect(message).toContain("IndexedDB: QuotaExceededError");
    expect(logErr).toBe(err);
  } finally {
    logged.mockRestore();
  }
});

test("startIndexTransport fails when the KV fallback can't start either", async () => {
  const kvErr = new Error("kv broken");
  const wasm = fakeTransport(() => Promise.reject(new Error("no wasm")));
  const kv = fakeTransport(() => Promise.reject(kvErr));
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await expect(startIndexTransport(wasm, () => kv)).rejects.toBe(kvErr);
  } finally {
    logged.mockRestore();
  }
});

test("the fallback notice says queries will be slow", () => {
  expect(INDEX_ENGINE_FALLBACK).toMatch(/slow/);
});

test("without WebAssembly and IndexedDB the notice is about Lockdown Mode", () => {
  expect(INDEX_ENGINE_LOCKDOWN).toMatch(/Lockdown Mode/);
  expect(indexFallbackNotice({})).toBe(INDEX_ENGINE_LOCKDOWN);
  // Either one alone is another failure: the KV-fallback notice.
  expect(indexFallbackNotice({ WebAssembly: {} })).toBe(INDEX_ENGINE_FALLBACK);
  expect(indexFallbackNotice({ indexedDB: {} })).toBe(INDEX_ENGINE_FALLBACK);
  expect(indexFallbackNotice(globalThis)).toBe(INDEX_ENGINE_FALLBACK);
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

test("running on the KV index re-arms the legacy purge for the next Wasm boot", async () => {
  const ds = new DataStore(new MemoryKvPrimitives());
  expect(await purgeLegacyKvIndexOnce(ds)).toBe(true);

  // Fell back to KV: the KV index is rebuilt, then a later boot runs Wasm
  await resetLegacyKvIndexCleanup(ds);
  await ds.set(["idx", "page", "Rebuilt", "Rebuilt"], { tag: "page" });
  expect(await purgeLegacyKvIndexOnce(ds)).toBe(true);
  expect(await ds.get(["idx", "page", "Rebuilt", "Rebuilt"])).toBeUndefined();
});
