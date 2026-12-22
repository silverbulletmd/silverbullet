import { compareCollated } from "../../plug-api/lib/collation.ts";
import type { QueryCollationConfig } from "../../plug-api/types/config.ts";
import type { KvKey } from "../../plug-api/types/datastore.ts";
import { Config } from "../config.ts";
import type { DataStore } from "../data/datastore.ts";
import type { KvPrimitives } from "../data/kv_primitives.ts";
import { executeAggregate, getAggregateSpec } from "./aggregates.ts";
import type {
  LuaAggregateCallExpression,
  LuaBinaryExpression,
  LuaDynamicField,
  LuaExpression,
  LuaExpressionField,
  LuaFilteredCallExpression,
  LuaFunctionBody,
  LuaFunctionCallExpression,
  LuaParenthesizedExpression,
  LuaPropField,
  LuaUnaryExpression,
} from "./ast.ts";
import { evalExpression } from "./compiler/compile.ts";
import { isWidgetValue } from "./fragment.ts";
import { isTaggedFloat, untagNumber } from "./numeric.ts";
import { RowEnv } from "./query_env.ts";
import { luaOp } from "./operators.ts";
import { isPromise } from "./rp.ts";
import {
  jsToLuaValue,
  LuaEnv,
  LuaFunction,
  LuaRuntimeError,
  LuaStackFrame,
  LuaTable,
  type LuaValue,
  luaCall,
  luaGet,
  luaKeys,
  luaTruthy,
  singleResult,
} from "./runtime.ts";
import { isSqlNull, SLIQ_NULL } from "./sliq_null.ts";
import { asyncMergeSort } from "./util.ts";

// Implicit single group map key (aggregates without `group by`)
const IMPLICIT_GROUP_KEY: unique symbol = Symbol("implicit-group");

// Build environment for post-`group by` clauses. Injects `key` and `group`
// as top-level variables. Unpacks first group item fields and group-by key
// fields as locals so that bare field access works after grouping.
function buildGroupItemEnv(
  objectVariable: string | undefined,
  groupByNames: string[] | undefined,
  item: any,
  parentGlobals: LuaEnv,
  sf: LuaStackFrame,
): LuaEnv {
  const itemEnv = new LuaEnv(parentGlobals);
  itemEnv.setLocal("_", item);
  if (item instanceof LuaTable) {
    const keyVal = item.rawGet("key");
    const groupVal = item.rawGet("group");
    const firstItem =
      groupVal instanceof LuaTable ? groupVal.rawGet(1) : undefined;

    if (firstItem) {
      for (const k of luaKeys(firstItem)) {
        if (typeof k !== "string") continue;
        itemEnv.setLocal(k, luaGet(firstItem, k, sf.astCtx ?? null, sf));
      }
    }

    if (objectVariable) {
      itemEnv.setLocal(objectVariable, firstItem ?? item);
    }
    if (keyVal !== undefined) {
      itemEnv.setLocal("key", keyVal);
    }
    if (groupVal !== undefined) {
      itemEnv.setLocal("group", groupVal);
    }

    if (keyVal instanceof LuaTable) {
      for (const k of luaKeys(keyVal)) {
        if (typeof k !== "string") continue;
        itemEnv.setLocal(k, luaGet(keyVal, k, sf.astCtx ?? null, sf));
      }
    }

    if (groupByNames && groupByNames.length > 0) {
      if (!(keyVal instanceof LuaTable)) {
        for (const gbn of groupByNames) {
          itemEnv.setLocal(gbn, keyVal);
        }
      } else {
        // Ensure every alias is bound even if `luaKeys` missed it
        for (const gbn of groupByNames) {
          const v = keyVal.rawGet(gbn);
          if (v !== undefined) {
            itemEnv.setLocal(gbn, v);
          }
        }
      }
    }
  }
  return itemEnv;
}

/**
 * When `objectVariable` is NOT set: item fields are unpacked as locals
 * and shadow any globals. The item is also bound to `_`.
 *
 * When `objectVariable` IS set: only the object variable is bound.
 * Item fields are NOT unpacked - the user opted into qualified access
 * (e.g. `p.name`) and bare names must resolve from the parent env.
 */
function buildItemEnvLocal(
  objectVariable: string | undefined,
  item: any,
  env: LuaEnv,
  sf: LuaStackFrame,
): LuaEnv {
  const itemEnv = new LuaEnv(env);
  if (objectVariable) {
    itemEnv.setLocal(objectVariable, item);
  } else {
    itemEnv.setLocal("_", item);
    if (item instanceof LuaTable) {
      for (const key of luaKeys(item)) {
        itemEnv.setLocal(key, luaGet(item, key, sf.astCtx ?? null, sf));
      }
    } else if (typeof item === "object" && item !== null) {
      for (const key of luaKeys(item)) {
        itemEnv.setLocal(key, luaGet(item, key, sf.astCtx ?? null, sf));
      }
    }
  }
  return itemEnv;
}

