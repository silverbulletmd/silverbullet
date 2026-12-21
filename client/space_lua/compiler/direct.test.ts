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
