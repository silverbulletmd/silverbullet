import { expect, test } from "vitest";
import { inReadOnlyFolder } from "./read_only_folders.ts";

test("a path is in a read-only folder when the folder holds it at any depth", () => {
  const folders = ["Shared", "Library/team"];
  expect(inReadOnlyFolder("Shared/Plan.md", folders)).toBe(true);
  expect(inReadOnlyFolder("Shared/Sub/Plan.md", folders)).toBe(true);
  expect(inReadOnlyFolder("Library/team/Notes.md", folders)).toBe(true);
  expect(inReadOnlyFolder("Shared.md", folders)).toBe(false);
  expect(inReadOnlyFolder("Shared More/Plan.md", folders)).toBe(false);
  expect(inReadOnlyFolder("Library/Other.md", folders)).toBe(false);
  expect(inReadOnlyFolder("Shared/Plan.md", [])).toBe(false);
});
