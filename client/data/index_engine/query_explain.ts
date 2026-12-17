// `index.explainQuery`: how a `query[[...]]` would be planned, without
// running it. The explanation comes from the planner itself (its notes), so
// it can't disagree with what a run would do.
import type { Config } from "../../config.ts";
import type {
  LuaExpression,
  LuaFunctionCallExpression,
  LuaPropertyAccessExpression,
  LuaQueryExpression,
} from "../../space_lua/ast.ts";
import { evalExpression } from "../../space_lua/compiler/compile.ts";
import { parseExpressionString } from "../../space_lua/parse.ts";
import { prettyPrintExpression } from "../../space_lua/pretty_print.ts";
import type {
  LuaCollectionQuery,
  LuaGroupByEntry,
  LuaOrderBy,
} from "../../space_lua/query_collection.ts";
import {
  buildQuery,
  limitNumber,
  queryFrom,
} from "../../space_lua/query_build.ts";
import {
  LuaEnv,
  LuaNativeJSFunction,
  LuaTable,
  type LuaStackFrame,
  type LuaValue,
} from "../../space_lua/runtime.ts";
import { prepareSingleSource, resolveJoinSources } from "./hybrid_executor.ts";
import { type PlanNote, PlanTrace, REASON_MESSAGES } from "./plan_notes.ts";
import {
  fieldToLua,
  orderByToLua,
  predicateToLua,
  withoutSourcePredicate,
} from "./plan_print.ts";
import type {
  IndexTransport,
  JoinEdge,
  JoinQuery,
  QueryPlan,
  SingleQuery,
} from "./query_plan.ts";
import {
  buildSourcePredicate,
  getCollectionTransport,
  type IndexQueryCollection,
  type IndexSourceSpec,
  isIndexQueryCollection,
  planJoinQuery,
  planSingleQuery,
  type ResidualPlan,
} from "./query_planner.ts";

export type QueryExplanation = {
  engine: "wasm" | "kv";
  /**
   * "lua" when nothing reaches the index engine; "unknown" when a source is
   * one the explainer doesn't evaluate, so it can't tell (both parts empty).
   */
  kind: "single" | "join" | "lua" | "unknown";
  sources: { name?: string; source: string; indexed: boolean }[];
  engine_part: {
    where?: string;
    order_by?: string;
    limit?: number;
    offset?: number;
    group_by?: string;
    aggregates?: string;
    /** A grouped query's `having`, when the engine filters the groups. */
    having?: string;
    select?: string;
    join?: string;
  };
  lua_part: {
    where?: string;
    order_by?: string;
    limit?: number;
    offset?: number;
    group_by?: string;
    having?: string;
    select?: string;
  };
  notes: PlanNote[];
  plan?: QueryPlan;
};

/**
 * The `index.<name>` calls that only build a collection, so evaluating them
 * reads nothing. Keep in step with `syscalls/index.ts`.
 */
export const EXPLAINABLE_SOURCES: ReadonlySet<string> = new Set([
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
]);

const NOT_A_QUERY = "Not a query: expected query[[...]]";

/** Parses `query[[...]]` or `${query[[...]]}`. */
export function parseQueryText(text: string): LuaQueryExpression {
  let t = text.trim();
  if (t.startsWith("${") && t.endsWith("}")) t = t.slice(2, -1).trim();
  let expr: LuaExpression;
  try {
    expr = parseExpressionString(t);
  } catch (e) {
    // A broken query is worth its parse error; anything else isn't a query.
    if (t.startsWith("query")) throw e;
    throw new Error(NOT_A_QUERY);
  }
  if (expr.type !== "Query") throw new Error(NOT_A_QUERY);
  return expr;
}

const LITERALS = new Set(["Nil", "Boolean", "Number", "String"]);

/** `index.<name>(...)` with a known name and literal or variable arguments. */
function isExplainableSource(e: LuaExpression): e is LuaFunctionCallExpression {
  if (e.type !== "FunctionCall" || e.name || e.orderBy) return false;
  const p = e.prefix;
  return (
    p.type === "PropertyAccess" &&
    p.object.type === "Variable" &&
    p.object.name === "index" &&
    EXPLAINABLE_SOURCES.has(p.property) &&
    e.args.every((a) => LITERALS.has(a.type) || a.type === "Variable")
  );
}

