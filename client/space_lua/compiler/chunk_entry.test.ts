import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { parseBlock } from "../parse.ts";
import { LuaEnv, LuaRuntimeError, LuaStackFrame } from "../runtime.ts";
import { luaBuildStandardEnv } from "../stdlib.ts";
import {
  bundleSource,
  chunkModuleSource,
  compileChunkEntry,
  entryId,
  evalChunkEntry,
} from "./chunk_entry.ts";
import { ENTRY_PREAMBLE, PREAMBLE } from "./codegen_util.ts";
import {
  evalScript,
  generateChunk,
  runChunk,
  setLuaSourceMaps,
} from "./compile.ts";
import * as rt from "./rt.ts";

async function run(factory: any, ctx: any): Promise<any> {
  const env = new LuaEnv(luaBuildStandardEnv());
  const sf = LuaStackFrame.createWithGlobalEnv(env);
  try {
    const r: any = await runChunk(factory, ctx, env, sf);
    return { values: r?.values };
  } catch (e: any) {
    return { error: e };
  }
}

function sourceOf(code: string, ref: string): string {
  const source = compileChunkEntry(parseBlock(code, { ref }), code).source();
  expect(source).toBeDefined();
  return source!;
}

test("entry source is identical for the same code under different refs", () => {
  const code = `
local function f(t) return t.missing.field end
local ok, err = pcall(f, {})
local q = query[[from r = {{n = 1}, {n = 2}} where r.n >= 2 select r.n]]
return 1.5, -0.0, math.huge, err, #q
`;
  expect(sourceOf(code, "Library/A@10")).toBe(sourceOf(code, "Library/B@99"));
});

test("an entry runs like the directly compiled chunk", async () => {
  const ok = parseBlock("return 1 + 2", { ref: "Library/A@10" });
  const okEntry = compileChunkEntry(ok, "return 1 + 2");
  const loaded = evalChunkEntry(okEntry.source()!)(
    rt,
    "Library/A@10",
    "return 1 + 2",
  );
  expect(loaded.ctx).toEqual(ok.ctx);
  expect(await run(loaded.factory, loaded.ctx)).toEqual(
    await run(okEntry.factory, okEntry.ctx),
  );
  expect((await run(loaded.factory, loaded.ctx)).values).toEqual([3]);

  const badCode = "local t = nil\nreturn t.x";
  const bad = parseBlock(badCode, { ref: "Library/A@10" });
  const badEntry = compileChunkEntry(bad, badCode);
  const direct = (await run(badEntry.factory, badEntry.ctx)).error;
  const fromEntry = evalChunkEntry(badEntry.source()!)(
    rt,
    "Library/A@10",
    badCode,
  );
  const err = (await run(fromEntry.factory, fromEntry.ctx)).error;
  expect(err).toBeInstanceOf(LuaRuntimeError);
  expect(err.message).toBe(direct.message);
  expect(err.sf.astCtx).toEqual(direct.sf.astCtx);
  expect(err.sf.astCtx.ref).toBe("Library/A@10");
});

test("two identical blocks get their own refs", async () => {
  const code = "local t = nil\nreturn t.x";
  const entry = evalChunkEntry(sourceOf(code, "Library/A@10"));
  for (const ref of ["Library/A@10", "Library/A@200"]) {
    const { factory, ctx } = entry(rt, ref, code);
    expect(ctx.ref).toBe(ref);
    const err = (await run(factory, ctx)).error;
    expect(err.sf.astCtx.ref).toBe(ref);
  }
});

test("source has no sourceURL", () => {
  expect(sourceOf("return 1", "Library/A@10")).not.toContain("sourceURL");
});

test("source-mapped compiles have no entry", () => {
  setLuaSourceMaps(true);
  try {
    const block = parseBlock("return 1", { ref: "Library/A@10" });
    expect(compileChunkEntry(block, "return 1").source()).toBeUndefined();
  } finally {
    setLuaSourceMaps(false);
  }
});

test("entryId hashes UTF-8", () => {
  const cases: { page: string; code: string; id: string }[] = JSON.parse(
    readFileSync(
      new URL("../../../testdata/lua_entry_ids.json", import.meta.url),
      "utf8",
    ),
  );
  expect(cases.length).toBeGreaterThanOrEqual(3);
  expect(cases.some((c) => c.code === "π = 3.14")).toBe(true);
  expect(cases.some((c) => c.code.includes("\r\n"))).toBe(true);
  for (const { page, code, id } of cases) {
    expect(entryId(page, code)).toBe(id);
  }
});

