import type { QueryCollationConfig } from "../../../plug-api/types/config.ts";
import type {
  LuaBinaryExpression,
  LuaExpression,
  LuaFunctionCallExpression,
  LuaUnaryExpression,
} from "../../space_lua/ast.ts";
import type { LuaOrderBy } from "../../space_lua/query_collection.ts";
import type { LuaEnv, LuaStackFrame } from "../../space_lua/runtime.ts";
import { NO_TRACE, type PlanTrace } from "./plan_notes.ts";
import {
  anchoredPatternPrefix,
  evalPushableLiteral,
  extractFieldPath,
  extractPushableField,
  isBuiltinStringFn,
  isBuiltinStringStartsWith,
  isBuiltinTableIncludes,
  isConstantExpr,
  stringLibCall,
} from "./planner_expr.ts";
import {
  fieldReason,
  NON_ARRAY_BUILTIN_FIELDS,
  NUMERIC_BUILTIN_FIELDS,
  type SourceFieldPolicy,
  unwrapParens,
} from "./planner_source.ts";
import type { OrderBySpec, Predicate } from "./query_plan.ts";

type CompiledPredicate = {
  pred: Predicate;
  canThrow: boolean;
};

/**
 * `string.find(f, "^lit")` or `string.match(f, "^lit")`, either syntax, as a
 * truthy test: the prefix `lit`. Only with exactly a subject and a pattern:
 * `init` moves the anchor and `plain` makes `^` literal. The engine errors on
 * a non-string field, where `string.find` would format a number instead; that
 * bails out to Space Lua, which then decides the row as it always would.
 */
async function compileAnchoredMatch(
  call: { name: string; args: LuaExpression[] },
  objectVariable: string | undefined,
  rowVars: ReadonlySet<string>,
  policy: SourceFieldPolicy,
  env: LuaEnv,
  sf: LuaStackFrame,
): Promise<CompiledPredicate | null> {
  if (call.name !== "find" && call.name !== "match") return null;
  if (call.args.length !== 2 || !isBuiltinStringFn(env, call.name)) {
    return null;
  }
  // The pattern first: a call that is no prefix test says so, not its field.
  const lit = await evalPushableLiteral(
    call.args[1],
    rowVars,
    env,
    sf,
    NO_TRACE,
  );
  const prefix =
    lit.ok && typeof lit.value === "string"
      ? anchoredPatternPrefix(lit.value)
      : null;
  if (prefix === null) {
    policy.trace.why("function_call");
    return null;
  }
  const field = extractPushableField(call.args[0], objectVariable, policy, env);
  if (!field) return null;
  return { pred: { kind: "prefix", field, prefix }, canThrow: true };
}

/**
 * `string.sub(f, 1, n) == "lit"`, either syntax, where `n` is the literal's
 * length in UTF-16 code units, which is what Space Lua's `sub` counts.
 */
async function compileSubPrefix(
  call: { name: string; args: LuaExpression[] },
  litExpr: LuaExpression,
  objectVariable: string | undefined,
  rowVars: ReadonlySet<string>,
  policy: SourceFieldPolicy,
  env: LuaEnv,
  sf: LuaStackFrame,
): Promise<CompiledPredicate | null> {
  if (call.name !== "sub" || call.args.length !== 3) return null;
  if (!isBuiltinStringFn(env, "sub")) return null;
  // The bounds and literal first: a mismatch says so, not the field.
  const lit = await evalPushableLiteral(litExpr, rowVars, env, sf, NO_TRACE);
  const from = await evalPushableLiteral(
    call.args[1],
    rowVars,
    env,
    sf,
    NO_TRACE,
  );
  const to = await evalPushableLiteral(
    call.args[2],
    rowVars,
    env,
    sf,
    NO_TRACE,
  );
  if (
    !lit.ok ||
    typeof lit.value !== "string" ||
    !from.ok ||
    from.value !== 1 ||
    !to.ok ||
    to.value !== lit.value.length
  ) {
    policy.trace.why("function_call");
    return null;
  }
  const field = extractPushableField(call.args[0], objectVariable, policy, env);
  if (!field) return null;
  return { pred: { kind: "prefix", field, prefix: lit.value }, canThrow: true };
}

