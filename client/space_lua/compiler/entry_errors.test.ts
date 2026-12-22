// Error messages from compiled chunk entries, whose call and index shapes are
// rebuilt from the chunk's own source (error_sites.ts), against the in-memory
// compile paths that still carry their shapes.
import { afterEach, expect, test, vi } from "vitest";
import { parseBlock, parseExpressionString } from "../parse.ts";
import { LuaEnv, LuaRuntimeError, LuaStackFrame } from "../runtime.ts";
import { luaBuildStandardEnv } from "../stdlib.ts";
import { compileChunkEntry, evalChunkEntry } from "./chunk_entry.ts";
import {
  compileChunk,
  evalExpression,
  evalStatement,
  runChunk,
  setLuaSourceMaps,
} from "./compile.ts";
import * as rt from "./rt.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

async function errorOf(
  factory: any,
  ctx: any,
  env = new LuaEnv(luaBuildStandardEnv()),
): Promise<any> {
  const sf = LuaStackFrame.createWithGlobalEnv(env, ctx);
  try {
    await runChunk(factory, ctx, env, sf);
  } catch (e) {
    return e;
  }
  throw new Error("expected an error");
}

function entryOf(code: string, ref: string) {
  const source = compileChunkEntry(parseBlock(code, { ref }), code).source();
  expect(source).toBeDefined();
  return evalChunkEntry(source!);
}

const nilCases = [
  "f()",
  "local t = {}\nt.f()",
  "local t = {}\nt:m()",
  "local a = {b = {}}\na.b.c()",
  "local x\nreturn x.y",
  "local x\nlocal k = 'key'\nreturn x[k]",
  "return missing.y",
];

test("nil-call and nil-index messages match the in-memory path", async () => {
  const ref = "Page@0";
  for (const code of nilCases) {
    const block = parseBlock(code, { ref });
    const direct = await errorOf(compileChunk(block), block.ctx);
    const { factory, ctx } = entryOf(code, ref)(rt, ref, code);
    const fromEntry = await errorOf(factory, ctx);
    expect(fromEntry, code).toBeInstanceOf(LuaRuntimeError);
    expect(fromEntry.message, code).toBe(direct.message);
    expect(fromEntry.toPrettyString(code), code).toBe(
      direct.toPrettyString(code),
    );
    // The in-memory factory of an entry compile is built in entry mode too
    const inMemory = compileChunkEntry(parseBlock(code, { ref }), code);
    const fromInMemory = await errorOf(inMemory.factory, inMemory.ctx);
    expect(fromInMemory.message, code).toBe(direct.message);
    expect(fromInMemory.toPrettyString(code), code).toBe(
      direct.toPrettyString(code),
    );
  }
});

test("with source maps on, entry compiles keep their messages", async () => {
  const ref = "Maps@0";
  const cases: [code: string, message: string][] = [
    // Inside a nested local function
    [
      "local t = {}\nlocal function outer()\n  local function inner()\n    return t.a.b()\n  end\n  return inner()\nend\nouter()",
      "attempt to index a nil value (field 'a')",
    ],
    // A method call on nil
    ["local o\no:m()", "attempt to index a nil value (local 'o')"],
  ];
  setLuaSourceMaps(true);
  try {
    for (const [code, message] of cases) {
      const block = parseBlock(code, { ref });
      const direct = await errorOf(compileChunk(block), block.ctx);
      expect(direct.message, code).toBe(message);
      const entry = compileChunkEntry(parseBlock(code, { ref }), code);
      // Source maps on: no entry source, the in-memory factory runs
      expect(entry.source(), code).toBeUndefined();
      const fromEntry = await errorOf(entry.factory, entry.ctx);
      expect(fromEntry, code).toBeInstanceOf(LuaRuntimeError);
      expect(fromEntry.message, code).toBe(direct.message);
      expect(fromEntry.toPrettyString(code), code).toBe(
        direct.toPrettyString(code),
      );
    }
  } finally {
    setLuaSourceMaps(false);
  }
});

