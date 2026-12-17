import { prettyPrintExpression } from "../../space_lua/pretty_print.ts";
import { luaFormatNumber } from "../../space_lua/runtime.ts";
import type { OrderBySpec, Predicate, RangeBound } from "./query_plan.ts";

const LUA_KEYWORDS = new Set([
  "and",
  "break",
  "do",
  "else",
  "elseif",
  "end",
  "false",
  "for",
  "function",
  "goto",
  "if",
  "in",
  "local",
  "nil",
  "not",
  "or",
  "repeat",
  "return",
  "then",
  "true",
  "until",
  "while",
]);

function quote(s: string): string {
  return prettyPrintExpression({ type: "String", value: s } as any, {
    quote: "double",
  });
}

function isIdentifier(s: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(s) && !LUA_KEYWORDS.has(s);
}

function valueToLua(v: unknown): string {
  if (v === null || v === undefined) return "nil";
  switch (typeof v) {
    case "boolean":
      return v ? "true" : "false";
    case "number":
      return luaFormatNumber(v, Number.isInteger(v) ? "int" : "float");
    case "string":
      return quote(v);
  }
  if (Array.isArray(v)) return `{${v.map(valueToLua).join(", ")}}`;
  if (typeof v === "object") {
    const fields = Object.entries(v as Record<string, unknown>).map(([k, x]) =>
      isIdentifier(k)
        ? `${k} = ${valueToLua(x)}`
        : `[${quote(k)}] = ${valueToLua(x)}`,
    );
    return `{${fields.join(", ")}}`;
  }
  return quote(String(v));
}

/** A dotted field path as a Lua access chain on the row variable. */
export function fieldToLua(field: string, rowVar: string | undefined): string {
  let out = rowVar ?? "";
  field.split(".").forEach((seg, i) => {
    if (isIdentifier(seg)) {
      out += i === 0 && !rowVar ? seg : `.${seg}`;
    } else {
      out += `[${quote(seg)}]`;
    }
  });
  // A leading non-identifier segment with no row variable has no base to index.
  return rowVar || !out.startsWith("[") ? out : `_ENV${out}`;
}

function bound(
  field: string,
  b: RangeBound,
  op: ">" | "<",
  rowVar: string | undefined,
): string {
  return `${fieldToLua(field, rowVar)} ${op}${b.inclusive ? "=" : ""} ${valueToLua(
    b.value,
  )}`;
}

/** Prints an engine predicate as a Space Lua boolean expression. */
export function predicateToLua(
  pred: Predicate,
  rowVar: string | undefined,
): string {
  const f = (field: string) => fieldToLua(field, rowVar);
  switch (pred.kind) {
    case "all":
      return "true";
    case "tag": {
      // The engine's tag bitmap holds each object's primary `tag` plus its
      // explicit `tags` (see `tagsToWrite` in object_index.ts), not the
      // page-inherited `itags`.
      const tag = quote(pred.tag);
      return `(${rowVar ? `${rowVar}.tag` : "tag"} == ${tag} or table.includes(${
        rowVar ? `${rowVar}.tags` : "tags"
      }, ${tag}))`;
    }
    case "root_tag":
      return `${rowVar ? `${rowVar}.tag` : "tag"} == ${quote(pred.tag)}`;
    case "eq":
      return `${f(pred.field)} == ${valueToLua(pred.value)}`;
    case "ne":
      return `${f(pred.field)} ~= ${valueToLua(pred.value)}`;
    case "includes":
      return `table.includes(${f(pred.field)}, ${valueToLua(pred.value)})`;
    case "truthy":
      return f(pred.field);
    case "falsy":
      return `not ${f(pred.field)}`;
    case "prefix":
      return `string.startsWith(${f(pred.field)}, ${quote(pred.prefix)})`;
    case "range": {
      const parts: string[] = [];
      if (pred.min) parts.push(bound(pred.field, pred.min, ">", rowVar));
      if (pred.max) parts.push(bound(pred.field, pred.max, "<", rowVar));
      return parts.length ? parts.join(" and ") : "true";
    }
    case "and":
      return pred.preds.length
        ? pred.preds.map((p) => predicateToLua(p, rowVar)).join(" and ")
        : "true";
    case "or":
      return pred.preds.length
        ? `(${pred.preds.map((p) => predicateToLua(p, rowVar)).join(" or ")})`
        : "false";
    case "not":
      return `not (${predicateToLua(pred.pred, rowVar)})`;
  }
}

/** Prints order-by specs as the body of a Space Lua `order by` clause. */
export function orderByToLua(
  specs: OrderBySpec[],
  rowVar: string | undefined,
): string {
  return specs
    .map((s) => {
      let out = fieldToLua(s.field, rowVar) + (s.desc ? " desc" : "");
      // The engine puts nulls first exactly when sorting descending, so only
      // a deviation from that needs spelling out.
      if (typeof s.nulls_first === "boolean" && s.nulls_first !== !!s.desc) {
        out += s.nulls_first ? " nulls first" : " nulls last";
      }
      return out;
    })
    .join(", ");
}

function conjuncts(pred: Predicate): Predicate[] {
  return pred.kind === "and" ? pred.preds.flatMap(conjuncts) : [pred];
}

/**
 * `pred` minus the conjuncts of `base` (the source's own predicate), or
 * undefined when nothing is left.
 */
export function withoutSourcePredicate(
  pred: Predicate,
  base: Predicate,
): Predicate | undefined {
  // Predicates are plain JSON data built by one planner, so key order is stable.
  const drop = new Set(conjuncts(base).map((p) => JSON.stringify(p)));
  const rest = conjuncts(pred).filter((p) => !drop.has(JSON.stringify(p)));
  if (rest.length === 0) return undefined;
  return rest.length === 1 ? rest[0] : { kind: "and", preds: rest };
}
