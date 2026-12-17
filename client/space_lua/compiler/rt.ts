// Runtime support for compiled Space Lua. Compiled code receives this module
// as `rt`: the driver for generator bodies, calls, indexing, assignment,
// `<close>` handling, budget ticks, and operator slow paths (operators.ts holds
// the operator semantics themselves). Behaviour follows the interpreter this
// replaced; "as the interpreter did" comments record why.
import type {
  ASTCtx,
  LuaExpression,
  LuaFunctionBody,
  NumericType,
} from "../ast.ts";
import { budgetTick, LuaBudgetStopped } from "../budget.ts";
import {
  missingMethodHint,
  nilPrefixError,
  nonNilForIndex,
  withHint,
} from "../error_hints.ts";
import { isTaggedFloat, makeLuaFloat, untagNumber } from "../numeric.ts";
import {
  luaOp as baseLuaOp,
  luaUnaryApply as baseLuaUnaryApply,
} from "../operators.ts";
import { isPromise } from "../rp.ts";
import {
  type CompiledLuaBody,
  type ILuaFunction,
  LUA_NONE,
  LuaBuiltinFunction,
  LuaEnv,
  LuaFunction,
  LuaMultiRes,
  LuaNativeJSFunction,
  LuaRuntimeError,
  LuaStackFrame,
  LuaTable,
  type LuaValue,
  luaCall,
  luaCloseFromMark,
  luaEnsureCloseStack,
  luaGet,
  luaIndexValue,
  luaMarkToBeClosed,
  luaSet,
  singleResult,
} from "../runtime.ts";
import { isSqlNull, SLIQ_NULL } from "../sliq_null.ts";
import { bodies, COMPILED_BLOCK } from "./codegen_util.ts";
import { evalExpression } from "./compile.ts";
import { decodeConsts } from "./consts_codec.ts";
import { positions, sites } from "./error_sites.ts";

// What generated code reaches through `rt` besides the functions below
export {
  bodies,
  decodeConsts,
  isPromise,
  LUA_NONE as NONE,
  LuaMultiRes,
  LuaRuntimeError,
  LuaTable,
  luaCloseFromMark,
  luaMarkToBeClosed,
  makeLuaFloat,
  positions,
  singleResult,
  SLIQ_NULL,
  sites,
  untagNumber,
};

// ---------------------------------------------------------------------------
// Generator driver: run synchronously until the body yields a promise, then
// continue asynchronously. A body that never awaits never allocates a Promise.

export const runtimeStats = { calls: 0 };

/**
 * Rethrows `err` from the expression at `ctx`: a plain JS error becomes a
 * LuaRuntimeError there (any thrown value, unlike wrapError).
 */
function exprError(err: any, ctx: ASTCtx, sf: LuaStackFrame): never {
  if (err instanceof LuaRuntimeError || err instanceof LuaBudgetStopped) {
    throw err;
  }
  throw new LuaRuntimeError(err?.message ?? String(err), sf.withCtx(ctx), err);
}

export function luaOp(
  op: string,
  a: LuaValue,
  b: LuaValue,
  lt: any,
  rt: any,
  ctx: ASTCtx,
  sf: LuaStackFrame,
): LuaValue {
  try {
    return baseLuaOp(op, a, b, lt, rt, ctx, sf);
  } catch (err) {
    exprError(err, ctx, sf);
  }
}

export function luaUnaryApply(
  operator: string,
  argKind: NumericType | undefined,
  ctx: ASTCtx,
  v: LuaValue,
  sf: LuaStackFrame,
) {
  try {
    return baseLuaUnaryApply(operator, argKind, ctx, v, sf);
  } catch (err) {
    exprError(err, ctx, sf);
  }
}

export function runCompiled(
  fn: LuaFunction,
  body: CompiledLuaBody,
  sf: LuaStackFrame,
  args: LuaValue[],
): LuaValue | Promise<LuaValue> {
  runtimeStats.calls++;
  return runChunk(body(sf, args), sf, fn.body.ctx);
}

export function runChunk(
  gen: Generator<Promise<LuaValue>, LuaValue, LuaValue>,
  sf: LuaStackFrame,
  ctx: ASTCtx,
): LuaValue | Promise<LuaValue> {
  let r: IteratorResult<Promise<LuaValue>, LuaValue>;
  try {
    r = gen.next();
  } catch (e) {
    throw wrapError(e, sf, ctx);
  }
  if (r.done) return r.value;
  return resume(gen, r.value, sf, ctx);
}

