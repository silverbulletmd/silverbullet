import { h } from "preact";
import { render } from "preact-render-to-string";
import { afterEach, expect, test } from "vitest";
import { DEFAULT_STARTER } from "../../wizard.ts";
import { SpaceStep } from "./SpaceStep.tsx";

afterEach(() => {
  delete (globalThis as any).location;
});

test("the setup folder field is a folder combobox, tied to its error", () => {
  // BindingFields reads the page's origin, which server rendering lacks.
  (globalThis as any).location = {
    origin: "http://localhost:3000",
    protocol: "http:",
    port: "3000",
  };
  const noop = () => {};
  const html = render(
    h(SpaceStep, {
      values: {
        name: "Notes",
        binding: { prefix: "/notes" },
        folder: "/data/spaces/notes",
        revisions: "managed",
        starter: DEFAULT_STARTER,
      },
      root: "/data",
      onNameInput: noop,
      primaryUrl: "",
      onPrimaryUrlChange: noop,
      onBindingChange: noop,
      onFolderChange: noop,
      onRevisionsChange: noop,
      kits: [],
      kitsFailed: false,
      onStarterChange: noop,
      errors: [{ field: "space.folder", message: "Required" }],
      busy: false,
      onBack: noop,
      onSubmit: noop,
    }),
  );
  const field = html.match(/<input[^>]*id="setup-folder"[^>]*>/)?.[0] ?? "";
  expect(field).toContain('role="combobox"');
  expect(field).toContain('aria-describedby="setup-folder-error"');
  expect(field).toContain('aria-invalid="true"');
  expect(html).not.toContain("Browse");
});