/**
 * `call == other` as a prefix test: an anchored `find`/`match` compared with
 * `nil` (no match), or `sub(f, 1, n)` compared with a string literal.
 */
async function compilePrefixEquality(
  callExpr: LuaExpression,
  other: LuaExpression,
  objectVariable: string | undefined,
  rowVars: ReadonlySet<string>,
  policy: SourceFieldPolicy,
  env: LuaEnv,
  sf: LuaStackFrame,
): Promise<CompiledPredicate | null> {
  const call = stringLibCall(callExpr);
  if (!call) return null;
  if (unwrapParens(other).type === "Nil") {
    const matched = await compileAnchoredMatch(
      call,
      objectVariable,
      rowVars,
      policy,
      env,
      sf,
    );
    return matched && negatePredicate(matched);
  }
  return compileSubPrefix(
    call,
    other,
    objectVariable,
    rowVars,
    policy,
    env,
    sf,
  );
}

function negatePredicate(c: CompiledPredicate): CompiledPredicate {
  return c.pred.kind === "not"
    ? { pred: c.pred.pred, canThrow: c.canThrow }
    : { pred: { kind: "not", pred: c.pred }, canThrow: c.canThrow };
}

export function flattenAnd(
  expr: LuaExpression,
  out: LuaExpression[] = [],
): LuaExpression[] {
  const unwrapped = unwrapParens(expr);
  if (unwrapped.type === "Binary" && unwrapped.operator === "and") {
    flattenAnd(unwrapped.left, out);
    flattenAnd(unwrapped.right, out);
  } else {
    out.push(expr);
  }
  return out;
}

export function rebuildAnd(exprs: LuaExpression[]): LuaExpression | undefined {
  if (exprs.length === 0) return undefined;
  let cur = exprs[0];
  for (let i = 1; i < exprs.length; i++) {
    cur = {
      type: "Binary",
      operator: "and",
      left: cur,
      right: exprs[i],
      ctx: cur.ctx,
    };
  }
  return cur;
}

export function flipComparisonOp(op: string): string {
  switch (op) {
    case "<":
      return ">";
    case "<=":
      return ">=";
    case ">":
      return "<";
    case ">=":
      return "<=";
    default:
      return op;
  }
}

function rangePredicate(
  field: string,
  op: string,
  val: string | number,
): CompiledPredicate {
  switch (op) {
    case "<":
      return {
        pred: { kind: "range", field, max: { value: val, inclusive: false } },
        canThrow: true,
      };
    case "<=":
      return {
        pred: { kind: "range", field, max: { value: val, inclusive: true } },
        canThrow: true,
      };
    case ">":
      return {
        pred: { kind: "range", field, min: { value: val, inclusive: false } },
        canThrow: true,
      };
    case ">=":
      return {
        pred: { kind: "range", field, min: { value: val, inclusive: true } },
        canThrow: true,
      };
    default:
      throw new Error(`Unsupported range operator: ${op}`);
  }
}

