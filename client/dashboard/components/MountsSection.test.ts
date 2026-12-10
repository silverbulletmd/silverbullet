// @vitest-environment happy-dom
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

const api = vi.hoisted(() => {
  (window as any).happyDOM.setURL("http://localhost:3000/.dashboard/garden");
  document.head.innerHTML = '<base href="http://localhost:3000/.dashboard/">';
  return {
    adminApi: vi.fn(),
    getServerInfo: vi.fn(),
    listSpaceBindings: vi.fn(),
    listUsers: vi.fn(),
    listSpaceFolders: vi.fn(),
  };
});
vi.mock("../api.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api.ts")>()),
  ...api,
}));
vi.mock("./GitSyncPage.tsx", () => ({ GitSyncPage: () => null }));

import { DashboardExtensionsContext } from "../extensions.ts";
import { NavigateProvider } from "../navigation.ts";
import { NotificationProvider } from "../notifications.tsx";
import type { SpaceInfo } from "../types.ts";
import { SpaceForm } from "./SpaceForm.tsx";

let root: HTMLElement;

const initial: SpaceInfo = {
  name: "Garden",
  folder: "spaces/garden",
  binding: { prefix: "/garden" },
  access: "none",
  members: {},
  readOnly: false,
  shell: { enabled: false, whitelist: [] },
  indexPage: "index",
  description: "",
  status: { state: "running" },
};

const binding = (id: string, name: string) => ({
  id,
  name,
  binding: { prefix: `/${id}` },
  access: "none",
});

beforeEach(() => {
  root = document.createElement("div");
  document.body.append(root);
  api.adminApi.mockReset().mockResolvedValue({ id: "garden" });
  api.getServerInfo.mockReset().mockResolvedValue({
    runtimeApi: { available: true },
    runtimeApiEnabled: true,
    searchModel: null,
  });
  api.listSpaceBindings
    .mockReset()
    .mockResolvedValue([
      binding("garden", "Garden"),
      binding("team-library", "Team Library"),
      binding("design", "Design"),
    ]);
  api.listUsers.mockReset().mockResolvedValue({});
  api.listSpaceFolders
    .mockReset()
    .mockImplementation(async (id: string, path: string) => {
      const folders: Record<string, string[]> = {
        "team-library": ["Shared", "Specs"],
        design: ["Drafts"],
      };
      return {
        status: folders[id].includes(path) ? "exists" : "missing",
        suggestions: folders[id].filter((f) => f.startsWith(path)),
      };
    });
});

afterEach(() => {
  render(null, root);
  root.remove();
});

async function mount(info: Partial<SpaceInfo> = {}) {
  await act(async () => {
    render(
      h(
        NotificationProvider,
        null,
        h(
          NavigateProvider,
          { value: vi.fn() },
          h(
            DashboardExtensionsContext.Provider,
            { value: {} },
            h(SpaceForm, {
              id: "garden",
              initial: { ...initial, ...info },
              section: "mounts",
              onSaved: () => { },
              cancelHref: "/.dashboard/",
              onDeleted: () => { },
              onUnauthorized: () => { },
            }),
          ),
        ),
      ),
      root,
    );
  });
}

const button = (label: string) =>
  [...root.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) =>
      b.textContent?.trim() === label || b.getAttribute("aria-label") === label,
  )!;
const table = () =>
  root.querySelector<HTMLTableElement>('table[aria-label="Mounts"]');
const rows = () => [...(table()?.querySelectorAll("tbody tr") ?? [])];
const sources = () => [
  ...root.querySelectorAll<HTMLSelectElement>("table select"),
];
const folderFields = () => [
  ...root.querySelectorAll<HTMLInputElement>("table input"),
];
const submit = () =>
  root.querySelector<HTMLButtonElement>('button[type="submit"]')!;

