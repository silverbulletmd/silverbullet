// Building and running a `query[[…]]` expression. Compiled code
// (compiler/compile.ts) evaluates the `from` sources and the `limit`/`offset`
// values itself, in the order given here, and hands the results to these
// functions. Per-row clauses (`where`, `select`, `order by`, `group by`,
// `having`) stay expressions: the query engine evaluates them per row.
import { clientConfig } from "../client_core.ts";
import type {
  ASTCtx,
  LuaExpression,
  LuaQueryExpression,
  LuaTableField,
} from "./ast.ts";
import { withQueryHint } from "./error_hints.ts";
import {
  type LuaCollectionQuery,
  type LuaGroupByEntry,
  type LuaQueryCollection,
  toCollection,
} from "./query_collection.ts";
import { untagNumber } from "./numeric.ts";
import { memoizeRowInvariants } from "./query_memo.ts";
import {
  jsToLuaValue,
  LuaEnv,
  LuaRuntimeError,
  type LuaStackFrame,
  LuaTable,
  type LuaValue,
  luaValueToJS,
} from "./runtime.ts";

function deriveFieldName(e: LuaExpression): string | undefined {
  switch (e.type) {
    case "Variable":
      return e.name;
    case "PropertyAccess":
      return e.property;
    case "FunctionCall":
      if (e.name) return e.name;
      if (e.prefix.type === "Variable") return e.prefix.name;
      if (e.prefix.type === "PropertyAccess") return e.prefix.property;
      return undefined;
    case "FilteredCall":
      return deriveFieldName(e.call);
    case "AggregateCall":
      return deriveFieldName((e as any).call);
    default:
      return undefined;
  }
}

function fieldsToExpression(
  fields: LuaTableField[],
  ctx: ASTCtx,
): LuaExpression {
  if (fields.length === 1 && fields[0].type === "ExpressionField") {
    return fields[0].value;
  }
  const promoted: LuaTableField[] = fields.map((f) => {
    if (f.type !== "ExpressionField") return f;
    const key = deriveFieldName(f.value);
    if (key) {
      return {
        type: "PropField",
        key,
        value: f.value,
        ctx: f.ctx,
      } as LuaTableField;
    }
    return f;
  });
  return { type: "TableConstructor", fields: promoted, ctx };
}

function fieldsToGroupByEntries(fields: LuaTableField[]): LuaGroupByEntry[] {
  return fields.map((f) => {
    switch (f.type) {
      case "PropField":
        return { expr: f.value, alias: f.key };
      case "ExpressionField":
        return { expr: f.value };
      case "DynamicField":
        return { expr: f.value };
    }
  });
}

export type QueryFrom =
  | {
      kind: "single";
      objectVariable?: string;
      expression: LuaExpression;
      ctx: ASTCtx;
    }
  | {
      kind: "cross";
      sources: { name: string; expression: LuaExpression }[];
      ctx: ASTCtx;
    }
  | { kind: "error"; message: string; ctx: ASTCtx };

/**
 * The query's `from` clause: one source, or named sources to cross-join, or
 * the error to raise when the query runs.
 */
export function queryFrom(q: LuaQueryExpression): QueryFrom {
  const from = q.clauses.find((c) => c.type === "From");
  if (!from) {
    return { kind: "error", message: "No from clause found", ctx: q.ctx };
  }
  const { fields, ctx } = from;
  if (fields.length === 1) {
    const f = fields[0];
    if (f.type === "ExpressionField") {
      return { kind: "single", expression: f.value, ctx };
    }
    if (f.type === "PropField") {
      return {
        kind: "single",
        objectVariable: f.key,
        expression: f.value,
        ctx,
      };
    }
  }
  const sources: { name: string; expression: LuaExpression }[] = [];
  for (const f of fields) {
    if (f.type !== "PropField") {
      return {
        kind: "error",
        message: "Multi-source 'from' requires named sources",
        ctx,
      };
    }
    sources.push({ name: f.key, expression: f.value });
  }
  return { kind: "cross", sources, ctx };
}

