import type {
  LuaFunctionDocumentation,
  LuaFunctionInfo,
} from "../../plug-api/types/index.ts";
import type { ASTCtx, LuaFunctionBody, NumericType } from "./ast.ts";
import { type LuaBudget, LuaBudgetStopped } from "./budget.ts";
import { openTracker, type Tracker } from "./dependencies.ts";
import { isNegativeZero, isTaggedFloat } from "./numeric.ts";
import { isPromise, rpAll, rpRun } from "./rp.ts";
import { isSqlNull } from "./sliq_null.ts";
import { luaFormat } from "./stdlib/format.ts";

let boundaryBudgetFactory: (() => LuaBudget) | undefined;
export const luaFunctionInfo = Symbol("luaFunctionInfo");

export function setBoundaryBudgetFactory(
  f: (() => LuaBudget) | undefined,
): void {
  boundaryBudgetFactory = f;
}

export type LuaType =
  | "nil"
  | "boolean"
  | "number"
  | "string"
  | "table"
  | "function"
  | "userdata"
  | "thread";

export type LuaValue = any;
export type JSValue = any;

type LuaFunctionDefinitionMetadata = LuaFunctionDocumentation &
  Partial<Pick<LuaFunctionInfo, "kind" | "name" | "source">>;

export type LuaFunctionDefinition<Callback> = {
  callback: Callback;
} & LuaFunctionDefinitionMetadata;

export type ILuaFunction = {
  call(sf: LuaStackFrame, ...args: LuaValue[]): Promise<LuaValue> | LuaValue;

  asString(): string;

  info?: LuaFunctionInfo;
};

export type ILuaSettable = {
  set(
    key: LuaValue,
    value: LuaValue,
    sf?: LuaStackFrame,
    numType?: NumericType,
  ): void | Promise<void>;
};

export type ILuaGettable = {
  get(key: LuaValue, sf?: LuaStackFrame): LuaValue | Promise<LuaValue> | null;
  getNumericType?(key: LuaValue): NumericType | undefined;
};

export function isILuaFunction(v: unknown): v is ILuaFunction {
  return !!v && typeof (v as any).call === "function";
}

/**
 * Set to `true` on an ILuaFunction (such as a lazy block's placeholder) that
 * luaValueToJS converts to a JS function, as it does LuaFunction. Its `info`
 * travels with it.
 */
export const convertsToJSFunction = Symbol("convertsToJSFunction");

export function isLuaTable(v: unknown): v is LuaTable {
  return v instanceof LuaTable;
}

export function toNumKey(key: unknown): string | number {
  if (isTaggedFloat(key)) {
    return key.value;
  }
  if (typeof key === "number" || typeof key === "string") {
    return key;
  }
  return key as unknown as string | number;
}

export function ctxOrNull(sf?: LuaStackFrame): ASTCtx | null {
  return sf?.astCtx ?? null;
}

// Reuse a single empty context to avoid allocating `{}` in hot paths
const EMPTY_CTX = {} as ASTCtx;

const MAX_TAG_LOOP = 200;

export type LuaCloseEntry = { value: LuaValue; ctx: ASTCtx };

type LuaThreadState = {
  closeStack?: LuaCloseEntry[];
  budget?: LuaBudget;
  // Widget nesting depth of the render evaluating this thread
  renderDepth?: number;
  pageScope?: PageScopeFrame;
  // Told what the evaluation's reads depend on (render evaluations only)
  track?: Tracker;
  // Deferred compiled call frames: flat [ctxTable, ctxIndex, callee] triples
  callStack?: any[];
  // Active frame snapshot during an async generator resumption step
  resumedFrame?: LuaStackFrame;
};

/** Materializes deferred compiled call frames onto a real LuaStackFrame chain. */
export function materializeFrame(sf: LuaStackFrame): LuaStackFrame {
  const ts = sf.threadState;
  const cs = ts.callStack;
  const csLen = cs?.length ?? 0;
  if (sf.materialized) {
    if (csLen <= sf.csDepth) return sf;
    let cur = sf;
    for (let k = sf.csDepth; k < csLen; k += 3) {
      const q = cs![k];
      const idx = cs![k + 1];
      const ctx: ASTCtx = Array.isArray(q) ? q[idx] : q.ctx(idx);
      cur = new LuaStackFrame(
        cur.threadLocal,
        ctx,
        cur,
        cs![k + 2],
        ts,
        k + 3,
        true,
      );
    }
    return cur;
  }
  const resumed = ts.resumedFrame;
  if (csLen === 0 && !resumed) return sf;
  let cur = resumed ?? sf;
  for (let k = 0; k < csLen; k += 3) {
    const q = cs![k];
    const idx = cs![k + 1];
    const ctx: ASTCtx = Array.isArray(q) ? q[idx] : q.ctx(idx);
    cur = new LuaStackFrame(
      cur.threadLocal,
      ctx,
      cur,
      cs![k + 2],
      ts,
      k + 3,
      true,
    );
  }
  return cur;
}

export function topCtx(sf: LuaStackFrame): ASTCtx | null {
  const ts = sf.threadState;
  const cs = ts.callStack;
  if (cs && cs.length > 0) {
    const q = cs[cs.length - 3];
    const idx = cs[cs.length - 2];
    return Array.isArray(q) ? q[idx] : q.ctx(idx);
  }
  return ts.resumedFrame?.astCtx ?? sf.astCtx;
}

export function topFn(sf: LuaStackFrame): LuaFunction | undefined {
  const ts = sf.threadState;
  const cs = ts.callStack;
  if (cs && cs.length > 0) return cs[cs.length - 1];
  return ts.resumedFrame?.currentFunction ?? sf.currentFunction;
}

/** What `pageVars.get` and `pageVars.all` need from the evaluation calling them. */
export type PageScopeFrame = {
  // Pages whose scopes are being built, outermost first: the cycle check
  chain: string[];
  // The page definition being evaluated, so the page scope knows who reads
  definition?: unknown;
};

function isLuaNumber(v: any): boolean {
  return typeof v === "number" || isTaggedFloat(v);
}

export function luaTypeName(val: any): LuaType {
  if (val === null || val === undefined || isSqlNull(val)) {
    return "nil";
  }

  const t = luaTypeOf(val);

  if (typeof t === "string") {
    return t;
  }

  const ty = typeof val;
  if (ty === "number") {
    return "number";
  }
  if (ty === "string") {
    return "string";
  }
  if (ty === "boolean") {
    return "boolean";
  }
  if (ty === "function") {
    return "function";
  }
  if (Array.isArray(val)) {
    return "table";
  }
  if (ty === "object" && (val as any).constructor === Object) {
    return "table";
  }

  return "userdata";
}

// Check whether a value is callable without invoking it.
export function luaIsCallable(v: LuaValue, sf: LuaStackFrame): boolean {
  if (v === null || v === undefined) {
    return false;
  }
  if (typeof v === "function") {
    return true;
  }
  if (isILuaFunction(v)) {
    return true;
  }
  if (v instanceof LuaTable) {
    const mt = getMetatable(v, sf);
    if (mt?.has("__call")) {
      const mm = mt.get("__call", sf);
      return !!mm && (typeof mm === "function" || isILuaFunction(mm));
    }
  }
  return false;
}

// In Lua, `__close` must be a function (no `__call` fallback).
function luaIsCloseMethod(v: LuaValue): boolean {
  return typeof v === "function" || isILuaFunction(v);
}

export function luaEnsureCloseStack(sf: LuaStackFrame): LuaCloseEntry[] {
  if (!sf.threadState.closeStack) {
    sf.threadState.closeStack = [];
  }
  return sf.threadState.closeStack as LuaCloseEntry[];
}

export function luaMarkToBeClosed(
  sf: LuaStackFrame,
  value: LuaValue,
  ctx: ASTCtx,
): void {
  const closeStack = luaEnsureCloseStack(sf);

  // In Lua, `nil` is not closed.
  if (value === null) {
    return;
  }

  const mt = getMetatable(value, sf);
  if (!mt || !mt.has("__close")) {
    throw new LuaRuntimeError(
      "variable got a non-closable value",
      sf.withCtx(ctx),
    );
  }

  const mm = mt.get("__close");
  if (!luaIsCloseMethod(mm)) {
    throw new LuaRuntimeError(
      "variable got a non-closable value",
      sf.withCtx(ctx),
    );
  }

  closeStack.push({ value, ctx });
}

