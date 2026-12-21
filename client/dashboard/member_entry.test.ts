import { expect, test } from "vitest";
import {
  changeMemberAccess,
  changeMemberEntry,
  effectiveEntry,
} from "./member_entry.ts";

test("writer opt-out survives role edits and unknown fields survive", () => {
  expect(
    changeMemberAccess(
      { role: "write", runtimeApi: false, future: 1 },
      "write",
    ),
  ).toEqual({ role: "write", runtimeApi: false, future: 1 });
});
test("removing write revokes runtime and restoring write does not restore it", () => {
  const reader = changeMemberAccess(
    { role: "write", runtimeApi: true },
    "read",
  );
  expect(reader).toEqual({ role: "read", runtimeApi: false });
  expect(changeMemberAccess(reader, "write")?.runtimeApi).toBe(false);
});
test("new writers default on and readers default off", () => {
  expect(changeMemberAccess(undefined, "write")).toEqual({
    role: "write",
    runtimeApi: true,
  });
  expect(changeMemberAccess(undefined, "read")).toEqual({
    role: "read",
    runtimeApi: false,
  });
  expect(changeMemberAccess({ role: "write" }, "none")).toBeUndefined();
});

test("an admin without an entry has full access; a none entry has nothing", () => {
  expect(effectiveEntry(undefined, true)).toEqual({
    role: "write",
    runtimeApi: true,
  });
  expect(effectiveEntry({ role: "none" }, true)).toBeUndefined();
  expect(effectiveEntry(undefined, false)).toBeUndefined();
});
test("an admin giving up access stores none; a member's entry is removed", () => {
  expect(changeMemberAccess(undefined, "none", true)).toEqual({ role: "none" });
  expect(changeMemberAccess({ role: "read" }, "none", false)).toBeUndefined();
});
test("an admin edit that lands on full access goes back to no entry", () => {
  expect(changeMemberAccess({ role: "none" }, "write", true)).toBeUndefined();
  const unlisted = changeMemberEntry(undefined, { listed: false }, true);
  expect(unlisted).toEqual({ role: "write", runtimeApi: true, listed: false });
  expect(changeMemberEntry(unlisted, { listed: true }, true)).toBeUndefined();
});
test("an admin entry with unknown fields is kept", () => {
  expect(
    changeMemberAccess({ role: "read", future: 1 }, "write", true),
  ).toEqual({ role: "write", runtimeApi: false, future: 1 });
});
