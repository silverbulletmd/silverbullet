import { afterEach, describe, expect, test, vi } from "vitest";
import fieldPolicy from "../../../server-index/field_policy.json";
import { Config } from "../../config.ts";
import { evalExpression } from "../../space_lua/compiler/compile.ts";
import { parseExpressionString } from "../../space_lua/parse.ts";
import {
  containsAggregate,
  type LuaCollectionQuery,
} from "../../space_lua/query_collection.ts";
import {
  type LuaEnv,
  LuaNativeJSFunction,
  LuaRuntimeError,
  type LuaStackFrame,
  LuaTable,
  luaValueToJS,
} from "../../space_lua/runtime.ts";
import { SLIQ_NULL } from "../../space_lua/sliq_null.ts";
import { makeIndexCollection } from "./hybrid_query.ts";
import { InMemoryPayloadStore } from "./memory_store.ts";
import type {
  IndexQueryCollection,
  IndexRows,
  IndexSourceSpec,
} from "./planner_source.ts";
import { isIndexQueryCollection } from "./planner_source.ts";
import type { IndexEntry, IndexTransport, QueryPlan } from "./query_plan.ts";
import { planSingleQuery as planPrepared } from "./query_planner.ts";
import { makeEnv, parseCollectionQuery } from "./test_queries.ts";
import { seedPage } from "./test_seed.ts";
import { LocalWasmTransport } from "./wasm_transport.ts";

function pageEntry(page: string, extra?: Record<string, any>): IndexEntry {
  const tags = extra?.tags ?? [];
  return {
    object: {
      ref: page,
      tag: "page",
      name: page,
      itags: ["page", ...tags],
      ...extra,
    },
    indexed_tags: ["page", ...tags],
  };
}

function taskEntry(
  page: string,
  ref: string,
  extra?: Record<string, any>,
): IndexEntry {
  const tags = extra?.tags ?? [];
  return {
    object: {
      ref,
      tag: "task",
      page,
      name: extra?.name ?? "Task item",
      done: false,
      itags: ["task", ...tags],
      ...extra,
    },
    indexed_tags: ["task", ...tags],
  };
}

function relationEntry(
  page: string,
  ref: string,
  extra: Record<string, any>,
): IndexEntry {
  return {
    object: {
      ref,
      tag: "relation",
      page,
      kind: "link",
      range: [0, 10],
      itags: ["relation"],
      ...extra,
    },
    indexed_tags: ["relation"],
  };
}

const transportsToClose: LocalWasmTransport[] = [];

afterEach(async () => {
  while (transportsToClose.length > 0) {
    const t = transportsToClose.pop()!;
    await t.close();
  }
});

/** Plans `spec` as a collection on an engine that pushes down plans it. */
function planSingleQuery(
  spec: IndexSourceSpec,
  query: LuaCollectionQuery,
  env: LuaEnv,
  sf: LuaStackFrame,
  config: Config,
  rows: IndexRows = "lua",
) {
  return planPrepared({ spec, rows }, query, env, sf, {
    pushdown: true,
    config,
  });
}

/** Runs `query` on the collection of `indexSource` over `transport`. */
function executeHybridQuery(
  transport: IndexTransport,
  indexSource: IndexSourceSpec,
  query: LuaCollectionQuery,
  env: LuaEnv,
  sf: LuaStackFrame,
  config: Config,
  rows: IndexRows = "lua",
): Promise<any[]> {
  return makeIndexCollection({ indexSource, transport, config, rows }).query(
    query,
    env,
    sf,
  );
}

async function createTransport(): Promise<LocalWasmTransport> {
  const store = new InMemoryPayloadStore("planner-test");
  const transport = new LocalWasmTransport(store);
  await transport.init();
  transportsToClose.push(transport);
  return transport;
}