export { buildItemEnvLocal as buildItemEnv };

/**
 * Per-row environments for evaluating `exprs`. One env is reused row after
 * row unless an expression could keep it beyond its row (a closure or a
 * nested query might) or an earlier row is still evaluating; such rows get
 * a fresh env.
 */
class RowEnvs {
  private readonly shared?: RowEnv;
  private busy = false;

  constructor(
    private readonly objectVariable: string | undefined,
    private readonly parent: LuaEnv,
    private readonly sf: LuaStackFrame,
    exprs: LuaExpression[],
  ) {
    if (!exprs.some(mayCaptureEnv)) {
      this.shared = new RowEnv(parent, sf, objectVariable);
    }
  }

  /** An env for `row`, for loops that are done with each row before the next. */
  envFor(row: any): LuaEnv {
    return this.shared && !this.busy
      ? this.shared.rebind(row)
      : new RowEnv(this.parent, this.sf, this.objectVariable, row);
  }

  /** Runs `fn` with an env for `row`; a promise result holds it until settled. */
  with<T>(row: any, fn: (env: LuaEnv) => T): T {
    const shared = this.shared;
    if (!shared || this.busy) return fn(this.envFor(row));
    this.busy = true;
    let result: T;
    try {
      result = fn(shared.rebind(row));
    } catch (e) {
      this.busy = false;
      throw e;
    }
    if (isPromise(result)) {
      return (result as Promise<unknown>).finally(() => {
        this.busy = false;
      }) as T;
    }
    this.busy = false;
    return result;
  }
}

/** Whether evaluating `expr` could keep a reference to its environment. */
function mayCaptureEnv(expr: LuaExpression | undefined): boolean {
  if (!expr) return false;
  switch (expr.type) {
    case "FunctionDefinition":
    case "Query":
      return true;
    case "Parenthesized":
    case "Memo":
      return mayCaptureEnv(expr.expression);
    case "Unary":
      return mayCaptureEnv(expr.argument);
    case "Binary":
      return mayCaptureEnv(expr.left) || mayCaptureEnv(expr.right);
    case "FunctionCall":
      return mayCaptureEnv(expr.prefix) || expr.args.some(mayCaptureEnv);
    case "FilteredCall":
      return mayCaptureEnv(expr.call) || mayCaptureEnv(expr.filter);
    case "AggregateCall":
      return (
        mayCaptureEnv(expr.call) ||
        expr.orderBy.some(
          (o) => typeof o.using === "object" || mayCaptureEnv(o.expression),
        )
      );
    case "PropertyAccess":
      return mayCaptureEnv(expr.object);
    case "TableAccess":
      return mayCaptureEnv(expr.object) || mayCaptureEnv(expr.key);
    case "TableConstructor":
      return expr.fields.some(
        (f) =>
          mayCaptureEnv(f.value) ||
          (f.type === "DynamicField" && mayCaptureEnv(f.key)),
      );
    default:
      return false;
  }
}

export type LuaOrderBy = {
  expr: LuaExpression;
  desc: boolean;
  nulls?: "first" | "last";
  using?: string | LuaFunctionBody;
};

export type LuaGroupByEntry = {
  expr: LuaExpression;
  alias?: string;
};

export type LuaCollectionQuery = {
  objectVariable?: string;
  where?: LuaExpression;
  orderBy?: LuaOrderBy[];
  select?: LuaExpression;
  limit?: number;
  offset?: number;
  distinct?: boolean;
  groupBy?: LuaGroupByEntry[];
  having?: LuaExpression;
};

export type LuaQueryCollection = {
  query(
    query: LuaCollectionQuery,
    env: LuaEnv,
    sf: LuaStackFrame,
    config?: Config,
  ): Promise<any[]>;
};

export class ArrayQueryCollection<T> implements LuaQueryCollection {
  constructor(private readonly array: T[]) {}
  query(
    query: LuaCollectionQuery,
    env: LuaEnv,
    sf: LuaStackFrame,
    config?: Config,
  ): Promise<any[]> {
    return applyQuery(this.array, query, env, sf, config);
  }
}

export function toCollection(obj: any): LuaQueryCollection {
  if (
    obj instanceof ArrayQueryCollection ||
    obj instanceof DataStoreQueryCollection
  ) {
    return obj;
  }
  if (Array.isArray(obj)) {
    return new ArrayQueryCollection(obj);
  }
  return new ArrayQueryCollection([obj]);
}

/**
 * How many rows from the start of a collection decide the query's result, or
 * undefined when every row can matter (a filter, sort, grouping or aggregate
 * looks at all of them). With `distinct`, rows that collapse take more.
 */
