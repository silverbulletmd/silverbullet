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
