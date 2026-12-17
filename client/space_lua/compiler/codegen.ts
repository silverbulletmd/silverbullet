import type {
  ASTCtx,
  LuaBlock,
  LuaExpression,
  LuaFunctionBody,
  LuaStatement,
} from "../ast.ts";
import { getBlockGotoMeta } from "../labels.ts";
import { astNumberKind } from "../operators.ts";
import {
  cannotBeFunction,
  FnState,
  type GotoBlock,
  isMultiCapable,
  Names,
  Scope,
  tempDecl,
  Unsupported,
  usesGotoStatement,
  withFnName,
} from "./codegen_util.ts";
import { ConstantPool } from "./constant_pool.ts";
import { ExpressionEmitter } from "./expression_emitter.ts";

export class Compiler extends ExpressionEmitter {
  private chunkScope: Scope | undefined;
  /** Enclosing blocks with labels, innermost last (current function only). */
  private gotoBlocks: GotoBlock[] = [];
  /** Does the current function contain a goto? Labels only matter then. */
  private fnHasGoto = false;
  private readonly envLocals: boolean;
  /**
   * `envLocals`: statement mode (`compileStatement`): top-level `local`s are
   * stored in the env passed in, as the interpreter does, so the next
   * statement run in the same env sees them (boot blocks, console input).
   * `sourceMaps`: emit the position markers source maps are built from.
   * `entry`: chunk entry mode (chunk_entry.ts). Positions of the chunk's own
   * `ref` go in a table of numbers instead of the constants (`Q[i]`), and
   * call and index shapes become sites rebuilt from the chunk's source when
   * an error needs them (`S[i]`, error_sites.ts); see `entryPrelude`.
   */
  constructor(
    options: {
      envLocals?: boolean;
      sourceMaps?: boolean;
      entry?: { ref: string | undefined };
    } = {},
  ) {
    super(new ConstantPool(options.entry), options.sourceMaps ?? false);
    this.envLocals = options.envLocals ?? false;
  }
  private names = new Names();

  /** JS name for a Lua local or label (see Names.ident). */
  private ident(base: string): string {
    return this.names.ident(base);
  }

  /** Returns JS source of a generator function `function*(sf, args) {...}`. */
  compileFunctionBody(
    body: LuaFunctionBody,
    parent: Scope | undefined,
    isChunk = false,
    name?: string,
  ): string {
    // Labels and gotos belong to one function: nested bodies start afresh
    const outerGotoBlocks = this.gotoBlocks;
    const outerHasGoto = this.fnHasGoto;
    this.gotoBlocks = [];
    this.fnHasGoto = usesGotoStatement(body.block);
    let labelError = "";
    if (this.fnHasGoto) {
      try {
        getBlockGotoMeta(body.block);
      } catch (e: any) {
        if (!(e && typeof e === "object" && "astCtx" in e)) throw e;
        // The interpreter reports this when the function starts running
        labelError = `throw new rt.LuaRuntimeError(${JSON.stringify(e.message)},sf.withCtx(${this.pool.k(e.astCtx)}));`;
      }
    }
    const params = body.parameters;
    const hasVarargs = params.length > 0 && params[params.length - 1] === "...";
    const fs = new FnState(isChunk, hasVarargs);
    const scope = new Scope(parent, fs);
    if (isChunk) this.chunkScope = scope;
    const head: string[] = [];
    const named = hasVarargs ? params.slice(0, -1) : params;
    for (let i = 0; i < named.length; i++) {
      const js = this.ident(named[i]);
      scope.vars.set(named[i], { js, isConst: false });
      head.push(`let ${js}=args[${i}]??null;`);
    }
    if (hasVarargs) {
      head.push(
        `const VA=args.length>${named.length}?args.slice(${named.length}):[];`,
      );
    }
    let bodySrc = labelError || this.block(body.block, scope, fs, false);
    // Running off the end returns no values (not one nil)
    const stmts = body.block.statements;
    if (!isChunk && stmts[stmts.length - 1]?.type !== "Return") {
      bodySrc += "return rt.NONE;";
    }
    this.gotoBlocks = outerGotoBlocks;
    this.fnHasGoto = outerHasGoto;
    const temps = tempDecl(fs);
    // Marked before `function*`: profilers report a function at its start
    const start = this.mark(body.ctx);
    return withFnName(
      name,
      `${start}function*(sf,args){let V,B;${temps}${head.join("")}${bodySrc}}`,
    );
  }

