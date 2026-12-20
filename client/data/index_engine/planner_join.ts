import type { QueryCollationConfig } from "../../../plug-api/types/config.ts";
import { unwrapParens, type LuaExpression } from "../../space_lua/ast.ts";
import { walkLuaAst } from "../../space_lua/ast_walk.ts";
import {
  containsAggregate,
  type LuaCollectionQuery,
} from "../../space_lua/query_collection.ts";
import type { LuaEnv, LuaStackFrame } from "../../space_lua/runtime.ts";
import { NO_TRACE, type PlanNoteReason, type PlanTrace } from "./plan_notes.ts";
import {
  fieldSegments,
  isBuiltinStringStartsWith,
  isBuiltinTableIncludes,
} from "./planner_expr.ts";
import { planFieldProjection } from "./planner_grouped.ts";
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
  isGuaranteedStringField,
  type JoinPlan,
  NON_ARRAY_BUILTIN_FIELDS,
  type PlanContext,
  type PreparedSource,
  type ResidualPlan,
  reshapesRows,
  type SourceFieldPolicy,
  isVariableNamed,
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
  trace: PlanTrace,
): { sourceIdx: number; field: string } | null {
  const segments = fieldSegments(expr);
  if (!segments) {
    trace.why("not_a_field");
    return null;
  }
  const { root, path } = segments;
  if (root.type !== "Variable") {
    trace.why(fieldReason(root, null, policies[0]));
    return null;
  }
  const sourceIdx = sourceIndexByName.get(root.name);
  if (sourceIdx === undefined || path.length === 0) {
    trace.why("not_a_field");
    return null;
  }
  const field = path.join(".");
  const blocker = fieldBlocker(policies[sourceIdx], field);
  if (blocker) {
    trace.why(blocker);
    return null;
  }
  return { sourceIdx, field };
}

function collectReferencedJoinSources(
  node: unknown,
  sourceIndexByName: Map<string, number>,
): Set<number> {
  const out = new Set<number>();
  walkLuaAst(node, (n) => {
    if (n.type === "Variable") {
      const idx = sourceIndexByName.get(n.name);
      if (idx !== undefined) out.add(idx);
    }
    return false;
  });
  return out;
}

