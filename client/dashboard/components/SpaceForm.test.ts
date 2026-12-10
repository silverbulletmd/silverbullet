import { h } from "preact";
import { render } from "preact-render-to-string";
import { afterEach, expect, test, vi } from "vitest";
import { settingsPayload } from "../space_settings.ts";
import type { SpaceBinding, SpaceInfo } from "../types.ts";
import { BindingFields } from "./BindingFields.tsx";
import { SpaceForm } from "./SpaceForm.tsx";

// The router reads the browser document at load, which server rendering lacks.
vi.mock("./GitSyncPage.tsx", () => ({ GitSyncPage: () => null }));
vi.mock("../routes.ts", () => ({
  dashboardUrl: (path: string) => `/.dashboard${path}`,
}));

// Server rendering never runs the effects, so a pick has to be forced.
let picked = false;
vi.mock("./NewSpaceStarter.tsx", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("./NewSpaceStarter.tsx")>();
  return {
    ...original,
    useStarter: (...args: Parameters<typeof original.useStarter>) => {
      const starter = original.useStarter(...args);
      return picked
        ? {
            ...starter,
            choice: { type: "kit" as const, id: "personal" },
            kit: {
              id: "personal",
              name: "Personal space",
              description: "",
              order: 0,
              interface: "standard" as const,
              hasPreview: false,
            },
          }
        : starter;
    },
  };
});

const location = {
  origin: "http://localhost:3000",
  protocol: "http:",
  port: "3000",
};
afterEach(() => {
  picked = false;
  delete (globalThis as any).location;
});

test("a new space starts at the starter gallery, then shows the form", () => {
  (globalThis as any).location = location;
  const props = {
    onSaved: () => {},
    cancelHref: "/.dashboard/",
    onDeleted: () => {},
    onUnauthorized: () => {},
  };
  const gallery = render(h(SpaceForm, props));
  expect(gallery).not.toContain('id="space-name"');
  expect(gallery).toContain("Cancel");
  picked = true;
  const form = render(h(SpaceForm, props));
  expect(form).toContain('id="space-name"');
  expect(form).toContain("Starting from");
});

test("new spaces start with managed revisions and shell commands disabled", () => {
  (globalThis as any).location = location;
  picked = true;
  const html = render(
    h(SpaceForm, {
      onSaved: () => {},
      cancelHref: "/.dashboard/",
      onDeleted: () => {},
      onUnauthorized: () => {},
    }),
  );
  expect(html).toMatch(/<option[^>]*selected[^>]*value="managed"[^>]*>/);
  expect(html).toMatch(
    /<h3>Shell commands<\/h3><label><input(?![^>]*checked)[^>]*type="checkbox"[^>]*>/,
  );
  expect(html).toContain("Primary hostname — localhost:3000");
  expect(html).toContain("New hostname");
});

const spaces: SpaceBinding[] = [
  {
    id: "wiki",
    name: "Wiki",
    binding: { host: "team.test", prefix: "/wiki" },
    access: "none",
  },
  {
    id: "work",
    name: "Work",
    binding: { host: "TEAM.TEST.", prefix: "/work" },
    access: "none",
  },
  { id: "root", name: "Root", binding: { host: "root.test" }, access: "none" },
];

test("the hostname field renders distinct known hosts and disables occupied roots", () => {
  (globalThis as any).location = location;
  const html = render(
    h(BindingFields, {
      binding: { prefix: "/notes" },
      primaryUrl: "https://primary.test:8443",
      spaces,
      onInput: () => {},
    }),
  );
  expect(html).toContain("Primary hostname — primary.test:8443");
  expect(html).toContain("New hostname");
  expect(html).toContain("team.test</option>");
  expect(html.match(/value="host:team.test"/g)).toHaveLength(1);
  expect(html).toMatch(
    /<option[^>]*value="host:root.test"[^>]*disabled[^>]*>root.test<\/option>/,
  );
});

test("Primary hostname omits occupied paths without a duplicate custom option", () => {
  (globalThis as any).location = location;
  const html = render(
    h(BindingFields, {
      binding: { prefix: "/new" },
      spaces: [
        {
          id: "root",
          name: "Root",
          binding: { host: "PRIMARY.test" },
          access: "none",
        },
        {
          id: "notes",
          name: "Notes",
          binding: { prefix: "/notes" },
          access: "none",
        },
      ],
      primaryUrl: "https://primary.test",
      onInput: () => {},
    }),
  );
  expect(html).toContain("Primary hostname — primary.test</option>");
  expect(html).toMatch(
    /<option[^>]*value="primary"[^>]*disabled[^>]*>Primary hostname/,
  );
  expect(html.match(/host:primary\.test/g)).toBeNull();
});