// Close entries from a mark (LIFO) and shrink stack back to mark.  This
// is the core semantic for block exits and protected call boundaries.
export function luaCloseFromMark(
  sf: LuaStackFrame,
  mark: number,
  errObj: LuaValue | null,
): Promise<void> | void {
  const closeStack = sf.threadState?.closeStack as LuaCloseEntry[] | undefined;
  if (!closeStack) {
    return;
  }
  if (closeStack.length <= mark) {
    return;
  }

  const callClose = (entry: LuaCloseEntry): LuaValue | Promise<LuaValue> => {
    const mt = getMetatable(entry.value, sf);
    const mm = mt ? mt.get("__close", sf) : null;
    if (!luaIsCloseMethod(mm)) {
      throw new LuaRuntimeError(
        "metamethod '__close' is not callable",
        sf.withCtx(entry.ctx),
      );
    }
    if (errObj === null) {
      return luaCall(mm, [entry.value], entry.ctx, sf);
    }
    return luaCall(mm, [entry.value, errObj], entry.ctx, sf);
  };

  // Close all to-be-closed variables (LIFO) even if one close errors.
  // The reported error should be the first close error encountered.
  const runFrom = (i: number): void | Promise<void> => {
    let firstErr: unknown | null = null;

    const recordErr = (e: unknown) => {
      if (firstErr === null) {
        firstErr = e;
      }
    };

    const next = (idx: number): void | Promise<void> => {
      for (let j = idx; j >= mark; j--) {
        let r: LuaValue | Promise<LuaValue>;
        try {
          r = callClose(closeStack[j]);
        } catch (e) {
          recordErr(e);
          continue;
        }

        if (isPromise(r)) {
          return (r as Promise<any>).then(
            () => next(j - 1),
            (e: any) => {
              recordErr(e);
              return next(j - 1);
            },
          );
        }
      }

      closeStack.length = mark;
      if (firstErr !== null) {
        throw firstErr;
      }
    };

    return next(i);
  };

  return runFrom(closeStack.length - 1);
}

export type LuaEnvOptions = {
  // Undeclared assignments stop here instead of reaching the root env
  boundary?: boolean;
};

export class LuaEnv implements ILuaSettable, ILuaGettable {
  variables = new Map<string, LuaValue>();
  readonly boundary: boolean;

  // Per-row query environments rarely need either collection.
  private consts?: Set<string>;
  private numericTypes?: Map<string, NumericType>;

  constructor(
    public parent?: LuaEnv,
    opts?: LuaEnvOptions,
  ) {
    this.boundary = !!opts?.boundary;
  }

  private store(name: string, value: LuaValue, numType?: NumericType) {
    this.variables.set(name, value);
    if (numType) {
      (this.numericTypes ??= new Map()).set(name, numType);
    } else {
      this.numericTypes?.delete(name);
    }
  }

  setLocal(name: string, value: LuaValue, numType?: NumericType) {
    this.store(name, value, numType);
  }

  setLocalConst(name: string, value: LuaValue, numType?: NumericType) {
    this.store(name, value, numType);
    (this.consts ??= new Set()).add(name);
  }

  set(
    key: string,
    value: LuaValue,
    sf?: LuaStackFrame,
    numType?: NumericType,
  ): void {
    if (this.variables.has(key) || !this.parent || this.boundary) {
      if (this.consts?.has(key)) {
        throw new LuaRuntimeError(
          `attempt to assign to const variable '${key}'`,
          sf || LuaStackFrame.lostFrame,
        );
      }
      this.store(key, value, numType);
    } else {
      this.parent.set(key, value, sf, numType);
    }
  }

  getNumericType(name: string): NumericType | undefined {
    return this.numericTypes?.get(name) ?? this.parent?.getNumericType(name);
  }

  has(key: string): boolean {
    if (this.variables.has(key)) {
      return true;
    }
    if (this.parent) {
      return this.parent.has(key);
    }
    return false;
  }

  get(name: string, _sf?: LuaStackFrame): Promise<LuaValue> | LuaValue | null {
    const v = this.variables.get(name);
    if (v !== undefined) {
      return v;
    }
    if (this.parent) {
      return this.parent.get(name, _sf);
    }
    return null;
  }

  /**
   * Lists all keys in the environment including its parents
   */
  keys(): string[] {
    const keys = Array.from(this.variables.keys());
    if (this.parent) {
      return keys.concat(this.parent.keys());
    }
    return keys;
  }

  toJSON(omitKeys: string[] = []): Record<string, any> {
    const result: Record<string, any> = {};
    for (const key of this.keys()) {
      if (omitKeys.includes(key)) {
        continue;
      }
      result[key] = luaValueToJS(this.get(key), LuaStackFrame.lostFrame);
    }
    return result;
  }
}

export class LuaStackFrame {
  // Must not share mutable per-thread state across calls/tests. This is
  // a getter that returns a fresh frame each time.
  static get lostFrame(): LuaStackFrame {
    return new LuaStackFrame(new LuaEnv(), null, undefined, undefined, {
      closeStack: undefined,
    });
  }

  constructor(
    readonly threadLocal: LuaEnv,
    readonly astCtx: ASTCtx | null,
    readonly parent?: LuaStackFrame,
    readonly currentFunction?: LuaFunction,
    readonly threadState: LuaThreadState = { closeStack: undefined },
    readonly csDepth: number = 0,
    readonly materialized: boolean = false,
  ) {}

  static createWithGlobalEnv(
    globalEnv: LuaEnv,
    ctx: ASTCtx | null = null,
  ): LuaStackFrame {
    const env = new LuaEnv();
    env.setLocal("_GLOBAL", globalEnv);
    return new LuaStackFrame(env, ctx, undefined, undefined, {
      closeStack: undefined,
    });
  }

  withCtx(ctx: ASTCtx): LuaStackFrame {
    const base = materializeFrame(this);
    const csLen = base.threadState.callStack?.length ?? 0;
    return new LuaStackFrame(
      base.threadLocal,
      ctx,
      base,
      base.currentFunction,
      base.threadState,
      csLen,
      true,
    );
  }

  withFunction(fn: LuaFunction): LuaStackFrame {
    const base = materializeFrame(this);
    const csLen = base.threadState.callStack?.length ?? 0;
    return new LuaStackFrame(
      base.threadLocal,
      base.astCtx,
      base.parent,
      fn,
      base.threadState,
      csLen,
      true,
    );
  }
}

export class LuaMultiRes {
  values: any[];

  constructor(values: LuaValue[] | LuaValue) {
    if (values instanceof LuaMultiRes) {
      this.values = values.values;
    } else {
      this.values = Array.isArray(values) ? values : [values];
    }
  }

  unwrap(): any {
    if (this.values.length === 0) {
      return null;
    }
    return this.values[0];
  }

  // Consumers only read the values. Most results are already flat, including iterator pairs.
  flatten(): LuaMultiRes {
    let i = 0;
    while (i < this.values.length && !(this.values[i] instanceof LuaMultiRes))
      i++;
    if (i === this.values.length) return this;
    const result = this.values.slice(0, i);
    for (; i < this.values.length; i++) {
      const value = this.values[i];
      if (value instanceof LuaMultiRes) {
        result.push(...value.values);
      } else {
        result.push(value);
      }
    }

    return new LuaMultiRes(result);
  }
}

/**
 * No values: what a Lua function returns from a bare `return` or by running
 * off its end, and what `print`/`table.insert`/`table.sort` return. It
 * expands to nothing where results expand (arguments, table constructors,
 * `return f()`) and is nil where one value is taken. JS sees `undefined`
 * (luaValueToJS).
 */
export const LUA_NONE: LuaMultiRes = new LuaMultiRes(
  Object.freeze([]) as unknown as LuaValue[],
);

export function singleResult(value: any): any {
  // The typeof guard keeps the common non-object values off the instanceof
  // check, which costs most of this function on hot call and index paths
  if (
    typeof value === "object" &&
    value !== null &&
    value instanceof LuaMultiRes
  ) {
    return value.unwrap();
  }
  return value;
}

/** How Lua functions compile and run (compiler/compile.ts). */
export type LuaCompiler = {
  compile(fn: LuaFunction): CompiledLuaBody;
  run(
    fn: LuaFunction,
    body: CompiledLuaBody,
    sf: LuaStackFrame,
    args: LuaValue[],
  ): LuaValue | Promise<LuaValue>;
};

const compilerMissing = (): never => {
  throw new Error("Space Lua compiler not loaded (import compiler/compile.ts)");
};
let luaCompiler: LuaCompiler = {
  compile: compilerMissing,
  run: compilerMissing,
};

/**
 * Installed by compiler/compile.ts when it loads; late-bound so runtime.ts
 * does not import the compiler (import cycle).
 */
