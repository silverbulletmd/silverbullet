import type {
  ASTCtx,
  LuaExpression,
  LuaFunctionBody,
  LuaFunctionCallExpression,
  LuaQueryExpression,
  LuaUnaryExpression,
  NumericType,
} from "../ast.ts";
import { unwrapParens } from "../ast.ts";
import { makeLuaFloat, makeLuaZero } from "../numeric.ts";
import { astNumberKind } from "../operators.ts";
import {
  queryBoundNames,
  queryFrom,
  queryLimitExpressions,
} from "../query_build.ts";
import {
  binaryFastPath,
  callShape,
  FnState,
  indexShape,
  isMultiCapable,
  isNilLiteral,
  literalType,
  nilCompare,
  Scope,
  tempDecl,
  unaryMinusFastPath,
  withFnName,
} from "./codegen_util.ts";
import type { ConstantPool } from "./constant_pool.ts";
import { SITE_CALL, SITE_INDEX, SITE_METHOD } from "./error_sites.ts";

export abstract class ExpressionEmitter {
  readonly marks: ASTCtx[] = [];
  constructor(
    readonly pool: ConstantPool,
    private readonly sourceMaps: boolean,
  ) {}
  abstract compileFunctionBody(
    body: LuaFunctionBody,
    parent: Scope | undefined,
    isChunk?: boolean,
    name?: string,
  ): string;
  /** Source-map marker: the code that follows implements `ctx`. */
  protected mark(ctx: ASTCtx | undefined): string {
    if (!ctx || typeof ctx.ref !== "string" || ctx.from === undefined) {
      return "";
    }
    this.marks.push(ctx);
    // Marker comments only matter for source maps; without them they would
    // just be dead weight in the source V8 keeps
    return this.sourceMaps ? `/*@${this.marks.length - 1}*/` : "";
  }

  private indexK(e: LuaExpression & { object: LuaExpression }): string {
    return this.pool.shapeK(e.ctx, SITE_INDEX, () => indexShape(e));
  }

  /** luaUnaryApply's leading arguments for `e`: operator, kind, position. */
  private unaryArgs(e: LuaUnaryExpression): string {
    const kind = astNumberKind(e.argument);
    return `${JSON.stringify(e.operator)},${kind ? JSON.stringify(kind) : "undefined"},${this.pool.k(e.ctx)}`;
  }

  protected temp(fs: FnState): string {
    const t = `$${fs.nextTemp++}`;
    if (fs.nextTemp > fs.maxTemp) fs.maxTemp = fs.nextTemp;
    return t;
  }

  protected aw(x: string): string {
    return `(${this.awBare(x)})`;
  }

  /**
   * An await without parentheses, for where the result is a whole argument,
   * assignment value, `return` value or statement (never an operand).
   */
  private awBare(x: string): string {
    return `P(V=${x})?yield V:V`;
  }

  /** Await, then truncate to one value (metamethods may return several). */
  protected aw1(x: string): string {
    return `R(${this.awBare(x)})`;
  }

  /**
   * JS source of `function*(ENV, sf) {...}` (or a plain function when
   * nothing in it can await, `isGenerator` false) evaluating `e` like
   * `evalExpression(e, ENV, sf)`.
   */
  compileExpressionSource(e: LuaExpression): {
    src: string;
    isGenerator: boolean;
  } {
    const fs = new FnState(true, false);
    const scope = new Scope(undefined, fs);
    const value = this.exRaw(e, scope, fs);
    const temps = tempDecl(fs);
    const isGenerator = value.includes("yield");
    const star = isGenerator ? "*" : "";
    return {
      src: withFnName(
        "query clause",
        `${this.mark(e.ctx)}function${star}(ENV,sf){let V;${temps}return ${value};}`,
      ),
      isGenerator,
    };
  }

