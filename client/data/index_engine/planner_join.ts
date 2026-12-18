import type { QueryCollationConfig } from "../../../plug-api/types/config.ts";
import { Config } from "../../config.ts";
import type {
  LuaExpression,
  LuaTableAccessExpression,
} from "../../space_lua/ast.ts";
import type { LuaCollectionQuery } from "../../space_lua/query_collection.ts";
import type { LuaEnv, LuaStackFrame } from "../../space_lua/runtime.ts";
import type { PlanNoteReason, PlanTrace } from "./plan_notes.ts";
import {
  isBuiltinStringStartsWith,
  isBuiltinTableIncludes,
} from "./planner_expr.ts";
import { containsAggregateAst } from "./planner_grouped.ts";
import {
  combinePredicates,
  compileSinglePredicate,
  flattenAnd,
  isCollationConflictField,
  rebuildAnd,
  toOrderBySpecs,
} from "./planner_predicate.ts";
import {
  buildFieldPolicy,
  buildSourcePredicate,
  fieldBlocker,
  fieldReason,
  type IndexSourceSpec,
  isGuaranteedStringField,
  NON_ARRAY_BUILTIN_FIELDS,
  type PlannedJoin,
  type ResidualPlan,
  readsSourceOnly,
  type SourceFieldPolicy,
  unwrapParens,
} from "./planner_source.ts";
import type {
  JoinEdge,
  JoinMode,
  JoinQuery,
  JoinSource,
  OrderBySpec,
  Predicate,
} from "./query_plan.ts";

function extractQualifiedSourceField(
  expr: LuaExpression,
  sourceIndexByName: Map<string, number>,
  policies: SourceFieldPolicy[],
  trace?: PlanTrace,
): { sourceIdx: number; field: string } | null {
  const segments: string[] = [];
  let cur = unwrapParens(expr);

  while (true) {
    if (cur.type === "PropertyAccess") {
      segments.push(cur.property);
      cur = unwrapParens(cur.object);
      continue;
    }
    if (cur.type === "TableAccess") {
      const key = unwrapParens((cur as LuaTableAccessExpression).key);
      if (key.type !== "String" || key.value.includes(".")) {
        trace?.why("not_a_field");
        return null;
      }
      segments.push(key.value);
      cur = unwrapParens(cur.object);
      continue;
    }
    if (cur.type === "Variable") {
      const sourceIdx = sourceIndexByName.get(cur.name);
      if (sourceIdx === undefined || segments.length === 0) {
        trace?.why("not_a_field");
        return null;
      }
      const field = segments.reverse().join(".");
      const blocker = fieldBlocker(policies[sourceIdx], field);
      if (blocker) {
        trace?.why(blocker);
        return null;
      }
      return { sourceIdx, field };
    }
    trace?.why(fieldReason(cur, null, policies[0]));
    return null;
  }
}

function collectReferencedJoinSources(
  node: unknown,
  sourceIndexByName: Map<string, number>,
  out = new Set<number>(),
): Set<number> {
  if (node === null || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const item of node) {
      collectReferencedJoinSources(item, sourceIndexByName, out);
    }
    return out;
  }
  const n = node as Record<string, any>;
  if (n.type === "Variable" && typeof n.name === "string") {
    const idx = sourceIndexByName.get(n.name);
    if (idx !== undefined) out.add(idx);
  }
  for (const key of Object.keys(n)) {
    if (key === "ctx" || key === "cell") continue;
    collectReferencedJoinSources(n[key], sourceIndexByName, out);
  }
  return out;
}