export function leadingRowsNeeded(
  query: LuaCollectionQuery,
  config?: Config,
): number | undefined {
  if (query.limit === undefined || query.where || !rowWise(query, config)) {
    return undefined;
  }
  return (query.offset ?? 0) + query.limit;
}

/**
 * Whether each row's part of the result follows from that row alone: no
 * sort, grouping, `having` or aggregate looks across rows.
 */
function rowWise(query: LuaCollectionQuery, config?: Config): boolean {
  return !(
    query.orderBy?.length ||
    query.groupBy ||
    query.having ||
    (query.select && containsAggregate(query.select, config))
  );
}

function containsAggregate(expr: LuaExpression, config?: Config): boolean {
  switch (expr.type) {
    case "FilteredCall": {
      const fc = (expr as LuaFilteredCallExpression).call;
      if (
        fc.prefix.type === "Variable" &&
        getAggregateSpec(fc.prefix.name, config)
      ) {
        return true;
      }
      return (
        containsAggregate(fc, config) ||
        containsAggregate((expr as LuaFilteredCallExpression).filter, config)
      );
    }
    case "AggregateCall": {
      const ac = expr as LuaAggregateCallExpression;
      const fc = ac.call;
      if (
        fc.prefix.type === "Variable" &&
        getAggregateSpec(fc.prefix.name, config)
      ) {
        return true;
      }
      return containsAggregate(fc, config);
    }
    case "FunctionCall": {
      const fc = expr as LuaFunctionCallExpression;
      if (
        fc.prefix.type === "Variable" &&
        getAggregateSpec(fc.prefix.name, config)
      ) {
        return true;
      }
      return fc.args.some((a) => containsAggregate(a, config));
    }
    case "Binary": {
      const bin = expr as LuaBinaryExpression;
      return (
        containsAggregate(bin.left, config) ||
        containsAggregate(bin.right, config)
      );
    }
    case "Unary": {
      const un = expr as LuaUnaryExpression;
      return containsAggregate(un.argument, config);
    }
    case "Parenthesized": {
      const p = expr as LuaParenthesizedExpression;
      return containsAggregate(p.expression, config);
    }
    case "TableConstructor":
      return expr.fields.some((f) => {
        switch (f.type) {
          case "PropField":
            return containsAggregate((f as LuaPropField).value, config);
          case "DynamicField": {
            const df = f as LuaDynamicField;
            return (
              containsAggregate(df.key, config) ||
              containsAggregate(df.value, config)
            );
          }
          case "ExpressionField":
            return containsAggregate((f as LuaExpressionField).value, config);
          default:
            return false;
        }
      });
    default:
      return false;
  }
}

// Wrap a value for select result tables so that the column key survives
// in the `LuaTable`
function selectVal(v: LuaValue): LuaValue {
  return v === null || v === undefined ? SLIQ_NULL : v;
}

/**
 * Evaluate an expression in aggregate-aware mode.
 *
 * When a FunctionCall matches a registered aggregate name, the aggregate
 * protocol is executed instead of normal call semantics.  All other
 * expressions fall through to normal evalExpression.
 */
