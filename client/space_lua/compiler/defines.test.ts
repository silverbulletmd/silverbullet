import { describe, expect, test } from "vitest";
import { parseBlock } from "../parse.ts";
import { evalStatement } from "./compile.ts";
import { LuaEnv, LuaStackFrame, luaValueToJS } from "../runtime.ts";
import { luaBuildStandardEnv } from "../stdlib.ts";
import { analyzeDefines, decodeDefines, encodeDefines } from "./defines.ts";

const analyze = (src: string) => analyzeDefines(parseBlock(src));
const summary = (src: string) =>
  analyze(src).names.map((n) => `${n.path.join(".")}:${n.kind}`);

describe("analyzeDefines", () => {
  test("a dotted function statement defines its path", () => {
    expect(analyze("function widgets.calendar(o) end").names).toMatchObject([
      { path: ["widgets", "calendar"], kind: "function" },
    ]);
  });

  test("functions, tables and values", () => {
    expect(
      summary(`function foo() end
bar = function() end
tableKit = { a = 1 }
version = 3`),
    ).toEqual([
      "bar:function",
      "foo:function",
      "tableKit:table",
      "version:value",
    ]);
  });

  test("namespace guards make namespaces, not names", () => {
    const d = analyze(`widgets = widgets or {}
widgets.x = 1`);
    expect(d.namespaces).toEqual([["widgets"]]);
    expect(d.names).toEqual([{ path: ["widgets", "x"], kind: "value" }]);
    expect(analyze("a.b = a.b or {}")).toEqual({
      names: [],
      namespaces: [["a", "b"]],
      uses: [],
    });
  });

  test("only an empty table makes a guard a namespace", () => {
    expect(analyze("X = X or {}")).toEqual({
      names: [],
      namespaces: [["X"]],
      uses: [],
    });
    expect(analyze("X = X or { render = function() end }")).toEqual({
      names: [{ path: ["X"], kind: "value" }],
      namespaces: [],
      uses: [],
    });
  });

  test("locals and nested assignments define nothing", () => {
    expect(
      summary(`local function h() end
local t = {}
if c then g = 1 end
for i=1,2 do g2 = i end
function f() inner = 1 end
function t.method() end
t.x = 1
h = 5`),
    ).toEqual(["f:function"]);
  });

  test("multiple assignment", () => {
    expect(summary("a, b = 1, function() end")).toEqual([
      "a:value",
      "b:function",
    ]);
  });

  test("names inside a defined table are covered by it", () => {
    expect(
      summary(`M = {}
function M.foo() end
M.bar = 1`),
    ).toEqual(["M:table"]);
  });

  test("colon methods and string keys", () => {
    expect(
      summary(`function obj:go() end
cfg["key"] = 1`),
    ).toEqual(["cfg.key:value", "obj.go:function"]);
  });

  test("function info matches spacelua.describe after an eager run", async () => {
    const src = `widgets = widgets or {}
--- Renders a calendar.
--- @param opts table Options.
--- @return string html
function widgets.calendar(opts)
  return ""
end
function widgets:method(a) end
---Adds.
---@param x number
plain = function(x, y) end
templates = {}
--- A template.
templates.bullet = (function() return function(p) end end)()
undocumented = function(a, b) end`;
    const d = analyze(src);
    const env = new LuaEnv(luaBuildStandardEnv());
    const sf = LuaStackFrame.createWithGlobalEnv(env);
    await evalStatement(parseBlock(src), env, sf);
    const fns = d.names.filter((n) => n.kind === "function");
    expect(fns.map((n) => n.path.join("."))).toEqual([
      "plain",
      "undocumented",
      "widgets.calendar",
      "widgets.method",
    ]);
    for (const n of fns) {
      const described = luaValueToJS(
        await evalStatementValue(`spacelua.describe(${n.path.join(".")})`, env),
        sf,
      );
      delete described.source;
      expect(n.info).toEqual(described);
    }
    expect(d.names.find((n) => n.path[0] === "widgets")!.info).toMatchObject({
      name: "widgets.calendar",
      description: "Renders a calendar.",
    });
  });
});

async function evalStatementValue(expr: string, env: LuaEnv): Promise<any> {
  const block = parseBlock(`__described = ${expr}`);
  await evalStatement(
    block,
    env,
    LuaStackFrame.createWithGlobalEnv(env, block.ctx),
  );
  return env.get("__described");
}

describe("analyzeDefines uses", () => {
  const uses = (src: string) =>
    (analyze(src).uses ?? []).map((p) => p.join("."));

  test("global paths used anywhere, minus locals and the block's own names", () => {
    expect(
      uses(`-- lazy: true
local helper = dataKit.model
function widgets.calendar(opts)
  local grid = calendarKit.grid.render(opts, helper)
  widgets.calendar_helper()
  return labels["month"], grid
end
widgets.calendar_helper = function() return string.upper(x.y.z.w.v) end`),
    ).toEqual([
      "calendarKit.grid.render",
      "dataKit.model",
      "labels.month",
      "string.upper",
      "x.y.z.w",
    ]);
  });

  test("bare own namespaces and paths into own tables are left out", () => {
    expect(analyze("X = X or {}\nX.y = 1").uses).toEqual([]);
    expect(uses("Kit = { a = 1 }\nfunction f() return Kit.a end")).toEqual([]);
  });

  test("survives encode and decode; a malformed list is dropped alone", () => {
    const d = analyze("function f() return other.g() end");
    expect(decodeDefines(encodeDefines(d))).toEqual(d);
    expect(
      decodeDefines('{"names":[],"namespaces":[],"uses":[["ok"],[1]]}'),
    ).toEqual({ names: [], namespaces: [], uses: [] });
    expect(decodeDefines('{"names":[],"namespaces":[]}')).toEqual({
      names: [],
      namespaces: [],
      uses: [],
    });
  });
});

describe("encodeDefines / decodeDefines", () => {
  const src = `--- Doc.
---@param o table
function widgets.calendar(o) end
widgets = widgets or {}
version = 3
kit = {}`;

  test("stable and round-trips", () => {
    const d = analyze(src);
    const s = encodeDefines(d);
    expect(encodeDefines(analyze(src))).toBe(s);
    expect(decodeDefines(s)).toEqual(d);
  });

  test("encoding does not depend on key order", () => {
    expect(
      encodeDefines({
        names: [{ kind: "value", path: ["a"] }],
        namespaces: [],
        uses: [],
      }),
    ).toBe(
      encodeDefines({
        uses: [],
        namespaces: [],
        names: [{ path: ["a"], kind: "value" }],
      }),
    );
  });

  test("malformed input is undefined", () => {
    expect(decodeDefines("{")).toBeUndefined();
    expect(decodeDefines('{"names":5}')).toBeUndefined();
    expect(
      decodeDefines('{"names":[{"path":["a"],"kind":"x"}],"namespaces":[]}'),
    ).toBeUndefined();
    expect(
      decodeDefines('{"names":[{"path":[],"kind":"value"}],"namespaces":[]}'),
    ).toBeUndefined();
    expect(decodeDefines("null")).toBeUndefined();
  });
});