  /** Evaluates an expression list with Lua multi-value tail expansion. */
  protected exprList(
    es: LuaExpression[],
    scope: Scope,
    fs: FnState,
    prefix: string[] = [],
  ): string {
    if (es.length === 0) return `[${prefix.join(",")}]`;
    const last = es[es.length - 1];
    const heads = [
      ...prefix,
      ...es.slice(0, -1).map((e) => this.ex(e, scope, fs)),
    ];
    if (isMultiCapable(last)) {
      return `rt.appendMulti([${heads.join(",")}],${this.exRaw(last, scope, fs)})`;
    }
    return `[${[...heads, this.ex(last, scope, fs)].join(",")}]`;
  }

  /** Single-valued expression (no LuaMultiRes, no Promise). */
  ex(e: LuaExpression, scope: Scope, fs: FnState): string {
    switch (e.type) {
      case "PropertyAccess":
      case "TableAccess":
      case "Binary":
      case "Unary":
        return this.mark(e.ctx) + this.exInner(e, scope, fs);
    }
    return this.exInner(e, scope, fs);
  }

  private exInner(e: LuaExpression, scope: Scope, fs: FnState): string {
    switch (e.type) {
      case "Nil":
        return "null";
      case "Boolean":
        return e.value ? "true" : "false";
      case "String":
        return JSON.stringify(e.value);
      case "Number":
        return this.numberLit(e.value, e.numericType);
      case "Variable":
        if (e.name === "...") return `R(${this.exRaw(e, scope, fs)})`;
        return this.varRead(e.name, scope, fs);
      case "Parenthesized":
        return this.ex(e.expression, scope, fs);
      case "FunctionCall":
        return `R(${this.callRaw(e, scope, fs)})`;
      case "PropertyAccess":
        if (this.isGlobalRead(e.object, scope, fs)) {
          // `string.format`, `table.insert`, …: one helper, one await
          return this.aw1(
            `$G(ENV,${JSON.stringify(e.object.name)},${JSON.stringify(e.property)},${this.indexK(e)},sf)`,
          );
        }
        return this.aw1(
          `I(${this.ex(e.object, scope, fs)},${JSON.stringify(e.property)},${this.indexK(e)},ENV,sf${this.localNameArg(e.object, scope)})`,
        );
      case "TableAccess":
        return this.aw1(
          `I(${this.ex(e.object, scope, fs)},${this.ex(e.key, scope, fs)},${this.indexK(e)},ENV,sf${this.localNameArg(e.object, scope)})`,
        );
      case "Binary":
        return this.binary(e, scope, fs);
      case "Unary":
        return this.unary(e, scope, fs);
      case "TableConstructor":
        return this.table(e, scope, fs);
      case "FunctionDefinition":
        return this.fnValue(e.body, scope);
      case "Memo":
        // Row-invariant part of a `where` (see query_memo.ts): evaluated once
        // per query run, the result kept in the node's own cell.
        return `R(${this.awBare(`rt.memo(${this.pool.k(e)},${this.bridge(scope, fs)},sf)`)})`;
      case "Query":
        return this.query(e, scope, fs);
      default:
        // FilteredCall and AggregateCall only mean something inside an
        // aggregate, which the query engine evaluates; anywhere else they
        // are an error, as in the interpreter
        return `rt.raise(${JSON.stringify(`Unknown expression type ${e.type}`)},${this.pool.k(e.ctx)},sf)`;
    }
  }

