// @vitest-environment happy-dom
import { expect, test } from "vitest";
import { settingsSections } from "./settings_sections.tsx";

const Extra = () => null;

test("core settings sections come first, extension sections after", () => {
  const keys = settingsSections({
    settingsSections: [{ key: "extra", label: "Extra", render: Extra }],
  }).map((s) => s.key);
  expect(keys).toEqual([
    "server",
    "authentication",
    "search",
    "apis",
    "advanced",
    "extra",
  ]);
});

test("without extensions only the core sections are listed", () => {
  expect(settingsSections({}).map((s) => s.key)).toEqual([
    "server",
    "authentication",
    "search",
    "apis",
    "advanced",
  ]);
});
