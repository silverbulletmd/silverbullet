// @vitest-environment happy-dom
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

const api = vi.hoisted(() => {
  (window as any).happyDOM.setURL("http://localhost:3000/.dashboard/new");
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
vi.mock("./NewSpaceStarter.tsx", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("./NewSpaceStarter.tsx")>();
  return {
    ...original,
    useStarter: (...args: Parameters<typeof original.useStarter>) => ({
      ...original.useStarter(...args),
      choice: { type: "kit" as const, id: "personal" },
    }),
  };
});

import { DashboardExtensionsContext, spaceFormSlot } from "../extensions.ts";
import type { SpaceFormSlot } from "../extensions.ts";
import { NavigateProvider } from "../navigation.ts";
import { NotificationProvider } from "../notifications.tsx";
import type { SpaceInfo } from "../types.ts";
import { SpaceForm } from "./SpaceForm.tsx";

type Teams = string[];

let root: HTMLElement;
let slot: SpaceFormSlot<Teams>;

/** A slot that grants the "editors" team through one checkbox. */
function fakeSlot(): SpaceFormSlot<Teams> {
  return {
    load: vi.fn(async () => []),
    save: vi.fn(async () => {}),
    equals: (a, b) => a.join() === b.join(),
    render: ({ value, onChange }) =>
      h("input", {
        type: "checkbox",
        "aria-label": "Team editors",
        checked: value.includes("editors"),
        onChange: (e: Event) =>
          onChange(
            (e.currentTarget as HTMLInputElement).checked ? ["editors"] : [],
          ),
      }),
  };
}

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

beforeEach(() => {
  root = document.createElement("div");
  document.body.append(root);
  slot = fakeSlot();
  api.adminApi.mockReset().mockResolvedValue({ id: "garden" });
  api.getServerInfo.mockReset().mockResolvedValue({
    runtimeApi: { available: true },
    runtimeApiEnabled: true,
    adminImplicitAccess: true,
    searchModel: null,
  });
  api.listSpaceBindings.mockReset().mockResolvedValue([]);
  api.listUsers.mockReset().mockResolvedValue({
    bob: { admin: false, disabled: false, loginMethod: "local", tokens: {} },
  });
});

afterEach(() => {
  render(null, root);
  root.remove();
});

async function mount(
  props: Partial<Parameters<typeof SpaceForm>[0]>,
  navigate = vi.fn(),
) {
  await act(async () => {
    render(
      h(
        NotificationProvider,
        null,
        h(
          NavigateProvider,
          { value: navigate },
          h(
            DashboardExtensionsContext.Provider,
            { value: { spaceAccessSlot: spaceFormSlot(slot) } },
            h(SpaceForm, {
              onSaved: () => {},
              cancelHref: "/.dashboard/",
              onDeleted: () => {},
              onUnauthorized: () => {},
              ...props,
            }),
          ),
        ),
      ),
      root,
    );
  });
  return navigate;
}

const byLabel = (label: string) =>
  root.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
const submit = () =>
  root.querySelector<HTMLButtonElement>('button[type="submit"]')!;

async function click(el: HTMLElement) {
  await act(async () => {
    el.click();
  });
}

test("a change to the slot alone makes the Access section dirty", async () => {
  const onDirtyChange = vi.fn();
  await mount({ id: "garden", initial, section: "access", onDirtyChange });
  expect(submit().disabled).toBe(true);
  await click(byLabel("Team editors"));
  expect(submit().disabled).toBe(false);
  expect(onDirtyChange).toHaveBeenLastCalledWith(["access"]);
});

test("one Save persists the core settings and the slot", async () => {
  await mount({ id: "garden", initial, section: "access" });
  await click(byLabel("bob: Read"));
  await click(byLabel("Team editors"));
  await click(submit());
  expect(api.adminApi).toHaveBeenCalledTimes(1);
  expect(api.adminApi).toHaveBeenCalledWith(
    "PATCH",
    "spaces/garden",
    expect.objectContaining({
      members: { bob: { role: "read", runtimeApi: false } },
    }),
  );
  expect(slot.save).toHaveBeenCalledExactlyOnceWith("garden", ["editors"]);
});

test("a failed slot save after create opens the new space's Access section", async () => {
  slot.save = vi.fn(async () => {
    throw [{ field: "", message: "team store unavailable" }];
  });
  const navigate = await mount({});
  await act(async () => {
    const name = root.querySelector<HTMLInputElement>("#space-name")!;
    name.value = "Garden";
    name.dispatchEvent(new Event("input"));
  });
  await click(byLabel("Team editors"));
  await click(submit());
  const posts = api.adminApi.mock.calls.filter(([method]) => method === "POST");
  expect(posts).toHaveLength(1);
  expect(navigate).toHaveBeenCalledWith("/.dashboard/garden?section=access");
  expect(root.textContent).toContain("Team store unavailable");
});

test("a new space posts exactly the members the admin chose", async () => {
  await mount({});
  await act(async () => {
    const name = root.querySelector<HTMLInputElement>("#space-name")!;
    name.value = "Garden";
    name.dispatchEvent(new Event("input"));
  });
  await click(submit());
  expect(api.adminApi).toHaveBeenCalledWith(
    "POST",
    "spaces",
    expect.objectContaining({ members: {} }),
  );
  expect(slot.save).not.toHaveBeenCalled();
});