export async function evalExpressionWithAggregates(
  expr: LuaExpression,
  env: LuaEnv,
  sf: LuaStackFrame,
  groupItems: LuaTable,
  objectVariable: string | undefined,
  outerEnv: LuaEnv,
  config: Config,
): Promise<LuaValue> {
  if (!containsAggregate(expr, config)) {
    return evalExpression(expr, env, sf);
  }
  const recurse = (e: LuaExpression) =>
    evalExpressionWithAggregates(
      e,
      env,
      sf,
      groupItems,
      objectVariable,
      outerEnv,
      config,
    );

  if (expr.type === "FilteredCall") {
    const filtered = expr as LuaFilteredCallExpression;
    const fc = filtered.call;
    if (fc.prefix.type === "Variable") {
      const name = fc.prefix.name;
      const spec = getAggregateSpec(name, config);
      if (spec) {
        const valueExpr = fc.args.length > 0 ? fc.args[0] : null;
        const extraArgExprs = fc.args.length > 1 ? fc.args.slice(1) : [];
        return executeAggregate(
          spec,
          groupItems,
          valueExpr,
          extraArgExprs,
          objectVariable,
          outerEnv,
          sf,
          evalExpression,
          config,
          filtered.filter,
          fc.orderBy,
        );
      }
    }

    return evalExpression(expr, env, sf);
  }

  if (expr.type === "FunctionCall") {
    const fc = expr as LuaFunctionCallExpression;
    if (fc.prefix.type === "Variable") {
      const name = fc.prefix.name;
      const spec = getAggregateSpec(name, config);
      if (spec) {
        const valueExpr = fc.args.length > 0 ? fc.args[0] : null;
        const extraArgExprs = fc.args.length > 1 ? fc.args.slice(1) : [];
        return executeAggregate(
          spec,
          groupItems,
          valueExpr,
          extraArgExprs,
          objectVariable,
          outerEnv,
          sf,
          evalExpression,
          config,
          undefined,
          fc.orderBy,
        );
      }
    }
  }
  if (expr.type === "TableConstructor") {
    const table = new LuaTable();
    let nextArrayIndex = 1;
    for (const field of expr.fields) {
      switch (field.type) {
        case "PropField": {
          const pf = field as LuaPropField;
          const value = await recurse(pf.value);
          void table.set(pf.key, selectVal(value), sf);
          break;
        }
        case "DynamicField": {
          const df = field as LuaDynamicField;
          const key = await evalExpression(df.key, env, sf);
          const value = await recurse(df.value);
          void table.set(key, selectVal(value), sf);
          break;
        }
        case "ExpressionField": {
          const ef = field as LuaExpressionField;
          const value = await recurse(ef.value);
          table.rawSetArrayIndex(nextArrayIndex, selectVal(value));
          nextArrayIndex++;
          break;
        }
      }
    }
    return table;
  }
  if (expr.type === "Binary") {
    const bin = expr as LuaBinaryExpression;
    if (bin.operator === "and") {
      const left = singleResult(await recurse(bin.left));
      if (!luaTruthy(left)) return left;
      return singleResult(await recurse(bin.right));
    }
    if (bin.operator === "or") {
      const left = singleResult(await recurse(bin.left));
      if (luaTruthy(left)) return left;
      return singleResult(await recurse(bin.right));
    }
    const left = singleResult(await recurse(bin.left));
    const right = singleResult(await recurse(bin.right));
    return luaOp(bin.operator, left, right, undefined, undefined, expr.ctx, sf);
  }
  if (expr.type === "Unary") {
    const un = expr as LuaUnaryExpression;
    const arg = singleResult(await recurse(un.argument));
    switch (un.operator) {
      case "-":
        return typeof arg === "number"
          ? -arg
          : luaOp("-", 0, arg, undefined, undefined, expr.ctx, sf);
      case "not":
        return !luaTruthy(arg);
      case "#":
        return evalExpression(expr, env, sf);
      case "~":
        if (typeof arg === "number") return ~arg;
        throw new Error("attempt to perform bitwise operation on a non-number");
      default:
        return evalExpression(expr, env, sf);
    }
  }
  if (expr.type === "Parenthesized") {
    const paren = expr as LuaParenthesizedExpression;
    return singleResult(await recurse(paren.expression));
  }
  return evalExpression(expr, env, sf);
}

/**
 * Collect the canonical key order from an array of select results.
 * Starts from the first LuaTable with the maximum number of string keys (preserving
 * the user-written column order for homogeneous `select { ... }` projections) and
 * appends any additional string keys present in other rows so heterogeneous rows
 * never lose fields during normalization.
 */
function collectCanonicalKeyOrder(results: any[]): string[] | null {
  let best: string[] | null = null;
  const allRowKeys: string[][] = [];
  for (const item of results) {
    if (item instanceof LuaTable) {
      const keys = luaKeys(item).filter(
        (k): k is string => typeof k === "string",
      );
      allRowKeys.push(keys);
      if (!best || keys.length > best.length) {
        best = keys;
      }
    }
  }
  if (!best) return null;
  const seen = new Set(best);
  const canonical = [...best];
  for (const keys of allRowKeys) {
    for (const k of keys) {
      if (!seen.has(k)) {
        seen.add(k);
        canonical.push(k);
      }
    }
  }
  return canonical;
}

function normalizeSelectResults(results: any[]): any[] {
  if (results.length === 0) return results;
  const canonicalKeys = collectCanonicalKeyOrder(results);
  if (!canonicalKeys || canonicalKeys.length === 0) return results;
  for (let i = 0; i < results.length; i++) {
    const item = results[i];
    if (!(item instanceof LuaTable)) continue;
    let needsRebuild = false;
    for (const k of canonicalKeys) {
      const v = item.rawGet(k);
      if (v === undefined || v === null) {
        needsRebuild = true;
        break;
      }
    }
    if (!needsRebuild) continue;
    const rebuilt = new LuaTable();
    for (const k of canonicalKeys) {
      const v = item.rawGet(k);
      void rebuilt.rawSet(k, v === undefined || v === null ? SLIQ_NULL : v);
    }
    for (const k of luaKeys(item)) {
      if (typeof k !== "string") {
        void rebuilt.rawSet(k, item.rawGet(k));
      }
    }
    results[i] = rebuilt;
  }
  return results;
}