function resume(
  gen: Generator<Promise<LuaValue>, LuaValue, LuaValue>,
  p: Promise<LuaValue>,
  sf: LuaStackFrame,
  ctx: ASTCtx,
): Promise<LuaValue> {
  const isTickYield = (p as any)[TICK_YIELD] === true;
  return p.then(
    (v) => {
      const budget = sf.threadState.budget;
      // A budget yield is not the script waiting; the interpreter does not
      // mark it either (budgetTick re-reads the clock on resume instead).
      if (budget !== undefined && !isTickYield) {
        budget.awaited = true;
        budget.awaitEpoch = (budget.awaitEpoch ?? 0) + 1;
      }
      return step(gen, "next", v, sf, ctx);
    },
    (e) => step(gen, "throw", e, sf, ctx),
  );
}

function step(
  gen: Generator<Promise<LuaValue>, LuaValue, LuaValue>,
  method: "next" | "throw",
  arg: any,
  sf: LuaStackFrame,
  ctx: ASTCtx,
): LuaValue | Promise<LuaValue> {
  let r: IteratorResult<Promise<LuaValue>, LuaValue>;
  try {
    r = method === "next" ? gen.next(arg) : gen.throw(arg);
  } catch (e) {
    throw wrapError(e, sf, ctx);
  }
  if (r.done) return r.value;
  return resume(gen, r.value, sf, ctx);
}

/**
 * What a generator body's throw becomes at `ctx`: an Error-like object turns
 * into a LuaRuntimeError there; Lua errors and other thrown values (`error()`
 * with a non-string) pass through unchanged.
 */
export function wrapError(e: any, sf: LuaStackFrame, ctx: ASTCtx): any {
  if (e instanceof LuaRuntimeError || e instanceof LuaBudgetStopped) return e;
  if (e && typeof e === "object" && "message" in e) {
    return new LuaRuntimeError(e.message, sf.withCtx(ctx), e);
  }
  return e;
}

// ---------------------------------------------------------------------------
// Functions

/** Builds a LuaFunction whose body is already compiled. */
export function mkfn(
  body: LuaFunctionBody,
  env: LuaEnv,
  gen: CompiledLuaBody,
  name?: string,
): LuaFunction {
  body.block ??= COMPILED_BLOCK; // left out of the constant (signatureOf)
  const f = new LuaFunction(body, env, name ? { name } : {});
  f.compiled = gen;
  return f;
}

/** `return a, b, f()` → the single value, nothing, or a LuaMultiRes. */
export function ret(values: LuaValue[]): LuaValue {
  if (values.length === 0) return LUA_NONE;
  if (values.length === 1) return values[0];
  return new LuaMultiRes(values);
}

/** `return f()` / `return ...`: flatten a multi-result into a return value. */
export function retMulti(v: LuaValue): LuaValue {
  if (v instanceof LuaMultiRes) {
    return ret(v.flatten().values);
  }
  return v;
}

/** Appends `tail` (maybe a multi-result) to `head`. */
export function appendMulti(head: LuaValue[], tail: LuaValue): LuaValue[] {
  if (tail instanceof LuaMultiRes) {
    const vals = tail.flatten().values;
    for (let i = 0; i < vals.length; i++) head.push(vals[i]);
  } else {
    head.push(tail);
  }
  return head;
}

/** Flattens a raw (maybe multi) result into an array. */
export function toArray(v: LuaValue): LuaValue[] {
  if (v instanceof LuaMultiRes) return v.flatten().values;
  return [v];
}

export function call(
  callee: LuaValue,
  args: LuaValue[],
  ctx: ASTCtx,
  sf: LuaStackFrame,
): LuaValue | Promise<LuaValue> {
  // Fast path: a compiled Lua function called with resolved arguments needs
  // neither the interpreter's argument resolution nor two frame allocations.
  if (callee instanceof LuaFunction && callee.compiled) {
    const frame = new LuaStackFrame(
      sf.threadLocal,
      ctx,
      sf,
      callee,
      sf.threadState,
    );
    return runCompiled(callee, callee.compiled, frame, args);
  }
  if (
    typeof callee === "function" ||
    callee instanceof LuaNativeJSFunction ||
    callee instanceof LuaBuiltinFunction
  ) {
    // The interpreter wraps synchronous native errors with the call's ctx.
    try {
      return luaCall(callee, args, ctx, sf);
    } catch (e) {
      exprError(e, ctx, sf);
    }
  }
  return luaCall(callee, args, ctx, sf);
}

