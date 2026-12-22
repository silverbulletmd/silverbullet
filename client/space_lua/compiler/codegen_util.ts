// Shared pieces of code generation (codegen.ts): scopes, the constant
// "shapes" generated code is given instead of AST nodes, and name tables.
import type {
  ASTCtx,
  LuaBlock,
  LuaExpression,
  LuaFunctionBody,
  LuaFunctionCallExpression,
  LuaStatement,
  NumericType,
} from "../ast.ts";

export type Var = {
  js: string;
  isConst: boolean;
  isInt?: boolean;
  directFn?: string;
  safeOrder?: boolean;
  isPlainTable?: boolean;
  alwaysSync?: boolean;
};

export class Scope {
  vars = new Map<string, Var>();
  /** Set while compiling a block with labels: its locals, declared up front. */
  hoist: string[] | undefined;
  constructor(
    readonly parent: Scope | undefined,
    readonly fn: FnState,
  ) {}

  lookup(name: string): Var | undefined {
    for (let s: Scope | undefined = this; s; s = s.parent) {
      const v = s.vars.get(name);
      if (v) return v;
    }
    return undefined;
  }
}

export class FnState {
  /**
   * Temps are `$0`, `$1`, … per function. A statement's temps are free again
   * once it has run (Compiler.stmt), so a temp that must stay live across a
   * nested block is taken before that block is compiled.
   */
  nextTemp = 0;
  maxTemp = 0;
  loopLabels: string[] = [];
  directReturns?: Set<LuaExpression>;
  directVoidCalls?: Set<LuaStatement>;
  constructor(
    readonly isChunk: boolean,
    readonly hasVarargs: boolean,
  ) {}
}

export class Unsupported extends Error {}

/**
 * Generated code must not keep the AST alive (it is most of the memory a
 * script costs): constants hold only the parts runtime helpers read.
 */
export const COMPILED_BLOCK: LuaBlock = {
  type: "Block",
  statements: [],
  ctx: {},
};

/**
 * A compiled function keeps its signature, not its (compiled) block: rt.mkfn
 * fills in COMPILED_BLOCK, so stored constants don't repeat it.
 */
export function signatureOf(body: LuaFunctionBody): LuaFunctionBody {
  return {
    type: "FunctionBody",
    parameters: body.parameters,
    documentation: body.documentation,
    ctx: body.ctx,
  } as LuaFunctionBody;
}

/** Parameter names a function table entry (`encodeBody`) can hold. */
const PARAM_NAME = /^(?:[A-Za-z_][A-Za-z0-9_]*|\.\.\.)$/;

/**
 * Entry mode: a function's signature (signatureOf) as an entry of the
 * chunk's function table, `<pos>[+<doc>],<param>,…`: `pos` its ctx's index
 * in the position table, `doc` its documentation's index in the constants.
 * Undefined when a parameter name can't be stored that way.
 */
export function encodeBody(
  pos: number,
  doc: number | undefined,
  parameters: readonly unknown[],
): string | undefined {
  let out = doc === undefined ? `${pos}` : `${pos}+${doc}`;
  for (const p of parameters) {
    if (typeof p !== "string" || !PARAM_NAME.test(p)) return undefined;
    out += `,${p}`;
  }
  return out;
}

/**
 * The signatures of a function table: entries from `encodeBody` joined by
 * `;`, ctxs from the position table `Q`, documentation from the constants
 * `A`. Each body is a fresh object, as a decoded constant would be, but its
 * ctx is the position table's own object: shared, so never mutate it.
 */
export function bodies(
  Q: ASTCtx[] | { ctx(i: number): ASTCtx },
  A: any[],
  table: string,
): LuaFunctionBody[] {
  return table.split(";").map((entry) => {
    const parameters = entry.split(",");
    const head = parameters.shift()!;
    const plus = head.indexOf("+");
    const body: any = { type: "FunctionBody", parameters };
    if (plus >= 0) body.documentation = A[Number(head.slice(plus + 1))];
    const pos = Number(plus >= 0 ? head.slice(0, plus) : head);
    body.ctx = Array.isArray(Q) ? Q[pos] : Q.ctx(pos);
    return body;
  });
}

/**
 * An expression as nil-value error messages describe it (error_hints.ts,
 * describeNilSource): its kind and its name, property or string key, and
 * nothing else. `withCtx` adds its position; `chain` keeps the objects of a
 * `a.b.c` chain (dottedName, for the `s:` hint). Constants are stored with
 * compiled code, so they carry only what is read.
 */