async function click(el: HTMLElement) {
  await act(async () => {
    el.click();
  });
}
async function choose(el: HTMLSelectElement, value: string) {
  await act(async () => {
    el.value = value;
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
async function type(el: HTMLInputElement, value: string) {
  await act(async () => {
    el.value = value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const patched = () => api.adminApi.mock.calls[0][2];

test("mounts_are_a_table_of_space_folder_and_remove", async () => {
  await mount({
    mounts: [
      { source: "team-library", folder: "Shared/" },
      { source: "design", folder: "Specs/" },
    ],
  });
  expect(
    [...table()!.querySelectorAll("thead th")].map((th) => th.textContent),
  ).toEqual(["Space", "Folder", ""]);
  expect(rows()).toHaveLength(2);
  expect(
    rows().map((row) => [
      row.querySelector("select")!.value,
      row.querySelector("input")!.value,
      row.querySelector("button")!.getAttribute("aria-label"),
    ]),
  ).toEqual([
    ["team-library", "Shared/", "Remove mount of Shared from Team Library"],
    ["design", "Specs/", "Remove mount of Specs from Design"],
  ]);
  expect(folderFields().map((f) => f.getAttribute("aria-label"))).toEqual([
    "Folder mounted from Team Library",
    "Folder mounted from Design",
  ]);
  expect(folderFields()[0].placeholder).toBe("Shared/");
  // The old model's controls are gone.
  expect(root.textContent).not.toContain("Read-only");
  expect(root.textContent).not.toContain("Move up");
});

test("no_mounts_shows_no_table", async () => {
  await mount();
  expect(table()).toBeNull();
  expect(button("Add mount")).toBeTruthy();
});

test("adding_a_mount_saves_its_folder", async () => {
  await mount();
  await click(button("Add mount"));
  await choose(sources()[0], "team-library");
  await click(button("Add mount"));
  await choose(sources()[1], "design");
  await type(folderFields()[0], "Shared");
  await type(folderFields()[1], "/Specs/");
  await click(submit());
  expect(api.adminApi).toHaveBeenCalledWith("PATCH", "spaces/garden", {
    mounts: [
      { source: "team-library", folder: "Shared/" },
      { source: "design", folder: "Specs/" },
    ],
  });
  // The host itself is never offered as a source.
  expect([...sources()[0].options].map((o) => o.value).includes("garden")).toBe(
    false,
  );
});

test("the_remove_button_removes_its_own_row", async () => {
  await mount({
    mounts: [
      { source: "team-library", folder: "Shared/" },
      { source: "design", folder: "Specs/" },
      { source: "team-library", folder: "Notes/" },
    ],
  });
  await click(button("Remove mount of Specs from Design"));
  expect(folderFields().map((f) => f.value)).toEqual(["Shared/", "Notes/"]);
  await click(submit());
  expect(patched().mounts).toEqual([
    { source: "team-library", folder: "Shared/" },
    { source: "team-library", folder: "Notes/" },
  ]);
});

test("retyping_a_saved_folder_without_its_slash_is_not_a_change", async () => {
  await mount({ mounts: [{ source: "design", folder: "Shared/" }] });
  expect(submit().disabled).toBe(true);
  await type(folderFields()[0], "Shared");
  expect(submit().disabled).toBe(true);
  await type(folderFields()[0], "Other");
  expect(submit().disabled).toBe(false);
});

test("library_and_public_host_warnings", async () => {
  const library = "Space Lua included";
  await mount({ mounts: [{ source: "team-library", folder: "Shared/" }] });
  expect(root.textContent).not.toContain(library);
  expect(root.textContent).not.toContain("become public");
  await type(folderFields()[0], "Library/x/");
  expect(root.textContent).toContain(
    "Everything under a mounted Library/ folder, Space Lua included, runs in this space.",
  );
  await type(folderFields()[0], "Library");
  expect(root.textContent).toContain(library);
  await type(folderFields()[0], "Libraryish/");
  expect(root.textContent).not.toContain(library);
  render(null, root);
  await mount({
    access: "read",
    mounts: [{ source: "team-library", folder: "Shared/" }],
  });
  expect(root.textContent).toContain(
    "Mounted pages become public through this space.",
  );
});

test("hidden_host_files_are_listed", async () => {
  await mount({
    mounts: [{ source: "design", folder: "Shared/" }],
    mountClashes: ["Shared/Plan.md", "Shared/Notes.md"],
  });
  expect(root.textContent).toContain("Hidden by a mounted folder");
  expect(root.textContent).toContain("Shared/Plan.md");
  expect(root.textContent).toContain("Shared/Notes.md");
});

test("a_row_error_shows_on_its_row", async () => {
  api.adminApi.mockRejectedValue([
    { field: "garden.mounts.1.folder", message: "overlaps Shared/" },
  ]);
  await mount({
    mounts: [
      { source: "team-library", folder: "Shared/" },
      { source: "design", folder: "Specs/" },
    ],
  });
  await type(folderFields()[1], "Shared/Sub");
  await click(submit());
  const [first, second] = rows();
  expect(first.textContent).not.toContain("Overlaps Shared/");
  expect(second.textContent).toContain("Overlaps Shared/");
  expect(folderFields()[1].getAttribute("aria-invalid")).toBe("true");
  // Not repeated above the form.
  expect(root.textContent?.split("Overlaps Shared/").length).toBe(2);
});

test("a_section_error_is_shown_above", async () => {
  api.adminApi.mockRejectedValue([
    {
      field: "garden.mounts",
      message:
        "files already in mounted folder Shared/: Shared/Plan.md — move them first",
    },
  ]);
  await mount({ mounts: [{ source: "design", folder: "Specs/" }] });
  await type(folderFields()[0], "Shared");
  await click(submit());
  expect(root.textContent).toContain("Mounts: Files already in mounted folder");
  expect(rows()[0].textContent).not.toContain("Shared/Plan.md");
});

test("the_folder_field_suggests_the_selected_sources_folders", async () => {
  await mount({ mounts: [{ source: "team-library", folder: "S" }] });
  const settle = () => act(() => new Promise((r) => setTimeout(r, 250)));
  const options = () =>
    [...root.querySelectorAll("table [role=option]")].map((o) => o.textContent);
  const status = () =>
    root.querySelector("table .sb-folder-status")?.textContent ?? null;
  await act(async () => {
    folderFields()[0].focus();
  });
  await settle();
  expect(folderFields()[0].getAttribute("role")).toBe("combobox");
  expect(options()).toEqual(["Shared/", "Specs/"]);
  expect(api.listSpaceFolders).toHaveBeenCalledWith("team-library", "S");
  expect(status()).toBe("doesn't exist in Team Library");

  // Another source: its own folders, looked up again.
  await choose(sources()[0], "design");
  await act(async () => {
    folderFields()[0].focus();
  });
  await settle();
  expect(options()).toEqual([]);
  expect(api.listSpaceFolders).toHaveBeenCalledWith("design", "S");
  expect(status()).toBe("doesn't exist in Design");

  // Back again: answered from the cache.
  await choose(sources()[0], "team-library");
  await settle();
  expect(api.listSpaceFolders).toHaveBeenCalledTimes(2);

  await type(folderFields()[0], "Shared");
  await settle();
  expect(status()).toBeNull();
});