/** Resolves `obj:name` for a method call; throws the interpreter's errors. */
export function method(
  obj: LuaValue,
  name: string,
  fcExpr: any,
  env: LuaEnv,
  sf: LuaStackFrame,
  localName: string | null = null,
): LuaValue | Promise<LuaValue> {
  if (obj === null || obj === undefined) {
    throw nilPrefixError(fcExpr, errEnv(env, localName), sf);
  }
  if (obj instanceof LuaTable) {
    const raw = obj.rawGet(name);
    if (raw !== undefined && raw !== null) return raw;
    if (obj.metatable === null) return null;
  } else if (Array.isArray(obj)) {
    return null;
  }
  return luaIndexValue(obj, name, sf);
}

export function nilMethod(
  self: LuaValue,
  name: string,
  ctx: ASTCtx,
  sf: LuaStackFrame,
): never {
  throw new LuaRuntimeError(
    withHint(
      `attempt to call a nil value (method '${name}')`,
      missingMethodHint(self, name),
    ),
    sf.withCtx(ctx),
  );
}

/**
 * Throws the error for calling a nil value; generated code calls
 * `$c(prefix ?? $n(…), …)`, so the check comes before the arguments.
 */
export function nilCall(
  fcExpr: any,
  env: LuaEnv,
  sf: LuaStackFrame,
  localName: string | null = null,
): never {
  throw nilPrefixError(fcExpr, errEnv(env, localName), sf);
}

// ---------------------------------------------------------------------------
// Variables and indexing

export function gget(env: LuaEnv, name: string, sf: LuaStackFrame): LuaValue {
  const v = env.get(name, sf);
  return v === undefined ? null : v;
}

/**
 * `obj[key]`. `shape` is the access's indexShape (codegen_util.ts): its
 * `object` for nil-index errors, its `ctx` for position.
 */
export function index(
  obj: LuaValue,
  key: LuaValue,
  shape: { object: LuaExpression; ctx: ASTCtx },
  env: LuaEnv,
  sf: LuaStackFrame,
  localName: string | null = null,
): LuaValue | Promise<LuaValue> {
  // Fast path for the overwhelmingly common table field read: a present
  // key never consults __index, so the metatable only matters on a miss
  if (obj instanceof LuaTable && key != null) {
    const raw = obj.rawGet(key);
    if (raw !== undefined && raw !== null) return isSqlNull(raw) ? null : raw;
    if (obj.metatable === null) return null;
    return luaIndexValue(obj, key, sf);
  }
  if (obj === null || obj === undefined) {
    nonNilForIndex(obj, shape.object, errEnv(env, localName), sf, shape.ctx);
  }
  return luaGet(obj, key, shape.ctx, sf);
}

/**
 * `name.key` for a global `name`: gget and index in one call, as generated
 * code would do them (one await instead of two).
 */
export function gindex(
  env: LuaEnv,
  name: string,
  key: string,
  shape: { object: LuaExpression; ctx: ASTCtx },
  sf: LuaStackFrame,
): LuaValue | Promise<LuaValue> {
  const obj = gget(env, name, sf);
  if (isPromise(obj)) {
    return (obj as Promise<LuaValue>).then((o) =>
      index(singleResult(o), key, shape, env, sf),
    );
  }
  return index(singleResult(obj), key, shape, env, sf);
}

/** `obj[key] = value` with a fast path for plain tables. */
export function assign(
  obj: LuaValue,
  key: LuaValue,
  value: LuaValue,
  ctx: ASTCtx,
  sf: LuaStackFrame,
): void | Promise<void> {
  if (
    obj instanceof LuaTable &&
    obj.metatable === null &&
    key !== null &&
    key !== undefined &&
    !(typeof key === "number" && Number.isNaN(key)) &&
    !isTaggedFloat(key)
  ) {
    return obj.rawSet(key, value);
  }
  return luaSet(obj, key, value, sf.withCtx(ctx));
}