function nilSource(
  e: LuaExpression,
  withCtx: boolean,
  chain: boolean,
): LuaExpression {
  let shape: any;
  switch (e.type) {
    case "Variable":
      shape = { type: "Variable", name: e.name };
      break;
    case "PropertyAccess":
      shape = { type: "PropertyAccess", property: e.property };
      if (chain) shape.object = nilSource(e.object, false, true);
      break;
    case "TableAccess":
      shape = {
        type: "TableAccess",
        key:
          e.key.type === "String"
            ? { type: "String", value: e.key.value }
            : { type: "Nil" },
      };
      break;
    case "Memo":
      return nilSource(e.expression, withCtx, chain);
    default:
      shape = { type: "Nil" };
  }
  if (withCtx) shape.ctx = e.ctx;
  return shape;
}

/**
 * What rt.index needs of an access besides its key: what nil-index messages
 * read of the object, and the access's position.
 */
export function indexShape(e: LuaExpression & { object: LuaExpression }): {
  object: LuaExpression;
  ctx: ASTCtx;
} {
  return { object: nilSource(e.object, false, false), ctx: e.ctx };
}

/**
 * What nil-call messages read of a call (error_hints.ts nilPrefixError): the
 * prefix with its position, and the method name.
 */
export function callShape(
  fc: LuaFunctionCallExpression,
): LuaFunctionCallExpression {
  const shape: any = {
    type: "FunctionCall",
    prefix: nilSource(fc.prefix, true, true),
  };
  if (fc.name) shape.name = fc.name;
  return shape;
}

/**
 * A block with labels, compiled as a state machine: its statements are split
 * into `case`s at the labels, inside a labelled `for (;;)`. A goto sets
 * `state` to the label's case and continues `loop`.
 */
export type GotoBlock = {
  labels: Map<string, number>;
  state: string;
  loop: string;
};

/** Does this function body (not counting nested functions) contain a goto? */
export function usesGotoStatement(block: LuaBlock): boolean {
  let found = false;
  const visitBlock = (b: LuaBlock) => {
    for (const s of b.statements) visitStmt(s);
  };
  const visitStmt = (s: LuaStatement) => {
    if (found) return;
    switch (s.type) {
      case "Goto":
        found = true;
        return;
      case "Block":
        visitBlock(s);
        return;
      case "If":
        for (const c of s.conditions) visitBlock(c.block);
        if (s.elseBlock) visitBlock(s.elseBlock);
        return;
      case "While":
      case "Repeat":
      case "For":
      case "ForIn":
        visitBlock(s.block);
        return;
    }
  };
  visitBlock(block);
  return found;
}

export function literalType(e: LuaExpression): NumericType | undefined {
  if (e.type === "Number") return e.numericType === "int" ? "int" : "float";
  if (
    e.type === "Unary" &&
    (e.operator === "+" || e.operator === "-") &&
    e.argument.type === "Number"
  ) {
    return e.argument.numericType === "int" ? "int" : "float";
  }
  return undefined;
}

export function isMultiCapable(e: LuaExpression): boolean {
  return (
    e.type === "FunctionCall" || (e.type === "Variable" && e.name === "...")
  );
}

/** Expressions that can never evaluate to a function (skip nameFn). */
export function cannotBeFunction(e: LuaExpression): boolean {
  return (
    e.type === "Number" ||
    e.type === "String" ||
    e.type === "Boolean" ||
    e.type === "Nil" ||
    e.type === "Binary" ||
    e.type === "Unary" ||
    e.type === "TableConstructor"
  );
}

// Strict, so the code behaves the same when loaded as an ES module
export const PREAMBLE = `"use strict";const{isPromise:P,singleResult:R,LuaTable,LuaMultiRes:MR}=rt;const{index:I,prop:$p,eq:$e,ne:$ne,call:C,call0:C0,call1:C1,call2:C2,call3:C3,dcall0:D0,dcall1:D1,dcall2:D2,dcall3:D3,dcallSync0:S0,dcallSync1:S1,dcallSync2:S2,dcallSync3:S3,callProp0:P0,callProp1:P1,callProp2:P2,callProp3:P3,nilCall:$n,tset:$s,gget:$g,gindex:$G,luaOp:$o,nameFn:$f,mkfn:$m,SLIQ_NULL:$N,concatable:$S}=rt,$T=LuaTable;const T=function lua_truthy(v){return v!==null&&v!==undefined&&v!==false;};
`;