  /**
   * `query[[…]]`: evaluate the `from` sources and the `limit`/`offset` values
   * here, in the interpreter's order, then build and run the query with the
   * shared helpers (query_build.ts). Per-row clauses stay expressions for the
   * query engine; they see our locals through the bridge env.
   */
  private query(
    q: LuaQueryExpression,
    scope: Scope,
    fs: FnState,
    lengthOnly = false,
  ): string {
    const from = queryFrom(q);
    if (from.kind === "error") {
      // Raised when the query runs
      return `rt.raise(${JSON.stringify(from.message)},${this.pool.k(from.ctx)},sf)`;
    }
    const qk = this.pool.k(q);
    const parts: string[] = [];
    if (from.kind === "cross") {
      // Sources are checked in order, but only materialized once the query
      // is built, so runCrossJoin can push the join down instead
      const a = this.temp(fs);
      const ctxK = this.pool.k(from.ctx);
      parts.push(`${a}=[]`);
      for (const src of from.sources) {
        parts.push(
          `${a}.push(rt.crossJoinSource(${JSON.stringify(src.name)},${this.ex(src.expression, scope, fs)},${ctxK},sf))`,
        );
      }
      const limits = queryLimitExpressions(q).map((l) => this.ex(l, scope, fs));
      parts.push(
        `R(${this.awBare(`rt.runCrossJoin(${this.pool.k(from.sources.map((s) => s.name))},${a},${ctxK},rt.buildQuery(${qk},undefined,[${limits.join(",")}]),${this.bridge(scope, fs)},sf)`)})`,
      );
      return `(${parts.join(",")})`;
    }
    const c = this.temp(fs);
    parts.push(
      `${c}=rt.queryCollection(${qk},${this.ex(from.expression, scope, fs)},sf)`,
    );
    const limits = queryLimitExpressions(q).map((l) => this.ex(l, scope, fs));
    parts.push(
      `R(${this.awBare(`rt.runQuery(${c},${this.pool.k(queryBoundNames(from))},rt.buildQuery(${qk},${JSON.stringify(from.objectVariable) ?? "undefined"},[${limits.join(",")}]),${this.bridge(scope, fs)},sf${lengthOnly ? ",true" : ""})`)})`,
    );
    return `(${parts.join(",")})`;
  }

  /**
   * Raw result: may be a LuaMultiRes (calls, `...`). A call's code is a bare
   * await (awBare), so callers use it whole: as an argument, assignment
   * value, `return` value or statement.
   */
  exRaw(e: LuaExpression, scope: Scope, fs: FnState): string {
    if (e.type === "FunctionCall") return this.callRaw(e, scope, fs);
    if (e.type === "Variable" && e.name === "...") {
      if (fs.hasVarargs) return "new MR(VA)";
      return this.varRead("...", scope, fs);
    }
    return this.ex(e, scope, fs);
  }

  private bridge(scope: Scope, fs: FnState): string {
    const seen = new Set<string>();
    const entries: string[] = [];
    for (let s: Scope | undefined = scope; s; s = s.parent) {
      for (const [name, v] of s.vars) {
        if (seen.has(name)) continue;
        seen.add(name);
        const setter = v.isConst
          ? `()=>{throw rt.constAssignError(${JSON.stringify(name)},{},sf);}`
          : `($v)=>{${v.js}=$v;}`;
        entries.push(`[${JSON.stringify(name)},()=>${v.js},${setter}]`);
      }
    }
    if (!fs.isChunk && !seen.has("_CTX")) {
      entries.push(`["_CTX",()=>sf.threadLocal,()=>{}]`);
    }
    if (fs.hasVarargs) entries.push(`["...",()=>new MR(VA),()=>{}]`);
    if (entries.length === 0) return "ENV";
    return `rt.bridge(ENV,[${entries.join(",")}])`;
  }

  private numberLit(value: number, numericType: NumericType): string {
    if (value === 0) {
      return numericType === "float"
        ? this.pool.k(makeLuaZero(0, "float"))
        : "0";
    }
    if (numericType === "float" && Number.isInteger(value)) {
      return this.pool.k(makeLuaFloat(value));
    }
    if (!Number.isFinite(value)) return this.pool.k(value);
    // Negative values keep their parentheses (no `a- -1` → `a--1`)
    return value < 0 ? `(${value})` : `${value}`;
  }

  /** Does `e` read a global (through $g, see varRead)? */
  private isGlobalRead(
    e: LuaExpression,
    scope: Scope,
    fs: FnState,
  ): e is Extract<LuaExpression, { type: "Variable" }> {
    return (
      e.type === "Variable" &&
      e.name !== "..." &&
      !scope.lookup(e.name) &&
      !(e.name === "_CTX" && !fs.isChunk)
    );
  }

  protected varRead(name: string, scope: Scope, fs: FnState): string {
    const v = scope.lookup(name);
    if (v) return v.js;
    if (name === "_CTX" && !fs.isChunk) return "sf.threadLocal";
    return this.aw1(`$g(ENV,${JSON.stringify(name)},sf)`);
  }