describe("QueryPlanner", () => {
  test("test_pushdown_common_queries_zero_residual", async () => {
    const { env, sf } = makeEnv({ page: "Projects/Alpha" });
    const config = new Config();

    // 1. index.relations() + r.to == page and r.kind == "link"
    {
      const { query } = parseCollectionQuery(
        `query[[from r = src where r.to == page and r.kind == "link"]]`,
      );
      const { plan, residual } = await planSingleQuery(
        { kind: "relations" },
        query,
        env,
        sf,
        config,
      );
      expect(plan.pred).toEqual({
        kind: "and",
        preds: [
          { kind: "tag", tag: "relation" },
          { kind: "eq", field: "to", value: "Projects/Alpha" },
          { kind: "eq", field: "kind", value: "link" },
        ],
      });
      expect(residual.where).toBeUndefined();
      expect(residual.orderBy).toBeUndefined();
      expect(residual.select).toBeUndefined();
      expect(residual.limit).toBeUndefined();
      expect(residual.distinct).toBe(false);
    }

    // 2. index.tasks() + not t.done and table.includes(t.ilinks, page)
    {
      const { query } = parseCollectionQuery(
        `query[[from t = src where not t.done and table.includes(t.ilinks, page)]]`,
      );
      const { plan, residual } = await planSingleQuery(
        { kind: "root_tag", rootTag: "task" },
        query,
        env,
        sf,
        config,
      );
      expect(plan.pred).toEqual({
        kind: "and",
        preds: [
          { kind: "tag", tag: "task" },
          { kind: "falsy", field: "done" },
          { kind: "includes", field: "ilinks", value: "Projects/Alpha" },
        ],
      });
      expect(residual.where).toBeUndefined();
      expect(residual.distinct).toBe(false);
    }

    // 3. index.subPages("Projects")
    {
      const { query } = parseCollectionQuery(`query[[from p = src]]`);
      const { plan, residual } = await planSingleQuery(
        { kind: "sub_pages", page: "Projects" },
        query,
        env,
        sf,
        config,
      );
      expect(plan.pred).toEqual({
        kind: "and",
        preds: [
          { kind: "tag", tag: "page" },
          { kind: "prefix", field: "name", prefix: "Projects/" },
        ],
      });
      expect(residual.where).toBeUndefined();
    }

    // 4. index.contentPages("book")
    {
      const { query } = parseCollectionQuery(`query[[from b = src]]`);
      const { plan, residual } = await planSingleQuery(
        { kind: "content_pages", tag: "book" },
        query,
        env,
        sf,
        config,
      );
      expect(plan.pred).toEqual({
        kind: "and",
        preds: [
          { kind: "tag", tag: "book" },
          { kind: "root_tag", tag: "page" },
          {
            kind: "not",
            pred: { kind: "prefix", field: "name", prefix: "Library/" },
          },
        ],
      });
      expect(residual.where).toBeUndefined();
    }

    // 5. index.libraryPages()
    {
      const { query } = parseCollectionQuery(`query[[from p = src]]`);
      const { plan, residual } = await planSingleQuery(
        { kind: "library_pages" },
        query,
        env,
        sf,
        config,
      );
      expect(plan.pred).toEqual({
        kind: "and",
        preds: [
          { kind: "tag", tag: "page" },
          { kind: "prefix", field: "name", prefix: "Library/" },
        ],
      });
      expect(residual.where).toBeUndefined();
    }

    // 6. index.pages("issue") + unbound status == "open" order by due limit 20
    {
      const { query } = parseCollectionQuery(
        `query[[from src where status == "open" order by due limit 20]]`,
      );
      const { plan, residual } = await planSingleQuery(
        { kind: "root_tag", rootTag: "page", tag: "issue" },
        query,
        env,
        sf,
        config,
      );
      expect(plan.pred).toEqual({
        kind: "and",
        preds: [
          { kind: "tag", tag: "issue" },
          { kind: "root_tag", tag: "page" },
          { kind: "eq", field: "status", value: "open" },
        ],
      });
      expect(plan.order_by).toEqual([
        { field: "due", desc: false, nulls_first: false },
      ]);
      expect(plan.limit).toBe(20);
      expect(residual.where).toBeUndefined();
      expect(residual.orderBy).toBeUndefined();
      expect(residual.limit).toBeUndefined();
      expect(residual.distinct).toBe(false);
    }

    // 7. select { Name = p.name, Status = p.status } on index.pages("issue")
    {
      const { query } = parseCollectionQuery(
        `query[[from p = src where p.status == "open" select { Name = p.name, Status = p.status }]]`,
      );
      const { plan, residual } = await planSingleQuery(
        { kind: "root_tag", rootTag: "page", tag: "issue" },
        query,
        env,
        sf,
        config,
      );
      expect(plan.project).toEqual([
        { alias: "Name", field: "name" },
        { alias: "Status", field: "status" },
      ]);
      expect(plan.distinct).toBe(true);
      expect(residual.select).toBeUndefined();
      expect(residual.where).toBeUndefined();
      expect(residual.distinct).toBe(false);
    }
  });

  test("test_row_invariant_pre_evaluation", async () => {
    let calls = 0;
    const { env, sf } = makeEnv({
      getPage: new LuaNativeJSFunction(() => {
        calls++;
        return "Projects/Alpha";
      }),
    });
    const config = new Config();

    const { query } = parseCollectionQuery(
      `query[[from r = src where r.to == getPage()]]`,
    );
    const { plan, residual } = await planSingleQuery(
      { kind: "relations" },
      query,
      env,
      sf,
      config,
    );

    expect(calls).toBe(1);
    expect(plan.pred).toEqual({
      kind: "and",
      preds: [
        { kind: "tag", tag: "relation" },
        { kind: "eq", field: "to", value: "Projects/Alpha" },
      ],
    });
    expect(residual.where).toBeUndefined();
  });

  test("test_short_circuit_and_error_preservation", async () => {
    const transport = await createTransport();
    await seedPage(transport, "Inbox", [
      taskEntry("Inbox", "Inbox@1", { done: false, tags: ["flagged"] }), // due is missing (nil), rejected by guard
      taskEntry("Inbox", "Inbox@2", {
        done: false,
        due: "2026-03-01",
        tags: ["ok"],
      }),
      taskEntry("Inbox", "Inbox@3", {
        done: true,
        due: "2026-02-01",
        tags: ["ok"],
      }),
    ]);

    const { env, sf } = makeEnv({
      myGuard: new LuaNativeJSFunction(
        (t: any) => Array.isArray(t?.tags) && t.tags.includes("ok"),
      ),
    });
    const config = new Config();

    // (a) Residual guard followed by potentially throwing range `<`: MUST NOT hoist `<`
    {
      const { query } = parseCollectionQuery(
        `query[[from t = src where myGuard(t) and t.due < "2026-12-31"]]`,
      );
      const { plan, residual } = await planSingleQuery(
        { kind: "root_tag", rootTag: "task" },
        query,
        env,
        sf,
        config,
      );
      expect(plan.pred).toEqual({ kind: "tag", tag: "task" });
      expect(residual.where).toBeDefined();

      // Execution must NOT throw on Inbox@1 because myGuard(Inbox@1) short-circuits false!
      const rows = await executeHybridQuery(
        transport,
        { kind: "root_tag", rootTag: "task" },
        query,
        env,
        sf,
        config,
      );
      expect(rows.map((r) => r.ref).sort()).toEqual(["Inbox@2", "Inbox@3"]);
    }

    // (b) Residual guard followed by non-throwing `not t.done`: DOES push `not t.done`
    {
      const { query } = parseCollectionQuery(
        `query[[from t = src where myGuard(t) and not t.done]]`,
      );
      const { plan, residual } = await planSingleQuery(
        { kind: "root_tag", rootTag: "task" },
        query,
        env,
        sf,
        config,
      );
      expect(plan.pred).toEqual({
        kind: "and",
        preds: [
          { kind: "tag", tag: "task" },
          { kind: "falsy", field: "done" },
        ],
      });
      expect(residual.where).toBeDefined();

      const rows = await executeHybridQuery(
        transport,
        { kind: "root_tag", rootTag: "task" },
        query,
        env,
        sf,
        config,
      );
      expect(rows.map((r) => r.ref)).toEqual(["Inbox@2"]);
    }
  });

  test("a raw-rows collection pushes every field past a tag metatable and returns plain rows", async () => {
    const transport = await createTransport();
    await seedPage(transport, "Books/One", [
      pageEntry("Books/One", { tags: ["book"], rating: 5 }),
    ]);
    await seedPage(transport, "Books/Two", [
      pageEntry("Books/Two", { tags: ["book"], rating: 3 }),
    ]);
    const { env, sf } = makeEnv();
    const mt = new LuaTable();
    await mt.set("__index", new LuaTable());
    const config = new Config();
    config.set(["tags", "book", "metatable"], mt);
    const source = { kind: "tag", tag: "book" } as const;
    const { query } = parseCollectionQuery(
      `query[[from b = src where b.rating >= 4]]`,
    );

    const { plan, residual } = await planSingleQuery(
      source,
      query,
      env,
      sf,
      config,
      "raw",
    );
    expect(plan.pred).toEqual({
      kind: "and",
      preds: [
        { kind: "tag", tag: "book" },
        { kind: "range", field: "rating", min: { value: 4, inclusive: true } },
      ],
    });
    expect(residual.where).toBeUndefined();

    const rows = await executeHybridQuery(
      transport,
      source,
      query,
      env,
      sf,
      config,
      "raw",
    );
    expect(rows.map((r: any) => r.ref)).toEqual(["Books/One"]);
    expect(rows[0]).not.toBeInstanceOf(LuaTable);
  });

  test("test_metatable_and_collation_guards", async () => {
    const transport = await createTransport();
    await seedPage(transport, "Books/One", [
      pageEntry("Books/One", {
        tags: ["book"],
        rating: 5,
        status: "read",
      }),
    ]);
    await seedPage(transport, "Books/Two", [
      pageEntry("Books/Two", {
        tags: ["book"],
        rating: 3,
      }),
    ]);

    const { env, sf } = makeEnv();

    // 1. Metatable guard on "book": arbitrary fields stay residual, built-ins push, metatable attached on hydrate
    {
      const mt = new LuaTable();
      await mt.set(
        "__index",
        new LuaNativeJSFunction((_tbl: LuaTable, key: string) => {
          if (key === "computed") return "from-metatable";
          return null;
        }),
      );
      const config = new Config();
      config.set(["tags", "book", "metatable"], mt);

      const { query } = parseCollectionQuery(
        `query[[from b = src where b.ref == "Books/One" and b.rating >= 4 order by b.rating select { title = b.ref, computed = b.computed }]]`,
      );
      const { plan, residual } = await planSingleQuery(
        { kind: "tag", tag: "book" },
        query,
        env,
        sf,
        config,
      );
      // Only b.ref pushes; b.rating >= 4, orderBy, and select stay residual.
      expect(plan.pred).toEqual({
        kind: "and",
        preds: [
          { kind: "tag", tag: "book" },
          { kind: "eq", field: "ref", value: "Books/One" },
        ],
      });
      expect(plan.order_by ?? []).toEqual([]);
      expect(plan.project).toBeUndefined();
      expect(residual.where).toBeDefined();
      expect(residual.orderBy).toHaveLength(1);
      expect(residual.select).toBeDefined();

      const rows = await executeHybridQuery(
        transport,
        { kind: "tag", tag: "book" },
        query,
        env,
        sf,
        config,
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].rawGet("title")).toBe("Books/One");
      expect(rows[0].rawGet("computed")).toBe("from-metatable");
    }

    // 2. Collation guard: string order by stays residual when queryCollation.enabled is true
    {
      await seedPage(transport, "alpha", [
        pageEntry("alpha", { tags: ["note"] }),
      ]);
      await seedPage(transport, "Beta", [
        pageEntry("Beta", { tags: ["note"] }),
      ]);

      const config = new Config();
      config.set("queryCollation", { enabled: true, locale: "en" });

      const { query } = parseCollectionQuery(
        `query[[from p = src order by p.name]]`,
      );
      const { plan, residual } = await planSingleQuery(
        { kind: "tag", tag: "note" },
        query,
        env,
        sf,
        config,
      );
      expect(plan.order_by ?? []).toEqual([]);
      expect(residual.orderBy).toHaveLength(1);

      const rows = await executeHybridQuery(
        transport,
        { kind: "tag", tag: "note" },
        query,
        env,
        sf,
        config,
      );
      // Case-insensitive Intl.Collator ("en"): "alpha" comes before "Beta"
      expect(rows.map((r) => r.name)).toEqual(["alpha", "Beta"]);
    }

    // 3. SLIQ_NULL normalization preserved when select projects nil fields
    {
      const config = new Config();
      const { query } = parseCollectionQuery(
        `query[[from b = src order by b.name select { Name = b.name, Status = b.status }]]`,
      );
      const rows = await executeHybridQuery(
        transport,
        { kind: "root_tag", rootTag: "page", tag: "book" },
        query,
        env,
        sf,
        config,
      );
      expect(rows).toHaveLength(2);
      expect(rows[0]).toBeInstanceOf(LuaTable);
      expect(rows[0].rawGet("Name")).toBe("Books/One");
      expect(rows[0].rawGet("Status")).toBe("read");
      expect(rows[1].rawGet("Name")).toBe("Books/Two");
      expect(rows[1].rawGet("Status")).toBe(SLIQ_NULL);
    }
  });

  test("test_error_bailout_and_overflow_residual_execution", async () => {
    const transport = await createTransport();
    const long150ByteStr = "s".repeat(150);
    const shortStr = "short";

    await seedPage(transport, "Notes", [
      pageEntry("Notes", { summary: long150ByteStr, tags: ["doc"] }),
      taskEntry("Notes", "Notes@1", { done: false, due: "2026-06-01" }),
      taskEntry("Notes", "Notes@2", { done: false }), // missing due (nil)
    ]);
    await seedPage(transport, "Other", [
      pageEntry("Other", { summary: shortStr, tags: ["doc"] }),
    ]);

    const { env, sf } = makeEnv();
    const config = new Config();

    // (a) Unguarded `t.due < "2026-12-31"` with a nil `due` -> throws exact LuaRuntimeError
    {
      const { query } = parseCollectionQuery(
        `query[[from t = src where t.due < "2026-12-31"]]`,
      );
      await expect(
        executeHybridQuery(
          transport,
          { kind: "root_tag", rootTag: "task" },
          query,
          env,
          sf,
          config,
        ),
      ).rejects.toThrowError(LuaRuntimeError);
    }

    // (b) `where p.summary == long150ByteStr` -> exact match via overflow_candidates verification
    {
      env.setLocal("targetSummary", long150ByteStr);
      const { query } = parseCollectionQuery(
        `query[[from p = src where p.summary == targetSummary]]`,
      );
      const rows = await executeHybridQuery(
        transport,
        { kind: "tag", tag: "doc" },
        query,
        env,
        sf,
        config,
      );
      expect(rows.map((r) => r.name)).toEqual(["Notes"]);
    }

    // (c) `order by p.summary` with an overflow doc -> bails out cleanly to hydration & exact sorted order
    {
      const { query } = parseCollectionQuery(
        `query[[from p = src order by p.summary desc]]`,
      );
      const rows = await executeHybridQuery(
        transport,
        { kind: "tag", tag: "doc" },
        query,
        env,
        sf,
        config,
      );
      // "ssss..." > "short"
      expect(rows.map((r) => r.name)).toEqual(["Notes", "Other"]);
    }
  });

  test("test_multi_source_index_join_in_eval", async () => {
    const transport = await createTransport();
    await seedPage(transport, "Projects/Active", [
      pageEntry("Projects/Active", {
        tags: ["project"],
        status: "active",
      }),
    ]);
    await seedPage(transport, "Projects/Paused", [
      pageEntry("Projects/Paused", {
        tags: ["project"],
        status: "paused",
      }),
    ]);
    await seedPage(transport, "Today", [
      taskEntry("Today", "Today@1", {
        done: false,
        ilinks: ["Projects/Active"],
      }),
      taskEntry("Today", "Today@2", {
        done: true,
        ilinks: ["Projects/Active"],
      }),
      taskEntry("Today", "Today@3", {
        done: false,
        ilinks: ["Projects/Paused"],
      }),
    ]);

    const executedPlans: QueryPlan[] = [];
    const spyTransport: IndexTransport = {
      pushdown: true,
      init: () => transport.init(),
      close: () => transport.close(),
      isAvailable: () => transport.isAvailable(),
      hasFullIndexCompleted: () => transport.hasFullIndexCompleted(),
      markFullIndexComplete: () => transport.markFullIndexComplete(),
      markFullIndexIncomplete: () => transport.markFullIndexIncomplete(),
      markReindexInProgress: () => transport.markReindexInProgress(),
      isReindexInProgress: () => transport.isReindexInProgress(),
      upsertPageObjects: (p, e) => transport.upsertPageObjects(p, e),
      clearPage: (p) => transport.clearPage(p),
      deleteObject: (p, t, r) => transport.deleteObject(p, t, r),
      getByRef: (p, t, r) => transport.getByRef(p, t, r),
      execute: (plan) => {
        executedPlans.push(plan);
        return transport.execute(plan);
      },
      hydrateLocators: (locs) => transport.hydrateLocators(locs),
      clearAll: () => transport.clearAll(),
      countTag: (tag) => transport.countTag(tag),
      tagNames: () => transport.tagNames(),
      onChanged: (l) => transport.onChanged(l),
      getReindexLockName: () => transport.getReindexLockName(),
      catchUp: () => transport.catchUp(),
    };

    const taskQuerySpy = vi.fn(() => {
      throw new Error(
        "evalCrossJoinSources fallback should not call collection.query()",
      );
    });
    const pageQuerySpy = vi.fn(() => {
      throw new Error(
        "evalCrossJoinSources fallback should not call collection.query()",
      );
    });

    // Real collections (so they take the join) whose own `query` must not run
    const tasksCollection: IndexQueryCollection = {
      ...makeIndexCollection({
        indexSource: { kind: "root_tag", rootTag: "task" },
        transport: spyTransport,
        config: new Config(),
        rows: "lua",
      }),
      query: taskQuerySpy,
    };
    const pagesCollection = (tag?: string): IndexQueryCollection => ({
      ...makeIndexCollection({
        indexSource: { kind: "root_tag", rootTag: "page", tag },
        transport: spyTransport,
        config: new Config(),
        rows: "lua",
      }),
      query: pageQuerySpy,
    });

    const indexTable = new LuaTable({
      tasks: new LuaNativeJSFunction(() => tasksCollection),
      pages: new LuaNativeJSFunction((tag?: string) => pagesCollection(tag)),
    });

    const { env, sf } = makeEnv({ index: indexTable });
    const expr = parseExpressionString(
      `query[[from t = index.tasks(), p = index.pages("project") where not t.done and p.status == "active" and table.includes(t.ilinks, p.name) select { task = t.ref, project = p.name }]]`,
    );
    const result = await evalExpression(expr, env, sf);
    const jsResult = luaValueToJS(result, sf);

    expect(jsResult).toEqual([{ task: "Today@1", project: "Projects/Active" }]);
    expect(taskQuerySpy).not.toHaveBeenCalled();
    expect(pageQuerySpy).not.toHaveBeenCalled();
    expect(executedPlans.some((p) => p.kind === "join")).toBe(true);
    const joinPlan = executedPlans.find((p) => p.kind === "join")!;
    expect(joinPlan.edges).toEqual([
      {
        left_source: 0,
        left_field: "ilinks",
        right_source: 1,
        right_field: "name",
        mode: "left_includes_right",
      },
    ]);
  });
});

