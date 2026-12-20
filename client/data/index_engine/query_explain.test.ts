import type { ObjectValue } from "@silverbulletmd/silverbullet/type/index";
import { afterEach, describe, expect, type Mock, test, vi } from "vitest";
import type { Config } from "../../config.ts";
import {
  LuaEnv,
  LuaNativeJSFunction,
  LuaStackFrame,
  LuaTable,
} from "../../space_lua/runtime.ts";
import { luaBuildStandardEnv } from "../../space_lua/stdlib.ts";
import type { ObjectIndex } from "../object_index.ts";
import { REASON_MESSAGES } from "./plan_notes.ts";
import { explainQuery, parseQueryText } from "./query_explain.ts";
import { createTestIndex } from "./test_engine.ts";

type Harness = {
  index: ObjectIndex;
  env: LuaEnv;
  sf: LuaStackFrame;
  config: Config;
  spy: Mock<() => LuaTable>;
};

const open: ObjectIndex[] = [];

afterEach(async () => {
  await Promise.allSettled(open.splice(0).map((i) => i.close()));
});

// `index.<name>` bound to the object index, as `space_lua_api.ts` exposes
// the syscalls in `syscalls/index.ts`: native functions of kind "syscall".
function indexTable(objectIndex: ObjectIndex): LuaTable {
  const syscall = (name: string, callback: (arg?: string) => unknown) =>
    new LuaNativeJSFunction({
      kind: "syscall",
      name: `index.${name}`,
      collectionFactory: true,
      callback,
    });
  return new LuaTable({
    tag: syscall("tag", (tagName) => objectIndex.objectsWithTag(tagName!)),
    pages: syscall("pages", (tagName) =>
      objectIndex.rootTaggedObjects("page", tagName),
    ),
    data: syscall("data", (tagName) => objectIndex.dataObjects(tagName)),
    aspiringPages: syscall("aspiringPages", () => objectIndex.aspiringPages()),
    ambiguousLinks: syscall("ambiguousLinks", () =>
      objectIndex.ambiguousLinks(),
    ),
    tags: syscall("tags", () => objectIndex.tagRecords()),
    // A syscall under another name: not what `index.objects` should be
    objects: syscall("tag", (tagName) => objectIndex.objectsWithTag(tagName!)),
  });
}

