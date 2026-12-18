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
};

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

  private readonly consts = new Set<string>();
  private readonly numericTypes = new Map<string, NumericType>();

  constructor(
    public parent?: LuaEnv,
    opts?: LuaEnvOptions,
  ) {
    this.boundary = !!opts?.boundary;
  }

  setLocal(name: string, value: LuaValue, numType?: NumericType) {
    this.variables.set(name, value);
    if (numType) {
      this.numericTypes.set(name, numType);
    } else if (this.numericTypes.size > 0) {
      this.numericTypes.delete(name);
    }
  }

  setLocalConst(name: string, value: LuaValue, numType?: NumericType) {
    this.variables.set(name, value);
    this.consts.add(name);
    if (numType) {
      this.numericTypes.set(name, numType);
    } else if (this.numericTypes.size > 0) {
      this.numericTypes.delete(name);
    }
  }

  set(
    key: string,
    value: LuaValue,
    sf?: LuaStackFrame,
    numType?: NumericType,
  ): void {
    if (this.variables.has(key) || !this.parent || this.boundary) {
      if (this.consts.has(key)) {
        throw new LuaRuntimeError(
          `attempt to assign to const variable '${key}'`,
          sf || LuaStackFrame.lostFrame,
        );
      }
      this.variables.set(key, value);
      if (numType) {
        this.numericTypes.set(key, numType);
      } else if (this.numericTypes.size > 0) {
        this.numericTypes.delete(key);
      }
    } else {
      this.parent.set(key, value, sf, numType);
    }
  }

  getNumericType(name: string): NumericType | undefined {
    if (this.numericTypes.has(name)) {
      return this.numericTypes.get(name);
    }
    if (this.parent) {
      return this.parent.getNumericType(name);
    }
    return undefined;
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
    return new LuaStackFrame(
      this.threadLocal,
      ctx,
      this,
      this.currentFunction,
      this.threadState,
    );
  }

  withFunction(fn: LuaFunction): LuaStackFrame {
    return new LuaStackFrame(
      this.threadLocal,
      this.astCtx,
      this.parent,
      fn,
      this.threadState,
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

  // Takes an array of either LuaMultiRes or LuaValue and flattens them into a single LuaMultiRes
  flatten(): LuaMultiRes {
    const result: any[] = [];

    for (const value of this.values) {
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
    gen: CompiledLuaBody,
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

export type CompiledLuaBody = (
  sf: LuaStackFrame,
  args: LuaValue[],
) => Generator<Promise<LuaValue>, LuaValue, LuaValue>;

export class LuaFunction implements ILuaFunction {
  capturedEnv: LuaEnv;
  info: LuaFunctionInfo;
  /**
   * Compiled body. Functions created by compiled code have it from the
   * start (and `body` holds only their signature); others compile on their
   * first call.
   */
  compiled?: CompiledLuaBody;

  constructor(
    readonly body: LuaFunctionBody,
    closure: LuaEnv,
    info: Partial<LuaFunctionInfo> = {},
  ) {
    this.capturedEnv = closure;
    const documentation = body.documentation ?? {};
    this.info = {
      kind: "lua",
      source: { ...body.ctx },
      ...documentation,
      ...info,
      parameters:
        info.parameters ??
        documentation.parameters ??
        body.parameters.map((name) => ({ name })),
    };
  }

  call(sf: LuaStackFrame, ...args: LuaValue[]): Promise<LuaValue> | LuaValue {
    // Compiled on the first call
    this.compiled ??= luaCompiler.compile(this);
    const compiled = this.compiled;
    const sfWithFn = sf.currentFunction === this ? sf : sf.withFunction(this);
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

export class LuaNativeJSFunction implements ILuaFunction {
  readonly fn: (...args: JSValue[]) => JSValue;
  public info: LuaFunctionInfo;
  private readonly observe?: NativeCallObserver;

  constructor(
    definition:
      | ((...args: JSValue[]) => JSValue)
      | (LuaFunctionDefinition<(...args: JSValue[]) => JSValue> & {
          observe?: NativeCallObserver;
        }),
  ) {
    if (typeof definition === "function") {
      this.fn = definition;
      this.info = { kind: "builtin" };
    } else {
      const { callback, observe, ...info } = definition;
      this.fn = callback;
      this.observe = observe;
      this.info = {
        kind: "builtin",
        ...info,
      };
    }
  }

  // Performs automatic conversion between Lua and JS values for arguments, but not for return values
  call(sf: LuaStackFrame, ...args: LuaValue[]): Promise<LuaValue> | LuaValue {
    // Avoid .map() allocation: convert in-place and check for promises
    const len = args.length;
    let hasAsync = false;
    for (let i = 0; i < len; i++) {
      const converted = luaValueToJS(args[i], sf);
      args[i] = converted;
      if (!hasAsync && isPromise(converted)) {
        hasAsync = true;
      }
    }
    if (hasAsync) {
      return Promise.all(args).then((jsArgs) => {
        this.observe?.(sf, jsArgs);
        return this.fn(...jsArgs);
      });
    }
    this.observe?.(sf, args);
    return this.fn(...args);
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
    const ctx = sf?.astCtx ?? EMPTY_CTX;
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
 * Lookup a key in a table or a metatable
 */
export function luaIndexValue(
  value: LuaValue,
  key: LuaValue,
  sf?: LuaStackFrame,
): LuaValue | Promise<LuaValue> | null {
  // `nil` handling is done by luaGet() which has better context;
  // keep this defensive for direct callers.
  if (value === null || value === undefined) {
    return null;
  }

  const errSf = sf || LuaStackFrame.lostFrame;
  const ctx = sf?.astCtx ?? EMPTY_CTX;

  let t: LuaValue = value;

  for (let loop = 0; loop < MAX_TAG_LOOP; loop++) {
    let mt: LuaTable | null;
    if (t instanceof LuaTable) {
      const raw = t.rawGet(key);
      if (raw !== undefined && raw !== null) {
        if (isSqlNull(raw)) return null;
        return raw;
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
        const r = luaCall(mm, [obj], (sf?.astCtx ?? {}) as ASTCtx, sf);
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
  constructor(
    override readonly message: string,
    public sf: LuaStackFrame,
    cause?: Error,
  ) {
    super(message, cause ? { cause } : undefined);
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

const trackedCalls = new WeakMap<
  (...args: any[]) => any,
  (track: Tracker | undefined, args: any[]) => any
>();

/**
 * Calls `fn` with `track` as its thread's tracker when it is a converted Lua
 * function (a stored renderer such as a custom syntax's), plainly otherwise.
 */
export function callWithTracking(
  fn: (...args: any[]) => any,
  track: Tracker | undefined,
  ...args: any[]
): any {
  const tracked = trackedCalls.get(fn);
  if (!tracked) return fn(...args);
  // Closed once the call settles: closures it returns (event handlers) run
  // later on the same frame and must not report
  const tracker = openTracker(track);
  try {
    const result = tracked(tracker.track, args);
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
    const invoke = (
      track: Tracker | undefined,
      overridden: boolean,
      args: any[],
    ) => {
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
              .then((jsArgs) => (value as ILuaFunction).call(callSf, ...jsArgs))
              .finally(markFinished),
            callSf,
          );
        }
        const result = (value as ILuaFunction).call(callSf, ...jsArgs);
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
    };
    const fn = (...args: any[]) => invoke(undefined, false, args);
    trackedCalls.set(fn, (track, args) => invoke(track, true, args));
    if (value[convertsToJSFunction] === true) {
      // Read on use: such a function's info may change (a lazy placeholder
      // describes its real function once called)
      Object.defineProperty(fn, luaFunctionInfo, { get: () => value.info });
    } else if (value instanceof LuaFunction) {
      (fn as typeof fn & { [luaFunctionInfo]: LuaFunctionInfo })[
        luaFunctionInfo
      ] = value.info;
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