/** Sources that never evaluate to an index collection. */
const NEVER_INDEXED = new Set([
  ...LITERALS,
  "Query",
  "TableConstructor",
  "FunctionDefinition",
]);

/** The tag `X` of `tags.X` or `tags["X"]` (Library/Std/APIs/Tag.md). */
function tagsSourceTag(e: LuaExpression): string | undefined {
  if (e.type === "PropertyAccess") {
    return e.object.type === "Variable" && e.object.name === "tags"
      ? e.property
      : undefined;
  }
  if (
    e.type === "TableAccess" &&
    e.object.type === "Variable" &&
    e.object.name === "tags" &&
    e.key.type === "String"
  ) {
    return e.key.value;
  }
  return undefined;
}

/**
 * The native `index.<name>` syscall a source calls, read from `env` without
 * metamethods, or undefined when Space Lua (or anything else) replaced it.
 * Space Lua can't construct native functions or change their `info`.
 */
function indexSyscall(
  call: LuaFunctionCallExpression,
  env: LuaEnv,
): LuaNativeJSFunction | undefined {
  const name = (call.prefix as LuaPropertyAccessExpression).property;
  const index = env.get("index");
  if (!(index instanceof LuaTable)) return undefined;
  const fn = index.rawGet(name);
  return fn instanceof LuaNativeJSFunction &&
    fn.info.kind === "syscall" &&
    fn.info.name === `index.${name}`
    ? fn
    : undefined;
}

/** The `limit` and `offset` expressions, in `queryLimitExpressions` order. */
function limitClauses(
  q: LuaQueryExpression,
): { clause: "limit" | "offset"; expr: LuaExpression }[] {
  const out: { clause: "limit" | "offset"; expr: LuaExpression }[] = [];
  for (const c of q.clauses) {
    if (c.type === "Limit") {
      out.push({ clause: "limit", expr: c.limit });
      if (c.offset) out.push({ clause: "offset", expr: c.offset });
    } else if (c.type === "Offset") {
      out.push({ clause: "offset", expr: c.offset });
    }
  }
  return out;
}

const print = (e: LuaExpression) => prettyPrintExpression(e);

function orderText(orderBy: LuaOrderBy[]): string {
  return orderBy
    .map((o) => {
      let s = print(o.expr);
      if (o.desc) s += " desc";
      if (o.nulls) s += ` nulls ${o.nulls}`;
      if (typeof o.using === "string") s += ` using ${o.using}`;
      else if (o.using) {
        s += ` using ${print({ type: "FunctionDefinition", body: o.using, ctx: {} })}`;
      }
      return s;
    })
    .join(", ");
}

function groupText(groupBy: LuaGroupByEntry[]): string {
  return groupBy
    .map((g) => (g.alias ? `${g.alias} = ${print(g.expr)}` : print(g.expr)))
    .join(", ");
}

/** Drops the keys left undefined, so the result reads cleanly from Lua. */
function compact<T extends object>(o: T): T {
  return Object.fromEntries(
    Object.entries(o).filter(([, v]) => v !== undefined),
  ) as T;
}

/** The query clauses that run in Lua: a residual, or the whole query. */
function luaPart(
  q: Pick<
    ResidualPlan,
    "where" | "orderBy" | "groupBy" | "having" | "select" | "limit" | "offset"
  >,
): QueryExplanation["lua_part"] {
  return compact({
    where: q.where && print(q.where),
    order_by: q.orderBy?.length ? orderText(q.orderBy) : undefined,
    limit: q.limit,
    offset: q.offset,
    group_by: q.groupBy?.length ? groupText(q.groupBy) : undefined,
    having: q.having && print(q.having),
    select: q.select && print(q.select),
  });
}

