// Regressions found by async shadow mode (async_shadow.test.ts): each case runs
// with `async(v)`, a native that returns `v` as a resolved Promise, so the
// value takes the await path even without the shadow mode's patches.
import { expect, test } from "vitest";
import { parseBlock } from "../parse.ts";
import { LuaEnv, LuaNativeJSFunction, LuaStackFrame } from "../runtime.ts";
import { luaBuildStandardEnv } from "../stdlib.ts";
import { evalStatement } from "./compile.ts";

async function run(code: string): Promise<LuaEnv> {
  const chunk = parseBlock(code, {});
  const env = new LuaEnv(luaBuildStandardEnv());
  env.set("async", new LuaNativeJSFunction((v) => Promise.resolve(v)));
  const sf = LuaStackFrame.createWithGlobalEnv(env, chunk.ctx);
  await evalStatement(chunk, env, sf);
  return env;
}

test("~= negates an __eq metamethod that returns a Promise", async () => {
  const env = await run(`
    local mt = { __eq = function(a, b) return async(a.v == b.v) end }
    local a = setmetatable({ v = 1 }, mt)
    local b = setmetatable({ v = 2 }, mt)
    local c = setmetatable({ v = 1 }, mt)
    r = { a == b, a ~= b, a == c, a ~= c }
  `);
  const r = env.get("r") as any;
  expect([r.get(1), r.get(2), r.get(3), r.get(4)]).toEqual([
    false,
    true,
    true,
    false,
  ]);
});
