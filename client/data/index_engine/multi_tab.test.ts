import "fake-indexeddb/auto";
import type { EventHookT } from "@silverbulletmd/silverbullet/type/manifest";
import { afterEach, describe, expect, test, vi } from "vitest";
import { Config } from "../../config.ts";
import { EventHook } from "../../plugos/hooks/event.ts";
import { System } from "../../plugos/system.ts";
import { DataStore } from "../datastore.ts";
import { MemoryKvPrimitives } from "../memory_kv_primitives.ts";
import { DataStoreMQ } from "../mq.datastore.ts";
import { ObjectIndex } from "../object_index.ts";
import { IndexedDBStore } from "./idb_store.ts";
import {
  IndexWriteConflictError,
  SnapshotConflictError,
  type WalRecord,
} from "./index_store.ts";
import type { IndexEntry } from "./query_plan.ts";
import type { BroadcastChannelLike } from "./store_sync.ts";
import { LocalWasmTransport } from "./wasm_transport.ts";

let seq = 0;
function uniqueDbName(prefix: string): string {
  seq += 1;
  return `${prefix}_${Date.now()}_${seq}`;
}

function pageEntry(page: string, extra?: Record<string, any>): IndexEntry {
  return {
    object: { ref: page, tag: "page", name: page, ...extra },
    indexed_tags: ["page"],
  };
}

function taskEntry(page: string, pos: number, name: string): IndexEntry {
  return {
    object: { ref: `${page}@${pos}`, tag: "task", page, name, done: false },
    indexed_tags: ["task"],
  };
}

type HeldChannel = BroadcastChannelLike & {
  hold(): void;
  release(): void;
};

/** In-process BroadcastChannel stand-in whose delivery can be held back. */
function createHub() {
  const peers = new Set<{
    held: boolean;
    queue: unknown[];
    onmessage: ((ev: { data: unknown }) => void) | null;
  }>();
  return (_name: string): HeldChannel => {
    const self = {
      held: false,
      queue: [] as unknown[],
      onmessage: null as ((ev: { data: unknown }) => void) | null,
    };
    peers.add(self);
    return {
      get onmessage() {
        return self.onmessage;
      },
      set onmessage(fn) {
        self.onmessage = fn;
      },
      postMessage(data: unknown) {
        for (const peer of peers) {
          if (peer === self) continue;
          const copy = structuredClone(data);
          if (peer.held) peer.queue.push(copy);
          else peer.onmessage?.({ data: copy });
        }
      },
      close() {
        peers.delete(self);
      },
      hold() {
        self.held = true;
      },
      release() {
        self.held = false;
        for (const item of self.queue.splice(0)) {
          self.onmessage?.({ data: item });
        }
      },
    };
  };
}

const settle = () => new Promise((r) => setTimeout(r, 20));

async function pageNames(t: LocalWasmTransport): Promise<string[]> {
  const resp = await t.execute({
    kind: "single",
    pred: { kind: "root_tag", tag: "page" },
  });
  if (resp.kind !== "locators") throw new Error(`unexpected ${resp.kind}`);
  return resp.docs.map((d) => d.page).sort();
}

async function taskNames(t: LocalWasmTransport): Promise<string[]> {
  const resp = await t.execute({
    kind: "single",
    pred: { kind: "root_tag", tag: "task" },
  });
  if (resp.kind !== "locators") throw new Error(`unexpected ${resp.kind}`);
  const objs = await t.hydrateLocators(resp.docs);
  return objs.map((o) => o.name as string).sort();
}