function singleEnginePart(
  plan: SingleQuery,
  base: ReturnType<typeof buildSourcePredicate>,
  query: LuaCollectionQuery,
): QueryExplanation["engine_part"] {
  const rowVar = query.objectVariable;
  const where = withoutSourcePredicate(plan.pred, base);
  const common = {
    where: where && predicateToLua(where, rowVar),
    limit: plan.limit ?? undefined,
    offset: plan.offset || undefined,
  };
  if (plan.group_by || plan.aggregates) {
    // The engine runs the whole grouped query, written as the query wrote it.
    return compact({
      ...common,
      group_by: query.groupBy?.length ? groupText(query.groupBy) : undefined,
      aggregates: plan.aggregates?.length
        ? plan.aggregates
            .map(
              (a) => `${a.op}(${a.field ? fieldToLua(a.field, rowVar) : ""})`,
            )
            .join(", ")
        : undefined,
      having: query.having && print(query.having),
      order_by: query.orderBy?.length ? orderText(query.orderBy) : undefined,
      select: query.select && print(query.select),
    });
  }
  return compact({
    ...common,
    order_by: plan.order_by?.length
      ? orderByToLua(plan.order_by, rowVar)
      : undefined,
    select: plan.project && query.select ? print(query.select) : undefined,
  });
}

function edgeText(edge: JoinEdge, plan: JoinQuery): string {
  const l = fieldToLua(edge.left_field, plan.sources[edge.left_source].alias);
  const r = fieldToLua(edge.right_field, plan.sources[edge.right_source].alias);
  switch (edge.mode) {
    case "eq":
      return `${l} == ${r}`;
    case "left_includes_right":
      return `table.includes(${l}, ${r})`;
    case "right_includes_left":
      return `table.includes(${r}, ${l})`;
    case "left_prefix_right":
      return `string.startsWith(${l}, ${r})`;
  }
}

function joinEnginePart(
  plan: JoinQuery,
  sources: { source: IndexSourceSpec; resolvedDataRootTags?: string[] }[],
): QueryExplanation["engine_part"] {
  const wheres = plan.sources.flatMap((s, i) => {
    const own = withoutSourcePredicate(
      s.pred,
      buildSourcePredicate(sources[i].source, sources[i].resolvedDataRootTags),
    );
    return own ? [predicateToLua(own, s.alias)] : [];
  });
  return compact({
    join: plan.edges.map((e) => edgeText(e, plan)).join(" and "),
    where: wheres.length ? wheres.join(" and ") : undefined,
    order_by: plan.order_by?.length
      ? orderByToLua(plan.order_by, undefined)
      : undefined,
    limit: plan.limit ?? undefined,
    offset: plan.offset || undefined,
  });
}

/**
 * How `text` (a `query[[...]]`) would be planned. Only `index.<name>(...)`
 * sources from EXPLAINABLE_SOURCES are evaluated. A source that can't be an
 * index collection (a nested query, a table) makes the whole query Lua; any
 * other source leaves the plan unknown. `bindings` go into a child of `env`.
 */
