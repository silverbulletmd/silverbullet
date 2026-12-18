import { describe, expect, test } from "vitest";
import { Config } from "../../config.ts";
import { LuaTable } from "../../space_lua/runtime.ts";
import {
  type PlanClause,
  type PlanNoteReason,
  PlanTrace,
  REASON_MESSAGES,
} from "./plan_notes.ts";
import { planJoinQuery } from "./planner_join.ts";
import {
  buildSourcePredicate,
  type IndexSourceSpec,
} from "./planner_source.ts";
import type { JoinEdge, Predicate, SingleQuery } from "./query_plan.ts";
import { planSingleQuery } from "./query_planner.ts";
import { ENGINE_CAPS, TEST_ENGINES } from "./test_engine.ts";
import {
  makeEnv,
  PLANNER_QUERIES,
  parseCollectionQuery,
  plannerQueryEnv,
} from "./test_queries.ts";

const TASK: IndexSourceSpec = { kind: "tag", tag: "task" };
const BOOK: IndexSourceSpec = { kind: "tag", tag: "book" };
const LINKS: IndexSourceSpec = { kind: "links" };
const RELATIONS: IndexSourceSpec = { kind: "relations" };
const PROJECT: IndexSourceSpec = { kind: "tag", tag: "project" };

type Expected = { clause: PlanClause; reason: PlanNoteReason }[];
type ConfigName = "collation" | "book_metatable" | "count_alias";

function makeConfig(name?: ConfigName): Config {
  const config = new Config();
  switch (name) {
    case "collation":
      config.set("queryCollation", { enabled: true, locale: "en" });
      break;
    case "book_metatable":
      config.set(["tags", "book", "metatable"], new LuaTable());
      break;
    case "count_alias":
      config.set(["aggregates", "count"], { alias: "max" });
      break;
  }
  return config;
}

