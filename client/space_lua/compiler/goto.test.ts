// goto and labels: continue patterns, jumps out of nested loops, closures
// across jumps, and the compile errors for invisible or duplicate labels.
import { expect, test } from "vitest";
import { parseBlock } from "../parse.ts";
import { LuaBuiltinFunction, LuaEnv, LuaStackFrame } from "../runtime.ts";
import { luaBuildStandardEnv } from "../stdlib.ts";
import { evalStatement } from "./compile.ts";

const cases: Record<string, string> = {
  "continue in a numeric for": `
    local out = {}
    for i = 1, 6 do
      if i % 2 == 0 then goto continue end
      table.insert(out, i)
      ::continue::
    end
    return table.concat(out, ",")`,
  "continue in while and repeat": `
    local out, i = {}, 0
    while i < 5 do
      i = i + 1
      if i == 3 then goto next end
      table.insert(out, "w" .. i)
      ::next::
    end
    local j = 0
    repeat
      j = j + 1
      if j == 2 then goto skip end
      table.insert(out, "r" .. j)
      ::skip::
    until j >= 4
    return table.concat(out, ",")`,
  "backward goto as a loop": `
    local n = 0
    ::top::
    n = n + 1
    if n < 10 then goto top end
    return n`,
  "goto out of nested loops": `
    local found
    for i = 1, 5 do
      for j = 1, 5 do
        if i * j == 12 then found = i .. "x" .. j goto done end
      end
    end
    ::done::
    return found`,
  "goto out of a nested block into an outer one": `
    local out = {}
    do
      do
        table.insert(out, "a")
        goto outer
      end
      table.insert(out, "never")
    end
    ::outer::
    table.insert(out, "b")
    return table.concat(out, ",")`,
  "closures across a backward jump": `
    local fs, k = {}, 0
    ::again::
    local v = k * 10
    fs[#fs + 1] = function() return v end
    k = k + 1
    if k < 3 then goto again end
    return fs[1](), fs[2](), fs[3](), v`,
  "local function in a labelled block": `
    local n = 0
    ::top::
    local function bump() n = n + 1 end
    bump()
    if n < 3 then goto top end
    return n`,
  "goto to a label at the end past locals": `
    local r = "start"
    do
      if true then goto finish end
      local x = 1
      r = "unreached" .. x
      ::finish::
    end
    return r`,
  "goto inside a function, async calls around it": `
    local function f(limit)
      local acc = 0
      local i = 0
      ::loop::
      i = i + 1
      acc = acc + asyncEcho(i)
      if i < limit then goto loop end
      return acc
    end
    return f(5), f(1)`,
  "goto with close": `
    local log = {}
    local function closer(name)
      return setmetatable({}, { __close = function() table.insert(log, "close " .. name) end })
    end
    do
      local a <close> = closer("a")
      table.insert(log, "body")
      goto out
    end
    ::out::
    table.insert(log, "after")
    return table.concat(log, ",")`,
  "labels without goto are ignored": `
    local x = 1
    ::here::
    x = x + 1
    ::there::
    return x`,
  "error: no visible label": `
    local a = 1
    goto nowhere
    return a`,
  "error: jump into the scope of a local": `
    goto inside
    local x = 1
    ::inside::
    print(x)`,
  "error: duplicate label with a goto": `
    ::a::
    ::a::
    goto a`,
  "error: duplicate label without a goto": `
    local x = 1
    do
      ::b::
      ::b::
    end
    return x`,
  "error: label in a nested function is not visible": `
    local function f()
      ::inner::
    end
    goto inner`,
  "goto in a function, label in another function": `
    local function g() goto out end
    ::out::
    return "ok"`,
};

async function run(src: string) {
  const std = luaBuildStandardEnv();
  std.setLocal(
    "asyncEcho",
    new LuaBuiltinFunction((_sf, v) => Promise.resolve(v)),
  );
  const env = new LuaEnv(std);
  const sf = LuaStackFrame.createWithGlobalEnv(env);
  try {
    const r: any = await evalStatement(
      parseBlock(src, { ref: "Goto Test@0" }),
      env,
      sf,
    );
    return JSON.stringify(r?.values ?? r);
  } catch (e: any) {
    return `error: ${e?.message} @${e?.sf?.astCtx?.from}`;
  }
}

// What each case returns, or the error it raises
const expected: Record<string, string> = {
  "continue in a numeric for": '["1,3,5"]',
  "continue in while and repeat": '["w1,w2,w4,w5,r1,r3,r4"]',
  "backward goto as a loop": "[10]",
  "goto out of nested loops": '["3x4"]',
  "goto out of a nested block into an outer one": '["a,b"]',
  "closures across a backward jump": "[20,20,20,20]",
  "local function in a labelled block": "[3]",
  "goto to a label at the end past locals": '["start"]',
  "goto inside a function, async calls around it": "[15,1]",
  "goto with close": '["body,close a,after"]',
  "labels without goto are ignored": "[2]",
  "error: no visible label": "error: no visible label 'nowhere' for goto @21",
  "error: jump into the scope of a local":
    "error: goto 'inside' jumps into the scope of a local variable @5",
  "error: duplicate label with a goto": "error: label 'a' already defined @15",
  "error: duplicate label without a goto":
    "error: label 'b' already defined @42",
  "error: label in a nested function is not visible":
    "error: no visible label 'inner' for goto @52",
  "goto in a function, label in another function": '["ok"]',
};

for (const [name, src] of Object.entries(cases)) {
  test(`goto: ${name}`, async () => {
    const result = await run(src);
    if (process.env.PEEK) console.log(name, "=>", result);
    expect(result).toBe(expected[name]);
  });
}
