import { expect, test } from "vitest";
import { evalRuntimeLua, evalRuntimeLuaExpression } from "./runtime_eval.ts";
import { LuaEnv, LuaTable } from "./space_lua/runtime.ts";

test("globals assigned in a call do not reach the space env", async () => {
  const root = new LuaEnv();
  expect(await evalRuntimeLua("x = 1 return x", root)).toBe(1);
  expect(root.get("x")).toBe(null);
  expect(await evalRuntimeLua("return x", root)).toBe(null);
});

test("without isolation, globals assigned in a call reach the space env", async () => {
  const root = new LuaEnv();
  const shared = { isolateGlobals: false };
  await evalRuntimeLua("x = 1", root, shared);
  expect(root.get("x")).toBe(1);
  expect(await evalRuntimeLuaExpression("x", root, shared)).toBe(1);
});

test("space globals are readable and their tables mutable", async () => {
  const root = new LuaEnv();
  const t = new LuaTable();
  await t.rawSet("a", 1);
  root.setLocal("t", t);
  expect(await evalRuntimeLua("return t.a", root)).toBe(1);
  await evalRuntimeLua("t.b = 2", root);
  expect(t.rawGet("b")).toBe(2);
});

test("expression form", async () => {
  const root = new LuaEnv();
  expect(await evalRuntimeLuaExpression("1 + 1", root)).toBe(2);
});
