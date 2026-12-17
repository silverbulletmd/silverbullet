import { expect, test } from "vitest";
import { evalExpression } from "./compiler/compile.ts";
import { parseExpressionString } from "./parse.ts";
import { LuaEnv, LuaStackFrame, luaValueToJS } from "./runtime.ts";
import { luaBuildStandardEnv } from "./stdlib.ts";

async function rows(text: string): Promise<unknown[]> {
  const env = new LuaEnv(luaBuildStandardEnv());
  const sf = LuaStackFrame.createWithGlobalEnv(env);
  const result = await evalExpression(parseExpressionString(text), env, sf);
  return luaValueToJS(result, sf) as unknown[];
}

// Space Lua keeps whole-number floats (2.0, 4/2) as tagged values; a limit
// or offset given as one counts like the plain number
test("a float limit or offset counts like the integer it holds", async () => {
  const from = "from x = {10, 20, 30, 40}";
  expect(await rows(`query[[${from} limit 2.0]]`)).toEqual([10, 20]);
  expect(await rows(`query[[${from} limit 4 / 2]]`)).toEqual([10, 20]);
  expect(await rows(`query[[${from} limit 2, 1.0]]`)).toEqual([20, 30]);
  expect(await rows(`query[[${from} offset 2.0]]`)).toEqual([30, 40]);
});
