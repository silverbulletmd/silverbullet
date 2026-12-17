// Random Lua programs for differential testing against reference Lua 5.4
// (lua_fuzz_diff.test.ts). A program is a tree (so it can be shrunk) over the
// subset where Space Lua means to agree with Lua 5.4: integer/float
// arithmetic, strings, tables, control flow, closures, varargs, goto and
// metatables. It prints a trace of values through `P`; both implementations
// must print the same lines.
//
// Never generated: what Space Lua does not support (coroutines, _ENV, io,
// os processes and files, require, debug, utf8, ...; unsupportedUse in
// ref_lua.ts, checked on every program).
//
// Left out on purpose (known divergences; see the KNOWN list in
// ref_scripts_diff.test.ts):
// - integers outside ±2^53 (Space Lua integers are JS numbers) and bitwise
//   operands or results outside 32 bits;
// - `pairs` order (unspecified in Lua), table addresses, error messages;
// - `<=`/`>` on tables with only `__lt` (the Homebrew Lua 5.4 build has the
//   5.3 compatibility fallback);
// - `#` on tables with holes (any border is valid);
// - calls that return no values (Space Lua counts them as one nil): every
//   generated function returns at least one value.
//
// Termination by construction: loops have literal bounds or a counter, and a
// function can only call functions defined before it, so nothing recurses.
// Loops and calls still nest (exponential time), so every loop iteration and
// function call also counts against a step budget (T in PRELUDE).

// ---------------------------------------------------------------------------
// Tree

export type Expr =
  | { k: "lit"; src: string } // a literal, printed as is
  | { k: "var"; name: string }
  | { k: "bin"; op: string; a: Expr; b: Expr }
  | { k: "un"; op: string; a: Expr }
  | { k: "call"; fn: string; args: Expr[] } // fn: callee source
  | { k: "mcall"; obj: Expr; name: string; args: Expr[] }
  | { k: "index"; t: Expr; key: Expr }
  | { k: "table"; items: { key?: Expr; val: Expr }[] }
  | { k: "fn"; params: string[]; vararg: boolean; body: Stmt[] }
  | { k: "paren"; a: Expr }
  | { k: "vararg" };

export type Stmt =
  | { k: "local"; names: string[]; vals: Expr[] }
  | { k: "assign"; targets: Expr[]; vals: Expr[] }
  | { k: "print"; args: Expr[] } // P(...)
  | { k: "pprint"; body: Stmt[] } // PC(pcall(function() body end))
  | { k: "if"; cond: Expr; then: Stmt[]; else?: Stmt[] }
  | { k: "while"; counter: string; n: number; cond: Expr; body: Stmt[] }
  | { k: "repeat"; counter: string; n: number; cond: Expr; body: Stmt[] }
  | { k: "fornum"; v: string; from: Expr; to: Expr; step?: Expr; body: Stmt[] }
  | { k: "forin"; vars: string[]; iter: Expr; body: Stmt[] }
  | { k: "do"; body: Stmt[] }
  | { k: "break" }
  | { k: "continue"; label: string; cond: Expr } // if cond then goto label end
  | { k: "label"; label: string }
  | { k: "return"; vals: Expr[] }
  | { k: "localfn"; name: string; fn: Expr & { k: "fn" } }
  | { k: "raw"; src: string }; // fixed text (setmetatable(...) etc.)

export type Prog = { sections: Stmt[][] };

// ---------------------------------------------------------------------------
// Printing

