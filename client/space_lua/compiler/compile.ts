// Space Lua → JavaScript compiler. This is how Space Lua runs: chunks,
// statements and expressions compile on first evaluation, functions inline
// with the chunk that defines them.
//
// Functions that can suspend mid-body become JS generators. Values are the
// Lua runtime values (LuaTable, LuaMultiRes, tagged floats, …; runtime.ts)
// and `aw(...)` yields only promises. The driver resumes the generator with
// the resolved value. A function without yields runs directly. A sole return
// can use rt.tailResult to start the driver only if its final operation is
// asynchronous (e.g. an arithmetic metamethod).
//
// Lua locals become JS `let` bindings (keeping their Lua names where they
// can't clash); free variables resolve through the LuaEnv the function closed
// over. Query clauses are evaluated per row by the query engine, against an
// env: they see compiled locals through a BridgeEnv.
//
// Behaviour follows the tree-walking interpreter this replaced (removed at
// commit 021343850); comments saying "as the interpreter did" record why.
// The tests in this folder pin it with snapshots recorded from it.
//
// codegen.ts emits statements, expression_emitter.ts emits expressions,
// and constant_pool.ts encodes their constants and error sites.
// rt.ts is the runtime generated code calls, consts_codec.ts stores compiled
// chunks' constants; this file has the entry points and caches.
import type {
  ASTCtx,
  LuaBlock,
  LuaExpression,
  LuaFunctionBody,
  LuaStatement,
} from "../ast.ts";
import { parseExpressionString } from "../parse.ts";
import {
  type CompiledLuaBody,
  type CompiledLuaExpr,
  type CompiledLuaGenerator,
  installLuaCompiler,
  type LuaEnv,
  type LuaFunction,
  type LuaStackFrame,
  type LuaValue,
} from "../runtime.ts";
import { Compiler } from "./codegen.ts";
import { TextCache } from "../util.ts";
import { PREAMBLE } from "./codegen_util.ts";
import * as rt from "./rt.ts";
import { withSourceMap } from "./sourcemap.ts";

// ---------------------------------------------------------------------------
// Public API

export type BodyFactory = (env: LuaEnv) => CompiledLuaGenerator;
type FunctionFactory = (env: LuaEnv) => CompiledLuaBody;

const bodyCache = new WeakMap<LuaFunctionBody, FunctionFactory>();
const chunkCache = new WeakMap<LuaBlock, BodyFactory>();
const statementCache = new WeakMap<LuaStatement, BodyFactory>();
const exprCache = new WeakMap<LuaExpression, CompiledLuaExpr>();

let sourceMapsOn = false;

/**
 * Evaluates `(function(rt, A) { … return <body> })` with indirect eval (unlike
 * `new Function`, it adds no hidden header lines, so source-map positions are
 * exact), named via `sourceURL` and source-mapped to the Lua it came from.
 */
function evalFactory(body: string, marks: ASTCtx[], label: string): any {
  return evalScript(scriptFor(body, marks, label));
}

/**
 * The complete script for generated `body`: preamble, URL, source map.
 * `params` and `prelude`: more parameters and set-up (chunk entry mode).
 */
function scriptFor(
  body: string,
  marks: ASTCtx[],
  label: string,
  params = "",
  prelude = "",
): string {
  const script = `(function(rt, A${params}) {\n${PREAMBLE}${prelude}\nreturn ${body};\n})`;
  return withSourceMap(script, marks, label, sourceMapsOn);
}

export function evalScript(script: string): any {
  compilerStats.scriptChars += script.length;
  try {
    // biome-ignore lint/security/noGlobalEval: running generated code is the point; indirect (global) eval keeps source-map positions exact
    return globalThis.eval(script);
  } catch (e) {
    if (typeof process !== "undefined" && process.env?.SB_LUA_COMPILE_DEBUG) {
      console.error(script);
    }
    throw e;
  }
}

function build<T extends FunctionFactory>(
  c: Compiler,
  src: string,
  label: string,
): T {
  return evalFactory(`(ENV) => (${src})`, c.marks, label)(rt, c.pool.consts);
}

