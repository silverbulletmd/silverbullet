import "fake-indexeddb/auto";
import { deriveCTRKeyFromPassword } from "@silverbulletmd/silverbullet/lib/crypto";
import { openDB } from "idb";
import { afterEach, describe, expect, test, vi } from "vitest";
import { IndexedDBStore } from "./idb_store.ts";
import { INDEX_STORE_FORMAT_VERSION } from "./index_store.ts";
import { InMemoryPayloadStore } from "./memory_store.ts";
import { type IndexEntry, toWellFormed } from "./query_plan.ts";
import type { BroadcastChannelLike } from "./store_sync.ts";
import { wellFormedJson } from "./wasm_module.ts";
import { LocalWasmTransport } from "./wasm_transport.ts";

let seq = 0;
function uniqueDbName(prefix: string): string {
  seq += 1;
  return `${prefix}_${Date.now()}_${seq}`;
}

function pageEntry(page: string, extra?: Record<string, any>): IndexEntry {
  return {
    object: {
      ref: page,
      tag: "page",
      name: page,
      ...extra,
    },
    indexed_tags: ["page"],
  };
}

function taskEntry(
  page: string,
  pos: number,
  name: string,
  opts?: { done?: boolean; priority?: number; tags?: string[] },
): IndexEntry {
  const tags = opts?.tags ?? [];
  return {
    object: {
      ref: `${page}@${pos}`,
      tag: "task",
      page,
      name,
      done: opts?.done ?? false,
      priority: opts?.priority ?? 1,
      tags,
      itags: ["task", ...tags],
    },
    indexed_tags: ["task", ...tags],
  };
}

function createMockBroadcastHub() {
  type ChannelRecord = {
    name: string;
    paused: boolean;
    queue: unknown[];
    onmessage: ((ev: { data: unknown }) => void) | null;
    closed: boolean;
  };
  const channels = new Set<ChannelRecord>();

  const createChannel = (
    name: string,
  ): BroadcastChannelLike & {
    pause: () => void;
    resumeAndFlush: () => void;
  } => {
    const rec: ChannelRecord = {
      name,
      paused: false,
      queue: [],
      onmessage: null,
      closed: false,
    };
    channels.add(rec);

    const deliver = (data: unknown) => {
      const cloned = structuredClone(data);
      if (rec.paused) {
        rec.queue.push(cloned);
      } else {
        rec.onmessage?.({ data: cloned });
      }
    };

    return {
      get onmessage() {
        return rec.onmessage;
      },
      set onmessage(fn: ((ev: { data: unknown }) => void) | null) {
        rec.onmessage = fn;
      },
      postMessage(data: unknown) {
        for (const peer of channels) {
          if (peer !== rec && !peer.closed && peer.name === rec.name) {
            if (peer.paused) {
              peer.queue.push(structuredClone(data));
            } else {
              peer.onmessage?.({ data: structuredClone(data) });
            }
          }
        }
      },
      close() {
        rec.closed = true;
        channels.delete(rec);
      },
      pause() {
        rec.paused = true;
      },
      resumeAndFlush() {
        rec.paused = false;
        const pending = rec.queue.splice(0);
        for (const item of pending) {
          deliver(item);
        }
      },
      dropQueued() {
        rec.queue.length = 0;
      },
    } as BroadcastChannelLike & {
      pause: () => void;
      resumeAndFlush: () => void;
      dropQueued: () => void;
    };
  };

  return { createChannel };
}