function resolveUsing(
  using: string | LuaFunctionBody | undefined,
  env: LuaEnv,
  _sf: LuaStackFrame,
): LuaValue | null {
  if (using === undefined) return null;
  if (typeof using === "string") {
    return env.get(using) ?? null;
  }
  return new LuaFunction(using, env);
}

async function usingCompare(
  luaCmp: LuaValue,
  aVal: any,
  bVal: any,
  originalA: number,
  originalB: number,
  desc: boolean,
  sf: LuaStackFrame,
  violated: boolean[],
  keyIdx: number,
): Promise<number> {
  const res = luaTruthy(
    singleResult(await luaCall(luaCmp, [aVal, bVal], sf.astCtx ?? {}, sf)),
  );
  const reverseRes = luaTruthy(
    singleResult(await luaCall(luaCmp, [bVal, aVal], sf.astCtx ?? {}, sf)),
  );

  // both true means SWO violation
  if (res && reverseRes) {
    violated[keyIdx] = true;
    return originalA < originalB ? -1 : 1;
  }

  if (res) return desc ? 1 : -1;
  if (reverseRes) return desc ? -1 : 1;
  return 0;
}

/**
 * Pre-compute all sort keys for each result item (Schwartzian transform)
 * and evaluate each `order by` expression exactly once per item
 */
async function precomputeSortKeys(
  results: any[],
  orderBy: LuaOrderBy[],
  mkEnv: (
    ov: string | undefined,
    item: any,
    e: LuaEnv,
    s: LuaStackFrame,
  ) => LuaEnv,
  objectVariable: string | undefined,
  env: LuaEnv,
  sf: LuaStackFrame,
  grouped: boolean,
  selectResults: any[] | undefined,
  config: Config,
): Promise<any[][]> {
  const allKeys: any[][] = new Array(results.length);
  // Grouped rows and rows carrying select results need the richer env
  const rows =
    !grouped && !selectResults
      ? new RowEnvs(
          objectVariable,
          env,
          sf,
          orderBy.map((o) => o.expr),
        )
      : undefined;
  for (let i = 0; i < results.length; i++) {
    const item = results[i];
    const itemEnv = rows
      ? rows.envFor(item)
      : mkEnv(objectVariable, item, env, sf);
    if (selectResults) {
      const row = selectResults[i];
      if (row) {
        for (const k of luaKeys(row)) {
          const v = luaGet(row, k, sf.astCtx ?? null, sf);
          itemEnv.setLocal(k, isSqlNull(v) ? null : v);
        }
      }
    }
    const keys: any[] = new Array(orderBy.length);
    for (let j = 0; j < orderBy.length; j++) {
      if (grouped) {
        const groupTable = (item as LuaTable).rawGet("group");
        keys[j] = await evalExpressionWithAggregates(
          orderBy[j].expr,
          itemEnv,
          sf,
          groupTable,
          objectVariable,
          env,
          config,
        );
      } else {
        let key = evalExpression(orderBy[j].expr, itemEnv, sf);
        if (isPromise(key)) key = await key;
        keys[j] = key;
      }
    }
    allKeys[i] = keys;
  }
  return allKeys;
}

/** Null ordering of two keys, or undefined when neither is null. */
function compareNulls(
  aVal: any,
  bVal: any,
  desc: boolean,
  nulls: "first" | "last" | undefined,
): number | undefined {
  const aIsNull = aVal === null || aVal === undefined || isSqlNull(aVal);
  const bIsNull = bVal === null || bVal === undefined || isSqlNull(bVal);
  if (!aIsNull && !bIsNull) return undefined;
  if (aIsNull && bIsNull) return 0;
  // Default: nulls last for asc, nulls first for desc
  const nullsLast = nulls === "last" || (nulls === undefined && !desc);
  if (aIsNull) return nullsLast ? 1 : -1;
  return nullsLast ? -1 : 1;
}

/** What sortKeyCompare needs besides the two items. */
type SortContext = {
  orderBy: LuaOrderBy[];
  collation: QueryCollationConfig | undefined;
  collator: Intl.Collator;
  resolvedUsing: (LuaValue | null)[];
  violated: boolean[];
  sf: LuaStackFrame;
};

/**
 * Compares two items by their pre-computed sort keys, from column `from` on.
 * Synchronous up to the first `using` column, so an `order by` without
 * `using` functions costs no microtask per comparison.
 */
