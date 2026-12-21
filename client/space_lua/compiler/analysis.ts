// Intra-function binding analysis keyed by AST declaration node (immune to shadowing).
import type {
  LuaBlock,
  LuaExpression,
  LuaFunctionBody,
  LuaStatement,
} from "../ast.ts";
import { isMultiCapable, isPlainIntLit } from "./codegen_util.ts";

export type FunctionAnalysis = {
  /** LocalFunction statements whose binding is never reassigned in its scope. */
  immutableFns: Set<object>;
  /** Local name descriptors and For statements whose value is always a plain int. */
  knownInts: Set<object>;
  /** Local, For, and LocalFunction declaration nodes never mutated by a closure or query. */
  safeOrderBindings: Set<object>;
  /** Top-level parameter names never mutated by a closure or query. */
  safeOrderParams: Set<string>;
  /** Local name descriptors guaranteed to hold a fresh table with no metatable. */
  plainTables: Set<object>;
};

type Binding = {
  kind: "localFn" | "local" | "for" | "other";
  node: object;
  isCandidateInt: boolean;
  isPlainTable: boolean;
  reassigned: boolean;
  mutatedByClosure: boolean;
  escaped: boolean;
  returned: boolean;
  capturedByClosure: boolean;
};

type IntAssign = {
  binding: Binding;
  expr: LuaExpression | undefined;
};

function isUnwrappedIntLit(e: LuaExpression | undefined): boolean {
  if (!e) return false;
  while (e.type === "Parenthesized") e = e.expression;
  if (isPlainIntLit(e)) return true;
  if (e.type === "Unary" && e.operator === "-") {
    return isPlainIntLit(e.argument);
  }
  return false;
}

