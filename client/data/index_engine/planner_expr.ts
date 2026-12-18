import type {
  LuaExpression,
  LuaFunctionCallExpression,
  LuaMemoExpression,
  LuaPropField,
  LuaTableAccessExpression,
  LuaTableConstructor,
} from "../../space_lua/ast.ts";
import { evalExpression } from "../../space_lua/compiler/compile.ts";
import { isTaggedFloat, untagNumber } from "../../space_lua/numeric.ts";
import {
  LuaBuiltinFunction,
  type LuaEnv,
  type LuaStackFrame,
  LuaTable,
  type LuaValue,
  singleResult,
} from "../../space_lua/runtime.ts";
import { stringApi } from "../../space_lua/stdlib/string.ts";
import type { PlanTrace } from "./plan_notes.ts";
import {
  fieldReason,
  isPushableField,
  type SourceFieldPolicy,
  unwrapParens,
} from "./planner_source.ts";

type PushableLiteral = string | number | boolean | null;

export function isConstantExpr(expr: LuaExpression): boolean {
  const e = unwrapParens(expr);
  return (
    e.type === "Nil" ||
    e.type === "Boolean" ||
    e.type === "Number" ||
    e.type === "String" ||
    e.type === "Memo"
  );
}

/**
 * Extract a dotted field path for `sourceVar` (or bare/underscore fields when
 * `sourceVar` is undefined). Returns `null` for non-field expressions, dynamic
 * or numeric table indexing, or unbound identifiers present in `env`.
 */
export function extractFieldPath(
  expr: LuaExpression,
  sourceVar: string | undefined,
  env: LuaEnv,
  enforceUnboundScope = true,
): string | null {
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
        return null;
      }
      segments.push(key.value);
      cur = unwrapParens(cur.object);
      continue;
    }
    if (cur.type === "Variable") {
      if (sourceVar !== undefined) {
        if (cur.name !== sourceVar || segments.length === 0) {
          return null;
        }
        return segments.reverse().join(".");
      }
      if (cur.name === "_") {
        if (segments.length === 0) return null;
        return segments.reverse().join(".");
      }
      // Without `objectVariable`, `buildItemEnvLocal` shadows globals only when
      // a doc has that property; fall back to residual if `name` is bound in `env`.
      if (enforceUnboundScope && env.has(cur.name)) {
        const envVal = env.get(cur.name);
        if (envVal !== null && envVal !== undefined) {
          return null;
        }
      }
      segments.push(cur.name);
      return segments.reverse().join(".");
    }
    return null;
  }
}

export function extractPushableField(
  expr: LuaExpression,
  sourceVar: string | undefined,
  policy: SourceFieldPolicy,
  env: LuaEnv,
): string | null {
  const field = extractFieldPath(expr, sourceVar, env);
  if (field && isPushableField(policy, field)) return field;
  policy.trace?.why(fieldReason(expr, field, policy));
  return null;
}

function containsUnsafeNode(
  node: unknown,
  rowVars: ReadonlySet<string>,
  allowFunctionsAndVars: boolean,
): boolean {
  if (node === null || typeof node !== "object") return false;
  if (Array.isArray(node)) {
    return node.some((item) =>
      containsUnsafeNode(item, rowVars, allowFunctionsAndVars),
    );
  }
  const n = node as Record<string, any>;
  if (typeof n.type === "string") {
    switch (n.type) {
      case "Variable":
        if (!allowFunctionsAndVars) return true;
        return rowVars.has(n.name);
      case "FunctionDefinition":
      case "FunctionBody":
      case "Query":
        return true;
      case "FunctionCall": {
        if (!allowFunctionsAndVars) return true;
        const fc = n as LuaFunctionCallExpression;
        if (
          !fc.name &&
          fc.prefix.type === "PropertyAccess" &&
          fc.prefix.property === "random" &&
          fc.prefix.object.type === "Variable" &&
          fc.prefix.object.name === "math"
        ) {
          return true;
        }
        break;
      }
      case "FilteredCall":
      case "AggregateCall":
        return true;
    }
  }
  for (const key of Object.keys(n)) {
    if (key === "ctx" || key === "cell") continue;
    if (containsUnsafeNode(n[key], rowVars, allowFunctionsAndVars)) {
      return true;
    }
  }
  return false;
}

