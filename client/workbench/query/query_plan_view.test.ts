import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  type PlanNote,
  REASON_MESSAGES,
} from "../../data/index_engine/plan_notes.ts";
import type { QueryExplanation } from "../../data/index_engine/query_explain.ts";
import { latestRuns, planSections } from "./query_plan_view.ts";

const TASKS = { name: "t", source: 'index.tag("task")', indexed: true };

function explanation(e: Partial<QueryExplanation>): QueryExplanation {
  return {
    engine: "native",
    kind: "single",
    sources: [TASKS],
    engine_part: {},
    lua_part: {},
    notes: [],
    ...e,
  };
}

function note(
  clause: PlanNote["clause"],
  reason: PlanNote["reason"],
  expr?: string,
): PlanNote {
  return {
    clause,
    reason,
    message: REASON_MESSAGES[reason],
    ...(expr !== undefined ? { expr } : {}),
  };
}

describe("planSections", () => {
  test("a Lua query without clauses never says everything runs in the engine", () => {
    const s = planSections(
      explanation({
        engine: "kv",
        kind: "lua",
        notes: [note("from", "kv_engine")],
      }),
    );
    expect(s.allInEngine).toBe(false);
    expect(s.lua).toEqual([]);
    expect(s.luaNote).toBe("The whole query runs here.");
    expect(s.engineNote).toBe("None of the clauses run here.");
  });

  test("an engine query without clauses runs only the tag scan", () => {
    const s = planSections(explanation({}));
    expect(s.allInEngine).toBe(true);
    expect(s.engine).toEqual([]);
    expect(s.engineNote).toBe("Only the tag scan runs here.");
    expect(s.luaNote).toBe("Everything runs in the index engine.");
  });

  test("an unknown plan shows only why", () => {
    const s = planSections(
      explanation({
        kind: "unknown",
        sources: [{ name: "t", source: "tags.task", indexed: false }],
        notes: [note("from", "source_not_explainable", "tags.task")],
      }),
    );
    expect(s.known).toBe(false);
    expect(s.allInEngine).toBe(false);
    expect(s.warnings).toEqual([REASON_MESSAGES.source_not_explainable]);
  });

  test("a query the engine runs whole has no Space Lua rows", () => {
    const s = planSections(
      explanation({
        engine_part: {
          where: "t.done == false",
          order_by: "t.due",
          limit: 20,
        },
      }),
    );
    expect(s.allInEngine).toBe(true);
    expect(s.known).toBe(true);
    expect(s.lua).toEqual([]);
    expect(s.warnings).toEqual([]);
    expect(s.engine).toEqual([
      { clause: "where", text: "t.done == false" },
      { clause: "order by", text: "t.due" },
      { clause: "limit", text: "20" },
    ]);
  });

  test("a function call in where stays in Lua, with its reason", () => {
    const expr = 'string.find(t.name, "urgent")';
    const s = planSections(
      explanation({
        engine_part: { where: "t.done == false" },
        lua_part: { where: expr },
        notes: [note("where", "function_call", expr)],
      }),
    );
    expect(s.allInEngine).toBe(false);
    expect(s.lua).toEqual([
      { clause: "where", text: expr, why: REASON_MESSAGES.function_call },
    ]);
  });

  test("the KV engine's notes are warnings, not reasons", () => {
    const s = planSections(
      explanation({
        engine: "kv",
        kind: "lua",
        lua_part: { where: "t.done == false" },
        notes: [note("from", "kv_engine"), note("join", "kv_join")],
      }),
    );
    expect(s.warnings).toEqual([
      REASON_MESSAGES.kv_engine,
      REASON_MESSAGES.kv_join,
    ]);
    expect(s.lua).toEqual([{ clause: "where", text: "t.done == false" }]);
  });

  test("rows come in the query's clause order", () => {
    const s = planSections(
      explanation({
        engine_part: {
          offset: 5,
          limit: 10,
          select: "{ n = t.name }",
          order_by: "t.due",
          having: "count() > 1",
          group_by: "t.page",
          where: "t.done == false",
        },
        lua_part: {
          offset: 1,
          limit: 2,
          select: "{ n = t.name }",
          order_by: "t.due desc",
          having: "x",
          group_by: "t.page",
          where: "f(t)",
        },
      }),
    );
    const order = [
      "where",
      "group by",
      "having",
      "order by",
      "select",
      "limit",
      "offset",
    ];
    expect(s.engine.map((r) => r.clause)).toEqual(order);
    expect(s.lua.map((r) => r.clause)).toEqual(order);
  });

  test("several notes on a clause give one reason per line", () => {
    const s = planSections(
      explanation({
        lua_part: { where: "f(t) and t.x == y" },
        notes: [
          note("where", "function_call", "f(t)"),
          note("where", "non_literal_value", "t.x == y"),
        ],
      }),
    );
    expect(s.lua).toEqual([
      {
        clause: "where",
        text: "f(t) and t.x == y",
        why: `${REASON_MESSAGES.function_call}\n${REASON_MESSAGES.non_literal_value}`,
      },
    ]);
  });

  test("distinct's reasons join select's; distinct has no row", () => {
    const s = planSections(
      explanation({
        lua_part: { select: "{ n = t.name }" },
        notes: [
          note("select", "select_shape", "{ n = t.name }"),
          note("distinct", "after_lua_select"),
        ],
      }),
    );
    expect(s.lua).toEqual([
      {
        clause: "select",
        text: "{ n = t.name }",
        why: `${REASON_MESSAGES.select_shape}\n${REASON_MESSAGES.after_lua_select}`,
      },
    ]);
  });

  test("a limit that couldn't be evaluated shows as its expression in Lua", () => {
    const s = planSections(
      explanation({
        engine_part: { where: "t.done == false" },
        notes: [note("limit", "limit_not_evaluated", "n + 1")],
      }),
    );
    expect(s.lua).toEqual([
      {
        clause: "limit",
        text: "n + 1",
        why: REASON_MESSAGES.limit_not_evaluated,
      },
    ]);
  });

  test("order by in Lua reads its text from the Lua part", () => {
    const s = planSections(
      explanation({
        lua_part: { order_by: "t.name" },
        notes: [note("order_by", "collation")],
      }),
    );
    expect(s.lua).toEqual([
      { clause: "order by", text: "t.name", why: REASON_MESSAGES.collation },
    ]);
  });

  test("a source that isn't an index query is a warning", () => {
    const s = planSections(
      explanation({
        kind: "lua",
        sources: [{ name: "x", source: "myList", indexed: false }],
        lua_part: { where: "x.a" },
        notes: [note("from", "source_not_index", "myList")],
      }),
    );
    expect(s.warnings).toEqual([REASON_MESSAGES.source_not_index]);
    expect(s.lua).toEqual([{ clause: "where", text: "x.a" }]);
  });

  test("a join the engine can't run is a Space Lua row naming the sources", () => {
    const s = planSections(
      explanation({
        kind: "lua",
        sources: [
          { name: "p", source: 'index.tag("page")', indexed: true },
          TASKS,
        ],
        lua_part: { where: "f(p, t)" },
        notes: [note("join", "no_join_edge")],
      }),
    );
    expect(s.lua[0]).toEqual({
      clause: "join",
      text: 'p = index.tag("page"), t = index.tag("task")',
      why: REASON_MESSAGES.no_join_edge,
    });
  });

  test("an engine join comes first", () => {
    const s = planSections(
      explanation({
        kind: "join",
        engine_part: { where: "t.done == false", join: "t.page == p.name" },
      }),
    );
    expect(s.engine.map((r) => r.clause)).toEqual(["join", "where"]);
  });

  test("a note on a clause with nothing in Lua is a warning", () => {
    const s = planSections(
      explanation({
        engine_part: { where: "t.done == false", select: "{ n = t.name }" },
        notes: [
          note("where", "unsupported_expression", "t.x"),
          // select runs in the engine: its distinct note has nowhere to go
          note("distinct", "after_lua_select"),
        ],
      }),
    );
    expect(s.lua).toEqual([]);
    expect(s.warnings).toEqual([REASON_MESSAGES.unsupported_expression]);
  });
});

