import {
  BUILTIN_DARK_THEME,
  BUILTIN_LIGHT_THEME,
  type ThemeInfo,
} from "@silverbulletmd/silverbullet/lib/themes";
import { expect, test, vi } from "vitest";
import type { Client } from "../../client.ts";
import { TEXT_DOCUMENT_LIMIT } from "../../document_editor_resolver.ts";
import { System } from "../system.ts";
import { editorSyscalls } from "./editor.ts";

test("registered document capability syscall resolves a mixed batch without body reads", async () => {
  const callback = async () => ({ html: "<p>Example</p>" });
  const readDocument = vi.fn(() => {
    throw new Error("capability resolution read a document body");
  });
  const client = {
    clientSystem: {
      documentEditorHook: {
        documentEditors: new Map([
          ["ExampleEditor", { extensions: ["custom"], callback }],
        ]),
      },
    },
    space: { readDocument },
  } as unknown as Client;
  const system = new System();
  system.registerSyscalls([], editorSyscalls(client));
  const documents = [
    {
      name: "drawing.custom",
      extension: "custom",
      contentType: "application/octet-stream",
      size: 100,
    },
    {
      name: "image.png",
      extension: "png",
      contentType: "image/png",
      size: 20_000_000,
    },
    {
      name: "source.rs",
      extension: "rs",
      contentType: "application/octet-stream",
      size: 100,
    },
    {
      name: "notes.unknown",
      extension: "unknown",
      contentType: "application/octet-stream",
      size: 100,
    },
    {
      name: "archive.zip",
      extension: "zip",
      contentType: "application/zip",
      size: 100,
    },
    {
      name: "huge.rs",
      extension: "rs",
      contentType: "text/rust",
      size: TEXT_DOCUMENT_LIMIT + 1,
    },
  ];
  const expected = [
    { kind: "plug", editor: "ExampleEditor" },
    { kind: "media" },
    { kind: "text", reason: undefined },
    { kind: "text", reason: "probe-required" },
    { kind: "external", reason: "binary" },
    { kind: "external", reason: "too-large" },
  ];

  await expect(
    system.localSyscall("editor.getDocumentCapabilities", [documents]),
  ).resolves.toEqual(expected);
  await expect(
    system.localSyscall("editor.getDocumentCapabilities", [documents]),
  ).resolves.toEqual(expected);
  expect(readDocument).not.toHaveBeenCalled();
});

test("download space file saves its current bytes under the file basename", async () => {
  const readFile = vi.fn(async () => ({
    data: new Uint8Array([0, 1, 255]),
    meta: { contentType: "application/pdf" },
  }));
  const link = { href: "", download: "", click: vi.fn() };
  vi.stubGlobal("document", { createElement: () => link });
  const objectUrl = vi
    .spyOn(URL, "createObjectURL")
    .mockReturnValue("blob:report");
  try {
    const client = {
      space: { spacePrimitives: { readFile } },
    } as unknown as Client;
    const system = new System();
    system.registerSyscalls([], editorSyscalls(client));
    await system.localSyscall("editor.downloadSpaceFile", ["Files/report.pdf"]);

    expect(readFile).toHaveBeenCalledWith("Files/report.pdf");
    expect(link.download).toBe("report.pdf");
    expect(link.href).toBe("blob:report");
    expect(link.click).toHaveBeenCalledOnce();
    const blob = objectUrl.mock.calls[0][0] as Blob;
    expect(blob.type).toBe("application/pdf");
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(
      new Uint8Array([0, 1, 255]),
    );
  } finally {
    objectUrl.mockRestore();
    vi.unstubAllGlobals();
  }
});

test("awaitRender reports whether the editor finished rendering in time", async () => {
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) =>
    setTimeout(callback, 1),
  );
  let busy = true;
  const querySelector = vi.fn((selector: string) =>
    busy && selector.includes(".sb-loading-widget") ? {} : null,
  );
  try {
    const client = {
      widgetsReady: Promise.resolve(),
      indexedRenderReady: Promise.resolve(),
      editorView: { dom: { querySelector } },
    } as unknown as Client;
    const system = new System();
    system.registerSyscalls([], editorSyscalls(client));

    await expect(system.localSyscall("editor.awaitRender", [50])).resolves.toBe(
      false,
    );
    busy = false;
    await expect(system.localSyscall("editor.awaitRender", [])).resolves.toBe(
      true,
    );
  } finally {
    vi.unstubAllGlobals();
  }
});

