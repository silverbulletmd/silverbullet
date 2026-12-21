// Lua stack traces: the `sf.parent` chain the Workbench renders as frames,
// with each frame's ref and source range.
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

// What each case returns, or the error it raises
const expected: Record<string, string> = {
  "nested calls":
    '{"lua":true,"message":"attempt to index a nil value (field \'missing\')","frames":["Test Page@10:32-47","Test Page@10:84-92","Test Page@10:125-135","Test Page@10:140-147"]}',
  "method call":
    '{"lua":true,"message":"attempt to index a nil value (field \'x\')","frames":["Test Page@10:59-67","Test Page@10:72-98"]}',
  "through async":
    '{"lua":true,"message":"attempt to perform arithmetic on a table value","frames":["Test Page@10:50-56","Test Page@10:87-90","Test Page@10:95-98"]}',
  "error()":
    '{"lua":true,"message":"custom failure","frames":["Test Page@10:78-87","Test Page@10:92-100"]}',
  "inside pcall then rethrow":
    '{"lua":true,"message":"attempt to concatenate a nil value","frames":["Test Page@10:29-39","Test Page@10:94-99","Test Page@10:104-111"]}',
  "callback from builtin":
    '{"lua":true,"message":"attempt to index a number value","frames":["Test Page@10:57-60"]}',
};

for (const [name, src] of Object.entries(cases)) {
  test(`Lua stack trace: ${name}`, async () => {
    const result = await run(src);
    if (process.env.PEEK) console.log(name, "=>", result);
    expect(result).toBe(expected[name]);
  });
}
