import { expect } from "vitest";
import type { LuaQueryExpression } from "../../space_lua/ast.ts";
import { parseExpressionString } from "../../space_lua/parse.ts";
import type {
  LuaCollectionQuery,
  LuaGroupByEntry,
} from "../../space_lua/query_collection.ts";
import { memoizeRowInvariants } from "../../space_lua/query_memo.ts";
import {
  LuaEnv,
  LuaNativeJSFunction,
  LuaStackFrame,
} from "../../space_lua/runtime.ts";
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

/** A single-source query `query_planner.test.ts` plans, with its source. */
export type PlannerQuery = {
  text: string;
  /** No transport: the planner tests plan these without one. */
  source: { kind: string; [key: string]: unknown };
  /** The config the test plans it under. */
  config?: "collation" | "book_metatable";
};

/**
 * The single-source queries `query_planner.test.ts` plans, for checks that
 * should hold over all of them (`plan_notes.test.ts`). Their free names are
 * bound by `plannerQueryEnv`. Add a query here when a planner test adds one.
 */
export const PLANNER_QUERIES: PlannerQuery[] = [
  ...[
    `query[[from r = src where r.to == page and r.kind == "link"]]`,
    `query[[from r = src where r.to == getPage()]]`,
    `query[[from r = src where r.to == "Target" and r.snippet == "See [[Target]]" select { to = r.to, snippet = r.snippet, range = r.range }]]`,
    `query[[from r = src order by r.pageLastModified desc select { to = r.to, snippet = r.snippet }]]`,
  ].map((text) => ({ text, source: { kind: "relations" } })),
  ...[
    `query[[from t = src where not t.done and table.includes(t.ilinks, page)]]`,
    `query[[from t = src where myGuard(t) and t.due < "2026-12-31"]]`,
    `query[[from t = src where myGuard(t) and not t.done]]`,
    `query[[from t = src where t.due < "2026-12-31"]]`,
    `query[[from t = src where t.name == "Call"]]`,
    `query[[from t = src where table.includes(t.ilinks, "A")]]`,
    `query[[from t = src where mod100(t.num) limit 3]]`,
    `query[[from t = src where ge550(t.num) limit 2 offset 1]]`,
  ].map((text) => ({ text, source: { kind: "root_tag", rootTag: "task" } })),
  {
    text: `query[[from p = src]]`,
    source: { kind: "sub_pages", page: "Projects" },
  },
  {
    text: `query[[from b = src]]`,
    source: { kind: "content_pages", tag: "book" },
  },
  { text: `query[[from p = src]]`, source: { kind: "library_pages" } },
  ...[
    `query[[from src where status == "open" order by due limit 20]]`,
    `query[[from p = src where p.status == "open" select { Name = p.name, Status = p.status }]]`,
  ].map((text) => ({
    text,
    source: { kind: "root_tag", rootTag: "page", tag: "issue" },
  })),
  {
    text: `query[[from b = src where b.ref == "Books/One" and b.rating >= 4 order by b.rating select { title = b.ref, computed = b.computed }]]`,
    source: { kind: "tag", tag: "book" },
    config: "book_metatable",
  },
  {
    text: `query[[from p = src order by p.name]]`,
    source: { kind: "tag", tag: "note" },
    config: "collation",
  },
  {
    text: `query[[from b = src order by b.name select { Name = b.name, Status = b.status }]]`,
    source: { kind: "tag", tag: "book" },
    config: "collation",
  },
  ...[
    `query[[from p = src where p.summary == targetSummary]]`,
    `query[[from p = src order by p.summary desc]]`,
  ].map((text) => ({ text, source: { kind: "tag", tag: "doc" } })),
  ...[
    `query[[from p = src where p.name:startsWith("Projects/")]]`,
    `query[[from p = src where string.find(p.name, "^Projects/")]]`,
    `query[[from p = src where p.name:match("^a%.b") ~= nil]]`,
    `query[[from p = src where not string.find(p.name, "^Projects/")]]`,
    `query[[from p = src where p.name:sub(1, 2) == "Ün"]]`,
    `query[[from p = src where string.sub(p.name, 1, 8) == "Projects/"]]`,
    `query[[from p = src where string.find(p.name, "^Proj.cts", 1, true)]]`,
    `query[[from p = src where p.name:match("^")]]`,
    `query[[from p = src where p.body == "hello"]]`,
    `query[[from p = src where p.content == "hello"]]`,
    `query[[from p = src where p.pageDecoration.prefix == "x"]]`,
    `query[[from p = src where p.a.b.c.d == 1]]`,
    `query[[from p = src where p.tags[1] == "work"]]`,
    `query[[from p = src where p.a.b.c == 42]]`,
    `query[[from p = src order by p.name using myCmp select { name = p.name }]]`,
    `query[[from p = src where p.page == nil select { name = p.name }]]`,
    `query[[from p = src where p.page == "Books/One" select { name = p.name }]]`,
  ].map((text) => ({ text, source: { kind: "root_tag", rootTag: "page" } })),
  {
    text: `query[[from t = src where t.name == "Call"]]`,
    source: { kind: "tag", tag: "book" },
  },
  ...[
    `query[[from i = src group by i.status having count() >= 1 select { status = key, n = count(), pts = sum(i.points) } order by pts desc]]`,
    `query[[from i = src select count()]]`,
    `query[[from i = src where i.kind == "none" select count()]]`,
    `query[[from i = src group by i.kind, i.status select { k = key, n = count() }]]`,
    `query[[from i = src group by i.kind, i.status select key]]`,
    `query[[from i = src group by i.kind select { kind = count(), pts = sum(i.pts) } order by i.kind asc]]`,
    `query[[from i = src group by i.kind, i.status select { kind = count(), s = key.status } order by key.kind desc]]`,
  ].map((text) => ({ text, source: { kind: "tag", tag: "ticket" } })),
  {
    text: `query[[from b = src where b.ref == "Books/One@0" and b.tag == "book" and b.page == "virtual-page" and table.includes(b.tags, "virtual-tag") select { ref = b.ref, pg = b.page }]]`,
    source: { kind: "tag", tag: "book" },
  },
  ...[
    `query[[from l = src where l.toPage == "TargetPage"]]`,
    `query[[from l = src limit 1]]`,
  ].map((text) => ({ text, source: { kind: "links" } })),
  { text: `query[[from t = src]]`, source: { kind: "tag_records" } },
  {
    text: `query[[from d = src where d.name == "Sam"]]`,
    source: { kind: "data" },
  },
];