export async function compileSinglePredicate(
  expr: LuaExpression,
  objectVariable: string | undefined,
  rowVars: ReadonlySet<string>,
  policy: SourceFieldPolicy,
  env: LuaEnv,
  sf: LuaStackFrame,
): Promise<CompiledPredicate | null> {
  const e = unwrapParens(expr);

  if (e.type === "Unary" && (e as LuaUnaryExpression).operator === "not") {
    const arg = (e as LuaUnaryExpression).argument;
    const bareField = extractPushableField(arg, objectVariable, policy, env);
    if (bareField) {
      return {
        pred: { kind: "falsy", field: bareField },
        canThrow: bareField.includes("."),
      };
    }
    const inner = await compileSinglePredicate(
      arg,
      objectVariable,
      rowVars,
      policy,
      env,
      sf,
    );
    if (!inner) return null;
    return {
      pred: { kind: "not", pred: inner.pred },
      canThrow: inner.canThrow,
    };
  }

  if (e.type === "Binary") {
    const bin = e as LuaBinaryExpression;
    if (bin.operator === "and" || bin.operator === "or") {
      const left = await compileSinglePredicate(
        bin.left,
        objectVariable,
        rowVars,
        policy,
        env,
        sf,
      );
      if (!left) return null;
      const right = await compileSinglePredicate(
        bin.right,
        objectVariable,
        rowVars,
        policy,
        env,
        sf,
      );
      if (!right) return null;
      return {
        pred: {
          kind: bin.operator,
          preds: [left.pred, right.pred],
        },
        canThrow: left.canThrow || right.canThrow,
      };
    }

    const op = bin.operator === "!=" ? "~=" : bin.operator;
    if (
      op === "==" ||
      op === "~=" ||
      op === "<" ||
      op === "<=" ||
      op === ">" ||
      op === ">="
    ) {
      if (op === "==" || op === "~=") {
        const eq =
          (await compilePrefixEquality(
            bin.left,
            bin.right,
            objectVariable,
            rowVars,
            policy,
            env,
            sf,
          )) ??
          (await compilePrefixEquality(
            bin.right,
            bin.left,
            objectVariable,
            rowVars,
            policy,
            env,
            sf,
          ));
        if (eq) return op === "==" ? eq : negatePredicate(eq);
      }

      let field = extractPushableField(bin.left, objectVariable, policy, env);
      let litExpr = bin.right;
      let effectiveOp = op;

      if (!field) {
        field = extractPushableField(bin.right, objectVariable, policy, env);
        litExpr = bin.left;
        effectiveOp = flipComparisonOp(op);
      }

      if (!field) {
        // Explain the side that isn't a constant: `0 == f(t.x)` is about `f(t.x)`.
        const side = isConstantExpr(bin.left) ? bin.right : bin.left;
        policy.trace.why(
          fieldReason(
            side,
            extractFieldPath(side, objectVariable, env),
            policy,
          ),
        );
        return null;
      }

      const lit = await evalPushableLiteral(
        litExpr,
        rowVars,
        env,
        sf,
        policy.trace,
      );
      if (!lit.ok) return null;

      if (effectiveOp === "==") {
        return {
          pred: { kind: "eq", field, value: lit.value },
          canThrow: field.includes("."),
        };
      }
      if (effectiveOp === "~=") {
        return {
          pred: { kind: "ne", field, value: lit.value },
          canThrow: field.includes("."),
        };
      }
      if (typeof lit.value !== "string" && typeof lit.value !== "number") {
        policy.trace.why("unsupported_range_value");
        return null;
      }
      return rangePredicate(field, effectiveOp, lit.value);
    }

    policy.trace.why("unsupported_operator");
    return null;
  }

  if (e.type === "FunctionCall") {
    const fc = e as LuaFunctionCallExpression;
    // Recognized forms below replace this with a more specific reason.
    policy.trace.why("function_call");
    if (fc.orderBy && fc.orderBy.length > 0) return null;

    // table.includes(field, stringLit)
    if (!fc.name && fc.args.length === 2 && isBuiltinTableIncludes(env)) {
      const prefix = unwrapParens(fc.prefix);
      if (
        prefix.type === "PropertyAccess" &&
        prefix.property === "includes" &&
        unwrapParens(prefix.object).type === "Variable" &&
        (unwrapParens(prefix.object) as { name: string }).name === "table"
      ) {
        const field = extractPushableField(
          fc.args[0],
          objectVariable,
          policy,
          env,
        );
        if (field && !NON_ARRAY_BUILTIN_FIELDS.has(field)) {
          const lit = await evalPushableLiteral(
            fc.args[1],
            rowVars,
            env,
            sf,
            policy.trace,
          );
          if (lit.ok && typeof lit.value === "string") {
            return {
              pred: { kind: "includes", field, value: lit.value },
              canThrow: field.includes("."),
            };
          }
        }
      }
    }

    // string.startsWith(field, stringPrefix) or field:startsWith(stringPrefix)
    if (isBuiltinStringStartsWith(env)) {
      let subjectExpr: LuaExpression | undefined;
      let prefixExpr: LuaExpression | undefined;

      if (!fc.name && fc.args.length === 2) {
        const prefix = unwrapParens(fc.prefix);
        if (
          prefix.type === "PropertyAccess" &&
          prefix.property === "startsWith" &&
          unwrapParens(prefix.object).type === "Variable" &&
          (unwrapParens(prefix.object) as { name: string }).name === "string"
        ) {
          subjectExpr = fc.args[0];
          prefixExpr = fc.args[1];
        }
      } else if (fc.name === "startsWith" && fc.args.length === 1) {
        subjectExpr = fc.prefix;
        prefixExpr = fc.args[0];
      }

      if (subjectExpr && prefixExpr) {
        const field = extractPushableField(
          subjectExpr,
          objectVariable,
          policy,
          env,
        );
        if (field) {
          const lit = await evalPushableLiteral(
            prefixExpr,
            rowVars,
            env,
            sf,
            policy.trace,
          );
          if (lit.ok && typeof lit.value === "string") {
            return {
              pred: { kind: "prefix", field, prefix: lit.value },
              canThrow: true,
            };
          }
        }
      }
    }

    // string.find(field, "^lit") or field:match("^lit"), and the like
    const call = stringLibCall(fc);
    if (call) {
      const matched = await compileAnchoredMatch(
        call,
        objectVariable,
        rowVars,
        policy,
        env,
        sf,
      );
      if (matched) return matched;
    }

    return null;
  }

  // Bare truthy field check: `where p.active` or `where active`
  const bareField = extractPushableField(e, objectVariable, policy, env);
  if (bareField) {
    return {
      pred: { kind: "truthy", field: bareField },
      canThrow: bareField.includes("."),
    };
  }

  return null;
}

