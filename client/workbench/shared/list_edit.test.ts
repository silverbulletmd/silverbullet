import { describe, expect, test } from "vitest";
import { moveBy, removeAt, replaceAt } from "./list_edit.ts";

describe("list edits", () => {
  test("moveBy moves one item, leaving the input alone", () => {
    const items = ["a", "b", "c"];
    expect(moveBy(items, 2, -1)).toEqual(["a", "c", "b"]);
    expect(moveBy(items, 0, 1)).toEqual(["b", "a", "c"]);
    expect(items).toEqual(["a", "b", "c"]);
  });

  test("replaceAt and removeAt work by position", () => {
    expect(replaceAt(["a", "b"], 1, "x")).toEqual(["a", "x"]);
    expect(removeAt(["a", "b", "a"], 2)).toEqual(["a", "b"]);
  });
});