export function fnDefError(
  fnName: string,
  missing: string,
  settable: LuaValue,
  ctx: ASTCtx,
  sf: LuaStackFrame,
): never {
  throw new LuaRuntimeError(
    withHint(
      `cannot define function ${fnName}: '${missing}' is ${settable === false ? "false" : "nil"}`,
      `create the table first (${missing} = ${missing} or {}). Space Lua blocks load in priority order; add "-- priority: N" to the block that creates it if it lives elsewhere`,
    ),
    sf.withCtx(ctx),
  );
}

/** Env that makes error messages call `name` a local, as the interpreter does. */
export function errEnv(env: LuaEnv, localName: string | null): LuaEnv {
  if (localName === null) return env;
  const e = new LuaEnv(env);
  e.variables.set(localName, null);
  return e;
}

export function nameFn(v: LuaValue, key: LuaValue, doc?: any): void {
  if (v instanceof LuaFunction) {
    if (typeof key === "string") v.info.name ??= key;
    if (doc && !v.info.description) v.info = { ...v.info, ...doc };
  }
}

export function constAssignError(name: string, ctx: ASTCtx, sf: LuaStackFrame) {
  return new LuaRuntimeError(
    `attempt to assign to const variable '${name}'`,
    sf.withCtx(ctx),
  );
}

/**
 * An env view over compiled locals, for code that resolves names through an
 * env: query clauses (evaluated per row by the query engine) and memoized
 * row-invariant expressions.
 */
export class BridgeEnv extends LuaEnv {
  constructor(
    parent: LuaEnv,
    private readonly acc: Map<string, [() => LuaValue, (v: LuaValue) => void]>,
  ) {
    super(parent);
    for (const k of acc.keys()) this.variables.set(k, null);
  }

  override get(name: string, sf?: LuaStackFrame): LuaValue {
    const a = this.acc.get(name);
    if (a) {
      const v = a[0]();
      return v === undefined ? null : v;
    }
    return this.parent!.get(name, sf);
  }

  override set(key: string, value: LuaValue, sf?: LuaStackFrame, nt?: any) {
    const a = this.acc.get(key);
    if (a) {
      a[1](value);
      return;
    }
    this.parent!.set(key, value, sf, nt);
  }

  override setLocal(name: string, value: LuaValue) {
    const a = this.acc.get(name);
    if (a) {
      a[1](value);
      return;
    }
    super.setLocal(name, value);
  }

  override has(key: string): boolean {
    return this.acc.has(key) || this.parent!.has(key);
  }
}

export function bridge(
  parent: LuaEnv,
  acc: [string, () => LuaValue, (v: LuaValue) => void][],
): LuaEnv {
  const m = new Map<string, [() => LuaValue, (v: LuaValue) => void]>();
  for (const [k, g, s] of acc) m.set(k, [g, s]);
  return new BridgeEnv(parent, m);
}

// ---------------------------------------------------------------------------
// Tables

export function tset(t: LuaTable, k: LuaValue, v: LuaValue, sf: LuaStackFrame) {
  void t.set(k, v, sf);
}

/** Appends a (maybe multi) value at array index `i`; returns the next index. */
export function tappend(t: LuaTable, i: number, v: LuaValue): number {
  if (v instanceof LuaMultiRes) {
    const vals = v.flatten().values;
    for (let j = 0; j < vals.length; j++) t.rawSetArrayIndex(i++, vals[j]);
    return i;
  }
  t.rawSetArrayIndex(i, v);
  return i + 1;
}

// ---------------------------------------------------------------------------
// Loops

export function forStepZero(ctx: ASTCtx, sf: LuaStackFrame) {
  return new LuaRuntimeError("'for' step is zero", sf.withCtx(ctx));
}

export function forInIter(
  vals: LuaValue[],
  env: LuaEnv,
  ctx: ASTCtx,
  sf: LuaStackFrame,
): [ILuaFunction | any, LuaValue, LuaValue, LuaValue] {
  const flat = new LuaMultiRes(vals).flatten().values;
  let iter: any = flat[0];
  if (Array.isArray(iter) || iter instanceof LuaTable) {
    iter = (env.get("each") as ILuaFunction).call(sf, iter);
  }
  if (!iter?.call) {
    throw new LuaRuntimeError(
      `Cannot iterate over ${flat[0]}`,
      sf.withCtx(ctx),
    );
  }
  return [iter, flat[1] ?? null, flat[2] ?? null, flat[3] ?? null];
}