function isRowInvariantExpr(
  expr: LuaExpression,
  rowVars: ReadonlySet<string>,
): boolean {
  const unwrapped = unwrapParens(expr);
  if (unwrapped.type === "Memo") {
    return true;
  }
  // When `rowVars` is empty (unbound collection query), bare identifiers may
  // resolve per-row against item fields, so only variable-free constants count.
  const allowFunctionsAndVars = rowVars.size > 0;
  return !containsUnsafeNode(unwrapped, rowVars, allowFunctionsAndVars);
}

function normalizeLiteralValue(
  raw: LuaValue,
): { ok: true; value: PushableLiteral } | { ok: false } {
  const val = singleResult(raw);
  if (val === null || val === undefined) {
    return { ok: true, value: null };
  }
  if (typeof val === "boolean" || typeof val === "string") {
    return { ok: true, value: val };
  }
  const num = isTaggedFloat(val) ? untagNumber(val) : val;
  if (typeof num === "number" && Number.isFinite(num)) {
    return { ok: true, value: Object.is(num, -0) ? 0 : num };
  }
  return { ok: false };
}

export async function evalPushableLiteral(
  expr: LuaExpression,
  rowVars: ReadonlySet<string>,
  env: LuaEnv,
  sf: LuaStackFrame,
  trace?: PlanTrace,
): Promise<{ ok: true; value: PushableLiteral } | { ok: false }> {
  const unwrapped = unwrapParens(expr);
  if (unwrapped.type === "Memo") {
    const memo = unwrapped as LuaMemoExpression;
    if (memo.cell.state === "value") {
      const lit = normalizeLiteralValue(memo.cell.value);
      if (!lit.ok) trace?.why("non_literal_value");
      return lit;
    }
    if (memo.cell.state === "error") {
      trace?.why("non_literal_value");
      return { ok: false };
    }
    try {
      const value = singleResult(
        await evalExpression(memo.expression, env, sf),
      );
      memo.cell = { state: "value", value };
      const lit = normalizeLiteralValue(value);
      if (!lit.ok) trace?.why("non_literal_value");
      return lit;
    } catch {
      trace?.why("non_literal_value");
      return { ok: false };
    }
  }

  if (!isRowInvariantExpr(unwrapped, rowVars)) {
    trace?.why("non_literal_value");
    return { ok: false };
  }

  try {
    const raw = await evalExpression(unwrapped, env, sf);
    const lit = normalizeLiteralValue(raw);
    if (!lit.ok) trace?.why("non_literal_value");
    return lit;
  } catch {
    trace?.why("non_literal_value");
    return { ok: false };
  }
}

export function isBuiltinTableIncludes(env: LuaEnv): boolean {
  const tbl = env.get("table");
  if (tbl === undefined || tbl === null) return true;
  if (!(tbl instanceof LuaTable) || tbl.metatable) return false;
  const fn = tbl.rawGet("includes");
  return (
    fn instanceof LuaBuiltinFunction &&
    fn.info?.description ===
      "Returns whether any table value is Lua-equal to a requested value."
  );
}

