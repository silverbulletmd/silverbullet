// The inline operator fast paths (binaryFastPath, nilCompare,
// unaryMinusFastPath in codegen_util.ts) against the slow path they skip
// (rt.luaOp, rt.luaUnaryApply), on every pair of a set of awkward values:
// each must give the same value (same number kind, -0 included), the same
// error or the same metamethod result.
import { expect, test } from "vitest";
import { makeLuaFloat, makeLuaZero } from "../numeric.ts";
import { parseBlock } from "../parse.ts";
import {
  getLuaFunctionInfo,
  LuaBuiltinFunction,
  LuaEnv,
  type LuaFunction,
  LuaStackFrame,
  LuaTable,
  luaValueToJS,
} from "../runtime.ts";
import { SLIQ_NULL } from "../sliq_null.ts";
import { luaBuildStandardEnv } from "../stdlib.ts";
import {
  binaryFastPath,
  nilCompare,
  unaryMinusFastPath,
} from "./codegen_util.ts";
import { evalStatement } from "./compile.ts";
import * as rt from "./rt.ts";

const env = new LuaEnv(luaBuildStandardEnv());
const sf = LuaStackFrame.createWithGlobalEnv(env);
const ctxs = [{ ref: "t" } as any];

function withMeta(names: string[]): LuaTable {
  const t = new LuaTable();
  const mt = new LuaTable();
  for (const n of names) {
    void mt.rawSet(
      n,
      new LuaBuiltinFunction((_sf, ...args) => `${n}:${args.length}`),
    );
  }
  t.metatable = mt;
  return t;
}

const values: [string, any][] = [
  ["nil", null],
  ["undefined", undefined],
  ["sqlnull", SLIQ_NULL],
  ["false", false],
  ["true", true],
  ["0", 0],
  ["-0", -0],
  ["1", 1],
  ["-7", -7],
  ["1.5", 1.5],
  ["-2.5", -2.5],
  ["2^53", 2 ** 53],
  ["float 1.0", makeLuaFloat(1)],
  ["float 0.0", makeLuaZero(0, "float")],
  ["float -0.0", makeLuaZero(-0, "float")],
  ["NaN", Number.NaN],
  ["Infinity", Number.POSITIVE_INFINITY],
  ["-Infinity", Number.NEGATIVE_INFINITY],
  ['""', ""],
  ['"a"', "a"],
  ['"10"', "10"],
  ['"0.5"', "0.5"],
  ["table", new LuaTable()],
  ["table2", new LuaTable()],
  ["meta table", withMeta(["__eq", "__div", "__unm", "__pow"])],
  ["meta table2", withMeta(["__eq", "__div", "__unm", "__pow"])],
  ["JS object", {}],
  // Not something the runtime makes (tagged floats are integral), but
  // luaEquals reads it as a float NaN, unequal to itself
  ["fake tagged NaN", { isFloat: true, value: Number.NaN }],
  ["function", () => 1],
  ["symbol", Symbol("other")],
];

/** A comparable form of an outcome: kind and value, or the error. */
function outcome(f: () => any): any {
  let v: any;
  try {
    v = f();
  } catch (e: any) {
    return ["throw", e?.constructor?.name, e?.message];
  }
  if (typeof v === "number") return ["number", Object.is(v, -0) ? "-0" : v];
  if (v !== null && typeof v === "object" && v.isFloat === true) {
    return ["float", Object.is(v.value, -0) ? "-0" : v.value];
  }
  return [typeof v, v];
}

function expectSame(label: string, fast: () => any, slow: () => any) {
  const a = outcome(fast);
  const b = outcome(slow);
  // toBe on the value: object results must be the very same object
  expect(a[0], label).toBe(b[0]);
  expect(a.length, label).toBe(b.length);
  for (let i = 1; i < a.length; i++) expect(a[i], label).toBe(b[i]);
}

/** A function of (a, b, slow) running `fast:slow(a,b)` as generated. */
function compileFast(fast: string): (a: any, b: any, slow: any) => any {
  const f = new Function(
    "a",
    "b",
    "slow",
    "$S",
    `let $0,$1,$2,$3;return (${fast}:slow(a,b));`,
  );
  return (a, b, slow) => f(a, b, slow, rt.$.$S);
}

function tempAlloc() {
  let n = 0;
  return () => `$${n++}`;
}

const binOps = ["==", "~=", "!=", "/", "^", "+", "-", "*", "<", ".."];

for (const op of binOps) {
  test(`${op} fast path matches luaOp on every pair`, () => {
    const text = binaryFastPath(op, "a", "b", false, tempAlloc());
    expect(text).toBeDefined();
    const fast = compileFast(text!);
    const slow = (a: any, b: any) =>
      rt.luaOp(op, a, b, undefined, undefined, ctxs, 0, sf);
    for (const [ln, a] of values) {
      for (const [rn, b] of values) {
        expectSame(
          `${ln} ${op} ${rn}`,
          () => fast(a, b, slow),
          () => slow(a, b),
        );
      }
    }
  });
}

