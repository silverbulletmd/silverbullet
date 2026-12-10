import { expect, test } from "vitest";
import {
  invalidatesDerivedState,
  SPACE_SECTIONS,
  settingsPayload,
} from "./space_settings.ts";

test("saving general or mounts invalidates the server-derived state", () => {
  expect(invalidatesDerivedState({ binding: { prefix: "/x" } })).toBe(true);
  expect(invalidatesDerivedState({ mounts: [] })).toBe(true);
  expect(invalidatesDerivedState({ access: "read" })).toBe(false);
  expect(
    invalidatesDerivedState({ shell: { enabled: true, whitelist: [] } }),
  ).toBe(false);
});

test("the search section saves the semantic search choice, the advanced section the shell", () => {
  const values = {
    shell: { enabled: false, whitelist: [] },
    semanticSearch: false,
    name: "Work",
  };
  expect(settingsPayload(values, "search")).toEqual({ semanticSearch: false });
  // Checking the box again follows the server's default.
  expect(
    settingsPayload({ ...values, semanticSearch: null }, "search"),
  ).toEqual({ semanticSearch: null });
  expect(settingsPayload(values, "advanced")).toEqual({
    shell: { enabled: false, whitelist: [] },
  });
  expect(Object.keys(SPACE_SECTIONS)).toEqual([
    "general",
    "access",
    "mounts",
    "revisions",
    "search",
    "advanced",
  ]);
});

test("the general section saves the description, cleared as an empty string", () => {
  const values = {
    name: "Kitchen",
    binding: { prefix: "/kitchen" },
    folder: "spaces/k",
    indexPage: "index",
    description: "",
  };
  expect(settingsPayload(values, "general")).toEqual(values);
});