describe("QueryPlanner edge cases", () => {
  test("test_payload_only_depth_and_method_syntax", async () => {
    const { env, sf } = makeEnv();
    const config = new Config();

    // Method syntax `p.name:startsWith("Projects/")` pushes down
    {
      const { query } = parseCollectionQuery(
        `query[[from p = src where p.name:startsWith("Projects/")]]`,
      );
      const { plan, residual } = await planSingleQuery(
        { kind: "root_tag", rootTag: "page" },
        query,
        env,
        sf,
        config,
      );
      expect(plan.pred).toEqual({
        kind: "and",
        preds: [
          { kind: "tag", tag: "page" },
          { kind: "prefix", field: "name", prefix: "Projects/" },
        ],
      });
      expect(residual.where).toBeUndefined();
    }

    // Payload-only fields, prose fields on tasks/tags, depth >= 4, and numeric index stay residual
    for (const q of [
      `query[[from p = src where p.body == "hello"]]`,
      `query[[from p = src where p.content == "hello"]]`,
      `query[[from p = src where p.pageDecoration.prefix == "x"]]`,
      `query[[from p = src where p.a.b.c.d == 1]]`,
      `query[[from p = src where p.tags[1] == "work"]]`,
    ]) {
      const { query } = parseCollectionQuery(q);
      const { plan, residual } = await planSingleQuery(
        { kind: "root_tag", rootTag: "page" },
        query,
        env,
        sf,
        config,
      );
      expect(plan.pred).toEqual({ kind: "tag", tag: "page" });
      expect(residual.where).toBeDefined();
    }

    // Depth 3 nested path pushes down
    {
      const { query } = parseCollectionQuery(
        `query[[from p = src where p.a.b.c == 42]]`,
      );
      const { plan, residual } = await planSingleQuery(
        { kind: "root_tag", rootTag: "page" },
        query,
        env,
        sf,
        config,
      );
      expect(plan.pred).toEqual({
        kind: "and",
        preds: [
          { kind: "tag", tag: "page" },
          { kind: "eq", field: "a.b.c", value: 42 },
        ],
      });
      expect(residual.where).toBeUndefined();
    }

    // `t.name` on tasks and arbitrary tag collections stays payload-only residual
    {
      const { query } = parseCollectionQuery(
        `query[[from t = src where t.name == "Call"]]`,
      );
      const rTask = await planSingleQuery(
        { kind: "root_tag", rootTag: "task" },
        query,
        env,
        sf,
        config,
      );
      expect(rTask.residual.where).toBeDefined();

      const rTag = await planSingleQuery(
        { kind: "tag", tag: "book" },
        query,
        env,
        sf,
        config,
      );
      expect(rTag.residual.where).toBeDefined();
    }

    // Shadowed `table` prevents table.includes pushdown
    {
      const shadowed = makeEnv({ table: new LuaTable() });
      const { query } = parseCollectionQuery(
        `query[[from t = src where table.includes(t.ilinks, "A")]]`,
      );
      const { plan, residual } = await planSingleQuery(
        { kind: "root_tag", rootTag: "task" },
        query,
        shadowed.env,
        shadowed.sf,
        config,
      );
      expect(plan.pred).toEqual({ kind: "tag", tag: "task" });
      expect(residual.where).toBeDefined();
    }

    // OrderBy `using` comparator keeps sort residual (and select after orderBy stays residual)
    {
      const { query } = parseCollectionQuery(
        `query[[from p = src order by p.name using myCmp select { name = p.name }]]`,
      );
      const { plan, residual } = await planSingleQuery(
        { kind: "root_tag", rootTag: "page" },
        query,
        env,
        sf,
        config,
      );
      expect(plan.order_by).toBeUndefined();
      expect(plan.project).toBeUndefined();
      expect(residual.orderBy).toHaveLength(1);
      expect(residual.select).toBeDefined();
    }
  });

  test("test_chunked_locator_streaming_limit", async () => {
    const transport = await createTransport();
    const batch: IndexEntry[] = [];
    for (let i = 0; i < 650; i++) {
      batch.push(
        taskEntry("Bulk", `Bulk@${i}`, {
          done: false,
          num: i,
        }),
      );
    }
    await seedPage(transport, "Bulk", batch);

    const hydratedCounts: number[] = [];
    const countingTransport: IndexTransport = {
      ...transport,
      init: () => transport.init(),
      close: () => transport.close(),
      isAvailable: () => transport.isAvailable(),
      hasFullIndexCompleted: () => transport.hasFullIndexCompleted(),
      markFullIndexComplete: () => transport.markFullIndexComplete(),
      markFullIndexIncomplete: () => transport.markFullIndexIncomplete(),
      markReindexInProgress: () => transport.markReindexInProgress(),
      isReindexInProgress: () => transport.isReindexInProgress(),
      upsertPageObjects: (p, e) => transport.upsertPageObjects(p, e),
      clearPage: (p) => transport.clearPage(p),
      deleteObject: (p, t, r) => transport.deleteObject(p, t, r),
      getByRef: (p, t, r) => transport.getByRef(p, t, r),
      execute: (plan) => transport.execute(plan),
      hydrateLocators: (locs) => {
        hydratedCounts.push(locs.length);
        return transport.hydrateLocators(locs);
      },
      clearAll: () => transport.clearAll(),
      countTag: (tag) => transport.countTag(tag),
      tagNames: () => transport.tagNames(),
      onChanged: (l) => transport.onChanged(l),
      getReindexLockName: () => transport.getReindexLockName(),
      catchUp: () => transport.catchUp(),
    };

    const { env, sf } = makeEnv({
      mod100: new LuaNativeJSFunction((n: number) => n % 100 === 0),
    });
    const config = new Config();

    // Matches at 0, 100, 200 -> 3 hits found in first 500-doc chunk, stops without reading chunk 2
    const qEarly = parseCollectionQuery(
      `query[[from t = src where mod100(t.num) limit 3]]`,
    ).query;
    const earlyRows = await executeHybridQuery(
      countingTransport,
      { kind: "root_tag", rootTag: "task" },
      qEarly,
      env,
      sf,
      config,
    );
    expect(earlyRows.map((r) => r.num)).toEqual([0, 100, 200]);
    expect(hydratedCounts).toEqual([500]);

    // Match beyond 500 -> streams chunk 2 (150 docs) cleanly
    hydratedCounts.length = 0;
    env.setLocal("ge550", new LuaNativeJSFunction((n: number) => n >= 550));
    const qLate = parseCollectionQuery(
      `query[[from t = src where ge550(t.num) limit 2 offset 1]]`,
    ).query;
    const lateRows = await executeHybridQuery(
      countingTransport,
      { kind: "root_tag", rootTag: "task" },
      qLate,
      env,
      sf,
      config,
    );
    expect(lateRows.map((r) => r.num)).toEqual([551, 552]);
    expect(hydratedCounts).toEqual([500, 150]);
  });

  test("test_group_by_aggregates_and_having", async () => {
    const transport = await createTransport();
    await seedPage(transport, "Items", [
      pageEntry("Items", {
        tags: ["ticket"],
        kind: "bug",
        status: "open",
        points: 5,
      }),
      taskEntry("Items", "Items@1", {
        tags: ["ticket"],
        kind: "bug",
        status: "open",
        points: 10,
      }),
      taskEntry("Items", "Items@2", {
        tags: ["ticket"],
        kind: "bug",
        status: "closed",
        points: 3,
      }),
      taskEntry("Items", "Items@3", {
        tags: ["ticket"],
        kind: "feat",
        points: 7,
      }), // missing status -> nil
    ]);

    const { env, sf } = makeEnv();
    const config = new Config();

    // Group by with having + sum/count + order by aggregate desc + SLIQ_NULL key
    {
      const { query } = parseCollectionQuery(
        `query[[from i = src group by i.status having count() >= 1 select { status = key, n = count(), pts = sum(i.points) } order by pts desc]]`,
      );
      const { plan, residual } = await planSingleQuery(
        { kind: "tag", tag: "ticket" },
        query,
        env,
        sf,
        config,
      );
      expect(plan.group_by).toEqual(["status"]);
      expect(residual.isEmpty).toBe(true);

      const rows = await executeHybridQuery(
        transport,
        { kind: "tag", tag: "ticket" },
        query,
        env,
        sf,
        config,
      );
      expect(rows.map((r) => luaValueToJS(r, sf))).toEqual([
        { status: "open", n: 2, pts: 15 },
        { status: null, n: 1, pts: 7 },
        { status: "closed", n: 1, pts: 3 },
      ]);
      expect(rows[1].rawGet("status")).toBe(SLIQ_NULL);
    }

    // Implicit single group scalar aggregate `select count()` (matching & 0-match)
    {
      const { query } = parseCollectionQuery(
        `query[[from i = src select count()]]`,
      );
      const rows = await executeHybridQuery(
        transport,
        { kind: "tag", tag: "ticket" },
        query,
        env,
        sf,
        config,
      );
      expect(rows).toEqual([4]);

      const { query: emptyQ } = parseCollectionQuery(
        `query[[from i = src where i.kind == "none" select count()]]`,
      );
      const emptyRows = await executeHybridQuery(
        transport,
        { kind: "tag", tag: "ticket" },
        emptyQ,
        env,
        sf,
        config,
      );
      expect(emptyRows).toEqual([]);
    }

    // Multi-key groupBy returns mixed array + named `key` LuaTable parity
    {
      const { query } = parseCollectionQuery(
        `query[[from i = src group by i.kind, i.status select { k = key, n = count() }]]`,
      );
      const rows = await executeHybridQuery(
        transport,
        { kind: "tag", tag: "ticket" },
        query,
        env,
        sf,
        config,
      );
      const bugOpen = rows.find(
        (r) => r.rawGet("k").rawGet("status") === "open",
      );
      expect(bugOpen).toBeDefined();
      expect(bugOpen.rawGet("k").rawGet(1)).toBe("bug");
      expect(bugOpen.rawGet("k").rawGet(2)).toBe("open");
      expect(bugOpen.rawGet("n")).toBe(2);
    }
  });

  test("test_virtual_collections_links_data_tag_records", async () => {
    const transport = await createTransport();
    await seedPage(transport, "Source", [
      relationEntry("Source", "Source@1", {
        kind: "link",
        to: "TargetPage",
        toTag: "page",
        range: [4, 18],
        snippet: "[[TargetPage]]",
      }),
      relationEntry("Source", "Source@2", {
        kind: "co-mention",
        to: "TargetPage",
        toTag: "page",
        range: [20, 30],
      }),
      {
        object: {
          ref: "Source@contact",
          tag: "tag",
          name: "contact",
          parent: "data",
          itags: ["tag"],
        },
        indexed_tags: ["tag"],
      },
      {
        object: {
          ref: "Source@100",
          tag: "contact",
          page: "Source",
          name: "Sam",
          tags: ["vip"],
          itags: ["contact", "data", "vip"],
        },
        indexed_tags: ["contact", "data", "vip"],
      },
      // Task tagged #tag should be excluded by tagRecords(), matching ObjectIndex
      taskEntry("Source", "Source@3", { tags: ["tag"] }),
    ]);

    const { env, sf } = makeEnv();
    const config = new Config();

    // `links` virtual view via relationToLink excludes co-mention
    const links = await executeHybridQuery(
      transport,
      { kind: "links" },
      parseCollectionQuery(
        `query[[from l = src where l.toPage == "TargetPage"]]`,
      ).query,
      env,
      sf,
      config,
    );
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({
      tag: "link",
      type: "page",
      toPage: "TargetPage",
      pos: 4,
    });

    // `tag_records` only includes rootTag == "tag"
    const tagRecs = await executeHybridQuery(
      transport,
      { kind: "tag_records" },
      parseCollectionQuery(`query[[from t = src]]`).query,
      env,
      sf,
      config,
    );
    expect(tagRecs.map((t) => t.name)).toEqual(["contact"]);

    // `data` without tag discovers custom `parent: "data"` root tags
    const dataRows = await executeHybridQuery(
      transport,
      { kind: "data" },
      parseCollectionQuery(`query[[from d = src where d.name == "Sam"]]`).query,
      env,
      sf,
      config,
    );
    expect(dataRows.map((d) => d.ref)).toEqual(["Source@100"]);
  });

  test("test_multi_source_join_edge_cases_in_eval", async () => {
    const transport = await createTransport();
    const long150A = "z".repeat(150);
    const long150B = "a".repeat(150);

    await seedPage(transport, "ProjA", [
      pageEntry("ProjA", {
        tags: ["project"],
        status: "active",
        summary: long150A,
      }),
    ]);
    await seedPage(transport, "ProjB", [
      pageEntry("ProjB", {
        tags: ["project"],
        status: "active",
        summary: long150B,
      }),
    ]);
    await seedPage(transport, "Tasks", [
      taskEntry("Tasks", "Tasks@1", {
        done: false,
        due: "2026-04-01",
        ilinks: ["ProjA"],
      }),
      taskEntry("Tasks", "Tasks@2", {
        done: false,
        // due omitted (nil)
        ilinks: ["ProjB"],
      }),
      taskEntry("Tasks", "Tasks@3", {
        done: false,
        // due omitted (nil), does not link any project
        ilinks: [],
      }),
    ]);

    const taskCol: IndexQueryCollection = {
      ...makeIndexCollection({
        indexSource: { kind: "root_tag", rootTag: "task" },
        transport,
        config: new Config(),
        rows: "lua",
      }),
      query: async () => [
        {
          ref: "Tasks@1",
          tag: "task",
          done: false,
          due: "2026-04-01",
          ilinks: ["ProjA"],
        },
      ],
    };
    const projCol: IndexQueryCollection = {
      ...makeIndexCollection({
        indexSource: { kind: "root_tag", rootTag: "page", tag: "project" },
        transport,
        config: new Config(),
        rows: "lua",
      }),
      query: async () => [
        {
          ref: "ProjA",
          tag: "page",
          name: "ProjA",
          status: "active",
          summary: long150A,
        },
      ],
    };

    let taskFactoryCalls = 0;
    const indexTbl = new LuaTable({
      tasks: new LuaNativeJSFunction(() => {
        taskFactoryCalls++;
        return taskCol;
      }),
      projects: new LuaNativeJSFunction(() => projCol),
    });

    const { env, sf } = makeEnv({ index: indexTbl });

    // 1. Pure Cartesian without join edges falls back once without double-evaluating `index.tasks()`
    {
      taskFactoryCalls = 0;
      const res = await evalExpression(
        parseExpressionString(
          `query[[from t = index.tasks(), p = index.projects()]]`,
        ),
        env,
        sf,
      );
      expect(taskFactoryCalls).toBe(1);
      expect(luaValueToJS(res, sf)).toHaveLength(1);
    }

    // 2. Join with overflow `order by p.summary` handles OverflowBailout without Cartesian fallback
    {
      const res = await evalExpression(
        parseExpressionString(
          `query[[from t = index.tasks(), p = index.projects() where table.includes(t.ilinks, p.name) order by p.summary asc select { task = t.ref, project = p.name }]]`,
        ),
        env,
        sf,
      );
      expect(luaValueToJS(res, sf)).toEqual([
        { task: "Tasks@2", project: "ProjB" },
        { task: "Tasks@1", project: "ProjA" },
      ]);
    }

    // 3. Throwing single-source predicate `<` stays residual on join -> throws LuaRuntimeError on matched nil `due`
    await expect(
      evalExpression(
        parseExpressionString(
          `query[[from t = index.tasks(), p = index.projects() where table.includes(t.ilinks, p.name) and t.due < "2026-12-31"]]`,
        ),
        env,
        sf,
      ),
    ).rejects.toThrowError(LuaRuntimeError);
  });
});