/** The names a query binds rows to (for error hints). */
export function queryBoundNames(
  from: Exclude<QueryFrom, { kind: "error" }>,
): string[] {
  return from.kind === "cross"
    ? from.sources.map((s) => s.name)
    : from.objectVariable
      ? [from.objectVariable]
      : [];
}

/**
 * The `limit` and `offset` expressions to evaluate, in clause order. Their
 * values go to `buildQuery` in the same order.
 */
export function queryLimitExpressions(q: LuaQueryExpression): LuaExpression[] {
  const out: LuaExpression[] = [];
  for (const clause of q.clauses) {
    if (clause.type === "Limit") {
      out.push(clause.limit);
      if (clause.offset) out.push(clause.offset);
    } else if (clause.type === "Offset") {
      out.push(clause.offset);
    }
  }
  return out;
}

/** The single `from` value as a query collection. */
export function queryCollection(
  q: LuaQueryExpression,
  collection: LuaValue,
  sf: LuaStackFrame,
): LuaQueryCollection {
  if (!collection) {
    throw new LuaRuntimeError("Collection is nil", sf.withCtx(q.ctx));
  }
  // Already a queryable collection (e.g. DataStoreQueryCollection): use it
  // directly, skipping all LuaTable/JS conversion
  if (
    typeof collection === "object" &&
    "query" in collection &&
    typeof (collection as any).query === "function"
  ) {
    return collection as LuaQueryCollection;
  }
  if (collection instanceof LuaTable && collection.empty()) {
    return toCollection([]);
  }
  if (collection instanceof LuaTable) {
    if (collection.length > 0) {
      const arr: any[] = [];
      for (let i = 1; i <= collection.length; i++) {
        arr.push(collection.rawGet(i));
      }
      return toCollection(arr);
    }
    return toCollection([collection]);
  }
  return toCollection(luaValueToJS(collection, sf));
}

/** One named source of a cross join, as an array of items. */
export async function crossJoinItems(
  name: string,
  value: LuaValue,
  ctx: ASTCtx,
  sf: LuaStackFrame,
): Promise<any[]> {
  if (value === null || value === undefined) {
    throw new LuaRuntimeError(
      `Cross-join source '${name}' is nil`,
      sf.withCtx(ctx),
    );
  }
  if (value instanceof LuaTable && value.empty()) {
    return [];
  }
  if (value instanceof LuaTable) {
    if (value.length > 0) {
      const arr: any[] = [];
      for (let i = 1; i <= value.length; i++) {
        arr.push(value.rawGet(i));
      }
      return arr;
    }
    return [value];
  }
  if (Array.isArray(value)) {
    return value;
  }
  if (
    typeof value === "object" &&
    "query" in value &&
    typeof (value as any).query === "function"
  ) {
    const allItems = await (value as any).query(
      { distinct: false },
      new LuaEnv(),
      sf,
    );
    return Array.isArray(allItems) ? allItems : [allItems];
  }
  const jsVal = luaValueToJS(value, sf);
  return Array.isArray(jsVal) ? jsVal : [jsVal];
}

/**
 * Runs a cross join over a whole query, or returns null to have it run here.
 * The object index registers one to push joins over its collections into the
 * index engine.
 */
export type CrossJoinExecutor = (
  sources: { name: string; value: LuaValue }[],
  query: LuaCollectionQuery,
  env: LuaEnv,
  sf: LuaStackFrame,
  config: ReturnType<typeof clientConfig>,
) => Promise<any[] | null>;

let crossJoinExecutor: CrossJoinExecutor | undefined;

export function setCrossJoinExecutor(executor: CrossJoinExecutor | undefined) {
  crossJoinExecutor = executor;
}

/** A cross-join source's value; nil is an error. */
export function crossJoinSource(
  name: string,
  value: LuaValue,
  ctx: ASTCtx,
  sf: LuaStackFrame,
): LuaValue {
  if (value === null || value === undefined) {
    throw new LuaRuntimeError(
      `Cross-join source '${name}' is nil`,
      sf.withCtx(ctx),
    );
  }
  return value;
}