test("awaitRender waits for the editor to render from a complete index", async () => {
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) =>
    setTimeout(callback, 1),
  );
  try {
    const client = {
      // A cold client renders widgets before its initial index completes
      widgetsReady: Promise.resolve(),
      indexedRenderReady: new Promise<void>(() => {}),
      editorView: { dom: { querySelector: () => null } },
    } as unknown as Client;
    const system = new System();
    system.registerSyscalls([], editorSyscalls(client));

    await expect(system.localSyscall("editor.awaitRender", [50])).resolves.toBe(
      false,
    );
  } finally {
    vi.unstubAllGlobals();
  }
});

test("editor.prompt forwards the password option to the UI", async () => {
  const prompt = vi.fn(async () => "s3cret");
  const client = { ui: { prompt } } as unknown as Client;
  const system = new System();
  system.registerSyscalls([], editorSyscalls(client));

  await expect(
    system.localSyscall("editor.prompt", ["Key", "", { password: true }]),
  ).resolves.toBe("s3cret");
  expect(prompt).toHaveBeenCalledWith("Key", "", { password: true });
});

test("editor.chooseVersion forwards the options to the UI and returns its answer", async () => {
  const chooseVersion = vi.fn(async () => "keep-mine");
  const client = { ui: { chooseVersion } } as unknown as Client;
  const system = new System();
  system.registerSyscalls([], editorSyscalls(client));
  const options = {
    title: "Conflict",
    mine: "a\n",
    theirs: "b\n",
    choices: [{ id: "keep-mine", label: "Keep mine" }],
  };

  await expect(
    system.localSyscall("editor.chooseVersion", [options]),
  ).resolves.toBe("keep-mine");
  expect(chooseVersion).toHaveBeenCalledWith(options);
});

test("editor.chooseVersion takes an empty Lua table of choices as none", async () => {
  const chooseVersion = vi.fn(async () => undefined);
  const client = { ui: { chooseVersion } } as unknown as Client;
  const syscalls = editorSyscalls(client) as Record<string, any>;
  await syscalls["editor.chooseVersion"].callback(
    {},
    { title: "T", mine: "a", theirs: "b", choices: {} },
  );
  expect(chooseVersion).toHaveBeenCalledWith({
    title: "T",
    mine: "a",
    theirs: "b",
    choices: [],
  });
});

test("editor.choose forwards to client.ui.choose", async () => {
  const choose = vi.fn(async () => "alias");
  const client = { ui: { choose } } as unknown as Client;
  const system = new System();
  system.registerSyscalls([], editorSyscalls(client));
  const options = {
    title: 'Rename "Old Plan"',
    message: "* [[Notes/Foo]]",
    choices: [
      { id: "cancel", label: "Cancel" },
      { id: "alias", label: "Rename, keep alias", default: true },
    ],
  };

  await expect(system.localSyscall("editor.choose", [options])).resolves.toBe(
    "alias",
  );
  expect(choose).toHaveBeenCalledWith(options);
});

test("editor.choose turns an empty Lua table of choices into []", async () => {
  const choose = vi.fn(async () => undefined);
  const client = { ui: { choose } } as unknown as Client;
  const syscalls = editorSyscalls(client) as Record<string, any>;
  await syscalls["editor.choose"].callback({}, { title: "T", choices: {} });
  expect(choose).toHaveBeenCalledWith({ title: "T", choices: [] });
});

test("editor.pickMany forwards the options to the UI and returns its answer", async () => {
  const pickMany = vi.fn(async () => ["a"]);
  const client = { ui: { pickMany } } as unknown as Client;
  const system = new System();
  system.registerSyscalls([], editorSyscalls(client));
  const options = {
    title: "Remove?",
    items: [{ id: "a", label: "A" }],
  };

  await expect(
    system.localSyscall("editor.pickMany", [options]),
  ).resolves.toEqual(["a"]);
  expect(pickMany).toHaveBeenCalledWith(options);
});

test("editor.pickMany takes an empty Lua table of items as none", async () => {
  const pickMany = vi.fn(async () => undefined);
  const client = { ui: { pickMany } } as unknown as Client;
  const syscalls = editorSyscalls(client) as Record<string, any>;
  await syscalls["editor.pickMany"].callback({}, { title: "T", items: {} });
  expect(pickMany).toHaveBeenCalledWith({ title: "T", items: [] });
});

const light: ThemeInfo = {
  page: BUILTIN_LIGHT_THEME,
  displayName: "SilverBullet Light",
  scheme: "light",
};
const dark: ThemeInfo = {
  page: BUILTIN_DARK_THEME,
  displayName: "SilverBullet Dark",
  scheme: "dark",
};
const paperDay: ThemeInfo = {
  page: "Library/Paper/Day",
  displayName: "Paper Day",
  scheme: "light",
  counterpart: "Library/Paper/Night",
};
const paperNight: ThemeInfo = {
  page: "Library/Paper/Night",
  displayName: "Paper Night",
  scheme: "dark",
};