describe("QueryPlanner review fixes", () => {
  test("1. left_prefix_right join keeps non-provable string fields residual to preserve nil LuaRuntimeError", async () => {
    const transport = await createTransport();
    await seedPage(transport, "Projects/Alpha", [
      pageEntry("Projects/Alpha", {
        tags: ["project"],
        prefix: "Al",
      }),
    ]);
    await seedPage(transport, "Projects/Alpha/Work", [
      taskEntry("Projects/Alpha/Work", "Projects/Alpha/Work@1", {
        title: "Alpha item",
        ilinks: ["Projects/Alpha"],
      }),
      taskEntry("Projects/Alpha/Work", "Projects/Alpha/Work@2", {
        // title omitted (nil)
        ilinks: ["Projects/Alpha"],
      }),
    ]);

    const taskCol = makeIndexCollection({
      indexSource: { kind: "root_tag", rootTag: "task" },
      transport,
      config: new Config(),
      rows: "lua",
    });
    const projCol = makeIndexCollection({
      indexSource: { kind: "root_tag", rootTag: "page", tag: "project" },
      transport,
      config: new Config(),
      rows: "lua",
    });

    const executedPlans: QueryPlan[] = [];
    const spyTransport: IndexTransport = {
      ...transport,
      init: () => transport.init(),
      close: () => transport.close(),
      isAvailable: () => transport.isAvailable(),
      hasFullIndexCompleted: () => transport.hasFullIndexCompleted(),
      markFullIndexComplete: () => transport.markFullIndexComplete(),
      markFullIndexIncomplete: () => transport.markFullIndexIncomplete(),
      markReindexInProgress: () => transport.markReindexInProgress(),
      isReindexInProgress: () => transport.isReindexInProgress(),
      upsertPageObjects: (p, e) => transport.upsertPageObjects(p, e),
      clearPage: (p) => transport.clearPage(p),
      deleteObject: (p, t, r) => transport.deleteObject(p, t, r),
      getByRef: (p, t, r) => transport.getByRef(p, t, r),
      execute: (plan) => {
        executedPlans.push(plan);
        return transport.execute(plan);
      },
      hydrateLocators: (locs) => transport.hydrateLocators(locs),
      clearAll: () => transport.clearAll(),
      countTag: (tag) => transport.countTag(tag),
      tagNames: () => transport.tagNames(),
      onChanged: (l) => transport.onChanged(l),
      getReindexLockName: () => transport.getReindexLockName(),
      catchUp: () => transport.catchUp(),
    };

    const spyTasks: IndexQueryCollection = {
      ...taskCol,
      transport: spyTransport,
    };
    const spyProjs: IndexQueryCollection = {
      ...projCol,
      transport: spyTransport,
    };
    const indexTbl = new LuaTable({
      tasks: new LuaNativeJSFunction(() => spyTasks),
      projects: new LuaNativeJSFunction(() => spyProjs),
    });
    const { env, sf } = makeEnv({ index: indexTbl });

    // (a) Unpushable startsWith on arbitrary fields falls back / stays residual -> throws on nil `title`
    await expect(
      evalExpression(
        parseExpressionString(
          `query[[from t = index.tasks(), p = index.projects() where table.includes(t.ilinks, p.name) and string.startsWith(t.title, p.prefix)]]`,
        ),
        env,
        sf,
      ),
    ).rejects.toThrowError(LuaRuntimeError);

    const joinPlanA = executedPlans.find((p) => p.kind === "join")!;
    expect(joinPlanA.edges).toEqual([
      {
        left_source: 0,
        left_field: "ilinks",
        right_source: 1,
        right_field: "name",
        mode: "left_includes_right",
      },
    ]);

    // (b) Standalone startsWith on arbitrary fields throws rather than returning [] cleanly
    await expect(
      evalExpression(
        parseExpressionString(
          `query[[from t = index.tasks(), p = index.projects() where string.startsWith(t.title, p.prefix)]]`,
        ),
        env,
        sf,
      ),
    ).rejects.toThrowError(LuaRuntimeError);

    // (c) Provably string-typed `t.page:startsWith(p.name)` DOES push `left_prefix_right`
    executedPlans.length = 0;
    const prefixRes = await evalExpression(
      parseExpressionString(
        `query[[from t = index.tasks(), p = index.projects() where t.page:startsWith(p.name) select { ref = t.ref }]]`,
      ),
      env,
      sf,
    );
    expect(luaValueToJS(prefixRes, sf)).toEqual([
      { ref: "Projects/Alpha/Work@1" },
      { ref: "Projects/Alpha/Work@2" },
    ]);
    const joinPlanC = executedPlans.find((p) => p.kind === "join")!;
    expect(joinPlanC.edges).toEqual([
      {
        left_source: 0,
        left_field: "page",
        right_source: 1,
        right_field: "name",
        mode: "left_prefix_right",
      },
    ]);
  });

  test("2. multi-key group by with scalar `select key` preserves array indices and named keys", async () => {
    const transport = await createTransport();
    await seedPage(transport, "Items", [
      taskEntry("Items", "Items@1", {
        tags: ["ticket"],
        kind: "bug",
        status: "open",
      }),
      taskEntry("Items", "Items@2", {
        tags: ["ticket"],
        kind: "feat",
        status: "closed",
      }),
    ]);

    const { env, sf } = makeEnv();
    const config = new Config();

    const { query } = parseCollectionQuery(
      `query[[from i = src group by i.kind, i.status select key]]`,
    );
    const rows = await executeHybridQuery(
      transport,
      { kind: "tag", tag: "ticket" },
      query,
      env,
      sf,
      config,
    );
    expect(rows).toHaveLength(2);
    const bugRow = rows.find((r) => r.rawGet("kind") === "bug");
    expect(bugRow).toBeInstanceOf(LuaTable);
    expect(bugRow.rawGet(1)).toBe("bug");
    expect(bugRow.rawGet(2)).toBe("open");
    expect(bugRow.rawGet("kind")).toBe("bug");
    expect(bugRow.rawGet("status")).toBe("open");
  });

  test("3. METATABLE_SAFE_FIELDS excludes `page`/`tags`, while `.page` pushes cleanly everywhere without metatable", async () => {
    const transport = await createTransport();
    await seedPage(transport, "Books/One", [
      pageEntry("Books/One", { tags: ["book"] }), // omits `.page`
      // Untagged root_tag "book" object omitting both `.page` and `.tags` so `__index` runs
      {
        object: {
          ref: "Books/One@0",
          tag: "book",
          name: "Untagged Book",
          itags: ["book"],
        },
        indexed_tags: ["book"],
      },
    ]);

    const { env, sf } = makeEnv();

    // (a) With metatable: `.page` and `.tags` stay residual so `__index` runs; `.ref`/`.tag` push
    {
      const mt = new LuaTable();
      await mt.set(
        "__index",
        new LuaNativeJSFunction((_tbl: LuaTable, key: string) => {
          if (key === "page") return "virtual-page";
          if (key === "tags") return new LuaTable(["book", "virtual-tag"]);
          return null;
        }),
      );
      const config = new Config();
      config.set(["tags", "book", "metatable"], mt);

      const { query } = parseCollectionQuery(
        `query[[from b = src where b.ref == "Books/One@0" and b.tag == "book" and b.page == "virtual-page" and table.includes(b.tags, "virtual-tag") select { ref = b.ref, pg = b.page }]]`,
      );
      const { plan, residual } = await planSingleQuery(
        { kind: "tag", tag: "book" },
        query,
        env,
        sf,
        config,
      );
      expect(plan.pred).toEqual({
        kind: "and",
        preds: [
          { kind: "tag", tag: "book" },
          { kind: "eq", field: "ref", value: "Books/One@0" },
          { kind: "eq", field: "tag", value: "book" },
        ],
      });
      expect(residual.where).toBeDefined();

      const rows = await executeHybridQuery(
        transport,
        { kind: "tag", tag: "book" },
        query,
        env,
        sf,
        config,
      );
      expect(rows.map((r) => luaValueToJS(r, sf))).toEqual([
        { ref: "Books/One@0", pg: "virtual-page" },
      ]);
    }

    // (b) Without metatable on `index.pages()` / `index.tag()`: `.page == nil` pushes cleanly into Rust
    // via `page_field_absent` and still returns `[{ name: "Books/One" }]`.
    {
      const config = new Config();
      const { query } = parseCollectionQuery(
        `query[[from p = src where p.page == nil select { name = p.name }]]`,
      );
      const { plan, residual } = await planSingleQuery(
        { kind: "root_tag", rootTag: "page" },
        query,
        env,
        sf,
        config,
      );
      expect(plan.pred).toEqual({
        kind: "and",
        preds: [
          { kind: "tag", tag: "page" },
          { kind: "eq", field: "page", value: null },
        ],
      });
      expect(plan.project).toEqual([{ alias: "name", field: "name" }]);
      expect(residual.where).toBeUndefined();
      expect(residual.isEmpty).toBe(true);

      const rows = await executeHybridQuery(
        transport,
        { kind: "root_tag", rootTag: "page" },
        query,
        env,
        sf,
        config,
      );
      expect(rows.map((r) => luaValueToJS(r, sf))).toEqual([
        { name: "Books/One" },
      ]);

      // Conversely, `p.page == "Books/One"` pushes and returns [] when `.page` is absent.
      const eqQuery = parseCollectionQuery(
        `query[[from p = src where p.page == "Books/One" select { name = p.name }]]`,
      ).query;
      const eqPlanned = await planSingleQuery(
        { kind: "root_tag", rootTag: "page" },
        eqQuery,
        env,
        sf,
        config,
      );
      expect(eqPlanned.residual.isEmpty).toBe(true);
      const eqRows = await executeHybridQuery(
        transport,
        { kind: "root_tag", rootTag: "page" },
        eqQuery,
        env,
        sf,
        config,
      );
      expect(eqRows).toEqual([]);
    }
  });

  test("4. `links` keeps limit/offset residual so pre-limit filtering never drops valid rows", async () => {
    const transport = await createTransport();
    await seedPage(transport, "Source", [
      // Malformed relation (no range) drops in `relationToLink`
      relationEntry("Source", "Source@bad", {
        kind: "link",
        to: "Broken",
        toTag: "page",
        range: undefined,
      }),
      relationEntry("Source", "Source@good", {
        kind: "link",
        to: "ValidTarget",
        toTag: "page",
        range: [10, 25],
      }),
      pageEntry("P1", { tags: ["custom"], keep: false }),
      pageEntry("P2", { tags: ["custom"], keep: false }),
      pageEntry("P3", { tags: ["custom"], keep: true }),
    ]);

    const { env, sf } = makeEnv();
    const config = new Config();

    // (a) `links` with `limit 1` must skip dropped malformed relations before slicing
    {
      const q = parseCollectionQuery(`query[[from l = src limit 1]]`).query;
      const { plan, residual } = await planSingleQuery(
        { kind: "links" },
        q,
        env,
        sf,
        config,
      );
      expect(plan.limit).toBeUndefined();
      expect(residual.limit).toBe(1);

      const rows = await executeHybridQuery(
        transport,
        { kind: "links" },
        q,
        env,
        sf,
        config,
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].toPage).toBe("ValidTarget");
    }
  });

  test("5. grouped `order by i.<field>` / `key.<field>` shadowed by `select` alias stays faithful to Space Lua scoping", async () => {
    const transport = await createTransport();
    await seedPage(transport, "Tasks", [
      taskEntry("Tasks", "Tasks@1", {
        tags: ["grp"],
        kind: "bug",
        status: "s1",
        pts: 10,
      }),
      taskEntry("Tasks", "Tasks@2", {
        tags: ["grp"],
        kind: "bug",
        status: "s1",
        pts: 10,
      }),
      taskEntry("Tasks", "Tasks@3", {
        tags: ["grp"],
        kind: "bug",
        status: "s1",
        pts: 10,
      }),
      taskEntry("Tasks", "Tasks@4", {
        tags: ["grp"],
        kind: "chore",
        status: "s2",
        pts: 5,
      }),
      taskEntry("Tasks", "Tasks@5", {
        tags: ["grp"],
        kind: "feat",
        status: "s3",
        pts: 1,
      }),
      taskEntry("Tasks", "Tasks@6", {
        tags: ["grp"],
        kind: "feat",
        status: "s3",
        pts: 1,
      }),
    ]);

    const { env, sf } = makeEnv();
    const config = new Config();

    // `select` shadows `kind` with `count()`: `order by i.kind asc` must sort alphabetically
    // ("bug"=3, "chore"=1, "feat"=2), NOT numerically by count (1, 2, 3)!
    {
      const { query } = parseCollectionQuery(
        `query[[from i = src group by i.kind select { kind = count(), pts = sum(i.pts) } order by i.kind asc]]`,
      );
      const { plan, residual } = await planSingleQuery(
        { kind: "tag", tag: "grp" },
        query,
        env,
        sf,
        config,
      );
      expect(plan.group_by).toBeUndefined();
      expect(residual.groupBy).toBeDefined();

      const rows = await executeHybridQuery(
        transport,
        { kind: "tag", tag: "grp" },
        query,
        env,
        sf,
        config,
      );
      expect(rows.map((r) => luaValueToJS(r, sf))).toEqual([
        { kind: 3, pts: 30 },
        { kind: 1, pts: 5 },
        { kind: 2, pts: 2 },
      ]);
    }

    // Multi-key `order by key.kind desc` shadowed by `select { kind = count(), s = key.status }`
    {
      const qMulti = parseCollectionQuery(
        `query[[from i = src group by i.kind, i.status select { kind = count(), s = key.status } order by key.kind desc]]`,
      ).query;
      const { plan } = await planSingleQuery(
        { kind: "tag", tag: "grp" },
        qMulti,
        env,
        sf,
        config,
      );
      expect(plan.group_by).toBeUndefined();

      const rows = await executeHybridQuery(
        transport,
        { kind: "tag", tag: "grp" },
        qMulti,
        env,
        sf,
        config,
      );
      // Reverse alphabetical on key.kind: "feat" (2), "chore" (1), "bug" (3)
      expect(rows.map((r) => luaValueToJS(r, sf))).toEqual([
        { kind: 2, s: "s3" },
        { kind: 1, s: "s2" },
        { kind: 3, s: "s1" },
      ]);
    }
  });

  test("6. `relation.snippet` and `relation.range` stay residual on `index.relations()` and hydrate from payload", async () => {
    const transport = await createTransport();
    await seedPage(transport, "Notes/A", [
      relationEntry("Notes/A", "Notes/A@10", {
        kind: "link",
        to: "Target",
        toTag: "page",
        range: [10, 22],
        snippet: "See [[Target]]",
        pageLastModified: "2026-06-01T00:00:00Z",
      }),
      relationEntry("Notes/A", "Notes/A@50", {
        kind: "link",
        to: "Other",
        toTag: "page",
        range: [50, 61],
        snippet: "See [[Other]]",
        pageLastModified: "2026-06-02T00:00:00Z",
      }),
    ]);

    const { env, sf } = makeEnv();
    const config = new Config();

    const { query } = parseCollectionQuery(
      `query[[from r = src where r.to == "Target" and r.snippet == "See [[Target]]" select { to = r.to, snippet = r.snippet, range = r.range }]]`,
    );
    const { plan, residual } = await planSingleQuery(
      { kind: "relations" },
      query,
      env,
      sf,
      config,
    );
    // `r.to == "Target"` pushes down; `r.snippet` and `r.range` stay residual.
    expect(plan.pred).toEqual({
      kind: "and",
      preds: [
        { kind: "tag", tag: "relation" },
        { kind: "eq", field: "to", value: "Target" },
      ],
    });
    expect(plan.project).toBeUndefined();
    expect(residual.where).toBeDefined();
    expect(residual.select).toBeDefined();

    const rows = await executeHybridQuery(
      transport,
      { kind: "relations" },
      query,
      env,
      sf,
      config,
    );
    expect(rows.map((r) => luaValueToJS(r, sf))).toEqual([
      { to: "Target", snippet: "See [[Target]]", range: [10, 22] },
    ]);

    // `pageLastModified` on relations pushes down for sorting cleanly.
    const sortedQuery = parseCollectionQuery(
      `query[[from r = src order by r.pageLastModified desc select { to = r.to, snippet = r.snippet }]]`,
    ).query;
    const sortedPlan = await planSingleQuery(
      { kind: "relations" },
      sortedQuery,
      env,
      sf,
      config,
    );
    expect(sortedPlan.plan.order_by).toEqual([
      { field: "pageLastModified", desc: true, nulls_first: true },
    ]);
    const sortedRows = await executeHybridQuery(
      transport,
      { kind: "relations" },
      sortedQuery,
      env,
      sf,
      config,
    );
    expect(sortedRows.map((r) => luaValueToJS(r, sf))).toEqual([
      { to: "Other", snippet: "See [[Other]]" },
      { to: "Target", snippet: "See [[Target]]" },
    ]);
  });
});