function tryExtractJoinEdge(
  expr: LuaExpression,
  sourceIndexByName: Map<string, number>,
  policies: SourceFieldPolicy[],
  env: LuaEnv,
  trace: PlanTrace,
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
        trace.why("unsupported_join_condition");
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
    trace.why("function_call");
    // table.includes(a.arr, b.f)
    if (!e.name && e.args.length === 2 && isBuiltinTableIncludes(env)) {
      const prefix = unwrapParens(e.prefix);
      if (
        prefix.type === "PropertyAccess" &&
        prefix.property === "includes" &&
        isVariableNamed(prefix.object, "table")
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
            trace.why("unsupported_join_condition");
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
          isVariableNamed(prefix.object, "string")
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
            trace.why("unsupported_join_condition");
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

/** A join source: the name the query binds it to, prepared to plan. */
export type NamedSource = PreparedSource & { name: string };

export async function planJoinQuery(
  sources: NamedSource[],
  query: LuaCollectionQuery,
  env: LuaEnv,
  sf: LuaStackFrame,
  ctx: PlanContext,
): Promise<JoinPlan | null> {
  const { config, trace = NO_TRACE } = ctx;
  if (!ctx.pushdown) {
    trace.warn("from", "kv_engine");
    trace.warn("join", "kv_join");
    return null;
  }
  if (sources.length < 2) {
    trace.warn("join", "no_join_edge");
    return null;
  }
  if (sources.some((s) => reshapesRows(s.spec))) {
    trace.warn("join", "join_source_unsupported");
    return null;
  }

  const sourceIndexByName = new Map<string, number>();
  for (let i = 0; i < sources.length; i++) {
    if (sourceIndexByName.has(sources[i].name)) {
      trace.warn("join", "join_source_unsupported");
      return null;
    }
    sourceIndexByName.set(sources[i].name, i);
  }

  // Notes from here on are dropped if no edge turns up and the join leaves.
  const firstNote = trace.notes.length;
  const rowVars = new Set(sources.map((s) => s.name));
  const policies = sources.map((s) =>
    buildFieldPolicy(s.spec, s.rows, config, trace),
  );
  const perSourcePreds: Predicate[][] = sources.map(() => []);
  const edges: JoinEdge[] = [];
  const residualConjuncts: LuaExpression[] = [];
  let seenResidual = false;

  if (query.where) {
    const conjuncts = flattenAnd(query.where);
    for (const conjunct of conjuncts) {
      trace.begin();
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
          trace.begin();
          trace.keep("where", "short_circuit", conjunct);
        } else {
          edges.push(edgeMatch.edge);
        }
        continue;
      }

      const refs = collectReferencedJoinSources(conjunct, sourceIndexByName);
      if (refs.size === 1) {
        // Not an edge after all: only the single-source compile's reason counts.
        trace.begin();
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
          trace.begin();
          trace.keep("where", "throws_in_join", conjunct);
        } else {
          trace.keep("where", "unsupported_expression", conjunct);
        }
      } else {
        trace.keep(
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
    trace.notes.length = firstNote;
    trace.warn("join", "no_join_edge");
    return null;
  }

  const joinSources: JoinSource[] = sources.map((s, idx) => ({
    alias: s.name,
    pred: combinePredicates(
      buildSourcePredicate(s.spec, s.dataRootTags),
      perSourcePreds[idx],
    ),
  }));

  const residualWhere = rebuildAnd(residualConjuncts);
  const collation = config.get<QueryCollationConfig>("queryCollation", {});
  const isGrouped =
    Boolean(query.groupBy) ||
    (query.select !== undefined && containsAggregate(query.select, config)) ||
    (query.having !== undefined && containsAggregate(query.having, config));

  let pushedOrderBy: OrderBySpec[] = [];
  let residualOrderBy = query.orderBy;

  if (
    !residualWhere &&
    !isGrouped &&
    query.orderBy &&
    query.orderBy.length > 0
  ) {
    trace.begin();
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
      trace.keep("order_by", "unsupported_expression");
    }
  } else if (query.orderBy && query.orderBy.length > 0) {
    trace.warn(
      "order_by",
      residualWhere ? "after_lua_where" : "join_rows_in_lua",
    );
  }

  const projection =
    query.select &&
    !residualWhere &&
    !residualOrderBy &&
    !isGrouped &&
    !query.having
      ? planFieldProjection(unwrapParens(query.select), trace, (expr) => {
          const ref = extractQualifiedSourceField(
            expr,
            sourceIndexByName,
            policies,
            trace,
          );
          // A missing parent can raise in Lua. Only read top-level fields here.
          if (!ref || ref.field.includes(".")) return null;
          return `${sources[ref.sourceIdx].name}.${ref.field}`;
        })
      : null;
  const residualSelect = projection ? undefined : query.select;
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

  // Lua normalizes missing columns across the whole result before distinct and slicing.
  if (query.groupBy) trace.warn("group_by", "join_rows_in_lua");
  if (query.having) trace.warn("having", "join_rows_in_lua");
  if (residualSelect) trace.warn("select", "join_rows_in_lua");
  if (residualDistinct)
    trace.warn("distinct", projection ? "join_projection" : "after_lua_select");
  // The stage that keeps `limit` and `offset` in Lua, first in pipeline order.
  const after: PlanNoteReason = residualWhere
    ? "after_lua_where"
    : isGrouped
      ? "join_rows_in_lua"
      : residualOrderBy
        ? "after_lua_order_by"
        : projection
          ? "join_projection"
          : "after_lua_select";
  if (residualLimit !== undefined) trace.warn("limit", after);
  if (residualOffset !== undefined) trace.warn("offset", after);

  // A hint, since older engines and incomplete columns still need Lua's
  // normalization, distinct and slice over the entire projection.
  const offset = query.offset ?? 0;
  const distinctLimit =
    projection &&
    residualDistinct &&
    query.limit != null &&
    Number.isSafeInteger(query.limit) &&
    query.limit > 0 &&
    Number.isSafeInteger(offset) &&
    offset >= 0 &&
    !projection.project.some(
      ({ alias }) => alias === "_isWidget" || alias === "__proto__",
    )
      ? query.limit + offset
      : undefined;
  const plan: JoinQuery = {
    sources: joinSources,
    edges,
    ...(projection ? { project: projection.project } : {}),
    order_by: pushedOrderBy,
    ...(distinctLimit && distinctLimit <= 128
      ? { distinct_limit: distinctLimit, omit_total: true }
      : {}),
    ...(pushedLimit !== null && !pushedOrderBy.length
      ? { omit_total: true }
      : {}),
    limit: pushedLimit,
    offset: pushedOffset,
  };

  const residual: ResidualPlan = {
    where: residualWhere,
    orderBy: residualOrderBy,
    groupBy: query.groupBy,
    having: query.having,
    select: residualSelect,
    scalarProjectAlias: projection?.scalarProjectAlias,
    limit: residualLimit,
    offset: residualOffset,
    distinct: residualDistinct,
    isEmpty:
      !residualWhere &&
      !residualOrderBy &&
      !query.groupBy &&
      !query.having &&
      !residualSelect &&
      residualLimit === undefined &&
      residualOffset === undefined &&
      !residualDistinct,
  };

  return { plan, residual };
}