function sortKeyCompare(
  a: { val: any; idx: number },
  b: { val: any; idx: number },
  aKeys: any[],
  bKeys: any[],
  c: SortContext,
  from = 0,
): number | Promise<number> {
  for (let idx = from; idx < c.orderBy.length; idx++) {
    const { desc, nulls } = c.orderBy[idx];
    const aVal = aKeys[idx];
    const bVal = bKeys[idx];
    const n = compareNulls(aVal, bVal, !!desc, nulls);
    if (n !== undefined) {
      if (n === 0) continue;
      return n;
    }
    const usingFn = c.resolvedUsing[idx];
    if (usingFn) {
      return usingCompare(
        usingFn,
        aVal,
        bVal,
        a.idx,
        b.idx,
        desc,
        c.sf,
        c.violated,
        idx,
      ).then((cmp) =>
        cmp !== 0 ? cmp : sortKeyCompare(a, b, aKeys, bKeys, c, idx + 1),
      );
    }
    const order = compareCollated(
      untagNumber(aVal),
      untagNumber(bVal),
      c.collation,
      c.collator,
    );
    if (order !== 0) return desc ? -order : order;
  }
  return 0;
}

function evalSelectExpression(
  selectExpr: LuaExpression,
  itemEnv: LuaEnv,
  sf: LuaStackFrame,
): LuaValue | Promise<LuaValue> {
  const result = evalExpression(selectExpr, itemEnv, sf);
  return isPromise(result)
    ? result.then(nullsToSqlNull)
    : nullsToSqlNull(result);
}

function nullsToSqlNull(result: LuaValue): LuaValue {
  if (!(result instanceof LuaTable)) return result;
  for (const k of luaKeys(result)) {
    const v = result.rawGet(k);
    if (v === null || v === undefined) {
      void result.rawSet(k, SLIQ_NULL);
    }
  }
  return result;
}

/**
 * A query split for a caller that reads rows one at a time: `matches` is its
 * `where`, `select` (only when it works row by row) maps each matching row,
 * and `finish` does the rest over the rows kept, in order.
 */
export type QueryPlan = {
  matches(value: any): boolean | Promise<boolean>;
  select?: (value: any) => Promise<LuaValue>;
  finish(rows: any[]): Promise<any[]>;
};

export function planQuery(
  query: LuaCollectionQuery,
  env: LuaEnv,
  sf: LuaStackFrame,
  config: Config = new Config(),
): QueryPlan {
  const { objectVariable, where } = query;
  const select = rowWise(query, config) ? query.select : undefined;
  const rest = select ? { ...query, select: undefined } : query;
  // Each clause evaluated per row, in an env reused across rows when safe
  const perRow = (
    expr: LuaExpression,
    evaluate: typeof evalExpression,
  ): ((value: any) => LuaValue | Promise<LuaValue>) => {
    const rows = new RowEnvs(objectVariable, env, sf, [expr]);
    return (value) => rows.with(value, (e) => evaluate(expr, e, sf));
  };
  const whereOf = where && perRow(where, evalExpression);
  return {
    // Awaited only when a row's result is a promise: a scan whose
    // clauses are synchronous then costs no microtask per row
    matches: (value) => {
      if (!whereOf) return true;
      const r = whereOf(value);
      return isPromise(r) ? r.then((v) => !!v) : !!r;
    },
    select: select && perRow(select, evalSelectExpression),
    finish: (rows) =>
      finishQuery(
        select ? normalizeSelectResults(rows) : rows,
        rest,
        env,
        sf,
        config,
      ),
  };
}

export async function applyQuery(
  results: any[],
  query: LuaCollectionQuery,
  env: LuaEnv,
  sf: LuaStackFrame,
  config: Config = new Config(),
): Promise<any[]> {
  const plan = planQuery(query, env, sf, config);
  let rows = results.slice();
  if (query.where) {
    rows = [];
    for (const value of results) {
      let ok = plan.matches(value);
      if (isPromise(ok)) ok = await ok;
      if (ok) rows.push(value);
    }
  }
  if (plan.select) {
    for (let i = 0; i < rows.length; i++) rows[i] = await plan.select(rows[i]);
  }
  return plan.finish(rows);
}