const CASES: [string, IndexSourceSpec, Expected, ConfigName?][] = [
  ['query[[from t = index.tag "task" where t.done == false]]', TASK, []],
  [
    'query[[from t = index.tag "task" where string.find(t.name, "x")]]',
    TASK,
    [{ clause: "where", reason: "function_call" }],
  ],
  [
    'query[[from t = index.tag "task" where t.n > lim]]',
    TASK,
    [{ clause: "where", reason: "non_literal_value" }],
  ],
  [
    'query[[from t = index.tag "task" where string.find(t.name, "x") order by t.due]]',
    TASK,
    [
      { clause: "where", reason: "function_call" },
      { clause: "order_by", reason: "after_lua_where" },
    ],
  ],
  [
    'query[[from t = index.tag "task" where string.find(t.name, "x") and t.n < 3]]',
    TASK,
    [
      { clause: "where", reason: "function_call" },
      { clause: "where", reason: "short_circuit" },
    ],
  ],
  [
    'query[[from t = index.tag "task" order by t.due using cmp]]',
    TASK,
    [{ clause: "order_by", reason: "order_using" }],
  ],
  [
    'query[[from t = index.tag "task" where t.body == "x"]]',
    TASK,
    [{ clause: "where", reason: "prose_field" }],
  ],
  [
    'query[[from t = index.tag "task" where t.name:startsWith("x")]]',
    TASK,
    [{ clause: "where", reason: "prose_field" }],
  ],
  [
    'query[[from r = index.relations() where r.snippet == "x"]]',
    RELATIONS,
    [{ clause: "where", reason: "relation_payload_field" }],
  ],
  [
    'query[[from t = index.tag "task" where t.n % 2 == 0]]',
    TASK,
    [{ clause: "where", reason: "not_a_field" }],
  ],
  [
    'query[[from t = index.tag "task" where 0 == string.len(t.ref)]]',
    TASK,
    [{ clause: "where", reason: "function_call" }],
  ],
  [
    'query[[from t = index.tag "task" where t.n + 1]]',
    TASK,
    [{ clause: "where", reason: "unsupported_operator" }],
  ],
  [
    'query[[from t = index.tag "task" where t.n > true]]',
    TASK,
    [{ clause: "where", reason: "unsupported_range_value" }],
  ],
  [
    'query[[from t = index.tag "task" where t.a.b.c.d == 1]]',
    TASK,
    [{ clause: "where", reason: "nested_too_deep" }],
  ],
  [
    'query[[from t = index.tag "task" order by t.due]]',
    TASK,
    [{ clause: "order_by", reason: "collation" }],
    "collation",
  ],
  [
    'query[[from b = index.tag "book" where b.author == "x"]]',
    BOOK,
    [{ clause: "where", reason: "metatable_field" }],
    "book_metatable",
  ],
  [
    'query[[from l = index.links() where l.page == "x" limit 5]]',
    LINKS,
    [
      { clause: "where", reason: "no_pushdown_for_source" },
      { clause: "limit", reason: "no_pushdown_for_source" },
    ],
  ],
  [
    'query[[from t = index.tag "task" order by t.due using cmp select t.ref]]',
    TASK,
    [
      { clause: "order_by", reason: "order_using" },
      { clause: "select", reason: "after_lua_order_by" },
      { clause: "distinct", reason: "after_lua_order_by" },
    ],
  ],
  [
    'query[[from t = index.tag "task" select string.upper(t.ref) limit 3]]',
    TASK,
    [
      { clause: "select", reason: "function_call" },
      { clause: "distinct", reason: "after_lua_select" },
      { clause: "limit", reason: "after_lua_select" },
    ],
  ],
  [
    'query[[from t = index.tag "task" where string.find(t.name, "x") limit 3, 2]]',
    TASK,
    [
      { clause: "where", reason: "function_call" },
      { clause: "limit", reason: "after_lua_where" },
      { clause: "offset", reason: "after_lua_where" },
    ],
  ],
  [
    'query[[from t = index.tag "task" group by t.status select { status = key, n = count() }]]',
    TASK,
    [
      { clause: "select", reason: "aggregate_overridden" },
      { clause: "group_by", reason: "grouped_in_lua" },
      { clause: "distinct", reason: "grouped_in_lua" },
    ],
    "count_alias",
  ],
  [
    'query[[from t = index.tag "task" group by t.status select { status = key, refs = array_agg(t.ref) }]]',
    TASK,
    [
      { clause: "select", reason: "unsupported_aggregate" },
      { clause: "group_by", reason: "grouped_in_lua" },
      { clause: "distinct", reason: "grouped_in_lua" },
    ],
  ],
  [
    'query[[from t = index.tag "task" group by t.status select { status = key, ref = t.ref }]]',
    TASK,
    [
      { clause: "select", reason: "not_grouped_field" },
      { clause: "group_by", reason: "grouped_in_lua" },
      { clause: "distinct", reason: "grouped_in_lua" },
    ],
  ],
  [
    'query[[from t = index.tag "task" group by t.status]]',
    TASK,
    [{ clause: "group_by", reason: "group_without_select" }],
  ],
  [
    'query[[from t = index.tag "task" group by t.status having count() > lim select { status = key }]]',
    TASK,
    [
      { clause: "having", reason: "non_literal_value" },
      { clause: "group_by", reason: "grouped_in_lua" },
      { clause: "select", reason: "grouped_in_lua" },
      { clause: "distinct", reason: "grouped_in_lua" },
    ],
  ],
  [
    'query[[from t = index.tag "task" where string.find(t.name, "x") group by t.status select { status = key } limit 2]]',
    TASK,
    [
      { clause: "where", reason: "function_call" },
      { clause: "group_by", reason: "after_lua_where" },
      { clause: "select", reason: "after_lua_where" },
      { clause: "distinct", reason: "after_lua_where" },
      { clause: "limit", reason: "after_lua_where" },
    ],
  ],
  [
    'query[[from t = index.tag "task" group by t.status select { status = key, n = count() } order by n]]',
    TASK,
    [],
  ],
  [
    'query[[from t = index.tag "task" select t.ref, 5]]',
    TASK,
    [
      { clause: "select", reason: "select_shape" },
      { clause: "distinct", reason: "after_lua_select" },
    ],
  ],
  [
    'query[[from t = index.tag "task" group by t.status select { status = key, n = count() } order by n.x]]',
    TASK,
    [
      { clause: "order_by", reason: "order_by_projected" },
      { clause: "group_by", reason: "grouped_in_lua" },
      { clause: "select", reason: "grouped_in_lua" },
      { clause: "distinct", reason: "grouped_in_lua" },
    ],
  ],
];

