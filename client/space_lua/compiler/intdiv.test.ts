// Integer % and // (compiled fast paths) must match the interpreter. The
// snapshot holds its result, recorded before it was removed, except four
// `%` results near ±2^53 where the interpreter was off: those now match
// reference Lua 5.4.
import { expect, test } from "vitest";
import { parseBlock } from "../parse.ts";
import { LuaEnv, LuaStackFrame } from "../runtime.ts";
import { luaBuildStandardEnv } from "../stdlib.ts";
import { evalStatement } from "./compile.ts";

const src = `
local out = {}
local vals = {-7, -6, -3, -1, 0, 1, 2, 3, 7, 9007199254740991, -9007199254740991}
for _, a in ipairs(vals) do
  for _, b in ipairs(vals) do
    if b ~= 0 then
      table.insert(out, tostring(a % b) .. "|" .. tostring(a // b) .. "|" .. math.type(a % b) .. "|" .. math.type(a // b))
    end
  end
end
local function z(x) return 1 / x end
table.insert(out, tostring(z(-4 % 2)) .. tostring(z(-4 // 8 * 0)))
return table.concat(out, ";")
`;

async function run() {
  const env = new LuaEnv(luaBuildStandardEnv());
  const sf = LuaStackFrame.createWithGlobalEnv(env);
  const r: any = await evalStatement(parseBlock(src, {}), env, sf);
  return JSON.stringify(r);
}

test("integer % and // match the interpreter", async () => {
  expect(await run()).toMatchSnapshot();
});
