import type { QueryCollationConfig } from "../../../plug-api/types/config.ts";
import type { Config } from "../../config.ts";
import { getAggregateSpec } from "../../space_lua/aggregates.ts";
import type {
  LuaBinaryExpression,
  LuaExpression,
  LuaFunctionCallExpression,
  LuaUnaryExpression,
} from "../../space_lua/ast.ts";
import type {
  LuaCollectionQuery,
  LuaOrderBy,
} from "../../space_lua/query_collection.ts";
import type { LuaEnv, LuaStackFrame } from "../../space_lua/runtime.ts";
import type { PlanClause, PlanNoteReason, PlanTrace } from "./plan_notes.ts";
import {
  evalPushableLiteral,
  extractFieldPath,
  extractPushableField,
  tableSelectAsConstructor,
} from "./planner_expr.ts";
import {
  flattenAnd,
  flipComparisonOp,
  rootVariableName,
  toOrderBySpecs,
} from "./planner_predicate.ts";
import {
  type IndexSourceSpec,
  type MultiKeyProjectionInfo,
  NUMERIC_BUILTIN_FIELDS,
  type SourceFieldPolicy,
  unwrapParens,
} from "./planner_source.ts";
import type {
  AggregateOp,
  AggregateSelect,
  CompareOp,
  HavingPredicate,
  OrderBySpec,
  ProjectField,
} from "./query_plan.ts";

const INTERNAL_SCALAR_ALIAS = "__scalar";

const NUMERIC_AGGREGATES = new Set<AggregateOp>(["count", "sum", "avg"]);

const SUPPORTED_AGGREGATES = new Set<AggregateOp>([
  "count",
  "sum",
  "min",
  "max",
  "avg",
]);

function hasBuiltinAggregateOverride(name: string, config: Config): boolean {
  return config.get(`aggregates.${name}`, null) !== null;
}

export function containsAggregateAst(
  expr: LuaExpression,
  config: Config,
): boolean {
  const e = unwrapParens(expr);
  switch (e.type) {
    case "FilteredCall":
    case "AggregateCall":
      return true;
    case "FunctionCall": {
      const fc = e as LuaFunctionCallExpression;
      if (
        !fc.name &&
        fc.prefix.type === "Variable" &&
        getAggregateSpec(fc.prefix.name, config)
      ) {
        return true;
      }
      return fc.args.some((a) => containsAggregateAst(a, config));
    }
    case "Binary": {
      const bin = e as LuaBinaryExpression;
      return (
        containsAggregateAst(bin.left, config) ||
        containsAggregateAst(bin.right, config)
      );
    }
    case "Unary":
      return containsAggregateAst((e as LuaUnaryExpression).argument, config);
    case "TableConstructor":
      return e.fields.some((f) => {
        if (f.type === "PropField" || f.type === "ExpressionField") {
          return containsAggregateAst(f.value, config);
        }
        return (
          containsAggregateAst(f.key, config) ||
          containsAggregateAst(f.value, config)
        );
      });
    default:
      return false;
  }
}

type GroupEntryPlan = {
  rustField: string;
  luaName?: string;
};

type GroupPlanResult = {
  groupBy: string[];
  aggregates: AggregateSelect[];
  having: HavingPredicate[] | null;
  project: ProjectField[];
  orderBy: OrderBySpec[];
  scalarProjectAlias?: string;
  multiKeyProjection?: MultiKeyProjectionInfo;
};