/**
 * PREAMBLE for chunk entries: the same bindings, from `rt.$` (rt.ts), so the
 * text repeated in every entry of a bundle stays short.
 */
export const ENTRY_PREAMBLE = `"use strict";const{P,R,LuaTable,MR,I,$p,$e,$ne,C,C0,C1,C2,C3,D0,D1,D2,D3,S0,S1,S2,S3,P0,P1,P2,P3,$n,$s,$g,$G,$o,$f,$m,$T,T,$N,$S}=rt.$;
`;

const JS_RESERVED = new Set(
  "break case catch class const continue debugger default delete do else enum export extends false finally for function if import in instanceof new null return super switch this throw true try typeof var void while with yield let static implements interface package private protected public await arguments eval".split(
    " ",
  ),
);

/**
 * Names generated code relies on (parameters, preamble bindings, JS globals it
 * references): a Lua local with one of these names gets a suffixed JS name.
 */
const GENERATED_NAMES = new Set(
  "rt A Q S ENV sf B T V P R C C0 C1 C2 C3 D0 D1 D2 D3 S0 S1 S2 S3 P0 P1 P2 P3 I VA MR LuaTable undefined NaN Infinity Math Number Object Array Symbol Promise String Boolean JSON Error Reflect globalThis".split(
    " ",
  ),
);

/**
 * Wraps a function expression so it carries `name` without binding it in its
 * own body (a named function expression would shadow a Lua local of the same
 * name). V8 then shows the Lua name, dots and colons included, in stack
 * traces and profiles.
 */
/** Declaration of a function's temps (see FnState). */
export function tempDecl(fs: FnState): string {
  if (fs.maxTemp === 0) return "";
  const names: string[] = [];
  for (let i = 0; i < fs.maxTemp; i++) names.push(`$${i}`);
  return `let ${names.join(",")};`;
}

export function withFnName(name: string | undefined, fnExpr: string): string {
  if (!name) return fnExpr;
  const key = JSON.stringify(name);
  return `({${key}:${fnExpr}})[${key}]`;
}

/** JS names for one compile unit. */
export class Names {
  /** Taken names (Lua names kept as-is). */
  private used = new Set<string>();
  private uid = 0;

  /**
   * JS name for a Lua local: the Lua name itself when it can't clash (so
   * debuggers show `count`, not `count$12`), else a unique suffixed one.
   */
  ident(base: string): string {
    if (
      /^[A-Za-z_][A-Za-z0-9_]*$/.test(base) &&
      !JS_RESERVED.has(base) &&
      !GENERATED_NAMES.has(base) &&
      !this.used.has(base)
    ) {
      this.used.add(base);
      return base;
    }
    const clean = base.replace(/[^A-Za-z0-9_]/g, "_");
    return `${clean}$${this.uid++}`;
  }
}

/** `e` is a literal `nil`, parenthesized or not. */
export function isNilLiteral(e: LuaExpression): boolean {
  while (e.type === "Parenthesized") e = e.expression;
  return e.type === "Nil";
}

/**
 * `==`, `~=` or `!=` of temp `t` against a literal nil, as a complete
 * expression. Lua never consults `__eq` against nil, and luaEquals
 * (runtime.ts) takes nil, undefined and SQL null ($N) as equal. (luaEquals
 * also unwraps a hand-built `{isFloat:true,value:null}` to nil; the runtime
 * never makes one, so that case is out of scope here.)
 */
export function nilCompare(op: string, t: string): string {
  return op === "==" ? `${t}==null||${t}===$N` : `${t}!=null&&${t}!==$N`;
}

/**
 * The inline fast path of unary `-` on temp `t`, as `cond ? value` (the
 * caller appends `: slowPath`): a plain number is an integer or a
 * non-integral float, negated as in JS. Zero keeps luaUnaryApply, which
 * turns an integer -0 into 0 and flips a float zero's sign.
 */
export function unaryMinusFastPath(t: string): string {
  return `typeof ${t}==="number"&&${t}!==0?-${t}`;
}

export type BinaryHints = {
  leftIntLit?: boolean;
  rightIntLit?: boolean;
  rightInt32NonZero?: boolean;
};

export function isPlainIntLit(
  e: LuaExpression,
): e is Extract<LuaExpression, { type: "Number" }> {
  return (
    e.type === "Number" &&
    e.numericType === "int" &&
    Number.isFinite(e.value) &&
    Number.isSafeInteger(e.value)
  );
}