  private block(
    b: LuaBlock,
    parent: Scope,
    fs: FnState,
    newScope = true,
  ): string {
    const scope = newScope ? new Scope(parent, fs) : parent;
    // Live across the block's statements: taken before them
    const close = b.hasClose ? this.closeTemps(fs) : undefined;
    const code = this.statements(b, scope, fs);
    if (close) {
      return this.withClose(code, close, "");
    }
    return newScope ? `{${code}}` : code;
  }

  /**
   * A block's statements. In a function with gotos, a block with labels
   * becomes a state machine (see GotoBlock); its own locals are declared
   * before it, so a backward jump finds them initialized (the interpreter
   * likewise reuses the variable when a `local` runs again).
   */
  private statements(
    b: LuaBlock,
    scope: Scope,
    fs: FnState,
    tail = "",
  ): string {
    const dup = b.dupLabelError;
    if (dup && !this.fnHasGoto) {
      return `throw new rt.LuaRuntimeError(${JSON.stringify(`label '${dup.name}' already defined`)},sf.withCtx(${this.pool.k(dup.ctx)}));`;
    }
    const hasLabels =
      this.fnHasGoto && b.statements.some((st) => st.type === "Label");
    if (!hasLabels) {
      const out = b.statements.map((st) => this.stmt(st, scope, fs));
      if (tail) out.push(tail);
      return out.join("\n");
    }
    const gb: GotoBlock = {
      labels: new Map(),
      state: this.temp(fs),
      loop: this.ident("G"),
    };
    let n = 0;
    for (const st of b.statements) {
      if (st.type === "Label") gb.labels.set(st.name, ++n);
    }
    const outerHoist = scope.hoist;
    scope.hoist = [];
    this.gotoBlocks.push(gb);
    const out: string[] = ["case 0:"];
    n = 0;
    for (const st of b.statements) {
      out.push(st.type === "Label" ? `case ${++n}:` : this.stmt(st, scope, fs));
    }
    this.gotoBlocks.pop();
    const hoisted = scope.hoist;
    scope.hoist = outerHoist;
    const decl = hoisted.length ? `let ${hoisted.join(",")};` : "";
    return `${decl}${gb.state}=0;
${gb.loop}:for(;;){switch(${gb.state}){
${out.join("\n")}
}break;}${tail ? ` ${tail}` : ""}`;
  }

  /** Wraps code so `<close>` values marked inside are closed on any exit. */
  /** Temps for withClose, taken before the code it wraps is compiled. */
  private closeTemps(fs: FnState): [string, string] {
    return [this.temp(fs), this.temp(fs)];
  }

  private withClose(
    code: string,
    [mark, err]: [string, string],
    prologue: string,
  ): string {
    return `{${mark}=rt.closeMark(sf);${err}=rt.NO_ERROR;try{${prologue}${code}}catch($e){${err}=$e;throw $e}finally{if(P(V=rt.closeEnd(sf,${mark},${err})))yield V}}`;
  }

  /**
   * Budget check on a loop back-edge. The interpreter re-marks `awaited` in
   * every enclosing loop whose body awaited; the epoch comparison reproduces
   * that so time spent waiting is never billed as busy time.
   */
  private tick(ep: string): string {
    return `if(B){if(B.awaitEpoch!==${ep}){B.awaited=true;${ep}=B.awaitEpoch}if(--B.ticks<=0&&(V=rt.tick(B)))yield V}`;
  }

  private loopStart(ep: string): string {
    return `B=sf.threadState.budget;${ep}=B?.awaitEpoch;`;
  }

  private stmt(s: LuaStatement, scope: Scope, fs: FnState): string {
    const base = fs.nextTemp;
    const code = this.stmtInner(s, scope, fs);
    fs.nextTemp = base; // this statement's temps are dead now
    return code ? this.mark(s.ctx) + code : code;
  }

