import { describe, expect, test } from "vitest";
import { parseExpressionString } from "../../space_lua/parse.ts";
import type { WidgetSelect } from "./query_model.ts";
import { optionLua, widgetOptionsLua } from "./query_widget_lua.ts";

const sel = (o: Partial<WidgetSelect> = {}): WidgetSelect => ({
  mode: "widget",
  widget: "board",
  call: "widgets.board",
  options: {},
  ...o,
});

describe("optionLua", () => {
  test("wrap and off are honored", () => {
    expect(optionLua({ attribute: "rank" })).toBe('{ attribute = "rank" }');
    expect(optionLua(false)).toBe("false");
  });
  test("strings with quotes and long brackets stay valid Lua", () => {
    const lua = optionLua('say "hi" ]]');
    expect(() => parseExpressionString(lua)).not.toThrow();
  });
  test("values serialize generically", () => {
    expect(optionLua(["a", 2, true, { k: "v" }])).toBe(
      '{ "a", 2, true, { k = "v" } }',
    );
  });
});

describe("widgetOptionsLua", () => {
  test("null when nothing to write", () => {
    expect(widgetOptionsLua(sel())).toBeNull();
  });
  test("extra entries go last", () => {
    expect(widgetOptionsLua(sel({ options: { a: 1 } }), ["b = true"])).toBe(
      "{\n  a = 1,\n  b = true,\n}",
    );
  });
});