export async function explainQuery(
  text: string,
  opts: {
    engine: "wasm" | "kv";
    env: LuaEnv;
    sf: LuaStackFrame;
    config: Config;
    bindings?: Record<string, LuaValue>;
  },
): Promise<QueryExplanation> {
  const { engine, sf, config } = opts;
  const q = parseQueryText(text);
  const from = queryFrom(q);
  if (from.kind === "error") throw new Error(from.message);

  const env = new LuaEnv(opts.env);
  for (const [k, v] of Object.entries(opts.bindings ?? {})) {
    // Sources resolve `index` in `opts.env`; keep the query's view the same.
    if (k !== "index") env.setLocal(k, v);
  }
  const trace = new PlanTrace();

  // Evaluated and converted (`limitNumber` in `buildQuery`) as a run does;
  // one that fails or isn't a number is noted and left out.
  const limitValues: LuaValue[] = [];
  for (const { clause, expr } of limitClauses(q)) {
    let value: LuaValue;
    try {
      value = await evalExpression(expr, env, sf);
    } catch {
      value = undefined;
    }
    if (Number.isNaN(limitNumber(value))) {
      trace.notes.push({
        clause,
        reason: "limit_not_evaluated",
        message: REASON_MESSAGES.limit_not_evaluated,
        expr: print(expr),
      });
      value = undefined;
    }
    limitValues.push(value);
  }
  const objectVariable =
    from.kind === "single" ? from.objectVariable : undefined;
  const query = buildQuery(q, objectVariable, limitValues);
  if (Number.isNaN(query.limit)) delete query.limit;
  if (Number.isNaN(query.offset)) delete query.offset;

  const fromSources =
    from.kind === "single"
      ? [{ name: from.objectVariable, expression: from.expression }]
      : from.sources;
  const out: QueryExplanation = {
    engine,
    kind: "lua",
    sources: fromSources.map((s) => ({
      ...(s.name !== undefined ? { name: s.name } : {}),
      source: print(s.expression),
      indexed: false,
    })),
    engine_part: {},
    lua_part: luaPart(query),
    notes: trace.notes,
  };

  if (engine === "kv") {
    trace.warn("from", "kv_engine");
    if (from.kind === "cross") trace.warn("join", "kv_join");
    return out;
  }

  const notIndexed = (i: number) => {
    trace.notes.push({
      clause: "from",
      reason: "source_not_index",
      message: REASON_MESSAGES.source_not_index,
      expr: out.sources[i].source,
    });
    return out;
  };
  // A source that may well be an index collection, but evaluating it could
  // run user code: say the plan is unknown rather than guess where it runs.
  const notExplainable = (i: number) => {
    const tag = tagsSourceTag(fromSources[i].expression);
    let message = REASON_MESSAGES.source_not_explainable;
    if (tag !== undefined) {
      message += ` For this source, that's \`index.objects(${JSON.stringify(tag)})\`.`;
    }
    trace.notes.length = 0;
    trace.notes.push({
      clause: "from",
      reason: "source_not_explainable",
      message,
      expr: out.sources[i].source,
    });
    out.kind = "unknown";
    out.lua_part = {};
    return out;
  };

  // Check every source before calling any: a source that isn't a native
  // index call may compute or read data, and explaining runs nothing.
  const calls: [LuaFunctionCallExpression, LuaNativeJSFunction][] = [];
  for (let i = 0; i < fromSources.length; i++) {
    const e = fromSources[i].expression;
    if (NEVER_INDEXED.has(e.type)) return notIndexed(i);
  }
  for (let i = 0; i < fromSources.length; i++) {
    const e = fromSources[i].expression;
    const fn = isExplainableSource(e) ? indexSyscall(e, opts.env) : undefined;
    if (!fn) return notExplainable(i);
    calls.push([e as LuaFunctionCallExpression, fn]);
  }

  let transport: IndexTransport | undefined;
  const collections: IndexQueryCollection[] = [];
  for (let i = 0; i < calls.length; i++) {
    const [call, fn] = calls[i];
    let value: LuaValue;
    try {
      const args: LuaValue[] = [];
      for (const a of call.args) args.push(await evalExpression(a, env, sf));
      value = await fn.call(sf, ...args);
    } catch (e: any) {
      throw new Error(
        `Couldn't evaluate the source ${out.sources[i].source}: ${e?.message ?? e}. Pass values for the names it uses in \`bindings\`.`,
      );
    }
    const t = isIndexQueryCollection(value)
      ? getCollectionTransport(value)
      : undefined;
    if (!isIndexQueryCollection(value) || !t) return notIndexed(i);
    out.sources[i].indexed = true;
    if (transport && transport !== t) {
      // Sources on different engines can't be joined there (`tryExecuteEvaluatedJoin`).
      trace.warn("join", "join_source_unsupported");
      return out;
    }
    transport = t;
    collections.push(value);
  }

  if (from.kind === "single") {
    // As the collection's `query` runs it (`ObjectIndex.createCollection`).
    const prepared = await prepareSingleSource(
      transport!,
      collections[0].indexSource,
    );
    const { plan, residual } = await planSingleQuery(
      prepared.source,
      query,
      env,
      sf,
      config,
      prepared.resolvedDataRootTags,
      trace,
    );
    out.kind = "single";
    out.engine_part = singleEnginePart(
      plan,
      buildSourcePredicate(prepared.source, prepared.resolvedDataRootTags),
      query,
    );
    out.lua_part = luaPart(residual);
    out.plan = { kind: "single", ...plan };
    return out;
  }

  // As `tryExecuteEvaluatedJoin` prepares them.
  const specs = from.sources.map((s, i) => ({
    name: s.name,
    source: {
      ...collections[i].indexSource,
      enricher: collections[i].enricher ?? collections[i].indexSource.enricher,
    } as IndexSourceSpec,
  }));
  const resolved = await resolveJoinSources(transport!, specs);
  const planned = await planJoinQuery(resolved, query, env, sf, config, trace);
  if (!planned) return out;
  out.kind = "join";
  out.engine_part = joinEnginePart(planned.plan, resolved);
  out.lua_part = luaPart(planned.residual);
  out.plan = { kind: "join", ...planned.plan };
  return out;
}