  private stmtInner(s: LuaStatement, scope: Scope, fs: FnState): string {
    switch (s.type) {
      case "Semicolon":
        return "";
      case "Label":
        // Only reached in a function without gotos (else statements()
        // turns labels into cases): nothing to do
        return "";
      case "Goto": {
        for (let i = this.gotoBlocks.length - 1; i >= 0; i--) {
          const gb = this.gotoBlocks[i];
          const target = gb.labels.get(s.name);
          if (target === undefined) continue;
          // A goto may loop: one budget tick, like the interpreter
          return `{B=sf.threadState.budget;if(B&&--B.ticks<=0&&(V=rt.tick(B)))yield V;${gb.state}=${target};continue ${gb.loop};}`;
        }
        // Validated at compile time (getBlockGotoMeta), so unreachable
        return `throw new rt.LuaRuntimeError(${JSON.stringify(`no visible label '${s.name}' for goto`)},sf.withCtx(${this.pool.k(s.ctx)}));`;
      }
      case "Block":
        return this.block(s, scope, fs);
      case "FunctionCallStatement":
        return `${this.callRaw(s.call, scope, fs)};`;
      case "Local":
        return this.local(s, scope, fs);
      case "LocalFunction": {
        if (this.envLocals && scope === this.chunkScope) {
          // Declared first, so the body finds itself through ENV
          const name = JSON.stringify(s.name);
          return `ENV.setLocal(${name},null);ENV.setLocal(${name},${this.fnValue(s.body, scope, s.name)});`;
        }
        const js = this.ident(s.name);
        scope.vars.set(s.name, { js, isConst: false });
        scope.hoist?.push(js);
        const decl = scope.hoist ? "" : "let ";
        return `${decl}${js}=null;${js}=${this.fnValue(s.body, scope, s.name)};`;
      }
      case "Function":
        return this.functionStmt(s, scope, fs);
      case "Assignment":
        return this.assignment(s, scope, fs);
      case "Return":
        return this.returnStmt(s, scope, fs);
      case "Break": {
        const label = fs.loopLabels[fs.loopLabels.length - 1];
        if (!label) {
          return `throw new rt.LuaRuntimeError("break outside loop",sf.withCtx(${this.pool.k(s.ctx)}));`;
        }
        return `break ${label};`;
      }
      case "If": {
        let code = "";
        s.conditions.forEach((c, i) => {
          code += `${i === 0 ? "if" : " else if"}(T(${this.ex(c.condition, scope, fs)}))${this.block(c.block, scope, fs)}`;
        });
        if (s.elseBlock) code += ` else ${this.block(s.elseBlock, scope, fs)}`;
        return code;
      }
      case "While": {
        const label = this.ident("L");
        const ep = this.temp(fs);
        fs.loopLabels.push(label);
        const body = this.block(s.block, scope, fs);
        fs.loopLabels.pop();
        return `${this.loopStart(ep)}${label}:while(true){${this.tick(ep)}if(!T(${this.ex(s.condition, scope, fs)}))break;${body}}`;
      }
      case "Repeat": {
        // The condition sees the body's locals (Lua 5.4 scoping).
        const label = this.ident("L");
        fs.loopLabels.push(label);
        const inner = new Scope(scope, fs);
        const ep = this.temp(fs);
        const close = s.block.hasClose ? this.closeTemps(fs) : undefined;
        let cond = "";
        const stmts = this.statements(s.block, inner, fs);
        cond = `if(T(${this.ex(s.condition, inner, fs)}))break ${label};`;
        fs.loopLabels.pop();
        const body = close
          ? this.withClose(`${stmts}${cond}`, close, "")
          : `{${stmts}${cond}}`;
        return `${this.loopStart(ep)}${label}:while(true){${this.tick(ep)}${body}}`;
      }
      case "For":
        return this.numericFor(s, scope, fs);
      case "ForIn":
        return this.forIn(s, scope, fs);
    }
    throw new Unsupported(`statement ${(s as any).type}`);
  }