export function analyzeFunction(body: LuaFunctionBody): FunctionAnalysis {
  const bindings: Binding[] = [];
  const intAssigns: IntAssign[] = [];
  const varBindings = new Map<LuaExpression, Binding>();
  const scopes: Map<string, Binding>[] = [];

  const lookup = (name: string): Binding | undefined => {
    for (let i = scopes.length - 1; i >= 0; i--) {
      const b = scopes[i].get(name);
      if (b) return b;
    }
    return undefined;
  };

  const declare = (
    name: string,
    kind: Binding["kind"],
    node: object,
    isCandidateInt = false,
    isPlainTable = false,
  ): Binding => {
    const b: Binding = {
      kind,
      node,
      isCandidateInt,
      isPlainTable,
      reassigned: false,
      mutatedByClosure: false,
      escaped: false,
      returned: false,
      capturedByClosure: false,
    };
    bindings.push(b);
    scopes[scopes.length - 1].set(name, b);
    return b;
  };

  const taintVisibleForQuery = () => {
    for (const s of scopes) {
      for (const b of s.values()) {
        b.reassigned = true;
        b.isCandidateInt = false;
        b.mutatedByClosure = true;
        b.escaped = true;
      }
    }
  };

  const walkExpr = (
    e: LuaExpression | undefined,
    inClosure: boolean,
    safeTableUse = false,
  ) => {
    if (!e) return;
    switch (e.type) {
      case "Variable": {
        const b = lookup(e.name);
        if (b) {
          varBindings.set(e, b);
          if (inClosure) b.capturedByClosure = true;
          if (!safeTableUse) b.escaped = true;
        }
        return;
      }
      case "Parenthesized":
        walkExpr(e.expression, inClosure, safeTableUse);
        return;
      case "Unary":
        walkExpr(e.argument, inClosure, e.operator === "#");
        return;
      case "Binary":
        walkExpr(e.left, inClosure, false);
        walkExpr(e.right, inClosure, false);
        return;
      case "PropertyAccess":
        walkExpr(e.object, inClosure, true);
        return;
      case "TableAccess":
        walkExpr(e.object, inClosure, true);
        walkExpr(e.key, inClosure, false);
        return;
      case "FunctionCall":
        walkExpr(e.prefix, inClosure, false);
        for (const a of e.args) walkExpr(a, inClosure, false);
        return;
      case "TableConstructor":
        for (const f of e.fields) {
          if (f.type === "PropField" || f.type === "ExpressionField") {
            walkExpr(f.value, inClosure);
          } else if (f.type === "DynamicField") {
            walkExpr(f.key, inClosure);
            walkExpr(f.value, inClosure);
          }
        }
        return;
      case "FunctionDefinition":
        walkFn(e.body, true);
        return;
      case "Memo":
        walkExpr(e.expression, inClosure);
        return;
      case "Query":
        taintVisibleForQuery();
        return;
    }
  };

  const safeOrderParams = new Set<string>();
  const walkFn = (fn: LuaFunctionBody, inClosure: boolean) => {
    const scope = new Map<string, Binding>();
    scopes.push(scope);
    const paramBindings: [string, Binding][] = [];
    for (const p of fn.parameters) {
      if (p !== "...") {
        const b = declare(p, "other", fn);
        if (fn === body) paramBindings.push([p, b]);
      }
    }
    walkBlock(fn.block, inClosure, false);
    scopes.pop();
    if (fn === body) {
      for (const [p, b] of paramBindings) {
        if (!b.mutatedByClosure) safeOrderParams.add(p);
      }
    }
  };

  const walkBlock = (block: LuaBlock, inClosure: boolean, pushScope = true) => {
    if (pushScope) scopes.push(new Map());
    for (const s of block.statements) {
      walkStmt(s, inClosure);
    }
    if (pushScope) scopes.pop();
  };

  // A local returned as is leaves the function but isn't used here: it
  // stays a plain table unless a closure can also reach it
  const walkReturned = (e: LuaExpression, inClosure: boolean) => {
    let u = e;
    while (u.type === "Parenthesized") u = u.expression;
    const b =
      !inClosure && u.type === "Variable" && u.name !== "..."
        ? lookup(u.name)
        : undefined;
    if (!b) {
      walkExpr(e, inClosure, false);
      return;
    }
    varBindings.set(u, b);
    b.returned = true;
  };

  const walkStmt = (s: LuaStatement, inClosure: boolean) => {
    switch (s.type) {
      case "Block":
        walkBlock(s, inClosure);
        return;
      case "FunctionCallStatement":
        walkExpr(s.call, inClosure);
        return;
      case "Local": {
        const exprs = s.expressions ?? [];
        for (const e of exprs) walkExpr(e, inClosure);
        const spreadFrom =
          exprs.length > 0 &&
          s.names.length > exprs.length &&
          isMultiCapable(exprs[exprs.length - 1])
            ? exprs.length - 1
            : -1;
        s.names.forEach((n, i) => {
          const isConst = !!n.attributes?.includes("const" as any);
          const isClose = !!n.attributes?.includes("close" as any);
          const canInt =
            !isClose &&
            !isConst &&
            i < exprs.length &&
            i !== spreadFrom &&
            isUnwrappedIntLit(exprs[i]);
          const isPlainTable =
            !isClose &&
            i < exprs.length &&
            i !== spreadFrom &&
            exprs[i].type === "TableConstructor";
          declare(n.name, "local", n, canInt, isPlainTable);
        });
        return;
      }
      case "LocalFunction": {
        declare(s.name, "localFn", s, false);
        walkFn(s.body, true);
        return;
      }
      case "Function": {
        if (s.name.propNames.length === 1 && !s.name.colonName) {
          const b = lookup(s.name.propNames[0]);
          if (b) {
            b.reassigned = true;
            b.isCandidateInt = false;
            if (inClosure) b.mutatedByClosure = true;
          }
        }
        walkFn(s.body, true);
        return;
      }
      case "Assignment": {
        for (const e of s.expressions) walkExpr(e, inClosure);
        for (const lv of s.variables) {
          if (lv.type === "PropertyAccess")
            walkExpr(lv.object, inClosure, true);
          else if (lv.type === "TableAccess") {
            walkExpr(lv.object, inClosure, true);
            walkExpr(lv.key, inClosure, false);
          }
        }
        const multiTail =
          s.expressions.length > 0 &&
          s.variables.length > s.expressions.length &&
          isMultiCapable(s.expressions[s.expressions.length - 1]);
        s.variables.forEach((lv, i) => {
          if (lv.type !== "Variable") return;
          const b = lookup(lv.name);
          if (!b) return;
          b.reassigned = true;
          if (inClosure) {
            b.mutatedByClosure = true;
            b.isCandidateInt = false;
            return;
          }
          if (b.isCandidateInt) {
            if (multiTail && i >= s.expressions.length - 1) {
              b.isCandidateInt = false;
            } else {
              intAssigns.push({ binding: b, expr: s.expressions[i] });
            }
          }
        });
        return;
      }
      case "Return":
        for (const e of s.expressions) walkReturned(e, inClosure);
        return;
      case "If":
        for (const c of s.conditions) {
          walkExpr(c.condition, inClosure);
          walkBlock(c.block, inClosure);
        }
        if (s.elseBlock) walkBlock(s.elseBlock, inClosure);
        return;
      case "While":
        walkExpr(s.condition, inClosure);
        walkBlock(s.block, inClosure);
        return;
      case "Repeat":
        scopes.push(new Map());
        walkBlock(s.block, inClosure, false);
        walkExpr(s.condition, inClosure);
        scopes.pop();
        return;
      case "For": {
        walkExpr(s.start, inClosure);
        walkExpr(s.end, inClosure);
        if (s.step) walkExpr(s.step, inClosure);
        scopes.push(new Map());
        const canInt =
          isPlainIntLit(s.start) &&
          (s.step === undefined || isPlainIntLit(s.step));
        declare(s.name, "for", s, canInt);
        walkBlock(s.block, inClosure, false);
        scopes.pop();
        return;
      }
      case "ForIn":
        for (const e of s.expressions) walkExpr(e, inClosure);
        scopes.push(new Map());
        for (const n of s.names) declare(n, "other", s);
        walkBlock(s.block, inClosure, false);
        scopes.pop();
        return;
    }
  };

  walkFn(body, false);

  const immutableFns = new Set<object>();
  const knownInts = new Set<object>();
  const safeOrderBindings = new Set<object>();
  const plainTables = new Set<object>();
  for (const b of bindings) {
    if (b.kind === "localFn" && !b.reassigned) immutableFns.add(b.node);
    if (b.isCandidateInt && !b.mutatedByClosure) knownInts.add(b.node);
    if (
      (b.kind === "local" || b.kind === "for" || b.kind === "localFn") &&
      !b.mutatedByClosure
    ) {
      safeOrderBindings.add(b.node);
    }
    if (
      b.isPlainTable &&
      !b.reassigned &&
      !b.escaped &&
      !(b.returned && b.capturedByClosure)
    ) {
      plainTables.add(b.node);
    }
  }

  const isIntExpr = (e: LuaExpression): boolean => {
    while (e.type === "Parenthesized") e = e.expression;
    if (isPlainIntLit(e)) return true;
    if (e.type === "Variable") {
      const b = varBindings.get(e);
      return !!b && knownInts.has(b.node);
    }
    if (e.type === "Unary" && e.operator === "-") {
      return isIntExpr(e.argument);
    }
    if (
      e.type === "Binary" &&
      (e.operator === "+" || e.operator === "-" || e.operator === "*")
    ) {
      return isIntExpr(e.left) && isIntExpr(e.right);
    }
    return false;
  };

  let changed = true;
  while (changed) {
    changed = false;
    for (const a of intAssigns) {
      if (!knownInts.has(a.binding.node)) continue;
      if (!a.expr || !isIntExpr(a.expr)) {
        knownInts.delete(a.binding.node);
        changed = true;
      }
    }
  }

  return {
    immutableFns,
    knownInts,
    safeOrderBindings,
    safeOrderParams,
    plainTables,
  };
}