function parseBuiltinAggCall(
  expr: LuaExpression,
  objectVariable: string | undefined,
  policy: SourceFieldPolicy,
  env: LuaEnv,
  config: Config,
  hasExplicitGroupVar: boolean,
): { op: AggregateOp; field: string | null } | null {
  const e = unwrapParens(expr);

  // `#group` counts rows in the current group
  if (
    hasExplicitGroupVar &&
    e.type === "Unary" &&
    (e as LuaUnaryExpression).operator === "#" &&
    unwrapParens((e as LuaUnaryExpression).argument).type === "Variable" &&
    (unwrapParens((e as LuaUnaryExpression).argument) as { name: string })
      .name === "group"
  ) {
    return { op: "count", field: null };
  }

  const trace = policy.trace;
  if (e.type === "FilteredCall" || e.type === "AggregateCall") {
    trace?.why("unsupported_aggregate");
    return null;
  }
  if (e.type !== "FunctionCall") return null;

  const fc = e as LuaFunctionCallExpression;
  if (fc.orderBy && fc.orderBy.length > 0) {
    trace?.why("unsupported_aggregate");
    return null;
  }
  if (fc.name || fc.prefix.type !== "Variable") {
    trace?.why("function_call");
    return null;
  }

  const name = fc.prefix.name;
  if (!SUPPORTED_AGGREGATES.has(name as AggregateOp)) {
    trace?.why(
      getAggregateSpec(name, config)
        ? "unsupported_aggregate"
        : "function_call",
    );
    return null;
  }
  if (hasBuiltinAggregateOverride(name, config)) {
    trace?.why("aggregate_overridden");
    return null;
  }

  const op = name as AggregateOp;
  if (op === "count") {
    if (fc.args.length === 0) {
      return { op: "count", field: null };
    }
    if (fc.args.length !== 1) {
      trace?.why("unsupported_aggregate");
      return null;
    }
    const arg = unwrapParens(fc.args[0]);
    if (
      arg.type === "Number" ||
      arg.type === "Boolean" ||
      arg.type === "String"
    ) {
      return { op: "count", field: null };
    }
    const field = extractPushableField(arg, objectVariable, policy, env);
    return field ? { op: "count", field } : null;
  }

  if (fc.args.length !== 1) {
    trace?.why("unsupported_aggregate");
    return null;
  }
  const field = extractPushableField(fc.args[0], objectVariable, policy, env);
  return field ? { op, field } : null;
}

type GroupRef = {
  field: string;
  isMultiKeyWhole?: boolean;
  isNumeric: boolean;
};

type ProjectedLookup = Map<string, { field: string; isNumeric: boolean }>;

/** State shared by the group-key, having, select and order stages of one grouped plan. */
type GroupPlanContext = {
  query: LuaCollectionQuery;
  policy: SourceFieldPolicy;
  env: LuaEnv;
  sf: LuaStackFrame;
  config: Config;
  trace: PlanTrace | undefined;
  groupPlan: GroupEntryPlan[];
  seenFields: Set<string>;
  reservedAliases: Set<string>;
  aggregates: AggregateSelect[];
  aggKeyMap: Map<string, { alias: string; op: AggregateOp }>;
  nextAggIdx: number;
};

export async function tryPlanGroupedQuery(
  source: IndexSourceSpec,
  policy: SourceFieldPolicy,
  query: LuaCollectionQuery,
  env: LuaEnv,
  sf: LuaStackFrame,
  config: Config,
  collation: QueryCollationConfig | undefined,
): Promise<GroupPlanResult | null> {
  // Each failing stage notes its own clause; the caller notes the rest.
  const trace = policy.trace;
  const groupClause: PlanClause = query.groupBy
    ? "group_by"
    : query.select
      ? "select"
      : "having";
  if (source.kind === "links" || source.enricher) {
    trace?.warn(groupClause, "no_pushdown_for_source");
    return null;
  }
  if (policy.hasMetatable) {
    trace?.warn(groupClause, "metatable_field");
    return null;
  }
  // Without `select`, Space Lua returns `{ key, group }` containing all item tables.
  if (!query.select) {
    trace?.warn(groupClause, "group_without_select");
    return null;
  }

  const ctx: GroupPlanContext = {
    query,
    policy,
    env,
    sf,
    config,
    trace,
    groupPlan: [],
    seenFields: new Set<string>(),
    reservedAliases: new Set<string>(["key"]),
    aggregates: [],
    aggKeyMap: new Map(),
    nextAggIdx: 0,
  };

  if (!planGroupKeys(ctx)) return null;
  const groupFields = ctx.groupPlan.map((g) => g.rustField);

  let having: HavingPredicate[] | null = null;
  if (query.having) {
    const planned = await planGroupHaving(ctx, query.having);
    if (!planned) return null;
    having = planned;
  }

  const selected = planGroupSelect(ctx, query.select);
  if (!selected) return null;
  const { project, scalarProjectAlias, multiKeyAliases, projectedLookup } =
    selected;

  let orderBy: OrderBySpec[] = [];
  if (query.orderBy && query.orderBy.length > 0) {
    const specs = planGroupOrder(
      ctx,
      query.orderBy,
      project,
      projectedLookup,
      groupFields,
      collation,
    );
    if (!specs) return null;
    orderBy = specs;
  }

  const multiKeyProjection: MultiKeyProjectionInfo | undefined =
    multiKeyAliases.length > 0 && ctx.groupPlan.length > 1
      ? {
          aliases: multiKeyAliases,
          keyNames: ctx.groupPlan.map((g) => g.luaName ?? ""),
          rustFields: groupFields,
        }
      : undefined;

  return {
    groupBy: groupFields,
    aggregates: ctx.aggregates,
    having,
    project,
    orderBy,
    scalarProjectAlias,
    multiKeyProjection,
  };
}

