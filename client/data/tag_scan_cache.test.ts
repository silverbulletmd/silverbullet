import type { ObjectValue } from "@silverbulletmd/silverbullet/type/index";
import { describe, expect, test } from "vitest";
import { Config } from "../config.ts";
import { EventHook } from "../plugos/hooks/event.ts";
import { parseExpressionString } from "../space_lua/parse.ts";
import { ArrayQueryCollection } from "../space_lua/query_collection.ts";
import { LuaEnv, LuaStackFrame, luaValueToJS } from "../space_lua/runtime.ts";
import { luaBuildStandardEnv } from "../space_lua/stdlib.ts";
import { DataStore } from "./datastore.ts";
import { MemoryKvPrimitives } from "./memory_kv_primitives.ts";
import { DataStoreMQ } from "./mq.datastore.ts";
import { ObjectIndex } from "./object_index.ts";

function makeCountingObjectIndex() {
  const kv = new MemoryKvPrimitives();
  const scansByTag = new Map<string, number>();
  const origQuery = kv.query.bind(kv);
  kv.query = (opts: any) => {
    if (opts.prefix?.[0] === "idx") {
      const tag = String(opts.prefix[1]);
      scansByTag.set(tag, (scansByTag.get(tag) ?? 0) + 1);
    }
    return origQuery(opts);
  };
  const ds = new DataStore(kv);
  const eventHook = new EventHook();
  const objectIndex = new ObjectIndex(
    ds,
    new Config(),
    eventHook,
    new DataStoreMQ(ds, eventHook),
  );
  return { objectIndex, scansOf: (tag: string) => scansByTag.get(tag) ?? 0 };
}

function pageObject(ref: string): ObjectValue<any> {
  return { ref, tag: "page", name: ref, extra: "x" } as ObjectValue<any>;
}

function queryPages(objectIndex: ObjectIndex): Promise<any[]> {
  return objectIndex.queryLuaObjects(new LuaEnv(), "page", {});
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

function toPlain(values: any[]): any[] {
  return values.map((v) => luaValueToJS(v, LuaStackFrame.lostFrame));
}

describe("ObjectIndex scans bigger than scanMemoMaxRows", () => {
  const pages = (n: number) =>
    Array.from({ length: n }, (_, i) =>
      pageObject(`p${String(i).padStart(2, "0")}`),
    );

  test("are read by each query and return what a memoized scan would", async () => {
    const { objectIndex, scansOf } = makeCountingObjectIndex();
    await objectIndex.indexObjects("TestPage", pages(10));
    const memoized = await queryWhere(objectIndex, "page", '_.name ~= "p03"');

    objectIndex.forgetScans();
    objectIndex.scanMemoMaxRows = 4;
    const before = scansOf("page");
    const first = await queryWhere(objectIndex, "page", '_.name ~= "p03"');
    const second = await queryWhere(objectIndex, "page", '_.name ~= "p03"');
    expect(first).toEqual(memoized);
    expect(second).toEqual(memoized);
    // One scan that gave up memoizing, then one read per query
    expect(scansOf("page") - before).toBe(3);
    expect(await queryPages(objectIndex)).toHaveLength(10);
  });

  test("select row by row and return what a select over every row would", async () => {
    const objects = () =>
      Array.from({ length: 12 }, (_, i) => ({
        ref: `r${String(i).padStart(2, "0")}`,
        tag: "page",
        name: `r${String(i).padStart(2, "0")}`,
        folder: `f${i % 3}`,
        ...(i % 4 === 0 ? { size: i } : {}),
      })) as ObjectValue<any>[];
    const queries: Record<string, string | boolean | number>[] = [
      { where: '_.name ~= "r05"', select: "_.folder", distinct: true },
      { where: '_.folder ~= "f1"', select: "{name = _.name, size = _.size}" },
      { select: "_.name", limit: 4, offset: 2 },
      { select: "_.name", orderBy: true },
    ];
    for (const memoRows of [Number.POSITIVE_INFINITY, 4]) {
      const { objectIndex } = makeCountingObjectIndex();
      objectIndex.scanMemoMaxRows = memoRows;
      await objectIndex.indexObjects("TestPage", objects());
      for (const q of queries) {
        const query = {
          objectVariable: "_",
          ...(q.where
            ? { where: parseExpressionString(q.where as string) }
            : {}),
          select: parseExpressionString(q.select as string),
          ...(q.distinct ? { distinct: true } : {}),
          ...(q.limit ? { limit: q.limit as number } : {}),
          ...(q.offset ? { offset: q.offset as number } : {}),
          ...(q.orderBy
            ? {
                orderBy: [
                  { expr: parseExpressionString("_.name"), desc: true },
                ],
              }
            : {}),
        };
        const env = new LuaEnv(luaBuildStandardEnv());
        const sf = LuaStackFrame.createWithGlobalEnv(env);
        const expected = await new ArrayQueryCollection(objects()).query(
          query,
          env,
          sf,
        );
        const actual = await objectIndex.queryLuaObjects(env, "page", query);
        expect(toPlain(actual)).toEqual(toPlain(expected));
      }
    }
  });

  test("are read once per query after index writes and memo expiry", async () => {
    const { objectIndex, scansOf } = makeCountingObjectIndex();
    objectIndex.scanMemoMaxRows = 4;
    await objectIndex.indexObjects("TestPage", pages(10));
    await queryPages(objectIndex);
    objectIndex.scanMemoTTLMs = 0;
    for (let i = 0; i < 3; i++) {
      // Each write drops the memoized scans of the tags it touches
      await objectIndex.indexObjects(`Other${i}`, [pageObject(`q${i}`)]);
      const before = scansOf("page");
      expect(await queryPages(objectIndex)).toHaveLength(11 + i);
      expect(scansOf("page") - before).toBe(1);
    }
  });

  test("memoize again once a full read finds the tag fits", async () => {
    const { objectIndex, scansOf } = makeCountingObjectIndex();
    objectIndex.scanMemoMaxRows = 4;
    await objectIndex.indexObjects("TestPage", pages(10));
    await queryPages(objectIndex);
    await objectIndex.clearFileIndex("TestPage.md");
    await objectIndex.indexObjects("TestPage", pages(3));
    // Still read whole from the store: this read finds the tag fits
    expect(await queryPages(objectIndex)).toHaveLength(3);
    // Memoized by the next query, then shared
    await queryPages(objectIndex);
    const before = scansOf("page");
    expect(await queryPages(objectIndex)).toHaveLength(3);
    expect(scansOf("page") - before).toBe(0);
  });

  test("still memoize tags that fit", async () => {
    const { objectIndex, scansOf } = makeCountingObjectIndex();
    objectIndex.scanMemoMaxRows = 10;
    await objectIndex.indexObjects("TestPage", pages(10));
    const before = scansOf("page");
    await queryPages(objectIndex);
    await queryPages(objectIndex);
    expect(scansOf("page") - before).toBe(1);
  });
});
