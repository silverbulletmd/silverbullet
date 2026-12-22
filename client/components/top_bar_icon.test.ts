// @vitest-environment happy-dom
import { h, render } from "preact";
import { expect, test } from "vitest";
import { useFullIcons } from "../../plug-api/ui/icons/test_icons.ts";
import { type ActionButton, TopBar } from "./top_bar.tsx";

function topBar(
  pageIcon?: string,
  actionButtons: ActionButton[] = [],
): HTMLElement {
  useFullIcons();
  const root = document.createElement("div");
  render(
    h(TopBar, {
      pageName: "Some Page",
      pageIcon,
      unsavedChanges: false,
      isOnline: true,
      isLoading: false,
      notifications: [],
      onRename: async () => {},
      onDismissNotification: () => {},
      actionButtons,
      mobileMenuStyle: "hamburger",
      readOnly: false,
    }),
    root,
  );
  return root;
}

test("a page icon from frontmatter with a deprecated name renders its Lucide replacement", () => {
  expect(
    topBar("md-home").querySelector(
      ".sb-page-decoration-icon svg.lucide-house",
    ),
  ).not.toBeNull();
});

test("an icon-only action button exposes its description as its accessible name", () => {
  const root = topBar(undefined, [
    {
      icon: () => null,
      description: "Open settings",
      callback: () => {},
    },
  ]);
  const button = root.querySelector(".sb-actions button");
  expect(button?.getAttribute("aria-label")).toBe("Open settings");
});

test("persistent notifications are announced and dismissible by name", () => {
  const root = document.createElement("div");
  document.body.appendChild(root);
  render(
    h(TopBar, {
      pageName: "Project notes",
      unsavedChanges: false,
      isOnline: true,
      isLoading: false,
      notifications: [
        {
          id: 1,
          type: "error",
          message: "Sync failed",
          persistent: true,
        } as any,
      ],
      onRename: async () => {},
      onDismissNotification: () => {},
      actionButtons: [],
      readOnly: false,
    }),
    root,
  );
  const panel = document.body.querySelector(".sb-notifications");
  expect(panel?.getAttribute("role")).toBe("status");
  expect(panel?.getAttribute("aria-live")).toBe("polite");
  expect(panel?.getAttribute("aria-label")).toBe("Notifications");
  expect(
    panel
      ?.querySelector(".sb-notification-dismiss")
      ?.getAttribute("aria-label"),
  ).toBe("Dismiss notification");
  root.remove();
  panel?.remove();
});

test.each([true, false])(
  "the visible mobile toggle exposes its pressed state (%s)",
  (pressed) => {
    const root = topBar(undefined, [
      {
        icon: () => null,
        description: "Browse without keyboard",
        dropdown: false,
        pressed,
        callback: () => {},
      },
    ]);
    const button = root.querySelector(".sb-actions:not(.hamburger) button");
    expect(button?.getAttribute("aria-pressed")).toBe(String(pressed));
  },
);
