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
  isFastJSArg,
  LUA_NONE,
  LuaBuiltinFunction,
  LuaEnv,
  LuaFunction,
  LuaMultiRes,
  LuaNativeJSFunction,
  LuaPairIterator,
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
  luaValueToJS,
  materializeFrame,
  singleResult,
  topFn,
} from "../runtime.ts";
import { isSqlNull, SLIQ_NULL } from "../sliq_null.ts";
import { bodies, COMPILED_BLOCK } from "./codegen_util.ts";
import { evalExpression } from "./compile.ts";
import { decodeConsts } from "./consts_codec.ts";
import {
  type ChunkPositions,
  type ChunkSites,
  positions,
  siteTable as sites,
} from "./error_sites.ts";
import {
  buildQuery,
  crossJoinCollection,
  crossJoinItems as baseCrossJoinItems,
  queryCollection,
  runQuery,
} from "../query_build.ts";

export type CtxTable = ChunkPositions | any[];
export type SiteTable = ChunkSites | any[];

export function resolveCtx(q: CtxTable, i: number): ASTCtx {
  return Array.isArray(q) ? q[i] : q.ctx(i);
}

export function resolveSite(s: SiteTable, i: number): any {
  return Array.isArray(s) ? s[i] : s.site(i);
}

export function resolveSiteCtx(s: SiteTable, i: number): ASTCtx {
  return Array.isArray(s) ? s[i].ctx : s.ctx(i);
}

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
  q: CtxTable,
  idx: number,
  sf: LuaStackFrame,
): LuaValue {
  const ctx = resolveCtx(q, idx);
  try {
    return baseLuaOp(op, a, b, lt, rt, ctx, sf);
  } catch (err) {
    exprError(err, ctx, sf);
  }
}

export function luaUnaryApply(
  operator: string,
  argKind: NumericType | undefined,
  q: CtxTable,
  idx: number,
  v: LuaValue,
  sf: LuaStackFrame,
) {
  const ctx = resolveCtx(q, idx);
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
  if (typeof body === "function")
    return runChunk(body(sf, ...args), sf, fn.body.ctx);
  try {
    return body.direct(sf, ...args);
  } catch (e) {
    throw wrapError(e, sf, fn.body.ctx);
  }
}

// Only a promise at the return site needs the driver's budget and error handling.
function* awaitSingle(
  p: Promise<LuaValue>,
): Generator<Promise<LuaValue>, LuaValue, LuaValue> {
  return singleResult(yield p);
}

function* awaitValue(
  p: Promise<LuaValue>,
): Generator<Promise<LuaValue>, LuaValue, LuaValue> {
  return yield p;
}

function* awaitNone(
  p: Promise<LuaValue>,
): Generator<Promise<LuaValue>, LuaValue, LuaValue> {
  yield p;
  return LUA_NONE;
}

export function tailResult(v: LuaValue, sf: LuaStackFrame): LuaValue {
  return isPromise(v)
    ? runChunk(awaitSingle(v), sf, topFn(sf)!.body.ctx)
    : singleResult(v);
}

export function tailAwait(v: LuaValue, sf: LuaStackFrame): LuaValue {
  return isPromise(v) ? runChunk(awaitValue(v), sf, topFn(sf)!.body.ctx) : v;
}