// ---------------------------------------------------------------------------
// Chunks

/**
 * Compiles a chunk (and caches it for `compileChunk`): `body` is its
 * generated `(ENV) => …` code, `script` that as a runnable (source-mapped
 * when enabled) script, `factory` the result of running it.
 *
 * With `entry`, in chunk entry mode (see Compiler): `body` then also uses
 * `Q` and `S`, which `prelude` binds from `ref` and `code` in scope, and
 * `chunkCtx` is the chunk's own position in that code. `factory` runs it
 * with the block's ref and `entry.code`.
 */
export function generateChunk(
  block: LuaBlock,
  entry?: { code: string },
): {
  factory: BodyFactory;
  body: string;
  script: string;
  consts: any[];
  prelude: string;
  chunkCtx: string;
} {
  compilerStats.compiled++;
  const c = new Compiler({
    sourceMaps: sourceMapsOn,
    entry: entry && { ref: block.ctx.ref },
  });
  const fnBody: LuaFunctionBody = {
    type: "FunctionBody",
    parameters: [],
    block,
    ctx: block.ctx,
  };
  const src = c.compileFunctionBody(fnBody, undefined, true, "chunk");
  const body = `(ENV) => (${src})`;
  if (!entry) {
    const script = scriptFor(body, c.marks, "chunk");
    const factory: BodyFactory = evalScript(script)(rt, c.pool.consts);
    chunkCache.set(block, factory);
    return {
      factory,
      body,
      script,
      consts: c.pool.consts,
      prelude: "",
      chunkCtx: "",
    };
  }
  const chunkCtx = c.pool.k(block.ctx);
  const prelude = c.pool.entryPrelude();
  const script = scriptFor(body, c.marks, "chunk", ", ref, code", prelude);
  const factory: BodyFactory = evalScript(script)(
    rt,
    c.pool.consts,
    block.ctx.ref,
    entry.code,
  );
  chunkCache.set(block, factory);
  return { factory, body, script, consts: c.pool.consts, prelude, chunkCtx };
}

/** Runs a compiled chunk; returns undefined or a return signal. */
export function runChunk(
  factory: BodyFactory,
  ctx: ASTCtx,
  env: LuaEnv,
  sf: LuaStackFrame,
): any {
  compilerStats.chunks++;
  return rt.runChunk(factory(env)(sf), sf, ctx);
}

export const compilerStats = {
  /** Chunks and functions compiled (not counting statements, expressions). */
  compiled: 0,
  chunks: 0,
  statements: 0,
  exprs: 0,
  exprSources: 0,
  exprMs: 0,
  scriptChars: 0,
};

export function compileFunction(
  body: LuaFunctionBody,
  name?: string,
): FunctionFactory {
  let f = bodyCache.get(body);
  if (f) return f;
  compilerStats.compiled++;
  const c = new Compiler({ sourceMaps: sourceMapsOn });
  const src = c.compileFunctionBody(body, undefined, false, name);
  f = build(c, src, name ?? "function");
  bodyCache.set(body, f);
  return f;
}

export function compileChunk(block: LuaBlock): BodyFactory {
  return chunkCache.get(block) ?? generateChunk(block).factory;
}

/**
 * One statement as a chunk, its top-level `local`s stored in ENV (see
 * the `envLocals` option in codegen.ts).
 */
export function compileStatement(s: LuaStatement): BodyFactory {
  let f = statementCache.get(s);
  if (f) return f;
  const c = new Compiler({ envLocals: true, sourceMaps: sourceMapsOn });
  const body: LuaFunctionBody = {
    type: "FunctionBody",
    parameters: [],
    block: { type: "Block", statements: [s], ctx: s.ctx },
    ctx: s.ctx,
  };
  const src = c.compileFunctionBody(body, undefined, true, "statement");
  f = build(c, src, "statement");
  statementCache.set(s, f);
  return f;
}