export function installLuaCompiler(compiler: LuaCompiler): void {
  luaCompiler = compiler;
}

export type CompiledLuaExpr = (
  env: LuaEnv,
  sf: LuaStackFrame,
) => LuaValue | Promise<LuaValue>;

export type CompiledLuaGenerator = (
  sf: LuaStackFrame,
  ...args: LuaValue[]
) => Generator<Promise<LuaValue>, LuaValue, LuaValue>;

export type CompiledLuaBody =
  | CompiledLuaGenerator
  | {
      direct: (sf: LuaStackFrame, ...args: LuaValue[]) => LuaValue;
    };

export class LuaFunction implements ILuaFunction {
  capturedEnv: LuaEnv;
  private _info?: LuaFunctionInfo;
  private _name?: string;
  private _doc?: LuaFunctionDocumentation;
  private _initInfo?: Partial<LuaFunctionInfo>;
  /**
   * Compiled body. Functions created by compiled code have it from the
   * start (and `body` holds only their signature); others compile on their
   * first call.
   */
  compiled?: CompiledLuaBody;

  constructor(
    readonly body: LuaFunctionBody,
    closure: LuaEnv,
    info?: Partial<LuaFunctionInfo>,
  ) {
    this.capturedEnv = closure;
    this._initInfo = info;
    this._name = info?.name;
  }

  get info(): LuaFunctionInfo {
    let info = this._info;
    if (info === undefined) {
      const documentation = this.body.documentation ?? {};
      const init = this._initInfo ?? {};
      info = {
        kind: "lua",
        source: { ...this.body.ctx },
        ...documentation,
        ...init,
        parameters:
          init.parameters ??
          documentation.parameters ??
          this.body.parameters.map((name) => ({ name })),
      };
      if (this._name !== undefined) info.name ??= this._name;
      if (this._doc && !info.description) {
        info = { ...info, ...this._doc };
      }
      this._info = info;
    }
    return info;
  }

  set info(v: LuaFunctionInfo) {
    this._info = v;
  }

  getName(): string | undefined {
    return this._info ? this._info.name : (this._name ?? this._initInfo?.name);
  }

  setNameAndDoc(key: LuaValue, doc?: LuaFunctionDocumentation): void {
    const info = this._info;
    if (info) {
      if (typeof key === "string") info.name ??= key;
      if (doc && !info.description) this._info = { ...info, ...doc };
      return;
    }
    if (typeof key === "string" && this._name === undefined) {
      this._name = key;
    }
    if (doc && !this._doc && !this.body.documentation?.description) {
      this._doc = doc;
    }
  }

  call(sf: LuaStackFrame, ...args: LuaValue[]): Promise<LuaValue> | LuaValue {
    // Compiled on the first call
    this.compiled ??= luaCompiler.compile(this);
    const compiled = this.compiled;
    const sfWithFn = topFn(sf) === this ? sf : sf.withFunction(this);
    const argsRP = rpAll(args as any[]);
    if (isPromise(argsRP)) {
      return argsRP.then((a) => luaCompiler.run(this, compiled, sfWithFn, a));
    }
    return luaCompiler.run(this, compiled, sfWithFn, argsRP);
  }

  asString(): string {
    return `<lua function(${this.body.parameters.join(", ")})>`;
  }

  toString(): string {
    return this.asString();
  }
}

/** Called with a native function's converted arguments before it runs. */
export type NativeCallObserver = (sf: LuaStackFrame, args: JSValue[]) => void;

type RegisteredSyscallRef = {
  callback: (...args: any[]) => any;
  dependsOn?: (...args: any[]) => string[];
};

export type SyscallDispatch = {
  readonly system: {
    readonly syscallVersion: number;
    readonly registeredSyscalls: Map<string, RegisteredSyscallRef>;
  };
  readonly name: string;
  readonly cleanName: string;
  reg: RegisteredSyscallRef;
  ver: number;
  readonly stringParams: readonly number[];
  readonly ctx: Record<string, unknown>;
  readonly checkWidgetArg: (v: unknown) => void;
};

const EMPTY_ARGS: any[] = [];

export function isFastJSArg(v: any): boolean {
  const t = typeof v;
  return (
    t === "string" ||
    t === "number" ||
    t === "boolean" ||
    v === null ||
    v === undefined
  );
}

function refreshSyscall(d: SyscallDispatch): RegisteredSyscallRef {
  if (d.system.syscallVersion !== d.ver) {
    const reg = d.system.registeredSyscalls.get(d.name);
    if (!reg) {
      throw new Error(`Unregistered syscall ${d.name}`);
    }
    d.reg = reg;
    d.ver = d.system.syscallVersion;
  }
  return d.reg;
}

function runSyscallDependsOn(
  d: SyscallDispatch,
  dependsOn: (...args: any[]) => string[],
  sf: LuaStackFrame,
  args: any[],
): void {
  const track = sf.threadState.track;
  if (!track) return;
  try {
    for (const event of dependsOn(...args)) track(event);
  } catch (e) {
    console.error(`dependsOn of ${d.cleanName} failed`, e);
  }
}

export class LuaNativeJSFunction implements ILuaFunction {
  readonly fn: (...args: JSValue[]) => JSValue;
  public info: LuaFunctionInfo;
  private readonly observe?: NativeCallObserver;
  private readonly syscall?: SyscallDispatch;

  constructor(
    definition:
      | ((...args: JSValue[]) => JSValue)
      | (LuaFunctionDefinition<(...args: JSValue[]) => JSValue> & {
          observe?: NativeCallObserver;
          syscall?: SyscallDispatch;
        }),
  ) {
    if (typeof definition === "function") {
      this.fn = definition;
      this.info = { kind: "builtin" };
    } else {
      const { callback, observe, syscall, ...info } = definition;
      this.fn = callback;
      this.observe = observe;
      this.syscall = syscall;
      this.info = {
        kind: "builtin",
        ...info,
      };
    }
  }

  call0(sf: LuaStackFrame): Promise<LuaValue> | LuaValue {
    const d = this.syscall;
    if (d) {
      const reg = refreshSyscall(d);
      if (reg.dependsOn && sf.threadState.track) {
        runSyscallDependsOn(d, reg.dependsOn, sf, EMPTY_ARGS);
      }
      return reg.callback(d.ctx);
    }
    this.observe?.(sf, EMPTY_ARGS);
    return this.fn();
  }

  call1(sf: LuaStackFrame, a0: LuaValue): Promise<LuaValue> | LuaValue {
    const fast0 = isFastJSArg(a0);
    const j0 = fast0 ? a0 : luaValueToJS(a0, sf);
    if (!fast0 && isPromise(j0)) {
      return (j0 as Promise<any>).then((r0) =>
        this.invokeResolved1(sf, r0, false),
      );
    }
    return this.invokeResolved1(sf, j0, fast0);
  }

  private invokeResolved1(
    sf: LuaStackFrame,
    j0: JSValue,
    allFast: boolean,
  ): Promise<LuaValue> | LuaValue {
    const d = this.syscall;
    if (d) {
      if (!allFast && d.stringParams.length > 0) {
        for (let i = 0; i < d.stringParams.length; i++) {
          if (d.stringParams[i] === 0) d.checkWidgetArg(j0);
        }
      }
      const reg = refreshSyscall(d);
      if (reg.dependsOn && sf.threadState.track) {
        runSyscallDependsOn(d, reg.dependsOn, sf, [j0]);
      }
      return reg.callback(d.ctx, j0);
    }
    if (this.observe) this.observe(sf, [j0]);
    return this.fn(j0);
  }

  call2(
    sf: LuaStackFrame,
    a0: LuaValue,
    a1: LuaValue,
  ): Promise<LuaValue> | LuaValue {
    const fast0 = isFastJSArg(a0);
    const fast1 = isFastJSArg(a1);
    const j0 = fast0 ? a0 : luaValueToJS(a0, sf);
    const j1 = fast1 ? a1 : luaValueToJS(a1, sf);
    if ((!fast0 && isPromise(j0)) || (!fast1 && isPromise(j1))) {
      return Promise.all([j0, j1]).then(([r0, r1]) =>
        this.invokeResolved2(sf, r0, r1, false),
      );
    }
    return this.invokeResolved2(sf, j0, j1, fast0 && fast1);
  }