/** Prints values the same way in both implementations, NaN sign aside. */
export const PRELUDE = `-- A step budget: loops and calls nest, so run time could grow exponentially
local steps = 0
local function T()
  steps = steps + 1
  if steps > 20000 then error("step budget") end
end
local function S(v)
  local ty = type(v)
  if ty == "number" then
    if v ~= v then return "float:nan" end
    -- Beyond 2^53 Space Lua integers are inexact (JS numbers)
    if math.type(v) == "integer" and (v > 2^53 or v < -2^53) then
      return "integer:big"
    end
    return math.type(v) .. ":" .. tostring(v)
  elseif ty == "string" then
    -- NaN's sign and so its width are the platform's printf
    if v:lower():find("nan") then return "string:<has nan>" end
    return "string:" .. #v .. ":" .. v
  elseif ty == "table" or ty == "function" then return ty
  else return ty .. ":" .. tostring(v) end
end
local function P(...)
  local n = select("#", ...)
  local parts = {}
  for i = 1, n do parts[i] = S((select(i, ...))) end
  print(n .. "|" .. table.concat(parts, " "))
end
-- A string holding a NaN differs by the NaN's sign (and so its padding):
-- normalize it before measuring, cutting or comparing it
local function NS(v)
  if type(v) == "string" then return (v:gsub("%s*%-?nan%s*", "nan")) end
  return v
end
-- tostring of a table or function without __tostring is an address in Lua
-- and a rendering in Space Lua
local function TS(v)
  local ty = type(v)
  if (ty == "table" and not (getmetatable(v) or {}).__tostring) or ty == "function" then
    return "<" .. ty .. ">"
  end
  return NS(tostring(v))
end
local function N(v) return tonumber(v) or 0 end
local function PC(ok, ...)
  if ok then P(true, ...) else print("error") end
end
`;

function exprSrc(e: Expr): string {
  switch (e.k) {
    case "lit":
      // `-1`, `1/0`, `2^53`: parenthesized, so `-` before them is no comment
      // and precedence holds
      return /^-|[/^]/.test(e.src) ? `(${e.src})` : e.src;
    case "var":
      return e.name;
    case "bin":
      return `(${exprSrc(e.a)} ${e.op} ${exprSrc(e.b)})`;
    case "un":
      return `(${e.op} ${exprSrc(e.a)})`;
    case "call":
      return `${e.fn}(${e.args.map(exprSrc).join(", ")})`;
    case "mcall":
      return `${prefixSrc(e.obj)}:${e.name}(${e.args.map(exprSrc).join(", ")})`;
    case "index":
      return `${prefixSrc(e.t)}[${exprSrc(e.key)}]`;
    case "table":
      return `{${e.items
        .map((it) =>
          it.key
            ? `[${exprSrc(it.key)}] = ${exprSrc(it.val)}`
            : exprSrc(it.val),
        )
        .join(", ")}}`;
    case "fn": {
      const params = [...e.params, ...(e.vararg ? ["..."] : [])].join(", ");
      return `function(${params})\nT()\n${blockSrc(e.body)}end`;
    }
    case "paren":
      return `(${exprSrc(e.a)})`;
    case "vararg":
      return "...";
  }
}

/** A prefix expression: names and calls as is, anything else parenthesized. */
function prefixSrc(e: Expr): string {
  if (e.k === "var" || e.k === "index" || e.k === "call" || e.k === "paren") {
    return exprSrc(e);
  }
  return `(${exprSrc(e)})`;
}

function stmtSrc(s: Stmt): string {
  switch (s.k) {
    case "local":
      return `local ${s.names.join(", ")}${s.vals.length ? ` = ${s.vals.map(exprSrc).join(", ")}` : ""}`;
    case "assign":
      return `${s.targets.map(exprSrc).join(", ")} = ${s.vals.map(exprSrc).join(", ")}`;
    case "print":
      return `P(${s.args.map(exprSrc).join(", ")})`;
    case "pprint":
      return `PC(pcall(function()\n${blockSrc(s.body)}end))`;
    case "if":
      return `if ${exprSrc(s.cond)} then\n${blockSrc(s.then)}${s.else ? `else\n${blockSrc(s.else)}` : ""}end`;
    case "while":
      return `local ${s.counter} = 0\nwhile ${s.counter} < ${s.n} and ${exprSrc(s.cond)} do\nT()\n${s.counter} = ${s.counter} + 1\n${blockSrc(s.body)}end`;
    case "repeat":
      return `local ${s.counter} = 0\nrepeat\nT()\n${s.counter} = ${s.counter} + 1\n${blockSrc(s.body)}until ${s.counter} >= ${s.n} or ${exprSrc(s.cond)}`;
    case "fornum":
      return `for ${s.v} = ${exprSrc(s.from)}, ${exprSrc(s.to)}${s.step ? `, ${exprSrc(s.step)}` : ""} do\nT()\n${blockSrc(s.body)}end`;
    case "forin":
      return `for ${s.vars.join(", ")} in ${exprSrc(s.iter)} do\nT()\n${blockSrc(s.body)}end`;
    case "do":
      return `do\n${blockSrc(s.body)}end`;
    case "break":
      return "break";
    case "continue":
      return `if ${exprSrc(s.cond)} then goto ${s.label} end`;
    case "label":
      return `::${s.label}::`;
    case "return":
      return `return ${s.vals.map(exprSrc).join(", ")}`;
    case "localfn": {
      const params = [...s.fn.params, ...(s.fn.vararg ? ["..."] : [])].join(
        ", ",
      );
      return `local function ${s.name}(${params})\nT()\n${blockSrc(s.fn.body)}end`;
    }
    case "raw":
      return s.src;
  }
}

