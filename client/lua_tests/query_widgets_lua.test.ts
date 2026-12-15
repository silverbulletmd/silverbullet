import { readFile } from "node:fs/promises";
import path from "node:path";
import { findToolBlocks } from "@silverbulletmd/silverbullet/lib/library_pages";
import { beforeAll, beforeEach, expect, test } from "vitest";
import { parseMarkdown } from "../markdown_parser/parser.ts";
import { validateObject } from "../plugos/syscalls/jsonschema.ts";
import { evalStatement } from "../space_lua/eval.ts";
import { parseBlock } from "../space_lua/parse.ts";
import {
  jsToLuaValue,
  LuaEnv,
  LuaStackFrame,
  luaValueToJS,
} from "../space_lua/runtime.ts";
import { luaBuildStandardEnv } from "../space_lua/stdlib.ts";
import { extractSpaceLuaFromPageText } from "../space_lua_blocks_test_util.ts";

const env = new LuaEnv(luaBuildStandardEnv());
let setCalls: [string[], any][] = [];
let stored: Record<string, unknown> = {};

const toJs = (v: unknown) => luaValueToJS(v, LuaStackFrame.lostFrame);

async function libraryCode(libPath: string) {
  const source = await readFile(
    path.resolve(`libraries/Library/${libPath}.md`),
    "utf8",
  );
  return extractSpaceLuaFromPageText(source);
}

async function run(code: string) {
  const block = parseBlock(code);
  const frame = LuaStackFrame.createWithGlobalEnv(env, block.ctx);
  try {
    await evalStatement(block, new LuaEnv(env), frame);
  } catch (e: any) {
    throw new Error(String(e?.message ?? e));
  }
  return frame;
}

async function lua(code: string) {
  const frame = await run(code);
  return luaValueToJS(env.get("out"), frame);
}

beforeAll(async () => {
  env.set(
    "jsonschema",
    jsToLuaValue({
      validateObject: (schema: unknown, value: unknown) =>
        validateObject(toJs(schema), toJs(value)),
    }),
  );
  env.set(
    "config",
    jsToLuaValue({
      setLuaValue: (configPath: unknown, value: unknown) => {
        const at = toJs(configPath) as string[];
        setCalls.push([at, toJs(value)]);
        stored[at[1]] = toJs(value);
      },
      get: (key: unknown, fallback: unknown) =>
        key === "queryWidgets" ? jsToLuaValue(stored) : fallback,
    }),
  );
  await run(await libraryCode("Std/APIs/Schema"));
  await run(await libraryCode("Std/Widgets/Query Widgets"));
});

beforeEach(() => {
  setCalls = [];
  stored = {};
});

test("attribute helper builds an sb-attribute schema", async () => {
  expect(
    await lua(
      `out = queryWidget.attribute { types = { "enum" }, wrap = "attribute" }`,
    ),
  ).toEqual({
    type: "string",
    format: "sb-attribute",
    types: ["enum"],
    wrap: "attribute",
  });
});

test("values helper names the option it follows", async () => {
  expect(
    await lua(
      `out = queryWidget.values { of = "groupBy", extra = { collapsed = schema.boolean() } }`,
    ),
  ).toEqual({
    type: "array",
    format: "sb-attribute-values",
    of: "groupBy",
    items: { type: "object", properties: { collapsed: { type: "boolean" } } },
  });
});

test("fields helper builds an sb-fields schema", async () => {
  expect(await lua(`out = queryWidget.fields {}`)).toEqual({
    type: "array",
    format: "sb-fields",
    items: { type: "object", title: "field", properties: {} },
  });
  expect(
    await lua(`out = queryWidget.fields { item = "column" }`),
  ).toMatchObject({ items: { title: "column" } });
});

test("define stores the definition under queryWidgets.<name>", async () => {
  await lua(
    `queryWidget.define { name = "demo", label = "Demo", call = "demo.render", options = {} }`,
  );
  expect(setCalls).toEqual([
    [
      ["queryWidgets", "demo"],
      expect.objectContaining({ call: "demo.render" }),
    ],
  ]);
});

test("define stores a definition with several options intact", async () => {
  await lua(`queryWidget.define {
    name = "demo", label = "Demo", call = "demo.render",
    options = {
      { key = "start", label = "Start", auto = "First date", schema = queryWidget.attribute { types = { "date" } } },
      { key = "limit", schema = schema.number(), advanced = true, off = "Show all" },
      { key = "lanes", schema = queryWidget.values { of = "start" } },
    },
  }`);
  expect(setCalls).toHaveLength(1);
  expect(setCalls[0][0]).toEqual(["queryWidgets", "demo"]);
  expect(setCalls[0][1].options).toEqual([
    {
      key: "start",
      label: "Start",
      auto: "First date",
      schema: { type: "string", format: "sb-attribute", types: ["date"] },
    },
    {
      key: "limit",
      schema: { type: "number" },
      advanced: true,
      off: "Show all",
    },
    {
      key: "lanes",
      schema: {
        type: "array",
        format: "sb-attribute-values",
        of: "start",
        items: { type: "object", properties: {} },
      },
    },
  ]);
});

