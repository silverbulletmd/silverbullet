// Integer % and // (the compiled fast paths): value and math.type for every
// pair of operands, including negatives and ±(2^53 - 1), the largest exact
// integers.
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
  return r.values[0].split(";");
}

// "a % b|a // b|type|type" for each pair, then 1/x of two zero results
const expected = [
  "0|1|integer|integer",
  "-1|1|integer|integer",
  "-1|2|integer|integer",
  "0|7|integer|integer",
  "0|-7|integer|integer",
  "1|-4|integer|integer",
  "2|-3|integer|integer",
  "0|-1|integer|integer",
  "9007199254740984|-1|integer|integer",
  "-7|0|integer|integer",
  "-6|0|integer|integer",
  "0|1|integer|integer",
  "0|2|integer|integer",
  "0|6|integer|integer",
  "0|-6|integer|integer",
  "0|-3|integer|integer",
  "0|-2|integer|integer",
  "1|-1|integer|integer",
  "9007199254740985|-1|integer|integer",
  "-6|0|integer|integer",
  "-3|0|integer|integer",
  "-3|0|integer|integer",
  "0|1|integer|integer",
  "0|3|integer|integer",
  "0|-3|integer|integer",
  "1|-2|integer|integer",
  "0|-1|integer|integer",
  "4|-1|integer|integer",
  "9007199254740988|-1|integer|integer",
  "-3|0|integer|integer",
  "-1|0|integer|integer",
  "-1|0|integer|integer",
  "-1|0|integer|integer",
  "0|1|integer|integer",
  "0|-1|integer|integer",
  "1|-1|integer|integer",
  "2|-1|integer|integer",
  "6|-1|integer|integer",
  "9007199254740990|-1|integer|integer",
  "-1|0|integer|integer",
  "0|0|integer|integer",
  "0|0|integer|integer",
  "0|0|integer|integer",
  "0|0|integer|integer",
  "0|0|integer|integer",
  "0|0|integer|integer",
  "0|0|integer|integer",
  "0|0|integer|integer",
  "0|0|integer|integer",
  "0|0|integer|integer",
  "-6|-1|integer|integer",
  "-5|-1|integer|integer",
  "-2|-1|integer|integer",
  "0|-1|integer|integer",
  "0|1|integer|integer",
  "1|0|integer|integer",
  "1|0|integer|integer",
  "1|0|integer|integer",
  "1|0|integer|integer",
  "-9007199254740990|-1|integer|integer",
  "-5|-1|integer|integer",
  "-4|-1|integer|integer",
  "-1|-1|integer|integer",
  "0|-2|integer|integer",
  "0|2|integer|integer",
  "0|1|integer|integer",
  "2|0|integer|integer",
  "2|0|integer|integer",
  "2|0|integer|integer",
  "-9007199254740989|-1|integer|integer",
  "-4|-1|integer|integer",
  "-3|-1|integer|integer",
  "0|-1|integer|integer",
  "0|-3|integer|integer",
  "0|3|integer|integer",
  "1|1|integer|integer",
  "0|1|integer|integer",
  "3|0|integer|integer",
  "3|0|integer|integer",
  "-9007199254740988|-1|integer|integer",
  "0|-1|integer|integer",
  "-5|-2|integer|integer",
  "-2|-3|integer|integer",
  "0|-7|integer|integer",
  "0|7|integer|integer",
  "1|3|integer|integer",
  "1|2|integer|integer",
  "0|1|integer|integer",
  "7|0|integer|integer",
  "-9007199254740984|-1|integer|integer",
  "-4|-1286742750677285|integer|integer",
  "-5|-1501199875790166|integer|integer",
  "-2|-3002399751580331|integer|integer",
  "0|-9007199254740991|integer|integer",
  "0|9007199254740991|integer|integer",
  "1|4503599627370495|integer|integer",
  "1|3002399751580330|integer|integer",
  "3|1286742750677284|integer|integer",
  "0|1|integer|integer",
  "0|-1|integer|integer",
  "-3|1286742750677284|integer|integer",
  "-1|1501199875790165|integer|integer",
  "-1|3002399751580330|integer|integer",
  "0|9007199254740991|integer|integer",
  "0|-9007199254740991|integer|integer",
  "1|-4503599627370496|integer|integer",
  "2|-3002399751580331|integer|integer",
  "4|-1286742750677285|integer|integer",
  "0|-1|integer|integer",
  "0|1|integer|integer",
  "infinf",
];

test("integer % and // give Lua's values and types", async () => {
  expect(await run()).toEqual(expected);
});