type JoinSources = { name: string; source: IndexSourceSpec }[];
const A_B: JoinSources = [
  { name: "a", source: TASK },
  { name: "b", source: PROJECT },
];
const A_L: JoinSources = [
  { name: "a", source: TASK },
  { name: "l", source: LINKS },
];
const A_A: JoinSources = [
  { name: "a", source: TASK },
  { name: "a", source: PROJECT },
];
const FROM_AB = 'from a = index.tag "task", b = index.tag "project"';

/** Join cases; `null` means `planJoinQuery` leaves the whole join to Lua. */
const JOIN_CASES: [string, JoinSources, Expected | null][] = [
  [`query[[${FROM_AB} where a.project == b.ref]]`, A_B, []],
  [
    `query[[${FROM_AB} where a.project == b.ref and string.find(a.ref, b.ref)]]`,
    A_B,
    [{ clause: "where", reason: "function_call" }],
  ],
  [
    `query[[${FROM_AB} where a.project == b.ref and a.n < b.n]]`,
    A_B,
    [{ clause: "where", reason: "unsupported_join_condition" }],
  ],
  [
    `query[[${FROM_AB} where a.project == b.ref and a.x.y == b.ref]]`,
    A_B,
    [{ clause: "where", reason: "unsupported_join_condition" }],
  ],
  [
    `query[[${FROM_AB} where a.project == b.ref and a.name == b.ref]]`,
    A_B,
    [{ clause: "where", reason: "prose_field" }],
  ],
  [
    `query[[${FROM_AB} where a.project == b.ref and a.n < 3]]`,
    A_B,
    [{ clause: "where", reason: "throws_in_join" }],
  ],
  [
    `query[[${FROM_AB} where a.project == b.ref and string.find(a.ref, "x") and a.ref:startsWith(b.ref)]]`,
    A_B,
    [
      { clause: "where", reason: "function_call" },
      { clause: "where", reason: "short_circuit" },
    ],
  ],
  [
    `query[[${FROM_AB} where a.project == b.ref and string.find(a.ref, "x") order by a.due limit 3]]`,
    A_B,
    [
      { clause: "where", reason: "function_call" },
      { clause: "order_by", reason: "after_lua_where" },
      { clause: "limit", reason: "after_lua_where" },
    ],
  ],
  [
    `query[[${FROM_AB} where a.project == b.ref order by a.due using cmp limit 3, 1]]`,
    A_B,
    [
      { clause: "order_by", reason: "order_using" },
      { clause: "limit", reason: "after_lua_order_by" },
      { clause: "offset", reason: "after_lua_order_by" },
    ],
  ],
  [
    `query[[${FROM_AB} where a.project == b.ref order by a.ref select { t = a.ref } limit 3]]`,
    A_B,
    [
      { clause: "select", reason: "join_rows_in_lua" },
      { clause: "distinct", reason: "after_lua_select" },
      { clause: "limit", reason: "after_lua_select" },
    ],
  ],
  [
    `query[[${FROM_AB} where a.project == b.ref group by b.ref select { p = key, n = count() } order by n]]`,
    A_B,
    [
      { clause: "order_by", reason: "join_rows_in_lua" },
      { clause: "group_by", reason: "join_rows_in_lua" },
      { clause: "select", reason: "join_rows_in_lua" },
      { clause: "distinct", reason: "after_lua_select" },
    ],
  ],
  [`query[[${FROM_AB} where a.n < b.n]]`, A_B, null],
  [
    `query[[${FROM_AB} where string.find(a.ref, "x") and a.project == b.ref]]`,
    A_B,
    [{ clause: "where", reason: "function_call" }],
  ],
  [
    'query[[from a = index.tag "task", l = index.links() where a.ref == l.page]]',
    A_L,
    null,
  ],
  [`query[[${FROM_AB} where a.project == b.ref]]`, A_A, null],
];

