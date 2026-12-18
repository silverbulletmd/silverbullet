import type { ObjectValue } from "@silverbulletmd/silverbullet/type/index";
import type { EventHookT } from "@silverbulletmd/silverbullet/type/manifest";
import { describe, expect, test, vi } from "vitest";
import { createMockSystem } from "../../plug-api/system_mock.ts";
import { extractFrontMatter } from "../../plugs/index/frontmatter.ts";
import { indexPage } from "../../plugs/index/page.ts";
import { Config } from "../config.ts";
import { parseMarkdown } from "../markdown_parser/parser.ts";
import { EventHook } from "../plugos/hooks/event.ts";
import { System } from "../plugos/system.ts";
import { evalExpression } from "../space_lua/compiler/compile.ts";
import { parseExpressionString } from "../space_lua/parse.ts";
import { LuaEnv, LuaStackFrame, LuaTable } from "../space_lua/runtime.ts";
import { luaBuildStandardEnv } from "../space_lua/stdlib.ts";
import { DataStore } from "./datastore.ts";
import { InMemoryPayloadStore } from "./index_engine/memory_store.ts";
import {
  type IndexQueryCollection,
  isIndexQueryCollection,
} from "./index_engine/planner_source.ts";
import { createTestIndex, TEST_ENGINES } from "./index_engine/test_engine.ts";
import { seedPage } from "./index_engine/test_seed.ts";
import { LocalWasmTransport } from "./index_engine/wasm_transport.ts";
import { MemoryKvPrimitives } from "./memory_kv_primitives.ts";
import { DataStoreMQ } from "./mq.datastore.ts";
import { ObjectIndex } from "./object_index.ts";