describe("isIndexQueryCollection", () => {
  test("needs a transport, which planning reads", () => {
    const fields = {
      indexSource: { kind: "root_tag", rootTag: "task" },
      config: new Config(),
      rows: "lua",
      query: async () => [],
    };
    expect(isIndexQueryCollection(fields)).toBe(false);
    expect(
      isIndexQueryCollection({ ...fields, transport: {} as IndexTransport }),
    ).toBe(true);
  });
});

describe("aggregate detection", () => {
  test("the planner and the Lua run agree on what an aggregate is", () => {
    const config = new Config();
    // A filtered call of a function that is not an aggregate used to count
    // as one in the planner only, which then planned a grouped query
    const notAggregate = parseCollectionQuery(
      `query[[from i = src select { n = notAnAggregate(i.points) filter(where i.points > 1) }]]`,
    ).query;
    const aggregate = parseCollectionQuery(
      `query[[from i = src select { n = count(i.points) filter(where i.points > 1) }]]`,
    ).query;
    expect(containsAggregate(notAggregate.select!, config)).toBe(false);
    expect(containsAggregate(aggregate.select!, config)).toBe(true);
  });

  test("a filtered call of a non-aggregate is not planned as grouped", async () => {
    const { env, sf } = makeEnv();
    const { query } = parseCollectionQuery(
      `query[[from i = src order by i.points limit 2 select { n = notAnAggregate(i.points) filter(where i.points > 1) }]]`,
    );
    const { plan } = await planSingleQuery(
      { kind: "tag", tag: "ticket" },
      query,
      env,
      sf,
      new Config(),
    );
    // Planned as grouped, the order would stay in Lua (`grouped_in_lua`)
    expect(plan.group_by).toBeUndefined();
    expect(plan.order_by).toEqual([
      { field: "points", desc: false, nulls_first: false },
    ]);
  });
});