test("an entry run without its code falls back", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const code = "local t = {}\nt.f()";
  const { factory, ctx } = entryOf(code, "Page@0")(rt, "Page@0");
  const err = await errorOf(factory, ctx);
  expect(err).toBeInstanceOf(LuaRuntimeError);
  expect(err.message).toBe("attempt to call a nil value");
  expect(err.message).not.toContain("field 'f'");
  expect(warn).toHaveBeenCalledTimes(1);
});

test("a function from an old load describes the old code", async () => {
  const ref = "P@0";
  const env = new LuaEnv(luaBuildStandardEnv());
  const codeA = "local t = {}\nfunction go() return t.missing() end";
  const a = entryOf(codeA, ref)(rt, ref, codeA);
  await runChunk(
    a.factory,
    a.ctx,
    env,
    LuaStackFrame.createWithGlobalEnv(env, a.ctx),
  );
  const go = env.get("go");

  const codeB =
    "-- edited\nlocal other = {}\nfunction go() return other.gone.deeper() end";
  const b = entryOf(codeB, ref)(rt, ref, codeB);
  await runChunk(
    b.factory,
    b.ctx,
    env,
    LuaStackFrame.createWithGlobalEnv(env, b.ctx),
  );
  expect(env.get("go")).not.toBe(go);

  const sf = LuaStackFrame.createWithGlobalEnv(env, a.ctx);
  let err: any;
  try {
    await go.call(sf);
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(LuaRuntimeError);
  expect(err.message).toBe("attempt to call a nil value (field 'missing')");
});

test("two identical blocks on one page name their own ref", async () => {
  const code = "local t = {}\nt.f()";
  const entry = entryOf(code, "P@0");
  for (const ref of ["P@0", "P@100"]) {
    const { factory, ctx } = entry(rt, ref, code);
    const err = await errorOf(factory, ctx);
    expect(err.sf.astCtx.ref).toBe(ref);
    expect(err.message).toBe("attempt to call a nil value (field 'f')");
    expect(err.toPrettyString(code)).toContain(ref);
  }
});

test("in-memory paths keep their messages", async () => {
  const global = luaBuildStandardEnv();
  const env = new LuaEnv(global);
  const sf = LuaStackFrame.createWithGlobalEnv(global);
  const messages: string[] = [];
  const capture = async (fn: () => any) => {
    try {
      await fn();
    } catch (e: any) {
      messages.push(e.message);
      return;
    }
    throw new Error("expected an error");
  };

  // `${…}` expressions
  await capture(() =>
    evalExpression(parseExpressionString("nothing.here()"), env, sf),
  );
  await capture(() =>
    evalExpression(parseExpressionString("nothing.here"), env, sf),
  );
  // load()
  await capture(() =>
    evalStatement(
      parseBlock("local f = load('local t = {}\\nreturn t.f()')\nf()"),
      env,
      sf,
    ),
  );
  await capture(() =>
    evalStatement(
      parseBlock("local f = load('local x\\nreturn x.y')\nf()"),
      env,
      sf,
    ),
  );
  // A console snippet
  const snippet = parseBlock("t2 = {}\nt2.g()").statements;
  await capture(async () => {
    for (const s of snippet) await evalStatement(s, env, sf);
  });
  await capture(() =>
    evalStatement(parseBlock("local v = missing2.y").statements[0], env, sf),
  );

  expect(messages).toMatchInlineSnapshot(`
    [
      "attempt to index a nil value (global 'nothing')",
      "attempt to index a nil value (global 'nothing')",
      "attempt to call a nil value (field 'f')",
      "attempt to index a nil value (local 'x')",
      "attempt to call a nil value (field 'g')",
      "attempt to index a nil value (global 'missing2')",
    ]
  `);
});
