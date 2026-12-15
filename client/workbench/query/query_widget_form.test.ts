import { describe, expect, test } from "vitest";
import { inferAttributes } from "./query_attributes.ts";
import { LuaSource, type WidgetSelect } from "./query_model.ts";
import {
  AUTO,
  attributeChoice,
  attributeNames,
  clearOption,
  entryValue,
  fromAttributeChoice,
  OFF,
  setEntryProp,
  setHour,
  setOption,
  setWidgetOption,
  toggleListValue,
  valuesAttribute,
} from "./query_widget_form.ts";
import { widgetDefs } from "./query_widgets.ts";

const sel = (over: Partial<WidgetSelect> = {}): WidgetSelect => ({
  mode: "widget",
  widget: "board",
  call: "widgets.board",
  options: {},
  ...over,
});

const [board] = widgetDefs({
  board: {
    name: "board",
    label: "Board",
    call: "widgets.board",
    options: [
      {
        key: "groupBy",
        label: "Lanes by",
        schema: {
          type: "string",
          format: "sb-attribute",
          types: ["enum", "text"],
        },
      },
      {
        key: "columns",
        label: "Lanes",
        schema: {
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
        },
      },
    ],
  },
});
const lanes = board.options[1].control!;
if (lanes.kind !== "attributeValues") throw new Error("lanes");

describe("setOption and clearOption", () => {
  test("a key set for the first time goes last", () => {
    const s = setOption(sel({ options: { title: "x" } }), "editable", true);
    expect(Object.keys(s.options)).toEqual(["title", "editable"]);
  });

  test("setting a key again keeps its place", () => {
    const s = setOption(sel({ options: { a: 1, b: 2 } }), "a", 3);
    expect(Object.entries(s.options)).toEqual([
      ["a", 3],
      ["b", 2],
    ]);
  });

  test("an emptied list goes back to the default", () => {
    const s = setOption(
      sel({ options: { views: ["month"], x: 1 } }),
      "views",
      [],
    );
    expect(s.options).toEqual({ x: 1 });
    expect(setOption(sel(), "views", []).options).toEqual({});
  });

  test("clearing back to the default removes the key", () => {
    const s = clearOption(sel({ options: { a: 1, b: 2 } }), "a");
    expect(s.options).toEqual({ b: 2 });
  });

  test("clearing never touches an option set in Lua", () => {
    const lua = sel({ options: { subtitle: new LuaSource("f") } });
    expect(clearOption(lua, "subtitle")).toBe(lua);
  });
});

describe("attribute choices", () => {
  const plain = { wrap: false };
  const wrapped = { wrap: true };

  test("unset is Auto, false is Off, a wrapped record shows its name", () => {
    expect(attributeChoice(undefined)).toBe(AUTO);
    expect(attributeChoice(false)).toBe(OFF);
    expect(attributeChoice("status")).toBe("status");
    expect(attributeChoice({ attribute: "rank" })).toBe("rank");
  });

  test("a picked name is stored plain or wrapped", () => {
    expect(fromAttributeChoice(plain, "status")).toBe("status");
    expect(fromAttributeChoice(wrapped, "rank")).toEqual({ attribute: "rank" });
    expect(fromAttributeChoice(wrapped, OFF)).toBe(false);
    expect(fromAttributeChoice(plain, AUTO)).toBeUndefined();
  });

  test("names are filtered by type, keeping the current one", () => {
    const attrs = [{ name: "status" }, { name: "rank" }, { name: "due" }];
    const types: Record<string, string> = {
      status: "enum",
      rank: "number",
      due: "date",
    };
    const typeOf = (n: string) => types[n];
    expect(attributeNames(attrs, typeOf, ["number"])).toEqual(["rank"]);
    expect(attributeNames(attrs, typeOf, ["number"], "due")).toEqual([
      "rank",
      "due",
    ]);
    expect(attributeNames(attrs, typeOf, null)).toEqual([
      "status",
      "rank",
      "due",
    ]);
  });
});