describe("LocalWasmTransport", () => {
  const openTransports: LocalWasmTransport[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const t of openTransports.splice(0)) {
      await t.close();
    }
  });

  test("test_cold_boot_snapshot_plus_wal_replay", async () => {
    const dbName = uniqueDbName("cold_boot_wal");
    const storeA = new IndexedDBStore(dbName);
    const tabA = new LocalWasmTransport(storeA, { autoCompact: false });
    openTransports.push(tabA);
    await tabA.init();

    // Persist 10 mutations (generations 1..10) and compact snapshot at gen 10.
    for (let i = 1; i <= 10; i++) {
      await tabA.upsertPageObjects(`Notes/P${i}`, [
        pageEntry(`Notes/P${i}`, { num: i }),
      ]);
    }
    expect(tabA.generation()).toBe(10);
    const compactRes = await tabA.compact();
    expect(compactRes.compacted).toBe(true);
    expect(compactRes.snapshotGen).toBe(10);
    await tabA.markFullIndexComplete();

    // Append WAL deltas 11..13 without compacting.
    await tabA.upsertPageObjects("Notes/P11", [
      pageEntry("Notes/P11", { num: 11 }),
      taskEntry("Notes/P11", 5, "Delta task 11", { done: false }),
    ]);
    await tabA.upsertPageObjects("Notes/P1", [
      taskEntry("Notes/P1", 12, "Upserted task", { done: false }),
    ]);
    await tabA.clearPage("Notes/P2");
    expect(tabA.generation()).toBe(13);

    await tabA.close();

    // Cold-boot a fresh LocalWasmTransport on the same DB.
    const storeB = new IndexedDBStore(dbName);
    const tabB = new LocalWasmTransport(storeB, { autoCompact: false });
    openTransports.push(tabB);
    await tabB.init();

    expect(tabB.generation()).toBe(13);
    expect(await tabB.isAvailable()).toBe(true);
    expect(await tabB.hasFullIndexCompleted()).toBe(true);

    const pageRes = await tabB.execute({
      kind: "single",
      pred: { kind: "root_tag", tag: "page" },
      order_by: [{ field: "num", desc: false }],
    });
    expect(pageRes.kind).toBe("locators");
    if (pageRes.kind === "locators") {
      const names = pageRes.docs.map((d) => d.page);
      expect(names).not.toContain("Notes/P2");
      expect(names).toContain("Notes/P11");
      expect(names).toHaveLength(10); // P1, P3..P11
    }

    const taskRes = await tabB.execute({
      kind: "single",
      pred: { kind: "tag", tag: "task" },
    });
    expect(taskRes.kind).toBe("locators");
    if (taskRes.kind === "locators") {
      const hydrated = await tabB.hydrateLocators(taskRes.docs);
      expect(hydrated.map((o) => o.name).sort()).toEqual([
        "Delta task 11",
        "Upserted task",
      ]);
    }
  });

  test("test_idle_wal_compaction_dirty_sections_only", async () => {
    const dbName = uniqueDbName("wal_compact_dirty");
    const store = new IndexedDBStore(dbName);
    const transport = new LocalWasmTransport(store, {
      walCompactionThreshold: 3,
      autoCompact: false,
    });
    openTransports.push(transport);
    await transport.init();

    // Seed 3 pages with distinct fields so multiple field sections exist.
    await transport.upsertPageObjects("Alpha", [
      pageEntry("Alpha", { alphaOnly: "a1", shared: "s1" }),
    ]);
    await transport.upsertPageObjects("Beta", [
      pageEntry("Beta", { betaOnly: "b1", shared: "s2" }),
    ]);
    await transport.upsertPageObjects("Gamma", [
      pageEntry("Gamma", { gammaOnly: "g1", shared: "s3" }),
    ]);

    const initialCompact = await transport.compact();
    expect(initialCompact.compacted).toBe(true);

    const writeSpy = vi.spyOn(store, "writeCompactedSnapshot");

    // Mutate only Alpha (3 edits to exceed walCompactionThreshold = 3)
    // without touching betaOnly or gammaOnly.
    await transport.upsertPageObjects("Alpha", [
      pageEntry("Alpha", { alphaOnly: "a2", shared: "s1" }),
    ]);
    await transport.upsertPageObjects("Alpha", [
      pageEntry("Alpha", { alphaOnly: "a3", shared: "s1" }),
    ]);
    await transport.upsertPageObjects("Alpha", [
      pageEntry("Alpha", { alphaOnly: "a4", shared: "s4" }),
    ]);

    const res = await transport.compact();
    expect(res.compacted).toBe(true);
    expect(res.snapshotGen).toBe(6);

    expect(writeSpy).toHaveBeenCalledTimes(1);
    const [writtenSections] = writeSpy.mock.calls[0];
    // Total sections > written dirty sections (betaOnly and gammaOnly were untouched).
    const rawDb = await openDB(dbName, 2);
    try {
      const totalStoredSections = (await store.getMeta())?.sectionCount ?? 0;
      expect(writtenSections.length).toBeGreaterThan(0);
      expect(writtenSections.length).toBeLessThan(totalStoredSections);
      // WAL entries <= snapshotGen must be pruned.
      expect(await rawDb.count("wal")).toBe(0);
    } finally {
      rawDb.close();
    }

    const meta = await store.getMeta();
    expect(meta?.snapshotGen).toBe(6);

    await transport.close();

    // Fresh cold boot verifies compacted state matches.
    const fresh = new LocalWasmTransport(new IndexedDBStore(dbName), {
      autoCompact: false,
    });
    openTransports.push(fresh);
    await fresh.init();
    expect(fresh.generation()).toBe(6);
    const alphaObj = await fresh.getByRef("Alpha", "page", "Alpha");
    expect(alphaObj?.alphaOnly).toBe("a4");
    const betaObj = await fresh.getByRef("Beta", "page", "Beta");
    expect(betaObj?.betaOnly).toBe("b1");
  });

  test("a failed snapshot write makes the next one full", async () => {
    const store = new IndexedDBStore(uniqueDbName("wal_compact_fail"));
    const transport = new LocalWasmTransport(store, { autoCompact: false });
    openTransports.push(transport);
    await transport.init();
    await transport.upsertPageObjects("Alpha", [
      pageEntry("Alpha", { a: "1" }),
    ]);
    await transport.upsertPageObjects("Beta", [pageEntry("Beta", { b: "1" })]);
    expect((await transport.compact()).compacted).toBe(true);

    await transport.upsertPageObjects("Alpha", [
      pageEntry("Alpha", { a: "2" }),
    ]);
    const writeSpy = vi
      .spyOn(store, "writeCompactedSnapshot")
      .mockRejectedValueOnce(new Error("disk full"));
    await expect(transport.compact()).rejects.toThrow("disk full");

    const res = await transport.compact();
    expect(res.compacted).toBe(true);
    const [written, total] = writeSpy.mock.calls[1];
    expect(written.map((s) => s.index)).toEqual(
      Array.from({ length: total }, (_, i) => i),
    );
  });

  test("test_e2ee_encryption_roundtrip", async () => {
    const dbName = uniqueDbName("wasm_e2ee");
    const key = await deriveCTRKeyFromPassword(
      "e2ee-secret-pass",
      new Uint8Array(32).fill(19),
    );
    const storeA = new IndexedDBStore(dbName, { encryptionKey: key });
    const tabA = new LocalWasmTransport(storeA, { autoCompact: false });
    openTransports.push(tabA);
    await tabA.init();

    await tabA.upsertPageObjects("Vault/SecretNote", [
      pageEntry("Vault/SecretNote", { code: "ORCHID-99" }),
      taskEntry("Vault/SecretNote", 10, "Encrypt everything"),
    ]);
    await tabA.compact();
    await tabA.upsertPageObjects("Vault/WalNote", [
      pageEntry("Vault/WalNote", { code: "LOTUS-77" }),
    ]);
    await tabA.markFullIndexComplete();
    await tabA.close();

    // Verify raw IDB has no plaintext leakage.
    const rawDb = await openDB(dbName, 2);
    try {
      const decoder = new TextDecoder();
      for (const storeName of [
        "pages",
        "index_sections",
        "wal",
        "meta",
      ] as const) {
        const tx = rawDb.transaction(storeName, "readonly");
        const allKeys = await tx.store.getAllKeys();
        const allVals = await tx.store.getAll();
        await tx.done;
        const text = [
          ...allKeys.map((k) => String(k)),
          ...allVals.map((v) =>
            v instanceof Uint8Array ? decoder.decode(v) : JSON.stringify(v),
          ),
        ].join("\n");
        expect(text).not.toContain("SecretNote");
        expect(text).not.toContain("ORCHID-99");
        expect(text).not.toContain("Encrypt everything");
        expect(text).not.toContain("WalNote");
        expect(text).not.toContain("LOTUS-77");
      }
    } finally {
      rawDb.close();
    }

    const storeB = new IndexedDBStore(dbName, { encryptionKey: key });
    const tabB = new LocalWasmTransport(storeB, { autoCompact: false });
    openTransports.push(tabB);
    await tabB.init();

    expect(tabB.generation()).toBe(2);
    expect(await tabB.isAvailable()).toBe(true);
    expect(await tabB.countTag("task")).toBe(1);

    const q = await tabB.execute({
      kind: "single",
      pred: { kind: "eq", field: "code", value: "LOTUS-77" },
    });
    expect(q.kind).toBe("locators");
    if (q.kind === "locators") {
      expect(q.docs).toHaveLength(1);
      const hydrated = await tabB.hydrateLocators(q.docs);
      expect(hydrated[0].name).toBe("Vault/WalNote");
    }
  });

  test("test_ios_idb_handle_recovery_and_corrupt_snapshot_fallback", async () => {
    const dbName = uniqueDbName("ios_corrupt_fallback");
    const storeA = new IndexedDBStore(dbName);
    const tabA = new LocalWasmTransport(storeA, { autoCompact: false });
    openTransports.push(tabA);
    await tabA.init();

    await tabA.upsertPageObjects("Journal/Day1", [pageEntry("Journal/Day1")]);
    await tabA.compact();
    await tabA.markFullIndexComplete();

    // Simulate iOS backgrounding killing the IDB handle mid-session.
    storeA.getRawDb()!.close();
    await tabA.upsertPageObjects("Journal/Day2", [pageEntry("Journal/Day2")]);
    expect(
      (await tabA.getByRef("Journal/Day2", "page", "Journal/Day2"))?.name,
    ).toBe("Journal/Day2");
    await tabA.compact();
    await tabA.close();

    // Corrupt the first section pack directly in IDB.
    const rawDb = await openDB(dbName, 2);
    try {
      await rawDb.put(
        "index_sections",
        new Uint8Array([9, 9, 9, 9]),
        "pack-000000",
      );
    } finally {
      rawDb.close();
    }

    const storeB = new IndexedDBStore(dbName);
    const tabB = new LocalWasmTransport(storeB, { autoCompact: false });
    openTransports.push(tabB);

    // init() must NOT throw on SnapshotError.
    await expect(tabB.init()).resolves.toBeUndefined();
    expect(await tabB.isAvailable()).toBe(false);
    expect(await tabB.hasFullIndexCompleted()).toBe(false);
    expect(await tabB.isReindexInProgress()).toBe(true);
    expect(tabB.generation()).toBe(0);

    // Corrupt sections & WAL must have been cleared.
    const verifyDb = await openDB(dbName, 2);
    try {
      expect(await verifyDb.count("index_sections")).toBe(0);
      expect(await verifyDb.count("wal")).toBe(0);
    } finally {
      verifyDb.close();
    }
  });

  test("test_ephemeral_mode_zero_idb_writes", async () => {
    const openSpy = vi.spyOn(globalThis.indexedDB, "open");
    const store = new InMemoryPayloadStore("ephemeral_space");
    const transport = new LocalWasmTransport(store);
    openTransports.push(transport);
    await transport.init();

    await transport.upsertPageObjects("Scratch/One", [
      pageEntry("Scratch/One", { tag: "page" }),
      taskEntry("Scratch/One", 12, "Ephemeral task"),
    ]);
    await transport.markFullIndexComplete();
    expect(await transport.isAvailable()).toBe(true);
    expect(await transport.countTag("task")).toBe(1);

    const res = await transport.execute({
      kind: "single",
      pred: { kind: "tag", tag: "task" },
    });
    expect(res.kind).toBe("locators");
    if (res.kind === "locators") {
      const hydrated = await transport.hydrateLocators(res.docs);
      expect(hydrated[0].name).toBe("Ephemeral task");
    }

    expect(openSpy).not.toHaveBeenCalled();
  });

  test("test_multitab_broadcast_sync_and_compacted_gap_reload", async () => {
    const dbName = uniqueDbName("multitab_sync");
    const hub = createMockBroadcastHub();
    const channels = new Map<string, ReturnType<typeof hub.createChannel>>();
    const factoryForTab = (label: string) => (name: string) => {
      const ch = hub.createChannel(name);
      channels.set(label, ch);
      return ch;
    };

    const storeA = new IndexedDBStore(dbName);
    const storeB = new IndexedDBStore(dbName);
    const tabA = new LocalWasmTransport(storeA, {
      autoCompact: false,
      createBroadcastChannel: factoryForTab("A"),
    });
    const tabB = new LocalWasmTransport(storeB, {
      autoCompact: false,
      createBroadcastChannel: factoryForTab("B"),
    });
    openTransports.push(tabA, tabB);

    await tabA.init();
    await tabB.init();

    const tabBEvents: Array<{ generation: number; changedTags: string[] }> = [];
    tabB.onChanged((ev) => {
      tabBEvents.push({
        generation: ev.generation,
        changedTags: ev.changedTags,
      });
    });

    // (a) Normal gen = local + 1 delivery applies in-memory with ZERO IDB reads on Tab B.
    const walSpy = vi.spyOn(storeB, "readWalAfter");
    const bootSpy = vi.spyOn(storeB, "readColdBootData");
    const pagesSpy = vi.spyOn(storeB, "getPages");

    await tabA.upsertPageObjects("Notes/SyncOne", [
      pageEntry("Notes/SyncOne", { rev: 1 }),
      taskEntry("Notes/SyncOne", 10, "Initial synced task"),
    ]);

    // Flush microtasks so Tab B finishes applying the broadcast.
    await new Promise((r) => setTimeout(r, 10));

    expect(tabB.generation()).toBe(1);
    expect(walSpy).not.toHaveBeenCalled();
    expect(bootSpy).not.toHaveBeenCalled();
    expect(pagesSpy).not.toHaveBeenCalled();
    expect(tabBEvents).toHaveLength(1);
    expect(tabBEvents[0].changedTags).toContain("task");

    // Populate Tab B's LRU with Notes/SyncOne rev=1 before pausing.
    const initialObj = await tabB.getByRef(
      "Notes/SyncOne",
      "page",
      "Notes/SyncOne",
    );
    expect(initialObj?.rev).toBe(1);

    // (b) Pause delivery to Tab B while Tab A updates Notes/SyncOne + 4 more pages and compacts WAL.
    const chB = channels.get("B")!;
    chB.pause();

    await tabA.upsertPageObjects("Notes/SyncOne", [
      pageEntry("Notes/SyncOne", { rev: 2 }),
    ]);
    for (let i = 1; i <= 4; i++) {
      await tabA.upsertPageObjects(`Notes/Gap${i}`, [
        pageEntry(`Notes/Gap${i}`, { gap: i }),
      ]);
    }
    await tabA.compact();
    // Drop the intermediate paused broadcasts so Tab B only receives the next post-compaction message
    // (simulating a missed gap where msg.generation > local + 1).
    (chB as unknown as { dropQueued: () => void }).dropQueued();

    await tabA.upsertPageObjects("Notes/GapTail", [
      pageEntry("Notes/GapTail", { gap: 99 }),
    ]);
    expect(tabA.generation()).toBe(7);

    chB.resumeAndFlush();
    await new Promise((r) => setTimeout(r, 20));

    expect(tabB.generation()).toBe(7);
    expect(bootSpy).toHaveBeenCalled();

    // Stale LRU entry for Notes/SyncOne must have been invalidated & refreshed to rev 2.
    const updatedSyncOne = await tabB.getByRef(
      "Notes/SyncOne",
      "page",
      "Notes/SyncOne",
    );
    expect(updatedSyncOne?.rev).toBe(2);

    const allPages = await tabB.execute({
      kind: "single",
      pred: { kind: "root_tag", tag: "page" },
    });
    expect(allPages.kind).toBe("locators");
    if (allPages.kind === "locators") {
      expect(allPages.docs.map((d) => d.page).sort()).toEqual([
        "Notes/Gap1",
        "Notes/Gap2",
        "Notes/Gap3",
        "Notes/Gap4",
        "Notes/GapTail",
        "Notes/SyncOne",
      ]);
    }
  });

  test("test_lru_byte_cap_and_clone_isolation", async () => {
    const dbName = uniqueDbName("lru_cap_clone");
    const transport = new LocalWasmTransport(new IndexedDBStore(dbName), {
      maxCacheBytes: 4096,
      autoCompact: false,
    });
    openTransports.push(transport);
    await transport.init();

    const longBody = "x".repeat(300);
    for (let i = 1; i <= 20; i++) {
      await transport.upsertPageObjects(`Pages/P${i}`, [
        pageEntry(`Pages/P${i}`, {
          body: longBody,
          tags: ["note"],
          nested: { count: i },
        }),
      ]);
      expect(transport.cacheBytes()).toBeLessThanOrEqual(4096);
    }

    const res = await transport.execute({
      kind: "single",
      pred: { kind: "root_tag", tag: "page" },
    });
    expect(res.kind).toBe("locators");
    if (res.kind === "locators") {
      const hydrated = await transport.hydrateLocators(res.docs);
      expect(hydrated).toHaveLength(20);
      expect(transport.cacheBytes()).toBeLessThanOrEqual(4096);
      expect(transport.cacheEntryCount()).toBeLessThan(20);

      // Mutate returned objects and verify subsequent queries/hydrations stay isolated.
      for (const obj of hydrated) {
        obj.body = "MUTATED";
        obj.tags.push("POISON");
        obj.nested.count = -999;
      }

      const refCheck = await transport.getByRef(
        "Pages/P20",
        "page",
        "Pages/P20",
      );
      expect(refCheck?.body).toBe(longBody);
      expect(refCheck?.tags).toEqual(["note"]);
      expect(refCheck?.nested.count).toBe(20);
    }
  });

  test("disambiguates colliding (page, ref) objects and handles secondary tag deleteObject", async () => {
    const dbName = uniqueDbName("colliding_ref");
    const transport = new LocalWasmTransport(new IndexedDBStore(dbName), {
      autoCompact: false,
    });
    openTransports.push(transport);
    await transport.init();

    await transport.upsertPageObjects("Projects/Alpha", [
      {
        object: {
          ref: "Projects/Alpha@100",
          tag: "task",
          page: "Projects/Alpha",
          name: "Task at 100",
          done: false,
        },
        indexed_tags: ["task"],
      },
      {
        object: {
          ref: "Projects/Alpha@100",
          tag: "anchor",
          page: "Projects/Alpha",
          name: "Anchor at 100",
        },
        indexed_tags: ["anchor"],
      },
      {
        object: {
          ref: "Projects/Alpha@200",
          tag: "item",
          page: "Projects/Alpha",
          name: "Item with secondary tag",
          tags: ["urgent"],
        },
        indexed_tags: ["item", "urgent"],
      },
    ]);

    const taskObj = await transport.getByRef(
      "Projects/Alpha",
      "task",
      "Projects/Alpha@100",
    );
    const anchorObj = await transport.getByRef(
      "Projects/Alpha",
      "anchor",
      "Projects/Alpha@100",
    );
    expect(taskObj?.tag).toBe("task");
    expect(taskObj?.name).toBe("Task at 100");
    expect(anchorObj?.tag).toBe("anchor");
    expect(anchorObj?.name).toBe("Anchor at 100");

    // Delete secondary tag "urgent" on @200 -> item remains, urgent count
    // drops to 0. Both tags are announced: a root-tag source that also names
    // `urgent` (as `index.tasks("urgent")` does) listens on the root tag.
    const secondary = await transport.deleteObject(
      "Projects/Alpha",
      "urgent",
      "Projects/Alpha@200",
    );
    expect(secondary.changed_tags).toEqual(["item", "urgent"]);
    expect(await transport.countTag("urgent")).toBe(0);
    expect(await transport.countTag("item")).toBe(1);
    expect(
      await transport.getByRef(
        "Projects/Alpha",
        "urgent",
        "Projects/Alpha@200",
      ),
    ).toBeUndefined();
    expect(
      (await transport.getByRef("Projects/Alpha", "item", "Projects/Alpha@200"))
        ?.name,
    ).toBe("Item with secondary tag");

    // Delete root tag "anchor" at @100 -> task at @100 survives.
    await transport.deleteObject(
      "Projects/Alpha",
      "anchor",
      "Projects/Alpha@100",
    );
    expect(
      await transport.getByRef(
        "Projects/Alpha",
        "anchor",
        "Projects/Alpha@100",
      ),
    ).toBeUndefined();
    expect(
      (await transport.getByRef("Projects/Alpha", "task", "Projects/Alpha@100"))
        ?.name,
    ).toBe("Task at 100");
  });

  test("auto-compacts on WAL threshold, handles format version mismatch, and supports tagNames + catchUp", async () => {
    const dbName = uniqueDbName("auto_compact_meta");
    const tabA = new LocalWasmTransport(new IndexedDBStore(dbName), {
      walCompactionThreshold: 3,
      autoCompact: true,
      compactionIdleDelayMs: 10,
    });
    openTransports.push(tabA);
    await tabA.init();

    await tabA.upsertPageObjects("Tags/Defs", [
      {
        object: { ref: "tag:zebra", tag: "tag", name: "zebra" },
        indexed_tags: ["tag"],
      },
      {
        object: { ref: "tag:alpha", tag: "tag", name: "alpha" },
        indexed_tags: ["tag"],
      },
    ]);
    await tabA.upsertPageObjects("Notes/Two", [pageEntry("Notes/Two")]);
    await tabA.upsertPageObjects("Notes/Three", [pageEntry("Notes/Three")]);
    await tabA.markFullIndexComplete();

    // Wait for idle auto-compaction timer to prune WAL.
    await new Promise((r) => setTimeout(r, 60));
    const rawDb = await openDB(dbName, 2);
    try {
      expect(await rawDb.count("wal")).toBe(0);
      expect(await rawDb.count("index_sections")).toBeGreaterThanOrEqual(1);
    } finally {
      rawDb.close();
    }

    expect(await tabA.tagNames()).toEqual(["alpha", "zebra"]);

    // Second transport with no BroadcastChannel catches up via catchUp.
    const tabB = new LocalWasmTransport(new IndexedDBStore(dbName), {
      autoCompact: false,
    });
    openTransports.push(tabB);
    await tabB.init();
    expect(tabB.generation()).toBe(3);

    await tabA.upsertPageObjects("Notes/Four", [pageEntry("Notes/Four")]);
    await tabB.catchUp();
    const minGenResp = await tabB.execute({
      kind: "single",
      pred: { kind: "eq", field: "name", value: "Notes/Four" },
    });
    expect(minGenResp.kind).toBe("locators");
    if (minGenResp.kind === "locators") {
      expect(minGenResp.docs).toHaveLength(1);
    }

    await tabA.close();
    await tabB.close();

    // Simulate incompatible formatVersion -> init() resets cleanly with isAvailable() === false.
    const rawUpgrade = await openDB(dbName, 2);
    try {
      const curMeta = await rawUpgrade.get("meta", "meta");
      await rawUpgrade.put(
        "meta",
        { ...curMeta, formatVersion: INDEX_STORE_FORMAT_VERSION + 99 },
        "meta",
      );
    } finally {
      rawUpgrade.close();
    }

    const tabC = new LocalWasmTransport(new IndexedDBStore(dbName), {
      autoCompact: false,
    });
    openTransports.push(tabC);
    await tabC.init();
    expect(await tabC.isAvailable()).toBe(false);
    expect(await tabC.isReindexInProgress()).toBe(true);
    expect(tabC.generation()).toBe(0);
  });

  test("preserves generation and subsequent writes across cold boot after compacting a no-op mutation", async () => {
    const dbName = uniqueDbName("noop_compact_desync");
    const storeA = new IndexedDBStore(dbName);
    const tabA = new LocalWasmTransport(storeA, { autoCompact: false });
    openTransports.push(tabA);
    await tabA.init();

    await tabA.upsertPageObjects("Notes/Base", [
      pageEntry("Notes/Base", { v: 1 }),
    ]);
    const c1 = await tabA.compact();
    expect(c1.compacted).toBe(true);
    expect(c1.snapshotGen).toBe(1);

    // No-op clearPage bumps generation to 2 without dirtying any section.
    await tabA.clearPage("Notes/DoesNotExist");
    expect(tabA.generation()).toBe(2);

    const c2 = await tabA.compact();
    expect(c2.compacted).toBe(true);
    expect(c2.snapshotGen).toBe(2);
    expect(c2.sectionsWritten).toContain(0);
    await tabA.close();

    // Cold boot must restore generation == 2 (not stale 1), so gen 3 WAL replays properly.
    const storeB = new IndexedDBStore(dbName);
    const tabB = new LocalWasmTransport(storeB, { autoCompact: false });
    openTransports.push(tabB);
    await tabB.init();
    expect(tabB.generation()).toBe(2);

    await tabB.upsertPageObjects("Notes/AfterNoop", [
      pageEntry("Notes/AfterNoop", { v: 3 }),
    ]);
    expect(tabB.generation()).toBe(3);
    await tabB.close();

    const storeC = new IndexedDBStore(dbName);
    const tabC = new LocalWasmTransport(storeC, { autoCompact: false });
    openTransports.push(tabC);
    await tabC.init();
    expect(tabC.generation()).toBe(3);
    const afterObj = await tabC.getByRef(
      "Notes/AfterNoop",
      "page",
      "Notes/AfterNoop",
    );
    expect(afterObj?.v).toBe(3);
  });

  test("does not poison LRU cache when concurrent write lands during cache-miss hydration", async () => {
    const dbName = uniqueDbName("lru_hydration_race");
    const storeA = new IndexedDBStore(dbName);
    const tabA = new LocalWasmTransport(storeA, { autoCompact: false });
    openTransports.push(tabA);
    await tabA.init();

    // A task: page objects alone are read from the page heads (see below)
    const raceTask = (rev: number): IndexEntry => {
      const entry = taskEntry("Notes/RacePage", 1, "race");
      return { ...entry, object: { ...entry.object, rev } };
    };
    await tabA.upsertPageObjects("Notes/RacePage", [raceTask(1)]);
    await tabA.compact();
    await tabA.close();

    // Reopen fresh transport so LRU starts cold (cache miss on Notes/RacePage).
    const storeB = new IndexedDBStore(dbName);
    const tabB = new LocalWasmTransport(storeB, { autoCompact: false });
    openTransports.push(tabB);
    await tabB.init();

    const q = await tabB.execute({
      kind: "single",
      pred: { kind: "tag", tag: "task" },
    });
    expect(q.kind).toBe("locators");
    if (q.kind !== "locators") return;

    const origGetPages = storeB.getPages.bind(storeB);
    let releaseGetPages!: () => void;
    let getPagesStarted!: () => void;
    const startedPromise = new Promise<void>((r) => {
      getPagesStarted = r;
    });
    const gatePromise = new Promise<void>((r) => {
      releaseGetPages = r;
    });
    vi.spyOn(storeB, "getPages").mockImplementationOnce(async (pages) => {
      const staleResult = await origGetPages(pages);
      getPagesStarted();
      await gatePromise;
      return staleResult;
    });

    // Start hydrating rev=1 (pauses inside getPages).
    const hydratePromise = tabB.hydrateLocators(q.docs);
    await startedPromise;

    // Concurrent write updates Notes/RacePage to rev=2 and populates LRU with rev=2.
    await tabB.upsertPageObjects("Notes/RacePage", [raceTask(2)]);

    // Release stale getPages read (rev=1); it must NOT overwrite LRU with rev=1.
    releaseGetPages();
    const hydrated = await hydratePromise;
    expect(hydrated[0].rev).toBe(1);

    const latest = await tabB.getByRef(
      "Notes/RacePage",
      "task",
      "Notes/RacePage@1",
    );
    expect(latest?.rev).toBe(2);
  });
});