describe("latestRuns", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function deferred<T>() {
    let resolve!: (v: T) => void;
    const promise = new Promise<T>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  test("a run that resolves after a later one is never delivered", async () => {
    const runs = latestRuns();
    const delivered: unknown[] = [];
    const first = deferred<string>();
    const second = deferred<string>();
    runs.schedule(
      () => first.promise,
      (r) => delivered.push(r),
    );
    await vi.runAllTimersAsync();
    runs.schedule(
      () => second.promise,
      (r) => delivered.push(r),
    );
    await vi.runAllTimersAsync();
    second.resolve("later");
    first.resolve("earlier");
    await vi.runAllTimersAsync();
    expect(delivered).toEqual([{ kind: "value", value: "later" }]);
  });

  test("a canceled run is never delivered, errors are", async () => {
    const runs = latestRuns();
    const delivered: unknown[] = [];
    const cancel = runs.schedule(
      () => Promise.resolve("gone"),
      (r) => delivered.push(r),
    );
    cancel();
    await vi.runAllTimersAsync();
    expect(delivered).toEqual([]);
    const error = new Error("bad");
    runs.schedule(
      () => Promise.reject(error),
      (r) => delivered.push(r),
    );
    await vi.runAllTimersAsync();
    expect(delivered).toEqual([{ kind: "error", error }]);
  });
});
