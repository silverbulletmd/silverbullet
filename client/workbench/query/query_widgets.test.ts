import { expect, test } from "vitest";
import { LuaTable } from "../../space_lua/runtime.ts";
import { controlFor, widgetByCall, widgetDefs } from "./query_widgets.ts";

test("plain JSON types map to controls", () => {
  expect(controlFor({ type: "string" })).toEqual({ kind: "string" });
  expect(controlFor({ type: "number" })).toEqual({ kind: "number" });
  expect(controlFor({ type: "boolean" })).toEqual({ kind: "boolean" });
  expect(controlFor({ type: "string", format: "date" })).toEqual({
    kind: "date",
  });
  expect(
    controlFor({ type: "number", enum: [1, 0], labels: ["Monday", "Sunday"] }),
  ).toEqual({ kind: "enum", values: [1, 0], labels: ["Monday", "Sunday"] });
  expect(
    controlFor({
      type: "array",
      items: { type: "string", enum: ["month", "week"] },
    }),
  ).toEqual({ kind: "enumList", values: ["month", "week"] });
});

test("query-aware formats map to their controls", () => {
  expect(
    controlFor({
      type: "string",
      format: "sb-attribute",
      types: ["number", "bogus"],
      wrap: "attribute",
    }),
  ).toEqual({ kind: "attribute", types: ["number"], wrap: true });
  expect(controlFor({ type: "string", format: "sb-attribute" })).toEqual({
    kind: "attribute",
    types: null,
    wrap: false,
  });
  expect(
    controlFor({
      type: "array",
      format: "sb-attribute-values",
      of: "groupBy",
      items: {
        type: "object",
        properties: {
          label: { type: "string" },
          collapsed: { type: "boolean" },
        },
      },
    }),
  ).toEqual({
    kind: "attributeValues",
    of: "groupBy",
    extras: { label: "string", collapsed: "boolean" },
  });
  expect(
    controlFor({
      type: "array",
      format: "sb-fields",
      items: { type: "object", properties: { editable: { type: "boolean" } } },
    }),
  ).toEqual({ kind: "fields", extras: { editable: "boolean" }, item: "field" });
  expect(
    controlFor({
      type: "array",
      format: "sb-fields",
      items: { type: "object", title: "column", properties: {} },
    }),
  ).toEqual({ kind: "fields", extras: {}, item: "column" });
  expect(controlFor({ type: "object", format: "sb-hour-range" })).toEqual({
    kind: "hourRange",
  });
});

test("unknown shapes are Lua-only", () => {
  expect(controlFor({ type: "object" })).toBeNull();
  expect(controlFor({ type: "string", format: "my-format" })).toBeNull();
  expect(controlFor(undefined)).toBeNull();
});

test("widgetDefs skips bad entries, sorts by label, reads options", () => {
  const defs = widgetDefs({
    bad: { name: "bad", label: "Bad" },
    z: { name: "z", label: "Zed", call: "zed", options: {} },
    a: {
      name: "a",
      label: "Alpha",
      call: "widgets.alpha",
      icon: "x",
      options: [
        {
          key: "limit",
          schema: { type: "number" },
          advanced: true,
          off: "All",
        },
        { key: "weird", label: "Weird", schema: { type: "object" } },
      ],
    },
  });
  expect(defs.map((d) => d.name)).toEqual(["a", "z"]);
  expect(defs[1].options).toEqual([]);
  expect(defs[0].options[0]).toEqual({
    key: "limit",
    label: "limit",
    advanced: true,
    off: "All",
    control: { kind: "number" },
  });
  expect(defs[0].options[1].control).toBeNull();
  expect(widgetByCall(defs, "zed")?.name).toBe("z");
  expect(widgetByCall(defs, "nope")).toBeUndefined();
});

test("widgetDefs accepts LuaTables", () => {
  const t = new LuaTable();
  const inner = new LuaTable();
  void inner.set("name", "t");
  void inner.set("label", "T");
  void inner.set("call", "t");
  void t.set("t", inner);
  expect(widgetDefs(t).map((d) => d.name)).toEqual(["t"]);
  expect(widgetDefs(undefined)).toEqual([]);
});

test("widgetDefs accepts a plain object of LuaTables, as config holds them", () => {
  const board = new LuaTable();
  void board.set("name", "board");
  void board.set("label", "Board");
  void board.set("call", "widgets.board");
  const options = new LuaTable();
  const opt = new LuaTable();
  void opt.set("key", "limit");
  const schema = new LuaTable();
  void schema.set("type", "number");
  void opt.set("schema", schema);
  void options.set(1, opt);
  void board.set("options", options);
  const defs = widgetDefs({ board });
  expect(defs.map((d) => d.call)).toEqual(["widgets.board"]);
  expect(defs[0].options[0].control).toEqual({ kind: "number" });
});

test("an option's schema default is its value while unset", () => {
  const [def] = widgetDefs({
    cal: {
      name: "cal",
      label: "Calendar",
      call: "widgets.calendar",
      options: [
        {
          key: "views",
          schema: {
            type: "array",
            items: { type: "string", enum: ["month", "week", "day"] },
            default: ["month", "week"],
          },
        },
        { key: "limit", schema: { type: "number" } },
      ],
    },
  });
  expect(def.options[0].default).toEqual(["month", "week"]);
  expect(def.options[1]).not.toHaveProperty("default");
});
