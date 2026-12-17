import type { Expr, Stmt, Prog } from "./lua_gen.ts";
// Shrinking

/** Every program one simplification away from `p`, simplest first. */
function* candidates(p: Prog): Generator<Prog> {
  // Drop a whole section
  for (let i = 0; i < p.sections.length; i++) {
    yield { sections: p.sections.filter((_, j) => j !== i) };
  }
  // Then edits inside sections
  for (let i = 0; i < p.sections.length; i++) {
    for (const sec of blockVariants(p.sections[i])) {
      yield { sections: p.sections.map((s, j) => (j === i ? sec : s)) };
    }
  }
}

function* blockVariants(b: Stmt[]): Generator<Stmt[]> {
  for (let i = 0; i < b.length; i++) {
    // Keep returns: a function must keep returning at least one value
    if (b[i].k === "return") continue;
    yield [...b.slice(0, i), ...b.slice(i + 1)];
  }
  for (let i = 0; i < b.length; i++) {
    for (const s of stmtVariants(b[i])) {
      yield [...b.slice(0, i), ...s, ...b.slice(i + 1)];
    }
  }
}

/** Replacements for a statement (a list: a block may be inlined). */
function* stmtVariants(s: Stmt): Generator<Stmt[]> {
  const withBlock = (key: string) =>
    function* (): Generator<Stmt[]> {
      const body = (s as any)[key] as Stmt[];
      for (const v of blockVariants(body)) yield [{ ...s, [key]: v } as Stmt];
    };
  switch (s.k) {
    case "if":
      yield s.then;
      if (s.else) {
        yield s.else;
        yield [{ ...s, else: undefined }];
      }
      yield* withBlock("then")();
      if (s.else) yield* withBlock("else")();
      for (const c of exprVariants(s.cond)) yield [{ ...s, cond: c }];
      return;
    case "do":
      yield* withBlock("body")();
      return;
    case "while":
    case "repeat":
    case "fornum":
    case "forin":
      yield* withBlock("body")();
      return;
    case "pprint":
      yield* withBlock("body")();
      return;
    case "localfn":
      for (const v of blockVariants(s.fn.body)) {
        yield [{ ...s, fn: { ...s.fn, body: v } }];
      }
      return;
    case "print":
      for (let i = 0; i < s.args.length; i++) {
        if (s.args.length > 1)
          yield [{ ...s, args: s.args.filter((_, j) => j !== i) }];
        for (const e of exprVariants(s.args[i])) {
          yield [{ ...s, args: s.args.map((a, j) => (j === i ? e : a)) }];
        }
      }
      return;
    case "local":
    case "return":
    case "assign":
      for (let i = 0; i < s.vals.length; i++) {
        for (const e of exprVariants(s.vals[i])) {
          yield [
            { ...s, vals: s.vals.map((a, j) => (j === i ? e : a)) } as Stmt,
          ];
        }
      }
      return;
    default:
      return;
  }
}

/** Simpler expressions: `nil`, a sub-expression, or one with a simpler part. */
function* exprVariants(e: Expr): Generator<Expr> {
  if (e.k === "lit" && e.src === "nil") return;
  if (e.k !== "lit" && e.k !== "var") yield { k: "lit", src: "1" };
  const kids = children(e);
  for (const c of kids) yield c;
  for (let i = 0; i < kids.length; i++) {
    for (const v of exprVariants(kids[i])) yield replaceChild(e, i, v);
  }
}

function children(e: Expr): Expr[] {
  switch (e.k) {
    case "bin":
      return [e.a, e.b];
    case "un":
    case "paren":
      return [e.a];
    case "call":
      return e.args;
    case "mcall":
      return [e.obj, ...e.args];
    case "index":
      return [e.t, e.key];
    case "table":
      return e.items.flatMap((it) => (it.key ? [it.key, it.val] : [it.val]));
    default:
      return [];
  }
}

function replaceChild(e: Expr, i: number, v: Expr): Expr {
  switch (e.k) {
    case "bin":
      return i === 0 ? { ...e, a: v } : { ...e, b: v };
    case "un":
    case "paren":
      return { ...e, a: v };
    case "call":
      return { ...e, args: e.args.map((a, j) => (j === i ? v : a)) };
    case "mcall":
      return i === 0
        ? { ...e, obj: v }
        : { ...e, args: e.args.map((a, j) => (j === i - 1 ? v : a)) };
    case "index":
      return i === 0 ? { ...e, t: v } : { ...e, key: v };
    case "table": {
      let n = 0;
      return {
        ...e,
        items: e.items.map((it) => {
          const key = it.key ? (n++ === i ? v : it.key) : undefined;
          const val = n++ === i ? v : it.val;
          return key ? { key, val } : { val };
        }),
      };
    }
    default:
      return e;
  }
}

/**
 * Greedily simplifies `p` while `fails` still holds, up to `budget` checks.
 * Each accepted step restarts from the simplest candidates.
 */
export async function shrink(
  p: Prog,
  fails: (p: Prog) => Promise<boolean>,
  budget = 2000,
): Promise<Prog> {
  let cur = p;
  let checks = 0;
  let progress = true;
  while (progress && checks < budget) {
    progress = false;
    for (const c of candidates(cur)) {
      if (++checks > budget) break;
      if (await fails(c)) {
        cur = c;
        progress = true;
        break;
      }
    }
  }
  return cur;
}