// `..` inlines strings and integers that print the same in JS and Lua; the
// edges of that range, and everything just outside it, on either side
test(".. fast path matches luaOp on strings, integers and their edges", () => {
  const concatValues: [string, any][] = [
    ['""', ""],
    ['"a"', "a"],
    ["0", 0],
    ["-0", -0],
    ["1", 1],
    ["-1", -1],
    ["42", 42],
    ["2^53-1", 2 ** 53 - 1],
    ["-(2^53-1)", -(2 ** 53 - 1)],
    ["2^53", 2 ** 53],
    ["-(2^53)", -(2 ** 53)],
    ["2^53+2", 2 ** 53 + 2],
    ["2^60", 2 ** 60],
    ["1e21", 1e21],
    ["-1e21", -1e21],
    ["1.5", 1.5],
    ["0.1", 0.1],
    ["1e-7", 1e-7],
    ["float 1.0", makeLuaFloat(1)],
    ["float -0.0", makeLuaZero(-0, "float")],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["-Infinity", Number.NEGATIVE_INFINITY],
    ["nil", null],
    ["undefined", undefined],
    ["sqlnull", SLIQ_NULL],
    ["true", true],
    ["false", false],
    ["table", new LuaTable()],
    ["__concat table", withMeta(["__concat"])],
    ["JS object", {}],
  ];
  const fast = compileFast(binaryFastPath("..", "a", "b", false, tempAlloc())!);
  const slow = (a: any, b: any) =>
    rt.luaOp("..", a, b, undefined, undefined, ctxs, 0, sf);
  let inlined = 0;
  for (const [ln, a] of concatValues) {
    for (const [rn, b] of concatValues) {
      expectSame(
        `${ln} .. ${rn}`,
        () => fast(a, b, slow),
        () => slow(a, b),
      );
      // Count the pairs the fast path takes (slow never called)
      let called = false;
      fast(a, b, () => {
        called = true;
      });
      if (!called) inlined++;
    }
  }
  // strings (2) and safe integers (7: 0, -0, ±1, 42, ±(2^53-1)), squared
  expect(inlined).toBe(9 * 9);
});

// `/` and `^` always give floats: a float literal operand changes nothing
for (const op of ["/", "^"]) {
  test(`${op} fast path matches luaOp with float literal operands`, () => {
    const fast = compileFast(binaryFastPath(op, "a", "b", true, tempAlloc())!);
    for (const [lt, rtp] of [
      ["float", undefined],
      [undefined, "float"],
      ["float", "int"],
    ] as const) {
      const slow = (a: any, b: any) => rt.luaOp(op, a, b, lt, rtp, ctxs, 0, sf);
      for (const [ln, a] of values) {
        for (const [rn, b] of values) {
          expectSame(
            `${ln} ${op} ${rn} (${lt}, ${rtp})`,
            () => fast(a, b, slow),
            () => slow(a, b),
          );
        }
      }
    }
  });
}

for (const op of ["==", "~=", "!="]) {
  test(`${op} against a literal nil matches luaOp, either side`, () => {
    const test = new Function("a", "$N", `return ${nilCompare(op, "a")};`);
    for (const [n, v] of values) {
      const fast = () => test(v, SLIQ_NULL);
      expectSame(`${n} ${op} nil`, fast, () =>
        rt.luaOp(op, v, null, undefined, undefined, ctxs, 0, sf),
      );
      expectSame(`nil ${op} ${n}`, fast, () =>
        rt.luaOp(op, null, v, undefined, undefined, ctxs, 0, sf),
      );
    }
  });
}

test("unary - fast path matches luaUnaryApply", () => {
  const fast = new Function(
    "a",
    "slow",
    `return (${unaryMinusFastPath("a")}:slow(a));`,
  ) as any;
  for (const kind of [undefined, "int", "float"] as const) {
    const slow = (a: any) => rt.luaUnaryApply("-", kind, ctxs, 0, a, sf);
    for (const [n, v] of values) {
      expectSame(
        `-${n} (${kind})`,
        () => fast(v, slow),
        () => slow(v),
      );
    }
  }
});