  /**
   * `,"name"` when `e` is a local variable (error messages name it as a
   * local), else nothing: the runtime's `localName` argument is optional.
   */
  private localNameArg(e: LuaExpression, scope: Scope): string {
    if (e.type === "Variable" && scope.lookup(e.name)) {
      return `,${JSON.stringify(e.name)}`;
    }
    return "";
  }

  protected callRaw(
    fc: LuaFunctionCallExpression,
    scope: Scope,
    fs: FnState,
  ): string {
    return this.mark(fc.ctx) + this.callRawInner(fc, scope, fs);
  }

  private callRawInner(
    fc: LuaFunctionCallExpression,
    scope: Scope,
    fs: FnState,
  ): string {
    if (fc.orderBy && fc.orderBy.length > 0) {
      // Only aggregate calls take `order by`; the query engine evaluates those
      return `rt.raise(${JSON.stringify("'order by' is not allowed in non-aggregate function calls")},${this.pool.k(fc.ctx)},sf)`;
    }
    const ctx = this.pool.k(fc.ctx);
    const fcK = this.pool.shapeK(
      fc.ctx,
      fc.name ? SITE_METHOD : SITE_CALL,
      () => callShape(fc),
    );
    // A nil callee errors before the arguments are evaluated (`??` runs
    // $n/nilMethod, which throw, before the argument list)
    if (!fc.name) {
      const localName = this.localNameArg(fc.prefix, scope);
      return this.awBare(
        `C(${this.ex(fc.prefix, scope, fs)}??$n(${fcK},ENV,sf${localName}),${this.exprList(fc.args, scope, fs)},${ctx},sf)`,
      );
    }
    const o = this.temp(fs);
    const m = this.temp(fs);
    const name = JSON.stringify(fc.name);
    const localName = this.localNameArg(fc.prefix, scope);
    const args = this.exprList(fc.args, scope, fs, [o]);
    return `(${o}=${this.ex(fc.prefix, scope, fs)},${m}=${this.aw(`rt.method(${o},${name},${fcK},ENV,sf${localName})`)},${this.awBare(`C(${m}??rt.nilMethod(${o},${name},${ctx},sf),${args},${ctx},sf)`)})`;
  }

  private binary(
    e: Extract<LuaExpression, { type: "Binary" }>,
    scope: Scope,
    fs: FnState,
  ): string {
    const op = e.operator;
    if (op === "and" || op === "or") {
      const t = this.temp(fs);
      const l = this.ex(e.left, scope, fs);
      const r = this.ex(e.right, scope, fs);
      return op === "and"
        ? `(T(${t}=${l})?${r}:${t})`
        : `(T(${t}=${l})?${t}:${r})`;
    }
    if (op === "==" || op === "~=" || op === "!=") {
      const other = isNilLiteral(e.right)
        ? e.left
        : isNilLiteral(e.left)
          ? e.right
          : undefined;
      if (other) {
        const t = this.temp(fs);
        return `(${t}=${this.ex(other, scope, fs)},${nilCompare(op, t)})`;
      }
    }
    const a = this.temp(fs);
    const b = this.temp(fs);
    const isArith = ["+", "-", "*", "/", "//", "%", "^"].includes(op);
    const lt = isArith ? literalType(e.left) : undefined;
    const rtp = isArith ? literalType(e.right) : undefined;
    const slow = this.aw1(
      `$o(${JSON.stringify(op)},${a},${b},${JSON.stringify(lt)},${JSON.stringify(rtp)},${this.pool.k(e.ctx)},sf)`,
    );
    const pre = `${a}=${this.ex(e.left, scope, fs)},${b}=${this.ex(e.right, scope, fs)}`;
    const fast = binaryFastPath(
      op,
      a,
      b,
      lt === "float" || rtp === "float",
      () => this.temp(fs),
    );
    return fast ? `(${pre},${fast}:${slow})` : `(${pre},${slow})`;
  }