/** Everything in `applyQuery` after the per-row stages. */
async function finishQuery(
  results: any[],
  query: LuaCollectionQuery,
  env: LuaEnv,
  sf: LuaStackFrame,
  config: Config,
): Promise<any[]> {
  // Implicit single group
  if (
    !query.groupBy &&
    ((query.select && containsAggregate(query.select, config)) ||
      (query.having && containsAggregate(query.having, config)))
  ) {
    query = { ...query, groupBy: [] };
  }

  const grouped = !!query.groupBy;

  let groupByNames: string[] | undefined;

  if (query.groupBy) {
    const groupByEntries = query.groupBy;

    groupByNames = groupByEntries
      .map((entry) => {
        if (entry.alias) return entry.alias;
        if (entry.expr.type === "Variable") return entry.expr.name;
        if (entry.expr.type === "PropertyAccess") return entry.expr.property;
        return undefined as unknown as string;
      })
      .filter(Boolean);

    const groups = new Map<string | symbol, { key: any; items: any[] }>();
    const rows = new RowEnvs(
      query.objectVariable,
      env,
      sf,
      groupByEntries.map((e) => e.expr),
    );

    for (const item of results) {
      const itemEnv = rows.envFor(item);

      const keyParts: any[] = [];
      const keyRecord: Record<string, any> = {};

      for (let ei = 0; ei < groupByEntries.length; ei++) {
        const entry = groupByEntries[ei];
        const v = await evalExpression(entry.expr, itemEnv, sf);
        keyParts.push(v);
        const name =
          entry.alias ??
          (entry.expr.type === "Variable" ? entry.expr.name : undefined) ??
          (entry.expr.type === "PropertyAccess"
            ? entry.expr.property
            : undefined);
        if (name) {
          keyRecord[name] = v;
        }
      }

      // Implicit single group uses a symbol key
      const compositeKey: string | symbol =
        keyParts.length === 0
          ? IMPLICIT_GROUP_KEY
          : keyParts.length === 1
            ? generateKey(keyParts[0])
            : JSON.stringify(keyParts.map(generateKey));
      let entry = groups.get(compositeKey);
      if (!entry) {
        let keyVal: any;
        if (keyParts.length === 0) {
          // Implicit single group — key is `nil`
          keyVal = null;
        } else if (keyParts.length === 1) {
          keyVal = keyParts[0];
        } else {
          const kt = new LuaTable();
          for (let i = 0; i < keyParts.length; i++) {
            kt.rawSetArrayIndex(i + 1, keyParts[i]);
          }
          for (const name in keyRecord) {
            void kt.rawSet(name, keyRecord[name]);
          }
          keyVal = kt;
        }
        entry = {
          key: keyVal,
          items: [],
        };
        groups.set(compositeKey, entry);
      }
      entry.items.push(item);
    }

    results = [];
    for (const { key, items } of groups.values()) {
      const groupTable = new LuaTable();
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        groupTable.rawSetArrayIndex(
          i + 1,
          item instanceof LuaTable || typeof item !== "object" || item === null
            ? item
            : jsToLuaValue(item),
        );
      }
      const row = new LuaTable();
      void row.rawSet("key", key);
      void row.rawSet("group", groupTable);
      results.push(row);
    }
  }

  if (query.having) {
    const filteredResults = [];
    for (const value of results) {
      let condResult;
      if (grouped) {
        const itemEnv = buildGroupItemEnv(
          query.objectVariable,
          groupByNames,
          value,
          env,
          sf,
        );
        const groupTable = (value as LuaTable).rawGet("group");
        condResult = await evalExpressionWithAggregates(
          query.having,
          itemEnv,
          sf,
          groupTable,
          query.objectVariable,
          env,
          config,
        );
      } else {
        const itemEnv = buildItemEnvLocal(query.objectVariable, value, env, sf);
        condResult = await evalExpression(query.having, itemEnv, sf);
      }
      if (condResult) {
        filteredResults.push(value);
      }
    }
    results = filteredResults;
  }

  const mkEnv = grouped
    ? (ov: string | undefined, item: any, e: LuaEnv, s: LuaStackFrame) =>
        buildGroupItemEnv(ov, groupByNames, item, e, s)
    : buildItemEnvLocal;

  let selectResults: any[] | undefined;

  if (grouped && query.select && query.orderBy) {
    const selectExpr = query.select;
    selectResults = [];
    for (const item of results) {
      const itemEnv = mkEnv(query.objectVariable, item, env, sf);
      const groupTable = (item as LuaTable).rawGet("group");
      const selected = await evalExpressionWithAggregates(
        selectExpr,
        itemEnv,
        sf,
        groupTable,
        query.objectVariable,
        env,
        config,
      );
      selectResults.push(selected);
    }
    selectResults = normalizeSelectResults(selectResults);
  }

  if (query.orderBy) {
    const collation = config.get<QueryCollationConfig>("queryCollation", {});
    const collator = Intl.Collator(collation?.locale, collation?.options);

    const resolvedUsing: (LuaValue | null)[] = [];
    const violated: boolean[] = [];
    for (const ob of query.orderBy) {
      resolvedUsing.push(resolveUsing(ob.using, env, sf));
      violated.push(false);
    }

    const sortKeys = await precomputeSortKeys(
      results,
      query.orderBy,
      mkEnv,
      query.objectVariable,
      env,
      sf,
      grouped,
      selectResults,
      config,
    );

    const tagged = results.map((val, idx) => ({ val, idx }));

    const sortContext: SortContext = {
      orderBy: query.orderBy,
      collation,
      collator,
      resolvedUsing,
      violated,
      sf,
    };
    await asyncMergeSort(tagged, (a, b) =>
      sortKeyCompare(a, b, sortKeys[a.idx], sortKeys[b.idx], sortContext),
    );

    for (let i = 0; i < violated.length; i++) {
      if (violated[i]) {
        throw new LuaRuntimeError(
          `order by #${i + 1}: 'using' comparator violates strict weak ordering`,
          sf,
        );
      }
    }

    if (selectResults) {
      const reorderedResults: any[] = new Array(tagged.length);
      const reorderedSelect: any[] = new Array(tagged.length);
      for (let i = 0; i < tagged.length; i++) {
        reorderedResults[i] = tagged[i].val;
        reorderedSelect[i] = selectResults[tagged[i].idx];
      }
      results = reorderedResults;
      selectResults = reorderedSelect;
    } else {
      results = tagged.map((t) => t.val);
    }
  }

  if (query.select) {
    const selectExpr = query.select;
    if (selectResults) {
      results = selectResults;
    } else {
      const newResult = [];
      for (const item of results) {
        const itemEnv = mkEnv(query.objectVariable, item, env, sf);
        if (grouped) {
          const groupTable = (item as LuaTable).rawGet("group");
          newResult.push(
            await evalExpressionWithAggregates(
              selectExpr,
              itemEnv,
              sf,
              groupTable,
              query.objectVariable,
              env,
              config,
            ),
          );
        } else {
          let selected = evalSelectExpression(query.select, itemEnv, sf);
          if (isPromise(selected)) selected = await selected;
          newResult.push(selected);
        }
      }
      results = newResult;
    }
    results = normalizeSelectResults(results);
  }

  if (query.distinct) {
    const seen = new Set();
    const distinctResult = [];
    for (const item of results) {
      const key = generateKey(item);
      if (!seen.has(key)) {
        seen.add(key);
        distinctResult.push(item);
      }
    }
    results = distinctResult;
  }

  if (query.limit !== undefined && query.offset !== undefined) {
    results = results.slice(query.offset, query.offset + query.limit);
  } else if (query.limit !== undefined) {
    results = results.slice(0, query.limit);
  } else if (query.offset !== undefined) {
    results = results.slice(query.offset);
  }

  return results;
}