/**
 * The inline fast path of binary operator `op` on temps `a` and `b`, as
 * `cond ? value` (the caller appends `: slowPath`), or undefined when the
 * operator always takes the slow path. `floatLiteral`: an operand is a float
 * literal (fast paths are integer-exact only); `temp` allocates a temp.
 */
export function binaryFastPath(
  op: string,
  a: string,
  b: string,
  floatLiteral: boolean,
  temp: () => string,
  hints?: BinaryHints,
): string | undefined {
  const numChecks: string[] = [];
  if (!hints?.leftIntLit) numChecks.push(`typeof ${a}==="number"`);
  if (!hints?.rightIntLit) numChecks.push(`typeof ${b}==="number"`);
  const nums = numChecks.length > 0 ? numChecks.join("&&") : "";
  const guard = (cond: string) => (nums ? `${nums}&&${cond}` : cond);
  switch (op) {
    case "+":
    case "-":
    case "*": {
      if (floatLiteral) return undefined;
      // Plain JS numbers are integers or non-integral floats (an integral
      // float is a tagged object). An integral result of float operands
      // (0.5 + 0.5) must stay a float: the slow path tags it. `+ 0` turns
      // -0 into +0, as the interpreter's integer path does.
      // `Math.floor(x)===x` tests integrality: `%1` on a double beyond int32
      // is a call to fmod, about 100× slower. NaN and ±Infinity take the
      // fast path either way, and a plain one is a float.
      const r = temp();
      const value = op === "+" ? `${a}+${b}` : `${a}${op}${b}+0`;
      const intChecks: string[] = [];
      if (!hints?.leftIntLit) intChecks.push(`Math.floor(${a})===${a}`);
      if (!hints?.rightIntLit) intChecks.push(`Math.floor(${b})===${b}`);
      const intOk =
        intChecks.length > 0
          ? `(Math.floor(${r}=${value})!==${r}||${intChecks.join("&&")})`
          : `(${r}=${value},true)`;
      if (intChecks.length === 0 && !nums) return `true?${value}`;
      return `${guard(intOk)}?${r}`;
    }
    case "/":
    case "^": {
      // Always a float (float literal operands change nothing): a plain
      // number when non-integral. An integral result must be tagged, ±Infinity
      // and NaN keep luaOp's handling (C pow gives 1 for 1 ^ NaN, JS `**`
      // NaN): `r > Math.floor(r)` is false for all of those.
      const r = temp();
      const value = op === "/" ? `${a}/${b}` : `${a}**${b}`;
      return `${guard(`(${r}=${value})>Math.floor(${r})`)}?${r}`;
    }
    case "%":
    case "//": {
      // Integers only: float results need float tagging, and n%0 errors.
      if (floatLiteral) return undefined;
      // `x === (x | 0)`: a 32-bit integer, where JS and Lua agree exactly
      // (larger values go through luaOp, keeping the interpreter's rounding).
      const iChecks: string[] = [];
      if (!hints?.leftIntLit) iChecks.push(`${a}===(${a}|0)`);
      if (!hints?.rightInt32NonZero) {
        if (!hints?.rightIntLit) iChecks.push(`${b}===(${b}|0)`);
        iChecks.push(`${b}!==0`);
      }
      const ints =
        (nums
          ? iChecks.length > 0
            ? `${nums}&&${iChecks.join("&&")}`
            : nums
          : iChecks.join("&&")) || "true";
      if (op === "//") {
        return ints === "true"
          ? `true?Math.floor(${a}/${b})+0`
          : `${ints}?Math.floor(${a}/${b})+0`;
      }
      // Lua's result takes the divisor's sign; JS's takes the dividend's.
      const r = temp();
      return `${ints}?(${r}=${a}%${b},${r}!==0&&(${r}<0)!==(${b}<0)?${r}+${b}:${r}+0)`;
    }
    case "<":
    case "<=":
    case ">":
    case ">=":
      return nums ? `${nums}?${a}${op}${b}` : undefined;
    case "==":
      return `typeof ${a}===typeof ${b}&&typeof ${a}!=="object"?${a}===${b}`;
    case "~=":
    case "!=":
      return `typeof ${a}===typeof ${b}&&typeof ${a}!=="object"?${a}!==${b}`;
    case "..":
      // Strings and safe integers ($S, rt.concatable) print the same through
      // `""+` as through luaOp; floats and everything else go to luaOp
      return `$S(${a})&&$S(${b})?""+${a}+${b}`;
    default:
      return undefined;
  }
}
