// @vitest-environment happy-dom
import { h, render, type VNode } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

const api = vi.hoisted(() => {
  (window as any).happyDOM.setURL("http://localhost:3000/.dashboard/users");
  document.head.innerHTML = '<base href="http://localhost:3000/.dashboard/">';
  return {
    createUser: vi.fn(),
    getUser: vi.fn(),
    getAuthenticationStatus: vi.fn(),
  };
});
vi.mock("../api.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api.ts")>()),
  ...api,
}));

import type { UserFormSlot } from "../extensions.ts";
import { DashboardExtensionsContext, userFormSlot } from "../extensions.ts";
import { NavigateProvider } from "../navigation.ts";
import { NotificationProvider } from "../notifications.tsx";
import { NewUser, UserDetail } from "./UsersView.tsx";

type Teams = string[];

let root: HTMLElement;
let slot: UserFormSlot<Teams>;

/** A slot that puts the user in the "editors" team through one checkbox. */
function fakeSlot(loaded: Teams): UserFormSlot<Teams> {
  return {
    load: vi.fn(async () => loaded),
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

beforeEach(() => {
  root = document.createElement("div");
  document.body.append(root);
  slot = fakeSlot([]);
  api.createUser.mockReset().mockResolvedValue(undefined);
  api.getAuthenticationStatus.mockReset().mockResolvedValue({ enabled: false });
  api.getUser.mockReset().mockResolvedValue({
    admin: false,
    disabled: false,
    loginMethod: "local",
    tokens: {},
  });
});

afterEach(() => {
  render(null, root);
  root.remove();
});

async function mount(view: VNode<any>, navigate = vi.fn()) {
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
            { value: { userAccessSlot: userFormSlot(slot) } },
            view,
          ),
        ),
      ),
      root,
    );
  });
  return navigate;
}

const teamBox = () =>
  root.querySelector<HTMLInputElement>('input[aria-label="Team editors"]')!;

async function click(el: HTMLElement) {
  await act(async () => {
    el.click();
  });
}

async function createAlice() {
  await act(async () => {
    const name = root.querySelector<HTMLInputElement>("#new-user-username")!;
    name.value = "alice";
    name.dispatchEvent(new Event("input"));
  });
  await click(root.querySelector<HTMLButtonElement>('button[type="submit"]')!);
}

test("Create user saves the slot once the user exists", async () => {
  const navigate = await mount(h(NewUser, { onUnauthorized: () => {} }));
  expect(slot.load).toHaveBeenCalledWith(undefined);
  await click(teamBox());
  await createAlice();
  expect(api.createUser).toHaveBeenCalledOnce();
  expect(slot.save).toHaveBeenCalledExactlyOnceWith("alice", ["editors"]);
  expect(navigate).toHaveBeenCalledWith("/.dashboard/users/alice");
});

test("Create user leaves an untouched slot alone", async () => {
  await mount(h(NewUser, { onUnauthorized: () => {} }));
  await createAlice();
  expect(slot.save).not.toHaveBeenCalled();
});

test("a failed slot save after create opens the new user's Account & access", async () => {
  slot.save = vi.fn(async () => {
    throw new Error("team store unavailable");
  });
  const navigate = await mount(h(NewUser, { onUnauthorized: () => {} }));
  await click(teamBox());
  await createAlice();
  expect(navigate).toHaveBeenCalledWith(
    "/.dashboard/users/alice?section=account",
  );
});

test("on Account & access the slot loads for the user and saves each change at once", async () => {
  slot = fakeSlot(["editors"]);
  (window as any).happyDOM.setURL(
    "http://localhost:3000/.dashboard/users/bob?section=account",
  );
  await mount(
    h(UserDetail, {
      username: "bob",
      currentUsername: "admin",
      onUnauthorized: () => {},
    }),
  );
  // The user loads, then the slot: a tick each.
  for (let tick = 0; tick < 2; tick++) {
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
  }
  expect(slot.load).toHaveBeenCalledWith("bob");
  expect(teamBox().checked).toBe(true);
  await click(teamBox());
  expect(slot.save).toHaveBeenCalledExactlyOnceWith("bob", []);
  expect(teamBox().checked).toBe(false);
});

test("on Account & access a change shows at once and is undone if the save fails", async () => {
  slot = fakeSlot([]);
  let fail!: (cause: unknown) => void;
  slot.save = vi.fn(
    () =>
      new Promise<void>((_, reject) => {
        fail = reject;
      }),
  );
  (window as any).happyDOM.setURL(
    "http://localhost:3000/.dashboard/users/bob?section=account",
  );
  await mount(
    h(UserDetail, {
      username: "bob",
      currentUsername: "admin",
      onUnauthorized: () => {},
    }),
  );
  for (let tick = 0; tick < 2; tick++) {
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
  }
  await click(teamBox());
  expect(teamBox().checked).toBe(true);
  await act(async () => {
    fail([{ field: "", message: "license expired" }]);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(teamBox().checked).toBe(false);
  expect(root.textContent).toContain("License expired");
});