test("a grandfathered prefixed participant can retain its current host while other occupied roots stay disabled", () => {
  (globalThis as any).location = location;
  const html = render(
    h(BindingFields, {
      binding: { host: "TEAM.TEST.", prefix: "/work" },
      currentId: "work",
      spaces: [
        ...spaces,
        {
          id: "team-root",
          name: "Team root",
          binding: { host: "team.test" },
          access: "none",
        },
      ],
      onInput: () => {},
    }),
  );
  expect(html).toMatch(
    /<option(?=[^>]*value="host:team.test")(?=[^>]*selected)(?![^>]*disabled)[^>]*>team.test<\/option>/,
  );
  expect(html).toMatch(
    /<option[^>]*value="host:root.test"[^>]*disabled[^>]*>root.test<\/option>/,
  );
});

test("General renders the derived warning without including it in its saved fields", () => {
  (globalThis as any).location = location;
  const initial: SpaceInfo = {
    name: "Work",
    folder: "spaces/work",
    binding: { host: "team.test", prefix: "/work" },
    bindingWarning: "Root and prefixed bindings share team.test.",
    access: "none",
    members: {},
    readOnly: false,
    shell: { enabled: false, whitelist: [] },
    indexPage: "index",
    description: "",
    status: { state: "running" },
  };
  const html = render(
    h(SpaceForm, {
      id: "work",
      initial,
      onSaved: () => {},
      cancelHref: "/.dashboard/",
      onDeleted: () => {},
      onUnauthorized: () => {},
    }),
  );
  expect(html).toContain(`sb-alert-warning">${initial.bindingWarning}</div>`);
  // The folder field completes folder names; there's no Browse panel.
  const folder = html.match(/<input[^>]*id="space-folder"[^>]*>/)?.[0] ?? "";
  expect(folder).toContain('role="combobox"');
  expect(html).not.toContain("Browse");
  expect(settingsPayload(initial, "general")).toEqual({
    name: "Work",
    folder: "spaces/work",
    binding: { host: "team.test", prefix: "/work" },
    indexPage: "index",
    description: "",
  });
  expect(settingsPayload(initial, "general")).toEqual(
    settingsPayload({ ...initial, bindingWarning: undefined }, "general"),
  );
});

test("the semantic search box waits, disabled, for the space's search info", () => {
  (globalThis as any).location = location;
  const space: SpaceInfo = {
    name: "Wiki",
    folder: "spaces/wiki",
    binding: { prefix: "/wiki" },
    access: "none",
    members: {},
    readOnly: false,
    shell: { enabled: false, whitelist: [] },
    indexPage: "index",
    description: "",
    status: { state: "running" },
  };
  const html = render(
    h(SpaceForm, {
      id: "wiki",
      initial: space,
      section: "search",
      onSaved: () => {},
      cancelHref: "/.dashboard/",
      onDeleted: () => {},
      onUnauthorized: () => {},
    }),
  );
  // Server info arrives after the first render: no model yet.
  expect(html).toContain("Semantic search");
  expect(html).toContain(
    "Choose a search model in Settings → Search to turn on semantic search.",
  );
  expect(html).toMatch(
    /<input(?=[^>]*\bdisabled)[^>]*type="checkbox"[^>]*>\s*<label[^>]*>Semantic search/,
  );
});

test("Remove space offers to delete files, unchecked by default", () => {
  (globalThis as any).location = location;
  const html = render(
    h(SpaceForm, {
      id: "work",
      initial: {
        name: "Work",
        folder: "spaces/work",
        binding: { prefix: "/work" },
        access: "none",
        members: {},
        readOnly: false,
        shell: { enabled: false, whitelist: [] },
        indexPage: "index",
        description: "",
        status: { state: "running" },
      },
      onSaved: () => {},
      cancelHref: "/.dashboard/",
      onDeleted: () => {},
      onUnauthorized: () => {},
    }),
  );
  const zone = html.slice(html.indexOf("<h3>Remove space</h3>"));
  expect(zone).toContain("Also delete all my files");
  expect(zone).toContain("cannot be undone");
  expect(zone).toMatch(/<input type="checkbox"[^>]*>/);
  expect(zone.match(/<input type="checkbox"[^>]*>/)![0]).not.toContain(
    "checked",
  );
});
