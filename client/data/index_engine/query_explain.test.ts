import type { ObjectValue } from "@silverbulletmd/silverbullet/type/index";
import { afterEach, describe, expect, test, vi } from "vitest";
import { Config } from "../../config.ts";
import { EventHook } from "../../plugos/hooks/event.ts";
import {
  LuaEnv,
  LuaNativeJSFunction,
  LuaStackFrame,
  LuaTable,
} from "../../space_lua/runtime.ts";
import { luaBuildStandardEnv } from "../../space_lua/stdlib.ts";
import { DataStore } from "../datastore.ts";
import { MemoryKvPrimitives } from "../memory_kv_primitives.ts";
import { DataStoreMQ } from "../mq.datastore.ts";
import { ObjectIndex } from "../object_index.ts";
import { explainQuery, parseQueryText } from "./query_explain.ts";
import { setTestIndexEngine, testTransport } from "./test_engine.ts";

type Harness = {
  index: ObjectIndex;
  env: LuaEnv;
  sf: LuaStackFrame;
  config: Config;
  spy: ReturnType<typeof vi.fn>;
};

const open: ObjectIndex[] = [];

afterEach(async () => {
  setTestIndexEngine("kv");
  await Promise.allSettled(open.splice(0).map((i) => i.close()));
});

// `index.<name>` bound to the object index, as `syscalls/index.ts` binds it.
function indexTable(objectIndex: ObjectIndex): LuaTable {
  return new LuaTable({
    tag: new LuaNativeJSFunction((tagName: string) =>
      objectIndex.objectsWithTag(tagName),
    ),
    pages: new LuaNativeJSFunction((tagName?: string) =>
      objectIndex.rootTaggedObjects("page", tagName),
    ),
    tasks: new LuaNativeJSFunction((tagName?: string) =>
      objectIndex.rootTaggedObjects("task", tagName),
    ),
    data: new LuaNativeJSFunction((tagName?: string) =>
      objectIndex.dataObjects(tagName),
    ),
  });
}

async function makeHarness(
  engine: "wasm" | "kv",
  seed = true,
): Promise<Harness> {
  setTestIndexEngine(engine);
  const ds = new DataStore(new MemoryKvPrimitives());
  const eventHook = new EventHook();
  const config = new Config();
  const index = new ObjectIndex(
    ds,
    config,
    eventHook,
    new DataStoreMQ(ds, eventHook),
    testTransport(ds),
  );
  open.push(index);
  if (seed) await index.indexObjects("Work", SEED);
  const env = new LuaEnv(luaBuildStandardEnv());
  env.setLocal("index", indexTable(index));
  const spy = vi.fn(() => new LuaTable());
  env.setLocal("myFn", new LuaNativeJSFunction(spy));
  return {
    index,
    env,
    sf: LuaStackFrame.createWithGlobalEnv(env),
    config,
    spy,
  };
}

const SEED: ObjectValue<any>[] = [
  {
    ref: "Work",
    tag: "page",
    name: "Work",
    itags: ["page"],
  },
  {
    ref: "Work@1",
    tag: "task",
    page: "Work",
    name: "urgent thing",
    done: false,
    due: "2026-12-20",
    n: 4,
    itags: ["task"],
  },
  {
    ref: "Work@2",
    tag: "task",
    page: "Work",
    name: "later",
    done: true,
    due: "2026-12-30",
    n: 1,
    itags: ["task"],
  },
];

function explain(
  h: Harness,
  text: string,
  bindings?: Record<string, any>,
  engine: "wasm" | "kv" = h.index.engine(),
) {
  return explainQuery(text, {
    engine,
    env: h.env,
    sf: h.sf,
    config: h.config,
    bindings,
  });
}

const SIMPLE =
  'query[[from t = index.tag "task" where t.done == false order by t.due limit 5]]';