test("bundleSource sorts entries and matches the format", () => {
  expect(
    bundleSource("abc123", [
      ["Library/B#ff", "function (rt, ref) { return 2; }"],
      ["Library/A#00", "function (rt, ref) { return 1; }"],
    ]),
  ).toBe(
    `export const codegen = "abc123";
export const chunks = {
"Library/A#00": function (rt, ref) { return 1; },
"Library/B#ff": function (rt, ref) { return 2; },
};
`,
  );
  // An empty lazy list changes nothing
  expect(
    bundleSource(
      "abc123",
      [["Library/A#00", "function (rt, ref) { return 1; }"]],
      [],
    ),
  ).toBe(
    bundleSource("abc123", [
      ["Library/A#00", "function (rt, ref) { return 1; }"],
    ]),
  );
});

// The Rust side (server/src/lua_cache/format.rs) asserts these same fixtures
test("bundleSource appends the lazy table, sorted by id", () => {
  expect(
    bundleSource(
      "abc123",
      [["Library/A#00", "function (rt, ref) { return 1; }"]],
      [
        [
          "Library/C x#22",
          '{"names":[],"namespaces":[]}',
          ".client/lua-chunk-c.js",
        ],
        [
          "Library/B#11",
          '{"names":[{"kind":"function","path":["w","f"]}],"namespaces":[["w"]]}',
          ".lua-bundle/abc123/chunk/Library%2FB%2311.js",
        ],
      ],
    ),
  ).toBe(
    `export const codegen = "abc123";
export const chunks = {
"Library/A#00": function (rt, ref) { return 1; },
};
export const lazy = {
"Library/B#11": {defines: "{\\"names\\":[{\\"kind\\":\\"function\\",\\"path\\":[\\"w\\",\\"f\\"]}],\\"namespaces\\":[[\\"w\\"]]}", url: ".lua-bundle/abc123/chunk/Library%2FB%2311.js"},
"Library/C x#22": {defines: "{\\"names\\":[],\\"namespaces\\":[]}", url: ".client/lua-chunk-c.js"},
};
`,
  );
});

test("chunkModuleSource wraps one entry as a module", () => {
  expect(
    chunkModuleSource(
      "abc123",
      "Library/B#11",
      "function (rt, ref) { return 2; }",
    ),
  ).toBe(
    `export const codegen = "abc123";
export const id = "Library/B#11";
export const entry = function (rt, ref) { return 2; };
`,
  );
});

// The Rust side (server/src/lua_cache/format.rs) asserts these same fixtures.
// U+FB00 sorts before U+1F600 by code point (and UTF-8 bytes), after it by
// UTF-16 units; neither JSON.stringify nor serde_json escapes non-ASCII.
test("non-ASCII ids sort by code point and escape as JSON.stringify does", () => {
  const astral = "Library/É😀#33";
  const bmp = "Library/Éﬀ#44";
  const url = (id: string) =>
    `.lua-bundle/abc123/chunk/${encodeURIComponent(id)}.js`;
  expect(url(astral)).toBe(
    ".lua-bundle/abc123/chunk/Library%2F%C3%89%F0%9F%98%80%2333.js",
  );
  expect(url(bmp)).toBe(
    ".lua-bundle/abc123/chunk/Library%2F%C3%89%EF%AC%80%2344.js",
  );
  expect(
    bundleSource(
      "abc123",
      [["Library/Ö#01", 'function (rt, ref) { return "ü"; }']],
      [
        [
          astral,
          '{"names":[{"kind":"function","path":["wïdgets","日本😀"]}],"namespaces":[["wïdgets"]]}',
          url(astral),
        ],
        [bmp, '{"names":[],"namespaces":[]}', url(bmp)],
      ],
    ),
  ).toBe(
    `export const codegen = "abc123";
export const chunks = {
"Library/Ö#01": function (rt, ref) { return "ü"; },
};
export const lazy = {
"Library/Éﬀ#44": {defines: "{\\"names\\":[],\\"namespaces\\":[]}", url: ".lua-bundle/abc123/chunk/Library%2F%C3%89%EF%AC%80%2344.js"},
"Library/É😀#33": {defines: "{\\"names\\":[{\\"kind\\":\\"function\\",\\"path\\":[\\"wïdgets\\",\\"日本😀\\"]}],\\"namespaces\\":[[\\"wïdgets\\"]]}", url: ".lua-bundle/abc123/chunk/Library%2F%C3%89%F0%9F%98%80%2333.js"},
};
`,
  );
  expect(
    chunkModuleSource("abc123", astral, 'function (rt, ref) { return "😀"; }'),
  ).toBe(
    `export const codegen = "abc123";
export const id = "Library/É😀#33";
export const entry = function (rt, ref) { return "😀"; };
`,
  );
});