describe.each(TEST_ENGINES)("ObjectIndex on %s", (engine) => {
  // Tests of the KV transport itself (its lock name) run on KV only.
  const kvOnly = test.skipIf(engine !== "kv");

  async function makeObjectIndex(): Promise<ObjectIndex> {
    return (await createTestIndex(engine)).index;
  }

  async function makeIndexWithConfig() {
    const { index, config } = await createTestIndex(engine);
    return { objectIndex: index, config };
  }

  function taskObject(ref: string, page: string): ObjectValue<any> {
    return {
      ref,
      tag: "task",
      page,
      name: ref,
      done: false,
    } as ObjectValue<any>;
  }

  function queryWhere(
    objectIndex: ObjectIndex,
    tag: string,
    where: string,
  ): Promise<any[]> {
    return objectIndex.queryLuaObjects(new LuaEnv(), tag, {
      objectVariable: "_",
      where: parseExpressionString(where),
    });
  }

  function pageObject(ref: string): ObjectValue<any> {
    return { ref, tag: "page", name: ref, extra: "x" } as ObjectValue<any>;
  }

  async function queryPages(objectIndex: ObjectIndex): Promise<any[]> {
    return objectIndex.queryLuaObjects(new LuaEnv(), "page", {});
  }

  describe("ObjectIndex queries", () => {
    test("callers get isolated copies, not shared objects", async () => {
      const { objectIndex } = await makeIndexWithConfig();
      await objectIndex.indexObjects("TestPage", [pageObject("a")]);
      const first = await queryPages(objectIndex);
      first[0].name = "MUTATED";
      const second = await queryPages(objectIndex);
      expect(second[0].name).toBe("a");
    });

    test("an index write shows in the next query", async () => {
      const { objectIndex } = await makeIndexWithConfig();
      await objectIndex.indexObjects("TestPage", [pageObject("a")]);
      expect((await queryPages(objectIndex)).length).toBe(1);
      await objectIndex.indexObjects("OtherPage", [pageObject("b")]);
      expect((await queryPages(objectIndex)).length).toBe(2);
    });

    test("clearing a file's index shows in the next query", async () => {
      const { objectIndex } = await makeIndexWithConfig();
      await objectIndex.indexObjects("TestPage", [pageObject("a")]);
      expect((await queryPages(objectIndex)).length).toBe(1);
      await objectIndex.clearFileIndex("TestPage.md");
      expect((await queryPages(objectIndex)).length).toBe(0);
    });

    test("clearing a file's index clears every tag the file had", async () => {
      const { objectIndex } = await makeIndexWithConfig();
      await objectIndex.indexObjects("TestPage", [
        pageObject("TestPage"),
        taskObject("TestPage@1", "TestPage"),
      ]);
      expect((await queryPages(objectIndex)).length).toBe(1);
      expect(
        (await objectIndex.queryLuaObjects(new LuaEnv(), "task", {})).length,
      ).toBe(1);
      await objectIndex.clearFileIndex("TestPage.md");
      expect((await queryPages(objectIndex)).length).toBe(0);
      expect(
        (await objectIndex.queryLuaObjects(new LuaEnv(), "task", {})).length,
      ).toBe(0);
    });

    test("where results don't let callers mutate the store", async () => {
      const { objectIndex } = await makeIndexWithConfig();
      await objectIndex.indexObjects("TestPage", [pageObject("a")]);
      await objectIndex.indexObjects("OtherPage", [pageObject("b")]);
      const first = await queryWhere(objectIndex, "page", `_.name == "a"`);
      expect(first.map((p) => p.name)).toEqual(["a"]);
      first[0].name = "MUTATED";
      first[0].extra = "MUTATED";
      const again = await queryWhere(objectIndex, "page", `_.name == "a"`);
      expect(again.map((p) => [p.name, p.extra])).toEqual([["a", "x"]]);
      expect((await queryPages(objectIndex)).map((p) => p.name).sort()).toEqual(
        ["a", "b"],
      );
    });

    test("a long where scan yields to other tasks", async () => {
      const { objectIndex } = await makeIndexWithConfig();
      for (let i = 0; i < 20; i++) {
        await objectIndex.indexObjects(`Page${i}`, [pageObject(`p${i}`)]);
      }
      let timerRan = false;
      let timerRanBeforeDone = false;
      let clock = performance.now();
      const now = vi
        .spyOn(performance, "now")
        .mockImplementation(() => (clock += 20));
      try {
        setTimeout(() => {
          timerRan = true;
        }, 0);
        // Let the timer fall due, so the first real macrotask turn runs it
        const due = Date.now() + 3;
        while (Date.now() < due) {
          // spin
        }
        // Concatenation keeps the where in Lua on every engine
        await queryWhere(objectIndex, "page", `_.name .. "" == "none"`);
        timerRanBeforeDone = timerRan;
      } finally {
        now.mockRestore();
      }
      expect(timerRanBeforeDone).toBe(true);
    });

    test("where sees a tag's metatable, and results keep it", async () => {
      const { objectIndex, config } = await makeIndexWithConfig();
      const index = new LuaTable();
      void index.set("kind", "special");
      const mt = new LuaTable();
      void mt.set("__index", index);
      config.set(["tags", "page", "metatable"], mt);
      await objectIndex.indexObjects("TestPage", [pageObject("a")]);
      await objectIndex.indexObjects("OtherPage", [pageObject("b")]);
      const results = await objectIndex.objectsWithTag("page").query(
        {
          objectVariable: "_",
          where: parseExpressionString(`_.kind == "special" and _.name == "a"`),
        },
        new LuaEnv(),
        LuaStackFrame.lostFrame,
      );
      expect(results.length).toBe(1);
      expect(results[0]).toBeInstanceOf(LuaTable);
      expect(results[0].metatable).toBe(mt);
      expect(results[0].rawGet("name")).toBe("a");
    });

    test("queryLuaObjects returns stored objects without the tag's metatable", async () => {
      const { objectIndex, config } = await makeIndexWithConfig();
      const index = new LuaTable();
      void index.set("kind", "special");
      const mt = new LuaTable();
      void mt.set("__index", index);
      config.set(["tags", "page", "metatable"], mt);
      await objectIndex.indexObjects("TestPage", [pageObject("a")]);
      expect(
        await queryWhere(objectIndex, "page", `_.kind == "special"`),
      ).toEqual([]);
      const [row] = await queryWhere(objectIndex, "page", `_.name == "a"`);
      expect(row).not.toBeInstanceOf(LuaTable);
      expect(row.name).toBe("a");
    });

    test("filtered collections combine their filter with the query's where", async () => {
      const { objectIndex } = await makeIndexWithConfig();
      await objectIndex.indexObjects("Folder/A", [pageObject("Folder/A")]);
      await objectIndex.indexObjects("Folder/B", [pageObject("Folder/B")]);
      await objectIndex.indexObjects("Other", [pageObject("Other")]);
      const results = await objectIndex.subPages("Folder").query(
        {
          objectVariable: "p",
          where: parseExpressionString(`p.name ~= "Folder/B"`),
        },
        luaBuildStandardEnv(),
        LuaStackFrame.lostFrame,
      );
      expect(results.map((p: any) => p.name)).toEqual(["Folder/A"]);
    });
  });

  test("every collection is answered through the index transport", async () => {
    const objectIndex = await makeObjectIndex();
    const transport = objectIndex.getTransport();
    for (const collection of [
      objectIndex.objectsWithTag("page"),
      objectIndex.linkObjects(),
      objectIndex.contentPages(),
      objectIndex.libraryPages("t"),
      objectIndex.relations("spouse"),
      objectIndex.rootTaggedObjects("page", "t"),
      objectIndex.tagRecords(),
      objectIndex.dataObjects(),
      objectIndex.dataObjects("t"),
      objectIndex.subPages("Folder"),
    ]) {
      expect(isIndexQueryCollection(collection)).toBe(true);
      expect((collection as IndexQueryCollection).transport).toBe(transport);
    }
    await objectIndex.close();
  });

  test("catching up shows what another window sharing the store indexed", async () => {
    const ds = new DataStore(new MemoryKvPrimitives());
    const open = async () => (await createTestIndex(engine, { ds })).index;
    const headless = await open();
    const editor = await open();
    await headless.indexObjects("TestPage", [pageObject("a")]);
    expect((await queryPages(headless)).length).toBe(1);
    // Straight after the other window's write: its change message (Wasm)
    // can't be relied on yet.
    await editor.indexObjects("OtherPage", [pageObject("b")]);
    await headless.catchUpWithOtherWindows();
    expect((await queryPages(headless)).length).toBe(2);
    await Promise.all([headless.close(), editor.close()]);
  });

  describe("ObjectIndex limited queries", () => {
    const pages = () =>
      Array.from({ length: 50 }, (_, i) =>
        pageObject(`p${String(i).padStart(2, "0")}`),
      );

    function query(objectIndex: ObjectIndex, q: Record<string, unknown>) {
      return objectIndex.queryLuaObjects<any>(new LuaEnv(), "page", {
        objectVariable: "p",
        ...q,
      });
    }

    test("a plain limit returns what the full scan would", async () => {
      const { objectIndex } = await makeIndexWithConfig();
      await objectIndex.indexObjects("TestPage", pages());
      const select = parseExpressionString("p.name");
      const limited = await query(objectIndex, { limit: 3, select });
      const all = await query(objectIndex, { select });
      expect(limited).toEqual(all.slice(0, 3));
    });

    test("callers can't change the store through limited results", async () => {
      const { objectIndex } = await makeIndexWithConfig();
      await objectIndex.indexObjects("TestPage", pages());
      const [first] = await query(objectIndex, { limit: 1 });
      first.name = "MUTATED";
      const [again] = await query(objectIndex, { limit: 1 });
      expect(again.name).toBe("p00");
    });

    test("rows an enricher drops don't count toward the limit", async () => {
      const objectIndex = await makeObjectIndex();
      await objectIndex.indexObjects("TestPage", [
        relationObject("r1", "mention"),
        relationObject("r2", "spouse"),
        relationObject("r3", "spouse"),
      ]);
      const results = await objectIndex
        .relations("spouse")
        .query({ limit: 2 }, new LuaEnv(), LuaStackFrame.lostFrame);
      expect(results.map((r: any) => r.ref)).toEqual(["r2", "r3"]);
    });
  });

  async function makeSharedStoreIndexes() {
    const parts = await createTestIndex(engine);
    const { index: _first, ...shared } = parts;
    return async () => (await createTestIndex(engine, shared)).index;
  }

  async function makeFreshSetup() {
    const eventHook = new EventHook();
    new System<EventHookT>(undefined).addHook(eventHook);
    const { index, mq } = await createTestIndex(engine, { eventHook });
    return { objectIndex: index, eventHook, mq };
  }

  function fileMeta(name: string) {
    return {
      name,
      lastModified: 1,
      created: 1,
      contentType: "text/markdown",
      size: 0,
      perm: "rw",
    };
  }

  // The initial index only counts as complete when it actually covers the
  // listed space. Without this, an interrupted first boot (snapshot saved,
  // queue half-drained) or messages dropped after repeated failures would mark
  // a silently incomplete index as done.
  describe("ObjectIndex initial-index completion verification", () => {
    test("completion is withheld and gaps re-queued until every listed page is indexed", async () => {
      const { objectIndex, eventHook, mq } = await makeFreshSetup();
      await new Promise((r) => setTimeout(r, 0));
      await objectIndex.indexObjects("A", [pageObject("A")]);

      await eventHook.dispatchEvent("file:listed", [
        fileMeta("A.md"),
        fileMeta("B.md"),
      ]);

      expect(await objectIndex.hasFullIndexCompleted()).toBeFalsy();
      const messages = await mq.poll("indexQueue", 10);
      expect(messages.map((m) => m.body)).toEqual([{ path: "B.md" }]);

      await objectIndex.indexObjects("B", [pageObject("B")]);
      await mq.batchAck(
        "indexQueue",
        messages.map((m) => m.id),
      );
      await eventHook.dispatchEvent("mq:emptyQueue:indexQueue");
      expect(await objectIndex.hasFullIndexCompleted()).toBe(true);
    });

    test("completion stops the round a page that can never index makes no progress", async () => {
      const { objectIndex, eventHook, mq } = await makeFreshSetup();
      await new Promise((r) => setTimeout(r, 0));

      const drainOnce = async () => {
        const messages = await mq.poll("indexQueue", 10);
        await mq.batchAck(
          "indexQueue",
          messages.map((m) => m.id),
        );
        await eventHook.dispatchEvent("mq:emptyQueue:indexQueue");
      };

      // "Unindexable.md" never produces index entries. The first round has
      // something to try, the second sees the set has not shrunk and gives up
      // rather than counting to an arbitrary limit.
      await eventHook.dispatchEvent("file:listed", [
        fileMeta("Unindexable.md"),
      ]);
      expect(await objectIndex.hasFullIndexCompleted()).toBeFalsy();
      await drainOnce();
      expect(await objectIndex.hasFullIndexCompleted()).toBe(true);
    });

    test("rounds keep going for as long as the missing set is shrinking", async () => {
      const { objectIndex, eventHook, mq } = await makeFreshSetup();
      await new Promise((r) => setTimeout(r, 0));

      const drainOnce = async () => {
        const messages = await mq.poll("indexQueue", 10);
        await mq.batchAck(
          "indexQueue",
          messages.map((m) => m.id),
        );
        await eventHook.dispatchEvent("mq:emptyQueue:indexQueue");
      };

      // Each round indexes one of four pages; keep retrying while the set shrinks.
      const names = ["A", "B", "C", "D"];
      await eventHook.dispatchEvent(
        "file:listed",
        names.map((n) => fileMeta(`${n}.md`)),
      );
      for (const name of names) {
        expect(await objectIndex.hasFullIndexCompleted()).toBeFalsy();
        await objectIndex.indexObjects(name, [pageObject(name)]);
        await drainOnce();
      }
      expect(await objectIndex.hasFullIndexCompleted()).toBe(true);
    });
  });

  describe("index:ready", () => {
    const countReady = (eventHook: EventHook) => {
      let fired = 0;
      eventHook.addLocalListener("index:ready", () => {
        fired++;
      });
      return () => fired;
    };
    const tick = () => new Promise((r) => setTimeout(r, 0));

    test("fires once a fresh client's initial index completes, not again at boot", async () => {
      const { objectIndex, eventHook } = await makeFreshSetup();
      const fired = countReady(eventHook);
      await tick();
      await objectIndex.announceIndexReady();
      expect(fired()).toBe(0);

      await eventHook.dispatchEvent("file:listed", []);
      await tick();
      expect(fired()).toBe(1);

      await objectIndex.announceIndexReady();
      expect(fired()).toBe(1);
    });

    test("fires once on a warm boot", async () => {
      const ds = new DataStore(new MemoryKvPrimitives());
      const eventHook = new EventHook();
      new System<EventHookT>(undefined).addHook(eventHook);
      const mq = new DataStoreMQ(ds, eventHook);
      // An earlier session built the index
      const earlier = await createTestIndex(engine, {
        ds,
        mq,
        eventHook: new EventHook(),
      });
      await earlier.index.markFullIndexComplete();
      const { index: objectIndex } = await createTestIndex(engine, {
        ds,
        mq,
        eventHook,
      });
      const fired = countReady(eventHook);

      await Promise.all([
        objectIndex.announceIndexReady(),
        objectIndex.announceIndexReady(),
      ]);
      await eventHook.dispatchEvent("file:listed", []);
      await eventHook.dispatchEvent("mq:emptyQueue:indexQueue");
      await tick();
      expect(fired()).toBe(1);
    });

    test("fires after a manual reindex", async () => {
      const { objectIndex, eventHook } = await makeFreshSetup();
      const fired = countReady(eventHook);
      await objectIndex.reindexSpace({
        deduplicatedFileList: async () => [],
      } as any);
      await tick();
      expect(fired()).toBe(1);
    });
  });

  describe("ObjectIndex clearFileIndex", () => {
    test("clears entries written by an earlier session, not just this one", async () => {
      const makeIndex = await makeSharedStoreIndexes();
      const first = await makeIndex();
      await first.indexObjects("TestPage", [pageObject("a")]);
      const second = await makeIndex();
      await second.clearFileIndex("TestPage.md");
      expect(await queryPages(second)).toEqual([]);
    });
  });

  function relationObject(
    ref: string,
    kind: string,
    extra: Partial<ObjectValue<any>> = {},
  ): ObjectValue<any> {
    return {
      ref,
      tag: "relation",
      page: "TestPage",
      kind,
      from: "TestPage",
      fromTag: "page",
      to: "Target",
      toTag: "page",
      ...extra,
    };
  }

  async function runQuery(objectIndex: ObjectIndex, kind?: string) {
    const collection = objectIndex.relations(kind);
    return collection.query({}, new LuaEnv(), LuaStackFrame.lostFrame);
  }

  test("index.relations() with no kind returns all relation kinds", async () => {
    const objectIndex = await makeObjectIndex();
    await objectIndex.indexObjects("TestPage", [
      relationObject("r1", "at-mention"),
      relationObject("r2", "mention"),
      relationObject("r3", "spouse"),
    ]);

    const results = await runQuery(objectIndex);
    const kinds = results.map((r: any) => r.kind).sort();
    expect(kinds).toEqual(["at-mention", "mention", "spouse"]);
  });

  test("index.relations(kind) filters to only matching kind", async () => {
    const objectIndex = await makeObjectIndex();
    await objectIndex.indexObjects("TestPage", [
      relationObject("r1", "at-mention"),
      relationObject("r2", "mention"),
      relationObject("r3", "at-mention"),
    ]);

    const results = await runQuery(objectIndex, "at-mention");
    expect(results).toHaveLength(2);
    for (const r of results) {
      expect(r.kind).toEqual("at-mention");
    }
  });

  // The top bar shows an "Indexing" label whenever a wholesale index rebuild is
  // running — first boot, manual "Space: Reindex", or a version-bump reindex.
  // The latter two need an in-memory signal: fullIndexCompleted never flips
  // back to false once set.
  test("a manual reindex flags rebuildInProgress for its duration", async () => {
    const { objectIndex, mq } = await makeFreshSetup();
    let seenDuringRebuild: boolean | undefined;
    const origAwait = mq.awaitEmptyQueue.bind(mq);
    mq.awaitEmptyQueue = async (queue: string) => {
      seenDuringRebuild = objectIndex.rebuildInProgress;
      return origAwait(queue);
    };
    const spaceStub = { deduplicatedFileList: async () => [] };
    await objectIndex.reindexSpace(spaceStub as any);
    expect(seenDuringRebuild).toBe(true);
    expect(objectIndex.rebuildInProgress).toBe(false);
  });

  async function makeIndex() {
    const ds = new DataStore(new MemoryKvPrimitives());
    const eventHook = new EventHook();
    new System<EventHookT>(undefined).addHook(eventHook);
    const mq = new DataStoreMQ(ds, eventHook);
    const { index } = await createTestIndex(engine, { ds, eventHook, mq });
    return { index, eventHook };
  }

  test("touched tags fire once each, after the index queue drains", async () => {
    const { index, eventHook } = await makeIndex();
    const fired: string[] = [];
    for (const t of ["task", "page"]) {
      eventHook.addLocalListener(`index:tag:${t}`, () => fired.push(t));
    }
    await index.indexObjects("P", [
      { ref: "P@1", tag: "task", name: "a" } as any,
      { ref: "P@2", tag: "task", name: "b" } as any,
    ]);
    await index.clearFileIndex("P.md");
    expect(fired).toEqual([]);
    await eventHook.dispatchEvent("mq:emptyQueue:indexQueue");
    expect(fired).toEqual(["task"]);
  });

  test("writes outside the queue flush after an idle pause", async () => {
    vi.useFakeTimers();
    try {
      const { index, eventHook } = await makeIndex();
      const fired: string[] = [];
      eventHook.addLocalListener("index:tag:item", () => fired.push("item"));
      await index.indexObjects("P", [
        { ref: "P@1", tag: "item", name: "x" } as any,
      ]);
      await vi.advanceTimersByTimeAsync(499);
      expect(fired).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(fired).toEqual(["item"]);
    } finally {
      vi.useRealTimers();
    }
  });

  describe("ObjectIndex dataObjects", () => {
    const dataObject = (ref: string, tag: string, tags?: string[]) =>
      ({
        ref,
        tag,
        ...(tags ? { tags } : {}),
        itags: [tag, ...(tags ?? []), "data"],
        page: "P",
      }) as ObjectValue<any>;
    const run = (c: { query: Function }) =>
      c.query({}, luaBuildStandardEnv(), LuaStackFrame.lostFrame);

    test("covers ```data blocks and every user-defined root tag, once each", async () => {
      const objectIndex = await makeObjectIndex();
      await objectIndex.indexObjects("P", [
        dataObject("P@1", "data"),
        dataObject("P@2", "contact", ["friend"]),
        {
          ref: "contact",
          tag: "tag",
          name: "contact",
          page: "P",
          parent: "data",
        },
        // A hashtag of the same name on an item is not a data object
        {
          ref: "P@3",
          tag: "item",
          tags: ["contact"],
          itags: ["item", "contact"],
          page: "P",
        },
      ] as ObjectValue<any>[]);
      const refs = (await run(objectIndex.dataObjects())).map(
        (o: any) => o.ref,
      );
      expect(refs.sort()).toEqual(["P@1", "P@2"]);
    });

    test("filters by a root or user tag", async () => {
      const objectIndex = await makeObjectIndex();
      await objectIndex.indexObjects("P", [
        dataObject("P@2", "contact", ["friend"]),
        {
          ref: "P@3",
          tag: "item",
          tags: ["friend"],
          itags: ["item", "friend"],
          page: "P",
        },
      ] as ObjectValue<any>[]);
      const friends = await run(objectIndex.dataObjects("friend"));
      expect(friends.map((o: any) => o.ref)).toEqual(["P@2"]);
    });
  });

  describe("ObjectIndex tagRecords", () => {
    test("leaves out objects that are merely tagged #tag", async () => {
      const objectIndex = await makeObjectIndex();
      await objectIndex.indexObjects("P", [
        {
          ref: "work:page",
          tag: "tag",
          name: "work",
          page: "P",
          parent: "page",
        },
        {
          ref: "P@3",
          tag: "paragraph",
          tags: ["tag"],
          itags: ["paragraph", "tag"],
          page: "P",
        },
      ] as ObjectValue<any>[]);
      const records = await objectIndex
        .tagRecords()
        .query({}, luaBuildStandardEnv(), LuaStackFrame.lostFrame);
      expect(records.map((o: any) => o.ref)).toEqual(["work:page"]);
    });
  });

  describe("ObjectIndex.countTag", () => {
    test("countTag counts rows under a tag without reading values", async () => {
      const objectIndex = await makeObjectIndex();
      await objectIndex.indexObjects("A", [
        taskObject("t1", "A"),
        taskObject("t2", "A"),
        pageObject("A"),
      ]);
      await objectIndex.indexObjects("B", [taskObject("t3", "B")]);
      expect(await objectIndex.countTag("task")).toBe(3);
      expect(await objectIndex.countTag("page")).toBe(1);
      expect(await objectIndex.countTag("nope")).toBe(0);
    });
  });

  describe("ObjectIndex content and Library pages", () => {
    const page = (name: string, tags: string[]) =>
      ({
        ref: name,
        tag: "page",
        name,
        tags,
        itags: ["page", ...tags],
      }) as ObjectValue<any>;
    const names = async (c: { query: Function }) =>
      (await c.query({}, luaBuildStandardEnv(), LuaStackFrame.lostFrame))
        .map((p: any) => p.name)
        .sort();

    test("split pages by location, each optionally narrowed by a user tag", async () => {
      const objectIndex = await makeObjectIndex();
      for (const p of [
        page("Notes", []),
        page("Recipes", ["food"]),
        page("Tagged", ["meta"]),
        page("Library/Config", []),
        page("Library/Style", []),
        page("Library/Food Template", ["food"]),
      ]) {
        await objectIndex.indexObjects(p.name, [p]);
      }
      expect(await names(objectIndex.contentPages())).toEqual([
        "Notes",
        "Recipes",
        "Tagged",
      ]);
      expect(await names(objectIndex.libraryPages())).toEqual([
        "Library/Config",
        "Library/Food Template",
        "Library/Style",
      ]);
      expect(await names(objectIndex.contentPages("food"))).toEqual([
        "Recipes",
      ]);
      expect(await names(objectIndex.libraryPages("food"))).toEqual([
        "Library/Food Template",
      ]);
    });
  });

  describe("ObjectIndex tag page decorations", () => {
    async function setup() {
      const { index: objectIndex, config, mq } = await createTestIndex(engine);
      // A tag's icon lives on the tag itself; the rest in its pageDecoration
      const decorate = (tag: string, decoration: any) => {
        const { icon, ...pageDecoration } = decoration ?? {};
        config.set(["tags", tag], {
          ...config.get(["tags", tag], {}),
          icon,
          pageDecoration: decoration ? pageDecoration : undefined,
        });
      };
      const page = async (name: string, extra: Record<string, any> = {}) => {
        await objectIndex.indexObjects(name, [
          { ref: name, tag: "page", name, ...extra } as ObjectValue<any>,
        ]);
        return objectIndex.getObjectByRef(name, "page", name) as Promise<any>;
      };
      const queued = async () => {
        const messages = await mq.poll("indexQueue", 100);
        await mq.batchAck(
          "indexQueue",
          messages.map((m) => m.id),
        );
        return messages.map((m) => m.body);
      };
      return { objectIndex, config, decorate, page, queued };
    }

    test("a page gets the decoration of a tag it carries", async () => {
      const { decorate, page } = await setup();
      decorate("project", { icon: "briefcase" });
      expect(
        (await page("Alpha", { tags: ["project"] })).pageDecoration,
      ).toEqual({
        icon: "briefcase",
      });
      expect((await page("Beta")).pageDecoration).toBeUndefined();
    });

    test("the page's own decoration wins, and css classes combine", async () => {
      const { decorate, page } = await setup();
      decorate("project", {
        icon: "briefcase",
        prefix: "P ",
        cssClasses: ["project"],
      });
      const alpha = await page("Alpha", {
        tags: ["project"],
        pageDecoration: { icon: "star", cssClasses: ["mine"] },
      });
      expect(alpha.pageDecoration).toEqual({
        icon: "star",
        prefix: "P ",
        cssClasses: ["project", "mine"],
      });
    });

    test("the first tag with a decoration wins", async () => {
      const { decorate, page } = await setup();
      decorate("project", { icon: "briefcase" });
      decorate("book", { icon: "book", cssClasses: ["book"] });
      const alpha = await page("Alpha", { tags: ["book", "project"] });
      expect(alpha.pageDecoration).toEqual({
        icon: "book",
        cssClasses: ["book"],
      });
    });

    test("objects other than pages are left alone", async () => {
      const { objectIndex, decorate } = await setup();
      decorate("project", { icon: "briefcase" });
      await objectIndex.indexObjects("Alpha", [
        { ...taskObject("Alpha@1", "Alpha"), tags: ["project"] },
      ]);
      const task: any = await objectIndex.getObjectByRef(
        "Alpha",
        "task",
        "Alpha@1",
      );
      expect(task.pageDecoration).toBeUndefined();
    });

    test("changing a tag's decoration re-indexes only the pages with that tag", async () => {
      const { objectIndex, decorate, page, queued } = await setup();
      await page("Alpha", { tags: ["project"] });
      await page("Beta", { tags: ["book"] });
      await page("Gamma");
      await objectIndex.reindexChangedTagDecorations();
      expect(await queued()).toEqual([]);

      decorate("project", { icon: "briefcase" });
      await objectIndex.reindexChangedTagDecorations();
      expect(await queued()).toEqual([{ path: "Alpha.md" }]);

      // Unchanged since the last check: nothing to do
      await objectIndex.reindexChangedTagDecorations();
      expect(await queued()).toEqual([]);

      decorate("project", undefined);
      await objectIndex.reindexChangedTagDecorations();
      expect(await queued()).toEqual([{ path: "Alpha.md" }]);
    });
  });

  describe("ObjectIndex withLock coordination", () => {
    test("uses LocalWasmTransport reindex lock name so idle and explicit compaction defer during reindex", async () => {
      type LockRequestCall = {
        name: string;
        ifAvailable: boolean;
        acquired: boolean;
      };
      type Waiter = () => void;

      const held = new Set<string>();
      const waiters = new Map<string, Waiter[]>();
      const calls: LockRequestCall[] = [];

      const mockLocks = {
        async request<T>(
          name: string,
          optionsOrCb:
            | { ifAvailable?: boolean }
            | ((lock: { name: string } | null) => Promise<T>),
          maybeCb?: (lock: { name: string } | null) => Promise<T>,
        ): Promise<T> {
          const hasOptions = typeof optionsOrCb !== "function";
          const ifAvailable = hasOptions
            ? Boolean(optionsOrCb.ifAvailable)
            : false;
          const cb = (hasOptions ? maybeCb : optionsOrCb)!;

          if (held.has(name)) {
            if (ifAvailable) {
              calls.push({ name, ifAvailable, acquired: false });
              return await cb(null);
            }
            await new Promise<void>((resolve) => {
              const q = waiters.get(name) ?? [];
              q.push(resolve);
              waiters.set(name, q);
            });
          }

          held.add(name);
          calls.push({ name, ifAvailable, acquired: true });
          try {
            return await cb({ name });
          } finally {
            held.delete(name);
            const next = waiters.get(name)?.shift();
            if (next) {
              next();
            }
          }
        },
      };

      const kv = new MemoryKvPrimitives();
      (kv as any).dbName = "sb_data_different_from_index";
      const ds = new DataStore(kv);
      const eventHook = new EventHook();
      const system = new System<EventHookT>(undefined);
      system.addHook(eventHook);
      const mq = new DataStoreMQ(ds, eventHook);
      const config = new Config();
      const store = new InMemoryPayloadStore("sb_index_shared_lock");
      (store as unknown as { isPersistent: boolean }).isPersistent = true;
      const writeSnapshotSpy = vi.spyOn(store, "writeCompactedSnapshot");
      const transport = new LocalWasmTransport(store, {
        walCompactionThreshold: 1,
        compactionIdleDelayMs: 5,
      });
      const objectIndex = new ObjectIndex(ds, config, eventHook, mq, transport);

      vi.stubGlobal("navigator", { locks: mockLocks });
      try {
        await transport.init();

        let enteredReindex!: () => void;
        const enteredReindexPromise = new Promise<void>((r) => {
          enteredReindex = r;
        });
        let releaseReindex!: () => void;
        const releaseReindexPromise = new Promise<void>((r) => {
          releaseReindex = r;
        });

        const reindexPromise = objectIndex.reindexSpace({
          deduplicatedFileList: async () => {
            enteredReindex();
            await releaseReindexPromise;
            return [];
          },
        } as any);

        await enteredReindexPromise;

        expect(calls).toEqual([
          {
            name: "sb-reindex:sb_index_shared_lock",
            ifAvailable: false,
            acquired: true,
          },
        ]);

        // Write an object while reindex holds the lock; idle compaction fires after 5ms
        // with { ifAvailable: true } and must defer rather than compacting mid-reindex.
        await seedPage(transport, "PageA", [
          {
            object: { ref: "PageA", tag: "page", name: "PageA" },
            indexed_tags: ["page"],
          },
        ]);
        await new Promise((r) => setTimeout(r, 30));

        expect(writeSnapshotSpy).not.toHaveBeenCalled();
        expect(
          calls.some(
            (c) =>
              c.name === "sb-reindex:sb_index_shared_lock" &&
              c.ifAvailable &&
              !c.acquired,
          ),
        ).toBe(true);

        // Explicit compact() requests the same lock exclusively and waits until reindex exits.
        let compactSettled = false;
        const compactPromise = transport.compact().then((res) => {
          compactSettled = true;
          return res;
        });
        await new Promise((r) => setTimeout(r, 10));
        expect(compactSettled).toBe(false);

        releaseReindex();
        const [, compactResult] = await Promise.all([
          reindexPromise,
          compactPromise,
        ]);
        expect(compactSettled).toBe(true);
        expect(compactResult.compacted).toBe(true);
        expect(writeSnapshotSpy).toHaveBeenCalledTimes(1);
      } finally {
        await objectIndex.close();
        vi.unstubAllGlobals();
      }
    });

    kvOnly(
      "falls back cleanly when navigator.locks rejects with SecurityError",
      async () => {
        const securityErr = Object.assign(
          new Error("Locks disabled in insecure context"),
          { name: "SecurityError" },
        );
        const requestMock = vi.fn().mockRejectedValue(securityErr);
        vi.stubGlobal("navigator", { locks: { request: requestMock } });

        const { objectIndex } = await makeFreshSetup();
        try {
          let listed = false;
          await objectIndex.reindexSpace({
            deduplicatedFileList: async () => {
              listed = true;
              return [];
            },
          } as any);
          expect(listed).toBe(true);
          expect(requestMock).toHaveBeenCalledTimes(1);
          expect(requestMock.mock.calls[0][0]).toBe("sb-reindex:default");
        } finally {
          await objectIndex.close();
          vi.unstubAllGlobals();
        }
      },
    );
  });

  // Builds its own Wasm transport, so it runs once, under the wasm engine
  describe.skipIf(engine !== "wasm")(
    "ObjectIndex with LocalWasmTransport",
    () => {
      test("findUnindexedPages and reindexChangedTagDecorations work when page objects omit .page", async () => {
        const kv = new MemoryKvPrimitives();
        const ds = new DataStore(kv);
        const eventHook = new EventHook();
        const system = new System<EventHookT>(undefined);
        system.addHook(eventHook);
        const mq = new DataStoreMQ(ds, eventHook);
        const config = new Config();
        const store = new InMemoryPayloadStore("object_index_wasm_pages");
        const transport = new LocalWasmTransport(store, { autoCompact: false });
        await transport.init();
        const objectIndex = new ObjectIndex(
          ds,
          config,
          eventHook,
          mq,
          transport,
        );

        try {
          await new Promise((r) => setTimeout(r, 0));

          // `pageObject` omits `.page`, matching extracted Markdown pages.
          await objectIndex.indexObjects("Alpha", [
            { ...pageObject("Alpha"), tags: ["project"] },
          ]);
          await objectIndex.indexObjects("Beta", [
            { ...pageObject("Beta"), tags: ["book"] },
          ]);
          await objectIndex.indexObjects("Gamma", [pageObject("Gamma")]);

          // findUnindexedPages via file:listed must see Alpha & Beta & Gamma as indexed and queue only Delta.md.
          await eventHook.dispatchEvent("file:listed", [
            fileMeta("Alpha.md"),
            fileMeta("Beta.md"),
            fileMeta("Gamma.md"),
            fileMeta("Delta.md"),
          ]);
          expect(await objectIndex.hasFullIndexCompleted()).toBeFalsy();
          const firstBatch = await mq.poll("indexQueue", 10);
          expect(firstBatch.map((m) => m.body)).toEqual([{ path: "Delta.md" }]);

          await objectIndex.indexObjects("Delta", [pageObject("Delta")]);
          await mq.batchAck(
            "indexQueue",
            firstBatch.map((m) => m.id),
          );
          await eventHook.dispatchEvent("mq:emptyQueue:indexQueue");
          expect(await objectIndex.hasFullIndexCompleted()).toBe(true);

          // reindexChangedTagDecorations must detect Alpha by owner locator page without `.page` projection.
          await objectIndex.reindexChangedTagDecorations();
          expect(await mq.poll("indexQueue", 10)).toEqual([]);

          config.set(["tags", "project", "icon"], "briefcase");
          await objectIndex.reindexChangedTagDecorations();
          const decoBatch = await mq.poll("indexQueue", 10);
          expect(decoBatch.map((m) => m.body)).toEqual([{ path: "Alpha.md" }]);
        } finally {
          await objectIndex.close();
        }
      });
    },
  );

  describe("ObjectIndex with lone UTF-16 surrogates", () => {
    test("a string.sub that cuts an emoji in half doesn't stop later writes", async () => {
      const objectIndex = await makeObjectIndex();
      const half = await evalExpression(
        parseExpressionString(`string.sub("😀 smile", 1, 1)`),
        luaBuildStandardEnv(),
        LuaStackFrame.lostFrame,
      );
      expect(half).toBe("😀".slice(0, 1));
      await objectIndex.indexObjects("Emoji", [
        { ...pageObject("Emoji"), short: half },
      ]);
      await objectIndex.indexObjects("After", [pageObject("After")]);
      await objectIndex.clearFileIndex("Emoji.md");
      await objectIndex.indexObjects("Later", [pageObject("Later")]);
      expect((await queryPages(objectIndex)).map((p) => p.name).sort()).toEqual(
        ["After", "Later"],
      );
    });

    test("a lone surrogate in a page, tag or ref still finds, updates and deletes the object", async () => {
      const objectIndex = await makeObjectIndex();
      const half = "\uD83D";
      const page = `Half ${half}`;
      const ref = `${page}@${half}1`;
      const tag = `t${half}`;
      const task = (name: string) =>
        ({ ref, tag: "task", page, name }) as ObjectValue<any>;
      const tagged = (name: string) =>
        ({ ref: `${page}@2`, tag, page, name }) as ObjectValue<any>;
      const names = async (t: string) =>
        (await queryWhere(objectIndex, t, "_.name ~= nil")).map((o) => o.name);

      await objectIndex.indexObjects(page, [
        pageObject(page),
        task("first"),
        tagged("odd tag"),
      ]);
      expect(await names("task")).toEqual(["first"]);
      expect(await names(tag)).toEqual(["odd tag"]);
      expect((await queryPages(objectIndex)).length).toBe(1);
      expect((await objectIndex.getObjectByRef(page, "task", ref))?.name).toBe(
        "first",
      );

      // Both engines key it, and hand it back, by the well-formed strings.
      const [stored] = await queryWhere(objectIndex, "task", "_.name ~= nil");
      expect([stored.ref, stored.page]).toEqual([
        `Half \uFFFD@\uFFFD1`,
        `Half \uFFFD`,
      ]);

      await objectIndex.indexObjects(page, [task("second")]);
      expect(await names("task")).toEqual(["second"]);

      await objectIndex.deleteObject(page, "task", ref);
      expect(await names("task")).toEqual([]);
      expect(await objectIndex.getObjectByRef(page, "task", ref)).toBe(
        undefined,
      );

      await objectIndex.clearFileIndex(`${page}.md`);
      expect(await names(tag)).toEqual([]);
      expect(await queryPages(objectIndex)).toEqual([]);
    });

    test("a frontmatter value with a lone surrogate indexes and is queryable", async () => {
      createMockSystem();
      const objectIndex = await makeObjectIndex();
      const tree = parseMarkdown(`---\nmood: "\\uD83D"\n---\nBody.\n`);
      const objects = await indexPage(
        {
          ref: "Moody",
          name: "Moody",
          tag: "page",
          created: "",
          lastModified: "",
          perm: "rw",
        },
        extractFrontMatter(tree),
        tree,
      );
      expect(objects[0].mood).toBe("\uD83D");
      await objectIndex.indexObjects("Moody", objects);
      await objectIndex.indexObjects("Calm", [pageObject("Calm")]);
      const moody = await queryWhere(objectIndex, "page", `_.mood ~= nil`);
      expect(moody.map((p) => p.name)).toEqual(["Moody"]);
      expect(moody[0].mood).toBe("\uD83D");
      expect((await queryPages(objectIndex)).map((p) => p.name).sort()).toEqual(
        ["Calm", "Moody"],
      );
    });
  });
});