// Query clauses are often fresh copies of the same AST (memoizeRowInvariants
// copies per run, collections wrap `where` in new nodes), so the generated
// source is cached too: same shape, same code, only the constants differ.
const exprSourceCache = new TextCache<(rt: any, A: any[]) => any>(500);

/** Compiles an expression into `(env, sf) => value`. */
export function compileExpression(e: LuaExpression): CompiledLuaExpr {
  const t0 = performance.now();
  try {
    return compileExpressionInner(e);
  } finally {
    compilerStats.exprMs += performance.now() - t0;
  }
}

function compileExpressionInner(e: LuaExpression): CompiledLuaExpr {
  const c = new Compiler({ sourceMaps: sourceMapsOn });
  const { src, isGenerator } = c.compileExpressionSource(e);
  compilerStats.exprs++;
  // Positions are part of the key: the same clause text elsewhere needs its
  // own source map
  const key = `${src}\n${c.marks.map((m) => `${m.ref}:${m.from}`).join(",")}`;
  const make = exprSourceCache.get(key, () => {
    compilerStats.exprSources++;
    return evalFactory(`(${src})`, c.marks, "expression");
  });
  const fn = make(rt, c.pool.consts);
  const ctx = e.ctx;
  if (isGenerator) {
    return (env, sf) => rt.runChunk(fn(env, sf), sf, ctx);
  }
  return (env, sf) => {
    try {
      return fn(env, sf);
    } catch (err) {
      throw rt.wrapError(err, sf, ctx);
    }
  };
}

// ---------------------------------------------------------------------------
// Entry points: Space Lua is always compiled; this is how the rest of the
// client evaluates it.

/**
 * Evaluates an expression. Each AST node is compiled once; the generated
 * source is also shared by text (see exprSourceCache).
 */
export function evalExpression(
  e: LuaExpression,
  env: LuaEnv,
  sf: LuaStackFrame,
): LuaValue | Promise<LuaValue> {
  let fn = exprCache.get(e);
  if (!fn) {
    fn = compileExpression(e);
    exprCache.set(e, fn);
  }
  return fn(env, sf);
}

const exprStringCache = new TextCache<{ fn: CompiledLuaExpr; ctx: ASTCtx }>(
  500,
);

/** Parses and compiles an expression string, caching by source text. */
export function compileExpressionString(expr: string): {
  fn: CompiledLuaExpr;
  ctx: ASTCtx;
} {
  return exprStringCache.get(expr, () => {
    const ast = parseExpressionString(expr);
    return { fn: compileExpression(ast), ctx: ast.ctx };
  });
}

export function evalExpressionString(
  expr: string,
  env: LuaEnv,
  sf: LuaStackFrame,
): LuaValue | Promise<LuaValue> {
  return compileExpressionString(expr).fn(env, sf);
}

/**
 * Runs a statement: a block as a chunk (its locals stay inside), any other
 * statement with its top-level `local`s stored in `env`, so the next
 * statement run in the same env sees them (boot config, console input).
 * Returns undefined or a `{ctrl: "return", values}` signal.
 */
export function evalStatement(
  s: LuaStatement,
  env: LuaEnv,
  sf: LuaStackFrame,
): any {
  if (s.type === "Block") {
    return runChunk(compileChunk(s), s.ctx, env, sf);
  }
  compilerStats.statements++;
  return rt.runChunk(compileStatement(s)(env)(sf), sf, s.ctx);
}

/**
 * Source maps back to the Lua source in generated code (DevTools shows,
 * steps through and profiles the Lua). Off by default: each compiled
 * function then embeds its whole script.
 */
export function setLuaSourceMaps(on: boolean) {
  sourceMapsOn = on;
}

export function luaSourceMapsEnabled(): boolean {
  return sourceMapsOn;
}

// Lua functions compile lazily, on their first call (LuaFunction.call)
installLuaCompiler({
  compile: (fn: LuaFunction) =>
    compileFunction(fn.body, fn.getName())(fn.capturedEnv),
  run: rt.runCompiled,
});
