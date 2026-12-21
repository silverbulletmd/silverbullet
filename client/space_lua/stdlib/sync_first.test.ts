// The builtins that used to be `async` (always a Promise) are sync-first: a
// plain value when nothing they call returned a Promise, a Promise from the
// point one did. These tests check both halves, and that a Promise turning up
// midway changes neither the results nor the order of side effects.
import { describe, expect, test } from "vitest";
import { evalStatement } from "../compiler/compile.ts";
import { parseBlock } from "../parse.ts";
import { isPromise } from "../rp.ts";
import {
  LuaBuiltinFunction,
  LuaEnv,
  LuaFunction,
  LuaMultiRes,
  LuaRuntimeError,
  LuaStackFrame,
  LuaTable,
  luaToString,
  luaValueToJS,
} from "../runtime.ts";
import { luaBuildStandardEnv } from "../stdlib.ts";

// "sync": maybe(v) is v; "async": always a Promise; n: a Promise from the
// n-th maybe() call on (a Promise appearing midway)
type Mode = "sync" | "async" | number;
const MODES: Mode[] = ["sync", "async", 1, 2, 3, 4, 5, 6, 8, 12];

function makeEnv(mode: Mode) {
  const env = new LuaEnv(luaBuildStandardEnv());
  let n = 0;
  env.setLocal(
    "maybe",
    new LuaBuiltinFunction((_sf, ...vs) => {
      n++;
      const v = vs.length === 1 ? vs[0] : new LuaMultiRes(vs);
      const go = mode === "async" || (typeof mode === "number" && n >= mode);
      return go ? Promise.resolve(v) : v;
    }),
  );
  return env;
}

async function runMode(code: string, mode: Mode) {
  const block = parseBlock(code, { ref: "SyncFirst@0" });
  const env = makeEnv(mode);
  const sf = LuaStackFrame.createWithGlobalEnv(env, block.ctx);
  try {
    await evalStatement(block, env, sf);
  } catch (e: any) {
    return {
      error: e.message,
      at: e instanceof LuaRuntimeError ? e.sf?.astCtx?.from : undefined,
      log: luaValueToJS(env.get("log"), sf),
    };
  }
  return {
    result: luaValueToJS(env.get("result"), sf),
    log: luaValueToJS(env.get("log"), sf),
  };
}

/** Runs `code` in every mode; all must agree with the sync run. */
async function sameInEveryMode(code: string) {
  const expected = await runMode(code, "sync");
  for (const mode of MODES.slice(1)) {
    expect({ mode, ...(await runMode(code, mode)) }).toEqual({
      mode,
      ...expected,
    });
  }
  return expected;
}

// A proxy over `data` whose reads, writes and length go through logging
// metamethods that pass their result through maybe()
const PROXY = `
  log = {}
  local function L(s) log[#log + 1] = s end
  local function proxy(data)
    return setmetatable({}, {
      __index = function(_, k) L("get " .. tostring(k)) return maybe(data[k]) end,
      __newindex = function(_, k, v)
        L("set " .. tostring(k) .. "=" .. tostring(v))
        maybe(nil)
        data[k] = v
      end,
      __len = function() L("len") return maybe(#data) end,
    }), data
  end
`;

