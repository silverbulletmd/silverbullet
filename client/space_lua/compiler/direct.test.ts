import { expect, test } from "vitest";
import { makeLuaBudget } from "../budget.ts";
import { parseBlock } from "../parse.ts";
import {
  LuaBuiltinFunction,
  LuaEnv,
  LuaMultiRes,
  LuaRuntimeError,
  LuaStackFrame,
  LuaTable,
} from "../runtime.ts";
import { luaBuildStandardEnv } from "../stdlib.ts";
import { Compiler } from "./codegen.ts";
import { evalStatement } from "./compile.ts";

test("simple return expressions run without a generator, even with an async fallback", async () => {
  const env = new LuaEnv(luaBuildStandardEnv());
  const sf = LuaStackFrame.createWithGlobalEnv(env);
  const block = parseBlock(
    `
    function add(a, b) return a + b end
    function field(t) return t.x end
    function identity(x) return x end
  `,
    { ref: "Math@0" },
  );
  await evalStatement(block, env, sf);
  const add = env.get("add");
  const field = env.get("field");
  for (const fn of [add, field, env.get("identity")]) {
    expect(fn.compiled.direct).toBeTypeOf("function");
  }
  expect(add.call(sf, 2, 3)).toBe(5);
  const t = new LuaTable();
  t.metatable = new LuaTable();
  const later = new LuaBuiltinFunction(() =>
    Promise.resolve(new LuaMultiRes([42, 99])),
  );
  await t.metatable.rawSet("__add", later);
  await t.metatable.rawSet("__index", later);
  sf.threadState.budget = makeLuaBudget();
  expect(await add.call(sf, t, 3)).toBe(42);
  expect(await field.call(sf, t)).toBe(42);
  expect(sf.threadState.budget.awaited).toBe(true);
  await t.metatable.rawSet(
    "__index",
    new LuaBuiltinFunction(() => Promise.reject(new Error("lookup failed"))),
  );
  await expect(field.call(sf, t)).rejects.toBeInstanceOf(LuaRuntimeError);
});

test("a return that closes a local waits for its result before closing", async () => {
  const env = new LuaEnv(luaBuildStandardEnv());
  const sf = LuaStackFrame.createWithGlobalEnv(env);
  env.setLocal("later", new LuaBuiltinFunction(() => Promise.resolve(7)));
  const result = await evalStatement(
    parseBlock(
      `
    local log = ""
    local function get(t)
      local guard <close> = setmetatable({}, {__close = function() log = log .. "closed" end})
      return t.x
    end
    local x = get(setmetatable({}, {__index = function()
      local n = later()
      log = log .. "read"
      return n
    end}))
    return x, log
  `,
      {},
    ),
    env,
    sf,
  );
  expect(result.values).toEqual([7, "readclosed"]);
});

function compileSrc(lua: string): string {
  const block = parseBlock(lua, { ref: "direct_test" });
  const c = new Compiler();
  return c.compileFunctionBody(
    { type: "FunctionBody", parameters: [], block, ctx: block.ctx } as any,
    undefined,
    false,
    "chunk",
  );
}

test("plain local table uses gs/g/rawSet/length and stays direct", async () => {
  const lua = `
    local function make()
      local t = { a = 1 }
      t.b = 2
      t[1] = 10
      return #t, t.a, t.b, t[1], t.missing
    end
    return make()
  `;
  const src = compileSrc(lua);
  expect(src).toContain(".gs(");
  expect(src).toContain(".g(");
  expect(src).toContain(".rawSet(");
  expect(src).toContain(".length");
  expect(src).toContain("{direct:");
  expect(src).not.toContain("yield");

  const env = new LuaEnv(luaBuildStandardEnv());
  const sf = LuaStackFrame.createWithGlobalEnv(env);
  const res = (await evalStatement(parseBlock(lua, {}), env, sf)) as any;
  expect(res.values).toEqual([1, 1, 2, 10, null]);
});

test("escaped or closure-captured returned table keeps metamethod semantics", async () => {
  const escaped = `
    local t = { a = 1 }
    setmetatable(t, {
      __index = function() return 99 end,
      __newindex = function() end,
      __len = function() return 7 end,
    })
    t.b = 2
    return #t, t.a, t.b, t.missing
  `;
  expect(compileSrc(escaped)).not.toContain(".gs(");
  const env = new LuaEnv(luaBuildStandardEnv());
  const sf = LuaStackFrame.createWithGlobalEnv(env);
  const r1 = (await evalStatement(parseBlock(escaped, {}), env, sf)) as any;
  expect(r1.values).toEqual([7, 1, 99, 99]);

  const returnedWithClosure = `
    local function make()
      local t = {}
      local function get() return t.x end
      return t, get
    end
    local tbl, get = make()
    setmetatable(tbl, { __index = function() return 123 end })
    return get()
  `;
  expect(compileSrc(returnedWithClosure)).not.toContain(".gs(");
  const r2 = (await evalStatement(
    parseBlock(returnedWithClosure, {}),
    env,
    sf,
  )) as any;
  expect(r2.values).toEqual([123]);
});

test("plain table still rejects nil and NaN dynamic key writes", () => {
  const env = new LuaEnv(luaBuildStandardEnv());
  const sf = LuaStackFrame.createWithGlobalEnv(env);
  const nilKey = parseBlock("local t = {}; t[nil] = 1", { ref: "t" });
  expect(() => evalStatement(nilKey, env, sf)).toThrow(/table index is nil/);
  const nanKey = parseBlock("local t = {}; t[0/0] = 1", { ref: "t" });
  expect(() => evalStatement(nanKey, env, sf)).toThrow(/table index is NaN/);
});

test("alwaysSync cascades through immutable local functions via S0..S3", async () => {
  const lua = `
    local function f(x)
      local t = { v = x }
      return t.v
    end
    local function g(x)
      return f(x)
    end
    local function h()
      return g(42)
    end
    return h()
  `;
  const src = compileSrc(lua);
  expect(src).toContain("S1(");
  expect(src).toContain("S0(");
  expect(src).not.toContain("yield");

  const env = new LuaEnv(luaBuildStandardEnv());
  const sf = LuaStackFrame.createWithGlobalEnv(env);
  const res = (await evalStatement(parseBlock(lua, {}), env, sf)) as any;
  expect(res.values).toEqual([42]);
});

test("functions with loops or async calls are not marked alwaysSync", async () => {
  const loopLua = `
    local function count(n)
      local s = 0
      for i = 1, n do s = s + i end
      return s
    end
    return count(5)
  `;
  expect(compileSrc(loopLua)).not.toContain("S1(");

  const asyncLua = `
    local function getVal()
      return asyncFn()
    end
    local function caller()
      return getVal()
    end
    return caller()
  `;
  expect(compileSrc(asyncLua)).not.toContain("S0(");
  const env = new LuaEnv(luaBuildStandardEnv());
  env.setLocal("asyncFn", new LuaBuiltinFunction(() => Promise.resolve(99)));
  const sf = LuaStackFrame.createWithGlobalEnv(env);
  const res = (await evalStatement(parseBlock(asyncLua, {}), env, sf)) as any;
  expect(res.values).toEqual([99]);
});