const JOIN_NULL_REASONS: Record<string, PlanNoteReason> = {
  [`query[[${FROM_AB} where a.n < b.n]]`]: "no_join_edge",
  'query[[from a = index.tag "task", l = index.links() where a.ref == l.page]]':
    "join_source_unsupported",
};

async function plan(
  text: string,
  source: IndexSourceSpec,
  configName?: ConfigName,
  trace?: PlanTrace,
  pushdown = true,
) {
  const { env, sf } = makeEnv({ lim: new LuaTable(), cmp: new LuaTable() });
  const { query } = parseCollectionQuery(text);
  return planSingleQuery({ spec: source, rows: "lua" }, query, env, sf, {
    pushdown,
    config: makeConfig(configName),
    trace,
  });
}

async function planJoin(
  text: string,
  sources: JoinSources,
  trace?: PlanTrace,
  pushdown = true,
) {
  const { env, sf } = makeEnv({ cmp: new LuaTable() });
  const { query } = parseCollectionQuery(text);
  return planJoinQuery(
    sources.map(({ name, source }) => ({ name, spec: source, rows: "lua" })),
    query,
    env,
    sf,
    { pushdown, config: makeConfig(), trace },
  );
}

describe("plan notes", () => {
  test.each(CASES)("%s", async (text, source, expected, configName) => {
    const trace = new PlanTrace();
    await plan(text, source, configName, trace);
    expect(
      trace.notes.map(({ clause, reason }) => ({ clause, reason })),
    ).toEqual(expected);
    for (const note of trace.notes) {
      expect(note.message).toBe(REASON_MESSAGES[note.reason]);
    }
  });

  test("a note on one expression carries its Lua text", async () => {
    const trace = new PlanTrace();
    await plan(
      'query[[from t = index.tag "task" where t.done == false and string.find(t.name, "x")]]',
      TASK,
      undefined,
      trace,
    );
    expect(trace.notes).toEqual([
      {
        clause: "where",
        reason: "function_call",
        message: REASON_MESSAGES.function_call,
        expr: 'string.find(t.name, "x")',
      },
    ]);
  });

  test("planning with a trace gives the same plan", async () => {
    for (const [text, source, , configName] of CASES) {
      const without = await plan(text, source, configName);
      const withTrace = await plan(text, source, configName, new PlanTrace());
      expect(withTrace, text).toEqual(without);
    }
  });

  test("the planner tests' queries plan the same with a trace", async () => {
    expect(PLANNER_QUERIES.length).toBeGreaterThan(40);
    for (const { text, source, config } of PLANNER_QUERIES) {
      const { query } = parseCollectionQuery(text);
      const planned = (trace?: PlanTrace) => {
        const { env, sf } = plannerQueryEnv();
        return planSingleQuery(
          { spec: source as IndexSourceSpec, rows: "lua" },
          query,
          env,
          sf,
          { pushdown: true, config: makeConfig(config), trace },
        );
      };
      const without = await planned();
      const trace = new PlanTrace();
      const withTrace = await planned(trace);
      expect(withTrace, text).toEqual(without);
      for (const note of trace.notes) {
        expect(note.message, text).toBe(REASON_MESSAGES[note.reason]);
      }
    }
  });

  test("every part left to Lua has a note", async () => {
    const clauses: [
      keyof Awaited<ReturnType<typeof plan>>["residual"],
      PlanClause,
    ][] = [
      ["where", "where"],
      ["orderBy", "order_by"],
      ["select", "select"],
      ["groupBy", "group_by"],
      ["having", "having"],
      ["limit", "limit"],
      ["offset", "offset"],
    ];
    for (const [text, source, , configName] of CASES) {
      const trace = new PlanTrace();
      const { residual } = await plan(text, source, configName, trace);
      for (const [key, clause] of clauses) {
        const value = residual[key];
        const present = Array.isArray(value)
          ? value.length > 0
          : value !== undefined;
        if (present) {
          expect(
            trace.notes.some((n) => n.clause === clause),
            `${text}: ${clause}`,
          ).toBe(true);
        }
      }
    }
  });

  test.each(JOIN_CASES)("join: %s", async (text, sources, expected) => {
    const trace = new PlanTrace();
    const planned = await planJoin(text, sources, trace);
    const notes = trace.notes.map(({ clause, reason }) => ({ clause, reason }));
    if (expected === null) {
      expect(planned).toBeNull();
      const dup = sources[0].name === sources[1].name;
      expect(notes).toEqual([
        {
          clause: "join",
          reason: dup ? "join_source_unsupported" : JOIN_NULL_REASONS[text],
        },
      ]);
    } else {
      expect(planned).not.toBeNull();
      expect(notes).toEqual(expected);
    }
    for (const note of trace.notes) {
      expect(note.message).toBe(REASON_MESSAGES[note.reason]);
    }
  });

  test("planning a join with a trace gives the same plan", async () => {
    for (const [text, sources] of JOIN_CASES) {
      const without = await planJoin(text, sources);
      const withTrace = await planJoin(text, sources, new PlanTrace());
      expect(withTrace, text).toEqual(without);
    }
  });

  test("every part of a join left to Lua has a note", async () => {
    const clauses: [string, PlanClause][] = [
      ["where", "where"],
      ["orderBy", "order_by"],
      ["select", "select"],
      ["groupBy", "group_by"],
      ["having", "having"],
      ["limit", "limit"],
      ["offset", "offset"],
    ];
    for (const [text, sources, expected] of JOIN_CASES) {
      if (expected === null) continue;
      const trace = new PlanTrace();
      const planned = await planJoin(text, sources, trace);
      const residual = planned!.residual as Record<string, unknown>;
      for (const [key, clause] of clauses) {
        const value = residual[key];
        const present = Array.isArray(value)
          ? value.length > 0
          : value !== undefined;
        if (present) {
          expect(
            trace.notes.some((n) => n.clause === clause),
            `${text}: ${clause}`,
          ).toBe(true);
        }
      }
      if (residual.distinct) {
        expect(trace.notes.some((n) => n.clause === "distinct")).toBe(true);
      }
    }
  });

  test("PlanTrace keeps only the reason of the part that stays in Lua", () => {
    const trace = new PlanTrace();
    trace.why("function_call");
    trace.begin();
    trace.keep("where", "unsupported_expression");
    trace.why("prose_field");
    trace.why("collation");
    trace.keep("order_by", "unsupported_expression");
    trace.keep("select", "select_shape");
    trace.warn("limit", "after_lua_select");
    expect(trace.notes.map((n) => n.reason)).toEqual([
      "unsupported_expression",
      "collation",
      "select_shape",
      "after_lua_select",
    ]);
  });
});

