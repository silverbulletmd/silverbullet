// @vitest-environment happy-dom
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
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
  { id: "alice", label: "alice", badge: "Admin", locked: true },
  { id: "bob", label: "bob" },
];

async function mount(onChange = vi.fn()) {
  await act(() =>
    render(
      h(AccessGrid, {
        heading: "User",
        rows,
        members: {},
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

test("a locked row shows full access and cannot be toggled", async () => {
  await mount();
  for (const column of ["Read", "Write", "Runtime API"]) {
    expect(box(`alice: ${column}`).checked).toBe(true);
    expect(box(`alice: ${column}`).disabled).toBe(true);
  }
  expect(root.textContent).toContain("Admin");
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