describe("explainQuery on the Wasm engine", () => {
  test("a fully pushed single-source query", async () => {
    const h = await makeHarness("wasm");
    expect(h.index.engine()).toBe("wasm");
    const ex = await explain(h, SIMPLE);
    expect(ex.engine).toBe("wasm");
    expect(ex.kind).toBe("single");
    expect(ex.sources).toEqual([
      { name: "t", source: 'index.tag("task")', indexed: true },
    ]);
    expect(ex.engine_part).toEqual({
      where: "t.done == false",
      order_by: "t.due",
      limit: 5,
    });
    expect(ex.lua_part).toEqual({});
    expect(ex.notes).toEqual([]);
    expect(ex.plan?.kind).toBe("single");
  });

  test("a function call in where stays in Lua with its reason", async () => {
    const h = await makeHarness("wasm");
    const ex = await explain(
      h,
      'query[[from t = index.tag "task" where string.find(t.name, "urgent")]]',
    );
    expect(ex.kind).toBe("single");
    expect(ex.lua_part.where).toBe('string.find(t.name, "urgent")');
    expect(ex.engine_part.where).toBeUndefined();
    expect(ex.notes[0].reason).toBe("function_call");
    expect(ex.notes[0].clause).toBe("where");
  });

  test("residual order by, limit and select print as Lua", async () => {
    const h = await makeHarness("wasm");
    const ex = await explain(
      h,
      'query[[from t = index.tag "task" where string.find(t.name, "u") order by t.due desc nulls last, t.n limit 2 offset 1 select t.name]]',
    );
    expect(ex.lua_part).toEqual({
      where: 'string.find(t.name, "u")',
      order_by: "t.due desc nulls last, t.n",
      limit: 2,
      offset: 1,
      select: "t.name",
    });
    expect(ex.engine_part).toEqual({});
  });

  test("a grouped query runs in the engine", async () => {
    const h = await makeHarness("wasm");
    const ex = await explain(
      h,
      'query[[from t = index.tag "task" group by t.done select {done = key, c = count()}]]',
    );
    expect(ex.kind).toBe("single");
    expect(ex.lua_part).toEqual({});
    expect(ex.engine_part.group_by).toBe("t.done");
    expect(ex.engine_part.select).toBe("{\n  done = key,\n  c = count(),\n}");
    expect(ex.engine_part.aggregates).toBe("count()");
  });

  test("${query[[...]]} and padded text explain the same", async () => {
    const h = await makeHarness("wasm");
    const base = await explain(h, SIMPLE);
    expect(await explain(h, `\${${SIMPLE}}`)).toEqual(base);
    expect(await explain(h, `  ${SIMPLE}  \n`)).toEqual(base);
    await expect(explain(h, "1 + 1")).rejects.toThrow("Not a query");
    expect(() => parseQueryText("index.tag('task')")).toThrow("Not a query");
  });

  test("a join with an eq edge", async () => {
    const h = await makeHarness("wasm");
    const ex = await explain(
      h,
      'query[[from t = index.tag "task", p = index.pages() where t.page == p.ref and t.done == false order by t.due limit 3]]',
    );
    expect(ex.notes).toEqual([]);
    expect(ex.kind).toBe("join");
    expect(ex.sources).toEqual([
      { name: "t", source: 'index.tag("task")', indexed: true },
      { name: "p", source: "index.pages()", indexed: true },
    ]);
    expect(ex.engine_part).toEqual({
      join: "t.page == p.ref",
      where: "t.done == false",
      order_by: "t.due",
      limit: 3,
    });
    expect(ex.lua_part).toEqual({});
    expect(ex.plan?.kind).toBe("join");
  });

  test("a join without an edge runs in Lua", async () => {
    const h = await makeHarness("wasm");
    const ex = await explain(
      h,
      'query[[from t = index.tag "task", p = index.pages() where t.done == false]]',
    );
    expect(ex.kind).toBe("lua");
    expect(ex.notes.map((n) => n.reason)).toEqual(["no_join_edge"]);
    expect(ex.lua_part.where).toBe("t.done == false");
    expect(ex.plan).toBeUndefined();
  });

  test("sources that aren't index calls are never evaluated", async () => {
    const h = await makeHarness("wasm");
    for (const text of [
      'query[[from t = query[[from p = index.pages()]] where t.name == "x"]]',
      'query[[from t = myFn() where t.name == "x"]]',
      'query[[from t = index.tag(myFn()) where t.name == "x"]]',
      'query[[from t = index.aggregates() where t.name == "x"]]',
    ]) {
      const ex = await explain(h, text);
      expect(ex.kind).toBe("lua");
      expect(ex.notes[0]).toMatchObject({
        clause: "from",
        reason: "source_not_index",
      });
      expect(ex.lua_part.where).toBe('t.name == "x"');
      expect(ex.sources[0].indexed).toBe(false);
    }
    expect(h.spy).not.toHaveBeenCalled();
  });

  test("bindings resolve free names; unbound names don't throw", async () => {
    const h = await makeHarness("wasm");
    const q = 'query[[from t = index.tag "task" where t.n > lim limit n]]';
    const unbound = await explain(h, q);
    expect(unbound.lua_part.where).toBe("t.n > lim");
    expect(unbound.notes[0].clause).toBe("where");
    const bound = await explain(h, q, { lim: 3, n: 2 });
    expect(bound.engine_part).toEqual({ where: "t.n > 3", limit: 2 });
    expect(bound.notes).toEqual([]);
    // Bindings live in a child env: the caller's env is untouched
    expect(h.env.has("lim")).toBe(false);
  });

  test("an empty index explains the same as one with data", async () => {
    const full = await makeHarness("wasm");
    const empty = await makeHarness("wasm", false);
    for (const q of [
      SIMPLE,
      "query[[from d = index.data() where d.x == 1]]",
      'query[[from t = index.tag "task", p = index.pages() where t.page == p.ref]]',
    ]) {
      expect(await explain(empty, q)).toEqual(await explain(full, q));
    }
  });
});

describe("explainQuery on the KV engine", () => {
  test("everything runs in Lua", async () => {
    const h = await makeHarness("kv");
    expect(h.index.engine()).toBe("kv");
    const ex = await explain(h, SIMPLE);
    expect(ex.engine).toBe("kv");
    expect(ex.kind).toBe("lua");
    expect(ex.engine_part).toEqual({});
    expect(ex.lua_part).toEqual({
      where: "t.done == false",
      order_by: "t.due",
      limit: 5,
    });
    expect(ex.notes.map((n) => n.reason)).toEqual(["kv_engine"]);
    expect(ex.plan).toBeUndefined();
  });

  test("a collection that isn't an index query collection is Lua", async () => {
    // The KV index hands out plain `{ query }` collections
    const h = await makeHarness("kv");
    const ex = await explain(h, SIMPLE, undefined, "wasm");
    expect(ex.kind).toBe("lua");
    expect(ex.notes.map((n) => n.reason)).toEqual(["source_not_index"]);
    expect(ex.sources[0].indexed).toBe(false);
  });

  test("a join warns about the cross product", async () => {
    const h = await makeHarness("kv");
    const ex = await explain(
      h,
      'query[[from t = index.tag "task", p = index.pages() where t.page == p.ref]]',
    );
    expect(ex.kind).toBe("lua");
    expect(ex.notes.map((n) => n.reason)).toEqual(["kv_engine", "kv_join"]);
    expect(ex.lua_part.where).toBe("t.page == p.ref");
    expect(ex.sources.every((s) => !s.indexed)).toBe(true);
  });
});