const REL_ORDER: Predicate = { kind: "tag", tag: "relation" };

/**
 * What a query pushes into the engine and what stays in Lua. `pushed` lists
 * `plan` fields to compare (`undefined` means "not pushed"); `residualSet`
 * and `residualUnset` the residual clauses that must be present or absent.
 */
type Shape = {
  pushed: Partial<Record<keyof SingleQuery, unknown>>;
  residualSet?: string[];
  residualUnset?: string[];
  residual?: Record<string, unknown>;
};

const BOOK_FIELDS_QUERY =
  'query[[from b = index.tag "book" where b.ref == "Books/One@0" and b.tag == "book" and b.page == "virtual-page" and table.includes(b.tags, "virtual-tag") select { ref = b.ref, pg = b.page }]]';

const PAGE_SOURCE: IndexSourceSpec = { kind: "root_tag", rootTag: "page" };
const GRP: IndexSourceSpec = { kind: "tag", tag: "grp" };

const SHAPE_CASES: [string, IndexSourceSpec, string, Shape, ConfigName?][] = [
  [
    "with a metatable, `.page` and `.tags` stay in Lua while `.ref` and `.tag` push",
    { kind: "tag", tag: "book" },
    BOOK_FIELDS_QUERY,
    {
      pushed: {
        pred: {
          kind: "and",
          preds: [
            { kind: "tag", tag: "book" },
            { kind: "eq", field: "ref", value: "Books/One@0" },
            { kind: "eq", field: "tag", value: "book" },
          ],
        },
      },
      residualSet: ["where"],
    },
    "book_metatable",
  ],
  [
    "without a metatable, `.page == nil` pushes as an absent field",
    PAGE_SOURCE,
    "query[[from p = index.pages() where p.page == nil select { name = p.name }]]",
    {
      pushed: {
        pred: {
          kind: "and",
          preds: [
            { kind: "tag", tag: "page" },
            { kind: "eq", field: "page", value: null },
          ],
        },
        project: [{ alias: "name", field: "name" }],
      },
      residualUnset: ["where"],
      residual: { isEmpty: true },
    },
  ],
  [
    "without a metatable, `.page == <name>` pushes too",
    PAGE_SOURCE,
    'query[[from p = index.pages() where p.page == "Books/One" select { name = p.name }]]',
    { pushed: {}, residualUnset: ["where"], residual: { isEmpty: true } },
  ],
  [
    "`links` keeps limit and offset in Lua, so pre-limit filtering drops no valid rows",
    LINKS,
    "query[[from l = index.links() limit 1]]",
    { pushed: { limit: undefined }, residual: { limit: 1 } },
  ],
  [
    "a grouped `order by i.kind` shadowed by a `select` alias keeps the group in Lua",
    GRP,
    'query[[from i = index.tag "grp" group by i.kind select { kind = count(), pts = sum(i.pts) } order by i.kind asc]]',
    { pushed: { group_by: undefined }, residualSet: ["groupBy"] },
  ],
  [
    "a multi-key `order by key.kind` shadowed by a `select` alias keeps the group in Lua",
    GRP,
    'query[[from i = index.tag "grp" group by i.kind, i.status select { kind = count(), s = key.status } order by key.kind desc]]',
    { pushed: { group_by: undefined } },
  ],
  [
    "`snippet` and `range` stay in Lua on relations while `to` pushes",
    RELATIONS,
    'query[[from r = index.relations() where r.to == "Target" and r.snippet == "See [[Target]]" select { to = r.to, snippet = r.snippet, range = r.range }]]',
    {
      pushed: {
        pred: {
          kind: "and",
          preds: [REL_ORDER, { kind: "eq", field: "to", value: "Target" }],
        },
        project: undefined,
      },
      residualSet: ["where", "select"],
    },
  ],
  [
    "`pageLastModified` on relations pushes for sorting",
    RELATIONS,
    "query[[from r = index.relations() order by r.pageLastModified desc select { to = r.to, snippet = r.snippet }]]",
    {
      pushed: {
        order_by: [
          { field: "pageLastModified", desc: true, nulls_first: true },
        ],
      },
    },
  ],
];

