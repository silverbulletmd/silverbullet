import { expect, test } from "vitest";
import { Config } from "../../config.ts";
import { DataStore } from "../../data/datastore.ts";
import { isIndexQueryCollection } from "../../data/index_engine/planner_source.ts";
import { MemoryKvPrimitives } from "../../data/memory_kv_primitives.ts";
import { DataStoreMQ } from "../../data/mq.datastore.ts";
import { ObjectIndex } from "../../data/object_index.ts";
import { parseExpressionString } from "../../space_lua/parse.ts";
import { LuaEnv, LuaTable } from "../../space_lua/runtime.ts";
import { EventHook } from "../hooks/event.ts";
import type { SyscallDefinition } from "../system.ts";
import { indexSyscalls } from "./index.ts";

test("awaitPendingChanges syncs, lists files when idle, drains the index queue, then catches up with other windows", async () => {
  const calls: string[] = [];
  const client = {
    clientSystem: {
      localSyscall: (name: string) => {
        calls.push(name);
        return Promise.resolve(0);
      },
    },
    eventedSpacePrimitives: {
      fetchFileListWhenIdle: () => {
        calls.push("fetchFileListWhenIdle");
        return Promise.resolve([]);
      },
    },
    mq: {
      awaitEmptyQueue: (queue: string) => {
        calls.push(`awaitEmptyQueue:${queue}`);
        return Promise.resolve();
      },
    },
  } as any;
  const objectIndex = {
    catchUpWithOtherWindows: async () => {
      calls.push("catchUpWithOtherWindows");
    },
  } as any;
  await (indexSyscalls(objectIndex, client) as any)[
    "index.awaitPendingChanges"
  ].callback({});
  expect(calls).toEqual([
    "sync.performSpaceSync",
    "fetchFileListWhenIdle",
    "awaitEmptyQueue:indexQueue",
    "catchUpWithOtherWindows",
  ]);
});

test("queryLuaObjects hands selected tables back as plain objects", async () => {
  const selected = new LuaTable();
  void selected.rawSet("page", "Home");
  const unselected = [{ ref: "Home", tag: "page" }];
  const objectIndex = {
    queryLuaObjects: (_env: LuaEnv, _tag: string, query: any) =>
      Promise.resolve(query.select ? [selected] : unselected),
  } as any;
  const client = { clientSystem: { spaceLuaEnv: { env: new LuaEnv() } } };
  const query = (indexSyscalls(objectIndex, client as any) as any)[
    "index.queryLuaObjects"
  ].callback;
  const select = parseExpressionString("{page = _.page}");
  expect(await query({}, "relation", { select })).toEqual([{ page: "Home" }]);
  expect(await query({}, "page", {})).toBe(unselected);
});

test("the syscalls index.explainQuery may evaluate only build an index collection", async () => {
  const ds = new DataStore(new MemoryKvPrimitives());
  const eventHook = new EventHook();
  const objectIndex = new ObjectIndex(
    ds,
    new Config(),
    eventHook,
    new DataStoreMQ(ds, eventHook),
  );
  const marked = Object.entries(indexSyscalls(objectIndex, {} as any)).filter(
    ([, s]) => (s as SyscallDefinition).collectionFactory,
  );
  expect(marked.map(([name]) => name).sort()).toEqual(
    [
      "tag",
      "objects",
      "pages",
      "subPages",
      "documents",
      "links",
      "relations",
      "contentPages",
      "libraryPages",
      "metaPages",
      "tasks",
      "headers",
      "items",
      "paragraphs",
      "tables",
      "data",
      "aspiringPages",
      "ambiguousLinks",
      "tags",
    ]
      .map((n) => `index.${n}`)
      .sort(),
  );
  for (const [name, s] of marked) {
    const collection = (s as SyscallDefinition).callback({}, "page");
    expect(isIndexQueryCollection(collection), name).toBe(true);
  }
  await objectIndex.close();
});