describe("anchored Lua patterns as prefix predicates", () => {
  const prefix = (p: string) => ({ kind: "prefix", field: "name", prefix: p });
  const notPrefix = (p: string) => ({ kind: "not", pred: prefix(p) });

  async function planWhere(where: string, extras?: Record<string, any>) {
    const { env, sf } = makeEnv(extras);
    const { query } = parseCollectionQuery(
      `query[[from p = src where ${where}]]`,
    );
    return planSingleQuery(
      { kind: "root_tag", rootTag: "page" },
      query,
      env,
      sf,
      new Config(),
    );
  }

  const pushed: [string, unknown][] = [
    [`string.find(p.name, "^Projects/")`, prefix("Projects/")],
    [`p.name:find("^Projects/")`, prefix("Projects/")],
    [`string.match(p.name, "^Projects/")`, prefix("Projects/")],
    [`p.name:match("^Projects/")`, prefix("Projects/")],
    [`(string.find(p.name, "^Projects/"))`, prefix("Projects/")],
    [`string.find(p.name, "^Projects/") ~= nil`, prefix("Projects/")],
    [`nil ~= p.name:match("^Projects/")`, prefix("Projects/")],
    [`string.find(p.name, "^Projects/") == nil`, notPrefix("Projects/")],
    [`not string.find(p.name, "^Projects/")`, notPrefix("Projects/")],
    [`not p.name:match("^Projects/")`, notPrefix("Projects/")],
    [`string.sub(p.name, 1, 9) == "Projects/"`, prefix("Projects/")],
    [`p.name:sub(1, 9) == "Projects/"`, prefix("Projects/")],
    [`"Projects/" == p.name:sub(1, 9)`, prefix("Projects/")],
    [`p.name:sub(1, 9) ~= "Projects/"`, notPrefix("Projects/")],
    // `%` escapes magic characters
    [
      `string.find(p.name, "^a%.b%-c%%d%[e%]f%(g%)h%*i%+j%?k%^l%$")`,
      prefix("a.b-c%d[e]f(g)h*i+j?k^l$"),
    ],
    // An empty literal
    [`string.find(p.name, "^")`, prefix("")],
    // `match` returns "", which is true in Lua
    [`p.name:match("^")`, prefix("")],
    [`not string.match(p.name, "^")`, notPrefix("")],
    [`p.name:match("^") ~= nil`, prefix("")],
    [`string.match(p.name, "^") == nil`, notPrefix("")],
    [`string.sub(p.name, 1, 0) == ""`, prefix("")],
    // Space Lua's `sub` counts UTF-16 code units
    [`p.name:sub(1, 2) == "Ün"`, prefix("Ün")],
    [`p.name:sub(1, 2) == "😀"`, prefix("😀")],
    [`string.find(p.name, "^😀 Ün")`, prefix("😀 Ün")],
  ];

  test.each(pushed)("pushes %s", async (where, expected) => {
    const { plan, residual } = await planWhere(where);
    expect(plan.pred).toEqual({
      kind: "and",
      preds: [{ kind: "tag", tag: "page" }, expected],
    });
    expect(residual.where).toBeUndefined();
  });

  const residual: string[] = [
    // Not anchored
    `string.find(p.name, "Projects/")`,
    // `init` makes it no prefix test; `plain` makes `^` literal
    `string.find(p.name, "^Projects/", 1)`,
    `string.find(p.name, "^Projects/", 1, true)`,
    `p.name:find("^Projects/", 1, true)`,
    `string.match(p.name, "^Projects/", 1)`,
    // Magic characters
    `string.find(p.name, "^Proj.cts")`,
    `string.find(p.name, "^Projects$")`,
    `string.find(p.name, "^Pro*")`,
    `string.find(p.name, "^Pro-")`,
    `string.find(p.name, "^a]")`,
    `string.find(p.name, "^a^")`,
    `string.find(p.name, "^%a")`,
    `string.find(p.name, "^abc%")`,
    `string.match(p.name, "^(Projects)")`,
    `string.find(p.name, "^[P]")`,
    // Mismatched or unusual `sub` bounds
    `string.sub(p.name, 1, 8) == "Projects/"`,
    `string.sub(p.name, 1, 10) == "Projects/"`,
    `string.sub(p.name, 2, 10) == "rojects/"`,
    `string.sub(p.name, 0, 9) == "Projects/"`,
    `p.name:sub(1) == "Projects/"`,
    `p.name:sub(1, 1) == "😀"`,
    `p.name:sub(1, 3) == "Ün"`,
    // Other comparisons than a truthy test
    `string.find(p.name, "^Projects/") == 1`,
    `string.match(p.name, "^Projects/") == "Projects/"`,
    `string.sub(p.name, 1, 9) < "Projects/"`,
  ];

  test.each(residual)("keeps %s in Lua", async (where) => {
    const { plan, residual } = await planWhere(where);
    expect(plan.pred).toEqual({ kind: "tag", tag: "page" });
    expect(residual.where).toBeDefined();
  });

  test("a user-defined string table keeps the call in Lua", async () => {
    const userString = new LuaTable({
      find: new LuaNativeJSFunction(() => true),
      match: new LuaNativeJSFunction(() => true),
      sub: new LuaNativeJSFunction(() => "x"),
    });
    for (const where of [
      `string.find(p.name, "^Projects/")`,
      `p.name:match("^Projects/")`,
      `string.sub(p.name, 1, 1) == "x"`,
    ]) {
      const { plan, residual } = await planWhere(where, { string: userString });
      expect(plan.pred, where).toEqual({ kind: "tag", tag: "page" });
      expect(residual.where, where).toBeDefined();
    }
  });

  test("a residual conjunct before it keeps the prefix in Lua", async () => {
    const { plan, residual } = await planWhere(
      `guard(p) and string.find(p.name, "^Projects/")`,
      { guard: new LuaNativeJSFunction(() => true) },
    );
    expect(plan.pred).toEqual({ kind: "tag", tag: "page" });
    expect(residual.where).toBeDefined();
  });
});

