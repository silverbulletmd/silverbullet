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
  };
});
vi.mock("../api.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api.ts")>()),
  ...api,
}));
vi.mock("./GitSyncPage.tsx", () => ({ GitSyncPage: () => null }));

import {
  DashboardExtensionsContext,
  type SpaceSectionExtension,
  type SpaceSectionSlot,
  spaceSectionSlot,
} from "../extensions.ts";
import { canNavigate, NavigateProvider } from "../navigation.ts";
import { NotificationProvider } from "../notifications.tsx";
import type { FieldError, SpaceInfo } from "../types.ts";
import { SpaceEditor } from "./SpaceEditor.tsx";

let root: HTMLElement;

const base: SpaceInfo = {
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
  mounts: [{ source: "design", folder: "Shared/" }],
  mountClashes: ["Shared/Plan.md"],
};

beforeEach(() => {
  root = document.createElement("div");
  document.body.append(root);
  api.getServerInfo.mockReset().mockResolvedValue({
    runtimeApi: { available: true },
    runtimeApiEnabled: true,
    searchModel: null,
  });
  api.listSpaceBindings.mockReset().mockResolvedValue([
    {
      id: "garden",
      name: "Garden",
      binding: { prefix: "/garden" },
      access: "none",
    },
    {
      id: "design",
      name: "Design",
      binding: { prefix: "/design" },
      access: "none",
    },
  ]);
  api.listUsers.mockReset().mockResolvedValue({});
});

afterEach(() => {
  render(null, root);
  root.remove();
});

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

type FileSystemValue = { folder: string; clashes: string[] };

/** An extension section editing one folder, listing its clashes and errors. */
function fileSystemSection(
  save: SpaceSectionSlot<FileSystemValue>["save"],
): SpaceSectionExtension {
  return {
    id: "fileSystem",
    label: "File system",
    before: "revisions",
    slot: spaceSectionSlot<FileSystemValue>({
      load: async () => ({ folder: "Shared", clashes: ["Shared/Plan.md"] }),
      save,
      equals: (a, b) => a.folder === b.folder,
      render: ({ value, onChange, errors }) =>
        h(
          "div",
          null,
          h("input", {
            "aria-label": "Folder",
            value: value.folder,
            onInput: (e: Event) =>
              onChange({
                ...value,
                folder: (e.currentTarget as HTMLInputElement).value,
              }),
          }),
          h("p", null, value.clashes.join(", ")),
          h(
            "ul",
            { class: "slot-errors" },
            errors.map((error) => h("li", null, error.message)),
          ),
        ),
    }),
  };
}

async function show(
  props: { id?: string; section?: string },
  extension: SpaceSectionExtension,
) {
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
            { value: { spaceSections: [extension] } },
            h(SpaceEditor, { ...props, onUnauthorized: () => {} }),
          ),
        ),
      ),
      root,
    );
  });
  // The space loads, then the form mounts and its section's slot loads.
  await settle();
  await settle();
}

const extensionSection = () =>
  root.querySelector<HTMLElement>('[data-section="fileSystem"]')!;
const extensionSubmit = () =>
  extensionSection().querySelector<HTMLButtonElement>('button[type="submit"]')!;
const folderInput = () =>
  root.querySelector<HTMLInputElement>('input[aria-label="Folder"]')!;
const navLink = (label: string) =>
  [...root.querySelectorAll<HTMLAnchorElement>("a[href*='/garden']")].find(
    (a) => a.textContent?.trim().startsWith(label),
  )!;

async function typeFolder(value: string) {
  await act(async () => {
    folderInput().value = value;
    folderInput().dispatchEvent(new Event("input", { bubbles: true }));
  });
}