  private invokeResolved2(
    sf: LuaStackFrame,
    j0: JSValue,
    j1: JSValue,
    allFast: boolean,
  ): Promise<LuaValue> | LuaValue {
    const d = this.syscall;
    if (d) {
      if (!allFast && d.stringParams.length > 0) {
        for (let i = 0; i < d.stringParams.length; i++) {
          const idx = d.stringParams[i];
          if (idx === 0) d.checkWidgetArg(j0);
          else if (idx === 1) d.checkWidgetArg(j1);
        }
      }
      const reg = refreshSyscall(d);
      if (reg.dependsOn && sf.threadState.track) {
        runSyscallDependsOn(d, reg.dependsOn, sf, [j0, j1]);
      }
      return reg.callback(d.ctx, j0, j1);
    }
    if (this.observe) this.observe(sf, [j0, j1]);
    return this.fn(j0, j1);
  }

  call3(
    sf: LuaStackFrame,
    a0: LuaValue,
    a1: LuaValue,
    a2: LuaValue,
  ): Promise<LuaValue> | LuaValue {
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
        this.invokeResolved3(sf, r0, r1, r2, false),
      );
    }
    return this.invokeResolved3(sf, j0, j1, j2, fast0 && fast1 && fast2);
  }

  private invokeResolved3(
    sf: LuaStackFrame,
    j0: JSValue,
    j1: JSValue,
    j2: JSValue,
    allFast: boolean,
  ): Promise<LuaValue> | LuaValue {
    const d = this.syscall;
    if (d) {
      if (!allFast && d.stringParams.length > 0) {
        for (let i = 0; i < d.stringParams.length; i++) {
          const idx = d.stringParams[i];
          if (idx === 0) d.checkWidgetArg(j0);
          else if (idx === 1) d.checkWidgetArg(j1);
          else if (idx === 2) d.checkWidgetArg(j2);
        }
      }
      const reg = refreshSyscall(d);
      if (reg.dependsOn && sf.threadState.track) {
        runSyscallDependsOn(d, reg.dependsOn, sf, [j0, j1, j2]);
      }
      return reg.callback(d.ctx, j0, j1, j2);
    }
    if (this.observe) this.observe(sf, [j0, j1, j2]);
    return this.fn(j0, j1, j2);
  }

  // Performs automatic conversion between Lua and JS values for arguments, but not for return values
  call(sf: LuaStackFrame, ...args: LuaValue[]): Promise<LuaValue> | LuaValue {
    // Avoid .map() allocation: convert in-place and check for promises
    const len = args.length;
    let hasAsync = false;
    let allFast = true;
    for (let i = 0; i < len; i++) {
      const a = args[i];
      if (isFastJSArg(a)) continue;
      allFast = false;
      const converted = luaValueToJS(a, sf);
      args[i] = converted;
      if (!hasAsync && isPromise(converted)) {
        hasAsync = true;
      }
    }
    if (hasAsync) {
      return Promise.all(args).then((jsArgs) =>
        this.invokeResolvedArgs(sf, jsArgs, false),
      );
    }
    return this.invokeResolvedArgs(sf, args, allFast);
  }

  private invokeResolvedArgs(
    sf: LuaStackFrame,
    jsArgs: JSValue[],
    allFast: boolean,
  ): Promise<LuaValue> | LuaValue {
    const d = this.syscall;
    if (d) {
      if (!allFast && d.stringParams.length > 0) {
        for (let i = 0; i < d.stringParams.length; i++) {
          d.checkWidgetArg(jsArgs[d.stringParams[i]]);
        }
      }
      const reg = refreshSyscall(d);
      if (reg.dependsOn && sf.threadState.track) {
        runSyscallDependsOn(d, reg.dependsOn, sf, jsArgs);
      }
      return reg.callback(d.ctx, ...jsArgs);
    }
    this.observe?.(sf, jsArgs);
    return this.fn(...jsArgs);
  }

  asString(): string {
    return `<native js function: ${this.fn.name}>`;
  }

  toString(): string {
    return this.asString();
  }
}

export class LuaBuiltinFunction implements ILuaFunction {
  readonly fn: (sf: LuaStackFrame, ...args: LuaValue[]) => LuaValue;
  public info: LuaFunctionInfo;

  constructor(
    definition:
      | ((sf: LuaStackFrame, ...args: LuaValue[]) => LuaValue)
      | LuaFunctionDefinition<
          (sf: LuaStackFrame, ...args: LuaValue[]) => LuaValue
        >,
  ) {
    if (typeof definition === "function") {
      this.fn = definition;
      this.info = { kind: "builtin" };
    } else {
      const { callback, ...info } = definition;
      this.fn = callback;
      this.info = {
        kind: "builtin",
        ...info,
      };
    }
  }

  call(sf: LuaStackFrame, ...args: LuaValue[]): Promise<LuaValue> | LuaValue {
    // _CTX is already available via the stack frame
    return this.fn(sf, ...args);
  }

  asString(): string {
    return `<builtin lua function>`;
  }

  toString(): string {
    return this.asString();
  }
}

/** A compiled loop owns its result buffer. Calls from Lua must return independent results. */
export class LuaPairIterator extends LuaBuiltinFunction {
  constructor(
    readonly next: (
      sf: LuaStackFrame,
      state: LuaValue,
      control: LuaValue,
      out: LuaMultiRes,
    ) => LuaValue,
  ) {
    super((sf, state, control) =>
      next(sf, state, control, new LuaMultiRes([null, null])),
    );
  }
}

/**
 * Storage for a table's string keys: a plain object whose prototype chain
 * ends in null, so JS's Object.prototype names (`constructor`, `toString`,
 * `__proto__`) are not table keys, while V8 keeps it a fast-mode object
 * (`Object.create(null)` objects are dictionaries: slower and 3x the size).
 */
type StringKeys = Record<string, any>;
const STRING_KEYS_PROTO = Object.freeze(Object.create(null));
// Object.create: 4 in-object fields, unlike `new F()`, whose size V8 picks
// from the first instances (the stdlib's big API tables)
const newStringKeys = (): StringKeys => Object.create(STRING_KEYS_PROTO);

// Shared stand-ins until a table's first string key / array element: an
// empty table is just the LuaTable object. Written only through the
// `=== NO_…` checks in the setters (both are frozen).
const NO_STRING_KEYS: StringKeys = Object.freeze(newStringKeys());
const NO_ARRAY = Object.freeze([]) as unknown as any[];

/** `init` as string-key storage, without nil values. */
function toStringKeys(init: Record<string, any>): StringKeys {
  if (Object.getPrototypeOf(init) === STRING_KEYS_PROTO) return init;
  let keys: StringKeys = NO_STRING_KEYS;
  for (const k of Object.keys(init)) {
    const v = init[k];
    if (v === null || v === undefined) continue;
    if (keys === NO_STRING_KEYS) keys = newStringKeys();
    keys[k] = v;
  }
  return keys;
}

export class LuaTable implements ILuaSettable, ILuaGettable {
  public metatable: LuaTable | null = null;

  // Integer keys 1..n with n = arrayPart.length; a constructor can leave
  // nils (null) inside it
  private arrayPart: any[];
  private stringKeys: StringKeys;
  // Everything else: sparse integers, floats, booleans, tables, functions.
  // Never holds arrayPart.length + 1 (it is promoted when the array reaches it)
  private otherKeys: Map<any, any> | null = null;

  constructor(init?: any[] | Record<string, any>) {
    if (Array.isArray(init)) {
      this.arrayPart = init;
      this.stringKeys = NO_STRING_KEYS;
    } else {
      this.arrayPart = NO_ARRAY;
      this.stringKeys = init ? toStringKeys(init) : NO_STRING_KEYS;
    }
  }

  // Normalize numeric keys for table indexing:
  // * negative zero becomes positive zero,
  // * integer-valued floats become plain integers,
  // * non-integer floats stay as-is.
  static normalizeNumericKey(key: any): any {
    if (isTaggedFloat(key)) key = key.value;
    if (typeof key === "number" && isNegativeZero(key)) return 0;
    return key;
  }

  get rawLength(): number {
    return this.arrayPart.length;
  }

  get length(): number {
    const arr = this.arrayPart;
    let n = arr.length;
    while (n > 0 && (arr[n - 1] === null || arr[n - 1] === undefined)) n--;
    return n;
  }

  keys(): any[] {
    const keys: any[] = [];
    for (const k in this.stringKeys) keys.push(k);
    const arr = this.arrayPart;
    for (let i = 0; i < arr.length; i++) {
      if (arr[i] !== null && arr[i] !== undefined) keys.push(i + 1);
    }
    if (this.otherKeys) {
      for (const key of this.otherKeys.keys()) keys.push(key);
    }
    return keys;
  }

