import "fake-indexeddb/auto";
import { deriveCTRKeyFromPassword } from "@silverbulletmd/silverbullet/lib/crypto";
import { openDB } from "idb";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  IndexedDBStore,
  readRawPages,
  SECTIONS_PER_PACK,
} from "./idb_store.ts";
import { INDEX_STORE_FORMAT_VERSION } from "./index_store.ts";
import { InMemoryPayloadStore } from "./memory_store.ts";
import type { IndexEntry } from "./query_plan.ts";

let dbSeq = 0;
function uniqueDbName(prefix: string): string {
  dbSeq += 1;
  return `${prefix}_${Date.now()}_${dbSeq}`;
}

function makePageEntry(page: string, extra?: Record<string, any>): IndexEntry {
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

function makeTaskEntry(
  page: string,
  pos: number,
  name: string,
  tags: string[] = [],
): IndexEntry {
  return {
    object: {
      ref: `${page}@${pos}`,
      tag: "task",
      page,
      name,
      done: false,
      tags,
      itags: ["task", ...tags],
    },
    indexed_tags: ["task", ...tags],
  };
}

function collectRawStrings(val: unknown): string[] {
  const out: string[] = [];
  if (typeof val === "string") {
    out.push(val);
  } else if (val instanceof Uint8Array) {
    out.push(new TextDecoder().decode(val));
  } else if (ArrayBuffer.isView(val)) {
    out.push(
      new TextDecoder().decode(
        new Uint8Array(val.buffer, val.byteOffset, val.byteLength),
      ),
    );
  } else if (Array.isArray(val)) {
    for (const item of val) out.push(...collectRawStrings(item));
  } else if (val && typeof val === "object") {
    for (const [k, v] of Object.entries(val)) {
      out.push(k, ...collectRawStrings(v));
    }
  }
  return out;
}

describe("IndexedDBStore", () => {
  const openStores: IndexedDBStore[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const store of openStores.splice(0)) {
      await store.close();
    }
  });

  test("a large upsert keeps page order and the last value for each tag and cleaned ref", async () => {
    const store = new IndexedDBStore(uniqueDbName("dense"));
    openStores.push(store);
    await store.init();
    const page = "Notes";
    const tasks = Array.from({ length: 100 }, (_, i) =>
      makeTaskEntry(page, i, `Task ${i}`),
    );
    await store.writePageMutation(
      { op: "replace_page", page, entries: [tasks[1], tasks[0]] },
      1,
    );
    const changed = makeTaskEntry(page, 0, "Updated");
    changed.object.ref = "0";
    const anchor = {
      object: { ...tasks[1].object, tag: "anchor" },
      indexed_tags: ["anchor"],
    };
    await store.writePageMutation(
      { op: "upsert_page_objects", page, entries: [...tasks, anchor, changed] },
      2,
    );
    expect((await store.getPages([page])).get(page)).toEqual([
      tasks[1],
      changed,
      ...tasks.slice(2),
      anchor,
    ]);
  });

  test("persists pages, merges upserts, handles root vs secondary deleteObject, and compacts WAL", async () => {
    const dbName = uniqueDbName("idb_crud");
    const store = new IndexedDBStore(dbName);
    openStores.push(store);
    await store.init();

    const page = "Projects/Alpha";
    const taskAt10 = makeTaskEntry(page, 10, "Ship storage layer", ["urgent"]);
    const anchorAt10: IndexEntry = {
      object: {
        ref: `${page}@10`,
        tag: "anchor",
        page,
        name: "alpha-anchor",
      },
      indexed_tags: ["anchor"],
    };

    await store.writePageMutation(
      {
        op: "replace_page",
        page,
        entries: [taskAt10],
      },
      1,
    );
    await store.writePageMutation(
      {
        op: "upsert_page_objects",
        page,
        entries: [anchorAt10],
      },
      2,
    );

    let pages = await store.getPages([page]);
    expect(pages.get(page)).toHaveLength(2);

    // Secondary-tag delete leaves the host task intact while unlinking "urgent".
    await store.writePageMutation(
      {
        op: "delete_object",
        page,
        tag: "urgent",
        ref: `${page}@10`,
      },
      3,
    );
    pages = await store.getPages([page]);
    const entriesAfterSecDel = pages.get(page)!;
    expect(entriesAfterSecDel).toHaveLength(2);
    const taskEntry = entriesAfterSecDel.find((e) => e.object.tag === "task")!;
    expect(taskEntry.indexed_tags).toEqual(["task"]);

    // Root-tag delete removes only the anchor, leaving the colliding task at @10.
    await store.writePageMutation(
      {
        op: "delete_object",
        page,
        tag: "anchor",
        ref: `${page}@10`,
      },
      4,
    );
    pages = await store.getPages([page]);
    expect(pages.get(page)).toHaveLength(1);
    expect(pages.get(page)![0].object.tag).toBe("task");

    const walAfter2 = await store.readWalAfter(2);
    expect(walAfter2.map((w) => w.generation)).toEqual([3, 4]);

    await store.writeCompactedSnapshot(
      [
        { index: 0, bytes: new Uint8Array([1, 2, 3]) },
        { index: 1, bytes: new Uint8Array([4, 5, 6]) },
      ],
      2,
      3,
    );
    const cold = await store.readColdBootData();
    expect(cold.meta?.formatVersion).toBe(INDEX_STORE_FORMAT_VERSION);
    expect(cold.meta?.snapshotGen).toBe(3);
    expect(cold.sections).toHaveLength(2);
    expect(cold.walTail.map((w) => w.generation)).toEqual([4]);
  });

  test("keeps each page's page objects on their own, for both stores", async () => {
    const idb = new IndexedDBStore(uniqueDbName("idb_heads"));
    openStores.push(idb);
    await idb.init();
    for (const store of [idb, new InMemoryPayloadStore("heads")]) {
      const a = [makePageEntry("A"), makeTaskEntry("A", 5, "a task")];
      const b = [makePageEntry("B", { tags: ["x"] })];
      await store.writePageMutation(
        { op: "replace_page", page: "A", entries: a },
        1,
      );
      await store.writePageMutation(
        { op: "replace_page", page: "B", entries: b },
        2,
      );
      let heads = await store.getPageHeads(["A", "B", "C"]);
      expect(heads.get("A")).toEqual([a[0]]);
      expect(heads.get("B")).toEqual(b);
      expect(heads.has("C")).toBe(false);

      // An upsert of other objects keeps the head; a new page object replaces it
      const renamed = makePageEntry("A", { displayName: "Alpha" });
      await store.writePageMutation(
        {
          op: "upsert_page_objects",
          page: "A",
          entries: [renamed],
        },
        3,
      );
      heads = await store.getPageHeads(["A"]);
      expect(heads.get("A")).toEqual([renamed]);
      expect((await store.getPages(["A"])).get("A")).toHaveLength(2);

      // No page object left, or no page: no head
      await store.writePageMutation(
        {
          op: "replace_page",
          page: "A",
          entries: [a[1]],
        },
        4,
      );
      await store.writePageMutation(
        {
          op: "clear_page",
          page: "B",
        },
        5,
      );
      heads = await store.getPageHeads(["A", "B"]);
      expect(heads.size).toBe(0);

      await store.writePageMutation(
        {
          op: "replace_page",
          page: "B",
          entries: b,
        },
        6,
      );
      await store.clearAll();
      expect((await store.getPageHeads(["B"])).size).toBe(0);
    }
  });

  test("keeps page entries out of WAL records and replays them from the stored page", async () => {
    const dbName = uniqueDbName("idb_wal_slim");
    const store = new IndexedDBStore(dbName);
    openStores.push(store);
    await store.init();

    const p = "Notes/P";
    const q = "Notes/Q";
    const task = makeTaskEntry(p, 5, "First");
    const anchor: IndexEntry = {
      object: { ref: `${p}@9`, tag: "anchor", page: p, name: "a" },
      indexed_tags: ["anchor"],
    };
    await store.writePageMutation(
      {
        op: "replace_page",
        page: p,
        entries: [task],
      },
      1,
    );
    await store.writePageMutation(
      {
        op: "upsert_page_objects",
        page: p,
        entries: [anchor],
      },
      2,
    );
    await store.writePageMutation(
      { op: "replace_page", page: q, entries: [makePageEntry(q)] },
      3,
    );
    await store.writePageMutation(
      {
        op: "clear_page",
        page: q,
      },
      4,
    );

    // On disk, replace/upsert records name the page but carry no entries.
    const raw = await openDB(dbName);
    const stored = await raw.getAll("wal");
    raw.close();
    expect(stored.map((r) => Object.keys(r).sort())).toEqual([
      ["op", "page"],
      ["op", "page"],
      ["op", "page"],
      ["op", "page"],
    ]);

    // Read back, each becomes a replace with the page's current payload.
    const fullP = (await store.getPages([p])).get(p);
    expect(fullP).toHaveLength(2);
    const expected = [
      {
        generation: 1,
        record: { op: "replace_page", page: p, entries: fullP },
      },
      {
        generation: 2,
        record: { op: "replace_page", page: p, entries: fullP },
      },
      { generation: 3, record: { op: "replace_page", page: q, entries: [] } },
      { generation: 4, record: { op: "clear_page", page: q } },
    ];
    expect(await store.readWalAfter(0)).toEqual(expected);
    expect((await store.readColdBootData()).walTail).toEqual(expected);
  });

  test("re-reads the WAL when another writer moves the head mid-read", async () => {
    const dbName = uniqueDbName("idb_wal_race");
    const store = new IndexedDBStore(dbName);
    const other = new IndexedDBStore(dbName);
    openStores.push(store, other);
    await store.init();
    await other.init();

    const p = "Notes/Race";
    const v1 = makeTaskEntry(p, 1, "v1");
    const v2 = makeTaskEntry(p, 1, "v2");
    await store.writePageMutation(
      {
        op: "replace_page",
        page: p,
        entries: [v1],
      },
      1,
    );

    // Another tab commits gen 2 between our WAL read and payload read.
    const proto = Object.getPrototypeOf(store);
    const original = proto.readPayloadsAtHead;
    let raced = false;
    vi.spyOn(store as any, "readPayloadsAtHead").mockImplementation(
      async function (this: unknown, ...args: unknown[]) {
        if (!raced) {
          raced = true;
          await other.writePageMutation(
            {
              op: "replace_page",
              page: p,
              entries: [v2],
            },
            2,
          );
        }
        return original.apply(this, args);
      },
    );

    const tail = await store.readWalAfter(0);
    expect(raced).toBe(true);
    expect(tail.map((e) => e.generation)).toEqual([1, 2]);
    for (const e of tail) {
      expect(e.record).toEqual({ op: "replace_page", page: p, entries: [v2] });
    }
  });

  test("packs sections, rewrites only dirty packs, and trims packs when the snapshot shrinks", async () => {
    const dbName = `idb_store_packs_${Math.random()}`;
    const store = new IndexedDBStore(dbName);
    openStores.push(store);
    await store.init();
    const section = (i: number, v: number) => new Uint8Array([i, v]);
    const total = SECTIONS_PER_PACK * 2 + 4;

    const all = Array.from({ length: total }, (_, i) => ({
      index: i,
      bytes: section(i, 0),
    }));
    await store.writeCompactedSnapshot(all, total, 1);
    const countPacks = async () => {
      const raw = await openDB(dbName);
      try {
        return await raw.count("index_sections");
      } finally {
        raw.close();
      }
    };
    expect(await countPacks()).toBe(3);

    // Incremental: two dirty sections in different packs, the rest kept.
    const dirty = [SECTIONS_PER_PACK + 1, total - 1];
    await store.writeCompactedSnapshot(
      dirty.map((i) => ({ index: i, bytes: section(i, 1) })),
      total,
      2,
      total,
    );
    let cold = await store.readColdBootData();
    expect(cold.sections.map((b) => [...b])).toEqual(
      Array.from({ length: total }, (_, i) => [i, dirty.includes(i) ? 1 : 0]),
    );

    // Shrink into the middle of the second pack: the third pack goes, the
    // second is cut to its first two sections.
    const shrunk = SECTIONS_PER_PACK + 2;
    await store.writeCompactedSnapshot(
      [{ index: 3, bytes: section(3, 2) }],
      shrunk,
      3,
      total,
    );
    cold = await store.readColdBootData();
    expect(cold.sections.map((b) => [...b])).toEqual(
      Array.from({ length: shrunk }, (_, i) => [
        i,
        i === 3 ? 2 : dirty.includes(i) ? 1 : 0,
      ]),
    );
    expect(await countPacks()).toBe(2);
  });

  test("test_e2ee_encryption_roundtrip: zero plaintext leaks in raw IDB and decrypts on reload", async () => {
    const dbName = uniqueDbName("idb_e2ee");
    const secretPage = "Secret/QuarterlyPlan";
    const secretTitle = "TopSecretProjectPhoenix";
    const secretNote = "ClassifiedLaunchMilestone";

    const key = await deriveCTRKeyFromPassword(
      "hunter2-passphrase",
      new Uint8Array(32).fill(7),
    );
    const store = new IndexedDBStore(dbName, { encryptionKey: key });
    openStores.push(store);
    await store.init();

    const entries = [
      makePageEntry(secretPage, { summary: secretTitle }),
      makeTaskEntry(secretPage, 42, secretNote),
    ];
    await store.writePageMutation(
      {
        op: "replace_page",
        page: secretPage,
        entries,
      },
      1,
    );
    await store.writeCompactedSnapshot(
      [
        {
          index: 0,
          bytes: new TextEncoder().encode(
            `${secretPage}:${secretTitle}:${secretNote}`,
          ),
        },
      ],
      1,
      1,
    );
    await store.writePageMutation(
      {
        op: "upsert_page_objects",
        page: secretPage,
        entries,
      },
      2,
    );
    await store.updateMeta((cur) => ({
      formatVersion: cur?.formatVersion ?? INDEX_STORE_FORMAT_VERSION,
      indexVersion: 16,
      snapshotGen: cur?.snapshotGen ?? 1,
      sectionCount: cur?.sectionCount ?? 1,
      reindexInProgress: false,
    }));

    // Inspect raw IndexedDB contents directly without any decryption key.
    const rawDb = await openDB(dbName, 2);
    try {
      for (const storeName of [
        "pages",
        "index_sections",
        "wal",
        "meta",
      ] as const) {
        const tx = rawDb.transaction(storeName, "readonly");
        const keys = await tx.store.getAllKeys();
        const vals = await tx.store.getAll();
        await tx.done;
        const dump = [
          ...keys.flatMap(collectRawStrings),
          ...vals.flatMap(collectRawStrings),
        ].join("\n");
        expect(dump).not.toContain(secretPage);
        expect(dump).not.toContain(secretTitle);
        expect(dump).not.toContain(secretNote);
      }
    } finally {
      rawDb.close();
    }

    await store.close();

    const reopened = new IndexedDBStore(dbName, { encryptionKey: key });
    openStores.push(reopened);
    await reopened.init();
    const loadedPages = await reopened.getPages([secretPage]);
    expect(loadedPages.get(secretPage)).toHaveLength(2);
    expect(loadedPages.get(secretPage)![0].object.summary).toBe(secretTitle);

    const cold = await reopened.readColdBootData();
    expect(cold.meta?.indexVersion).toBe(16);
    expect(cold.sections).toHaveLength(1);
    expect(cold.walTail).toHaveLength(1);
    expect(cold.walTail[0].generation).toBe(2);
  });

  test("test_ios_idb_handle_recovery: recovers transparently on InvalidStateError / AbortError / UnknownError", async () => {
    const dbName = uniqueDbName("idb_ios_recover");
    const store = new IndexedDBStore(dbName);
    openStores.push(store);
    await store.init();

    const page = "Notes/MobileDraft";
    const entry = makePageEntry(page);
    await store.writePageMutation(
      {
        op: "replace_page",
        page,
        entries: [entry],
      },
      1,
    );

    // 1. Simulate iOS closing the underlying IDBDatabase handle while backgrounded.
    const rawHandle = store.getRawDb();
    expect(rawHandle).toBeDefined();
    rawHandle!.close();

    // Read should catch InvalidStateError, reopen, and succeed.
    const recoveredRead = await store.getPages([page]);
    expect(recoveredRead.get(page)).toHaveLength(1);

    // 2. Simulate AbortError and UnknownError on transaction() once each.
    for (const errName of ["AbortError", "UnknownError"] as const) {
      const db = store.getRawDb()!;
      const origTx = db.transaction.bind(db);
      let injected = false;
      vi.spyOn(db, "transaction").mockImplementation(((...args: any[]) => {
        if (!injected) {
          injected = true;
          throw new DOMException(`Simulated ${errName}`, errName);
        }
        return (origTx as any)(...args);
      }) as typeof db.transaction);

      const nextPage = `Notes/${errName}`;
      const nextEntry = makePageEntry(nextPage);
      await store.writePageMutation(
        {
          op: "replace_page",
          page: nextPage,
          entries: [nextEntry],
        },
        errName === "AbortError" ? 2 : 3,
      );
      const check = await store.getPages([nextPage]);
      expect(check.get(nextPage)).toHaveLength(1);
    }

    // 3. Proactive recovery on visibilitychange (visible) & pageshow.
    const visListeners: Array<() => void> = [];
    const pageShowListeners: Array<() => void> = [];
    vi.stubGlobal("document", {
      visibilityState: "visible",
      addEventListener: (ev: string, fn: () => void) => {
        if (ev === "visibilitychange") visListeners.push(fn);
      },
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal("window", {
      addEventListener: (ev: string, fn: () => void) => {
        if (ev === "pageshow") pageShowListeners.push(fn);
      },
      removeEventListener: vi.fn(),
    });

    const lifecycleStore = new IndexedDBStore(dbName);
    openStores.push(lifecycleStore);
    await lifecycleStore.init();
    const closedHandle = lifecycleStore.getRawDb()!;
    closedHandle.close();

    expect(visListeners.length).toBeGreaterThan(0);
    visListeners[0]();
    await new Promise((r) => setTimeout(r, 20));
    expect(lifecycleStore.getRawDb()).toBeDefined();
    expect(lifecycleStore.getRawDb()).not.toBe(closedHandle);

    const closedHandle2 = lifecycleStore.getRawDb()!;
    closedHandle2.close();
    pageShowListeners[0]();
    await new Promise((r) => setTimeout(r, 20));
    expect(lifecycleStore.getRawDb()).toBeDefined();
    expect(lifecycleStore.getRawDb()).not.toBe(closedHandle2);
  });

  test("InMemoryPayloadStore performs zero IDB operations", async () => {
    const openSpy = vi.spyOn(globalThis.indexedDB, "open");
    const store = new InMemoryPayloadStore("ephemeral_mem");
    expect(store.isPersistent).toBe(false);
    await store.init();

    const entry = makePageEntry("Notes/Ephemeral");
    await store.writePageMutation(
      {
        op: "replace_page",
        page: "Notes/Ephemeral",
        entries: [entry],
      },
      1,
    );

    const pages = await store.getPages(["Notes/Ephemeral"]);
    expect(pages.get("Notes/Ephemeral")).toHaveLength(1);
    expect(openSpy).not.toHaveBeenCalled();

    await store.clearAll();
    expect((await store.getPages(["Notes/Ephemeral"])).size).toBe(0);
    await store.close();
  });

  test("attaches tx.done handlers so mid-transaction aborts cause zero unhandled rejections", async () => {
    const dbName = uniqueDbName("idb_tx_done_abort");
    const store = new IndexedDBStore(dbName);
    openStores.push(store);
    await store.init();

    const page = "Notes/TxAbort";
    const entry = makePageEntry(page);
    await store.writePageMutation(
      {
        op: "replace_page",
        page,
        entries: [entry],
      },
      1,
    );
    await store.setMeta({
      formatVersion: INDEX_STORE_FORMAT_VERSION,
      indexVersion: 16,
      snapshotGen: 0,
      sectionCount: 0,
      reindexInProgress: false,
    });

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    const origTx = IDBDatabase.prototype.transaction;
    let abortNext = true;
    let abortCount = 0;
    try {
      vi.spyOn(IDBDatabase.prototype, "transaction").mockImplementation(
        function (this: IDBDatabase, ...args: any[]) {
          const tx = origTx.apply(this, args as any);
          if (abortNext) {
            abortNext = false;
            abortCount += 1;
            // Simulate a mid-transaction AbortError where both request and tx.done reject.
            queueMicrotask(() => {
              try {
                tx.abort();
              } catch {
                // Ignore if already finished.
              }
            });
          }
          return tx;
        },
      );

      const meta = await store.getMeta();
      expect(meta?.indexVersion).toBe(16);

      // Repeat for getPages() on the reopened handle.
      abortNext = true;
      const pages = await store.getPages([page]);
      expect(pages.get(page)).toHaveLength(1);
      expect(abortCount).toBe(2);

      await new Promise((r) => setTimeout(r, 10));
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("readRawPages", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function storeWith(keys: string[]) {
    const db = await openDB(uniqueDbName("raw_pages"), 1, {
      upgrade(db) {
        db.createObjectStore("pages");
      },
    });
    const tx = db.transaction("pages", "readwrite");
    for (const k of keys) await tx.store.put(`v:${k}`, k);
    await tx.done;
    return db;
  }

  test("reads runs of keys with one getAll each, bridging small gaps", async () => {
    const all = Array.from(
      { length: 100 },
      (_, i) => `k${String(i).padStart(3, "0")}`,
    );
    const db = await storeWith(all);
    // 0-19 and 22-39 join (a gap of 2 is bridged) and split every 16
    // records; 43-59 is its own run (a gap of 3 splits). Asked for out of
    // order and with a key that isn't stored.
    const wanted = [
      ...all.slice(43, 60),
      "k0505",
      ...all.slice(0, 20),
      ...all.slice(22, 40),
    ];
    const proto = globalThis.IDBObjectStore.prototype as any;
    const getAll = vi.spyOn(proto, "getAll");
    const get = vi.spyOn(proto, "get");
    const getAllKeys = vi.spyOn(proto, "getAllKeys");
    const tx = db.transaction("pages", "readonly");
    const values = await readRawPages(tx.store, wanted);
    expect(values).toEqual(
      wanted.map((k) => (k === "k0505" ? undefined : `v:${k}`)),
    );
    expect(getAllKeys).toHaveBeenCalledTimes(1);
    expect(getAll).toHaveBeenCalledTimes(5);
    expect(get).not.toHaveBeenCalled();
    db.close();
  });

  test("reads short lists and sparse spans one get per key", async () => {
    const all = Array.from(
      { length: 200 },
      (_, i) => `k${String(i).padStart(3, "0")}`,
    );
    const db = await storeWith(all);
    const proto = globalThis.IDBObjectStore.prototype as any;
    const getAll = vi.spyOn(proto, "getAll");
    const get = vi.spyOn(proto, "get");
    for (const wanted of [
      all.slice(0, 5),
      all.filter((_, i) => i % 5 === 0), // 5 keys in the span per wanted key
    ]) {
      get.mockClear();
      const tx = db.transaction("pages", "readonly");
      expect(await readRawPages(tx.store, wanted)).toEqual(
        wanted.map((k) => `v:${k}`),
      );
      expect(get).toHaveBeenCalledTimes(wanted.length);
    }
    expect(getAll).not.toHaveBeenCalled();
    db.close();
  });
});