export function combinePredicates(
  base: Predicate,
  extra: Predicate[],
): Predicate {
  if (extra.length === 0) return base;
  if (base.kind === "all") {
    return extra.length === 1 ? extra[0] : { kind: "and", preds: extra };
  }
  if (base.kind === "and") {
    return { kind: "and", preds: [...base.preds, ...extra] };
  }
  return { kind: "and", preds: [base, ...extra] };
}

export function isCollationConflictField(
  field: string,
  collation: QueryCollationConfig | undefined,
): boolean {
  if (!collation?.enabled) return false;
  return !NUMERIC_BUILTIN_FIELDS.has(field);
}

export function rootVariableName(expr: LuaExpression): string | undefined {
  let cur = unwrapParens(expr);
  while (cur.type === "PropertyAccess" || cur.type === "TableAccess") {
    cur = unwrapParens(cur.object);
  }
  return cur.type === "Variable" ? cur.name : undefined;
}

export function toOrderBySpecs(
  orderBy: LuaOrderBy[],
  extractField: (
    expr: LuaExpression,
  ) => { field: string; isNumeric: boolean } | null,
  collation: QueryCollationConfig | undefined,
  trace: PlanTrace,
): OrderBySpec[] | null {
  if (orderBy.length === 0) return [];
  const specs: OrderBySpec[] = [];
  for (const ob of orderBy) {
    if (ob.using !== undefined) {
      trace.why("order_using");
      return null;
    }
    const resolved = extractField(ob.expr);
    if (!resolved) return null;
    if (collation?.enabled && !resolved.isNumeric) {
      trace.why("collation");
      return null;
    }
    const nullsFirst =
      ob.nulls === "first" ? true : ob.nulls === "last" ? false : ob.desc;
    specs.push({
      field: resolved.field,
      desc: ob.desc,
      nulls_first: nullsFirst,
    });
  }
  return specs;
}
