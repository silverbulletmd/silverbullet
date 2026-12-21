import { expect, test } from "vitest";
import { h } from "preact";
import { renderToString } from "preact-render-to-string";
import { TopBar } from "./top_bar.tsx";

function bar(
  progressPercentage?: number,
  progressType = "sync",
  withLabel = true,
) {
  return renderToString(
    h(TopBar, {
      pageName: "Project notes",
      unsavedChanges: false,
      isOnline: true,
      isLoading: false,
      notifications: [],
      onRename: async () => {},
      onDismissNotification: () => {},
      actionButtons: [],
      readOnly: false,
      progressPercentage,
      progressType,
      progressWithLabel: withLabel,
    }),
  );
}

test("the progress ring prints its number as a percentage", () => {
  const html = bar(75);
  expect(html).toContain('class="progress-hole">75%<');
  // The bare number reads as a count of something; only the percentage does not.
  expect(html).not.toContain('class="progress-hole">75<');
});

test("a three-digit percentage keeps its sign", () => {
  expect(bar(100)).toContain('class="progress-hole">100%<');
});

test("no percentage, no ring", () => {
  const html = bar(undefined);
  expect(html).not.toContain("sb-sync-progress");
  expect(html).not.toContain("progress-hole");
});