describe("LocalWasmTransport across tabs", () => {
  const open: LocalWasmTransport[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const t of open.splice(0)) await t.close();
  });

  async function tab(
    dbName: string,
    hub?: ReturnType<typeof createHub>,
  ): Promise<{
    t: LocalWasmTransport;
    store: IndexedDBStore;
    ch?: HeldChannel;
  }> {
    const store = new IndexedDBStore(dbName);
    let ch: HeldChannel | undefined;
    const t = new LocalWasmTransport(store, {
      autoCompact: false,
      createBroadcastChannel: hub
        ? (name) => {
            ch = hub(name);
            return ch;
          }
        : undefined,
    });
    open.push(t);
    await t.init();
    return { t, store, ch };
  }

  test("the store rejects a write that does not follow its head", async () => {
    const store = new IndexedDBStore(uniqueDbName("head_guard"));
    await store.init();
    const rec = (page: string): WalRecord => ({
      op: "replace_page",
      page,
      entries: [pageEntry(page)],
    });
    await store.writePageMutation(rec("A"), 1);
    await expect(store.writePageMutation(rec("B"), 1)).rejects.toBeInstanceOf(
      IndexWriteConflictError,
    );
    // Nothing from the rejected write landed.
    expect((await store.getPages(["B"])).size).toBe(0);
    expect((await store.getHead()).gen).toBe(1);
    await store.close();
  });

  test("two tabs writing at once lose nothing, in memory or on disk", async () => {
    const dbName = uniqueDbName("concurrent_writers");
    const hub = createHub();
    const a = await tab(dbName, hub);
    const b = await tab(dbName, hub);
    // Neither tab hears the other until both writes are done.
    a.ch!.hold();
    b.ch!.hold();

    await Promise.all([
      a.t.upsertPageObjects("Alpha", [pageEntry("Alpha")]),
      b.t.upsertPageObjects("Beta", [pageEntry("Beta")]),
    ]);
    // Same page, different objects: the second upsert must not drop the first.
    await Promise.all([
      a.t.upsertPageObjects("Shared", [taskEntry("Shared", 1, "from A")]),
      b.t.upsertPageObjects("Shared", [taskEntry("Shared", 2, "from B")]),
    ]);
    a.ch!.release();
    b.ch!.release();
    await settle();

    for (const t of [a.t, b.t]) {
      expect(t.generation()).toBe(4);
      expect(await pageNames(t)).toEqual(["Alpha", "Beta"]);
      expect(await taskNames(t)).toEqual(["from A", "from B"]);
    }

    const c = await tab(dbName);
    expect(c.t.generation()).toBe(4);
    expect(await pageNames(c.t)).toEqual(["Alpha", "Beta"]);
    expect(await taskNames(c.t)).toEqual(["from A", "from B"]);
  });

  test("tabs with different layouts compact without corrupting the snapshot", async () => {
    const dbName = uniqueDbName("cross_tab_compaction");
    const hub = createHub();
    const a = await tab(dbName, hub);
    const b = await tab(dbName, hub);

    for (let i = 0; i < 3; i++) {
      await a.t.upsertPageObjects(`A${i}`, [pageEntry(`A${i}`, { i })]);
    }
    await settle();
    expect((await a.t.compact()).compacted).toBe(true);

    await b.t.upsertPageObjects("B0", [pageEntry("B0")]);
    await settle();
    // B never loaded A's sections, so it must rewrite them all.
    expect((await b.t.compact()).compacted).toBe(true);

    await a.t.upsertPageObjects("A3", [pageEntry("A3")]);
    await a.t.clearPage("A0");
    await settle();
    // A's lineage is now foreign: it adopts B's layout, then writes incrementally.
    const res = await a.t.compact();
    expect(res.compacted).toBe(true);
    expect(res.snapshotGen).toBe(6);

    const expected = ["A1", "A2", "A3", "B0"];
    expect(await pageNames(a.t)).toEqual(expected);
    expect(await pageNames(b.t)).toEqual(expected);
    const c = await tab(dbName);
    expect(c.t.generation()).toBe(6);
    expect(await pageNames(c.t)).toEqual(expected);
  });

  test("a tab that fell behind never overwrites a newer snapshot", async () => {
    const dbName = uniqueDbName("stale_compaction");
    const hub = createHub();
    const a = await tab(dbName, hub);
    const b = await tab(dbName, hub);

    await b.t.upsertPageObjects("Early", [pageEntry("Early")]);
    await settle();
    b.ch!.hold();
    for (let i = 0; i < 3; i++) {
      await a.t.upsertPageObjects(`Late${i}`, [pageEntry(`Late${i}`)]);
    }
    expect((await a.t.compact()).snapshotGen).toBe(4);

    expect(b.t.generation()).toBe(1);
    expect((await b.t.compact()).compacted).toBe(false);

    const c = await tab(dbName);
    expect(await pageNames(c.t)).toEqual(["Early", "Late0", "Late1", "Late2"]);
  });

  test("a tab that missed a wipe resyncs instead of reusing old generations", async () => {
    const dbName = uniqueDbName("epoch");
    const hub = createHub();
    const a = await tab(dbName, hub);
    const b = await tab(dbName, hub);

    await b.t.upsertPageObjects("Old", [pageEntry("Old")]);
    await settle();
    b.ch!.hold();
    await a.t.clearAll();
    // The counter climbs back to where B believes it is.
    await a.t.upsertPageObjects("New", [pageEntry("New")]);
    expect(a.t.generation()).toBe(b.t.generation());

    await b.t.upsertPageObjects("FromB", [pageEntry("FromB")]);
    expect(await pageNames(b.t)).toEqual(["FromB", "New"]);
    b.ch!.release();
    await settle();
    expect(await pageNames(a.t)).toEqual(["FromB", "New"]);
  });

  test("a failed store write leaves the engine untouched", async () => {
    const { t, store } = await tab(uniqueDbName("failed_write"));
    vi.spyOn(store, "writePageMutation").mockRejectedValueOnce(
      new DOMException("quota", "QuotaExceededError"),
    );
    await expect(
      t.upsertPageObjects("Lost", [pageEntry("Lost")]),
    ).rejects.toThrow();
    expect(t.generation()).toBe(0);
    expect(await pageNames(t)).toEqual([]);

    await t.upsertPageObjects("Kept", [pageEntry("Kept")]);
    expect(t.generation()).toBe(1);
    expect(await pageNames(t)).toEqual(["Kept"]);
  });

  /** An ObjectIndex over `t`, and the tags it announces to widgets. */
  function watchTags(t: LocalWasmTransport, tags: string[]) {
    const ds = new DataStore(new MemoryKvPrimitives());
    const eventHook = new EventHook();
    new System<EventHookT>(undefined).addHook(eventHook);
    new ObjectIndex(
      ds,
      new Config(),
      eventHook,
      new DataStoreMQ(ds, eventHook),
      t,
    );
    const fired: string[] = [];
    for (const tag of tags) {
      eventHook.addLocalListener(`index:tag:${tag}`, () => fired.push(tag));
    }
    return {
      fired,
      flush: () => eventHook.dispatchEvent("mq:emptyQueue:indexQueue"),
    };
  }

  test("a tab that reloads past another tab's compaction announces every tag", async () => {
    const dbName = uniqueDbName("reload_notifies");
    const hub = createHub();
    const a = await tab(dbName, hub);
    const b = await tab(dbName, hub);
    const widgets = watchTags(b.t, ["task", "page"]);

    // B is frozen in the background while A reindexes and compacts.
    b.ch!.hold();
    await a.t.upsertPageObjects("T", [
      pageEntry("T"),
      taskEntry("T", 1, "only in snapshot"),
    ]);
    expect((await a.t.compact()).compacted).toBe(true);

    await b.t.catchUp();
    expect(await taskNames(b.t)).toEqual(["only in snapshot"]);
    await widgets.flush();
    expect(widgets.fired.sort()).toEqual(["page", "task"]);
  });

  test("a tab that reloads after another tab's clear announces the vanished tags", async () => {
    const dbName = uniqueDbName("clear_notifies");
    const hub = createHub();
    const a = await tab(dbName, hub);
    const b = await tab(dbName, hub);
    await a.t.upsertPageObjects("T", [taskEntry("T", 1, "gone soon")]);
    await settle();
    expect(await taskNames(b.t)).toEqual(["gone soon"]);
    const widgets = watchTags(b.t, ["task"]);

    await a.t.clearAll();
    await settle();
    expect(await taskNames(b.t)).toEqual([]);
    await widgets.flush();
    expect(widgets.fired).toEqual(["task"]);
  });

  test("adopting another tab's snapshot layout announces what it brought in", async () => {
    const dbName = uniqueDbName("adopt_notifies");
    const hub = createHub();
    const a = await tab(dbName, hub);
    const b = await tab(dbName, hub);
    b.ch!.hold();
    await a.t.upsertPageObjects("T", [taskEntry("T", 1, "unheard")]);
    const events: { fullReload?: boolean }[] = [];
    b.t.onChanged((e) => events.push(e));
    // The first attempt finds a foreign layout; B reloads it from the store.
    vi.spyOn(
      b.t as unknown as { compactOnce: () => Promise<unknown> },
      "compactOnce",
    ).mockRejectedValueOnce(new SnapshotConflictError("lineage"));

    await b.t.compact();
    expect(await taskNames(b.t)).toEqual(["unheard"]);
    expect(events.some((e) => e.fullReload)).toBe(true);
  });

  test("a Wasm trap during a query rebuilds the engine from the store", async () => {
    const { t } = await tab(uniqueDbName("trap"));
    await t.upsertPageObjects("Survivor", [pageEntry("Survivor")]);

    const wasm = (t as unknown as { wasm: { callJson: unknown } }).wasm;
    wasm.callJson = () => {
      throw new WebAssembly.RuntimeError("unreachable");
    };
    expect(await pageNames(t)).toEqual(["Survivor"]);
    expect(t.generation()).toBe(1);
  });
});