/** The constants JSON an entry hands to `rt.decodeConsts`. */
function storedConsts(source: string): { refs: string[]; consts: any[] } {
  const m = /rt\.decodeConsts\(("(?:[^"\\]|\\.)*"), ref\)/.exec(source);
  expect(m).not.toBeNull();
  return JSON.parse(JSON.parse(m![1]));
}

test("own-ref positions are not stored as constants", () => {
  const code = `
local t = {}
local ok = pcall(function() return t.missing.field end)
t.x = string.format("%d", 1)
local q = query[[from r = {{n = 1}} where r.n >= 1 select r.n]]
return t:len(), q, ok
`;
  const source = sourceOf(code, "Library/A@10");
  const { consts } = storedConsts(source);
  const isPosition = (v: any) =>
    v !== null &&
    typeof v === "object" &&
    !Array.isArray(v) &&
    "from" in v &&
    "to" in v &&
    Object.keys(v).every((k) => k === "ref" || k === "from" || k === "to");
  expect(consts.filter(isPosition)).toEqual([]);
  // Nor are call and index shapes
  expect(consts.filter((v) => v?.prefix || v?.object)).toEqual([]);
  expect(source).toContain('rt.positions(ref, code, "');
  expect(source).toContain('rt.sites($P, "');

  // Without functions or queries there are no positions in the JSON at all
  const plain = sourceOf("local t = {}\nt.f()\nreturn t.x", "Library/A@10");
  expect(JSON.stringify(storedConsts(plain))).not.toContain('"from"');
});

test("entry bundles stay deterministic", () => {
  const a = sourceOf("local t = {}\nreturn t.a.b()", "Library/A@1");
  const b = sourceOf("return missing:m()", "Library/B@2");
  const bundle = bundleSource("abc", [
    [entryId("Library/A", "x"), a],
    [entryId("Library/B", "y"), b],
  ]);
  expect(
    bundleSource("abc", [
      [
        entryId("Library/B", "y"),
        sourceOf("return missing:m()", "Library/B@9"),
      ],
      [
        entryId("Library/A", "x"),
        sourceOf("local t = {}\nreturn t.a.b()", "X@0"),
      ],
    ]),
  ).toBe(bundle);
});

test("an entry's functions have the in-memory compile's signatures", async () => {
  const ref = "Library/A@10";
  const code = `--- Adds two values.
---@param a number First value.
---@return number sum
function add(a, b)
  return a + b
end
local obj = {}
function obj:method(x, ...) return self, x end
local function none() end
local anon = function(...) return ... end
--- A documented local.
local function documented(p) return p end
return add, obj.method, none, anon, documented, function(_, _x1) end
`;
  const block = parseBlock(code, { ref });
  const source = sourceOf(code, ref);
  // Signatures come from the function table, not the constants
  expect(source).toContain("rt.bodies(");
  expect(JSON.stringify(storedConsts(source))).not.toContain("FunctionBody");
  const fromEntry = evalChunkEntry(source)(rt, ref, code);
  const direct = await run(generateChunk(block).factory, block.ctx);
  const loaded = await run(fromEntry.factory, fromEntry.ctx);
  expect(direct.values).toHaveLength(6);
  expect(direct.values[0].body.documentation).toBeDefined();
  expect(direct.values[4].body.documentation).toBeDefined();
  for (let i = 0; i < direct.values.length; i++) {
    const a = direct.values[i];
    const b = loaded.values[i];
    expect(b.body.parameters).toEqual(a.body.parameters);
    expect(b.body.documentation).toEqual(a.body.documentation);
    expect(b.body.ctx).toEqual(a.body.ctx);
    expect(b.body.ctx.ref).toBe(ref);
    expect(b.info).toEqual(a.info);
    expect(b.toString()).toBe(a.toString());
  }
});

test("an entry's preamble binds what the in-memory preamble binds", () => {
  const names = /const\{([^}]*)\}=rt\.\$;/.exec(ENTRY_PREAMBLE)![1].split(",");
  expect(names.sort()).toEqual(Object.keys(rt.$).sort());
  const bound = (preamble: string) =>
    evalScript(`(function(rt) {\n${preamble}return {${names.join(",")}};\n})`)(
      rt,
    );
  const inMemory = bound(PREAMBLE);
  const entry = bound(ENTRY_PREAMBLE);
  for (const name of names) {
    if (name === "T") continue;
    expect(entry[name], name).toBe(inMemory[name]);
    // $N: the SQL null sentinel, a symbol
    expect(typeof entry[name], name).toBe(
      name === "$N" ? "symbol" : "function",
    );
  }
  for (const v of [null, undefined, false, true, 0, "", {}, Number.NaN]) {
    expect(entry.T(v)).toBe(inMemory.T(v));
  }
  // Strict, as the in-memory preamble
  expect(ENTRY_PREAMBLE.startsWith('"use strict";')).toBe(true);
});