async function makeHarness(
  engine: "wasm" | "kv",
  seed = true,
): Promise<Harness> {
  const { index, config } = await createTestIndex(engine);
  open.push(index);
  if (seed) await index.indexObjects("Work", structuredClone(SEED));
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
  engine: "native" | "kv" = h.index.engine(),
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
    expect(h.index.engine()).toBe("native");
    const ex = await explain(h, SIMPLE);
    expect(ex.engine).toBe("native");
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

  test("join limits distinguish tuple pages from a distinct projection prefix", async () => {
    const h = await makeHarness("wasm");
    const from =
      'from t = index.tag "task", p = index.pages() where t.page == p.ref';
    const plan = async (tail: string) =>
      (await explain(h, `query[[${from} ${tail}]]`)).plan;
    expect(await plan("limit 3 offset 2")).toMatchObject({
      limit: 3,
      offset: 2,
      omit_total: true,
    });
    expect(await plan("select t.page limit 3 offset 2")).toMatchObject({
      distinct_limit: 5,
      limit: null,
      offset: 0,
      omit_total: true,
    });
    for (const tail of [
      "",
      "order by t.due limit 3",
      "select t.name limit 3",
      "select {_isWidget = t.done} limit 3",
      "select t.page limit 3 offset -1",
      "and #t.ref > 2 limit 3",
    ]) {
      expect(await plan(tail), tail).not.toHaveProperty("omit_total");
    }
  });

  test("a join can read fields from both sources before Lua removes duplicates", async () => {
    const h = await makeHarness("wasm");
    const ex = await explain(
      h,
      'query[[from t = index.tag "task", p = index.pages() where t.page == p.ref select { task = t.ref, project = p.name } limit 10]]',
    );
    expect(ex.engine_part.select).toContain("project = p.name");
    expect(ex.lua_part).toEqual({ limit: 10 });
    expect(ex.notes.map((n) => n.reason)).toEqual([
      "join_projection",
      "join_projection",
    ]);
  });

  test("a join across two engines runs in Lua over each source's own index read", async () => {
    const h = await makeHarness("wasm");
    const other = await makeHarness("wasm");
    // `index.pages` reads the other index, `index.tag` this one
    h.env.get("index").rawSet("pages", indexTable(other.index).rawGet("pages"));
    const ex = await explain(
      h,
      'query[[from t = index.tag "task", p = index.pages() where t.page == p.ref]]',
    );
    expect(ex.kind).toBe("lua");
    expect(ex.notes.map((n) => n.reason)).toEqual(["join_source_unsupported"]);
    expect(ex.sources.every((s) => s.indexed)).toBe(true);
  });

  test("a join on name of a tag collection gets an edge", async () => {
    const h = await makeHarness("wasm");
    await h.index.indexObjects("Plans", [
      {
        ref: "Plans",
        tag: "page",
        name: "Plans",
        tags: ["project"],
        itags: ["page", "project"],
      },
      {
        ref: "Plans@1",
        tag: "task",
        page: "Plans",
        name: "draft",
        project: "Plans",
        itags: ["task"],
      },
    ]);
    const ex = await explain(
      h,
      'query[[from t = index.tag "task", p = index.tag "project" where t.project == p.name select {task = t.name, project = p.name}]]',
    );
    expect(ex.notes.map((n) => n.reason)).not.toContain("no_join_edge");
    expect(ex.kind).toBe("join");
    expect(ex.engine_part.join).toBe("t.project == p.name");
  });

  test("a join on name keeps Lua when a task carries the tag", async () => {
    const h = await makeHarness("wasm");
    await h.index.indexObjects("Plans", [
      {
        ref: "Plans@2",
        tag: "task",
        page: "Plans",
        name: "a #project task",
        tags: ["project"],
        itags: ["task", "project"],
      },
    ]);
    const ex = await explain(
      h,
      'query[[from t = index.tag "task", p = index.tag "project" where t.project == p.name]]',
    );
    expect(ex.notes.map((n) => n.reason)).toContain("no_join_edge");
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

  test("a source the explainer can't look into leaves the plan unknown", async () => {
    const h = await makeHarness("wasm");
    for (const text of [
      'query[[from t = myFn() where t.name == "x"]]',
      'query[[from t = index.tag(myFn()) where t.name == "x"]]',
      'query[[from t = index.aggregates() where t.name == "x"]]',
      'query[[from t = myList where t.name == "x"]]',
    ]) {
      const ex = await explain(h, text);
      expect(ex.kind, text).toBe("unknown");
      expect(ex.notes, text).toEqual([
        {
          clause: "from",
          reason: "source_not_explainable",
          message: REASON_MESSAGES.source_not_explainable,
          expr: ex.sources[0].source,
        },
      ]);
      // Never claims where any of it runs
      expect(ex.engine_part, text).toEqual({});
      expect(ex.lua_part, text).toEqual({});
      expect(ex.notes[0].message).not.toMatch(/runs in Lua/);
      expect(ex.sources[0].indexed).toBe(false);
    }
    expect(h.spy).not.toHaveBeenCalled();
  });

  test("tags.X suggests the index.objects source a run uses", async () => {
    const h = await makeHarness("wasm");
    // `tags` (Library/Std/APIs/Tag.md) is user Lua: never evaluated
    const tagsIndex = vi.fn(() => new LuaTable());
    const tags = new LuaTable();
    const mt = new LuaTable({ __index: new LuaNativeJSFunction(tagsIndex) });
    tags.metatable = mt;
    h.env.setLocal("tags", tags);
    for (const text of [
      "query[[from t = tags.task where t.done == false]]",
      'query[[from t = tags["task"] where t.done == false]]',
    ]) {
      const ex = await explain(h, text);
      expect(ex.kind, text).toBe("unknown");
      expect(ex.notes.map((n) => n.reason)).toEqual(["source_not_explainable"]);
      expect(ex.notes[0].message).toContain(
        REASON_MESSAGES.source_not_explainable,
      );
      expect(ex.notes[0].message).toContain('index.objects("task")');
      expect(ex.lua_part).toEqual({});
    }
    expect(tagsIndex).not.toHaveBeenCalled();
  });

  test("a source that is no index collection runs in Lua", async () => {
    const h = await makeHarness("wasm");
    for (const text of [
      'query[[from t = query[[from p = index.pages()]] where t.name == "x"]]',
      'query[[from t = {{name = "x"}} where t.name == "x"]]',
    ]) {
      const ex = await explain(h, text);
      expect(ex.kind, text).toBe("lua");
      expect(ex.notes[0]).toMatchObject({
        clause: "from",
        reason: "source_not_index",
      });
      expect(ex.lua_part.where).toBe('t.name == "x"');
      expect(ex.sources[0].indexed).toBe(false);
    }
  });

  test("a join with a source the explainer can't look into is unknown", async () => {
    const h = await makeHarness("wasm");
    const ex = await explain(
      h,
      'query[[from t = index.tag "task", p = myFn() where t.page == p.ref]]',
    );
    expect(ex.kind).toBe("unknown");
    expect(ex.notes.map((n) => [n.reason, n.expr])).toEqual([
      ["source_not_explainable", "myFn()"],
    ]);
    expect(h.spy).not.toHaveBeenCalled();
  });

  test("a source that needs an unbound name asks for bindings", async () => {
    const h = await makeHarness("wasm");
    const q = "query[[from t = index.tag(name) where t.done == false]]";
    await expect(explain(h, q)).rejects.toThrow(/Tag name is required/);
    await expect(explain(h, q)).rejects.toThrow(/bindings/);
    expect((await explain(h, q, { name: "task" })).kind).toBe("single");
  });

  test("aspiringPages and ambiguousLinks are explained", async () => {
    const h = await makeHarness("wasm");
    for (const name of ["aspiringPages", "ambiguousLinks"]) {
      const ex = await explain(
        h,
        `query[[from a = index.${name}() where a.page == "Work"]]`,
      );
      expect(ex.kind, name).toBe("single");
      expect(ex.sources[0].indexed).toBe(true);
      expect(ex.engine_part.where).toBe('a.page == "Work"');
    }
  });

  test("bindings resolve free names; unbound names don't throw", async () => {
    const h = await makeHarness("wasm");
    const q = 'query[[from t = index.tag "task" where t.n > lim limit n]]';
    const unbound = await explain(h, q);
    expect(unbound.lua_part.where).toBe("t.n > lim");
    expect(unbound.notes.map((n) => [n.clause, n.reason])).toEqual([
      ["where", "unsupported_range_value"],
      ["limit", "after_lua_where"],
    ]);
    // A run reads an unbound `n` as nil, which `Number` makes a limit of 0
    expect(unbound.lua_part.limit).toBe(0);
    const bound = await explain(h, q, { lim: 3, n: 2 });
    expect(bound.engine_part).toEqual({ where: "t.n > 3", limit: 2 });
    expect(bound.notes).toEqual([]);
    // Bindings live in a child env: the caller's env is untouched
    expect(h.env.has("lim")).toBe(false);
  });

  test("limit and offset evaluate as a run evaluates them", async () => {
    const h = await makeHarness("wasm");
    h.env.setLocal("two", new LuaNativeJSFunction(() => 2));
    h.env.setLocal(
      "boom",
      new LuaNativeJSFunction(() => {
        throw new Error("boom");
      }),
    );
    const fromFn = await explain(
      h,
      'query[[from t = index.tag "task" limit two() offset two() + 1]]',
    );
    expect(fromFn.engine_part).toEqual({ limit: 2, offset: 3 });
    expect(fromFn.notes).toEqual([]);
    const fromBinding = await explain(
      h,
      'query[[from t = index.tag "task" limit n]]',
      { n: 7 },
    );
    expect(fromBinding.engine_part).toEqual({ limit: 7 });
    const failing = await explain(
      h,
      'query[[from t = index.tag "task" limit 4 offset boom()]]',
    );
    expect(failing.notes).toEqual([
      {
        clause: "offset",
        reason: "limit_not_evaluated",
        message: expect.any(String),
        expr: "boom()",
      },
    ]);
    expect(failing.engine_part).toEqual({ limit: 4 });
  });

  test("limit and offset convert to numbers as a run converts them", async () => {
    const h = await makeHarness("wasm");
    // A run converts with `limitNumber`: "3" is a limit of 3
    const fromString = await explain(
      h,
      'query[[from t = index.tag "task" limit "3" offset s]]',
      { s: "1" },
    );
    expect(fromString.engine_part).toEqual({ limit: 3, offset: 1 });
    expect(fromString.notes).toEqual([]);
    // ... an integral float, which Space Lua tags (`4 / 2`), is its number
    const fromFloat = await explain(
      h,
      'query[[from t = index.tag "task" limit 4 / 2]]',
    );
    expect(fromFloat.engine_part).toEqual({ limit: 2 });
    expect(fromFloat.notes).toEqual([]);
    // ... and a value that isn't a number is left out with a note
    const notANumber = await explain(
      h,
      'query[[from t = index.tag "task" limit "three"]]',
    );
    expect(notANumber.notes.map((n) => [n.reason, n.expr])).toEqual([
      ["limit_not_evaluated", '"three"'],
    ]);
    expect(notANumber.engine_part).toEqual({});
  });

  test("a replaced index function is never called", async () => {
    const h = await makeHarness("wasm");
    const q = 'query[[from t = index.tag "task" where t.done == false]]';
    // Bindings can't shadow `index`
    const viaBinding = await explain(h, q, {
      index: new LuaTable({ tag: new LuaNativeJSFunction(h.spy) }),
    });
    expect(viaBinding.kind).toBe("single");
    // Space Lua replacing `index.tag`, or a syscall under another name
    const index = h.env.get("index") as LuaTable;
    const real = index.rawGet("tag");
    void index.rawSet("tag", new LuaNativeJSFunction(h.spy));
    const replaced = await explain(h, q);
    void index.rawSet("tag", real);
    const renamed = await explain(h, 'query[[from t = index.objects "task"]]');
    for (const ex of [replaced, renamed]) {
      expect(ex.kind).toBe("unknown");
      expect(ex.notes.map((n) => n.reason)).toEqual(["source_not_explainable"]);
    }
    expect(h.spy).not.toHaveBeenCalled();
  });

  test("a syscall that isn't marked as building a collection is never called", async () => {
    const h = await makeHarness("wasm");
    h.env.setLocal(
      "index",
      new LuaTable({
        tag: new LuaNativeJSFunction({
          kind: "syscall",
          name: "index.tag",
          callback: h.spy,
        }),
      }),
    );
    const ex = await explain(h, SIMPLE);
    expect(ex.kind).toBe("unknown");
    expect(ex.notes.map((n) => n.reason)).toEqual(["source_not_explainable"]);
    expect(h.spy).not.toHaveBeenCalled();
  });

  test("name on a tag collection with no prose objects runs in the engine", async () => {
    const h = await makeHarness("wasm");
    await h.index.indexObjects("Plans", [
      {
        ref: "Plans",
        tag: "page",
        name: "Plans",
        tags: ["project"],
        itags: ["page", "project"],
      },
    ]);
    for (const text of [
      'query[[from p = index.pages() where p.name:startsWith("W") order by p.name select p.name]]',
      'query[[from p = index.tag "project" where p.name == "Plans" order by p.name select p.name]]',
    ]) {
      const ex = await explain(h, text);
      expect(ex.lua_part, text).toEqual({});
      expect(ex.engine_part.where, text).toContain("p.name");
      expect(
        ex.notes.map((n) => n.reason),
        text,
      ).not.toContain("prose_field");
    }
  });

  test("an anchored Lua pattern shows as the prefix it pushes", async () => {
    const h = await makeHarness("wasm");
    for (const [text, where] of [
      [
        'query[[from p = index.pages() where string.find(p.name, "^Projects/") select p.name]]',
        'string.startsWith(p.name, "Projects/")',
      ],
      [
        'query[[from p = index.pages() where p.name:match("^a%.b") select p.name]]',
        'string.startsWith(p.name, "a.b")',
      ],
      [
        'query[[from p = index.pages() where p.name:sub(1, 3) ~= "Ün/" select p.name]]',
        'not (string.startsWith(p.name, "Ün/"))',
      ],
    ]) {
      const ex = await explain(h, text);
      expect(ex.engine_part.where, text).toBe(where);
      expect(ex.lua_part, text).toEqual({});
    }
  });

  test("a tagged task keeps name in Lua", async () => {
    const h = await makeHarness("wasm");
    await h.index.indexObjects("Plans", [
      {
        ref: "Plans@3",
        tag: "task",
        page: "Plans",
        name: "a task tagged #page and #project",
        tags: ["page", "project"],
        itags: ["task", "page", "project"],
      },
    ]);
    for (const text of [
      'query[[from p = index.pages() where p.name:startsWith("W") order by p.name select p.name]]',
      'query[[from p = index.tag "project" where p.name == "Plans" order by p.name select p.name]]',
    ]) {
      const ex = await explain(h, text);
      expect(ex.lua_part.where, text).toContain("p.name");
      expect(
        ex.notes.map((n) => n.reason),
        text,
      ).toContain("prose_field");
    }
  });

  test("select of the row leaves only distinct to Lua", async () => {
    const h = await makeHarness("wasm");
    const ex = await explain(
      h,
      'query[[from t = index.tag "task" order by t.due select t limit 1]]',
    );
    expect(ex.engine_part).toEqual({ order_by: "t.due" });
    expect(ex.lua_part).toEqual({ limit: 1 });
    expect(ex.notes.map((n) => [n.clause, n.reason])).toEqual([
      ["distinct", "whole_object_distinct"],
      ["limit", "whole_object_distinct"],
    ]);
  });

  test("select t keeps Lua on metatable and links sources", async () => {
    const h = await makeHarness("wasm");
    h.config.set(["tags", "task", "metatable"], new LuaTable());
    const ex = await explain(h, 'query[[from t = index.tag "task" select t]]');
    expect(ex.lua_part.select).toBe("t");
  });

  test("table.select plans as a table of fields", async () => {
    const h = await makeHarness("wasm");
    for (const text of [
      'query[[from t = index.tag "task" select table.select(t, "due", "n") limit 1]]',
      'query[[from t = index.tag "task" select table.select(t, {"due", "n"}) limit 1]]',
    ]) {
      const ex = await explain(h, text);
      expect(ex.lua_part, text).toEqual({});
      expect(ex.engine_part.select, text).toMatch(/^table\.select\(t, /);
      expect(ex.plan?.kind === "single" && ex.plan.project, text).toEqual([
        { alias: "due", field: "due" },
        { alias: "n", field: "n" },
      ]);
      expect(ex.engine_part.limit, text).toBe(1);
    }
  });

  test("table.select that isn't a plain projection stays in Lua", async () => {
    const h = await makeHarness("wasm");
    for (const text of [
      'query[[from t = index.tag "task" select table.select(t, "due", "due")]]',
      'query[[from t = index.tag "task" select table.select(t, "a.b")]]',
      'query[[from t = index.tag "task" select table.select(t)]]',
      'query[[from t = index.tag "task" select table.select(t, myFn())]]',
      'query[[from t = index.tag "task" select table.select({}, "due")]]',
    ]) {
      const ex = await explain(h, text);
      expect(ex.lua_part.select, text).toBeDefined();
    }
  });

  test("a replaced table.select stays in Lua", async () => {
    const h = await makeHarness("wasm");
    const tbl = new LuaTable({
      select: new LuaNativeJSFunction(() => new LuaTable()),
    });
    h.env.setLocal("table", tbl);
    const ex = await explain(
      h,
      'query[[from t = index.tag "task" select table.select(t, "due")]]',
    );
    expect(ex.lua_part.select).toBe('table.select(t, "due")');
  });

  test("index.tags() is explained", async () => {
    const h = await makeHarness("wasm");
    const ex = await explain(
      h,
      'query[[from t = index.tags() where t.name == "task" select t.name]]',
    );
    expect(ex.kind).toBe("single");
    expect(ex.sources[0].indexed).toBe(true);
    expect(ex.lua_part).toEqual({});
  });

  test("a grouped query is pushed whole or not at all", async () => {
    const h = await makeHarness("wasm");
    // `tryPlanGroupedQuery` gives up on the whole query when `order by`
    // can't be pushed, so a pushed grouped query has no residual stage.
    const pushed = await explain(
      h,
      'query[[from t = index.tag "task" group by t.done select {done = key, c = count()} order by c desc limit 1]]',
    );
    expect(pushed.lua_part).toEqual({});
    expect(pushed.engine_part.order_by).toBe("c desc");
    expect(pushed.engine_part.limit).toBe(1);
    const inLua = await explain(
      h,
      'query[[from t = index.tag "task" group by t.done select {done = key, c = count()} order by c using cmp]]',
    );
    expect(inLua.engine_part).toEqual({});
    expect(inLua.lua_part.group_by).toBe("t.done");
    expect(inLua.lua_part.order_by).toBe("c using cmp");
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

  test("a collection that isn't an index query collection is Lua", async () => {
    const h = await makeHarness("wasm");
    // A syscall handing out a plain `{ query }` collection
    h.env.setLocal(
      "index",
      new LuaTable({
        tag: new LuaNativeJSFunction({
          kind: "syscall",
          name: "index.tag",
          collectionFactory: true,
          callback: () => ({ query: async () => [] }),
        }),
      }),
    );
    const ex = await explain(h, SIMPLE);
    expect(ex.kind).toBe("lua");
    expect(ex.notes.map((n) => n.reason)).toEqual(["source_not_index"]);
    expect(ex.sources[0].indexed).toBe(false);
  });
});

describe("explainQuery on the KV engine", () => {
  test("the engine reads the source, everything else runs in Lua", async () => {
    const h = await makeHarness("kv");
    expect(h.index.engine()).toBe("kv");
    const ex = await explain(h, SIMPLE);
    expect(ex.engine).toBe("kv");
    expect(ex.kind).toBe("single");
    expect(ex.sources[0].indexed).toBe(true);
    expect(ex.engine_part).toEqual({});
    expect(ex.lua_part).toEqual({
      where: "t.done == false",
      order_by: "t.due",
      limit: 5,
    });
    expect(ex.notes.map((n) => n.reason)).toEqual(["kv_engine"]);
    expect(ex.plan).toEqual({
      kind: "single",
      pred: { kind: "tag", tag: "task" },
    });
  });

  test("grouping runs in Lua", async () => {
    const h = await makeHarness("kv");
    const ex = await explain(
      h,
      'query[[from p = index.pages("work") group by p.status select { s = key, n = count() }]]',
    );
    expect(ex.kind).toBe("single");
    expect(ex.engine_part).toEqual({});
    expect(ex.lua_part.group_by).toBe("p.status");
    expect(ex.lua_part.select).toBeDefined();
    expect(ex.notes.map((n) => n.reason)).toEqual(["kv_engine"]);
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
    expect(ex.sources.every((s) => s.indexed)).toBe(true);
  });
});
