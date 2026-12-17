import { expect } from "vitest";
import type { LuaQueryExpression } from "../../space_lua/ast.ts";
import { parseExpressionString } from "../../space_lua/parse.ts";
import type {
  LuaCollectionQuery,
  LuaGroupByEntry,
} from "../../space_lua/query_collection.ts";
import { memoizeRowInvariants } from "../../space_lua/query_memo.ts";
import { LuaEnv, LuaStackFrame } from "../../space_lua/runtime.ts";
import { luaBuildStandardEnv } from "../../space_lua/stdlib.ts";

/** Build a `LuaCollectionQuery` directly from a Space Lua `query[[...]]` string. */
export function parseCollectionQuery(luaQueryExpr: string): {
  objectVariable?: string;
  query: LuaCollectionQuery;
} {
  const ast = parseExpressionString(luaQueryExpr) as LuaQueryExpression;
  expect(ast.type).toBe("Query");
  const fromClause = ast.clauses.find((c) => c.type === "From");
  expect(fromClause).toBeDefined();
  const field = fromClause!.fields[0];
  // A cross join (`from a = ..., b = ...`) has no single object variable.
  const objectVariable =
    fromClause!.fields.length === 1 && field.type === "PropField"
      ? field.key
      : undefined;

  const query: LuaCollectionQuery = {
    objectVariable,
    distinct: true,
  };
  for (const clause of ast.clauses) {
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
      case "Select": {
        const first = clause.fields[0];
        if (clause.fields.length === 1 && first.type === "ExpressionField") {
          query.select = first.value;
        } else {
          query.select = {
            type: "TableConstructor",
            fields: clause.fields.map((f) => {
              if (f.type !== "ExpressionField") return f;
              const v = f.value;
              const key =
                v.type === "Variable"
                  ? v.name
                  : v.type === "PropertyAccess"
                    ? v.property
                    : v.type === "FunctionCall" && v.prefix.type === "Variable"
                      ? v.prefix.name
                      : undefined;
              return key
                ? { type: "PropField" as const, key, value: v, ctx: f.ctx }
                : f;
            }),
            ctx: clause.ctx,
          };
        }
        break;
      }
      case "Limit":
        if (clause.limit.type === "Number") {
          query.limit = clause.limit.value;
        }
        if (clause.offset && clause.offset.type === "Number") {
          query.offset = clause.offset.value;
        }
        break;
      case "Offset":
        if (clause.offset.type === "Number") {
          query.offset = clause.offset.value;
        }
        break;
      case "GroupBy":
        query.groupBy = clause.fields.map((f): LuaGroupByEntry => {
          if (f.type === "PropField") return { expr: f.value, alias: f.key };
          return { expr: f.value };
        });
        break;
      case "Having":
        query.having = clause.expression;
        break;
    }
  }
  return { objectVariable, query };
}

export function makeEnv(extras?: Record<string, any>): {
  env: LuaEnv;
  sf: LuaStackFrame;
} {
  const std = luaBuildStandardEnv();
  const env = new LuaEnv(std);
  if (extras) {
    for (const [k, v] of Object.entries(extras)) {
      env.setLocal(k, v);
    }
  }
  const sf = new LuaStackFrame(env, null);
  return { env, sf };
}