/** An env binding the free names of `PLANNER_QUERIES`. */
export function plannerQueryEnv() {
  const fn = (f: (...args: any[]) => any) => new LuaNativeJSFunction(f);
  return makeEnv({
    page: "Projects/Alpha",
    targetSummary: "s".repeat(150),
    getPage: fn(() => "Projects/Alpha"),
    myGuard: fn((t: any) => Array.isArray(t?.tags) && t.tags.includes("ok")),
    mod100: fn((n: number) => n % 100 === 0),
    ge550: fn((n: number) => n >= 550),
    myCmp: fn((a: any, b: any) => a < b),
  });
}

/**
 * Queries whose planning (`plan_notes.test.ts`) and rows (`query_planner.test.ts`)
 * are both pinned; each takes the `from` source expression.
 */
export const SHARED_QUERIES = {
  bookFields: (src: string) =>
    `query[[from b = ${src} where b.ref == "Books/One@0" and b.tag == "book" and b.page == "virtual-page" and table.includes(b.tags, "virtual-tag") select { ref = b.ref, pg = b.page }]]`,
  pageNil: (src: string) =>
    `query[[from p = ${src} where p.page == nil select { name = p.name }]]`,
  pageEq: (src: string) =>
    `query[[from p = ${src} where p.page == "Books/One" select { name = p.name }]]`,
  linksLimit: (src: string) =>
    `query[[from l = ${src} limit 1 select { to = l.toPage }]]`,
  groupByKindShadowed: (src: string) =>
    `query[[from i = ${src} group by i.kind select { kind = count(), pts = sum(i.pts) } order by i.kind asc]]`,
  groupMultiKeyShadowed: (src: string) =>
    `query[[from i = ${src} group by i.kind, i.status select { kind = count(), s = key.status } order by key.kind desc]]`,
  relationFields: (src: string) =>
    `query[[from r = ${src} where r.to == "Target" and r.snippet == "See [[Target]]" select { to = r.to, snippet = r.snippet, range = r.range }]]`,
  relationSort: (src: string) =>
    `query[[from r = ${src} order by r.pageLastModified desc select { to = r.to, snippet = r.snippet }]]`,
};