function tryExtractJoinEdge(
  expr: LuaExpression,
  sourceIndexByName: Map<string, number>,
  policies: SourceFieldPolicy[],
  env: LuaEnv,
  trace?: PlanTrace,
): { edge: JoinEdge; canThrow: boolean } | null {
  const e = unwrapParens(expr);

  if (e.type === "Binary" && e.operator === "==") {
    const left = extractQualifiedSourceField(
      e.left,
      sourceIndexByName,
      policies,
      trace,
    );
    const right = extractQualifiedSourceField(
      e.right,
      sourceIndexByName,
      policies,
      trace,
    );
    if (left && right && left.sourceIdx !== right.sourceIdx) {
      if (left.field.includes(".") || right.field.includes(".")) {
        trace?.why("unsupported_join_condition");
        return null;
      }
      return {
        edge: {
          left_source: left.sourceIdx,
          left_field: left.field,
          right_source: right.sourceIdx,
          right_field: right.field,
          mode: "eq" as JoinMode,
        },
        canThrow: false,
      };
    }
  }

  if (e.type === "FunctionCall" && (!e.orderBy || e.orderBy.length === 0)) {
    // Calls that turn out to have an edge's shape replace this reason below.
    trace?.why("function_call");
    // table.includes(a.arr, b.f)
    if (!e.name && e.args.length === 2 && isBuiltinTableIncludes(env)) {
      const prefix = unwrapParens(e.prefix);
      if (
        prefix.type === "PropertyAccess" &&
        prefix.property === "includes" &&
        unwrapParens(prefix.object).type === "Variable" &&
        (unwrapParens(prefix.object) as { name: string }).name === "table"
      ) {
        const arrRef = extractQualifiedSourceField(
          e.args[0],
          sourceIndexByName,
          policies,
          trace,
        );
        const valRef = extractQualifiedSourceField(
          e.args[1],
          sourceIndexByName,
          policies,
          trace,
        );
        if (arrRef && valRef && arrRef.sourceIdx !== valRef.sourceIdx) {
          if (
            NON_ARRAY_BUILTIN_FIELDS.has(arrRef.field) ||
            arrRef.field.includes(".") ||
            valRef.field.includes(".")
          ) {
            trace?.why("unsupported_join_condition");
            return null;
          }
          return {
            edge: {
              left_source: arrRef.sourceIdx,
              left_field: arrRef.field,
              right_source: valRef.sourceIdx,
              right_field: valRef.field,
              mode: "left_includes_right",
            },
            canThrow: false,
          };
        }
      }
    }

    // string.startsWith(a.f, b.g) or a.f:startsWith(b.g)
    if (isBuiltinStringStartsWith(env)) {
      let subjectExpr: LuaExpression | undefined;
      let prefixExpr: LuaExpression | undefined;

      if (!e.name && e.args.length === 2) {
        const prefix = unwrapParens(e.prefix);
        if (
          prefix.type === "PropertyAccess" &&
          prefix.property === "startsWith" &&
          unwrapParens(prefix.object).type === "Variable" &&
          (unwrapParens(prefix.object) as { name: string }).name === "string"
        ) {
          subjectExpr = e.args[0];
          prefixExpr = e.args[1];
        }
      } else if (e.name === "startsWith" && e.args.length === 1) {
        subjectExpr = e.prefix;
        prefixExpr = e.args[0];
      }

      if (subjectExpr && prefixExpr) {
        const left = extractQualifiedSourceField(
          subjectExpr,
          sourceIndexByName,
          policies,
          trace,
        );
        const right = extractQualifiedSourceField(
          prefixExpr,
          sourceIndexByName,
          policies,
          trace,
        );
        if (left && right && left.sourceIdx !== right.sourceIdx) {
          if (
            !isGuaranteedStringField(
              policies[left.sourceIdx].source,
              left.field,
            ) ||
            !isGuaranteedStringField(
              policies[right.sourceIdx].source,
              right.field,
            )
          ) {
            trace?.why("unsupported_join_condition");
            return null;
          }
          return {
            edge: {
              left_source: left.sourceIdx,
              left_field: left.field,
              right_source: right.sourceIdx,
              right_field: right.field,
              mode: "left_prefix_right",
            },
            canThrow: true,
          };
        }
      }
    }
  }

  return null;
}