/** Snapshot of the close stack height; pair with luaCloseFromMark / closeErr. */
export function closeMark(sf: LuaStackFrame): number {
  return luaEnsureCloseStack(sf).length;
}

export function closeErr(
  sf: LuaStackFrame,
  mark: number,
  e: any,
): Promise<never> | never {
  const errObj: LuaValue =
    e instanceof LuaRuntimeError ? e.message : (e?.message ?? String(e));
  const preferOriginal = (closeErr: any): never => {
    if (e instanceof LuaBudgetStopped) throw e;
    throw closeErr;
  };
  let r: void | Promise<void>;
  try {
    r = luaCloseFromMark(sf, mark, errObj);
  } catch (ce: any) {
    return preferOriginal(ce);
  }
  if (isPromise(r)) {
    return (r as Promise<void>).then(() => {
      throw e;
    }, preferOriginal);
  }
  throw e;
}

export const NO_ERROR = Symbol("noError");

/**
 * Leaving a block with `<close>` values (the `finally` of generated code):
 * closes what was marked since `mark`, then rethrows `err` if there was one.
 */
export function closeEnd(
  sf: LuaStackFrame,
  mark: number,
  err: any,
): void | Promise<void> {
  return err === NO_ERROR
    ? luaCloseFromMark(sf, mark, null)
    : closeErr(sf, mark, err);
}

/** Compiled `Memo` node: evaluates once per cell, then reuses the value or error. */
export function memo(
  e: any,
  env: LuaEnv,
  sf: LuaStackFrame,
): LuaValue | Promise<LuaValue> {
  const cell = e.cell;
  switch (cell.state) {
    case "value":
      return cell.value;
    case "error":
      throw cell.error;
    case "pending":
      return cell.promise;
  }
  let result: any;
  try {
    result = evalExpression(e.expression, env, sf);
  } catch (err) {
    e.cell = { state: "error", error: err };
    throw err;
  }
  if (isPromise(result)) {
    const promise = result.then(
      (value: LuaValue) => {
        e.cell = { state: "value", value };
        return value;
      },
      (error: any) => {
        e.cell = { state: "error", error };
        throw error;
      },
    );
    e.cell = { state: "pending", promise };
    return promise;
  }
  e.cell = { state: "value", value: result };
  return result;
}

const TICK_YIELD = Symbol("tickYield");

/** budgetTick, with its yield promise tagged so the driver can tell it apart. */
export function tick(b: any): Promise<void> | undefined {
  const p = budgetTick(b);
  if (p !== undefined) (p as any)[TICK_YIELD] = true;
  return p;
}

// Queries: generated code evaluates the `from` sources and `limit`/`offset`
// values, these build and run the query (query_build.ts).
export {
  buildQuery,
  crossJoinCollection,
  crossJoinItems,
  queryCollection,
  runQuery,
} from "../query_build.ts";

/**
 * `..` may join `v` inline as `""+v` (binaryFastPath, codegen_util.ts): a
 * string, or an integer luaFormatNumber prints as String(n) does. Safe
 * integers only: beyond 2^53 Lua prints every digit, JS rounds or switches to
 * exponent notation. A plain -0 prints "0" either way. Floats (non-integral
 * plain numbers, tagged integral ones) are left to luaOp (%.14g).
 */
export function concatable(v: unknown): boolean {
  return typeof v === "string" || Number.isSafeInteger(v);
}

/** Throws a Lua error at `ctx` (used as an expression in generated code). */
export function raise(message: string, ctx: ASTCtx, sf: LuaStackFrame): never {
  throw new LuaRuntimeError(message, sf.withCtx(ctx));
}

/**
 * What PREAMBLE (codegen_util.ts) binds, by the names generated code uses:
 * chunk entries bind them from here (ENTRY_PREAMBLE).
 */
export const $ = {
  P: isPromise,
  R: singleResult,
  LuaTable,
  MR: LuaMultiRes,
  I: index,
  C: call,
  $n: nilCall,
  $s: tset,
  $g: gget,
  $G: gindex,
  $o: luaOp,
  $f: nameFn,
  $m: mkfn,
  $T: LuaTable,
  $N: SLIQ_NULL,
  $S: concatable,
  T: function lua_truthy(v: LuaValue): boolean {
    return v !== null && v !== undefined && v !== false;
  },
};
