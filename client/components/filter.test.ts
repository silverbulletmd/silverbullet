// @vitest-environment happy-dom
import { h, render as renderInto } from "preact";
import { renderToString } from "preact-render-to-string";
import { act } from "preact/test-utils";
import { afterEach, expect, test } from "vitest";
import { FilterList, newEntry, offerNewEntry } from "./filter.tsx";

/** Rendered with `class` first in every tag: where the renderer puts it
 * (preact/compat moves it last) is not what these tests are about. */
function render(props: Partial<Parameters<typeof FilterList>[0]> = {}) {
  return classFirst(
    renderToString(
      h(FilterList, {
        label: "SilverBullet space",
        placeholder: "Pick one",
        helpText: "",
        onSelect: () => {},
        options: [
          { name: "Alpha", description: "First space", hint: "Current" },
          {
            name: "Beta",
            hint: "Old",
            hintInactive: true,
            cssClass: "festive",
          },
        ],
        ...props,
      }),
    ),
  );
}

function classFirst(html: string): string {
  return html.replace(/<(\w+)([^>]*?) (class="[^"]*")/g, "<$1 $3$2");
}

test("filter box uses the page picker's (navigator) structure", () => {
  const html = render();
  expect(html).toContain('class="sb-nav-root sb-nav-root-modal sb-filter-box"');
  expect(html).toMatch(
    /<div class="sb-nav-header"><div class="sb-nav-header-row"><label class="sb-nav-title">SilverBullet space<\/label><input/,
  );
  // A borderless navigator input, not the bordered form `.sb-input`
  expect(html).toMatch(/<input[^>]*class="sb-nav-input"/);
  expect(html).not.toContain("sb-input");
  expect(html).toContain('placeholder="Pick one"');
  expect(html).toContain('<div class="sb-nav-body sb-result-list"');
});

test("filter box rows render like navigator rows", () => {
  const html = render();
  // First row selected; legacy option classes kept as hooks for user CSS
  expect(html).toMatch(
    /<div class="sb-nav-row sb-nav-selected sb-option sb-selected-option"[^>]*><span class="sb-nav-primary">Alpha<\/span><span class="sb-nav-description" dir="auto">First space<\/span><span class="sb-nav-chip sb-nav-chip-hint">Current<\/span><\/div>/,
  );
  expect(html).toMatch(
    /<div class="sb-nav-row sb-option sb-decorated-object festive"[^>]*><span class="sb-nav-primary">Beta<\/span><span class="sb-nav-chip sb-nav-chip-hint sb-nav-chip-inactive">Old<\/span><\/div>/,
  );
});

test("filter box shows help text in the navigator help row only when given", () => {
  expect(render()).not.toContain("sb-nav-help");
  expect(render({ helpText: "Select <b>one</b>" })).toContain(
    '<div class="sb-nav-help">Select <b>one</b></div>',
  );
});

test("a typed name that matches no option is offered second, marked new", () => {
  const results = offerNewEntry(
    [{ name: "aliases" }, { name: "authors" }],
    "rating",
    "Add",
  );
  expect(results).toEqual([
    { name: "aliases" },
    { name: "rating", hint: "Add", isNew: true },
    { name: "authors" },
  ]);
  expect(offerNewEntry([], "rating", "Add")).toEqual([
    { name: "rating", hint: "Add", isNew: true },
  ]);
});

test("an exact match or an empty phrase offers no new entry", () => {
  expect(offerNewEntry([{ name: "rating" }], "rating", "Add")).toEqual([
    { name: "rating" },
  ]);
  expect(offerNewEntry([{ name: "rating" }], "", "Add")).toEqual([
    { name: "rating" },
  ]);
});

test("Shift-Enter's entry is marked new and claims no type", () => {
  expect(newEntry("rating")).toEqual({ name: "rating", isNew: true });
});

afterEach(() => {
  renderInto(null, document.body);
  document.body.replaceChildren();
});

async function openFilter() {
  await act(() => {
    renderInto(
      h(FilterList, {
        label: "Run",
        placeholder: "",
        helpText: "",
        onSelect: () => {},
        options: [{ name: "Alpha" }, { name: "Beta" }, { name: "Gamma" }],
      }),
      document.body,
    );
  });
  return document.querySelector<HTMLInputElement>(".sb-nav-input")!;
}

async function press(input: HTMLInputElement, key: string, shiftKey = false) {
  const e = new KeyboardEvent("keydown", {
    key,
    shiftKey,
    bubbles: true,
    cancelable: true,
  });
  await act(() => {
    input.dispatchEvent(e);
  });
  return e;
}

const selected = () =>
  document.querySelector(".sb-nav-selected .sb-nav-primary")?.textContent;

test("Shift+Home and Shift+End are left to the text box, to select text", async () => {
  const input = await openFilter();
  await press(input, "ArrowDown");
  expect(selected()).toBe("Beta");
  for (const key of ["Home", "End"]) {
    expect((await press(input, key, true)).defaultPrevented).toBe(false);
    expect(selected()).toBe("Beta");
  }
});

test("Home and End without Shift still jump to the first and last option", async () => {
  const input = await openFilter();
  expect((await press(input, "End")).defaultPrevented).toBe(true);
  expect(selected()).toBe("Gamma");
  expect((await press(input, "Home")).defaultPrevented).toBe(true);
  expect(selected()).toBe("Alpha");
});
