import { expect, test, vi } from "vitest";
import { evalStatement } from "./compiler/compile.ts";
import { parseBlock } from "./parse.ts";
import { LuaStackFrame, LuaTable } from "./runtime.ts";
import { luaBuildStandardEnv } from "./stdlib.ts";

test("pairs iterates without converting its invariant state to JavaScript", async () => {
  const env = luaBuildStandardEnv();
  const rows = new LuaTable();
  for (let i = 1; i <= 100; i++) {
    const row = new LuaTable();
    await row.set("name", `Page ${i}`);
    await rows.set(`page${i}`, row);
  }
  env.set("rows", rows);
  const convert = vi.spyOn(rows, "toJS");
  const block = parseBlock(`
    count = 0
    for name, row in pairs(rows) do
      count = count + 1
      assert(row == rows[name])
    end
  `);
  await evalStatement(block, env, LuaStackFrame.createWithGlobalEnv(env));
  expect(env.get("count")).toBe(100);
  expect(convert.mock.calls.length).toBe(0);
});

test("pairs can traverse a self-referential table and retains its iterator state", async () => {
  const env = luaBuildStandardEnv();
  const block = parseBlock(`
    local t = {}
    t.self = t
    local iter, state, control = pairs(t)
    assert(state == t)
    assert(control == nil)
    local key, value = iter(state, control)
    assert(key == "self")
    assert(value == t)
    assert(iter(state, key) == nil)
    count = 0
    for k, v in pairs(t) do
      assert(k == "self")
      assert(v == t)
      count = count + 1
    end
  `);
  await evalStatement(block, env, LuaStackFrame.createWithGlobalEnv(env));
  expect(env.get("count")).toBe(1);
});

test("compiled pair loops avoid per-item calls through the public iterator", async () => {
  const env = luaBuildStandardEnv();
  const sf = LuaStackFrame.createWithGlobalEnv(env);
  const table = new LuaTable([1, 2, 3]);
  for (const name of ["ipairs", "pairs"]) {
    const [iter, state, first] = env.get(name).call(sf, table).values;
    env.set("iter", iter);
    env.set("state", state);
    env.set("first", first);
    const call = vi.spyOn(iter, "call");
    try {
      await evalStatement(
        parseBlock(`
        local saved = {}
        for k, v, extra in iter, state, first do
          assert(extra == nil)
          saved[k] = function() return v end
        end
        assert(saved[1]() == 1 and saved[2]() == 2 and saved[3]() == 3)
      `),
        env,
        sf,
      );
      expect(call).not.toHaveBeenCalled();
    } finally {
      call.mockRestore();
    }
  }
});

test("ipairs reads live values and awaits __index, even with nested loops", async () => {
  const env = luaBuildStandardEnv();
  env.set("later", (v: number) => Promise.resolve(v));
  await evalStatement(
    parseBlock(`
    local t = setmetatable({1}, {__index = function(t, i)
      if i == 3 then return later(3) end
    end})
    local sum = 0
    for i, v in ipairs(t) do
      if i == 1 then t[2] = false end
      for j, w in ipairs({10, 20}) do
        sum = sum + (v or 0) * w
      end
    end
    assert(sum == 120)
  `),
    env,
    LuaStackFrame.createWithGlobalEnv(env),
  );
});

test.each(["pairs", "ipairs"])(
  "%s awaits promise-valued table entries",
  async (name) => {
    const env = luaBuildStandardEnv();
    env.set("items", new LuaTable([Promise.resolve(42)]));
    await evalStatement(
      parseBlock(`
      for _, v in ${name}(items) do resolved = v == 42 end
    `),
      env,
      LuaStackFrame.createWithGlobalEnv(env),
    );
    expect(env.get("resolved")).toBe(true);
  },
);

test.each(["pairs", "each"])(
  "%s observes __index installed during iteration",
  async (name) => {
    const env = luaBuildStandardEnv();
    await evalStatement(
      parseBlock(`
      local items = {1, 2}
      local n = 0
      for ${name === "pairs" ? "_, v" : "v"} in ${name}(items) do
        n = n + 1
        if n == 1 then
          setmetatable(items, {__index = function() return 7 end})
          items[1], items[2] = nil, nil
        else
          observed = v
        end
      end
    `),
      env,
      LuaStackFrame.createWithGlobalEnv(env),
    );
    expect(env.get("observed")).toBe(7);
  },
);