test("define rejects a definition without call", async () => {
  await expect(
    lua(`queryWidget.define { name = "demo", label = "Demo" }`),
  ).rejects.toThrow(/queryWidget.define/);
  expect(setCalls).toEqual([]);
});

test("define rejects an option without key", async () => {
  await expect(
    lua(
      `queryWidget.define { name = "d", label = "D", call = "x", options = { { label = "L", schema = schema.string() } } }`,
    ),
  ).rejects.toThrow(/queryWidget.define: .*\bkey\b/);
});

/** The widget pages are loaded whole in their own tests; here only the block that registers them runs. */
async function registrationCode(libPath: string) {
  const source = await readFile(
    path.resolve(`libraries/Library/${libPath}.md`),
    "utf8",
  );
  return findToolBlocks(parseMarkdown(source))
    .filter(
      (b) => b.fence === "space-lua" && b.code.includes("queryWidget.define"),
    )
    .map((b) => b.code)
    .join("\n");
}

const def = (name: string) => {
  const call = setCalls.find(([p]) => p[1] === name);
  if (!call) throw new Error(`${name} not registered`);
  return call[1];
};
const keys = (name: string) => def(name).options.map((o: any) => o.key);
const option = (name: string, key: string) =>
  def(name).options.find((o: any) => o.key === key);

test("board, calendar and table register as query widgets", async () => {
  for (const page of ["Board", "Calendar", "Table"]) {
    await run(await registrationCode(`Std/Widgets/${page}`));
  }
  expect(setCalls.map(([p]) => p)).toEqual([
    ["queryWidgets", "board"],
    ["queryWidgets", "calendar"],
    ["queryWidgets", "table"],
  ]);
  for (const [name, page] of [
    ["board", "Board"],
    ["calendar", "Calendar"],
    ["table", "Table"],
  ]) {
    expect(def(name).docs).toBe(`Library/Std/Widgets/${page}`);
  }
  expect(keys("board")).toEqual([
    "groupBy",
    "columns",
    "title",
    "fields",
    "editable",
    "reorder",
    "laneLimit",
    "stateKey",
  ]);
  expect(keys("calendar")).toEqual([
    "start",
    "endDate",
    "allDay",
    "colorBy",
    "title",
    "views",
    "view",
    "weekStart",
    "fullWidth",
    "undated",
    "hours",
    "initialDate",
    "undatedLimit",
    "stateKey",
  ]);
  expect(keys("table")).toEqual([
    "columns",
    "editable",
    "reorder",
    "header",
    "limit",
    "stateKey",
  ]);
  expect(def("board")).toMatchObject({
    label: "Board",
    icon: "square-kanban",
    call: "widgets.board",
  });
  expect(def("calendar")).toMatchObject({
    label: "Calendar",
    icon: "calendar",
    call: "widgets.calendar",
  });
  expect(def("table")).toMatchObject({
    label: "Interactive table",
    icon: "sheet",
    call: "widgets.table",
  });
  expect(option("calendar", "endDate").off).toBe("Off");
  expect(option("calendar", "colorBy").off).toBe("No colors");
  expect(option("board", "laneLimit")).toMatchObject({
    off: "Show all",
    advanced: true,
  });
  expect(option("calendar", "weekStart").schema).toEqual({
    type: "number",
    enum: [1, 0],
    labels: ["Monday", "Sunday"],
  });
  expect(option("calendar", "hours").schema).toEqual({
    type: "array",
    format: "sb-hour-range",
  });
  expect(option("board", "reorder").schema).toMatchObject({
    format: "sb-attribute",
    wrap: "attribute",
  });
});

test("list returns every defined widget, by label", async () => {
  await lua(`
    queryWidget.define { name = "z", label = "Zeta", call = "z.render", category = "Charts", docs = "Library/Zeta" }
    queryWidget.define { name = "a", label = "Alpha", call = "a.render" }
  `);
  const list = (await lua("out = queryWidget.list()")) as any[];
  expect(list.map((d) => [d.label, d.call, d.category, d.docs])).toEqual([
    ["Alpha", "a.render", undefined, undefined],
    ["Zeta", "z.render", "Charts", "Library/Zeta"],
  ]);
});