describe("LocalWasmTransport hydration from IndexedDB", () => {
  const openTransports: LocalWasmTransport[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const t of openTransports.splice(0)) {
      await t.close();
    }
  });

  /** Counts the read requests made against every IndexedDB object store. */
  function countIdbReads(): { total: () => number } {
    const proto = globalThis.IDBObjectStore.prototype as any;
    const spies = [
      "get",
      "getAll",
      "getAllKeys",
      "getKey",
      "count",
      "openCursor",
    ]
      .filter((m) => typeof proto[m] === "function")
      .map((m) => vi.spyOn(proto, m));
    return {
      total: () => spies.reduce((n, s) => n + s.mock.calls.length, 0),
    };
  }

  /** A space of `pageCount` pages, two tasks each, written and reopened cold. */
  async function seededTransport(
    pageCount: number,
    encryptionKey?: CryptoKey,
  ): Promise<LocalWasmTransport> {
    const dbName = uniqueDbName("hydrate_batch");
    const storeA = new IndexedDBStore(dbName, { encryptionKey });
    const tabA = new LocalWasmTransport(storeA, { autoCompact: false });
    await tabA.init();
    const pages = Array.from({ length: pageCount }, (_, i) => {
      const page = `Notes/P${String(i).padStart(4, "0")}`;
      return {
        page,
        entries: [
          pageEntry(page, { num: i }),
          taskEntry(page, 1, `${page} first`),
          taskEntry(page, 2, `${page} second`, { done: i % 2 === 0 }),
        ],
      };
    });
    for (const { page, entries } of pages) {
      await tabA.upsertPageObjects(page, entries);
    }
    await tabA.compact();
    await tabA.close();
    const storeB = new IndexedDBStore(dbName, { encryptionKey });
    const tabB = new LocalWasmTransport(storeB, { autoCompact: false });
    openTransports.push(tabB);
    await tabB.init();
    return tabB;
  }

  async function taskLocators(transport: LocalWasmTransport) {
    const res = await transport.execute({
      kind: "single",
      pred: { kind: "tag", tag: "task" },
    });
    if (res.kind !== "locators") throw new Error(res.kind);
    return res.docs;
  }

  test("a many-page hydration reads pages in a few requests, in locator order", async () => {
    const transport = await seededTransport(600);
    const docs = await taskLocators(transport);
    expect(docs).toHaveLength(1200);
    // Interleave pages and repeat a locator: the result follows the input.
    const locators = [...docs.slice(600), ...docs.slice(0, 600), docs[7]];

    const reads = countIdbReads();
    const hydrated = await transport.hydrateLocators(locators);
    expect(hydrated.map((o) => o.ref)).toEqual(locators.map((l) => l.ref));
    expect(hydrated[0]).toMatchObject({ tag: "task", page: locators[0].page });
    // A getAllKeys per batch of 256 pages and a getAll per 16 pages: 41.
    // One read per page would be 600 requests.
    expect(reads.total()).toBeLessThanOrEqual(41);
  });

  test("a page list reads only the page objects, and leaves the cache alone", async () => {
    const key = await deriveCTRKeyFromPassword(
      "heads-pass",
      new Uint8Array(32).fill(3),
    );
    for (const transport of [
      await seededTransport(300),
      await seededTransport(300, key),
    ]) {
      const res = await transport.execute({
        kind: "single",
        pred: { kind: "tag", tag: "page" },
      });
      if (res.kind !== "locators") throw new Error(res.kind);
      const getPages = vi.spyOn(IndexedDBStore.prototype as any, "getPages");
      const hydrated = await transport.hydrateLocators(res.docs);
      expect(hydrated.map((o) => o.ref)).toEqual(res.docs.map((l) => l.ref));
      expect(hydrated[5]).toMatchObject({ tag: "page", num: 5 });
      expect(getPages).not.toHaveBeenCalled();
      expect(transport.cacheEntryCount()).toBe(0);
      // A page cached in full answers from the cache; the rest from heads
      await taskLocators(transport).then((d) =>
        transport.hydrateLocators(d.slice(0, 2)),
      );
      const again = await transport.hydrateLocators(res.docs.slice(0, 3));
      expect(again.map((o) => o.num)).toEqual([0, 1, 2]);
      getPages.mockRestore();
    }
  });

  test("sparse and encrypted hydrations return the same objects in order", async () => {
    const key = await deriveCTRKeyFromPassword(
      "hydrate-pass",
      new Uint8Array(32).fill(7),
    );
    for (const transport of [
      await seededTransport(300),
      await seededTransport(300, key),
    ]) {
      const docs = await taskLocators(transport);
      // Every 9th locator, backwards: pages far apart in key order.
      const locators = docs.filter((_, i) => i % 9 === 0).reverse();
      // Unknown pages and refs are skipped, as before.
      const withMissing = [
        { ...locators[0], page: "Nope", ref: "Nope@1" },
        ...locators,
        { ...locators[1], ref: `${locators[1].page}@99` },
      ];
      const hydrated = await transport.hydrateLocators(withMissing);
      expect(hydrated.map((o) => o.ref)).toEqual(locators.map((l) => l.ref));
      expect(hydrated.map((o) => o.name)).toEqual(
        locators.map((l) =>
          l.ref.endsWith("@1") ? `${l.page} first` : `${l.page} second`,
        ),
      );
    }
  });
});