// The same through the compiler: operands from globals, so no literal folds
test("compiled operators match luaOp on values from globals", async () => {
  const src = `return a == nil, nil == a, a ~= nil, nil ~= a, a == b, a ~= b, a / b, a ^ b, -a`;
  const block = parseBlock(src, { ref: "t" });
  const small: [string, any][] = values.filter(
    ([n]) => !["undefined", "JS object", "symbol", "function"].includes(n),
  );
  for (const [ln, a] of small) {
    for (const [rn, b] of small) {
      const e = new LuaEnv(env);
      e.setLocal("a", a);
      e.setLocal("b", b);
      let got: any;
      try {
        got = (await evalStatement(
          block,
          e,
          LuaStackFrame.createWithGlobalEnv(e),
        )) as any;
        got = got.values.map((v: any) => outcome(() => v));
      } catch (err: any) {
        got = ["throw", err?.message];
      }
      let want: any;
      try {
        want = [
          rt.luaOp("==", a, null, undefined, undefined, ctxs, 0, sf),
          rt.luaOp("==", null, a, undefined, undefined, ctxs, 0, sf),
          rt.luaOp("~=", a, null, undefined, undefined, ctxs, 0, sf),
          rt.luaOp("~=", null, a, undefined, undefined, ctxs, 0, sf),
          rt.luaOp("==", a, b, undefined, undefined, ctxs, 0, sf),
          rt.luaOp("~=", a, b, undefined, undefined, ctxs, 0, sf),
          rt.luaOp("/", a, b, undefined, undefined, ctxs, 0, sf),
          rt.luaOp("^", a, b, undefined, undefined, ctxs, 0, sf),
          rt.luaUnaryApply("-", undefined, ctxs, 0, a, sf),
        ].map((v) => outcome(() => v));
      } catch (err: any) {
        want = ["throw", err?.message];
      }
      expect(got, `${ln}, ${rn}`).toEqual(want);
    }
  }
});

test("rt.eq and rt.ne match rt.luaOp on every pair", () => {
  for (const [ln, a] of values) {
    for (const [rn, b] of values) {
      expectSame(
        `eq ${ln} == ${rn}`,
        () => rt.eq(a, b, ctxs, 0, sf),
        () => rt.luaOp("==", a, b, undefined, undefined, ctxs, 0, sf),
      );
      expectSame(
        `ne ${ln} ~= ${rn}`,
        () => rt.ne(a, b, ctxs, 0, sf),
        () => rt.luaOp("~=", a, b, undefined, undefined, ctxs, 0, sf),
      );
    }
  }
});

test("callProp0..3 invoke JS methods with receiver `this` intact", async () => {
  class Target {
    seen: any[] = [];
    m0() {
      this.seen.push(["m0", this === target]);
      return "r0";
    }
    m1(a: any) {
      this.seen.push(["m1", this === target, a]);
      return "r1";
    }
    m2(a: any, b: any) {
      this.seen.push(["m2", this === target, a, b]);
      return "r2";
    }
    m3(a: any, b: any, c: any) {
      this.seen.push(["m3", this === target, a, b, c]);
      return "r3";
    }
  }
  const target = new Target();
  const e = new LuaEnv(env);
  e.setLocal("obj", target);
  const block = parseBlock(
    `local a, b, c = 1, "two", true
     return obj.m0(), obj.m1(a), obj.m2(a, b), obj.m3(a, b, c)`,
    { ref: "t" },
  );
  const res = (await evalStatement(
    block,
    e,
    LuaStackFrame.createWithGlobalEnv(e),
  )) as any;
  expect(res.values).toEqual(["r0", "r1", "r2", "r3"]);
  expect(target.seen).toEqual([
    ["m0", true],
    ["m1", true, 1],
    ["m2", true, 1, "two"],
    ["m3", true, 1, "two", true],
  ]);
});

test("callProp errors preserve nil-index and nil-call messages", () => {
  const e = new LuaEnv(env);
  e.setLocal("obj", {});
  const nilObjBlock = parseBlock("local nilObj = nil; return nilObj.foo()", {
    ref: "t",
  });
  expect(() =>
    evalStatement(nilObjBlock, e, LuaStackFrame.createWithGlobalEnv(e)),
  ).toThrow(/attempt to index a nil value \(local 'nilObj'\)/);

  const missingBlock = parseBlock("return obj.missing()", { ref: "t" });
  expect(() =>
    evalStatement(missingBlock, e, LuaStackFrame.createWithGlobalEnv(e)),
  ).toThrow(/attempt to call a nil value/);
});

test("closure-mutated local arg preserves Lua evaluation order on property calls", async () => {
  const e = new LuaEnv(env);
  const block = parseBlock(
    `local x = 1
     local t = setmetatable({}, {
       __index = function()
         x = 2
         return function(v) return v end
       end
     })
     return t.f(x)`,
    { ref: "t" },
  );
  const res = (await evalStatement(
    block,
    e,
    LuaStackFrame.createWithGlobalEnv(e),
  )) as any;
  expect(res.values).toEqual([2]);
});

test("luaValueToJS keeps LuaFunction.info lazy and readable via getLuaFunctionInfo", async () => {
  const e = new LuaEnv(env);
  const block = parseBlock("return function(a, b) return a end", {
    ref: "lazy_info_test",
  });
  const callSf = LuaStackFrame.createWithGlobalEnv(e);
  const res = (await evalStatement(block, e, callSf)) as any;
  const luaFn = res.values[0] as LuaFunction;
  expect((luaFn as any)._info).toBeUndefined();

  const jsFn = luaValueToJS(luaFn, callSf);
  expect((luaFn as any)._info).toBeUndefined();

  const info = getLuaFunctionInfo(jsFn);
  expect(info?.kind).toBe("lua");
  expect(info?.parameters).toEqual([{ name: "a" }, { name: "b" }]);
  expect((luaFn as any)._info).toBe(info);
});
