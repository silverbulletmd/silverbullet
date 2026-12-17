import { describe, expect, test } from "vitest";
import { Config } from "../../config.ts";
import { LuaTable } from "../../space_lua/runtime.ts";
import { InMemoryPayloadStore } from "./idb_store.ts";
import {
  type PlanClause,
  type PlanNoteReason,
  PlanTrace,
  REASON_MESSAGES,
} from "./plan_notes.ts";
import { type IndexSourceSpec, planSingleQuery } from "./query_planner.ts";
import { makeEnv, parseCollectionQuery } from "./test_queries.ts";
import { LocalWasmTransport } from "./wasm_transport.ts";

const transport = new LocalWasmTransport(
  new InMemoryPayloadStore("plan-notes"),
);
const TASK: IndexSourceSpec = { kind: "tag", tag: "task", transport };
const BOOK: IndexSourceSpec = { kind: "tag", tag: "book", transport };
const LINKS: IndexSourceSpec = { kind: "links", transport };
const RELATIONS: IndexSourceSpec = { kind: "relations", transport };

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
];

async function plan(
  text: string,
  source: IndexSourceSpec,
  configName?: ConfigName,
  trace?: PlanTrace,
) {
  const { env, sf } = makeEnv({ lim: new LuaTable(), cmp: new LuaTable() });
  const { query } = parseCollectionQuery(text);
  return planSingleQuery(
    source,
    query,
    env,
    sf,
    makeConfig(configName),
    undefined,
    trace,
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
