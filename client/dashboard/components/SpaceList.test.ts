// @vitest-environment happy-dom
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

const api = vi.hoisted(() => ({
  api: vi.fn(),
  getSearchOverview: vi.fn(),
}));
vi.mock("../api.ts", () => ({
  ...api,
  formatApiError: (e: any) => String(e?.message ?? e),
}));

import type { VisibleSpace } from "../types.ts";
import { dashboardUrl } from "../routes.ts";
import { SpaceList } from "./SpaceList.tsx";

const spaces = [
  {
    id: "garden",
    name: "Garden",
    binding: { prefix: "/garden" },
    description: "Planting plans and harvest logs",
    listed: true,
  },
  {
    id: "recipes",
    name: "Recipes",
    binding: { prefix: "/recipes" },
    listed: true,
  },
  { id: "bikes", name: "Bikes", binding: { prefix: "/bikes" }, listed: true },
];

const states = {
  building: { state: "building", done: 1, total: 3 },
  failed: { state: "failed", reason: "disk full" },
  ready: { state: "ready", catchUp: null },
};

/** An overview whose spaces each have one index in `states[...]`. */
function overview(indexes: Record<string, keyof typeof states>) {
  return {
    model: null,
    download: null,
    spaces: Object.fromEntries(
      Object.entries(indexes).map(([id, state]) => [
        id,
        { indexes: [{ kind: "fullText", ...states[state] }] },
      ]),
    ),
  };
}

let root: HTMLElement;

beforeEach(() => {
  vi.useFakeTimers();
  root = document.createElement("div");
  document.body.append(root);
  api.api.mockReset().mockResolvedValue(spaces);
  api.getSearchOverview.mockReset();
});

afterEach(() => {
  render(null, root);
  root.remove();
  vi.useRealTimers();
});

async function mount(admin: boolean) {
  await act(() =>
    render(h(SpaceList, { admin, onUnauthorized: () => {} }), root),
  );
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
}

function badges(): string[] {
  return [...root.querySelectorAll(".sb-space-search-badge")].map(
    (b) =>
      `${b.closest("li")?.querySelector(".sb-management-row-main")?.firstChild?.textContent}: ${b.textContent}`,
  );
}

test("administrators see which spaces index or failed, refreshed while building", async () => {
  api.getSearchOverview.mockResolvedValue(
    overview({ garden: "building", recipes: "failed", bikes: "ready" }),
  );
  await mount(true);
  expect(badges()).toEqual(["Garden: Indexing", "Recipes: Search failed"]);

  api.getSearchOverview.mockResolvedValue(
    overview({ garden: "ready", recipes: "failed", bikes: "ready" }),
  );
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
  });
  expect(badges()).toEqual(["Recipes: Search failed"]);
  // Nothing builds any more: no further polls.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(20_000);
  });
  expect(api.getSearchOverview).toHaveBeenCalledTimes(2);
});

test("a failed overview shows the list without badges or an error", async () => {
  api.getSearchOverview.mockRejectedValue(new Error("Forbidden"));
  await mount(true);
  expect(root.textContent).toContain("Garden");
  expect(badges()).toEqual([]);
  expect(root.querySelector(".sb-alert")).toBeNull();
});

test("members never ask for the overview", async () => {
  await mount(false);
  expect(root.textContent).toContain("Garden");
  expect(api.getSearchOverview).not.toHaveBeenCalled();
});

test("rows show a space's description, and the filter matches it", async () => {
  await mount(false);
  const rows = () =>
    [...root.querySelectorAll("li")].map((li) => ({
      name: li.querySelector(".sb-management-row-main")?.textContent,
      description:
        li.querySelector(".sb-management-row-description")?.textContent ?? null,
    }));
  expect(rows()).toEqual([
    { name: "Garden", description: "Planting plans and harvest logs" },
    { name: "Recipes", description: null },
    { name: "Bikes", description: null },
  ]);

  const filter = root.querySelector<HTMLInputElement>(".sb-management-filter")!;
  await act(() => {
    filter.value = "harvest";
    filter.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(rows().map((r) => r.name)).toEqual(["Garden"]);
});

test("SpaceList renders canOpen=false spaces with Manage only badge and links to settings", async () => {
  const manageOnly: VisibleSpace[] = [
    {
      id: "alpha",
      name: "Alpha",
      binding: { prefix: "/alpha" },
      access: "none",
      listed: true,
      canOpen: false,
    },
    {
      id: "beta",
      name: "Beta",
      binding: { prefix: "/beta" },
      access: "read",
      listed: true,
      canOpen: true,
    },
  ];
  api.api.mockResolvedValue(manageOnly);
  api.getSearchOverview.mockResolvedValue(overview({}));

  await act(() =>
    render(h(SpaceList, { admin: true, onUnauthorized: () => {} }), root),
  );
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });

  const rows = [...root.querySelectorAll("li")];
  expect(rows).toHaveLength(2);

  const alphaLink = rows[0].querySelector<HTMLAnchorElement>(".sb-space-link")!;
  expect(rows[0].textContent).toContain("Manage only");
  expect(alphaLink.getAttribute("href")).toBe(dashboardUrl("/alpha"));

  const betaLink = rows[1].querySelector<HTMLAnchorElement>(".sb-space-link")!;
  expect(rows[1].textContent).not.toContain("Manage only");
  expect(betaLink.getAttribute("href")).toBe("/beta/");
});

test("unlisted spaces appear in a collapsed Unlisted group", async () => {
  api.api.mockReset().mockResolvedValue([
    ...spaces,
    {
      id: "library",
      name: "Team Library",
      binding: { prefix: "/library" },
      listed: false,
    },
  ]);
  api.getSearchOverview.mockResolvedValue(overview({}));
  await mount(true);
  const group = root.querySelector<HTMLDetailsElement>(
    "details.sb-space-list-unlisted",
  )!;
  expect(group).not.toBeNull();
  expect(group.open).toBe(false);
  expect(group.querySelector("summary")?.textContent).toContain("Unlisted");
  expect(group.textContent).toContain("Team Library");
  const main = root.querySelector("#spaces-list")!;
  expect(main.textContent).not.toContain("Team Library");
  expect(main.textContent).toContain("Recipes");
});

test("there is no Unlisted group when every space is listed", async () => {
  api.getSearchOverview.mockResolvedValue(overview({}));
  await mount(true);
  expect(root.querySelector("details.sb-space-list-unlisted")).toBeNull();
});

test("an account whose spaces are all unlisted isn't told it has no access", async () => {
  api.api.mockReset().mockResolvedValue([]);
  await mount(false);
  expect(root.textContent).not.toContain("don't have access");
  expect(root.textContent).toContain("No spaces in your list");
});

test("filtering opens the Unlisted group so its matches show", async () => {
  api.api.mockReset().mockResolvedValue([
    ...spaces,
    {
      id: "library",
      name: "Team Library",
      binding: { prefix: "/library" },
      listed: false,
    },
  ]);
  api.getSearchOverview.mockResolvedValue(overview({}));
  await mount(true);
  const filter = root.querySelector<HTMLInputElement>(".sb-management-filter")!;
  await act(() => {
    filter.value = "library";
    filter.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const group = root.querySelector<HTMLDetailsElement>(
    "details.sb-space-list-unlisted",
  )!;
  expect(group.open).toBe(true);
});