// Plans are only pushed by an engine that takes them: the Wasm one. The KV
// engine reads the source and keeps every clause in Lua, which the "a
// transport that pushes nothing down" tests pin.
const PUSHDOWN_ENGINES = TEST_ENGINES.filter((e) => ENGINE_CAPS[e].pushdown);

describe.each(PUSHDOWN_ENGINES)("pushed plan shapes on %s", () => {
  test.each(SHAPE_CASES)(
    "%s",
    async (_name, source, text, shape, configName) => {
      const { plan: pushed, residual } = await plan(text, source, configName);
      for (const [key, value] of Object.entries(shape.pushed)) {
        expect(pushed[key as keyof SingleQuery], key).toEqual(value);
      }
      for (const key of shape.residualSet ?? []) {
        expect(residual[key as keyof typeof residual], key).toBeDefined();
      }
      for (const key of shape.residualUnset ?? []) {
        expect(residual[key as keyof typeof residual], key).toBeUndefined();
      }
      for (const [key, value] of Object.entries(shape.residual ?? {})) {
        expect(residual[key as keyof typeof residual], key).toEqual(value);
      }
    },
  );

  const TASK_PROJECT: JoinSources = [
    { name: "t", source: { kind: "root_tag", rootTag: "task" } },
    {
      name: "p",
      source: { kind: "root_tag", rootTag: "page", tag: "project" },
    },
  ];
  const INCLUDES_EDGE: JoinEdge = {
    left_source: 0,
    left_field: "ilinks",
    right_source: 1,
    right_field: "name",
    mode: "left_includes_right",
  };
  const FROM_TP = "from t = index.tasks(), p = index.projects()";

  test.each([
    [
      "a startsWith on arbitrary fields stays in Lua beside the includes edge",
      `${FROM_TP} where table.includes(t.ilinks, p.name) and string.startsWith(t.title, p.prefix)`,
      [INCLUDES_EDGE],
    ],
    [
      "a provably string `t.page:startsWith(p.name)` pushes a prefix edge",
      `${FROM_TP} where t.page:startsWith(p.name) select { ref = t.ref }`,
      [
        {
          left_source: 0,
          left_field: "page",
          right_source: 1,
          right_field: "name",
          mode: "left_prefix_right",
        },
      ],
    ],
  ] as [string, string, JoinEdge[]][])("join: %s", async (_n, from, edges) => {
    const planned = await planJoin(`query[[${from}]]`, TASK_PROJECT);
    expect(planned!.plan.edges).toEqual(edges);
  });

  test("join: a standalone startsWith on arbitrary fields leaves the join to Lua", async () => {
    const trace = new PlanTrace();
    const planned = await planJoin(
      `query[[${FROM_TP} where string.startsWith(t.title, p.prefix)]]`,
      TASK_PROJECT,
      trace,
    );
    expect(planned).toBeNull();
  });
});