  private local(
    s: Extract<LuaStatement, { type: "Local" }>,
    scope: Scope,
    fs: FnState,
  ): string {
    const names = s.names;
    const exprs = s.expressions ?? [];
    const out: string[] = [];
    for (const n of names) {
      if (n.attributes?.includes("const" as any) && exprs.length === 0) {
        return `throw new rt.LuaRuntimeError(${JSON.stringify(`const variable '${n.name}' must be initialized`)},sf.withCtx(${this.pool.k(n.ctx)}));`;
      }
    }
    const inEnv = this.envLocals && scope === this.chunkScope;
    if (
      names.length === 1 &&
      exprs.length <= 1 &&
      !inEnv &&
      !names[0].attributes?.includes("close" as any)
    ) {
      return this.localSimple(names[0], exprs[0], scope);
    }
    // Evaluate initializers before the new names come into scope. A last
    // multi-value initializer short of names (`local a, b = f()`) spreads
    // over the rest; `<close>` values are marked as soon as they exist, so
    // a later failing initializer still closes them (interpreter order).
    const vals: string[] = names.map(() => this.temp(fs));
    const spreadFrom =
      exprs.length > 0 &&
      names.length > exprs.length &&
      isMultiCapable(exprs[exprs.length - 1])
        ? exprs.length - 1
        : -1;
    const isClose = (i: number) =>
      !!names[i].attributes?.includes("close" as any);
    const markedEarly = (i: number) => i < exprs.length && i !== spreadFrom;
    for (let i = 0; i < Math.min(exprs.length, names.length); i++) {
      if (i === spreadFrom) {
        const arr = this.temp(fs);
        out.push(`${arr}=rt.toArray(${this.exRaw(exprs[i], scope, fs)});`);
        for (let j = i; j < names.length; j++) {
          out.push(`${vals[j]}=${arr}[${j - i}]??null;`);
        }
        break;
      }
      out.push(`${vals[i]}=${this.ex(exprs[i], scope, fs)};`);
      if (isClose(i)) {
        out.push(
          `rt.luaMarkToBeClosed(sf,${vals[i]},${this.pool.k(names[i].ctx)});`,
        );
      }
    }
    if (spreadFrom < 0) {
      for (let i = exprs.length; i < names.length; i++) {
        out.push(`${vals[i]}=null;`);
      }
    }
    // Initializers beyond the names still run, for their side effects and
    // errors (Lua 5.4; the interpreter skipped them)
    for (let i = names.length; i < exprs.length; i++) {
      out.push(`${this.ex(exprs[i], scope, fs)};`);
    }
    // Bind: in statement mode a chunk-level local lives in ENV (console,
    // boot config), else it's a JS `let` (or hoisted, in a goto block)
    for (let i = 0; i < names.length; i++) {
      const n = names[i];
      const readOnly = isClose(i) || !!n.attributes?.includes("const" as any);
      let ref = vals[i];
      if (inEnv) {
        out.push(`${ref}??=null;`);
      } else {
        ref = this.ident(n.name);
        scope.vars.set(n.name, { js: ref, isConst: readOnly });
        if (scope.hoist) {
          scope.hoist.push(ref);
          out.push(`${ref}=${vals[i]}??null;`);
        } else {
          out.push(`let ${ref}=${vals[i]}??null;`);
        }
      }
      const e = exprs[i];
      if (e && !cannotBeFunction(e)) {
        out.push(`$f(${ref},${JSON.stringify(n.name)});`);
      }
      if (inEnv) {
        out.push(
          `ENV.${readOnly ? "setLocalConst" : "setLocal"}(${JSON.stringify(n.name)},${ref});`,
        );
      }
      if (isClose(i) && !markedEarly(i)) {
        out.push(`rt.luaMarkToBeClosed(sf,${ref},${this.pool.k(n.ctx)});`);
      }
    }
    return out.join("\n");
  }

  /**
   * `local x = e` (or `local x`) without `<close>`: bound directly, no temp.
   * `e` is compiled before `x` comes into scope, and JS names are unique, so
   * `local x = x` still reads the outer `x`.
   */
  private localSimple(
    n: Extract<LuaStatement, { type: "Local" }>["names"][number],
    e: LuaExpression | undefined,
    scope: Scope,
  ): string {
    const fs = scope.fn;
    const val = e ? this.ex(e, scope, fs) : "null";
    // Values that are never undefined need no `?? null`
    const known =
      !e ||
      e.type === "Nil" ||
      e.type === "Boolean" ||
      e.type === "Number" ||
      e.type === "String" ||
      e.type === "TableConstructor" ||
      e.type === "FunctionDefinition";
    const ref = this.ident(n.name);
    const isConst = !!n.attributes?.includes("const" as any);
    scope.vars.set(n.name, { js: ref, isConst });
    let decl = "let ";
    if (scope.hoist) {
      scope.hoist.push(ref);
      decl = "";
    }
    const name =
      e && !cannotBeFunction(e) ? `$f(${ref},${JSON.stringify(n.name)});` : "";
    return `${decl}${ref}=${val}${known ? "" : "??null"};${name}`;
  }

