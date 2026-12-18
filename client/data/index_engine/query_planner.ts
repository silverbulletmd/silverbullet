import type { QueryCollationConfig } from "../../../plug-api/types/config.ts";
import { Config } from "../../config.ts";
import type { LuaExpression } from "../../space_lua/ast.ts";
import type { LuaCollectionQuery } from "../../space_lua/query_collection.ts";
import type { LuaEnv, LuaStackFrame } from "../../space_lua/runtime.ts";
import type { PlanNoteReason, PlanTrace } from "./plan_notes.ts";
import { extractPushableField } from "./planner_expr.ts";
import {
  containsAggregateAst,
  noteGroupedResidual,
  tryPlanGroupedQuery,
  tryPlanSelectFields,
} from "./planner_grouped.ts";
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
  type IndexSourceSpec,
  type ResidualPlan,
  readsSourceOnly,
  unwrapParens,
} from "./planner_source.ts";
import type {
  OrderBySpec,
  Predicate,
  ProjectField,
  SingleQuery,
} from "./query_plan.ts";

export async function planSingleQuery(
  source: IndexSourceSpec,
  query: LuaCollectionQuery,
  env: LuaEnv,
  sf: LuaStackFrame,
  config: Config = new Config(),
  resolvedDataRootTags?: string[],
  trace?: PlanTrace,
): Promise<{ plan: SingleQuery; residual: ResidualPlan }> {
  if (readsSourceOnly(source)) {
    trace?.warn("from", "kv_engine");
    const { where, orderBy, groupBy, having, select, limit, offset } = query;
    const distinct = query.distinct ?? false;
    return {
      plan: { pred: buildSourcePredicate(source, resolvedDataRootTags) },
      residual: {
        where,
        orderBy,
        groupBy,
        having,
        select,
        limit,
        offset,
        distinct,
        isEmpty:
          !where &&
          !orderBy?.length &&
          !groupBy &&
          !having &&
          !select &&
          limit === undefined &&
          offset === undefined &&
          !distinct,
      },
    };
  }
  const policy = buildFieldPolicy(source, config, trace);
  const collation = config.get<QueryCollationConfig>("queryCollation", {});
  const rowVars = new Set<string>(
    query.objectVariable ? [query.objectVariable] : [],
  );

  const pushedPreds: Predicate[] = [];
  const residualConjuncts: LuaExpression[] = [];
  let seenResidual = false;

  const hasPostFilterProjection =
    source.kind === "links" || Boolean(source.enricher);

  if (query.where) {
    const conjuncts = flattenAnd(query.where);
    for (const conjunct of conjuncts) {
      trace?.begin();
      const compiled = hasPostFilterProjection
        ? null
        : await compileSinglePredicate(
            conjunct,
            query.objectVariable,
            rowVars,
            policy,
            env,
            sf,
          );
      // Short-circuit parity: potentially-throwing predicates (`<`, `startsWith`)
      // must never run ahead of an earlier unpushable residual conjunct.
      if (compiled && !(seenResidual && compiled.canThrow)) {
        pushedPreds.push(compiled.pred);
      } else {
        seenResidual = true;
        residualConjuncts.push(conjunct);
        if (compiled) {
          // It compiled; drop reasons left by forms tried along the way.
          trace?.begin();
          trace?.keep("where", "short_circuit", conjunct);
        } else {
          trace?.keep(
            "where",
            hasPostFilterProjection
              ? "no_pushdown_for_source"
              : "unsupported_expression",
            conjunct,
          );
        }
      }
    }
  }

  const residualWhere = rebuildAnd(residualConjuncts);
  const basePred = buildSourcePredicate(source, resolvedDataRootTags);
  const combinedPred = combinePredicates(basePred, pushedPreds);

  const isGrouped =
    Boolean(query.groupBy) ||
    (query.select !== undefined &&
      containsAggregateAst(query.select, config)) ||
    (query.having !== undefined && containsAggregateAst(query.having, config));

  if (isGrouped) {
    const grouped = !residualWhere
      ? await tryPlanGroupedQuery(
          source,
          policy,
          query,
          env,
          sf,
          config,
          collation,
        )
      : null;

    if (grouped) {
      const plan: SingleQuery = {
        pred: combinedPred,
        group_by: grouped.groupBy,
        aggregates: grouped.aggregates,
        having: grouped.having,
        project: grouped.project,
        order_by: grouped.orderBy,
        distinct: query.distinct ?? false,
        limit: query.limit ?? null,
        offset: query.offset ?? 0,
        strict_errors: true,
      };
      return {
        plan,
        residual: {
          distinct: false,
          isEmpty: true,
          scalarProjectAlias: grouped.scalarProjectAlias,
          multiKeyProjection: grouped.multiKeyProjection,
        },
      };
    }

    if (trace) {
      noteGroupedResidual(
        trace,
        query,
        residualWhere ? "after_lua_where" : "grouped_in_lua",
      );
    }
    const residual: ResidualPlan = {
      where: residualWhere,
      groupBy: query.groupBy,
      having: query.having,
      orderBy: query.orderBy,
      select: query.select,
      limit: query.limit,
      offset: query.offset,
      distinct: query.distinct ?? false,
      isEmpty: false,
    };
    return {
      plan: { pred: combinedPred, strict_errors: true },
      residual,
    };
  }

  // Non-grouped query: `orderBy`
  let pushedOrderBy: OrderBySpec[] | undefined;
  let residualOrderBy = query.orderBy;

  if (!residualWhere && query.orderBy && query.orderBy.length > 0) {
    trace?.begin();
    const specs = toOrderBySpecs(
      query.orderBy,
      (expr) => {
        const field = extractPushableField(
          expr,
          query.objectVariable,
          policy,
          env,
        );
        if (!field) return null;
        return {
          field,
          isNumeric: !isCollationConflictField(field, collation),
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
  } else if (!query.orderBy || query.orderBy.length === 0) {
    residualOrderBy = undefined;
  } else {
    trace?.warn("order_by", "after_lua_where");
  }

  // Non-grouped `select` & `distinct`
  let pushedProject: ProjectField[] | null | undefined;
  let residualSelect = query.select;
  let scalarProjectAlias: string | undefined;
  let pushedDistinct = false;
  let residualDistinct = false;
  let selectIsRow = false;

  if (query.select) {
    // Ungrouped `orderBy` runs before `select` on full rows; if `orderBy` or
    // `where` stays residual, keep `select` residual too.
    const sel = unwrapParens(query.select);
    if (
      sel.type === "Variable" &&
      sel.name === query.objectVariable &&
      !hasPostFilterProjection &&
      !policy.hasMetatable
    ) {
      // The row itself: nothing to compute, but only Lua compares whole
      // objects for `distinct`
      residualSelect = undefined;
      residualDistinct = query.distinct ?? false;
      selectIsRow = true;
    } else if (!residualWhere && !residualOrderBy) {
      trace?.begin();
      const selPlan = tryPlanSelectFields(
        query.select,
        query.objectVariable,
        policy,
        env,
      );
      if (selPlan) {
        pushedProject = selPlan.project;
        scalarProjectAlias = selPlan.scalarProjectAlias;
        residualSelect = undefined;
        pushedDistinct = query.distinct ?? false;
      } else {
        trace?.keep("select", "unsupported_expression", query.select);
      }
    } else {
      trace?.warn(
        "select",
        residualWhere ? "after_lua_where" : "after_lua_order_by",
      );
    }
    if (residualSelect || selectIsRow) {
      residualDistinct = query.distinct ?? false;
    }
  }

  // `limit` / `offset` can only push when no residual stage alters cardinality or order.
  let pushedLimit: number | null | undefined;
  let pushedOffset = 0;
  let residualLimit = query.limit;
  let residualOffset = query.offset;

  if (
    !hasPostFilterProjection &&
    !residualWhere &&
    !residualOrderBy &&
    !residualDistinct &&
    (!residualSelect || !pushedDistinct)
  ) {
    if (!residualSelect || residualDistinct === false) {
      pushedLimit = query.limit ?? null;
      pushedOffset = query.offset ?? 0;
      residualLimit = undefined;
      residualOffset = undefined;
    }
  }

  if (trace) {
    // The stage that keeps `distinct`, `limit` and `offset` in Lua, first in pipeline order.
    const after: PlanNoteReason = hasPostFilterProjection
      ? "no_pushdown_for_source"
      : residualWhere
        ? "after_lua_where"
        : residualOrderBy
          ? "after_lua_order_by"
          : selectIsRow
            ? "whole_object_distinct"
            : "after_lua_select";
    if (residualDistinct) {
      trace.warn(
        "distinct",
        after === "no_pushdown_for_source" ? "after_lua_select" : after,
      );
    }
    if (residualLimit !== undefined) trace.warn("limit", after);
    if (residualOffset !== undefined) trace.warn("offset", after);
  }

  const residual: ResidualPlan = {
    where: residualWhere,
    orderBy: residualOrderBy,
    select: residualSelect,
    limit: residualLimit,
    offset: residualOffset,
    distinct: residualDistinct,
    isEmpty:
      !residualWhere &&
      !residualOrderBy &&
      !residualSelect &&
      residualLimit === undefined &&
      residualOffset === undefined &&
      !residualDistinct,
    scalarProjectAlias,
  };

  const plan: SingleQuery = {
    pred: combinedPred,
    ...(pushedOrderBy ? { order_by: pushedOrderBy } : {}),
    limit: pushedLimit,
    offset: pushedOffset,
    distinct: pushedDistinct,
    ...(pushedProject ? { project: pushedProject } : {}),
    strict_errors: true,
  };

  return { plan, residual };
}
