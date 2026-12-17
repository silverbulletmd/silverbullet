// Reruns every `*_test.lua` in async shadow mode (see async_shadow.ts):
// every function call result is wrapped in a resolved Promise, so the await
// paths of compiled code run. The scripts assert their own results, so
// passing here means async mode agrees with sync mode.
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { luaTestCases, runLuaTest } from "../lua_test_util.ts";
import { parseBlock } from "../parse.ts";
import { isPromise } from "../rp.ts";
import {
  LuaBuiltinFunction,
  LuaEnv,
  LuaNativeJSFunction,
  LuaStackFrame,
} from "../runtime.ts";
import { luaBuildStandardEnv } from "../stdlib.ts";
import { setAsyncShadow } from "../compiler_tests/async_shadow.ts";
import { compileChunkEntry, evalChunkEntry } from "./chunk_entry.ts";
import { evalStatement, runChunk } from "./compile.ts";
import * as rt from "./rt.ts";

vi.mock("./rt.ts", async (importOriginal) => {
  const { shadowRt } = await import("../compiler_tests/async_shadow.ts");
  return shadowRt(await importOriginal<typeof import("./rt.ts")>());
});

const nativeClasses = { LuaBuiltinFunction, LuaNativeJSFunction };
beforeAll(() => setAsyncShadow(true, nativeClasses));
afterAll(() => setAsyncShadow(false, nativeClasses));

test("async shadow mode is active", async () => {
  const chunk = parseBlock(
    `local function id(x) return x end
     local t = setmetatable({}, { __index = function(_, k) return k .. "!" end })
     result = { tostring(1), id(2), t.a }`,
    {},
  );
  const env = new LuaEnv(luaBuildStandardEnv());
  const sf = LuaStackFrame.createWithGlobalEnv(env, chunk.ctx);
  const r = evalStatement(chunk, env, sf);
  expect(isPromise(r)).toBe(true);
  await r;
  const result = env.get("result") as any;
  expect([result.get(1), result.get(2), result.get(3)]).toEqual(["1", 2, "a!"]);
});

test("async shadow mode reaches chunk entries (helpers from rt.$)", async () => {
  // Only a Lua-to-Lua call: builtins are wrapped at their class anyway
  const code = `local function id(x) return x end
     result = { id(1), id(2) }`;
  const ref = "Shadow/Entry@0";
  const source = compileChunkEntry(parseBlock(code, { ref }), code).source();
  const { factory, ctx } = evalChunkEntry(source!)(rt, ref, code);
  const env = new LuaEnv(luaBuildStandardEnv());
  const sf = LuaStackFrame.createWithGlobalEnv(env, ctx);
  const r = runChunk(factory, ctx, env, sf);
  expect(isPromise(r)).toBe(true);
  await r;
  const result = env.get("result") as any;
  expect([result.get(1), result.get(2)]).toEqual([1, 2]);
});

for (const { file, luaPath, opts } of luaTestCases()) {
  test(`[Lua async] ${file}`, async () => {
    await runLuaTest(luaPath, opts);
  });
}