  private functionStmt(
    s: Extract<LuaStatement, { type: "Function" }>,
    scope: Scope,
    fs: FnState,
  ): string {
    let body = s.body;
    let propNames = s.name.propNames;
    if (s.name.colonName) {
      body = { ...s.body, parameters: ["self", ...s.body.parameters] };
      propNames = [...propNames, s.name.colonName];
    }
    const fnName = propNames.join(".");
    const fnVal = this.fnValue(body, scope, fnName);
    if (propNames.length === 1) {
      return this.assignVar(propNames[0], fnVal, scope, s.ctx);
    }
    const o = this.temp(fs);
    const displayName = s.name.colonName
      ? `${s.name.propNames.join(".")}:${s.name.colonName}`
      : s.name.propNames.join(".");
    const out = [`${o}=${this.varRead(propNames[0], scope, fs)};`];
    for (let i = 1; i < propNames.length; i++) {
      out.push(
        `if(!${o})rt.fnDefError(${JSON.stringify(displayName)},${JSON.stringify(propNames.slice(0, i).join("."))},${o},${this.pool.k(s.name.ctx)},sf);`,
      );
      if (i < propNames.length - 1)
        out.push(
          `${o}=${this.aw1(`${o}.get(${JSON.stringify(propNames[i])},sf)`)};`,
        );
    }
    const key = JSON.stringify(propNames[propNames.length - 1]);
    out.push(this.store(o, key, fnVal, s.ctx));
    return out.join("\n");
  }

  private store(
    object: string,
    key: string,
    value: string,
    ctx: ASTCtx,
  ): string {
    return (
      this.aw(`rt.assign(${object},${key},${value},${this.pool.k(ctx)},sf)`) +
      ";"
    );
  }

  private assignVar(
    name: string,
    value: string,
    scope: Scope,
    ctx: ASTCtx,
  ): string {
    const v = scope.lookup(name);
    if (v) {
      if (v.isConst) {
        return `throw rt.constAssignError(${JSON.stringify(name)},${this.pool.k(ctx)},sf);`;
      }
      return `${v.js}=${value};`;
    }
    return `ENV.set(${JSON.stringify(name)},${value},sf);`;
  }

  private assignment(
    s: Extract<LuaStatement, { type: "Assignment" }>,
    scope: Scope,
    fs: FnState,
  ): string {
    const out: string[] = [];
    const doc = s.documentation ? this.pool.k(s.documentation) : "undefined";
    // Values first, then the lvalue objects/keys, then the stores — the
    // interpreter's order.
    let valueOf: (i: number) => string;
    if (s.variables.length === 1 && s.expressions.length >= 1) {
      const v = this.temp(fs);
      out.push(`${v}=${this.ex(s.expressions[0], scope, fs)};`);
      for (let i = 1; i < s.expressions.length; i++) {
        out.push(`${this.exRaw(s.expressions[i], scope, fs)};`);
      }
      valueOf = () => v;
    } else {
      const arr = this.temp(fs);
      out.push(`${arr}=${this.exprList(s.expressions, scope, fs)};`);
      valueOf = (i) => `(${arr}[${i}]??null)`;
    }
    const targets: ({ name: string } | { o: string; key: string })[] = [];
    for (const lv of s.variables) {
      if (lv.type === "Variable") {
        targets.push({ name: lv.name });
      } else if (lv.type === "PropertyAccess") {
        const o = this.temp(fs);
        out.push(`${o}=${this.ex(lv.object, scope, fs)};`);
        targets.push({ o, key: JSON.stringify(lv.property) });
      } else {
        const o = this.temp(fs);
        const kk = this.temp(fs);
        out.push(`${o}=${this.ex(lv.object, scope, fs)};`);
        out.push(`${kk}=${this.ex(lv.key, scope, fs)};`);
        targets.push({ o, key: kk });
      }
    }
    targets.forEach((t, i) => {
      const val = valueOf(i);
      const e = s.expressions[i];
      const mayBeFn = !e || !cannotBeFunction(e) || s.variables.length > 1;
      if ("name" in t) {
        if (mayBeFn) {
          out.push(`$f(${val},${JSON.stringify(t.name)},${doc});`);
        }
        out.push(this.assignVar(t.name, val, scope, s.ctx));
      } else {
        if (mayBeFn) out.push(`$f(${val},${t.key},${doc});`);
        out.push(this.store(t.o, t.key, val, s.ctx));
      }
    });
    return out.join("\n");
  }