/** Plan the `group by` keys into the context; false when any key stays in Lua. */
function planGroupKeys(ctx: GroupPlanContext): boolean {
  const { query, policy, env, trace } = ctx;
  const entries = query.groupBy ?? [];

  for (const entry of entries) {
    trace?.begin();
    const field = extractPushableField(
      entry.expr,
      query.objectVariable,
      policy,
      env,
    );
    if (!field || ctx.seenFields.has(field)) {
      trace?.keep("group_by", "unsupported_expression", entry.expr);
      return false;
    }
    ctx.seenFields.add(field);
    ctx.reservedAliases.add(field);

    const unwrapped = unwrapParens(entry.expr);
    const derivedName =
      entry.alias ??
      (unwrapped.type === "Variable"
        ? unwrapped.name
        : unwrapped.type === "PropertyAccess"
          ? unwrapped.property
          : undefined);
    ctx.groupPlan.push({ rustField: field, luaName: derivedName });
  }
  return true;
}

function internAggregate(
  ctx: GroupPlanContext,
  op: AggregateOp,
  field: string | null,
): string {
  const k = `${op}:${field ?? "*"}`;
  const existing = ctx.aggKeyMap.get(k);
  if (existing) return existing.alias;
  let alias = `__agg_${ctx.nextAggIdx++}`;
  while (ctx.reservedAliases.has(alias)) {
    alias = `__agg_${ctx.nextAggIdx++}`;
  }
  ctx.reservedAliases.add(alias);
  ctx.aggregates.push({ alias, op, field });
  ctx.aggKeyMap.set(k, { alias, op });
  return alias;
}

function resolveGroupRef(
  ctx: GroupPlanContext,
  expr: LuaExpression,
  projectedLookup?: ProjectedLookup,
): GroupRef | null {
  const { query, policy, env, config, trace, groupPlan, seenFields } = ctx;
  const e = unwrapParens(expr);

  if (e.type === "Variable" && projectedLookup?.has(e.name)) {
    return projectedLookup.get(e.name)!;
  }

  const agg = parseBuiltinAggCall(
    e,
    query.objectVariable,
    policy,
    env,
    config,
    true,
  );
  if (agg) {
    const alias = internAggregate(ctx, agg.op, agg.field);
    return {
      field: alias,
      isNumeric: NUMERIC_AGGREGATES.has(agg.op),
    };
  }

  if (e.type === "Variable" && e.name === "key") {
    if (groupPlan.length === 1) {
      return {
        field: "key",
        isNumeric: NUMERIC_BUILTIN_FIELDS.has(groupPlan[0].rustField),
      };
    }
    return {
      field: "key",
      isMultiKeyWhole: groupPlan.length > 1,
      isNumeric: false,
    };
  }

  if (
    e.type === "TableAccess" &&
    unwrapParens(e.object).type === "Variable" &&
    (unwrapParens(e.object) as { name: string }).name === "key"
  ) {
    const kExpr = unwrapParens(e.key);
    if (
      kExpr.type === "Number" &&
      Number.isInteger(kExpr.value) &&
      kExpr.value >= 1 &&
      kExpr.value <= groupPlan.length
    ) {
      const g = groupPlan[kExpr.value - 1];
      return {
        field: g.rustField,
        isNumeric: NUMERIC_BUILTIN_FIELDS.has(g.rustField),
      };
    }
    if (kExpr.type === "String") {
      const matched = groupPlan.find((g) => g.luaName === kExpr.value);
      if (matched) {
        return {
          field: matched.rustField,
          isNumeric: NUMERIC_BUILTIN_FIELDS.has(matched.rustField),
        };
      }
    }
    trace?.why("not_grouped_field");
    return null;
  }

  if (
    e.type === "PropertyAccess" &&
    unwrapParens(e.object).type === "Variable" &&
    (unwrapParens(e.object) as { name: string }).name === "key"
  ) {
    const matched = groupPlan.find((g) => g.luaName === e.property);
    if (matched) {
      return {
        field: matched.rustField,
        isNumeric: NUMERIC_BUILTIN_FIELDS.has(matched.rustField),
      };
    }
    trace?.why("not_grouped_field");
    return null;
  }

  if (e.type === "Variable") {
    const matched = groupPlan.find((g) => g.luaName === e.name);
    if (matched) {
      return {
        field: matched.rustField,
        isNumeric: NUMERIC_BUILTIN_FIELDS.has(matched.rustField),
      };
    }
  }

  // Qualified `p.status` inside grouped select/having resolves to firstItem[status]
  // which equals the group field if and only if `status` is one of `groupFields`.
  const itemField = extractFieldPath(e, query.objectVariable, env, false);
  if (itemField && seenFields.has(itemField)) {
    return {
      field: itemField,
      isNumeric: NUMERIC_BUILTIN_FIELDS.has(itemField),
    };
  }

  // Calls already got their reason from `parseBuiltinAggCall`.
  if (
    e.type !== "FunctionCall" &&
    e.type !== "FilteredCall" &&
    e.type !== "AggregateCall"
  ) {
    trace?.why("not_grouped_field");
  }
  return null;
}

