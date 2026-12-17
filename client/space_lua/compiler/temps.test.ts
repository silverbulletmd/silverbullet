// Temps are reused once the statement that took them has run (FnState).
// These programs keep loop state, `<close>` marks and goto state live across
// nested blocks full of temp-hungry expressions: any temp shared between the
// two would corrupt the outer one.
import { expect, test } from "vitest";
import { parseBlock } from "../parse.ts";
import { LuaBuiltinFunction, LuaEnv, LuaStackFrame } from "../runtime.ts";
import { luaBuildStandardEnv } from "../stdlib.ts";
import { evalStatement } from "./compile.ts";

async function run(src: string): Promise<any> {
  const env = new LuaEnv(luaBuildStandardEnv());
  // Async, so generated code yields mid-expression too
  env.setLocal("later", new LuaBuiltinFunction((_sf, v) => Promise.resolve(v)));
  const sf = LuaStackFrame.createWithGlobalEnv(env);
  const r: any = await evalStatement(parseBlock(src, { ref: "t" }), env, sf);
  return r.values;
}

test("loop state survives temp-hungry loop bodies", async () => {
  const [a, b, c, d] = await run(`
    local t = {x = {y = 2}}
    local acc = 0
    for i = 1, 10, 3 do
      local w = 0
      while w < (i % 4 + t.x.y) do
        w = w + 1
        acc = acc + (later(w) * t.x.y - (i // 2) + #"ab") % 7
      end
    end
    local n = 0
    repeat
      n = n + 1
      for k, v in pairs({p = 1, q = later(2)}) do
        acc = acc + v * (n + #k) + (t.x.y > 1 and 1 or 0)
      end
    until n >= 3 and acc > 0
    local s = 0
    for _, v in ipairs({1, 2, 3}) do
      for _, u in ipairs({later(10), 20}) do
        s = s + v * u + t.x.y
      end
    end
    return acc, n, s, w
  `);
  // Recorded from the compiler before temps were reused
  expect([a, b, c, d]).toEqual([76, 3, 192, null]);
});

test("<close> marks and goto state survive nested temps", async () => {
  const [log, count] = await run(`
    local log = {}
    local function closer(name)
      return setmetatable({}, {__close = function() table.insert(log, name) end})
    end
    do
      local a <close> = closer("a")
      local t = {v = later(1)}
      for i = 1, 2 do
        local b <close> = closer("b" .. i + t.v * 0)
        table.insert(log, tostring(i * t.v + #log))
      end
    end
    local count = 0
    ::top::
    count = count + (later(1) + 0 * #log)
    if count < 5 then
      local z = {count * 2, count + 1}
      if z[1] + z[2] > 0 then goto top end
    end
    return table.concat(log, ","), count
  `);
  expect(log).toBe("1,b1,4,b2,a");
  expect(count).toBe(5);
});

test("named methods await __newindex like ordinary assignments", async () => {
  expect(
    await run(`
local done = false
local box = setmetatable({}, {__newindex = function(t,k,v) later(1) done=true end})
function box:extra() return 5 end
return done`),
  ).toEqual([true]);
});