describe("LocalWasmTransport with strings and records the engine can't take", () => {
  const openTransports: LocalWasmTransport[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const t of openTransports.splice(0)) {
      await t.close();
    }
  });

  async function open(dbName: string): Promise<LocalWasmTransport> {
    const t = new LocalWasmTransport(new IndexedDBStore(dbName), {
      autoCompact: false,
    });
    openTransports.push(t);
    await t.init();
    return t;
  }

  async function pageNames(t: LocalWasmTransport): Promise<string[]> {
    const res = await t.execute({
      kind: "single",
      pred: { kind: "root_tag", tag: "page" },
    });
    if (res.kind !== "locators") throw new Error(`unexpected ${res.kind}`);
    return res.docs.map((d) => d.page).sort();
  }

  // `string.sub` in Space Lua counts UTF-16 units, so cutting an emoji in
  // half leaves a lone surrogate, in values and in attribute names.
  const half = "😀".slice(0, 1);

  test("engine JSON swaps lone surrogates for U+FFFD, with or without toWellFormed", () => {
    const value = { [`k${half}`]: [`${half}x`, "😀", "\\ud83d"], n: 1 };
    const expected = JSON.stringify({
      "k\uFFFD": ["\uFFFDx", "😀", "\\ud83d"],
      n: 1,
    });
    expect(wellFormedJson(value)).toBe(expected);
    expect(wellFormedJson({ a: "😀" })).toBe('{"a":"😀"}');
    const native = Object.getOwnPropertyDescriptor(
      String.prototype,
      "toWellFormed",
    );
    try {
      delete (String.prototype as { toWellFormed?: unknown }).toWellFormed;
      expect(toWellFormed(`a${half}b\uDE00😀`)).toBe("a\uFFFDb\uFFFD😀");
      expect(wellFormedJson(value)).toBe(expected);
    } finally {
      if (native)
        Object.defineProperty(String.prototype, "toWellFormed", native);
    }
  });

  test("a lone surrogate in an object neither fails the write nor wedges later ones", async () => {
    const dbName = uniqueDbName("lone_surrogate");
    const t = await open(dbName);
    await t.upsertPageObjects("A", [pageEntry("A")]);
    await t.upsertPageObjects("B", [
      pageEntry("B", { x: half, [`k${half}`]: "v", list: [`a${half}b`] }),
    ]);
    await t.upsertPageObjects("C", [pageEntry("C")]);
    await t.clearPage("A");
    await t.upsertPageObjects("D", [pageEntry("D", { x: `${half}${half}` })]);
    expect(t.generation()).toBe(5);
    expect(await pageNames(t)).toEqual(["B", "C", "D"]);

    // A query literal with a lone surrogate matches what was indexed.
    const res = await t.execute({
      kind: "single",
      pred: { kind: "eq", field: "x", value: half },
    });
    expect(res.kind === "locators" && res.docs.map((d) => d.page)).toEqual([
      "B",
    ]);
    // Hydration hands back the object as it was written.
    if (res.kind === "locators") {
      const [obj] = await t.hydrateLocators(res.docs);
      expect(obj.x).toBe(half);
    }
    await t.close();

    // The write log replays on reload; nothing is wiped.
    const t2 = await open(dbName);
    expect(t2.generation()).toBe(5);
    expect(await t2.isReindexInProgress()).toBe(false);
    expect(await pageNames(t2)).toEqual(["B", "C", "D"]);
    await t2.upsertPageObjects("E", [pageEntry("E")]);
    expect(await pageNames(t2)).toEqual(["B", "C", "D", "E"]);
  });

  test("a stored record the engine rejects drops its page and later writes still land", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const dbName = uniqueDbName("rejected_record");
    const t = await open(dbName);
    await t.upsertPageObjects("Good", [pageEntry("Good")]);
    await t.upsertPageObjects("Bad", [pageEntry("Bad")]);
    // An entry whose shape the engine refuses (a tag that isn't a string).
    const bad = {
      object: { ref: "Bad", tag: "page", name: "Bad" },
      indexed_tags: [42],
    } as unknown as IndexEntry;
    await t.upsertPageObjects("Bad", [bad]);
    await t.upsertPageObjects("Bad2", [bad]);
    await t.upsertPageObjects("Fine", [pageEntry("Fine")]);
    expect(t.generation()).toBe(5);
    expect(await pageNames(t)).toEqual(["Fine", "Good"]);

    await t.upsertPageObjects("Later", [pageEntry("Later")]);
    await t.clearPage("Good");
    expect(await pageNames(t)).toEqual(["Fine", "Later"]);
    await t.close();

    // Replaying the same records on reload skips them the same way instead
    // of wiping the index and asking for a reindex.
    const t2 = await open(dbName);
    expect(t2.generation()).toBe(7);
    expect(await t2.isReindexInProgress()).toBe(false);
    expect(await pageNames(t2)).toEqual(["Fine", "Later"]);
    await t2.upsertPageObjects("Bad", [pageEntry("Bad")]);
    expect(await pageNames(t2)).toEqual(["Bad", "Fine", "Later"]);
  });

  test("another tab catching up skips a rejected record too", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const dbName = uniqueDbName("rejected_record_peer");
    const a = await open(dbName);
    const b = await open(dbName);
    await a.upsertPageObjects("Good", [pageEntry("Good")]);
    await a.upsertPageObjects("Bad", [
      {
        object: { ref: "Bad", tag: "page", name: "Bad" },
        indexed_tags: [42],
      } as unknown as IndexEntry,
    ]);
    await b.upsertPageObjects("FromB", [pageEntry("FromB")]);
    expect(b.generation()).toBe(3);
    expect(await pageNames(b)).toEqual(["FromB", "Good"]);
  });
});