/**
 * Runs `query` over the cross join of `values` (checked with
 * crossJoinSource): through the registered executor if it takes the join,
 * otherwise over the full cross product.
 */
export async function runCrossJoin(
  names: string[],
  values: LuaValue[],
  ctx: ASTCtx,
  query: LuaCollectionQuery,
  env: LuaEnv,
  sf: LuaStackFrame,
): Promise<LuaValue> {
  if (crossJoinExecutor) {
    let rows: any[] | null;
    try {
      rows = await crossJoinExecutor(
        names.map((name, i) => ({ name, value: values[i] })),
        query,
        env,
        sf,
        clientConfig(),
      );
    } catch (err: unknown) {
      throw withQueryHint(err, names);
    }
    if (rows !== null) return jsToLuaValue(rows);
  }
  const arrays: any[][] = [];
  for (let i = 0; i < names.length; i++) {
    arrays.push(await crossJoinItems(names[i], values[i], ctx, sf));
  }
  return runQuery(crossJoinCollection(names, arrays), names, query, env, sf);
}

/** The cross product of the sources, one row table per combination. */
export function crossJoinCollection(
  names: string[],
  arrays: any[][],
): LuaQueryCollection {
  let product: Record<string, any>[] = [{}];
  for (let i = 0; i < names.length; i++) {
    const next: Record<string, any>[] = [];
    for (const combo of product) {
      for (const item of arrays[i]) {
        next.push({ ...combo, [names[i]]: item });
      }
    }
    product = next;
  }
  return toCollection(
    product.map((combo) => {
      const row = new LuaTable();
      for (const key in combo) {
        void row.rawSet(key, combo[key]);
      }
      return row;
    }),
  );
}

/**
 * A `limit` or `offset` value as a number. Whole-number floats (`2.0`,
 * `4 / 2`) are tagged values in Space Lua, which `Number` alone reads as NaN.
 */
export function limitNumber(value: LuaValue): number {
  return Number(untagNumber(value));
}

/**
 * The query the engine runs. `objectVariable` is the single source's row
 * name, if any; `limitValues` are the values of `queryLimitExpressions(q)`,
 * in order.
 */
export function buildQuery(
  q: LuaQueryExpression,
  objectVariable: string | undefined,
  limitValues: LuaValue[],
): LuaCollectionQuery {
  const query: LuaCollectionQuery = { objectVariable, distinct: true };
  let next = 0;
  for (const clause of q.clauses) {
    switch (clause.type) {
      case "Where":
        query.where = objectVariable
          ? memoizeRowInvariants(clause.expression, objectVariable)
          : clause.expression;
        break;
      case "OrderBy":
        query.orderBy = clause.orderBy.map((o) => ({
          expr: o.expression,
          desc: o.direction === "desc",
          nulls: o.nulls,
          using: o.using,
        }));
        break;
      case "Select":
        query.select = fieldsToExpression(clause.fields, clause.ctx);
        break;
      case "Limit":
        query.limit = limitNumber(limitValues[next++]);
        if (clause.offset) query.offset = limitNumber(limitValues[next++]);
        break;
      case "Offset":
        query.offset = limitNumber(limitValues[next++]);
        break;
      case "GroupBy":
        query.groupBy = fieldsToGroupByEntries(clause.fields);
        break;
      case "Having":
        query.having = clause.expression;
        break;
    }
  }
  return query;
}

/**
 * Runs `query` on `collection`. `env` resolves names in the per-row clauses
 * that aren't row fields (outer locals and globals); `boundNames` are
 * queryBoundNames, for error hints.
 */
export function runQuery(
  collection: LuaQueryCollection,
  boundNames: string[],
  query: LuaCollectionQuery,
  env: LuaEnv,
  sf: LuaStackFrame,
): Promise<LuaValue> {
  return collection
    .query(query, env, sf, clientConfig())
    .then(jsToLuaValue, (err: unknown) => {
      throw withQueryHint(err, boundNames);
    });
}