  private unary(
    e: Extract<LuaExpression, { type: "Unary" }>,
    scope: Scope,
    fs: FnState,
  ): string {
    if (e.operator === "-" && e.argument.type === "Number") {
      const num = e.argument;
      if (num.value === 0) {
        return num.numericType === "int"
          ? "0"
          : this.pool.k(makeLuaZero(-0, "float"));
      }
      return this.numberLit(-num.value, num.numericType);
    }
    if (e.operator === "#") {
      const arg = unwrapParens(e.argument);
      if (
        arg.type === "Query" &&
        queryFrom(arg).kind === "single" &&
        arg.clauses.every((c) => c.type === "From" || c.type === "Where")
      ) {
        return this.query(arg, scope, fs, true);
      }
    }
    const arg = this.ex(e.argument, scope, fs);
    if (e.operator === "not") return `!T(${arg})`;
    if (e.operator === "#") {
      const t = this.temp(fs);
      return `(${t}=${arg},typeof ${t}==="string"?${t}.length:${t} instanceof LuaTable&&${t}.metatable===null?${t}.length:${this.aw1(`rt.luaUnaryApply(${this.unaryArgs(e)},${t},sf)`)})`;
    }
    if (e.operator === "-") {
      const t = this.temp(fs);
      return `(${t}=${arg},${unaryMinusFastPath(t)}:${this.aw1(`rt.luaUnaryApply(${this.unaryArgs(e)},${t},sf)`)})`;
    }
    return this.aw1(`rt.luaUnaryApply(${this.unaryArgs(e)},${arg},sf)`);
  }

  private table(
    e: Extract<LuaExpression, { type: "TableConstructor" }>,
    scope: Scope,
    fs: FnState,
  ): string {
    // Leading single-value positional fields become the array part as one
    // exact-size JS array (growing one by one would allocate 17 slots)
    let lead = 0;
    while (lead < e.fields.length) {
      const f = e.fields[lead];
      if (f.type !== "ExpressionField" || isMultiCapable(f.value)) break;
      lead++;
    }
    const init =
      lead === 0
        ? "new $T()"
        : `new $T([${e.fields
            .slice(0, lead)
            .map((f) => this.ex(f.value, scope, fs))
            .join(",")}])`;
    if (lead === e.fields.length) return init;
    const t = this.temp(fs);
    const parts: string[] = [`${t}=${init}`];
    // Array indices are static until a call/`...` field spreads (the
    // interpreter spreads multi-results from *any* position).
    let staticIdx = lead + 1;
    let dyn: string | undefined;
    for (const f of e.fields.slice(lead)) {
      switch (f.type) {
        case "PropField":
          // A new table has no metatable and the key is a string: the
          // checks in `set` can't fail
          parts.push(
            `${t}.rawSet(${JSON.stringify(f.key)},${this.ex(f.value, scope, fs)})`,
          );
          break;
        case "DynamicField":
          parts.push(
            `$s(${t},${this.ex(f.key, scope, fs)},${this.ex(f.value, scope, fs)},sf)`,
          );
          break;
        case "ExpressionField":
          if (isMultiCapable(f.value)) {
            if (!dyn) {
              dyn = this.temp(fs);
              parts.push(`${dyn}=${staticIdx}`);
            }
            parts.push(
              `${dyn}=rt.tappend(${t},${dyn},${this.exRaw(f.value, scope, fs)})`,
            );
          } else if (dyn) {
            parts.push(
              `${t}.rawSetArrayIndex(${dyn}++,${this.ex(f.value, scope, fs)})`,
            );
          } else {
            parts.push(
              `${t}.rawSetArrayIndex(${staticIdx++},${this.ex(f.value, scope, fs)})`,
            );
          }
          break;
      }
    }
    parts.push(t);
    return `(${parts.join(",")})`;
  }

  protected fnValue(
    body: LuaFunctionBody,
    scope: Scope,
    name?: string,
  ): string {
    const nameArg = name ? `,${JSON.stringify(name)}` : "";
    const src = this.compileFunctionBody(body, scope, false, name);
    return `$m(${this.pool.signatureK(body)},ENV,${src}${nameArg})`;
  }
}