export async function queryLua<T = any>(
  kv: KvPrimitives,
  prefix: KvKey,
  query: LuaCollectionQuery,
  env: LuaEnv,
  sf: LuaStackFrame = LuaStackFrame.lostFrame,
  enricher?: (key: KvKey, item: any) => any,
  config?: Config,
): Promise<T[]> {
  const results: T[] = [];
  for await (let { key, value } of kv.query({ prefix })) {
    if (enricher) {
      value = enricher(key, value);
      // Enrichers may return undefined to filter a row out
      if (value === undefined) continue;
    }
    results.push(value);
  }
  return applyQuery(results, query, env, sf, config);
}

// Widgets hold DOM nodes and closures that JSON can't tell apart: compare
// them by identity so `distinct` never merges two different widgets.
const widgetKeys = new WeakMap<object, string>();
let nextWidgetKey = 0;

function generateKey(value: any) {
  if (isTaggedFloat(value)) {
    return value.value;
  }
  if (isSqlNull(value)) {
    return "__SQL_NULL__";
  }
  if (isWidgetValue(value)) {
    let key = widgetKeys.get(value);
    if (!key) {
      key = `__widget_${nextWidgetKey++}__`;
      widgetKeys.set(value, key);
    }
    return key;
  }
  if (value instanceof LuaTable) {
    return JSON.stringify(luaTableToJSWithNulls(value));
  }
  return typeof value === "object" && value !== null
    ? JSON.stringify(value)
    : value;
}

function luaTableToJSWithNulls(
  table: LuaTable,
  sf = LuaStackFrame.lostFrame,
): any {
  if (table.length > 0) {
    const arr: any[] = [];
    for (let i = 1; i <= table.length; i++) {
      const v = table.rawGet(i);
      arr.push(
        isSqlNull(v)
          ? "__SQL_NULL__"
          : v instanceof LuaTable
            ? luaTableToJSWithNulls(v, sf)
            : untagNumber(v),
      );
    }
    return arr;
  }
  const obj: Record<string, any> = {};
  for (const key of luaKeys(table)) {
    const v = table.rawGet(key);
    obj[key] = isSqlNull(v)
      ? "__SQL_NULL__"
      : v instanceof LuaTable
        ? luaTableToJSWithNulls(v, sf)
        : untagNumber(v);
  }
  return obj;
}

export class DataStoreQueryCollection implements LuaQueryCollection {
  constructor(
    private readonly dataStore: DataStore,
    readonly prefix: string[],
  ) {}
  query(
    query: LuaCollectionQuery,
    env: LuaEnv,
    sf: LuaStackFrame,
    config?: Config,
  ): Promise<any[]> {
    return queryLua(
      this.dataStore.kv,
      this.prefix,
      query,
      env,
      sf,
      undefined,
      config,
    );
  }
}
