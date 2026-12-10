// @vitest-environment happy-dom
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { MemberEntry } from "../types.ts";
import { AccessGrid, type AccessGridRow } from "./AccessGrid.tsx";

let root: HTMLElement;
beforeEach(() => {
  root = document.createElement("div");
  document.body.append(root);
});
afterEach(() => {
  render(null, root);
  root.remove();
});

const rows: AccessGridRow[] = [
  { id: "alice", label: "alice", badge: "Admin", implicitFull: true },
  { id: "bob", label: "bob" },
];

async function mount(
  onChange = vi.fn(),
  members: Record<string, MemberEntry> = {},
) {
  await act(() =>
    render(
      h(AccessGrid, {
        heading: "User",
        rows,
        members,
        frozen: false,
        runtimeAvailable: true,
        onChange,
      }),
      root,
    ),
  );
  return onChange;
}

const box = (label: string) =>
  root.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;

test("an admin row without an entry shows full access and is editable", async () => {
  await mount();
  for (const column of ["Read", "Write", "Runtime API"]) {
    expect(box(`alice: ${column}`).checked).toBe(true);
    expect(box(`alice: ${column}`).disabled).toBe(false);
  }
  expect(root.textContent).toContain("Admin");
});

test("unticking Read on an admin row stores role none", async () => {
  const onChange = await mount();
  await act(() => box("alice: Read").click());
  expect(onChange).toHaveBeenCalledWith("alice", { role: "none" });
});

test("unticking Write on an admin row keeps read", async () => {
  const onChange = await mount();
  await act(() => box("alice: Write").click());
  expect(onChange).toHaveBeenCalledWith("alice", {
    role: "read",
    runtimeApi: false,
  });
});

test("unticking Runtime API on an admin row keeps write", async () => {
  const onChange = await mount();
  await act(() => box("alice: Runtime API").click());
  expect(onChange).toHaveBeenCalledWith("alice", {
    role: "write",
    runtimeApi: false,
  });
});

test("an admin row with role none shows nothing checked", async () => {
  const onChange = await mount(vi.fn(), { alice: { role: "none" } });
  expect(box("alice: Read").checked).toBe(false);
  expect(box("alice: Read").disabled).toBe(false);
  await act(() => box("alice: Read").click());
  expect(onChange).toHaveBeenCalledWith("alice", {
    role: "read",
    runtimeApi: false,
  });
});

test("unticking Read on a member row still removes the entry", async () => {
  const onChange = await mount(vi.fn(), { bob: { role: "read" } });
  await act(() => box("bob: Read").click());
  expect(onChange).toHaveBeenCalledWith("bob", undefined);
});

test("checking a column hands the row's new entry to onChange", async () => {
  const onChange = await mount();
  expect(box("bob: Runtime API").disabled).toBe(true);
  await act(() => box("bob: Write").click());
  expect(onChange).toHaveBeenCalledWith("bob", {
    role: "write",
    runtimeApi: true,
  });
});

test("renders a Listed checkbox per member, checked by default", async () => {
  await mount(vi.fn(), { bob: { role: "read" } });
  expect(box("bob: Listed").checked).toBe(true);
  expect(box("bob: Listed").disabled).toBe(false);
});

test("unchecking Listed keeps runtimeApi", async () => {
  const onChange = await mount(vi.fn(), {
    bob: { role: "write", runtimeApi: false },
  });
  await act(() => box("bob: Listed").click());
  expect(onChange).toHaveBeenCalledWith("bob", {
    role: "write",
    runtimeApi: false,
    listed: false,
  });
});

test("Listed is disabled for rows without access", async () => {
  await mount();
  expect(box("bob: Listed").checked).toBe(false);
  expect(box("bob: Listed").disabled).toBe(true);
});

test("Listed stays editable on a frozen space", async () => {
  await act(() =>
    render(
      h(AccessGrid, {
        heading: "User",
        rows,
        members: { bob: { role: "read", listed: false } },
        frozen: true,
        runtimeAvailable: true,
        onChange: vi.fn(),
      }),
      root,
    ),
  );
  expect(box("bob: Listed").checked).toBe(false);
  expect(box("bob: Listed").disabled).toBe(false);
});

test("ticking Write on an admin row with role none restores full access by default", async () => {
  const onChange = await mount(vi.fn(), { alice: { role: "none" } });
  await act(() => box("alice: Write").click());
  expect(onChange).toHaveBeenCalledWith("alice", undefined);
});

test("only an admin row without an entry notes its default", async () => {
  await mount(vi.fn(), { alice: { role: "read" } });
  expect(root.textContent).not.toContain("Full access by default");
  await mount();
  expect(root.textContent).toContain("Full access by default");
});
