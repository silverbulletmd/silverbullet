import { expect, test } from "vitest";
import { blocksFolderDelete, inReadOnlyFolder } from "./read_only_folders.ts";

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

test('the space root ("") holds every path', () => {
  expect(inReadOnlyFolder("Plan.md", [""])).toBe(true);
  expect(inReadOnlyFolder("Projects/Plan.md", [""])).toBe(true);
});

test("deleting a folder is blocked when it lies in, is, or holds a read-only folder", () => {
  const folders = ["Library/Std"];
  expect(blocksFolderDelete("Library", folders)).toBe(true);
  expect(blocksFolderDelete("Library/Std", folders)).toBe(true);
  expect(blocksFolderDelete("Library/Std/Old", folders)).toBe(true);
  expect(blocksFolderDelete("", folders)).toBe(true);
  expect(blocksFolderDelete("Journal", folders)).toBe(false);
  expect(blocksFolderDelete("Library/Stdlib", folders)).toBe(false);
  expect(blocksFolderDelete("", [])).toBe(false);
});