  /** `keys()[0]` without building the list (`next(t)`); undefined if empty */
  firstKey(): LuaValue | undefined {
    for (const k in this.stringKeys) return k;
    const arr = this.arrayPart;
    for (let i = 0; i < arr.length; i++) {
      if (arr[i] !== null && arr[i] !== undefined) return i + 1;
    }
    if (this.otherKeys) {
      for (const key of this.otherKeys.keys()) return key;
    }
    return undefined;
  }

  empty(): boolean {
    for (const _ in this.stringKeys) return false;
    return (
      this.arrayPart.length === 0 &&
      (this.otherKeys === null || this.otherKeys.size === 0)
    );
  }

  has(key: LuaValue): boolean {
    const v = this.rawGet(key);
    return v !== undefined && v !== null;
  }

  // Used by table constructors to preserve positional semantics
  // including nils and ensure the array part grows to the final
  // constructor size.
  rawSetArrayIndex(index1: number, value: LuaValue): void {
    if (this.arrayPart === NO_ARRAY) this.arrayPart = [];
    this.arrayPart[index1 - 1] = value;
  }

  rawSet(key: LuaValue, value: LuaValue): void | Promise<void> {
    if (typeof key === "string") {
      if (isPromise(value)) return value.then((v) => this.rawSet(key, v));
      this.setString(key, value);
      return;
    }
    if (isPromise(key)) {
      return key.then((key) => this.rawSet(key, value));
    }
    if (isPromise(value)) {
      return value.then((v) => this.rawSet(key, v));
    }
    if (typeof key !== "number") {
      key = LuaTable.normalizeNumericKey(key);
      if (typeof key === "string") {
        this.setString(key, value);
        return;
      }
    }
    if (typeof key === "number" && key >= 1 && Number.isInteger(key)) {
      this.setInteger(key, value);
      return;
    }
    // Map keys compare -0 and 0 as equal (SameValueZero) and store 0
    this.setOther(key, value);
  }

  private setString(key: string, value: LuaValue): void {
    if (value === null || value === undefined) {
      if (this.stringKeys !== NO_STRING_KEYS) delete this.stringKeys[key];
      return;
    }
    if (this.stringKeys === NO_STRING_KEYS) this.stringKeys = newStringKeys();
    this.stringKeys[key] = value;
  }

  private setInteger(key: number, value: LuaValue): void {
    const arr = this.arrayPart;
    const idx = key - 1;
    const isNil = value === null || value === undefined;
    if (idx < arr.length) {
      arr[idx] = value;
      // Dropping the last element: drop the nils before it too, so `#t`
      // never ends in a hole
      if (isNil && idx === arr.length - 1) {
        let n = idx;
        while (n > 0 && (arr[n - 1] === null || arr[n - 1] === undefined)) {
          n--;
        }
        arr.length = n;
      }
      return;
    }
    if (idx === arr.length) {
      if (isNil) return; // not in otherKeys either (see otherKeys)
      if (arr === NO_ARRAY) this.arrayPart = [value];
      else arr.push(value);
      if (this.otherKeys !== null) this.promoteIntegerKeysFromHash();
      return;
    }
    // Sparse writes (e.g. `a[7]=4` when length is 3) go to the hash
    // part so that `#a` does not jump across holes.
    this.setOther(key, value);
  }

  private setOther(key: LuaValue, value: LuaValue): void {
    if (value === null || value === undefined) {
      if (this.otherKeys !== null) this.otherKeys.delete(key);
      return;
    }
    if (this.otherKeys === null) this.otherKeys = new Map();
    this.otherKeys.set(key, value);
  }

  private promoteIntegerKeysFromHash(): void {
    const other = this.otherKeys!;
    const arr = this.arrayPart;
    while (other.size > 0) {
      const next = arr.length + 1;
      const v = other.get(next);
      if (v === undefined) break;
      other.delete(next);
      arr.push(v);
    }
  }

  set(
    key: LuaValue,
    value: LuaValue,
    sf?: LuaStackFrame,
  ): Promise<void> | void {
    if (key === null || key === undefined) {
      throw new LuaRuntimeError(
        "table index is nil",
        sf || LuaStackFrame.lostFrame,
      );
    }

    if (typeof key === "number" && Number.isNaN(key)) {
      throw new LuaRuntimeError(
        "table index is NaN",
        sf || LuaStackFrame.lostFrame,
      );
    }

    if (this.metatable === null) {
      return this.rawSet(key, value);
    }

    if (this.has(key)) {
      return this.rawSet(key, value);
    }

    const newIndexMM = this.metatable.rawGet("__newindex");

    if (newIndexMM === undefined || newIndexMM === null) {
      return this.rawSet(key, value);
    }

    const errSf = sf || LuaStackFrame.lostFrame;
    const ctx = sf ? (topCtx(sf) ?? EMPTY_CTX) : EMPTY_CTX;
    const k: LuaValue = key;
    const v: LuaValue = value;

    let target: LuaValue | null = null;

    for (let loop = 0; loop < MAX_TAG_LOOP; loop++) {
      const t = target === null ? this : target;

      if (t instanceof LuaTable) {
        if (t.has(k)) {
          return t.rawSet(k, v);
        }

        const mt = t.metatable;
        if (!mt) {
          return t.rawSet(k, v);
        }

        const mm = mt.rawGet("__newindex");
        const hasMM = !(mm === undefined || mm === null);

        if (!hasMM) {
          return t.rawSet(k, v);
        }

        if (typeof mm === "function" || isILuaFunction(mm)) {
          return luaCall(mm, [t, k, v], ctx, errSf);
        }

        if (mm instanceof LuaTable || mm instanceof LuaEnv) {
          target = mm;
          continue;
        }

        const ty = luaTypeOf(mm) as any as string;
        throw new LuaRuntimeError(
          `attempt to index a ${ty} value`,
          errSf.withCtx(ctx),
        );
      }

      const ty = luaTypeOf(t) as any as string;
      throw new LuaRuntimeError(
        `attempt to index a ${ty} value`,
        errSf.withCtx(ctx),
      );
    }

    throw new LuaRuntimeError(
      "'__newindex' chain too long; possible loop",
      errSf.withCtx(ctx),
    );
  }

  rawGetString(key: string): LuaValue | undefined {
    return this.stringKeys[key];
  }

  /** Plain-table string property read (normalizes missing and SLIQ_NULL to null). */
  gs(key: string): LuaValue {
    const v = this.stringKeys[key];
    return v === undefined || isSqlNull(v) ? null : v;
  }

  /** Plain-table dynamic key read (normalizes nil key, missing, and SLIQ_NULL to null). */
  g(key: LuaValue): LuaValue {
    if (key === null || key === undefined) return null;
    const v = this.rawGet(key);
    return v === undefined || isSqlNull(v) ? null : v;
  }

  rawGet(key: LuaValue): LuaValue | null {
    if (typeof key === "string") {
      return this.stringKeys[key];
    }
    if (typeof key !== "number") {
      key = LuaTable.normalizeNumericKey(key);
      if (typeof key === "string") return this.stringKeys[key];
    }
    if (typeof key === "number" && key >= 1) {
      const v = this.arrayPart[key - 1];
      if (v !== undefined) return v;
    }
    return this.otherKeys === null ? undefined : this.otherKeys.get(key);
  }

  get(key: LuaValue, sf?: LuaStackFrame): LuaValue | Promise<LuaValue> | null {
    if (this.metatable === null) {
      if (typeof key === "string") {
        const v = this.stringKeys[key];
        return v !== undefined ? v : null;
      }
      const raw = this.rawGet(key);
      return raw !== undefined ? raw : null;
    }
    return luaIndexValue(this, key, sf);
  }

  insert(value: LuaValue, pos: number) {
    if (this.arrayPart === NO_ARRAY) this.arrayPart = [];
    this.arrayPart.splice(pos - 1, 0, value);
  }

  remove(pos: number) {
    if (this.arrayPart.length === 0) return;
    this.arrayPart.splice(pos - 1, 1);
  }

  toJSObject(sf = LuaStackFrame.lostFrame): Record<string, any> {
    const result: Record<string, any> = {};
    for (const k in this.stringKeys) {
      result[k] = luaValueToJS(this.stringKeys[k], sf);
    }
    for (let i = 0; i < this.arrayPart.length; i++) {
      result[i + 1] = luaValueToJS(this.arrayPart[i], sf);
    }
    if (this.otherKeys) {
      for (const [key, val] of this.otherKeys) {
        result[key] = luaValueToJS(val, sf);
      }
    }
    return result;
  }

  toJSArray(sf = LuaStackFrame.lostFrame): any[] {
    return this.arrayPart.map((v) => luaValueToJS(v, sf));
  }

