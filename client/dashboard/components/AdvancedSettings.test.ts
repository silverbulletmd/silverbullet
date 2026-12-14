// @vitest-environment happy-dom
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

const api = vi.hoisted(() => ({
  getProxyAllowHosts: vi.fn(),
  setProxyAllowHosts: vi.fn(),
}));
vi.mock("../api.ts", () => ({
  ...api,
  apiErrorText: (e: any) => String(e?.message ?? e),
}));

import { DashboardExtensionsContext } from "../extensions.ts";
import { NotificationProvider } from "../notifications.tsx";
import { AdvancedSettings } from "./AdvancedSettings.tsx";

let root: HTMLElement;

beforeEach(() => {
  root = document.createElement("div");
  document.body.append(root);
  api.getProxyAllowHosts.mockReset();
  api.setProxyAllowHosts.mockReset();
});

afterEach(() => {
  render(null, root);
  root.remove();
});

async function mount(hosts: string[]) {
  api.getProxyAllowHosts.mockResolvedValue(hosts);
  await act(() =>
    render(
      h(NotificationProvider, {
        children: h(AdvancedSettings, { onUnauthorized: () => {} }),
      }),
      root,
    ),
  );
  await act(async () => {});
}

function input(): HTMLInputElement {
  return root.querySelector("#allow-host")!;
}

function buttonNamed(name: string): HTMLButtonElement {
  return [...root.querySelectorAll("button")].find(
    (b) => b.textContent === name,
  )!;
}

async function type(value: string) {
  await act(() => {
    input().value = value;
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function rows(): HTMLTableRowElement[] {
  return [
    ...root.querySelectorAll<HTMLTableRowElement>(
      'table[aria-label="Allowed internal hosts"] tbody tr',
    ),
  ];
}

/** Clicks, then lets the save it starts finish. */
async function click(button: HTMLButtonElement) {
  await act(() => button.click());
  await act(async () => {});
}

function listed(): string[] {
  return rows().map((row) => row.querySelector("code")!.textContent!);
}

test("lists the saved hosts, explains the setting and links the Security doc", async () => {
  await mount(["nas.test", "10.0.0.5:11434"]);
  expect(listed()).toEqual(["nas.test", "10.0.0.5:11434"]);
  // Like the dashboard's other lists: a table row per host, its action in it
  expect(
    rows().map((row) =>
      row.querySelector("button")!.getAttribute("aria-label"),
    ),
  ).toEqual(["Remove nas.test", "Remove 10.0.0.5:11434"]);
  expect(root.textContent).toContain("Allowed internal hosts");
  const link = root.querySelector("a")!;
  expect(link.getAttribute("href")).toContain(
    "silverbullet.md/Administration/Server/Security",
  );
});

test("adds a valid host and saves it at once; refuses an invalid one inline", async () => {
  await mount([]);
  await type("http://nas.test");
  await click(buttonNamed("Add"));
  expect(root.textContent).toContain("without a scheme or path");
  expect(listed()).toEqual([]);
  expect(api.setProxyAllowHosts).not.toHaveBeenCalled();

  api.setProxyAllowHosts.mockResolvedValue(["nas.test:8080"]);
  await type("nas.test:8080");
  await click(buttonNamed("Add"));
  expect(api.setProxyAllowHosts).toHaveBeenCalledWith(["nas.test:8080"]);
  expect(listed()).toEqual(["nas.test:8080"]);
  expect(input().value).toBe("");
  expect(root.textContent).toContain("Added nas.test:8080.");
  expect(buttonNamed("Save")).toBeUndefined();
});

test("the confirmation names the entry as the server saved it", async () => {
  await mount(["nas.test"]);
  api.setProxyAllowHosts.mockResolvedValue(["nas.test", "10.0.0.0/24"]);
  await type("10.0.0.7/24");
  await click(buttonNamed("Add"));
  expect(api.setProxyAllowHosts).toHaveBeenCalledWith([
    "nas.test",
    "10.0.0.7/24",
  ]);
  expect(listed()).toEqual(["nas.test", "10.0.0.0/24"]);
  expect(root.textContent).toContain("Added 10.0.0.0/24.");
});

test("removes a host and saves at once", async () => {
  await mount(["nas.test", "10.0.0.5"]);
  api.setProxyAllowHosts.mockResolvedValue(["10.0.0.5"]);
  await click(
    root.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove nas.test"]',
    )!,
  );
  expect(api.setProxyAllowHosts).toHaveBeenCalledWith(["10.0.0.5"]);
  expect(listed()).toEqual(["10.0.0.5"]);
  expect(root.textContent).toContain("Removed nas.test.");
});

test("a failed save keeps the saved list and the typed host", async () => {
  await mount(["nas.test"]);
  api.setProxyAllowHosts.mockRejectedValue(new Error("disk full"));
  await type("10.0.0.5");
  await click(buttonNamed("Add"));
  expect(root.textContent).toContain("disk full");
  expect(listed()).toEqual(["nas.test"]);
  expect(input().value).toBe("10.0.0.5");
});

test("shows the groups extensions add, after the core settings", async () => {
  api.getProxyAllowHosts.mockResolvedValue([]);
  const unauthorized = vi.fn();
  const ExtraGroup = ({ onUnauthorized }: { onUnauthorized: () => void }) =>
    h("button", { type: "button", onClick: onUnauthorized }, "Extra group");
  await act(() =>
    render(
      h(DashboardExtensionsContext.Provider, {
        value: { advancedSettings: [{ key: "extra", render: ExtraGroup }] },
        children: h(NotificationProvider, {
          children: h(AdvancedSettings, { onUnauthorized: unauthorized }),
        }),
      }),
      root,
    ),
  );
  await act(async () => {});
  const text = root.textContent!;
  expect(text).toContain("Extra group");
  expect(text.indexOf("Allowed internal hosts")).toBeLessThan(
    text.indexOf("Extra group"),
  );
  await act(() => buttonNamed("Extra group").click());
  expect(unauthorized).toHaveBeenCalledOnce();
});
