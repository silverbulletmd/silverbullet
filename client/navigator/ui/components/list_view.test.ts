// @vitest-environment happy-dom
import { createElement, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, test, vi } from "vitest";
import type { RankedRow } from "../engine.ts";
import { CreateRow } from "./create_row.tsx";
import { ListView, listOptionId } from "./list_view.tsx";

afterEach(() => {
  document.body.replaceChildren();
});

const entry = (name: string) =>
  ({ row: { primary: name, obj: { name } } }) as unknown as RankedRow;

function mount(
  props: Partial<Parameters<typeof ListView>[0]> & { selectedIndex: number },
  host = document.createElement("div"),
) {
  document.body.append(host);
  const create = (selected: boolean, optionId?: string) =>
    createElement(CreateRow, {
      phrase: "new page",
      hasIcon: false,
      selected,
      optionId,
      onClick: vi.fn(),
    });
  void act(() =>
    render(
      createElement(ListView, {
        client: {},
        rows: [entry("A"), entry("B")],
        showEmpty: false,
        hasIcon: false,
        readOnly: false,
        onAction: vi.fn(),
        createRow: create,
        ...props,
      } as Parameters<typeof ListView>[0]),
      host,
    ),
  );
  return { host, create };
}

const options = (host: Element) => [...host.querySelectorAll("[role=option]")];

test("with a listId the list is a listbox of options with unique ids", () => {
  const { host } = mount({ listId: "sb-nav-list-modal", selectedIndex: 1 });
  const list = host.querySelector(".sb-nav-list")!;
  expect(list.getAttribute("role")).toBe("listbox");
  expect(list.id).toBe("sb-nav-list-modal");
  const rows = options(host);
  expect(rows.map((r) => r.id)).toEqual([
    listOptionId("sb-nav-list-modal", 0),
    listOptionId("sb-nav-list-modal", 1),
  ]);
  expect(rows.map((r) => r.getAttribute("aria-selected"))).toEqual([
    "false",
    "true",
  ]);
});

test("the create slot is an option too, numbered in sequence", () => {
  const { host } = mount({
    listId: "l",
    rows: [entry("A"), undefined, entry("B")],
    selectedIndex: 1,
  });
  const rows = options(host);
  expect(rows.map((r) => r.id)).toEqual([
    "l-option-0",
    "l-option-1",
    "l-option-2",
  ]);
  expect(rows[1].classList.contains("sb-nav-create")).toBe(true);
  expect(rows.map((r) => r.getAttribute("aria-selected"))).toEqual([
    "false",
    "true",
    "false",
  ]);
});

test("moving the selection moves aria-selected", () => {
  const host = document.createElement("div");
  mount({ listId: "l", selectedIndex: 0 }, host);
  expect(options(host)[0].getAttribute("aria-selected")).toBe("true");
  mount({ listId: "l", selectedIndex: 1 }, host);
  expect(options(host).map((r) => r.getAttribute("aria-selected"))).toEqual([
    "false",
    "true",
  ]);
});

test("without a listId no ARIA roles or row ids are added", () => {
  const { host } = mount({ selectedIndex: 0 });
  expect(host.querySelector(".sb-nav-list")!.getAttribute("role")).toBeNull();
  expect(host.querySelector("[role]")).toBeNull();
  expect(host.querySelector(".sb-nav-row")!.id).toBe("");
  expect(host.querySelector("[aria-selected]")).toBeNull();
});