  toJS(sf = LuaStackFrame.lostFrame): Record<string, any> | any[] {
    if (this.length > 0) {
      return this.toJSArray(sf);
    }
    return this.toJSObject(sf);
  }

  /** The table as text, always as a Promise (luaToString is sync-first) */
  async toStringAsync(): Promise<string> {
    return await rpRun(this.toStringBody());
  }

  // Written like an async function, for rpRun (`P(v) ? yield v : v` is
  // `await v`): synchronous unless __tostring or an element's text is a
  // Promise
  *toStringBody(): Generator<unknown, string, any> {
    const metatable = getMetatable(this);
    if (metatable) {
      const mm = metatable.rawGet("__tostring");
      if (!(mm === undefined || mm === null)) {
        const ctx = EMPTY_CTX;
        const sf = LuaStackFrame.lostFrame.withCtx(ctx);

        const r = luaCall(mm, [this], ctx, sf);
        const v = isPromise(r) ? yield r : r;

        const s = singleResult(v);
        if (typeof s !== "string") {
          throw new LuaRuntimeError("'__tostring' must return a string", sf);
        }
        return s;
      }
    }

    let result = "{";
    let first = true;
    for (const key of this.keys()) {
      if (first) {
        first = false;
      } else {
        result += ", ";
      }
      if (typeof key === "number") {
        const s = luaToString(this.get(key));
        result += isPromise(s) ? yield s : s;
        continue;
      }
      if (typeof key === "string") {
        result += key;
      } else {
        result += `[${key}]`;
      }
      const s = luaToString(this.get(key));
      result += ` = ${isPromise(s) ? yield s : s}`;
    }
    result += "}";
    return result;
  }
}

/**
 * Lookup a key in a table or a metatable. `skipInitialRaw` avoids a second
 * `rawGet` when the caller already checked `value.rawGet(key)` and missed.
 */
export function luaIndexValue(
  value: LuaValue,
  key: LuaValue,
  sf?: LuaStackFrame,
  skipInitialRaw = false,
): LuaValue | Promise<LuaValue> | null {
  // `nil` handling is done by luaGet() which has better context;
  // keep this defensive for direct callers.
  if (value === null || value === undefined) {
    return null;
  }

  const errSf = sf || LuaStackFrame.lostFrame;
  const ctx = sf ? (topCtx(sf) ?? EMPTY_CTX) : EMPTY_CTX;

  let t: LuaValue = value;

  for (let loop = 0; loop < MAX_TAG_LOOP; loop++) {
    let mt: LuaTable | null;
    if (t instanceof LuaTable) {
      if (!(skipInitialRaw && loop === 0)) {
        const raw = t.rawGet(key);
        if (raw !== undefined && raw !== null) {
          if (isSqlNull(raw)) return null;
          return raw;
        }
      }
      mt = t.metatable;
      if (mt === null) {
        return null;
      }
    } else {
      mt = getMetatable(t, errSf);
    }

    const mm = mt ? mt.rawGet("__index") : null;

    if (mm === undefined || mm === null) {
      // Strict Lua: only tables are indexable without a metamethod.
      // For a table, raw miss yields nil; for non-table, it's a type error.
      if (t instanceof LuaTable) {
        return null;
      }
      const ty = luaTypeOf(t) as any as string;
      throw new LuaRuntimeError(
        `attempt to index a ${ty} value`,
        errSf.withCtx(ctx),
      );
    }

    if (typeof mm === "function" || isILuaFunction(mm)) {
      // One value, as in Lua (none is nil)
      const r = luaCall(mm, [t, key], ctx, errSf);
      return isPromise(r) ? r.then(singleResult) : singleResult(r);
    }

    if (mm instanceof LuaTable || mm instanceof LuaEnv) {
      t = mm;
      continue;
    }

    const ty = luaTypeOf(mm) as any as string;
    throw new LuaRuntimeError(
      `attempt to index a ${ty} value`,
      errSf.withCtx(ctx),
    );
  }

  throw new LuaRuntimeError(
    "'__index' chain too long; possible loop",
    errSf.withCtx(ctx),
  );
}

export type LuaLValueContainer = { env: ILuaSettable; key: LuaValue };

export function luaSet(
  obj: any,
  key: any,
  value: any,
  sf: LuaStackFrame,
  numType?: NumericType,
): void | Promise<void> {
  if (
    obj === null ||
    obj === undefined ||
    typeof obj !== "object" ||
    isTaggedFloat(obj)
  ) {
    throw new LuaRuntimeError(
      `attempt to index a ${luaTypeName(obj)} value`,
      sf,
    );
  }

  const normKey = isTaggedFloat(key) ? key.value : key;

  if (obj instanceof LuaTable || obj instanceof LuaEnv) {
    return obj.set(normKey, value, sf, numType);
  } else {
    const k = toNumKey(normKey);
    const jsVal = luaValueToJS(value, sf);
    if (isPromise(jsVal)) {
      return (jsVal as Promise<any>).then((v) => {
        (obj as Record<string | number, any>)[k] = v;
      });
    }
    (obj as Record<string | number, any>)[k] = jsVal;
  }
}

// Maps method-binding proxies back to their underlying JS function so
// chained property lookups (e.g. `js.window.Object.keys`) see the original
// function's own properties and static `this` receiver.
const boundFunctionTargets = new WeakMap<object, object>();

const functionDefaultProps = new Set([
  "length",
  "name",
  "prototype",
  "arguments",
  "caller",
]);
const functionHasStaticMembers = new WeakMap<object, boolean>();

// Whether a function carries members of its own (a constructor with static
// properties or methods, such as `Object` or `Temporal.PlainDate`). A plain
// `bind` would drop them, so only these get the lookup proxy below; all other
// functions keep the cheap `bind`.
function hasStaticMembers(fn: object): boolean {
  let result = functionHasStaticMembers.get(fn);
  if (result === undefined) {
    result = Object.getOwnPropertyNames(fn).some(
      (name) => !functionDefaultProps.has(name),
    );
    functionHasStaticMembers.set(fn, result);
  }
  return result;
}

export function luaGet(
  obj: any,
  key: any,
  ctx: ASTCtx | null,
  sf: LuaStackFrame,
): Promise<any> | any {
  if (obj === null || obj === undefined) {
    throw new LuaRuntimeError(
      `attempt to index a nil value`,
      ctx ? sf.withCtx(ctx) : sf,
    );
  }

  if (obj instanceof LuaTable || obj instanceof LuaEnv) {
    if (key === null || key === undefined) return null;
    return obj.get(key, sf);
  }
  const ot = typeof obj;
  if (ot === "string") {
    // Through the string metatable: ("abc").len is string.len, ("abc")[1]
    // is nil (not a character)
    const idx = getMetatable(obj, sf)?.rawGet("__index");
    if (idx instanceof LuaTable && key !== null && key !== undefined) {
      return idx.get(key, sf);
    }
    return null;
  }
  if (ot === "number" || ot === "boolean" || isTaggedFloat(obj)) {
    throw new LuaRuntimeError(
      `attempt to index a ${ot === "boolean" ? "boolean" : "number"} value`,
      ctx ? sf.withCtx(ctx) : sf,
    );
  }

  // In Lua reading with a nil key returns nil silently
  if (key === null || key === undefined) {
    return null;
  }
  // Native JS array access: normalize undefined → null (Lua nil).
  // Without this, accessing an out-of-bounds index on a JS array
  // leaks JS undefined into the Lua runtime, breaking nil checks
  // such as `tags[1] ~= nil` on an empty array.
  if (typeof key === "number") {
    return (obj as any[])[key - 1] ?? null;
  }
  if (isTaggedFloat(key)) {
    return (obj as any[])[key.value - 1] ?? null;
  }
  const k = toNumKey(key);
  const targetObj = boundFunctionTargets.get(obj) ?? obj;
  const val = (targetObj as Record<string | number, any>)[k];
  if (typeof val === "function") {
    if (!hasStaticMembers(val)) {
      return val.bind(targetObj);
    }
    const proxy = new Proxy(val, {
      apply(target, _thisArg, argArray) {
        return Reflect.apply(target, targetObj, argArray);
      },
    });
    boundFunctionTargets.set(proxy, val);
    return proxy;
  }
  if (val === undefined) {
    return null;
  }
  return val;
}