function isBuiltinTableSelect(env: LuaEnv): boolean {
  const tbl = env.get("table");
  if (tbl === undefined || tbl === null) return true;
  if (!(tbl instanceof LuaTable) || tbl.metatable) return false;
  const fn = tbl.rawGet("select");
  return (
    fn instanceof LuaBuiltinFunction &&
    fn.info?.description ===
      "Copies selected keys from a table into a new table."
  );
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * `table.select(t, "a", "b")` or `table.select(t, {"a", "b"})` on the row
 * variable, as the `{a = t.a, b = t.b}` it builds: the builtin leaves out a
 * key whose value is nil, as a table constructor does. Null for anything
 * else, including duplicate or non-identifier keys.
 */
export function tableSelectAsConstructor(
  expr: LuaExpression,
  objectVariable: string | undefined,
  env: LuaEnv,
): LuaTableConstructor | null {
  if (expr.type !== "FunctionCall" || expr.name || !objectVariable) {
    return null;
  }
  const prefix = unwrapParens(expr.prefix);
  if (
    prefix.type !== "PropertyAccess" ||
    prefix.property !== "select" ||
    unwrapParens(prefix.object).type !== "Variable" ||
    (unwrapParens(prefix.object) as { name: string }).name !== "table" ||
    !isBuiltinTableSelect(env)
  ) {
    return null;
  }
  const [row, ...rest] = expr.args.map(unwrapParens);
  if (row?.type !== "Variable" || row.name !== objectVariable) return null;
  let keyExprs: LuaExpression[] = rest;
  if (rest.length === 1 && rest[0].type === "TableConstructor") {
    const fields = rest[0].fields;
    if (fields.some((f) => f.type !== "ExpressionField")) return null;
    keyExprs = fields.map((f) => unwrapParens(f.value));
  }
  if (keyExprs.length === 0) return null;
  const fields: LuaPropField[] = [];
  const seen = new Set<string>();
  for (const k of keyExprs) {
    if (k.type !== "String" || !IDENTIFIER.test(k.value) || seen.has(k.value)) {
      return null;
    }
    seen.add(k.value);
    fields.push({
      type: "PropField",
      key: k.value,
      value: {
        type: "PropertyAccess",
        object: row,
        property: k.value,
        ctx: k.ctx,
      },
      ctx: k.ctx,
    });
  }
  return { type: "TableConstructor", fields, ctx: expr.ctx };
}

/** `string.<name>` in `env` is Space Lua's own. */
export function isBuiltinStringFn(env: LuaEnv, name: string): boolean {
  const str = env.get("string");
  if (str === undefined || str === null) return true;
  if (!(str instanceof LuaTable) || str.metatable) return false;
  const fn = str.rawGet(name);
  const builtin = stringApi.rawGet(name);
  return (
    fn instanceof LuaBuiltinFunction &&
    builtin instanceof LuaBuiltinFunction &&
    fn.info?.description === builtin.info?.description
  );
}

export function isBuiltinStringStartsWith(env: LuaEnv): boolean {
  return isBuiltinStringFn(env, "startsWith");
}

/** `string.<name>(s, ...)` or `s:<name>(...)`, its arguments subject first. */
export function stringLibCall(
  expr: LuaExpression,
): { name: string; args: LuaExpression[] } | null {
  const e = unwrapParens(expr);
  if (e.type !== "FunctionCall") return null;
  const fc = e as LuaFunctionCallExpression;
  if (fc.orderBy && fc.orderBy.length > 0) return null;
  if (fc.name) return { name: fc.name, args: [fc.prefix, ...fc.args] };
  const prefix = unwrapParens(fc.prefix);
  if (prefix.type !== "PropertyAccess") return null;
  const object = unwrapParens(prefix.object);
  if (object.type !== "Variable" || object.name !== "string") return null;
  return { name: prefix.property, args: fc.args };
}

const LUA_PATTERN_MAGIC = new Set("^$()%.[]*+-?");

/**
 * The literal an anchored Lua pattern tests as a prefix: `"^a%.b"` is `"a.b"`.
 * Null when anything after the `^` is live magic: classes, sets, captures,
 * quantifiers, a `$` anchor, or a `%` escaping anything but a magic character.
 */
export function anchoredPatternPrefix(pattern: string): string | null {
  if (!pattern.startsWith("^")) return null;
  let out = "";
  for (let i = 1; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "%") {
      const escaped = pattern[i + 1];
      if (escaped === undefined || !LUA_PATTERN_MAGIC.has(escaped)) {
        return null;
      }
      out += escaped;
      i++;
    } else if (LUA_PATTERN_MAGIC.has(c)) {
      return null;
    } else {
      out += c;
    }
  }
  return out;
}