/** Plan the `having` conjuncts; null when any conjunct stays in Lua. */
async function planGroupHaving(
  ctx: GroupPlanContext,
  havingExpr: LuaExpression,
): Promise<HavingPredicate[] | null> {
  const { query, env, sf, trace, groupPlan } = ctx;
  const conjuncts = flattenAnd(havingExpr);
  const having: HavingPredicate[] = [];
  for (const c of conjuncts) {
    trace?.begin();
    const uc = unwrapParens(c);
    if (uc.type !== "Binary") {
      trace?.keep("having", "unsupported_expression", c);
      return null;
    }
    const bin = uc as LuaBinaryExpression;
    const rawOp = bin.operator === "!=" ? "~=" : bin.operator;
    const opMap: Record<string, CompareOp> = {
      "==": "eq",
      "~=": "ne",
      "<": "lt",
      "<=": "le",
      ">": "gt",
      ">=": "ge",
    };
    if (!(rawOp in opMap)) {
      trace?.keep("having", "unsupported_operator", c);
      return null;
    }

    let ref = resolveGroupRef(ctx, bin.left);
    let litExpr = bin.right;
    let effectiveOp = rawOp;

    if (!ref || ref.isMultiKeyWhole) {
      ref = resolveGroupRef(ctx, bin.right);
      litExpr = bin.left;
      effectiveOp = flipComparisonOp(rawOp);
    }
    if (!ref || ref.isMultiKeyWhole) {
      trace?.keep("having", "not_grouped_field", c);
      return null;
    }

    const rowVars = new Set(
      query.objectVariable
        ? [query.objectVariable, "key", "group"]
        : ["key", "group"],
    );
    for (const g of groupPlan) {
      if (g.luaName) rowVars.add(g.luaName);
    }
    const lit = await evalPushableLiteral(litExpr, rowVars, env, sf, trace);
    if (!lit.ok) {
      trace?.keep("having", "non_literal_value", c);
      return null;
    }
    if (
      (effectiveOp === "<" ||
        effectiveOp === "<=" ||
        effectiveOp === ">" ||
        effectiveOp === ">=") &&
      typeof lit.value !== "string" &&
      typeof lit.value !== "number"
    ) {
      trace?.keep("having", "unsupported_range_value", c);
      return null;
    }

    having.push({
      alias: ref.field,
      op: opMap[effectiveOp],
      value: lit.value,
    });
  }
  return having;
}

type GroupSelectPlan = {
  project: ProjectField[];
  scalarProjectAlias: string | undefined;
  multiKeyAliases: string[];
  projectedLookup: ProjectedLookup;
};

/** Plan the grouped `select`; null when it stays in Lua. */
function planGroupSelect(
  ctx: GroupPlanContext,
  selectExpr: LuaExpression,
): GroupSelectPlan | null {
  const { trace } = ctx;
  const project: ProjectField[] = [];
  let scalarProjectAlias: string | undefined;
  const multiKeyAliases: string[] = [];
  const projectedLookup: ProjectedLookup = new Map();

  const sel = unwrapParens(selectExpr);
  if (sel.type === "TableConstructor") {
    const seenAliases = new Set<string>();
    for (const field of sel.fields) {
      trace?.begin();
      if (field.type !== "PropField" || seenAliases.has(field.key)) {
        trace?.keep("select", "select_shape", sel);
        return null;
      }
      seenAliases.add(field.key);

      const ref = resolveGroupRef(ctx, field.value);
      if (!ref) {
        trace?.keep("select", "not_grouped_field", field.value);
        return null;
      }
      if (ref.isMultiKeyWhole) {
        multiKeyAliases.push(field.key);
      }
      project.push({ alias: field.key, field: ref.field });
      projectedLookup.set(field.key, {
        field: field.key,
        isNumeric: ref.isNumeric,
      });
    }
  } else {
    trace?.begin();
    const ref = resolveGroupRef(ctx, sel);
    if (!ref) {
      trace?.keep("select", "not_grouped_field", sel);
      return null;
    }
    if (ref.isMultiKeyWhole) {
      multiKeyAliases.push(INTERNAL_SCALAR_ALIAS);
    }
    scalarProjectAlias = INTERNAL_SCALAR_ALIAS;
    project.push({ alias: INTERNAL_SCALAR_ALIAS, field: ref.field });
  }
  return { project, scalarProjectAlias, multiKeyAliases, projectedLookup };
}

