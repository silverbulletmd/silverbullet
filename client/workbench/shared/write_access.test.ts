import { expect, test } from "vitest";
import { readOnlyNote } from "./write_access.ts";

test("a read-only folder is named in the note", () => {
  expect(readOnlyNote({ writable: false, folder: "Library" }, "x")).toBe(
    "Library/ is read-only for you.",
  );
});

test("without a folder, the tool's own note is used", () => {
  expect(readOnlyNote({ writable: false }, "x")).toBe("x");
});

test("a writable target gets no note", () => {
  expect(readOnlyNote({ writable: true }, "x")).toBeUndefined();
});
