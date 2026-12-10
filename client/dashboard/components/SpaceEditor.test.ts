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

import { DashboardExtensionsContext } from "../extensions.ts";
import { NavigateProvider } from "../navigation.ts";
import { NotificationProvider } from "../notifications.tsx";
import type { SpaceInfo } from "../types.ts";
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

test("saving mounts refreshes the server-derived clashes", async () => {
  let current = base;
  api.adminApi.mockReset().mockImplementation(async (method: string) => {
    if (method === "PATCH") {
      current = { ...base, mountClashes: [] };
      return {};
    }
    return current;
  });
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
            h(SpaceEditor, {
              id: "garden",
              section: "mounts",
              onUnauthorized: () => {},
            }),
          ),
        ),
      ),
      root,
    );
  });
  await settle();
  expect(root.textContent).toContain("Shared/Plan.md");
  const input = root.querySelector<HTMLInputElement>(
    'input[aria-label^="Folder mounted from "]',
  )!;
  await act(async () => {
    input.value = "Other";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    root.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
  });
  await settle();
  expect(root.textContent).not.toContain("Shared/Plan.md");
});
