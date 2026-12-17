import { test } from "vitest";
import { luaTestCases, runLuaTest } from "./lua_test_util.ts";

for (const { file, luaPath, opts } of luaTestCases()) {
  test(`[Lua] ${file}`, async () => {
    await runLuaTest(luaPath, opts);
  });
}