describe("same results and side-effect order whether Promises appear or not", () => {
  test("table.insert (append and positional) through metamethods", async () => {
    const r = await sameInEveryMode(`${PROXY}
      local p, d = proxy({ "a", "b", "c" })
      table.insert(p, "d")
      table.insert(p, 2, "x")
      result = d`);
    expect(r.result).toEqual(["a", "x", "b", "c", "d"]);
  });

  test("table.remove, table.move, table.unpack, table.concat", async () => {
    const r = await sameInEveryMode(`${PROXY}
      local p, d = proxy({ "a", "b", "c", "d" })
      local removed = table.remove(p, 2)
      local q, e = proxy({})
      table.move(p, 1, 3, 2, q)
      local u1, u2 = table.unpack(p, 1, 2)
      result = { removed, d, e, u1, u2, table.concat(p, ","), table.concat(q, "-", 2, 3) }`);
    expect(r.result).toEqual([
      "b",
      ["a", "c", "d"],
      { 2: "a", 3: "c", 4: "d" },
      "a",
      "c",
      "a,c,d",
      "a-c",
    ]);
  });

  test("table.sort with a comparator", async () => {
    const r = await sameInEveryMode(`
      log = {}
      local t = { 5, 3, 8, 1, 9, 2, 7, 4, 6, 0 }
      table.sort(t, function(a, b)
        log[#log + 1] = a .. ":" .. b
        return maybe(a < b)
      end)
      result = { t, #log > 0 }`);
    expect((r.result as any[])[0]).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  test("table.sort through __index and __newindex, and its errors", async () => {
    await sameInEveryMode(`${PROXY}
      local p, d = proxy({ "c", "a", "b" })
      table.sort(p)
      local ok, err = pcall(table.sort, { 1, "x", 2 })
      result = { d, ok, err }`);
  });

  test("table.find", async () => {
    const r = await sameInEveryMode(`${PROXY}
      local p = proxy({ 4, 7, 10, 13 })
      local i, v = table.find(p, function(x)
        log[#log + 1] = "test " .. x
        return maybe(x > 8)
      end)
      result = { i, v }`);
    expect(r.result).toEqual([3, 10]);
  });

  test("string.gsub with a replacement function", async () => {
    const r = await sameInEveryMode(`
      log = {}
      local s, n = string.gsub("one two three", "%w+", function(w)
        log[#log + 1] = w
        if w == "two" then return maybe(nil) end
        return maybe(w:upper())
      end)
      result = { s, n }`);
    expect(r.result).toEqual(["ONE two THREE", 3]);
  });

  test("pairs honours an async __pairs; each through __index", async () => {
    await sameInEveryMode(`${PROXY}
      local t = setmetatable({}, { __pairs = function(t)
        log[#log + 1] = "__pairs"
        local i = 0
        return maybe(function()
          i = i + 1
          if i <= 3 then return maybe(i, i * 10) end
        end, t, nil)
      end })
      local out = {}
      for k, v in pairs(t) do out[#out + 1] = k .. "=" .. v end
      local p = proxy({ "x", "y" })
      for v in each(p) do out[#out + 1] = v end
      result = out`);
  });

  test("pcall and xpcall: results, errors thrown before or after a Promise, and <close>", async () => {
    const r = await sameInEveryMode(`
      log = {}
      local function closer(name)
        return setmetatable({}, { __close = function(_, err)
          log[#log + 1] = "close " .. name .. " " .. tostring(err)
          maybe(nil)
        end })
      end
      local a = { pcall(function(x, y) return maybe(x + y), "ok" end, 1, 2) }
      local b = { pcall(function() maybe(nil) error("late") end) }
      local c = { pcall(function() error("early") end) }
      local d = { pcall(function() error({ code = 7 }) end) }
      local e = { pcall(function()
        local x <close> = closer("e")
        maybe(nil)
        error("in body")
      end) }
      local f = { xpcall(function() error("boom") end, function(m)
        log[#log + 1] = "handler " .. m
        return maybe("handled: " .. m, 2)
      end) }
      local g = { xpcall(function(v) return maybe(v) end, print, 5) }
      result = { a, b, c, d[1], type(d[2]), e, f, g }`);
    const res = r.result as any[];
    expect(res[0]).toEqual([true, 3, "ok"]);
    expect(res[1][0]).toBe(false);
    expect(res[2][0]).toBe(false);
    expect(res[6][0]).toBe(false);
    expect(res[7]).toEqual([true, 5]);
  });

  test("assert passes its arguments or raises its message", async () => {
    const r = await sameInEveryMode(`
      log = {}
      local a = { assert(maybe(1), "m", 3) }
      local b = { pcall(function() assert(maybe(false), "custom") end) }
      local c = { pcall(function() assert(maybe(nil)) end) }
      local d = { pcall(function() assert(maybe(false), { why = 1 }) end) }
      result = { a, b, c, d[1], type(d[2]) }`);
    expect(r.result).toEqual([
      [1, "m", 3],
      [false, "custom"],
      [false, "assertion failed!"],
      false,
      "table",
    ]);
  });

  test("an error escaping a builtin keeps its message and position", async () => {
    const r = await sameInEveryMode(`${PROXY}
      local p = proxy({ "a", {}, "c" })
      table.concat(p, ",")`);
    expect(r.error).toBe(
      "invalid value (table) at index 2 in table for 'concat'",
    );
  });

  test("a plain JS error from gsub keeps its message and position", async () => {
    const r = await sameInEveryMode(`
      log = {}
      local function f() return string.gsub("abc", "b", "%x") end
      f()`);
    expect(r.error).toBe("invalid use of '%' in replacement string");
  });
});

describe("a plain value when nothing async happens", () => {
  const env = luaBuildStandardEnv();
  const sf = LuaStackFrame.createWithGlobalEnv(env);
  const g = (name: string) => {
    const [a, b] = name.split(".");
    const v = env.get(a) as any;
    return b ? v.rawGet(b) : v;
  };
  const call = (name: string, ...args: any[]) => g(name).call(sf, ...args);
  const arr = () => new LuaTable([3, 1, 2]);
  const luaFn = (code: string) => {
    const block = parseBlock(`f = ${code}`, {});
    const e = new LuaEnv(env);
    evalStatement(block, e, LuaStackFrame.createWithGlobalEnv(e));
    const f = e.get("f");
    expect(f).toBeInstanceOf(LuaFunction);
    return f;
  };
  const asyncFn = new LuaBuiltinFunction((_sf, v) => Promise.resolve(v));
  const asyncLess = new LuaBuiltinFunction((_sf, a, b) =>
    Promise.resolve(a < b),
  );

  const plain: [string, () => any[]][] = [
    ["print", () => ["a", 1, null]],
    ["assert", () => [true, "m"]],
    ["pcall", () => [luaFn("function(x) return x end"), 1]],
    ["pcall", () => [luaFn("function() error('x') end")]],
    [
      "xpcall",
      () => [
        luaFn("function() error('x') end"),
        luaFn("function(m) return m end"),
      ],
    ],
    ["some", () => [""]],
    ["some", () => [new LuaTable()]],
    ["table.insert", () => [arr(), 4]],
    ["table.insert", () => [arr(), 1, 4]],
    ["table.concat", () => [arr(), ","]],
    ["table.remove", () => [arr(), 1]],
    ["table.move", () => [arr(), 1, 2, 2]],
    ["table.sort", () => [arr()]],
    ["table.sort", () => [arr(), luaFn("function(a, b) return a > b end")]],
    ["table.pack", () => [1, 2]],
    ["table.unpack", () => [arr()]],
    ["table.find", () => [arr(), luaFn("function(v) return v == 2 end")]],
    [
      "string.gsub",
      () => ["abc", "b", luaFn("function(s) return s:upper() end")],
    ],
    ["string.gsub", () => ["abc", "b", "x"]],
  ];
  for (const [name, args] of plain) {
    test(`${name} returns a plain value`, () => {
      expect(isPromise(call(name, ...args()))).toBe(false);
    });
  }

  test("pairs' and each's iterators return plain values", () => {
    const t = new LuaTable({ a: 1, b: 2 });
    const [iter] = (call("pairs", t) as LuaMultiRes).values;
    expect(isPromise((iter as any).call(sf, t, null))).toBe(false);
    const next = call("each", arr());
    expect(isPromise((next as any).call(sf))).toBe(false);
  });

  test("and a Promise once something they call returns one", async () => {
    const t = arr();
    const r = call("table.sort", t, asyncLess);
    expect(isPromise(r)).toBe(true);
    expect((await r).toJSArray()).toEqual([1, 2, 3]);
    const p = call("pcall", asyncFn, 9);
    expect(isPromise(p)).toBe(true);
    expect((await p).values).toEqual([true, 9]);
    const s = call("string.gsub", "abc", "b", asyncFn);
    expect(isPromise(s)).toBe(true);
    expect((await s).values).toEqual(["abc", 1]);
    // A JS object property that is a Promise
    const o = { a: Promise.resolve(1) };
    const [iter] = (call("pairs", o) as LuaMultiRes).values;
    const v = (iter as any).call(sf, o, null);
    expect(isPromise(v)).toBe(true);
    expect((await v).values).toEqual(["a", 1]);
  });

  test("a plain JS error still comes back as a rejection, not a throw", async () => {
    const r = call("string.gsub", "abc", "b", "%x");
    expect(isPromise(r)).toBe(true);
    await expect(r).rejects.toThrow("invalid use of '%' in replacement string");
  });

  test("Lua errors throw synchronously", () => {
    expect(() => call("assert", false, "nope")).toThrow("nope");
    expect(() => call("table.concat", new LuaTable([1, {}]))).toThrow(
      "invalid value",
    );
  });
});

describe("tostring and friends on tables", () => {
  test("same text and side-effect order whether __tostring returns a Promise or not", async () => {
    const r = await sameInEveryMode(`
      log = {}
      local mt = { __tostring = function(t)
        log[#log + 1] = "ts " .. t.name
        return maybe("<" .. t.name .. ">")
      end }
      local a = setmetatable({ name = "a" }, mt)
      local b = setmetatable({ name = "b" }, mt)
      local nested = { a, { b, x = a }, y = "s", [true] = 1 }
      result = {
        tostring(nested),
        -- One table per call: string.format and print stringify their
        -- arguments concurrently, so with several async __tostring calls
        -- their order depends on Promise timing (it always did)
        string.format("%s|%s", nested, "b"),
        tostring({}),
        tostring({ 1, 2.5, "x", { {} } }),
      }`);
    expect(r.result).toEqual([
      "{y = s, <a>, {x = <a>, <b>}, [true] = 1}",
      "{y = s, <a>, {x = <a>, <b>}, [true] = 1}|b",
      "{}",
      "{1, 2.5, x, {{}}}",
    ]);
  });

  test("__tostring returning a non-string raises the same error", async () => {
    const r = await sameInEveryMode(`
      log = {}
      local t = setmetatable({}, { __tostring = function() return maybe(1) end })
      result = { pcall(tostring, { t }) }`);
    expect(r.result).toEqual([false, "'__tostring' must return a string"]);
  });

  test("plain values, and a Promise only when __tostring returns one", async () => {
    const sf = LuaStackFrame.lostFrame;
    const t = new LuaTable({ a: 1 });
    await t.set(1, new LuaTable([1, 2]), sf);
    expect(luaToString(t)).toBe("{a = 1, {1, 2}}");
    const js = { a: [1, { b: 2 }], c: "x" } as any;
    js.self = js;
    expect(luaToString(js)).toBe(
      "{a = {1, {b = 2}}, c = x, self = <circular reference>}",
    );
    const mt = new LuaTable({
      __tostring: new LuaBuiltinFunction(() => Promise.resolve("P")),
    });
    const p = new LuaTable();
    p.metatable = mt;
    const r = luaToString(new LuaTable([p]));
    expect(isPromise(r)).toBe(true);
    expect(await r).toBe("{P}");
  });

  test("toStringAsync still always returns a Promise", async () => {
    const r = new LuaTable({ a: 1 }).toStringAsync();
    expect(isPromise(r)).toBe(true);
    expect(await r).toBe("{a = 1}");
  });
});

describe("spacelua.interpolate", () => {
  test("same text, order and errors whether expressions return Promises or not", async () => {
    const r = await sameInEveryMode(`
      log = {}
      local function L(s) log[#log + 1] = s return s end
      local E = { x = 1.5, y = "s", L = L, maybe = maybe }
      local a = spacelua.interpolate("x=\${L(maybe(x))}, t=\${maybe({1, 2})}, s=\${L(y)}!", E)
      local b = { pcall(spacelua.interpolate, "\${L('one')} \${maybe(nil) .. 1}", E) }
      local c = { pcall(spacelua.interpolate, "\${unclosed", E) }
      result = { a, b, c }`);
    expect(r.result).toEqual([
      "x=1.5, t=1\n2, s=s!",
      [
        false,
        'Error evaluating "maybe(nil) .. 1": attempt to concatenate a nil value',
      ],
      [false, "Unclosed interpolation expression"],
    ]);
    expect(r.log).toEqual([1.5, "s", "one"]);
  });

  test("returns a plain value when nothing async happens", async () => {
    const env = luaBuildStandardEnv();
    const sf = LuaStackFrame.createWithGlobalEnv(env);
    const interpolate = (env.get("spacelua") as LuaTable).rawGet("interpolate");
    const plain = interpolate.call(
      sf,
      "a ${x} ${1 + 1}",
      new LuaTable({ x: "y" }),
    );
    expect(plain).toBe("a y 2");
    const asyncFn = new LuaBuiltinFunction((_sf, v) => Promise.resolve(v));
    const p = interpolate.call(sf, "a ${f(3)}", new LuaTable({ f: asyncFn }));
    expect(isPromise(p)).toBe(true);
    expect(await p).toBe("a 3");
  });
});

// The quicksort table.sort used before it was sync-first (util.ts
// asyncQuickSort and getPivot, as they were): the reference for results and
// comparison order. Each await unwinds the stack, so it never overflowed.
async function referencePivot(
  x: any,
  y: any,
  z: any,
  compare: (a: any, b: any) => Promise<number>,
) {
  if ((await compare(x, y)) < 0) {
    if ((await compare(y, z)) < 0) return y;
    if ((await compare(z, x)) < 0) return x;
    return z;
  }
  if ((await compare(y, z)) > 0) return y;
  if ((await compare(z, x)) > 0) return x;
  return z;
}

async function referenceQuickSort(
  arr: any[],
  compare: (a: any, b: any) => Promise<number>,
  left = 0,
  right = arr.length - 1,
): Promise<any[]> {
  if (left < right) {
    let i = left;
    let j = right;
    const pivot = await referencePivot(
      arr[i],
      arr[i + Math.floor((j - i) / 2)],
      arr[j],
      compare,
    );
    while (true) {
      while ((await compare(arr[i], pivot)) < 0) i++;
      while ((await compare(pivot, arr[j])) < 0) j--;
      if (i >= j) break;
      const tmp = arr[i];
      arr[i] = arr[j];
      arr[j] = tmp;
      i++;
      j--;
    }
    await referenceQuickSort(arr, compare, left, i - 1);
    await referenceQuickSort(arr, compare, j + 1, right);
  }
  return arr;
}

describe("table.sort's quicksort", () => {
  test("sorts 5000 reverse-sorted values with a Lua comparator, like before", async () => {
    const n = 5000;
    // A Lua comparator maps to -1 (less) or 0: reverse input makes this
    // quicksort n - 1 ranges deep, which once overflowed the native stack.
    // Both sorts make 12.5 million comparisons, which can exceed 5s on CI.
    const ref: number[] = [];
    let refCount = 0;
    await referenceQuickSort(
      Array.from({ length: n }, (_, i) => n - i),
      async (a, b) => {
        refCount++;
        if (refCount % 997 === 0) ref.push(a, b);
        return a < b ? -1 : 0;
      },
    );
    const r = await runMode(
      `
      log = {}
      local t = {}
      for i = 1, ${n} do t[i] = ${n} - i + 1 end
      local count = 0
      table.sort(t, function(a, b)
        count = count + 1
        if count % 997 == 0 then log[#log + 1] = a log[#log + 1] = b end
        return a < b
      end)
      local ok = true
      for i = 1, ${n} do ok = ok and t[i] == i end
      result = { ok, count }`,
      "sync",
    );
    expect(r.result).toEqual([true, refCount]);
    expect(r.log).toEqual(ref);
  }, 30_000);

  test("a NaN or undefined comparator result stops a scan, as before", async () => {
    const { rpQuickSort } = await import("../util.ts");
    const values = Array.from({ length: 200 }, (_, i) => (i * 7919) % 211);
    const odd = (a: number, b: number) =>
      (a + b) % 5 === 0
        ? Number.NaN
        : (a + b) % 7 === 0
          ? (undefined as any)
          : a - b;
    const calls: number[] = [];
    const expected = await referenceQuickSort(values.slice(), async (a, b) => {
      calls.push(a, b);
      return odd(a, b);
    });
    const got: number[] = [];
    const sorted = rpQuickSort(values.slice(), (a, b) => {
      got.push(a, b);
      return odd(a, b);
    });
    expect(sorted).toEqual(expected);
    expect(got).toEqual(calls);
    // And with every comparison a Promise
    const gotAsync: number[] = [];
    const sortedAsync = await rpQuickSort(values.slice(), (a, b) => {
      gotAsync.push(a, b);
      return Promise.resolve(odd(a, b));
    });
    expect(sortedAsync).toEqual(expected);
    expect(gotAsync).toEqual(calls);
  });
});
