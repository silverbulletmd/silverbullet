// @vitest-environment happy-dom
import { h, render } from "preact";
import { useState } from "preact/hooks";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  type FolderLookup,
  type FolderStatus,
  FolderInput,
  fsDirsLookup,
  spaceFolderStatus,
  trimFolderSlashes,
} from "./FolderInput.tsx";

let root: HTMLElement;

beforeEach(() => {
  vi.useFakeTimers();
  root = document.createElement("div");
  document.body.append(root);
});

afterEach(() => {
  render(null, root);
  root.remove();
  vi.useRealTimers();
});

/** A tree of folders, answered as the server's endpoints do. */
const tree = ["Notes", "Shared", "Shared/Team", "Specs"];
const lookup = vi.fn<FolderLookup>(async (path) => {
  const slash = path.lastIndexOf("/");
  const parent = path.slice(0, slash + 1);
  const partial = path.slice(slash + 1);
  const suggestions = tree.filter((f) => {
    const rest = f.slice(parent.length);
    return (
      f.startsWith(parent) && !rest.includes("/") && rest.startsWith(partial)
    );
  });
  const exists = tree.includes(path.replace(/\/$/, ""));
  return { status: exists ? "exists" : "missing", writable: true, suggestions };
});

let value = "";

async function settle() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(250);
  });
}

async function mount(initial = "") {
  value = initial;
  function Harness() {
    const [v, setV] = useState(initial);
    return h(FolderInput, {
      id: "folder",
      value: v,
      onChange: (next: string) => {
        value = next;
        setV(next);
      },
      lookup,
      describeStatus: spaceFolderStatus,
    });
  }
  await act(() => render(h(Harness, null), root));
  await settle();
}

const input = () => root.querySelector<HTMLInputElement>("input")!;
const options = () =>
  [...root.querySelectorAll<HTMLElement>("[role=option]")].map(
    (o) => o.textContent,
  );

async function key(k: string) {
  await act(() => {
    input().dispatchEvent(
      new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }),
    );
  });
}

async function type(text: string) {
  await act(() => {
    input().value = text;
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });
  await settle();
}

async function focus() {
  await act(() => {
    input().focus();
  });
}

test("is a combobox whose listbox opens on focus with folder suggestions", async () => {
  await mount();
  expect(input().getAttribute("role")).toBe("combobox");
  expect(input().getAttribute("aria-expanded")).toBe("false");
  await focus();
  const listbox = root.querySelector("[role=listbox]")!;
  expect(input().getAttribute("aria-controls")).toBe(listbox.id);
  expect(input().getAttribute("aria-expanded")).toBe("true");
  expect(options()).toEqual(["Notes/", "Shared/", "Specs/"]);
});

test("typing narrows the suggestions to the last segment", async () => {
  await mount();
  await focus();
  await type("S");
  expect(options()).toEqual(["Shared/", "Specs/"]);
  expect(root.querySelector(".sb-folder-status")?.textContent).toBe(
    "will be created",
  );
});

test("arrow keys move the active option and Enter descends into it", async () => {
  await mount();
  await focus();
  await type("S");
  await key("ArrowDown");
  const first = root.querySelector("[role=option]")!;
  expect(first.getAttribute("aria-selected")).toBe("true");
  expect(input().getAttribute("aria-activedescendant")).toBe(first.id);
  await key("ArrowUp");
  expect(input().getAttribute("aria-activedescendant")).toBe(
    root.querySelectorAll("[role=option]")[1].id,
  );
  await key("ArrowDown");
  await key("Enter");
  expect(value).toBe("Shared/");
  await settle();
  expect(options()).toEqual(["Shared/Team/"]);
  expect(root.querySelector(".sb-folder-status")?.textContent).toBe(
    "✓ directory exists",
  );
});

test("Escape closes the list, and Enter without an active option is left alone", async () => {
  await mount("S");
  await focus();
  await key("Escape");
  expect(input().getAttribute("aria-expanded")).toBe("false");
  expect(options()).toEqual([]);
  await key("Enter");
  expect(value).toBe("S");
  await key("ArrowDown");
  expect(input().getAttribute("aria-expanded")).toBe("true");
});

test("clicking an option picks it", async () => {
  await mount();
  await focus();
  const notes = [...root.querySelectorAll<HTMLElement>("[role=option]")][0];
  await act(() => notes.click());
  expect(value).toBe("Notes/");
});

test("a failed lookup just means no suggestions and no status", async () => {
  lookup.mockResolvedValueOnce(null);
  await mount("Shared");
  await focus();
  expect(options()).toEqual([]);
  expect(root.querySelector(".sb-folder-status")).toBeNull();
});

test("space folder statuses and saved form", () => {
  const status = (s: Partial<FolderStatus>) =>
    spaceFolderStatus({ status: "exists", suggestions: [], ...s });
  const text = (node: unknown) => {
    const el = document.createElement("div");
    render(node as any, el);
    return el.textContent;
  };
  expect(text(status({ writable: true }))).toBe("✓ directory exists");
  expect(text(status({ writable: false }))).toBe("not writable");
  expect(text(status({ status: "missing" }))).toBe("will be created");
  expect(text(status({ status: "notADirectory" }))).toBe("not a directory");
  // A notice about the folder's contents sits under the status, not above
  // the form, so typing doesn't shift the fields.
  expect(
    text(
      spaceFolderStatus(
        { status: "exists", suggestions: [], writable: true },
        "Has notes",
      ),
    ),
  ).toBe("✓ directory existsHas notes");
  expect(
    text(
      spaceFolderStatus({ status: "missing", suggestions: [] }, "Has notes"),
    ),
  ).toBe("will be created");
  expect(trimFolderSlashes("spaces/notes//")).toBe("spaces/notes");
  expect(trimFolderSlashes("/")).toBe("/");
});

test("fsDirsLookup asks fs/dirs under its base, and a failure is null", async () => {
  const fetchMock = vi.fn(async (_url: string) => ({
    ok: true,
    json: async () => ({ status: "exists", writable: true, suggestions: [] }),
  }));
  vi.stubGlobal("fetch", fetchMock);
  try {
    const answer = await fsDirsLookup("/.setup/api")("a b/");
    expect(fetchMock.mock.calls[0][0]).toBe(
      "/.setup/api/fs/dirs?path=a%20b%2F",
    );
    expect(answer?.status).toBe("exists");
    fetchMock.mockResolvedValueOnce({ ok: false } as any);
    expect(await fsDirsLookup("api/admin")("x")).toBeNull();
  } finally {
    vi.unstubAllGlobals();
  }
});