/** Plan the grouped `order by`; null when it stays in Lua. */
function planGroupOrder(
  ctx: GroupPlanContext,
  orderByExprs: LuaOrderBy[],
  project: ProjectField[],
  projectedLookup: ProjectedLookup,
  groupFields: string[],
  collation: QueryCollationConfig | undefined,
): OrderBySpec[] | null {
  const { trace, groupPlan } = ctx;
  const projectedTargets = new Map<string, string>(
    project.map((p) => [p.alias, p.field]),
  );
  trace?.begin();
  const specs = toOrderBySpecs(
    orderByExprs,
    (expr) => {
      const e = unwrapParens(expr);
      if (e.type === "Variable" && projectedLookup.has(e.name)) {
        return projectedLookup.get(e.name)!;
      }
      const rootVar = rootVariableName(e);
      if (rootVar && projectedTargets.has(rootVar)) {
        trace?.why("order_by_projected");
        return null;
      }
      const ref = resolveGroupRef(ctx, e);
      if (!ref) return null;
      // Rust `lookup_grouped_val` checks `proj_map` before `group_map`; if a
      // `select` alias shadows the referenced group field with a different
      // value, keep the grouped query residual to preserve Space Lua scoping.
      const projTarget = projectedTargets.get(ref.field);
      if (projTarget !== undefined && projTarget !== ref.field) {
        const singleKeyEquiv =
          groupPlan.length === 1 &&
          (ref.field === "key" || ref.field === groupFields[0]) &&
          (projTarget === "key" || projTarget === groupFields[0]);
        if (!singleKeyEquiv) {
          trace?.why("order_by_projected");
          return null;
        }
      }
      return ref;
    },
    collation,
    trace,
  );
  if (!specs) {
    trace?.keep("order_by", "unsupported_expression");
    return null;
  }
  return specs;
}

/** Note every clause of a grouped query left to Lua that has no note yet. */
export function noteGroupedResidual(
  trace: PlanTrace,
  query: LuaCollectionQuery,
  reason: PlanNoteReason,
): void {
  const parts: [PlanClause, boolean][] = [
    ["group_by", Boolean(query.groupBy?.length)],
    ["having", query.having !== undefined],
    ["select", query.select !== undefined],
    ["distinct", query.select !== undefined && Boolean(query.distinct)],
    ["order_by", Boolean(query.orderBy?.length)],
    ["limit", query.limit !== undefined],
    ["offset", query.offset !== undefined],
  ];
  for (const [clause, present] of parts) {
    if (present && !trace.notes.some((n) => n.clause === clause)) {
      trace.warn(clause, reason);
    }
  }
}

export function tryPlanSelectFields(
  selectExpr: LuaExpression,
  objectVariable: string | undefined,
  policy: SourceFieldPolicy,
  env: LuaEnv,
): { project: ProjectField[]; scalarProjectAlias?: string } | null {
  const unwrapped = unwrapParens(selectExpr);
  const sel =
    tableSelectAsConstructor(unwrapped, objectVariable, env) ?? unwrapped;
  if (sel.type === "TableConstructor") {
    const seenKeys = new Set<string>();
    const project: ProjectField[] = [];
    for (const f of sel.fields) {
      if (f.type !== "PropField" || seenKeys.has(f.key)) {
        policy.trace?.why("select_shape");
        return null;
      }
      seenKeys.add(f.key);
      const field = extractPushableField(f.value, objectVariable, policy, env);
      if (!field) return null;
      project.push({ alias: f.key, field });
    }
    return { project };
  }

  const singleField = extractPushableField(sel, objectVariable, policy, env);
  if (singleField) {
    return {
      project: [{ alias: INTERNAL_SCALAR_ALIAS, field: singleField }],
      scalarProjectAlias: INTERNAL_SCALAR_ALIAS,
    };
  }
  return null;
}