export function luaLen(
  obj: any,
  sf?: LuaStackFrame,
  raw = false,
): number | Promise<number> {
  if (typeof obj === "string") {
    return obj.length;
  }
  if (Array.isArray(obj)) {
    return obj.length;
  }
  if (obj instanceof LuaTable) {
    if (!raw) {
      const mt = getMetatable(obj, sf || LuaStackFrame.lostFrame);
      const mm = mt ? mt.rawGet("__len") : null;
      if (mm !== undefined && mm !== null) {
        const r = luaCall(
          mm,
          [obj],
          (sf ? topCtx(sf) : null) ?? ({} as ASTCtx),
          sf,
        );
        if (isPromise(r)) {
          return (r as Promise<any>).then((v: any) => Number(singleResult(v)));
        }
        return Number(singleResult(r));
      }
    }
    return obj.rawLength;
  }

  const t = luaTypeOf(obj) as LuaType;
  throw new LuaRuntimeError(
    `bad argument #1 to 'rawlen' (table or string expected, got ${t})`,
    sf || LuaStackFrame.lostFrame,
  );
}

export function luaCall(
  callee: any,
  args: any[],
  ctx: ASTCtx,
  sf?: LuaStackFrame,
): any {
  if (!callee) {
    throw new LuaRuntimeError(
      `attempt to call a nil value`,
      (sf || LuaStackFrame.lostFrame).withCtx(ctx),
    );
  }

  if (typeof callee === "function") {
    const baseSf = sf || LuaStackFrame.lostFrame;
    const len = args.length;
    let hasAsync = false;
    for (let i = 0; i < len; i++) {
      const converted = luaValueToJS(args[i], baseSf);
      args[i] = converted;
      if (!hasAsync && isPromise(converted)) {
        hasAsync = true;
      }
    }

    if (hasAsync) {
      return Promise.all(args).then((resolved) =>
        (callee as (...a: any[]) => any)(...resolved),
      );
    }
    return (callee as (...a: any[]) => any)(...args);
  }

  if (callee instanceof LuaTable) {
    const metatable = getMetatable(callee, sf);

    // Metamethod lookup must be raw (no __index involvement).
    const mm = metatable ? metatable.rawGet("__call") : null;

    if (!(mm === undefined || mm === null)) {
      const isCallable = (v: any): boolean => {
        if (v === null || v === undefined) return false;
        if (typeof v === "function") return true;
        if (isILuaFunction(v)) return true;
        if (v instanceof LuaTable) {
          const mt2 = getMetatable(v, sf);
          const mm2 = mt2 ? mt2.rawGet("__call") : null;
          return !(mm2 === undefined || mm2 === null);
        }
        return false;
      };

      if (!isCallable(mm)) {
        throw new LuaRuntimeError(
          `attempt to call a ${luaTypeOf(mm)} value`,
          (sf || LuaStackFrame.lostFrame).withCtx(ctx),
        );
      }

      return luaCall(mm, [callee, ...args], ctx, sf);
    }
  }

  if (isILuaFunction(callee)) {
    // Fast path for builtins: skip withFunction, defer withCtx
    if (callee instanceof LuaBuiltinFunction) {
      const base = sf || LuaStackFrame.lostFrame;
      return callee.call(base, ...args);
    }
    // Fast path for native JS functions: skip withCtx/withFunction
    if (callee instanceof LuaNativeJSFunction) {
      const base = sf || LuaStackFrame.lostFrame;
      return callee.call(base, ...args);
    }
    const base = (sf || LuaStackFrame.lostFrame).withCtx(ctx);
    const frameForCall =
      callee instanceof LuaFunction ? base.withFunction(callee) : base;
    return callee.call(frameForCall, ...args);
  }

  throw new LuaRuntimeError(
    `attempt to call a non-callable value of type: ${luaTypeOf(callee)}`,
    (sf || LuaStackFrame.lostFrame).withCtx(ctx),
  );
}

export function luaEquals(a: any, b: any): boolean {
  const an =
    a === null || a === undefined || isSqlNull(a)
      ? null
      : isTaggedFloat(a)
        ? a.value
        : a;
  const bn =
    b === null || b === undefined || isSqlNull(b)
      ? null
      : isTaggedFloat(b)
        ? b.value
        : b;
  return an === bn;
}

export function luaKeys(val: any): any[] {
  if (val instanceof LuaTable) {
    return val.keys();
  }
  if (Array.isArray(val)) {
    return val.map((_, i) => i + 1);
  }
  return Object.keys(val);
}

export function luaTypeOf(val: any): LuaType | Promise<LuaType> {
  if (val === null || val === undefined || isSqlNull(val)) {
    return "nil";
  }
  if (isPromise(val)) {
    return (val as Promise<any>).then((v) => luaTypeOf(v));
  }
  if (typeof val === "boolean") {
    return "boolean";
  }
  if (typeof val === "number") {
    return "number";
  }
  if (isTaggedFloat(val)) {
    return "number";
  }
  if (typeof val === "string") {
    return "string";
  }
  if (val instanceof LuaTable) {
    return "table";
  }
  if (Array.isArray(val)) {
    return "table";
  }
  if (typeof val === "function" || isILuaFunction(val)) {
    return "function";
  }
  if (typeof val === "object" && (val as any).constructor === Object) {
    return "table";
  }
  return "userdata";
}

export class LuaRuntimeError extends Error {
  public sf: LuaStackFrame;
  constructor(
    override readonly message: string,
    sf: LuaStackFrame,
    cause?: Error,
  ) {
    super(message, cause ? { cause } : undefined);
    this.sf = materializeFrame(sf);
  }

  toPrettyString(code: string): string {
    if (!this.sf || !this.sf.astCtx?.from || !this.sf.astCtx?.to) {
      return this.toString();
    }
    let traceStr = "";
    let current: LuaStackFrame | undefined = this.sf;
    while (current) {
      const ctx = current.astCtx;
      if (!ctx || !ctx.from || !ctx.to) {
        break;
      }
      let line = 1;
      let column = 0;
      let lastNewline = -1;
      for (let i = 0; i < ctx.from; i++) {
        if (code[i] === "\n") {
          line++;
          lastNewline = i;
          column = 0;
        } else {
          column++;
        }
      }

      const lineStart = lastNewline + 1;
      const lineEnd = code.indexOf("\n", ctx.from);
      const codeLine = code.substring(
        lineStart,
        lineEnd === -1 ? undefined : lineEnd,
      );

      const pointer = `${" ".repeat(column)}^`;

      traceStr +=
        `* ${ctx.ref || "(unknown source)"} @ ${line}:${column}:\n` +
        `   ${codeLine}\n` +
        `   ${pointer}\n`;
      current = current.parent;
    }

    return `LuaRuntimeError: ${this.message}\nStack trace:\n${traceStr}`;
  }

  override toString() {
    return `LuaRuntimeError: ${this.message} at ${this.sf.astCtx?.from}, ${this.sf.astCtx?.to}`;
  }
}

export function luaTruthy(value: any): boolean {
  if (value === undefined || value === null || value === false) {
    return false;
  }

  if (typeof value === "object" && value instanceof LuaMultiRes) {
    // for multi-return values, only the first result determines truthiness
    const first = value.unwrap();
    return !(first === null || first === undefined || first === false);
  }

  // all non-`nil`/non-`false` values are truthy (including empty tables)
  return true;
}

export function luaToString(
  value: any,
  visited: Set<any> = new Set(),
): string | Promise<string> {
  if (value === null || value === undefined || isSqlNull(value)) {
    return "nil";
  }
  if (isPromise(value)) {
    return (value as Promise<any>).then((v) => luaToString(v, visited));
  }

  if (isTaggedFloat(value)) {
    return luaFormatNumber(value.value, "float");
  }

  if (typeof value === "number") {
    return luaFormatNumber(value);
  }

  if (typeof value === "object" && visited.has(value)) {
    return "<circular reference>";
  }
  if (value instanceof LuaTable) {
    visited.add(value);
    try {
      return rpRun(value.toStringBody());
    } catch (e) {
      return luaRejection(e);
    }
  }
  if ((value as any).toStringAsync) {
    visited.add(value);
    return (value as any).toStringAsync();
  }
  if ((value as any).asString) {
    visited.add(value);
    return (value as any).asString();
  }
  if (value instanceof LuaFunction) {
    // Don't recurse into the function body, just show the function signature
    return `<lua-function (${value.body.parameters.join(", ")})>`;
  }
  if (typeof value === "object") {
    visited.add(value);
    try {
      return rpRun(objectToStringBody(value, visited));
    } catch (e) {
      return luaRejection(e);
    }
  }
  return String(value);
}