test("saving an extension section calls only its slot, and takes the value it returns", async () => {
  api.adminApi.mockReset().mockResolvedValue(base);
  const save = vi.fn(async (_spaceId: string, value: FileSystemValue) => ({
    ...value,
    clashes: [],
  }));
  await show({ id: "garden", section: "fileSystem" }, fileSystemSection(save));
  expect(
    [...root.querySelectorAll<HTMLAnchorElement>("a[href*='/garden']")]
      .map((a) => a.textContent?.trim())
      .filter((label) => label && !label.startsWith("Open space")),
  ).toEqual([
    "General",
    "Access",
    "File system",
    "Revisions",
    "Search",
    "Advanced",
  ]);
  // Mounts are no longer a core section.
  expect(root.textContent).not.toContain("Add mount");
  expect(root.textContent).toContain("Shared/Plan.md");
  const submit = extensionSubmit();
  expect(submit.disabled).toBe(true);
  await typeFolder("Other");
  expect(submit.disabled).toBe(false);
  await act(async () => {
    submit.click();
  });
  await settle();
  expect(save).toHaveBeenCalledWith("garden", {
    folder: "Other",
    clashes: ["Shared/Plan.md"],
  });
  expect(api.adminApi).not.toHaveBeenCalledWith(
    "PATCH",
    expect.anything(),
    expect.anything(),
  );
  // The returned value is both the edited and the saved one.
  expect(root.textContent).not.toContain("Shared/Plan.md");
  expect(submit.disabled).toBe(true);
});

test("an existing space gets a hidden section per extension, and no core Mounts", async () => {
  api.adminApi.mockReset().mockResolvedValue(base);
  const extension = fileSystemSection(async () => {});
  await show({ id: "garden" }, extension);
  expect(extensionSection().hidden).toBe(true);
  expect(root.textContent).not.toContain("Add mount");
  const core = root.querySelector<HTMLElement>("#space-name")!;
  expect(core.closest("[hidden]")).toBeNull();
  await show({ id: "garden", section: "fileSystem" }, extension);
  expect(extensionSection().hidden).toBe(false);
  // The core form is hidden, Save and all.
  expect(core.closest("[hidden]")).not.toBeNull();
  expect(
    [...root.querySelectorAll<HTMLButtonElement>('button[type="submit"]')]
      .filter((button) => !button.closest("[hidden]"))
      .map((button) => button.closest("[data-section]")),
  ).toEqual([extensionSection()]);
});

test("creating a space shows no extension sections", async () => {
  api.adminApi.mockReset().mockResolvedValue(base);
  await show(
    {},
    fileSystemSection(async () => {}),
  );
  expect(root.textContent).not.toBe("");
  expect(root.querySelector('[data-section="fileSystem"]')).toBeNull();
});

test("an extension section's save errors are handed to its render", async () => {
  api.adminApi.mockReset().mockResolvedValue(base);
  const refused: FieldError[] = [
    { field: "folder", message: "Folder is already mounted" },
  ];
  await show(
    { id: "garden", section: "fileSystem" },
    fileSystemSection(async () => {
      throw refused;
    }),
  );
  await typeFolder("Other");
  await act(async () => {
    extensionSubmit().click();
  });
  await settle();
  expect(root.querySelector(".slot-errors")?.textContent).toBe(
    "Folder is already mounted",
  );
});

test("unsaved extension edits mark their tab, survive switching tabs and guard leaving", async () => {
  api.adminApi.mockReset().mockResolvedValue(base);
  const confirm = vi.fn(() => false);
  vi.stubGlobal("confirm", confirm);
  try {
    const extension = fileSystemSection(async () => {});
    await show({ id: "garden", section: "fileSystem" }, extension);
    expect(navLink("File system").dataset.dirty).toBeUndefined();
    expect(canNavigate("http://localhost:3000/.dashboard/")).toBe(true);
    await typeFolder("Other");
    expect(navLink("File system").dataset.dirty).toBe("true");
    expect(navLink("General").dataset.dirty).toBeUndefined();
    expect(canNavigate("http://localhost:3000/.dashboard/")).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(1);
    // Another tab and back: the edit is still there.
    await show({ id: "garden", section: "general" }, extension);
    expect(extensionSection().hidden).toBe(true);
    await show({ id: "garden", section: "fileSystem" }, extension);
    expect(folderInput().value).toBe("Other");
    await act(async () => {
      extensionSubmit().click();
    });
    await settle();
    expect(navLink("File system").dataset.dirty).toBeUndefined();
    expect(canNavigate("http://localhost:3000/.dashboard/")).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
  }
});
