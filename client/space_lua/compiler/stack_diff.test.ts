// Lua stack traces (the `sf.parent` chain the Workbench renders as frames)
// must match the interpreter's. The snapshot holds the interpreter's results,
// recorded before it was removed; do not regenerate it.
import { expect, test } from "vitest";
import { parseBlock } from "../parse.ts";
import {
  LuaBuiltinFunction,
  LuaEnv,
  LuaRuntimeError,
  type LuaStackFrame,
  LuaStackFrame as SF,
} from "../runtime.ts";
import { luaBuildStandardEnv } from "../stdlib.ts";
import { evalStatement } from "./compile.ts";

const cases: Record<string, string> = {
  "nested calls": `
local function inner(t) return t.missing.field end
local function middle(t) return inner(t) + 1 end
function outer() return middle({}) end
outer()`,
  "method call": `
local Obj = {}
Obj.__index = Obj
function Obj:go() return self.x.y end
setmetatable({}, Obj):go()`,
  "through async": `
local function a() local v = asyncEcho(1) return v + {} end
local function b() return a() end
b()`,
  "error()": `
local function thrower() error("custom failure") end
local function caller() thrower() end
caller()`,
  "inside pcall then rethrow": `
local function bad() return nil .. "x" end
local ok, err = pcall(bad)
local function again() bad() end
again()`,
  "callback from builtin": `
local t = {3, 1, 2}
table.sort(t, function(a, b) return a.x < b end)`,
};

function frames(err: any): string[] {
  const out: string[] = [];
  for (let sf: LuaStackFrame | undefined = err?.sf; sf; sf = sf.parent) {
    const ctx = sf.astCtx;
    if (!ctx?.ref || ctx.from === undefined) break;
    out.push(`${ctx.ref}:${ctx.from}-${ctx.to}`);
  }
  return out;
}

async function run(src: string) {
  const std = luaBuildStandardEnv();
  std.setLocal(
    "asyncEcho",
    new LuaBuiltinFunction((_sf, v) => Promise.resolve(v)),
  );
  const env = new LuaEnv(std);
  const sf = SF.createWithGlobalEnv(env);
  try {
    await evalStatement(parseBlock(src, { ref: "Test Page@10" }), env, sf);
    return "no error";
  } catch (e: any) {
    return JSON.stringify({
      lua: e instanceof LuaRuntimeError,
      message: e.message,
      frames: frames(e),
    });
  }
}

for (const [name, src] of Object.entries(cases)) {
  test(`Lua stack trace (matches the recorded interpreter result): ${name}`, async () => {
    const result = await run(src);
    if (process.env.PEEK) console.log(name, "=>", result);
    expect(result).toMatchSnapshot();
  });
}
