import { h } from "preact";
import { renderToString } from "preact-render-to-string";
import { expect, test } from "vitest";
import type { ChooseOptions } from "../../plug-api/syscalls/editor.ts";
import type { Client } from "../client.ts";
import { ChooseModal } from "./choose.tsx";

function render(options: ChooseOptions): string {
  return renderToString(
    h(ChooseModal, {
      options,
      client: {} as Client,
      callback: () => {},
    }),
  );
}

/** Each <button> as its opening tag and label, in document order. */
function buttons(html: string): { tag: string; label: string }[] {
  return [...html.matchAll(/(<button[^>]*>)([^<]*)/g)].map((m) => ({
    tag: m[1],
    label: m[2],
  }));
}

const renameChoices: ChooseOptions["choices"] = [
  { id: "cancel", label: "Cancel" },
  { id: "ignore", label: "Rename anyway", destructive: true },
  { id: "alias", label: "Rename, keep alias", default: true },
];

test("buttons appear in choices order", () => {
  const html = render({
    title: 'Rename "Old Plan"',
    message: "Links from [[Notes/Foo]] will break.",
    choices: renameChoices,
  });
  expect(buttons(html).map((b) => b.label)).toEqual([
    "Cancel",
    "Rename anyway",
    "Rename, keep alias",
  ]);
  expect(html).toContain("Rename &quot;Old Plan&quot;");
  expect(html).toContain("sb-choose-message");
  // Before the Markdown renders, the message shows as plain text
  expect(html).toContain("Links from [[Notes/Foo]] will break.");
});

test("the default choice is primary and autofocused", () => {
  const [cancel, , keep] = buttons(
    render({ title: "T", choices: renameChoices }),
  );
  expect(keep.tag).toContain("sb-button-primary");
  expect(keep.tag).toContain("autofocus");
  expect(cancel.tag).not.toContain("autofocus");
  expect(cancel.tag).not.toContain("sb-button-primary");
});

test("a destructive choice uses the danger variant", () => {
  const [, anyway] = buttons(render({ title: "T", choices: renameChoices }));
  expect(anyway.tag).toContain("sb-button-danger");
  expect(anyway.tag).not.toContain("autofocus");
});

test("with no default, the last button is autofocused", () => {
  const [first, last] = buttons(
    render({
      title: "T",
      choices: [
        { id: "a", label: "A" },
        { id: "b", label: "B" },
      ],
    }),
  );
  expect(first.tag).not.toContain("autofocus");
  expect(last.tag).toContain("autofocus");
  expect(last.tag).not.toContain("sb-button-primary");
});