function blockSrc(stmts: Stmt[]): string {
  return stmts.map((s) => `${stmtSrc(s)}\n`).join("");
}

export function printProgram(p: Prog): string {
  let out = PRELUDE;
  out += 'local v1, v2, v3, v4 = 1, 2.5, "7", {10, 20, 30}\n';
  for (const sec of p.sections) {
    out += `if not pcall(function()\n${blockSrc(sec)}end) then print("error") end\n`;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Generation

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const INT_LITS = [
  "0",
  "1",
  "2",
  "3",
  "-1",
  "7",
  "10",
  "-13",
  "100",
  "255",
  "65536",
  "2147483647",
  "-2147483648",
];
const FLOAT_LITS = [
  "0.0",
  "-0.0",
  "0.5",
  "1.0",
  "2.5",
  "-3.75",
  "1e300",
  "1e-300",
  "3.14159",
  "1e15",
  "123456.789",
  "0.1",
  "2^53",
  "1/0",
  "-1/0",
  "0/0",
];
const STR_LITS = [
  `""`,
  `"a"`,
  `"abc"`,
  `"10"`,
  `"0x10"`,
  `" 5 "`,
  `"1e2"`,
  `"3.0"`,
  `"hello world"`,
  `"-7"`,
  `"x\\ty"`,
  `"Ab9"`,
];
const ARITH = ["+", "-", "*", "/", "//", "%", "^"];
const BITW = ["&", "|", "~", "<<", ">>"];
const CMP = ["==", "~=", "<", "<=", ">", ">="];

type Scope = {
  vars: string[];
  fns: string[];
  tables: string[];
  objs: string[];
  inLoop: boolean;
  vararg: boolean;
  labels: string[];
};

class Gen {
  private n = 0;
  constructor(private r: () => number) {}

  int(lo: number, hi: number): number {
    return lo + Math.floor(this.r() * (hi - lo + 1));
  }
  pick<T>(xs: T[]): T {
    return xs[Math.floor(this.r() * xs.length)];
  }
  chance(p: number): boolean {
    return this.r() < p;
  }
  fresh(prefix: string): string {
    return `${prefix}${++this.n}`;
  }

  num(sc: Scope, d: number): Expr {
    const r = this.r();
    if (d <= 0 || r < 0.3) {
      if (this.chance(0.3) && sc.vars.length)
        return { k: "var", name: this.pick(sc.vars) };
      return {
        k: "lit",
        src: this.chance(0.6) ? this.pick(INT_LITS) : this.pick(FLOAT_LITS),
      };
    }
    if (r < 0.65)
      return {
        k: "bin",
        op: this.pick(ARITH),
        a: this.num(sc, d - 1),
        b: this.num(sc, d - 1),
      };
    if (r < 0.72) {
      // Operands and results inside 32 bits; `>>` of a negative number is
      // logical over 64 bits in Lua (see the divergence list)
      const op = this.pick(BITW);
      if (op === "<<" || op === ">>") {
        const a: Expr = {
          k: "lit",
          src: String(op === ">>" ? this.int(0, 300) : this.int(-300, 300)),
        };
        return {
          k: "bin",
          op,
          a,
          b: { k: "lit", src: String(this.int(0, 20)) },
        };
      }
      return { k: "bin", op, a: this.smallInt(sc), b: this.smallInt(sc) };
    }
    if (r < 0.77) return { k: "un", op: "-", a: this.num(sc, d - 1) };
    if (r < 0.8)
      return {
        k: "un",
        op: "#",
        a: this.chance(0.5)
          ? { k: "call", fn: "NS", args: [this.str(sc, d - 1)] }
          : this.seqTable(sc, d - 1),
      };
    if (r < 0.9) return this.mathCall(sc, d);
    if (r < 0.95 && sc.fns.length) return this.fnCall(sc, d);
    return { k: "call", fn: "tonumber", args: [this.str(sc, d - 1)] };
  }

  /** Bitwise operands: small integers (or floats with an exact integer value) */
  smallInt(_sc: Scope): Expr {
    const v = this.int(-300, 300);
    if (this.chance(0.15)) return { k: "lit", src: `${v}.0` };
    return { k: "lit", src: String(this.chance(0.5) ? v : this.int(0, 30)) };
  }

  mathCall(sc: Scope, d: number): Expr {
    const f = this.pick([
      "math.floor",
      "math.ceil",
      "math.abs",
      "math.max",
      "math.min",
      "math.fmod",
      "math.tointeger",
      "math.type",
      "math.sqrt",
      "math.ult",
    ]);
    const nargs =
      f === "math.max" || f === "math.min"
        ? this.int(1, 3)
        : f === "math.fmod" || f === "math.ult"
          ? 2
          : 1;
    const args: Expr[] = [];
    // N(x): a number, so the call cannot hit Space Lua's missing argument
    // checks (divergence list); math.type sees the raw value
    for (let i = 0; i < nargs; i++) {
      const a = f === "math.ult" ? this.smallInt(sc) : this.num(sc, d - 1);
      args.push(f === "math.type" ? a : { k: "call", fn: "N", args: [a] });
    }
    return { k: "call", fn: f, args };
  }

  str(sc: Scope, d: number): Expr {
    const r = this.r();
    if (d <= 0 || r < 0.35) return { k: "lit", src: this.pick(STR_LITS) };
    if (r < 0.55)
      return {
        k: "call",
        fn: "NS",
        args: [
          {
            k: "bin",
            op: "..",
            a: this.any(sc, d - 1, true),
            b: this.any(sc, d - 1, true),
          },
        ],
      };
    if (r < 0.65)
      return { k: "call", fn: "TS", args: [this.any(sc, d - 1, true)] };
    if (r < 0.75)
      return {
        k: "call",
        fn: "string.sub",
        args: [this.str(sc, d - 1), this.smallLit(), this.smallLit()],
      };
    if (r < 0.82)
      return {
        k: "call",
        fn: "string.rep",
        args: [
          this.str(sc, 0),
          { k: "lit", src: String(this.int(0, 3)) },
          ...(this.chance(0.3) ? [{ k: "lit", src: `","` } as Expr] : []),
        ],
      };
    if (r < 0.9) {
      // Arguments of the right type only: Space Lua's format does not check
      // them, and formats numbers for %s with String() (divergence list)
      const fmt = this.pick([
        `"%d"`,
        `"%5.2f"`,
        `"%g"`,
        `"%x"`,
        `"%s"`,
        `"%q"`,
        `"%.3f|%s"`,
        `"%-5d|"`,
        `"%10.4g"`,
        `"%i"`,
        `"%5s|%-3s|"`,
        `"%.14g"`,
        `"%e"`,
      ]);
      const args: Expr[] = [{ k: "lit", src: fmt }];
      for (const m of fmt.matchAll(/%[-0-9.]*([a-z])/g)) {
        const c = m[1];
        if (c === "d" || c === "i") args.push(this.smallInt(sc));
        else if (c === "x")
          args.push({ k: "lit", src: String(this.int(0, 5000)) });
        else if (c === "s" || c === "q") args.push(this.str(sc, d - 1));
        else
          args.push({
            k: "call",
            fn: "N",
            args: [this.num(sc, d - 1)],
          });
      }
      return {
        k: "call",
        fn: "NS",
        args: [{ k: "call", fn: "string.format", args }],
      };
    }
    return {
      k: "mcall",
      obj: this.str(sc, d - 1),
      name: this.pick(["upper", "lower", "reverse"]),
      args: [],
    };
  }

  smallLit(): Expr {
    return { k: "lit", src: String(this.int(-4, 6)) };
  }

  bool(sc: Scope, d: number): Expr {
    const r = this.r();
    if (d <= 0 || r < 0.15)
      return { k: "lit", src: this.pick(["true", "false", "nil"]) };
    if (r < 0.55) {
      // Same-kind comparisons mostly, so ordering does not always error
      const kind = this.r();
      const ns = (e: Expr): Expr => ({ k: "call", fn: "NS", args: [e] });
      const [a, b] =
        kind < 0.6
          ? [this.num(sc, d - 1), this.num(sc, d - 1)]
          : kind < 0.85
            ? [ns(this.str(sc, d - 1)), ns(this.str(sc, d - 1))]
            : [ns(this.any(sc, d - 1)), ns(this.any(sc, d - 1))];
      return { k: "bin", op: this.pick(CMP), a, b };
    }
    if (r < 0.7)
      return {
        k: "bin",
        op: this.pick(["and", "or"]),
        a: this.any(sc, d - 1),
        b: this.any(sc, d - 1),
      };
    if (r < 0.77) return { k: "un", op: "not", a: this.any(sc, d - 1) };
    if (sc.objs.length && r < 0.95) {
      const o = this.pick(sc.objs);
      return {
        k: "bin",
        op: this.pick(["==", "~=", "<", "<=", ">", ">="]),
        a: { k: "var", name: o },
        b: { k: "var", name: this.pick(sc.objs) },
      };
    }
    // Parenthesized: an empty ... still passes one value (zero results
    // count as one nil in Space Lua, divergence list)
    return {
      k: "call",
      fn: "rawequal",
      args: [
        { k: "paren", a: this.any(sc, d - 1) },
        { k: "paren", a: this.any(sc, d - 1) },
      ],
    };
  }

  seqTable(sc: Scope, d: number): Expr {
    const items: { val: Expr }[] = [];
    const n = this.int(0, 4);
    for (let i = 0; i < n; i++)
      items.push({
        val: this.chance(0.5)
          ? { k: "lit", src: this.pick(INT_LITS) }
          : { k: "lit", src: this.pick(STR_LITS) },
      });
    if (d > 0 && sc.fns.length && this.chance(0.2))
      items.push({ val: this.fnCall(sc, d - 1) });
    return { k: "table", items };
  }

  table(sc: Scope, d: number): Expr {
    if (this.chance(0.5)) return this.seqTable(sc, d);
    const items: { key?: Expr; val: Expr }[] = [];
    const n = this.int(0, 4);
    for (let i = 0; i < n; i++) {
      const key: Expr = this.chance(0.5)
        ? {
            k: "lit",
            src: this.pick([
              `"a"`,
              `"b"`,
              "1",
              "2",
              "1.0",
              "2.0",
              "3",
              "0.5",
              "-1",
              `"1"`,
            ]),
          }
        : this.num(sc, 0);
      items.push({ key, val: this.any(sc, d - 1, true) });
    }
    return { k: "table", items };
  }

  fnCall(sc: Scope, d: number): Expr {
    const fn = this.pick(sc.fns);
    const args: Expr[] = [];
    const n = this.int(0, 3);
    for (let i = 0; i < n; i++) args.push(this.any(sc, d - 1));
    return { k: "call", fn, args };
  }

  any(sc: Scope, d: number, scalar = false): Expr {
    const r = this.r();
    if (r < 0.35) return this.num(sc, d);
    if (r < 0.55) return this.str(sc, d);
    if (r < 0.65) return this.bool(sc, d);
    if (r < 0.7 && sc.vararg)
      return this.chance(0.5)
        ? { k: "vararg" }
        : {
            k: "call",
            fn: "select",
            args: [
              this.chance(0.5)
                ? { k: "lit", src: `"#"` }
                : { k: "lit", src: String(this.int(1, 3)) },
              { k: "vararg" },
            ],
          };
    if (!scalar && r < 0.8) return this.table(sc, d - 1);
    if (r < 0.88 && sc.tables.length)
      return {
        k: "index",
        t: { k: "var", name: this.pick(sc.tables) },
        key: this.chance(0.5)
          ? {
              k: "lit",
              src: this.pick(["1", "2", "3", "1.0", `"a"`, `"b"`, `"n"`]),
            }
          : this.num(sc, 0),
      };
    if (r < 0.94 && sc.fns.length)
      return this.chance(0.7)
        ? this.fnCall(sc, d)
        : { k: "paren", a: this.fnCall(sc, d) };
    if (sc.objs.length) return this.objOp(sc, d);
    return this.num(sc, d);
  }

  /** Operations that go through the metatables set up by `objects()` */
  objOp(sc: Scope, d: number): Expr {
    const o: Expr = { k: "var", name: this.pick(sc.objs) };
    const r = this.r();
    if (r < 0.3)
      return {
        k: "bin",
        op: this.pick(["+", "-", "*", "..", "//", "%"]),
        a: o,
        b: this.chance(0.5)
          ? { k: "var", name: this.pick(sc.objs) }
          : this.num(sc, 0),
      };
    if (r < 0.45) return { k: "un", op: this.pick(["-", "#"]), a: o };
    if (r < 0.6)
      return {
        k: "index",
        t: o,
        key: { k: "lit", src: this.pick([`"v"`, `"missing"`, `"name"`, "1"]) },
      };
    if (r < 0.75)
      return {
        k: "mcall",
        obj: o,
        name: this.pick(["get", "add"]),
        args: [this.num(sc, d - 1)],
      };
    if (r < 0.85)
      return {
        k: "call",
        fn: `(${(o as any).name})`,
        args: [this.num(sc, d - 1)],
      };
    return { k: "call", fn: "TS", args: [o] };
  }

  // Statements --------------------------------------------------------------

  block(sc: Scope, d: number, n: number): Stmt[] {
    const out: Stmt[] = [];
    const inner: Scope = {
      ...sc,
      vars: [...sc.vars],
      fns: [...sc.fns],
      tables: [...sc.tables],
      objs: [...sc.objs],
    };
    for (let i = 0; i < n; i++) out.push(...this.stmt(inner, d));
    return out;
  }

  stmt(sc: Scope, d: number): Stmt[] {
    const r = this.r();
    if (r < 0.2) {
      const n = this.int(1, 3);
      const names = Array.from({ length: n }, () => this.fresh("l"));
      const vals = Array.from({ length: this.int(1, 3) }, () =>
        sc.fns.length && this.chance(0.3)
          ? this.fnCall(sc, d)
          : this.any(sc, d),
      );
      sc.vars.push(...names);
      return [
        { k: "local", names, vals },
        { k: "print", args: names.map((name) => ({ k: "var", name }) as Expr) },
      ];
    }
    if (r < 0.32)
      return [
        {
          k: "print",
          args: Array.from({ length: this.int(1, 3) }, () => this.any(sc, d)),
        },
      ];
    if (r < 0.4) {
      // A new function: no `...`, no `break`/`goto` out of it
      const fsc: Scope = { ...sc, vararg: false, inLoop: false };
      return [
        {
          k: "pprint",
          body: [
            ...this.block(fsc, d - 1, this.int(0, 2)),
            { k: "return", vals: [this.any(fsc, d)] },
          ],
        },
      ];
    }
    // Table variables stay tables: Space Lua indexes a number or string
    // without an error (divergence list)
    const assignable = sc.vars.filter((v) => !sc.tables.includes(v));
    if (r < 0.47 && assignable.length) {
      const target = this.pick(assignable);
      return [
        {
          k: "assign",
          targets: [{ k: "var", name: target }],
          vals: [this.any(sc, d)],
        },
        { k: "print", args: [{ k: "var", name: target }] },
      ];
    }
    if (r < 0.52 && sc.tables.length) {
      const t: Expr = { k: "var", name: this.pick(sc.tables) };
      const key: Expr = {
        k: "lit",
        src: this.pick(["1", "2", "4", "1.0", "2.0", `"a"`, `"n"`, "0.5"]),
      };
      // No `#t` here: a nil value may leave a hole, and any border is valid
      return [
        {
          k: "assign",
          targets: [{ k: "index", t, key }],
          vals: [this.any(sc, d, true)],
        },
        { k: "print", args: [{ k: "index", t, key }] },
      ];
    }
    if (d <= 0) return [{ k: "print", args: [this.any(sc, 0)] }];
    if (r < 0.6) {
      return [
        {
          k: "if",
          cond: this.bool(sc, d - 1),
          then: this.block(sc, d - 1, this.int(1, 3)),
          else: this.chance(0.5)
            ? this.block(sc, d - 1, this.int(1, 2))
            : undefined,
        },
      ];
    }
    if (r < 0.68) {
      const v = this.fresh("i");
      const loop = { ...sc, vars: [...sc.vars, v], inLoop: true };
      const step = this.chance(0.3)
        ? this.pick(["1", "2", "-1", "0.5", "-2", "1.5"])
        : undefined;
      const lim = (s: string) => ({ k: "lit", src: s }) as Expr;
      const from = this.pick(["1", "0", "3", "1.0", "-2", "2.5"]);
      const to = this.pick(["3", "0", "4", "-1", "2.0", "5"]);
      const body = this.loopBody(loop, d, v);
      return [
        {
          k: "fornum",
          v,
          from: lim(from),
          to: lim(to),
          step: step ? lim(step) : undefined,
          body,
        },
      ];
    }
    if (r < 0.74) {
      const k = this.fresh("k");
      const v = this.fresh("x");
      const loop = { ...sc, vars: [...sc.vars, k, v], inLoop: true };
      const iter: Expr = this.chance(0.6)
        ? {
            k: "call",
            fn: "ipairs",
            args: [
              this.chance(0.5) && sc.tables.length
                ? { k: "var", name: this.pick(sc.tables) }
                : this.seqTable(sc, d - 1),
            ],
          }
        : this.closureIter(sc, d);
      return [
        { k: "forin", vars: [k, v], iter, body: this.loopBody(loop, d, k) },
      ];
    }
    if (r < 0.78) {
      const c = this.fresh("c");
      const loop = { ...sc, vars: [...sc.vars, c], inLoop: true };
      return [
        this.chance(0.5)
          ? {
              k: "while",
              counter: c,
              n: this.int(0, 4),
              cond: this.bool(sc, d - 1),
              body: this.loopBody(loop, d, c),
            }
          : {
              k: "repeat",
              counter: c,
              n: this.int(1, 4),
              cond: this.bool(loop, d - 1),
              body: this.loopBody(loop, d, c),
            },
      ];
    }
    if (r < 0.86) return this.localFn(sc, d);
    if (r < 0.9) {
      const name = this.fresh("t");
      sc.tables.push(name);
      sc.vars.push(name);
      return [{ k: "local", names: [name], vals: [this.table(sc, d - 1)] }];
    }
    if (r < 0.94) return this.objects(sc);
    if (r < 0.97)
      return [{ k: "do", body: this.block(sc, d - 1, this.int(1, 3)) }];
    return this.closuresInLoop(sc);
  }

  /** A loop body, sometimes with `break` or a `goto continue` */
  loopBody(sc: Scope, d: number, v: string): Stmt[] {
    const body = this.block(sc, d - 1, this.int(1, 3));
    const r = this.r();
    if (r < 0.2) {
      body.splice(this.int(0, body.length), 0, {
        k: "if",
        cond: this.bool(sc, d - 1),
        then: [{ k: "break" }],
      });
    } else if (r < 0.35) {
      const label = this.fresh("continue");
      // A local declared after the goto would be jumped into: keep the
      // body's own locals in a nested block.
      return [
        { k: "continue", label, cond: this.bool(sc, d - 1) },
        { k: "do", body },
        { k: "print", args: [{ k: "var", name: v }] },
        { k: "label", label },
      ];
    }
    return body;
  }

  /** A stateful closure iterator: `for k, v in (function() ... end)()` */
  closureIter(_sc: Scope, _d: number): Expr {
    const n = this.int(0, 4);
    return {
      k: "call",
      fn: `(function() local i = 0 return function() i = i + 1 if i <= ${n} then return i, i * ${this.pick(["2", "0.5", '"s"', "-1"])} end end end)`,
      args: [],
    };
  }

  localFn(sc: Scope, d: number): Stmt[] {
    const name = this.fresh("f");
    const params = Array.from({ length: this.int(0, 3) }, () =>
      this.fresh("p"),
    );
    const vararg = this.chance(0.35);
    const fsc: Scope = {
      ...sc,
      vars: [...sc.vars, ...params],
      fns: [...sc.fns],
      tables: [...sc.tables],
      objs: [...sc.objs],
      inLoop: false,
      vararg,
      labels: [],
    };
    const body = this.block(fsc, d - 1, this.int(0, 3));
    // At least one value: Space Lua counts "no values" as one nil (see the
    // divergence list)
    const nret = this.int(1, 3);
    // The first value is never `...`, which may be empty (no values)
    const rets = Array.from({ length: nret }, (_, i) =>
      i === 0 ? this.num(fsc, d - 1) : this.any(fsc, d - 1),
    );
    if (vararg && this.chance(0.4)) rets.push({ k: "vararg" });
    if (sc.fns.length && this.chance(0.2)) rets.push(this.fnCall(fsc, d - 1));
    if (rets.length) body.push({ k: "return", vals: rets });
    sc.fns.push(name);
    return [
      { k: "localfn", name, fn: { k: "fn", params, vararg, body } },
      { k: "print", args: [this.fnCallNamed(sc, name, d)] },
      {
        k: "print",
        args: [
          {
            k: "call",
            fn: "select",
            args: [{ k: "lit", src: `"#"` }, this.fnCallNamed(sc, name, d)],
          },
        ],
      },
    ];
  }

  fnCallNamed(sc: Scope, fn: string, d: number): Expr {
    return {
      k: "call",
      fn,
      args: Array.from({ length: this.int(0, 4) }, () => this.any(sc, d - 1)),
    };
  }

  /** Two objects sharing a metatable with arithmetic, comparison and more */
  objects(sc: Scope): Stmt[] {
    const mt = this.fresh("mt");
    const a = this.fresh("o");
    const b = this.fresh("o");
    const idx = this.chance(0.5)
      ? `${mt}.__index = ${mt}`
      : `${mt}.__index = function(t, k) return k == "name" and "obj" or nil end`;
    const v = (o: string) =>
      `(type(${o}) == "table" and rawget(${o}, "v") or ${o})`;
    const src = [
      `local ${mt} = {}`,
      idx,
      `function ${mt}.get(self, x) return self.v + x end`,
      `function ${mt}:add(x) return setmetatable({ v = self.v + x }, getmetatable(self)), x end`,
      `${mt}.__add = function(x, y) return ${v("x")} + ${v("y")} end`,
      `${mt}.__sub = function(x, y) return ${v("x")} - ${v("y")}, "dropped" end`,
      `${mt}.__mul = function(x, y) return ${v("x")} * ${v("y")} end`,
      `${mt}.__idiv = function(x, y) return ${v("x")} // ${v("y")} end`,
      `${mt}.__mod = function(x, y) return ${v("x")} % ${v("y")} end`,
      `${mt}.__concat = function(x, y) return TS(${v("x")}) .. "&" .. TS(${v("y")}) end`,
      `${mt}.__unm = function(x) return -x.v end`,
      `${mt}.__len = function(x) return x.v * 2 end`,
      `${mt}.__eq = function(x, y) return x.v == y.v end`,
      `${mt}.__lt = function(x, y) return x.v < y.v end`,
      `${mt}.__le = function(x, y) return x.v <= y.v end`,
      `${mt}.__call = function(self, x) return self.v, x end`,
      `${mt}.__tostring = function(self) return "obj(" .. tostring(self.v) .. ")" end`,
      `local ${a} = setmetatable({ v = ${this.pick(INT_LITS.slice(0, 8))} }, ${mt})`,
      `local ${b} = setmetatable({ v = ${this.pick(["1", "2.5", "-3", "7"])} }, ${mt})`,
    ].join("\n");
    sc.objs.push(a, b);
    return [{ k: "raw", src }];
  }

  /** Closures capture a fresh loop variable per iteration */
  closuresInLoop(_sc: Scope): Stmt[] {
    const fs = this.fresh("fs");
    const i = this.fresh("i");
    const n = this.int(1, 4);
    const src = `local ${fs} = {}
for ${i} = 1, ${n} do local u = ${i} * 10 ${fs}[${i}] = function(d) u = u + (d or 0) return ${i}, u end end
P(${fs}[1](1)) P(${fs}[${n}]()) P(${fs}[1](0))`;
    return [{ k: "raw", src }];
  }
}

export function generateProgram(
  seed: number,
  opts: { sections?: number; depth?: number } = {},
): Prog {
  const g = new Gen(mulberry32(seed));
  const sections: Stmt[][] = [];
  const top: Scope = {
    vars: ["v1", "v2", "v3", "v4"],
    fns: [],
    tables: ["v4"],
    objs: [],
    inLoop: false,
    vararg: false,
    labels: [],
  };
  const n = opts.sections ?? g.int(2, 6);
  for (let i = 0; i < n; i++) {
    // Each section is its own function: locals don't leak between sections
    const sc: Scope = {
      ...top,
      vars: [...top.vars],
      fns: [],
      tables: [...top.tables],
      objs: [],
    };
    sections.push(g.block(sc, opts.depth ?? 3, g.int(2, 6)));
  }
  return { sections };
}
