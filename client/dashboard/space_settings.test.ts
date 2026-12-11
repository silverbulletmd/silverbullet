import { expect, test } from "vitest";
import type { SpaceSectionExtension, SpaceSectionSlot } from "./extensions.ts";
import {
  invalidatesDerivedState,
  isKnownSection,
  SPACE_SECTIONS,
  settingsPayload,
  spaceSectionItems,
} from "./space_settings.ts";

test("saving general invalidates the server-derived state; mounts are no longer a core section", () => {
  expect(invalidatesDerivedState({ binding: { prefix: "/x" } })).toBe(true);
  expect(invalidatesDerivedState({ mounts: [] })).toBe(false);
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

const slot = {} as SpaceSectionSlot<unknown>;
const fileSystem: SpaceSectionExtension = {
  id: "fileSystem",
  label: "File system",
  before: "revisions",
  slot,
};

test("extension sections sit before the core section they name", () => {
  expect(spaceSectionItems({})).toEqual([
    { id: "general", label: "General" },
    { id: "access", label: "Access" },
    { id: "revisions", label: "Revisions" },
    { id: "search", label: "Search" },
    { id: "advanced", label: "Advanced" },
  ]);
  const library: SpaceSectionExtension = {
    id: "library",
    label: "Library",
    before: "revisions",
    slot,
  };
  const first: SpaceSectionExtension = {
    id: "first",
    label: "First",
    before: "general",
    slot,
  };
  expect(
    spaceSectionItems({ spaceSections: [fileSystem, library, first] }).map(
      (item) => item.id,
    ),
  ).toEqual([
    "first",
    "general",
    "access",
    "fileSystem",
    "library",
    "revisions",
    "search",
    "advanced",
  ]);
});

test("a section is known when core or an extension adds it", () => {
  expect(isKnownSection("access", {})).toBe(true);
  expect(isKnownSection("mounts", {})).toBe(false);
  expect(isKnownSection("fileSystem", {})).toBe(false);
  expect(isKnownSection("fileSystem", { spaceSections: [fileSystem] })).toBe(
    true,
  );
  // Inherited object keys are not sections.
  expect(isKnownSection("toString", {})).toBe(false);
});