describe("a transport that pushes nothing down", () => {
  test("reads only the source and keeps every clause in Lua", async () => {
    const source: IndexSourceSpec = { kind: "content_pages", tag: "t" };
    const trace = new PlanTrace();
    const planned = await plan(
      'query[[from t = index.tag "task" where t.done == false order by t.due select t.name limit 5 offset 1]]',
      source,
      undefined,
      trace,
      false,
    );
    expect(planned.plan).toEqual({ pred: buildSourcePredicate(source) });
    const { query } = parseCollectionQuery(
      'query[[from t = index.tag "task" where t.done == false order by t.due select t.name limit 5 offset 1]]',
    );
    expect(planned.residual).toEqual({
      where: query.where,
      orderBy: query.orderBy,
      select: query.select,
      limit: 5,
      offset: 1,
      distinct: query.distinct,
      isEmpty: false,
    });
    expect(
      trace.notes.map(({ clause, reason }) => ({ clause, reason })),
    ).toEqual([{ clause: "from", reason: "kv_engine" }]);
  });

  test("groups in Lua", async () => {
    const source: IndexSourceSpec = { kind: "tag", tag: "task" };
    const { plan: p, residual } = await plan(
      'query[[from t = index.tag "task" group by t.page having count() > 1 select { page = key, n = count() }]]',
      source,
      undefined,
      undefined,
      false,
    );
    expect(p).toEqual({ pred: { kind: "tag", tag: "task" } });
    expect(residual.groupBy).toBeDefined();
    expect(residual.having).toBeDefined();
    expect(residual.select).toBeDefined();
  });

  test("leaves a join to Lua", async () => {
    const trace = new PlanTrace();
    const planned = await planJoin(
      'query[[from a = index.tag "task", b = index.tag "project" where a.page == b.name]]',
      [
        { name: "a", source: TASK },
        { name: "b", source: PROJECT },
      ],
      trace,
      false,
    );
    expect(planned).toBeNull();
    expect(trace.notes.map((n) => n.reason)).toEqual(["kv_engine", "kv_join"]);
  });
});