describe("shared field policy", () => {
  test("every always-payload-only key stays residual", async () => {
    const { env, sf } = makeEnv();
    const config = new Config();
    for (const key of fieldPolicy.payloadOnly.always) {
      const { query } = parseCollectionQuery(
        `query[[from p = src where p.${key} == "x"]]`,
      );
      const { plan, residual } = await planSingleQuery(
        { kind: "root_tag", rootTag: "page" },
        query,
        env,
        sf,
        config,
      );
      expect(plan.pred, key).toEqual({ kind: "tag", tag: "page" });
      expect(residual.where, key).toBeDefined();
    }
  });

  test("prose and relation fields stay residual outside their sources", async () => {
    const { env, sf } = makeEnv();
    const config = new Config();
    for (const [rootTag, keys] of [
      ["task", fieldPolicy.payloadOnly.proseFields],
      ["relation", fieldPolicy.payloadOnly.relationFields],
    ] as const) {
      for (const key of keys) {
        const { query } = parseCollectionQuery(
          `query[[from p = src where p.${key} == "x"]]`,
        );
        const { residual } = await planSingleQuery(
          { kind: "root_tag", rootTag },
          query,
          env,
          sf,
          config,
        );
        expect(residual.where, `${rootTag}.${key}`).toBeDefined();
      }
    }
  });
});