// luaToString of a JS array or object. Written like an async function, for
// rpRun (`P(v) ? yield v : v` is `await v`).
function* objectToStringBody(
  value: any,
  visited: Set<any>,
): Generator<unknown, string, any> {
  let result = "{";
  let first = true;

  if (Array.isArray(value)) {
    for (const val of value) {
      if (first) {
        first = false;
      } else {
        result += ", ";
      }
      const s = luaToString(val, visited);
      const strVal = isPromise(s) ? yield s : s;
      result += strVal;
    }
    return `${result}}`;
  }

  for (const [key, val] of Object.entries(value)) {
    if (first) {
      first = false;
    } else {
      result += ", ";
    }
    if (/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key)) {
      result += `${key} = `;
    } else {
      result += `["${key}"] = `;
    }
    const s = luaToString(val, visited);
    const strVal = isPromise(s) ? yield s : s;
    result += strVal;
  }
  result += "}";
  return result;
}

/**
 * What a builtin that runs synchronously until something it calls returns a
 * Promise (instead of being an async function) does with an error thrown
 * synchronously. Lua errors and budget stops are rethrown: they come out of
 * a call unchanged either way. Anything else (a plain JS Error) is returned
 * as a rejected Promise, as the async function returned it, because compiled
 * code positions the two differently: a throw from a call at the call
 * (rt.call), a rejection at the enclosing function (rt.wrapError).
 */
export function luaRejection(e: unknown): Promise<never> {
  if (e instanceof LuaRuntimeError || e instanceof LuaBudgetStopped) throw e;
  return Promise.reject(e);
}

export function luaFormatNumber(n: number, kind?: "int" | "float"): string {
  if (kind !== "float" && Number.isInteger(n) && Number.isFinite(n)) {
    // Beyond 2^53 JS prints the shortest round-trip digits
    // (4611686016279904256 → "4611686016279904000"); Lua prints them all
    return n < 2 ** 53 && n > -(2 ** 53) ? String(n) : BigInt(n).toString();
  }
  if (n !== n) return "-nan";
  if (n === Infinity) return "inf";
  if (n === -Infinity) return "-inf";
  if (n === 0) {
    return 1 / n === -Infinity ? "-0.0" : "0.0";
  }
  const s = luaFormat("%.14g", n);
  // Guarantee `.01 suffix for integer-valued floats
  if (s.indexOf(".") === -1 && s.indexOf("e") === -1) {
    return `${s}.0`;
  }
  return s;
}

export function getMetatable(
  value: LuaValue,
  sf?: LuaStackFrame,
): LuaTable | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "string") {
    // Prefer per-thread cached string metatable if `_GLOBAL` available
    const thread = sf?.threadLocal;
    const globalEnv = thread?.get("_GLOBAL") as LuaEnv | null | undefined;

    if (thread && globalEnv instanceof LuaEnv) {
      const cached = thread.get("_STRING_MT") as LuaTable | undefined;
      if (cached instanceof LuaTable) {
        return cached;
      }

      const stringMetatable = new LuaTable();
      void stringMetatable.set("__index", (globalEnv as any).get("string"));
      thread.setLocal("_STRING_MT", stringMetatable);

      return stringMetatable;
    }

    return null;
  }

  if ((value as any).metatable) {
    return (value as any).metatable as LuaTable;
  }
  return null;
}

export function jsToLuaValue(value: any): any {
  if (value === null || value === undefined) {
    return value;
  }
  if (isPromise(value)) {
    return (value as Promise<any>).then(jsToLuaValue);
  }
  if (value instanceof LuaTable) {
    return value;
  }
  if (value instanceof Uint8Array || value instanceof ArrayBuffer) {
    return value;
  }
  if (Array.isArray(value) && "index" in value && "input" in value) {
    const regexMatch = value as RegExpMatchArray;
    const regexMatchTable = new LuaTable();
    for (let i = 0; i < regexMatch.length; i++) {
      void regexMatchTable.set(i + 1, regexMatch[i]);
    }
    void regexMatchTable.set("index", regexMatch.index);
    void regexMatchTable.set("input", regexMatch.input);
    void regexMatchTable.set("groups", regexMatch.groups);
    return regexMatchTable;
  }
  if (Array.isArray(value)) {
    const converted = new Array(value.length);
    for (let i = 0; i < value.length; i++) {
      converted[i] = jsToLuaValue(value[i]);
    }
    return new LuaTable(converted);
  }
  if (typeof value === "object") {
    const converted = newStringKeys();
    for (const key in value) {
      const v = jsToLuaValue((value as any)[key]);
      if (v !== null && v !== undefined) converted[key] = v;
    }
    return new LuaTable(converted);
  }
  if (typeof value === "function") {
    return new LuaNativeJSFunction(value);
  }
  return value;
}

const convertedFunctions = new WeakMap<
  (...args: any[]) => any,
  { value: ILuaFunction; sf: LuaStackFrame }
>();

function invokeConvertedLua(
  value: ILuaFunction,
  sf: LuaStackFrame,
  track: Tracker | undefined,
  overridden: boolean,
  args: any[],
): any {
  // A converted closure captures one frame forever; without a fresh
  // thread state per call, every invocation would share one budget.
  const boundaryBudget = boundaryBudgetFactory?.();
  const callSf =
    boundaryBudget === undefined && !overridden
      ? sf
      : new LuaStackFrame(sf.threadLocal, sf.astCtx, undefined, undefined, {
          closeStack: undefined,
          budget: boundaryBudget ?? sf.threadState.budget,
          pageScope: sf.threadState.pageScope,
          track: overridden ? track : sf.threadState.track,
        });
  // Marks this call's own budget (if any) done, so a Stop click that
  // arrives after the call has already returned is a no-op rather than
  // quarantining/disabling something that isn't running anymore.
  const markFinished = () => {
    if (boundaryBudget !== undefined) {
      boundaryBudget.finished = true;
    }
  };
  try {
    const jsArgs = rpAll(args.map((v) => luaValueToJS(v, callSf)));
    if (isPromise(jsArgs)) {
      return luaValueToJS(
        jsArgs
          .then((jsArgs) => value.call(callSf, ...jsArgs))
          .finally(markFinished),
        callSf,
      );
    }
    const result = value.call(callSf, ...jsArgs);
    if (isPromise(result)) {
      return luaValueToJS(
        (result as Promise<any>).finally(markFinished),
        callSf,
      );
    }
    markFinished();
    return luaValueToJS(result, callSf);
  } catch (e) {
    markFinished();
    throw e;
  }
}

export function getLuaFunctionInfo(fn: unknown): LuaFunctionInfo | undefined {
  if (fn instanceof LuaFunction) return fn.info;
  if (typeof fn === "function") {
    const direct = (fn as { [luaFunctionInfo]?: LuaFunctionInfo })[
      luaFunctionInfo
    ];
    if (direct) return direct;
    const entry = convertedFunctions.get(fn as (...args: any[]) => any);
    if (entry?.value instanceof LuaFunction) return entry.value.info;
  }
  return undefined;
}

/**
 * Calls `fn` with `track` as its thread's tracker when it is a converted Lua
 * function (a stored renderer such as a custom syntax's), plainly otherwise.
 */
export function callWithTracking(
  fn: (...args: any[]) => any,
  track: Tracker | undefined,
  ...args: any[]
): any {
  const entry = convertedFunctions.get(fn);
  if (!entry) return fn(...args);
  // Closed once the call settles: closures it returns (event handlers) run
  // later on the same frame and must not report
  const tracker = openTracker(track);
  try {
    const result = invokeConvertedLua(
      entry.value,
      entry.sf,
      tracker.track,
      true,
      args,
    );
    if (isPromise(result)) return result.finally(tracker.close);
    tracker.close();
    return result;
  } catch (e) {
    tracker.close();
    throw e;
  }
}

export function luaValueToJS(value: any, sf: LuaStackFrame): any {
  if (isPromise(value)) {
    return (value as Promise<any>).then((v) => luaValueToJS(v, sf));
  }
  if (value instanceof LuaTable) {
    return value.toJS(sf);
  }
  if (
    value instanceof LuaNativeJSFunction ||
    value instanceof LuaFunction ||
    value instanceof LuaBuiltinFunction ||
    value?.[convertsToJSFunction] === true
  ) {
    const fn = (...args: any[]) =>
      invokeConvertedLua(value, sf, undefined, false, args);
    convertedFunctions.set(fn, { value, sf });
    if (value[convertsToJSFunction] === true) {
      // Read on use: such a function's info may change (a lazy placeholder
      // describes its real function once called)
      Object.defineProperty(fn, luaFunctionInfo, { get: () => value.info });
    }
    return fn;
  }
  if (isTaggedFloat(value)) {
    return value.value;
  }
  if (isSqlNull(value)) {
    return null;
  }
  if (value === LUA_NONE) {
    return undefined;
  }
  return value;
}