  private returnStmt(
    s: Extract<LuaStatement, { type: "Return" }>,
    scope: Scope,
    fs: FnState,
  ): string {
    const es = s.expressions;
    if (fs.isChunk) {
      return `return{ctrl:"return",values:${this.exprList(es, scope, fs)}};`;
    }
    if (es.length === 0) return "return rt.NONE;";
    if (es.length === 1) {
      if (isMultiCapable(es[0])) {
        return `return rt.retMulti(${this.exRaw(es[0], scope, fs)});`;
      }
      return `return ${this.ex(es[0], scope, fs)};`;
    }
    return `return rt.ret(${this.exprList(es, scope, fs)});`;
  }

  private numericFor(
    s: Extract<LuaStatement, { type: "For" }>,
    scope: Scope,
    fs: FnState,
  ): string {
    const st = this.temp(fs);
    const en = this.temp(fs);
    const sp = this.temp(fs);
    const i = this.temp(fs);
    const ep = this.temp(fs);
    const isFloat =
      astNumberKind(s.start) === "float" ||
      (s.step ? astNumberKind(s.step) === "float" : false);
    const label = this.ident("L");
    fs.loopLabels.push(label);
    const inner = new Scope(scope, fs);
    const js = this.ident(s.name);
    inner.vars.set(s.name, { js, isConst: false });
    const body = this.block(s.block, inner, fs);
    fs.loopLabels.pop();
    const stepLit =
      s.step === undefined
        ? 1
        : s.step.type === "Number"
          ? s.step.value
          : undefined;
    const cond =
      stepLit === undefined
        ? `(${sp}>0?${i}<=${en}:${i}>=${en})`
        : stepLit > 0
          ? `${i}<=${en}`
          : `${i}>=${en}`;
    return `${st}=rt.untagNumber(${this.ex(s.start, scope, fs)});
${en}=rt.untagNumber(${this.ex(s.end, scope, fs)});
${sp}=${s.step ? `rt.untagNumber(${this.ex(s.step, scope, fs)})` : "1"};if(${sp}===0)throw rt.forStepZero(${this.pool.k(s.ctx)},sf);
${this.loopStart(ep)}
${label}:for(${i}=${st};${cond};${i}+=${sp}){${this.tick(ep)}
let ${js}=${isFloat ? `rt.makeLuaFloat(${i})` : i};
${body}
}`;
  }

  private forIn(
    s: Extract<LuaStatement, { type: "ForIn" }>,
    scope: Scope,
    fs: FnState,
  ): string {
    const it = this.temp(fs);
    const f = this.temp(fs);
    const state = this.temp(fs);
    const control = this.temp(fs);
    const r = this.temp(fs);
    const ep = this.temp(fs);
    const close = this.closeTemps(fs);
    const ctx = this.pool.k(s.ctx);
    const label = this.ident("L");
    fs.loopLabels.push(label);
    const inner = new Scope(scope, fs);
    const decls = s.names.map((n, idx) => {
      const js = this.ident(n);
      inner.vars.set(n, { js, isConst: false });
      return `let ${js}=${r}[${idx}]??null;`;
    });
    const body = this.block(s.block, inner, fs);
    fs.loopLabels.pop();
    const loop = `${this.loopStart(ep)}
${label}:while(true){${this.tick(ep)}
${r}=rt.toArray(${this.aw(`C(${f},[${state},${control}],${ctx},sf)`)});if(${r}[0]===null||${r}[0]===undefined)break;
${control}=${r}[0];
${decls.join("\n")}
${body}
}`;
    const prologue = `if(${it}[3]!==null)rt.luaMarkToBeClosed(sf,${it}[3],${ctx});`;
    return `${it}=rt.forInIter(${this.exprList(s.expressions, scope, fs)},ENV,${ctx},sf);
${f}=${it}[0];${state}=${it}[1];${control}=${it}[2];
${this.withClose(loop, close, prologue)}`;
  }
}