describe("valuesAttribute", () => {
  const attributes = inferAttributes(
    [{ name: "a", title: "x", status: "open" }],
    null,
    false,
  ).map((f) =>
    f.name === "status"
      ? { ...f, type: "enum" as const, enumValues: ["open", "done"] }
      : f,
  );
  const typeOf = (n: string) =>
    attributes.find((f) => f.name === n)?.type ?? "text";

  test("the attribute picked in `of`, unwrapped", () => {
    expect(
      valuesAttribute(
        board,
        sel({ options: { groupBy: "title" } }),
        lanes,
        attributes,
        typeOf,
      ),
    ).toBe("title");
  });

  test("when `of` is Auto, the first matching attribute with enum values", () => {
    expect(valuesAttribute(board, sel(), lanes, attributes, typeOf)).toBe(
      "status",
    );
  });

  test("null when nothing matches", () => {
    expect(
      valuesAttribute(
        board,
        sel(),
        lanes,
        attributes.filter((f) => f.name !== "status"),
        typeOf,
      ),
    ).toBeNull();
  });
});

describe("list entries", () => {
  test("entryValue reads a scalar or its record", () => {
    expect(entryValue("open", "value")).toBe("open");
    expect(entryValue({ value: "open", collapsed: true }, "value")).toBe(
      "open",
    );
  });

  test("a flag turns a scalar into a record and back", () => {
    const on = setEntryProp("open", "value", "collapsed", true, true);
    expect(on).toEqual({ value: "open", collapsed: true });
    expect(setEntryProp(on, "value", "collapsed", false, true)).toBe("open");
  });

  test("a field entry stays a record; empty text removes the key", () => {
    const f = setEntryProp(
      { attribute: "due" },
      "attribute",
      "label",
      "Due",
      false,
    );
    expect(f).toEqual({ attribute: "due", label: "Due" });
    expect(setEntryProp(f, "attribute", "label", "", false)).toEqual({
      attribute: "due",
    });
  });
});

describe("toggleListValue", () => {
  const all = ["month", "week", "day"];
  test("adds in the control's order, removes when present", () => {
    expect(toggleListValue(undefined, "week", all)).toEqual(["week"]);
    expect(toggleListValue(["day"], "month", all)).toEqual(["month", "day"]);
    expect(toggleListValue(["month", "day"], "day", all)).toEqual(["month"]);
  });
});

describe("setHour", () => {
  test("sets one end, starting from the whole day", () => {
    expect(setHour(undefined, 0, 7)).toEqual([7, 24]);
    expect(setHour(undefined, 1, 20)).toEqual([0, 20]);
    expect(setHour([8, 18], 1, 20)).toEqual([8, 20]);
  });

  test("clamps to 0–24", () => {
    expect(setHour([8, 18], 0, -3)).toEqual([0, 18]);
    expect(setHour([8, 18], 1, 30)).toEqual([8, 24]);
  });
});

describe("setWidgetOption", () => {
  const [calendar] = widgetDefs({
    calendar: {
      name: "calendar",
      label: "Calendar",
      call: "widgets.calendar",
      options: [
        {
          key: "views",
          schema: {
            type: "array",
            items: { type: "string", enum: ["month", "week", "day"] },
          },
        },
        {
          key: "view",
          schema: { type: "string", enum: ["month", "week", "day"] },
        },
      ],
    },
  });

  test("leaving out the picked value of a matching enum clears that enum", () => {
    const s = setWidgetOption(
      calendar,
      sel({ options: { view: "day" } }),
      "views",
      ["month", "week"],
    );
    expect(s.options).toEqual({ views: ["month", "week"] });
  });

  test("an enum value still in the list stays", () => {
    const s = setWidgetOption(
      calendar,
      sel({ options: { view: "week" } }),
      "views",
      ["week"],
    );
    expect(s.options).toEqual({ view: "week", views: ["week"] });
  });

  test("undefined clears the option", () => {
    const s = setWidgetOption(
      calendar,
      sel({ options: { view: "week" } }),
      "view",
      undefined,
    );
    expect(s.options).toEqual({});
  });
});