export function tailNone(v: LuaValue, sf: LuaStackFrame): LuaValue {
  return isPromise(v)
    ? runChunk(awaitNone(v), sf, topFn(sf)!.body.ctx)
    : LUA_NONE;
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
  const snap = materializeFrame(sf);
  const resumeSf =
    snap.csDepth === 0
      ? snap
      : new LuaStackFrame(
          snap.threadLocal,
          snap.astCtx,
          snap.parent,
          snap.currentFunction,
          snap.threadState,
          0,
          true,
        );
  return resume(gen, r.value, resumeSf, ctx);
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
  const ts = sf.threadState;
  const prevResumed = ts.resumedFrame;
  ts.resumedFrame = sf;
  try {
    r = method === "next" ? gen.next(arg) : gen.throw(arg);
  } catch (e) {
    throw wrapError(e, sf, ctx);
  } finally {
    ts.resumedFrame = prevResumed;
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
  compiled: CompiledLuaBody,
  name?: string,
): LuaFunction {
  body.block ??= COMPILED_BLOCK; // left out of the constant (signatureOf)
  const f = new LuaFunction(body, env, name ? { name } : undefined);
  f.compiled = compiled;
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
  q: CtxTable,
  idx: number,
  sf: LuaStackFrame,
): LuaValue | Promise<LuaValue> {
  if (callee instanceof LuaFunction && callee.compiled) {
    runtimeStats.calls++;
    const ts = sf.threadState;
    const cs = (ts.callStack ??= []);
    const depth = cs.length;
    cs.push(q, idx, callee);
    try {
      const body = callee.compiled;
      if (typeof body === "function") {
        return runChunk(body(sf, ...args), sf, callee.body.ctx);
      }
      return body.direct(sf, ...args);
    } catch (e) {
      throw wrapError(e, sf, callee.body.ctx);
    } finally {
      cs.length = depth;
    }
  }
  const ctx = resolveCtx(q, idx);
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

export function call0(
  callee: LuaValue,
  q: CtxTable,
  idx: number,
  sf: LuaStackFrame,
): LuaValue | Promise<LuaValue> {
  if (callee instanceof LuaFunction && callee.compiled) {
    runtimeStats.calls++;
    const ts = sf.threadState;
    const cs = (ts.callStack ??= []);
    const depth = cs.length;
    cs.push(q, idx, callee);
    try {
      const body = callee.compiled;
      return typeof body === "function"
        ? runChunk(body(sf), sf, callee.body.ctx)
        : body.direct(sf);
    } catch (e) {
      throw wrapError(e, sf, callee.body.ctx);
    } finally {
      cs.length = depth;
    }
  }
  if (callee instanceof LuaBuiltinFunction) {
    try {
      return callee.fn(sf);
    } catch (e) {
      exprError(e, resolveCtx(q, idx), sf);
    }
  }
  if (callee instanceof LuaNativeJSFunction) {
    try {
      return callee.call0(sf);
    } catch (e) {
      exprError(e, resolveCtx(q, idx), sf);
    }
  }
  return call(callee, [], q, idx, sf);
}

export function call1(
  callee: LuaValue,
  a0: LuaValue,
  q: CtxTable,
  idx: number,
  sf: LuaStackFrame,
): LuaValue | Promise<LuaValue> {
  if (callee instanceof LuaFunction && callee.compiled) {
    runtimeStats.calls++;
    const ts = sf.threadState;
    const cs = (ts.callStack ??= []);
    const depth = cs.length;
    cs.push(q, idx, callee);
    try {
      const body = callee.compiled;
      return typeof body === "function"
        ? runChunk(body(sf, a0), sf, callee.body.ctx)
        : body.direct(sf, a0);
    } catch (e) {
      throw wrapError(e, sf, callee.body.ctx);
    } finally {
      cs.length = depth;
    }
  }
  if (callee instanceof LuaBuiltinFunction) {
    try {
      return callee.fn(sf, a0);
    } catch (e) {
      exprError(e, resolveCtx(q, idx), sf);
    }
  }
  if (callee instanceof LuaNativeJSFunction) {
    try {
      return callee.call1(sf, a0);
    } catch (e) {
      exprError(e, resolveCtx(q, idx), sf);
    }
  }
  return call(callee, [a0], q, idx, sf);
}

export function call2(
  callee: LuaValue,
  a0: LuaValue,
  a1: LuaValue,
  q: CtxTable,
  idx: number,
  sf: LuaStackFrame,
): LuaValue | Promise<LuaValue> {
  if (callee instanceof LuaFunction && callee.compiled) {
    runtimeStats.calls++;
    const ts = sf.threadState;
    const cs = (ts.callStack ??= []);
    const depth = cs.length;
    cs.push(q, idx, callee);
    try {
      const body = callee.compiled;
      return typeof body === "function"
        ? runChunk(body(sf, a0, a1), sf, callee.body.ctx)
        : body.direct(sf, a0, a1);
    } catch (e) {
      throw wrapError(e, sf, callee.body.ctx);
    } finally {
      cs.length = depth;
    }
  }
  if (callee instanceof LuaBuiltinFunction) {
    try {
      return callee.fn(sf, a0, a1);
    } catch (e) {
      exprError(e, resolveCtx(q, idx), sf);
    }
  }
  if (callee instanceof LuaNativeJSFunction) {
    try {
      return callee.call2(sf, a0, a1);
    } catch (e) {
      exprError(e, resolveCtx(q, idx), sf);
    }
  }
  return call(callee, [a0, a1], q, idx, sf);
}

export function call3(
  callee: LuaValue,
  a0: LuaValue,
  a1: LuaValue,
  a2: LuaValue,
  q: CtxTable,
  idx: number,
  sf: LuaStackFrame,
): LuaValue | Promise<LuaValue> {
  if (callee instanceof LuaFunction && callee.compiled) {
    runtimeStats.calls++;
    const ts = sf.threadState;
    const cs = (ts.callStack ??= []);
    const depth = cs.length;
    cs.push(q, idx, callee);
    try {
      const body = callee.compiled;
      return typeof body === "function"
        ? runChunk(body(sf, a0, a1, a2), sf, callee.body.ctx)
        : body.direct(sf, a0, a1, a2);
    } catch (e) {
      throw wrapError(e, sf, callee.body.ctx);
    } finally {
      cs.length = depth;
    }
  }
  if (callee instanceof LuaBuiltinFunction) {
    try {
      return callee.fn(sf, a0, a1, a2);
    } catch (e) {
      exprError(e, resolveCtx(q, idx), sf);
    }
  }
  if (callee instanceof LuaNativeJSFunction) {
    try {
      return callee.call3(sf, a0, a1, a2);
    } catch (e) {
      exprError(e, resolveCtx(q, idx), sf);
    }
  }
  return call(callee, [a0, a1, a2], q, idx, sf);
}

export function dcall0(
  fn: LuaFunction,
  body: CompiledLuaBody,
  q: CtxTable,
  idx: number,
  sf: LuaStackFrame,
): LuaValue | Promise<LuaValue> {
  runtimeStats.calls++;
  const ts = sf.threadState;
  const cs = (ts.callStack ??= []);
  const depth = cs.length;
  cs.push(q, idx, fn);
  try {
    return typeof body === "function"
      ? runChunk(body(sf), sf, fn.body.ctx)
      : body.direct(sf);
  } catch (e) {
    throw wrapError(e, sf, fn.body.ctx);
  } finally {
    cs.length = depth;
  }
}

export function dcall1(
  fn: LuaFunction,
  body: CompiledLuaBody,
  a0: LuaValue,
  q: CtxTable,
  idx: number,
  sf: LuaStackFrame,
): LuaValue | Promise<LuaValue> {
  runtimeStats.calls++;
  const ts = sf.threadState;
  const cs = (ts.callStack ??= []);
  const depth = cs.length;
  cs.push(q, idx, fn);
  try {
    return typeof body === "function"
      ? runChunk(body(sf, a0), sf, fn.body.ctx)
      : body.direct(sf, a0);
  } catch (e) {
    throw wrapError(e, sf, fn.body.ctx);
  } finally {
    cs.length = depth;
  }
}

export function dcall2(
  fn: LuaFunction,
  body: CompiledLuaBody,
  a0: LuaValue,
  a1: LuaValue,
  q: CtxTable,
  idx: number,
  sf: LuaStackFrame,
): LuaValue | Promise<LuaValue> {
  runtimeStats.calls++;
  const ts = sf.threadState;
  const cs = (ts.callStack ??= []);
  const depth = cs.length;
  cs.push(q, idx, fn);
  try {
    return typeof body === "function"
      ? runChunk(body(sf, a0, a1), sf, fn.body.ctx)
      : body.direct(sf, a0, a1);
  } catch (e) {
    throw wrapError(e, sf, fn.body.ctx);
  } finally {
    cs.length = depth;
  }
}

export function dcall3(
  fn: LuaFunction,
  body: CompiledLuaBody,
  a0: LuaValue,
  a1: LuaValue,
  a2: LuaValue,
  q: CtxTable,
  idx: number,
  sf: LuaStackFrame,
): LuaValue | Promise<LuaValue> {
  runtimeStats.calls++;
  const ts = sf.threadState;
  const cs = (ts.callStack ??= []);
  const depth = cs.length;
  cs.push(q, idx, fn);
  try {
    return typeof body === "function"
      ? runChunk(body(sf, a0, a1, a2), sf, fn.body.ctx)
      : body.direct(sf, a0, a1, a2);
  } catch (e) {
    throw wrapError(e, sf, fn.body.ctx);
  } finally {
    cs.length = depth;
  }
}

/**
 * Calls to local functions that never return a promise (`alwaysSync`), whose
 * call sites don't await. The same functions as dcall0..3, under their own
 * names so the async shadow test harness, which wraps dcall0..3 in promises,
 * leaves these alone.
 */
export const dcallSync0 = dcall0;
export const dcallSync1 = dcall1;
export const dcallSync2 = dcall2;
export const dcallSync3 = dcall3;

/** Resolves `obj:name` for a method call; throws the interpreter's errors. */
export function method(
  obj: LuaValue,
  name: string,
  s: SiteTable,
  idx: number,
  env: LuaEnv,
  sf: LuaStackFrame,
  localName: string | null = null,
): LuaValue | Promise<LuaValue> {
  if (obj === null || obj === undefined) {
    throw nilPrefixError(resolveSite(s, idx), errEnv(env, localName), sf);
  }
  if (obj instanceof LuaTable) {
    const raw = obj.rawGet(name);
    if (raw !== undefined && raw !== null) return raw;
    const mt = obj.metatable;
    if (mt === null) return null;
    const mm = mt.rawGet("__index");
    if (mm instanceof LuaTable) {
      const v = mm.rawGet(name);
      if (v !== undefined && v !== null) return isSqlNull(v) ? null : v;
      if (mm.metatable === null) return null;
      return luaIndexValue(mm, name, sf, true);
    }
    return luaIndexValue(obj, name, sf, true);
  } else if (Array.isArray(obj)) {
    return null;
  }
  return luaIndexValue(obj, name, sf);
}

export function nilMethod(
  self: LuaValue,
  name: string,
  q: CtxTable,
  idx: number,
  sf: LuaStackFrame,
): never {
  throw new LuaRuntimeError(
    withHint(
      `attempt to call a nil value (method '${name}')`,
      missingMethodHint(self, name),
    ),
    sf.withCtx(resolveCtx(q, idx)),
  );
}

/**
 * Throws the error for calling a nil value; generated code calls
 * `$c(prefix ?? $n(…), …)`, so the check comes before the arguments.
 */
export function nilCall(
  s: SiteTable,
  idx: number,
  env: LuaEnv,
  sf: LuaStackFrame,
  localName: string | null = null,
): never {
  throw nilPrefixError(resolveSite(s, idx), errEnv(env, localName), sf);
}

// ---------------------------------------------------------------------------
// Variables and indexing

export function gget(env: LuaEnv, name: string, sf: LuaStackFrame): LuaValue {
  const v = env.get(name, sf);
  if (v === undefined) return null;
  return isPromise(v) ? v.then(singleResult) : singleResult(v);
}

/** Fast path for `obj.key` where `key` is statically a string. */
export function prop(
  obj: LuaValue,
  key: string,
  s: SiteTable,
  idx: number,
  env: LuaEnv,
  sf: LuaStackFrame,
  localName: string | null = null,
): LuaValue | Promise<LuaValue> {
  if (obj instanceof LuaTable) {
    const raw = obj.rawGetString(key);
    if (raw !== undefined) return raw === SLIQ_NULL ? null : raw;
    const mt = obj.metatable;
    if (mt === null) return null;
    const mm = mt.rawGetString("__index");
    if (mm instanceof LuaTable) {
      const v = mm.rawGetString(key);
      if (v !== undefined) return v === SLIQ_NULL ? null : v;
      if (mm.metatable === null) return null;
      return luaIndexValue(mm, key, sf, true);
    }
    return luaIndexValue(obj, key, sf, true);
  }
  if (obj === null || obj === undefined) {
    const shape = resolveSite(s, idx);
    nonNilForIndex(obj, shape.object, errEnv(env, localName), sf, shape.ctx);
  }
  if (typeof obj === "object" && !isTaggedFloat(obj)) {
    if (obj instanceof LuaEnv) {
      return obj.get(key, sf);
    }
    const val = (obj as Record<string, any>)[key];
    if (typeof val === "function") return val.bind(obj);
    return val === undefined ? null : val;
  }
  if (typeof obj === "string") {
    return luaGet(obj, key, null, sf);
  }
  return luaGet(obj, key, resolveSiteCtx(s, idx), sf);
}

function resolveTableProp(
  obj: LuaTable,
  key: string,
  sf: LuaStackFrame,
): LuaValue | Promise<LuaValue> {
  const raw = obj.rawGetString(key);
  if (raw !== undefined) return raw === SLIQ_NULL ? null : raw;
  const mt = obj.metatable;
  if (mt === null) return null;
  const mm = mt.rawGetString("__index");
  if (mm instanceof LuaTable) {
    const v = mm.rawGetString(key);
    if (v !== undefined) return v === SLIQ_NULL ? null : v;
    if (mm.metatable === null) return null;
    return luaIndexValue(mm, key, sf, true);
  }
  return luaIndexValue(obj, key, sf, true);
}

export function callProp0(
  obj: LuaValue,
  key: string,
  sProp: SiteTable,
  propIdx: number,
  sCall: SiteTable,
  callIdx: number,
  q: CtxTable,
  qIdx: number,
  env: LuaEnv,
  sf: LuaStackFrame,
  localName: string | null = null,
): LuaValue | Promise<LuaValue> {
  if (obj instanceof LuaTable) {
    const callee = resolveTableProp(obj, key, sf);
    if (isPromise(callee)) {
      return (callee as Promise<LuaValue>).then((c) => {
        if (c === null || c === undefined || c === SLIQ_NULL) {
          nilCall(sCall, callIdx, env, sf);
        }
        return call0(c, q, qIdx, sf);
      });
    }
    if (callee === null || callee === undefined || callee === SLIQ_NULL) {
      nilCall(sCall, callIdx, env, sf);
    }
    return call0(callee, q, qIdx, sf);
  }
  if (obj === null || obj === undefined) {
    const shape = resolveSite(sProp, propIdx);
    nonNilForIndex(obj, shape.object, errEnv(env, localName), sf, shape.ctx);
  }
  if (
    typeof obj === "object" &&
    !(obj instanceof LuaEnv) &&
    !isTaggedFloat(obj)
  ) {
    const fn = (obj as Record<string, any>)[key];
    if (typeof fn === "function") {
      try {
        return fn.call(obj);
      } catch (e) {
        exprError(e, resolveCtx(q, qIdx), sf);
      }
    }
    if (fn === null || fn === undefined) {
      nilCall(sCall, callIdx, env, sf);
    }
    return call0(fn, q, qIdx, sf);
  }
  const callee = luaGet(
    obj,
    key,
    typeof obj === "string" ? null : resolveSiteCtx(sProp, propIdx),
    sf,
  );
  if (isPromise(callee)) {
    return (callee as Promise<LuaValue>).then((c) => {
      if (c === null || c === undefined || c === SLIQ_NULL) {
        nilCall(sCall, callIdx, env, sf);
      }
      return call0(c, q, qIdx, sf);
    });
  }
  if (callee === null || callee === undefined || callee === SLIQ_NULL) {
    nilCall(sCall, callIdx, env, sf);
  }
  return call0(callee, q, qIdx, sf);
}

export function callProp1(
  obj: LuaValue,
  key: string,
  a0: LuaValue,
  sProp: SiteTable,
  propIdx: number,
  sCall: SiteTable,
  callIdx: number,
  q: CtxTable,
  qIdx: number,
  env: LuaEnv,
  sf: LuaStackFrame,
  localName: string | null = null,
): LuaValue | Promise<LuaValue> {
  if (obj instanceof LuaTable) {
    const callee = resolveTableProp(obj, key, sf);
    if (isPromise(callee)) {
      return (callee as Promise<LuaValue>).then((c) => {
        if (c === null || c === undefined || c === SLIQ_NULL) {
          nilCall(sCall, callIdx, env, sf);
        }
        return call1(c, a0, q, qIdx, sf);
      });
    }
    if (callee === null || callee === undefined || callee === SLIQ_NULL) {
      nilCall(sCall, callIdx, env, sf);
    }
    return call1(callee, a0, q, qIdx, sf);
  }
  if (obj === null || obj === undefined) {
    const shape = resolveSite(sProp, propIdx);
    nonNilForIndex(obj, shape.object, errEnv(env, localName), sf, shape.ctx);
  }
  if (
    typeof obj === "object" &&
    !(obj instanceof LuaEnv) &&
    !isTaggedFloat(obj)
  ) {
    const fn = (obj as Record<string, any>)[key];
    if (typeof fn === "function") {
      const fast0 = isFastJSArg(a0);
      const j0 = fast0 ? a0 : luaValueToJS(a0, sf);
      if (!fast0 && isPromise(j0)) {
        return (j0 as Promise<any>).then((r0) => fn.call(obj, r0));
      }
      try {
        return fn.call(obj, j0);
      } catch (e) {
        exprError(e, resolveCtx(q, qIdx), sf);
      }
    }
    if (fn === null || fn === undefined) {
      nilCall(sCall, callIdx, env, sf);
    }
    return call1(fn, a0, q, qIdx, sf);
  }
  const callee = luaGet(
    obj,
    key,
    typeof obj === "string" ? null : resolveSiteCtx(sProp, propIdx),
    sf,
  );
  if (isPromise(callee)) {
    return (callee as Promise<LuaValue>).then((c) => {
      if (c === null || c === undefined || c === SLIQ_NULL) {
        nilCall(sCall, callIdx, env, sf);
      }
      return call1(c, a0, q, qIdx, sf);
    });
  }
  if (callee === null || callee === undefined || callee === SLIQ_NULL) {
    nilCall(sCall, callIdx, env, sf);
  }
  return call1(callee, a0, q, qIdx, sf);
}

export function callProp2(
  obj: LuaValue,
  key: string,
  a0: LuaValue,
  a1: LuaValue,
  sProp: SiteTable,
  propIdx: number,
  sCall: SiteTable,
  callIdx: number,
  q: CtxTable,
  qIdx: number,
  env: LuaEnv,
  sf: LuaStackFrame,
  localName: string | null = null,
): LuaValue | Promise<LuaValue> {
  if (obj instanceof LuaTable) {
    const callee = resolveTableProp(obj, key, sf);
    if (isPromise(callee)) {
      return (callee as Promise<LuaValue>).then((c) => {
        if (c === null || c === undefined || c === SLIQ_NULL) {
          nilCall(sCall, callIdx, env, sf);
        }
        return call2(c, a0, a1, q, qIdx, sf);
      });
    }
    if (callee === null || callee === undefined || callee === SLIQ_NULL) {
      nilCall(sCall, callIdx, env, sf);
    }
    return call2(callee, a0, a1, q, qIdx, sf);
  }
  if (obj === null || obj === undefined) {
    const shape = resolveSite(sProp, propIdx);
    nonNilForIndex(obj, shape.object, errEnv(env, localName), sf, shape.ctx);
  }
  if (
    typeof obj === "object" &&
    !(obj instanceof LuaEnv) &&
    !isTaggedFloat(obj)
  ) {
    const fn = (obj as Record<string, any>)[key];
    if (typeof fn === "function") {
      const fast0 = isFastJSArg(a0);
      const fast1 = isFastJSArg(a1);
      const j0 = fast0 ? a0 : luaValueToJS(a0, sf);
      const j1 = fast1 ? a1 : luaValueToJS(a1, sf);
      if ((!fast0 && isPromise(j0)) || (!fast1 && isPromise(j1))) {
        return Promise.all([j0, j1]).then(([r0, r1]) => fn.call(obj, r0, r1));
      }
      try {
        return fn.call(obj, j0, j1);
      } catch (e) {
        exprError(e, resolveCtx(q, qIdx), sf);
      }
    }
    if (fn === null || fn === undefined) {
      nilCall(sCall, callIdx, env, sf);
    }
    return call2(fn, a0, a1, q, qIdx, sf);
  }
  const callee = luaGet(
    obj,
    key,
    typeof obj === "string" ? null : resolveSiteCtx(sProp, propIdx),
    sf,
  );
  if (isPromise(callee)) {
    return (callee as Promise<LuaValue>).then((c) => {
      if (c === null || c === undefined || c === SLIQ_NULL) {
        nilCall(sCall, callIdx, env, sf);
      }
      return call2(c, a0, a1, q, qIdx, sf);
    });
  }
  if (callee === null || callee === undefined || callee === SLIQ_NULL) {
    nilCall(sCall, callIdx, env, sf);
  }
  return call2(callee, a0, a1, q, qIdx, sf);
}

export function callProp3(
  obj: LuaValue,
  key: string,
  a0: LuaValue,
  a1: LuaValue,
  a2: LuaValue,
  sProp: SiteTable,
  propIdx: number,
  sCall: SiteTable,
  callIdx: number,
  q: CtxTable,
  qIdx: number,
  env: LuaEnv,
  sf: LuaStackFrame,
  localName: string | null = null,
): LuaValue | Promise<LuaValue> {
  if (obj instanceof LuaTable) {
    const callee = resolveTableProp(obj, key, sf);
    if (isPromise(callee)) {
      return (callee as Promise<LuaValue>).then((c) => {
        if (c === null || c === undefined || c === SLIQ_NULL) {
          nilCall(sCall, callIdx, env, sf);
        }
        return call3(c, a0, a1, a2, q, qIdx, sf);
      });
    }
    if (callee === null || callee === undefined || callee === SLIQ_NULL) {
      nilCall(sCall, callIdx, env, sf);
    }
    return call3(callee, a0, a1, a2, q, qIdx, sf);
  }
  if (obj === null || obj === undefined) {
    const shape = resolveSite(sProp, propIdx);
    nonNilForIndex(obj, shape.object, errEnv(env, localName), sf, shape.ctx);
  }
  if (
    typeof obj === "object" &&
    !(obj instanceof LuaEnv) &&
    !isTaggedFloat(obj)
  ) {
    const fn = (obj as Record<string, any>)[key];
    if (typeof fn === "function") {
      const fast0 = isFastJSArg(a0);
      const fast1 = isFastJSArg(a1);
      const fast2 = isFastJSArg(a2);
      const j0 = fast0 ? a0 : luaValueToJS(a0, sf);
      const j1 = fast1 ? a1 : luaValueToJS(a1, sf);
      const j2 = fast2 ? a2 : luaValueToJS(a2, sf);
      if (
        (!fast0 && isPromise(j0)) ||
        (!fast1 && isPromise(j1)) ||
        (!fast2 && isPromise(j2))
      ) {
        return Promise.all([j0, j1, j2]).then(([r0, r1, r2]) =>
          fn.call(obj, r0, r1, r2),
        );
      }
      try {
        return fn.call(obj, j0, j1, j2);
      } catch (e) {
        exprError(e, resolveCtx(q, qIdx), sf);
      }
    }
    if (fn === null || fn === undefined) {
      nilCall(sCall, callIdx, env, sf);
    }
    return call3(fn, a0, a1, a2, q, qIdx, sf);
  }
  const callee = luaGet(
    obj,
    key,
    typeof obj === "string" ? null : resolveSiteCtx(sProp, propIdx),
    sf,
  );
  if (isPromise(callee)) {
    return (callee as Promise<LuaValue>).then((c) => {
      if (c === null || c === undefined || c === SLIQ_NULL) {
        nilCall(sCall, callIdx, env, sf);
      }
      return call3(c, a0, a1, a2, q, qIdx, sf);
    });
  }
  if (callee === null || callee === undefined || callee === SLIQ_NULL) {
    nilCall(sCall, callIdx, env, sf);
  }
  return call3(callee, a0, a1, a2, q, qIdx, sf);
}

export function eq(
  a: LuaValue,
  b: LuaValue,
  q: CtxTable,
  i: number,
  sf: LuaStackFrame,
): LuaValue | Promise<LuaValue> {
  if (a === b && (typeof a !== "object" || a === null || a instanceof LuaTable))
    return true;
  if (typeof a === typeof b && typeof a !== "object") return false;
  if (
    a instanceof LuaTable &&
    b instanceof LuaTable &&
    a.metatable === null &&
    b.metatable === null
  ) {
    return false;
  }
  return luaOp("==", a, b, undefined, undefined, q, i, sf);
}

export function ne(
  a: LuaValue,
  b: LuaValue,
  q: CtxTable,
  i: number,
  sf: LuaStackFrame,
): LuaValue | Promise<LuaValue> {
  if (a === b && (typeof a !== "object" || a === null || a instanceof LuaTable))
    return false;
  if (typeof a === typeof b && typeof a !== "object") return true;
  if (
    a instanceof LuaTable &&
    b instanceof LuaTable &&
    a.metatable === null &&
    b.metatable === null
  ) {
    return true;
  }
  return luaOp("~=", a, b, undefined, undefined, q, i, sf);
}

/**
 * `obj[key]`. `s, idx` locates the access's indexShape (codegen_util.ts): its
 * `object` for nil-index errors, its `ctx` for position.
 */
export function index(
  obj: LuaValue,
  key: LuaValue,
  s: SiteTable,
  idx: number,
  env: LuaEnv,
  sf: LuaStackFrame,
  localName: string | null = null,
): LuaValue | Promise<LuaValue> {
  // Fast path for the overwhelmingly common table field read: a present
  // key never consults __index, so the metatable only matters on a miss
  if (obj instanceof LuaTable && key != null) {
    const raw = obj.rawGet(key);
    if (raw !== undefined && raw !== null) return isSqlNull(raw) ? null : raw;
    const mt = obj.metatable;
    if (mt === null) return null;
    const mm = mt.rawGet("__index");
    if (mm instanceof LuaTable) {
      const v = mm.rawGet(key);
      if (v !== undefined && v !== null) return isSqlNull(v) ? null : v;
      if (mm.metatable === null) return null;
      return luaIndexValue(mm, key, sf, true);
    }
    return luaIndexValue(obj, key, sf, true);
  }
  if (obj === null || obj === undefined) {
    const shape = resolveSite(s, idx);
    nonNilForIndex(obj, shape.object, errEnv(env, localName), sf, shape.ctx);
  }
  return luaGet(obj, key, resolveSiteCtx(s, idx), sf);
}

export function gindex(
  env: LuaEnv,
  name: string,
  key: string,
  s: SiteTable,
  idx: number,
  sf: LuaStackFrame,
): LuaValue | Promise<LuaValue> {
  const obj = gget(env, name, sf);
  if (isPromise(obj)) {
    return (obj as Promise<LuaValue>).then((o) =>
      prop(singleResult(o), key, s, idx, env, sf),
    );
  }
  return prop(singleResult(obj), key, s, idx, env, sf);
}

/** `obj[key] = value` with a fast path for plain tables. */
export function assign(
  obj: LuaValue,
  key: LuaValue,
  value: LuaValue,
  q: CtxTable,
  idx: number,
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
  return luaSet(obj, key, value, sf.withCtx(resolveCtx(q, idx)));
}

export function fnDefError(
  fnName: string,
  missing: string,
  settable: LuaValue,
  q: CtxTable,
  idx: number,
  sf: LuaStackFrame,
): never {
  throw new LuaRuntimeError(
    withHint(
      `cannot define function ${fnName}: '${missing}' is ${settable === false ? "false" : "nil"}`,
      `create the table first (${missing} = ${missing} or {}). Space Lua blocks load in priority order; add "-- priority: N" to the block that creates it if it lives elsewhere`,
    ),
    sf.withCtx(resolveCtx(q, idx)),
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
    v.setNameAndDoc(key, doc);
  }
}

export function constAssignError(
  name: string,
  q: CtxTable,
  idx: number,
  sf: LuaStackFrame,
) {
  return new LuaRuntimeError(
    `attempt to assign to const variable '${name}'`,
    sf.withCtx(resolveCtx(q, idx)),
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

export function forStepZero(q: CtxTable, idx: number, sf: LuaStackFrame) {
  return new LuaRuntimeError(
    "'for' step is zero",
    sf.withCtx(resolveCtx(q, idx)),
  );
}

type ForInState = {
  iter: LuaValue;
  state: LuaValue;
  control: LuaValue;
  closing: LuaValue;
  pair?: LuaMultiRes;
  single?: [LuaValue];
};

function finishForIn(it: ForInState, res: LuaValue): LuaValue[] | null {
  let vals: LuaValue[];
  if (res instanceof LuaMultiRes) {
    vals = res.flatten().values;
  } else {
    const buf = (it.single ??= [null]);
    buf[0] = res;
    vals = buf;
  }
  const first = vals[0];
  if (first === null || first === undefined) return null;
  it.control = first;
  return vals;
}

export function forInIter(
  vals: LuaValue[],
  env: LuaEnv,
  q: CtxTable,
  idx: number,
  sf: LuaStackFrame,
): ForInState {
  const flat = new LuaMultiRes(vals).flatten().values;
  let iter: any = flat[0];
  if (Array.isArray(iter) || iter instanceof LuaTable) {
    iter = (env.get("each") as ILuaFunction).call(sf, iter);
  }
  if (!iter?.call) {
    throw new LuaRuntimeError(
      `Cannot iterate over ${flat[0]}`,
      sf.withCtx(resolveCtx(q, idx)),
    );
  }
  return {
    iter,
    state: flat[1] ?? null,
    control: flat[2] ?? null,
    closing: flat[3] ?? null,
    pair:
      iter instanceof LuaPairIterator
        ? new LuaMultiRes([null, null])
        : undefined,
  };
}

export function forInNext(
  it: ForInState,
  q: CtxTable,
  idx: number,
  sf: LuaStackFrame,
): LuaValue[] | null | Promise<LuaValue[] | null> {
  let res: LuaValue;
  if (it.pair) {
    try {
      res = it.iter.next(sf, it.state, it.control, it.pair);
    } catch (e) {
      exprError(e, resolveCtx(q, idx), sf);
    }
  } else {
    res = call2(it.iter, it.state, it.control, q, idx, sf);
  }
  return isPromise(res)
    ? res.then((v) => finishForIn(it, v))
    : finishForIn(it, res);
}

export function markClose(
  sf: LuaStackFrame,
  value: LuaValue,
  q: CtxTable,
  idx: number,
): void {
  if (value === null) return;
  luaMarkToBeClosed(sf, value, resolveCtx(q, idx));
}

/** Snapshot of the close stack height; pair with luaCloseFromMark / closeErr. */
export function closeMark(sf: LuaStackFrame): number {
  return sf.threadState.closeStack?.length ?? 0;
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
export { buildQuery, crossJoinCollection, queryCollection, runQuery };

export function crossJoinItems(
  name: string,
  value: LuaValue,
  q: CtxTable,
  idx: number,
  sf: LuaStackFrame,
): Promise<any[]> {
  return baseCrossJoinItems(name, value, resolveCtx(q, idx), sf);
}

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
export function raise(
  message: string,
  q: CtxTable,
  idx: number,
  sf: LuaStackFrame,
): never {
  throw new LuaRuntimeError(message, sf.withCtx(resolveCtx(q, idx)));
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
  $p: prop,
  $e: eq,
  $ne: ne,
  C: call,
  C0: call0,
  C1: call1,
  C2: call2,
  C3: call3,
  D0: dcall0,
  D1: dcall1,
  D2: dcall2,
  D3: dcall3,
  S0: dcallSync0,
  S1: dcallSync1,
  S2: dcallSync2,
  S3: dcallSync3,
  P0: callProp0,
  P1: callProp1,
  P2: callProp2,
  P3: callProp3,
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