function darkModeSetup(active: ThemeInfo) {
  const setDeviceTheme = vi.fn(async () => {});
  const dispatch = vi.fn();
  const client = {
    spaceTheme: { active, scheme: active.scheme, setDeviceTheme },
    tooling: { themes: [light, dark, paperDay, paperNight] },
    ui: { viewDispatch: dispatch, viewState: { uiOptions: {} } },
  } as unknown as Client;
  const system = new System();
  system.registerSyscalls([], editorSyscalls(client));
  const call = (value: boolean) =>
    system.localSyscall("editor.setUiOption", ["darkMode", value]);
  const get = () => system.localSyscall("editor.getUiOption", ["darkMode"]);
  return { call, get, setDeviceTheme, dispatch };
}

test("setUiOption darkMode on a built-in light theme overrides to SilverBullet Dark", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const { call, setDeviceTheme, dispatch } = darkModeSetup(light);
    await call(true);
    expect(setDeviceTheme).toHaveBeenCalledWith(BUILTIN_DARK_THEME);
    expect(dispatch).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    await call(true);
    expect(warn.mock.calls.length).toBeLessThanOrEqual(1);
  } finally {
    warn.mockRestore();
  }
});

test("setUiOption darkMode prefers the active theme's counterpart", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const { call, setDeviceTheme } = darkModeSetup(paperDay);
    await call(true);
    expect(setDeviceTheme).toHaveBeenCalledWith(paperNight.page);
  } finally {
    warn.mockRestore();
  }
});

test("getUiOption darkMode still answers, from the theme's scheme", async () => {
  expect(await darkModeSetup(dark).get()).toBe(true);
  expect(await darkModeSetup(paperDay).get()).toBe(false);
});

test("setUiOption darkMode is a no-op when the scheme already matches", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const { call, setDeviceTheme } = darkModeSetup(dark);
    await call(true);
    expect(setDeviceTheme).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
  }
});

test("editor.pickIcon resolves with what the picker returns", async () => {
  const pickIcon = vi.fn(async () => "house");
  const client = { ui: { pickIcon } } as unknown as Client;
  const callback = (editorSyscalls(client)["editor.pickIcon"] as any).callback;
  expect(await callback({}, { initial: "book", title: "Page icon" })).toBe(
    "house",
  );
  expect(pickIcon).toHaveBeenCalledWith({
    initial: "book",
    title: "Page icon",
  });
});

test("editor.pickIcon gives nil on cancel and an empty string for no icon", async () => {
  const pickIcon = vi
    .fn<() => Promise<string | null | undefined>>()
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce(null);
  const client = { ui: { pickIcon } } as unknown as Client;
  const callback = (editorSyscalls(client)["editor.pickIcon"] as any).callback;
  expect(await callback({})).toBeUndefined();
  expect(await callback({})).toBe("");
});

test("editor.getViewableExtensions merges Lua and plug extensions without duplicates", async () => {
  const client = {
    config: {
      get: (key: string, fallback: unknown) =>
        key === "documentEditors"
          ? {
              JSONCanvas: {
                extensions: ["canvas", "shared"],
                open: { call: () => ({}) },
              },
              Incomplete: { extensions: ["ignored"] },
            }
          : fallback,
    },
    clientSystem: {
      documentEditorHook: {
        documentEditors: new Map([
          [
            "PlugEditor",
            {
              extensions: ["shared", "custom"],
              callback: async () => ({ html: "" }),
            },
          ],
        ]),
      },
    },
  } as unknown as Client;
  const system = new System();
  system.registerSyscalls([], editorSyscalls(client));

  const extensions = (await system.localSyscall(
    "editor.getViewableExtensions",
    [],
  )) as string[];
  expect(extensions).toEqual(["canvas", "shared", "custom"]);
});

test("editor.getDocumentCapabilities resolves Lua editors registered in config", async () => {
  const client = {
    config: {
      get: (key: string, fallback: unknown) =>
        key === "documentEditors"
          ? {
              JSONCanvas: {
                extensions: ["canvas"],
                open: () => ({}),
              },
            }
          : fallback,
    },
    clientSystem: {
      documentEditorHook: {
        documentEditors: new Map(),
      },
    },
  } as unknown as Client;
  const system = new System();
  system.registerSyscalls([], editorSyscalls(client));

  await expect(
    system.localSyscall("editor.getDocumentCapabilities", [
      [
        {
          name: "board.canvas",
          extension: "canvas",
          contentType: "application/octet-stream",
          size: 128,
        },
      ],
    ]),
  ).resolves.toEqual([{ kind: "lua", editor: "JSONCanvas" }]);
});
