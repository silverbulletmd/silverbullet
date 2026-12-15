// @vitest-environment happy-dom
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { Icon } from "./icon.tsx";
import { configureIcons, iconElement, loadIcons } from "./icons/registry.ts";

let root: HTMLElement;
beforeEach(() => {
  root = document.createElement("div");
  document.body.append(root);
});
afterEach(() => {
  render(null, root);
  root.remove();
  vi.unstubAllGlobals();
});

test("renders a named Lucide icon", () => {
  configureIcons({
    data: { icons: { book: [["path", { d: "M1 1" }]] }, aliases: {} },
  });
  render(h(Icon, { name: "book" }), root);
  expect(root.querySelector("svg.lucide-book")).not.toBeNull();
});

test("renders nothing without a name", () => {
  render(h(Icon, { name: null }), root);
  expect(root.querySelector("svg")).toBeNull();
});

test("fills in a lazily loaded icon", async () => {
  let resolveFetch!: (resp: Response) => void;
  const fetchSpy = vi.fn(
    () =>
      new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      }),
  );
  vi.stubGlobal("fetch", fetchSpy);
  configureIcons({ url: "/icons.json" });
  await act(() => {
    render(h(Icon, { name: "zap-off" }), root);
  });
  expect(fetchSpy).toHaveBeenCalledTimes(1);
  expect(root.querySelector("svg.lucide-zap-off")).toBeNull();
  await act(async () => {
    resolveFetch(
      new Response(
        JSON.stringify({
          icons: { "zap-off": [["path", { d: "M1 1" }]] },
          aliases: {},
        }),
      ),
    );
    await loadIcons();
  });
  expect(root.querySelector("svg.lucide-zap-off")).not.toBeNull();
});

test("core icons do not trigger fetching icons.json", async () => {
  const fetchSpy = vi.fn();
  vi.stubGlobal("fetch", fetchSpy);
  configureIcons({ url: "/icons.json" });
  await act(() => {
    render(h(Icon, { name: "tag" }), root);
  });
  expect(root.querySelector("svg.lucide-tag")).not.toBeNull();
  expect(fetchSpy).not.toHaveBeenCalled();
});

test("iconElement triggers loadIcons only for non-core icons", async () => {
  const fetchSpy = vi.fn(() =>
    Promise.resolve(
      new Response(
        JSON.stringify({
          icons: { "zap-off": [["path", { d: "M1 1" }]] },
          aliases: {},
        }),
      ),
    ),
  );
  vi.stubGlobal("fetch", fetchSpy);
  configureIcons({ url: "/icons.json" });
  const coreEl = iconElement("tag");
  expect(coreEl.innerHTML).toContain("lucide-tag");
  expect(fetchSpy).not.toHaveBeenCalled();

  const pendingEl = iconElement("zap-off");
  expect(pendingEl.innerHTML).not.toContain("<path");
  expect(fetchSpy).toHaveBeenCalledTimes(1);
  await loadIcons();
  expect(pendingEl.innerHTML).toContain("lucide-zap-off");
});
