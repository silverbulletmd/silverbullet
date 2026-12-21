// Compiled Lua carries source maps: a JS stack frame inside compiled code,
// resolved through the script's source map the way DevTools does it, points
// at the Lua function's script, line and column.
import { SourceMapConsumer } from "source-map-js";
import { afterAll, beforeAll, expect, test } from "vitest";
import { parseBlock } from "../parse.ts";
import { LuaBuiltinFunction, LuaEnv, LuaStackFrame } from "../runtime.ts";
import { luaBuildStandardEnv } from "../stdlib.ts";
import { evalStatement, setLuaSourceMaps } from "./compile.ts";
import { generatedScript } from "./sourcemap.ts";

const code = `ctest = {}
function ctest.inner(n)
  local x = n * 2
  return jsTrace(x)
end

function ctest.outer(n)
  return ctest.inner(n + 1) + 1
end
local rows = {{v = 1}, {v = 2}}
function ctest.viaQuery()
  return query[[from r = rows where jsTrace(r.v) > 0]]
end
`;

let limit: number;
beforeAll(() => {
  limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 60;
});
afterAll(() => {
  Error.stackTraceLimit = limit;
  setLuaSourceMaps(false);
});

/** `fn (url:line:col)` frames in generated code, resolved via source maps. */
function resolve(stack: string): string[] {
  const out: string[] = [];
  for (const m of stack.matchAll(
    /at (.+?) \((sb-lua-gen:[^)]+):(\d+):(\d+)\)/g,
  )) {
    const [, fn, url, line, col] = m;
    const script = generatedScript(url)!;
    const b64 = script.match(/sourceMappingURL=data:[^,]+,(.*)$/m)?.[1];
    if (!b64) {
      out.push(`${fn} (no map)`);
      continue;
    }
    const map = JSON.parse(Buffer.from(b64, "base64").toString("utf8"));
    const pos = new SourceMapConsumer(map).originalPositionFor({
      line: +line,
      column: +col - 1,
      bias: SourceMapConsumer.GREATEST_LOWER_BOUND,
    });
    out.push(`${fn} ${pos.source}:${pos.line}:${(pos.column ?? 0) + 1}`);
  }
  return out;
}

async function stackOf(call: string, sourceMaps = true) {
  let captured = "";
  const std = luaBuildStandardEnv();
  std.setLocal(
    "jsTrace",
    new LuaBuiltinFunction(() => {
      captured = new Error("trace").stack!;
      return 1;
    }),
  );
  const env = new LuaEnv(std);
  const sf = LuaStackFrame.createWithGlobalEnv(env);
  setLuaSourceMaps(sourceMaps);
  await evalStatement(
    parseBlock(code, { ref: "Library/My Script@120" }),
    env,
    sf,
  );
  await evalStatement(parseBlock(call, { ref: "console#1" }), env, sf);
  return resolve(captured);
}

test("JS stack frames in compiled code map to Lua function, script and line", async () => {
  expect(await stackOf("ctest.outer(1)")).toEqual([
    "ctest.inner sb-lua:///Library/My%20Script@120.lua:4:10",
    "ctest.outer sb-lua:///Library/My%20Script@120.lua:8:10",
    // The calling chunk (console input) is compiled code too
    "chunk sb-lua:///console#1.lua:1:1",
  ]);
});

test("compiled query clauses map to the clause", async () => {
  // Called repeatedly: clauses compile after a few rows
  const frames = await stackOf("for i = 1, 6 do ctest.viaQuery() end");
  expect(frames).toContain(
    "query clause sb-lua:///Library/My%20Script@120.lua:12:37",
  );
});

test("without source maps, frames still name the Lua function", async () => {
  expect(await stackOf("ctest.outer(1)", false)).toEqual([
    "ctest.inner (no map)",
    "ctest.outer (no map)",
    "chunk (no map)",
  ]);
});