export async function planJoinQuery(
  sources: {
    name: string;
    source: IndexSourceSpec;
    resolvedDataRootTags?: string[];
  }[],
  query: LuaCollectionQuery,
  env: LuaEnv,
  sf: LuaStackFrame,
  config: Config = new Config(),
  trace?: PlanTrace,
): Promise<PlannedJoin | null> {
  if (sources.some((s) => readsSourceOnly(s.source))) {
    trace?.warn("from", "kv_engine");
    trace?.warn("join", "kv_join");
    return null;
  }
  if (sources.length < 2) {
    trace?.warn("join", "no_join_edge");
    return null;
  }
  if (
    sources.some((s) => s.source.kind === "links" || Boolean(s.source.enricher))
  ) {
    trace?.warn("join", "join_source_unsupported");
    return null;
  }

  const sourceIndexByName = new Map<string, number>();
  for (let i = 0; i < sources.length; i++) {
    if (sourceIndexByName.has(sources[i].name)) {
      trace?.warn("join", "join_source_unsupported");
      return null;
    }
    sourceIndexByName.set(sources[i].name, i);
  }

  // Notes from here on are dropped if no edge turns up and the join leaves.
  const firstNote = trace?.notes.length ?? 0;
  const rowVars = new Set(sources.map((s) => s.name));
  const policies = sources.map((s) =>
    buildFieldPolicy(s.source, config, trace),
  );
  const perSourcePreds: Predicate[][] = sources.map(() => []);
  const edges: JoinEdge[] = [];
  const residualConjuncts: LuaExpression[] = [];
  let seenResidual = false;

  if (query.where) {
    const conjuncts = flattenAnd(query.where);
    for (const conjunct of conjuncts) {
      trace?.begin();
      const edgeMatch = tryExtractJoinEdge(
        conjunct,
        sourceIndexByName,
        policies,
        env,
        trace,
      );
      if (edgeMatch) {
        if (seenResidual && edgeMatch.canThrow) {
          residualConjuncts.push(conjunct);
          trace?.begin();
          trace?.keep("where", "short_circuit", conjunct);
        } else {
          edges.push(edgeMatch.edge);
        }
        continue;
      }

      const refs = collectReferencedJoinSources(conjunct, sourceIndexByName);
      if (refs.size === 1) {
        // Not an edge after all: only the single-source compile's reason counts.
        trace?.begin();
        const [srcIdx] = [...refs];
        const compiled = await compileSinglePredicate(
          conjunct,
          sources[srcIdx].name,
          rowVars,
          policies[srcIdx],
          env,
          sf,
        );
        // `execute_join` evaluates per-source predicates with `strict_errors = false`,
        // so only non-throwing single-source predicates push to `JoinSource.pred`.
        if (compiled && !compiled.canThrow) {
          perSourcePreds[srcIdx].push(compiled.pred);
          continue;
        }
        if (compiled) {
          trace?.begin();
          trace?.keep("where", "throws_in_join", conjunct);
        } else {
          trace?.keep("where", "unsupported_expression", conjunct);
        }
      } else {
        trace?.keep(
          "where",
          refs.size > 1
            ? "unsupported_join_condition"
            : "unsupported_expression",
          conjunct,
        );
      }

      seenResidual = true;
      residualConjuncts.push(conjunct);
    }
  }

  if (edges.length === 0) {
    if (trace) {
      trace.notes.length = firstNote;
      trace.warn("join", "no_join_edge");
    }
    return null;
  }

  const joinSources: JoinSource[] = sources.map((s, idx) => ({
    alias: s.name,
    pred: combinePredicates(
      buildSourcePredicate(s.source, s.resolvedDataRootTags),
      perSourcePreds[idx],
    ),
  }));

  const residualWhere = rebuildAnd(residualConjuncts);
  const collation = config.get<QueryCollationConfig>("queryCollation", {});
  const isGrouped =
    Boolean(query.groupBy) ||
    (query.select !== undefined &&
      containsAggregateAst(query.select, config)) ||
    (query.having !== undefined && containsAggregateAst(query.having, config));

  let pushedOrderBy: OrderBySpec[] = [];
  let residualOrderBy = query.orderBy;

  if (
    !residualWhere &&
    !isGrouped &&
    query.orderBy &&
    query.orderBy.length > 0
  ) {
    trace?.begin();
    const specs = toOrderBySpecs(
      query.orderBy,
      (expr) => {
        const ref = extractQualifiedSourceField(
          expr,
          sourceIndexByName,
          policies,
          trace,
        );
        if (!ref) return null;
        return {
          field: `${sources[ref.sourceIdx].name}.${ref.field}`,
          isNumeric: !isCollationConflictField(ref.field, collation),
        };
      },
      collation,
      trace,
    );
    if (specs) {
      pushedOrderBy = specs;
      residualOrderBy = undefined;
    } else {
      trace?.keep("order_by", "unsupported_expression");
    }
  } else if (query.orderBy && query.orderBy.length > 0) {
    trace?.warn(
      "order_by",
      residualWhere ? "after_lua_where" : "join_rows_in_lua",
    );
  }

  const residualDistinct = Boolean(query.select) && (query.distinct ?? false);
  let pushedLimit: number | null = null;
  let pushedOffset = 0;
  let residualLimit = query.limit;
  let residualOffset = query.offset;

  if (
    !residualWhere &&
    !residualOrderBy &&
    !isGrouped &&
    !residualDistinct &&
    !query.select
  ) {
    pushedLimit = query.limit ?? null;
    pushedOffset = query.offset ?? 0;
    residualLimit = undefined;
    residualOffset = undefined;
  }

  if (trace) {
    // The index engine never groups or projects join rows.
    if (query.groupBy) trace.warn("group_by", "join_rows_in_lua");
    if (query.having) trace.warn("having", "join_rows_in_lua");
    if (query.select) trace.warn("select", "join_rows_in_lua");
    if (residualDistinct) trace.warn("distinct", "after_lua_select");
    // The stage that keeps `limit` and `offset` in Lua, first in pipeline order.
    const after: PlanNoteReason = residualWhere
      ? "after_lua_where"
      : isGrouped
        ? "join_rows_in_lua"
        : residualOrderBy
          ? "after_lua_order_by"
          : "after_lua_select";
    if (residualLimit !== undefined) trace.warn("limit", after);
    if (residualOffset !== undefined) trace.warn("offset", after);
  }

  const plan: JoinQuery = {
    sources: joinSources,
    edges,
    order_by: pushedOrderBy,
    limit: pushedLimit,
    offset: pushedOffset,
  };

  const residual: ResidualPlan = {
    where: residualWhere,
    orderBy: residualOrderBy,
    groupBy: query.groupBy,
    having: query.having,
    select: query.select,
    limit: residualLimit,
    offset: residualOffset,
    distinct: residualDistinct,
    isEmpty:
      !residualWhere &&
      !residualOrderBy &&
      !query.groupBy &&
      !query.having &&
      !query.select &&
      residualLimit === undefined &&
      residualOffset === undefined &&
      !residualDistinct,
  };

  return { plan, residual };
}
