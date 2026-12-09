import { aliasEntriesOf, normalizeAliases } from "./aliases.ts";
import { expect, test } from "vitest";

test("normalizeAliases keeps strings, stringifies scalars, drops the rest", () => {
  expect(
    normalizeAliases(["Old", 429, true, null, "", "  x ", "Old", {}]),
  ).toEqual(["Old", "429", "true", "x"]);
  expect(normalizeAliases("Old")).toEqual([]);
  expect(normalizeAliases(undefined)).toEqual([]);
});

test("aliasEntriesOf maps aliases to link paths", () => {
  expect(
    aliasEntriesOf({ name: "Projects/Plan", aliases: ["Old Plan", 429] }),
  ).toEqual([
    { alias: "Old Plan.md", page: "Projects/Plan.md" },
    { alias: "429.md", page: "Projects/Plan.md" },
  ]);
});

test("aliasEntriesOf keeps an alias that already has an extension", () => {
  expect(
    aliasEntriesOf({ name: "Notes/Foo", aliases: ["Mithril.js"] }),
  ).toEqual([{ alias: "Mithril.js", page: "Notes/Foo.md" }]);
});

test("meta pages contribute no aliases", () => {
  expect(
    aliasEntriesOf({
      name: "Library/Std/Slash Templates/tip",
      aliases: ["callout"],
      tags: ["meta/template/slash"],
    }),
  ).toEqual([]);
  expect(
    aliasEntriesOf({ name: "Notes/Foo", aliases: ["Bar"], tags: "meta" }),
  ).toEqual([]);
});
