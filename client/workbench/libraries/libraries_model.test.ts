import { describe, expect, test, vi } from "vitest";
import {
  onWorkbenchTarget,
  openWorkbench,
  takeWorkbenchTarget,
} from "../workbench_target.ts";
import { inReadOnlyFolder } from "../../spaces/read_only_folders.ts";
import type { LibrariesViewModel } from "./libraries_backend.ts";
import {
  confirmThen,
  EMPTY_LIBRARIES,
  initialLibrariesState,
  installedWithMessage,
  isLoading,
  type LibrariesEvent,
  type LibrariesFocus,
  type LibrariesState,
  type LibraryRow,
  librariesReducer,
  libraryLists,
  pageTarget,
  removeMessage,
  rowActions,
  rowTarget,
  runTask,
  toolbar,
  updateAllLibraries,
  whileShowing,
} from "./libraries_model.ts";

/** Every library and repository writable. */
const writeAll = () => true;

/** Runs `run` against a reducer, returning the state it ends in. */
async function drive(
  state: LibrariesState,
  run: (dispatch: (e: LibrariesEvent) => void) => Promise<unknown>,
) {
  let current = state;
  await run((e) => {
    current = librariesReducer(current, e);
  });
  return current;
}

const sample: LibrariesViewModel = {
  installed: [
    { name: "Library/Std/Core" },
    {
      name: "Library/Acme/Tools",
      uri: "github:acme/tools/Tools.md",
      mode: "pull",
    },
    {
      name: "Library/Mine/Draft",
      uri: "github:me/draft/Draft.md",
      mode: "push",
    },
  ],
  installable: [
    {
      name: "Gadgets",
      description: "Gadgets from Acme",
      uri: "github:acme/gadgets.md",
      repositoryPage: "Library/Repository/Acme",
    },
    {
      name: "Basics",
      uri: "github:std/basics.md",
      repositoryPage: "Library/Repository/Std",
    },
  ],
  repositories: [
    { name: "Library/Repository/Std" },
    {
      name: "Library/Repository/Acme",
      uri: "https://example.com/acme.md",
      mode: "pull",
    },
  ],
  roguePlugs: [{ path: "_plug/stray.plug.js" }],
};

describe("running a task", () => {
  test("a failure sets the section's error and clears its info", async () => {
    let state = librariesReducer(initialLibrariesState(), {
      type: "info",
      section: "available",
      message: "Installed earlier",
    });
    const refresh = vi.fn(async () => {});
    let result: unknown;
    state = await drive(state, async (dispatch) => {
      result = await runTask(
        { refresh, dispatch },
        "k",
        "available",
        async () => {
          throw new Error("Read-only space");
        },
      );
    });
    expect(result).toEqual({ ok: false, error: "Read-only space" });
    expect(state.errors.available).toBe("Read-only space");
    expect(state.infos.available).toBeUndefined();
    expect(state.busy.size).toBe(0);
    expect(refresh).not.toHaveBeenCalled();
  });

  test("a success refreshes and returns its data, busy meanwhile", async () => {
    const refresh = vi.fn(async () => {});
    let result: unknown;
    let busyDuring = false;
    const state = await drive(initialLibrariesState(), async (dispatch) => {
      let s = initialLibrariesState();
      result = await runTask(
        {
          refresh,
          dispatch: (e) => {
            s = librariesReducer(s, e);
            dispatch(e);
          },
        },
        "k",
        "installed",
        async () => {
          busyDuring = s.busy.has("k");
          return { changed: true };
        },
      );
    });
    expect(busyDuring).toBe(true);
    expect(result).toEqual({ ok: true, data: { changed: true } });
    expect(refresh).toHaveBeenCalledOnce();
    expect(state.errors.installed).toBeUndefined();
  });
});

describe("update checks", () => {
  const checked = () =>
    librariesReducer(initialLibrariesState(), {
      type: "checked",
      checks: {
        "Library/Acme/Tools": { state: "remoteChanged" },
        "Library/Acme/Other": { state: "upToDate" },
        "Library/Gone": { state: "upToDate" },
      },
      at: 5,
    });

  test("survive a refresh for rows that are still there", () => {
    const state = librariesReducer(checked(), {
      type: "loaded",
      data: {
        ...sample,
        installed: [
          { name: "Library/Acme/Tools", uri: "x", mode: "pull" },
          { name: "Library/Acme/Other", uri: "y", mode: "pull" },
        ],
      },
    });
    expect(Object.keys(state.checks ?? {}).sort()).toEqual([
      "Library/Acme/Other",
      "Library/Acme/Tools",
    ]);
    expect(state.checkedAt).toBe(5);
    expect(state.loaded).toBe(true);
  });

  test("after an update only that row loses its label", () => {
    const state = librariesReducer(checked(), {
      type: "unchecked",
      names: ["Library/Acme/Tools"],
    });
    expect(Object.keys(state.checks ?? {}).sort()).toEqual([
      "Library/Acme/Other",
      "Library/Gone",
    ]);
  });

  test("a new check replaces all results", () => {
    const state = librariesReducer(checked(), {
      type: "checked",
      checks: { "Library/New": { state: "upToDate" } },
      at: 9,
    });
    expect(Object.keys(state.checks ?? {})).toEqual(["Library/New"]);
    expect(state.checkedAt).toBe(9);
  });

  test("rows carry their check", () => {
    const { installed, repositories } = libraryLists(
      sample,
      "",
      {
        "Library/Acme/Tools": { state: "remoteChanged" },
        "Library/Repository/Acme": { state: "upToDate" },
      },
      [],
      writeAll,
    );
    expect(installed[1].check).toEqual({ state: "remoteChanged" });
    expect(installed[0].check).toBeUndefined();
    expect(repositories[1].check).toEqual({ state: "upToDate" });
  });
});

describe("lists", () => {
  test("rows get their badge and what they allow", () => {
    const { installed, repositories } = libraryLists(
      sample,
      "",
      {},
      ["Library/Repository/Std"],
      writeAll,
    );
    expect(installed.map((r) => [r.name, r.badge])).toEqual([
      ["Library/Std/Core", "built-in"],
      ["Library/Acme/Tools", "installed"],
      ["Library/Mine/Draft", "dev mode"],
      ["_plug/stray.plug.js", "Plug"],
    ]);
    expect(installed.map((r) => r.updatable)).toEqual([
      false,
      true,
      false,
      false,
    ]);
    expect(
      repositories.map((r) => [r.name, r.badge, r.updatable, r.removable]),
    ).toEqual([
      ["Library/Repository/Std", "built-in", false, false],
      ["Library/Repository/Acme", undefined, true, true],
    ]);
  });

  test("a bundled repository with a source updates but can't be removed", () => {
    const { repositories } = libraryLists(
      {
        ...sample,
        repositories: [
          {
            name: "Library/Repository/SilverBulletMD",
            uri: "https://e/SilverBulletMD.md",
            mode: "pull",
          },
        ],
      },
      "",
      {},
      ["Library/Repository/SilverBulletMD"],
      writeAll,
    );
    expect(
      repositories.map((r) => [r.badge, r.updatable, r.removable]),
    ).toEqual([["built-in", true, false]]);
  });

  test("Update all counts exactly the rows that offer Update", () => {
    const lists = libraryLists(
      {
        ...sample,
        installed: [
          ...sample.installed,
          // Built in, whatever its frontmatter says
          { name: "Library/Std/Pulled", uri: "github:x/y.md", mode: "pull" },
        ],
      },
      "",
      {},
      [],
      writeAll,
    );
    const rows = lists.installed.filter((r) => r.kind === "library");
    expect(lists.updatable).toBe(rows.filter((r) => r.updatable).length);
    expect(lists.updatable).toBe(1);
  });

  test("available libraries group by repository, bundled ones first", () => {
    const { groups } = libraryLists(
      sample,
      "",
      {},
      ["Library/Repository/Std"],
      writeAll,
    );
    expect(groups.map((g) => [g.repo, g.label, g.libraries.length])).toEqual([
      ["Library/Repository/Std", "Std", 1],
      ["Library/Repository/Acme", "Acme", 1],
    ]);
    // Without a bundled list everything sorts alphabetically
    expect(
      libraryLists(sample, "", {}, [], writeAll).groups.map((g) => g.label),
    ).toEqual(["Acme", "Std"]);
  });

  test("the filter narrows installed and available, not repositories", () => {
    const lists = libraryLists(sample, "acme", {}, [], writeAll);
    expect(lists.installed.map((r) => r.name)).toEqual(["Library/Acme/Tools"]);
    expect(lists.groups.map((g) => g.repo)).toEqual([
      "Library/Repository/Acme",
    ]);
    expect(lists.repositories).toHaveLength(2);
  });
});

describe("requirements", () => {
  const LORA = "github:acme/libs@main/Fonts/Lora.md";
  const INTER = "github:acme/libs@main/Fonts/Inter.md";
  const data: LibrariesViewModel = {
    ...EMPTY_LIBRARIES,
    installed: [
      { name: "Library/acme/Fonts/Lora", uri: LORA, mode: "pull" },
      {
        name: "Library/acme/Themes/Paper",
        uri: "github:acme/libs@main/Themes/Paper.md",
        mode: "pull",
        requires: [LORA, INTER, "github:acme/libs@main/Fonts/Gone.md"],
      },
    ],
    installable: [
      {
        name: "Inter Sans",
        uri: INTER,
        repositoryPage: "Library/Repository/Acme",
      },
      {
        name: "Ink",
        uri: "github:acme/libs@main/Themes/Ink.md",
        repositoryPage: "Library/Repository/Acme",
        requires: [
          "https://github.com/acme/libs/blob/main/Fonts/Lora.md",
          INTER,
        ],
      },
    ],
  };

  test("an installed library lists what it requires, installed or not, by name", () => {
    const [lora, paper] = libraryLists(data, "", {}, [], writeAll).installed;
    expect(paper.requires).toEqual([
      { uri: LORA, label: "Lora", installed: true },
      // Not installed: named as its repository offers it, else from its URI
      { uri: INTER, label: "Inter Sans", installed: false },
      {
        uri: "github:acme/libs@main/Fonts/Gone.md",
        label: "Gone",
        installed: false,
      },
    ]);
    expect(lora.requires).toEqual([]);
  });

  test("an installed library others require says which, and offers Remove disabled, saying why", () => {
    const [lora, paper] = libraryLists(data, "", {}, [], writeAll).installed;
    expect(lora.requiredBy).toEqual(["Library/acme/Themes/Paper"]);
    expect(paper.requiredBy).toEqual([]);
    const remove = (row: LibraryRow) =>
      rowActions(row, true, {
        update: async () => {},
        revert: async () => {},
        remove: async () => {},
        open: async () => {},
        copy: async () => {},
      }).find((a) => a.label === "Remove");
    expect(remove(lora)?.disabled).toBe(
      "Paper requires Lora. Remove Paper first.",
    );
    expect(remove(paper)?.disabled).toBeUndefined();
  });

  test("installed libraries go by their repository entry's name", () => {
    const named: LibrariesViewModel = {
      ...data,
      installed: [
        { ...data.installed[0], displayName: "Lora Serif" },
        { ...data.installed[1], displayName: "Paper Themes" },
      ],
    };
    const [lora, paper] = libraryLists(named, "", {}, [], writeAll).installed;
    expect(paper.requires?.[0].label).toBe("Lora Serif");
    expect(lora.removeBlocked).toBe(
      "Paper Themes requires Lora Serif. Remove Paper Themes first.",
    );
  });

  test("an install message can name libraries as the tab does", () => {
    const names: Record<string, string> = {
      "Library/acme/Themes/Ink": "Ink",
      "Library/acme/Fonts/EBGaramond": "EB Garamond",
    };
    expect(
      installedWithMessage(
        {
          page: "Library/acme/Themes/Ink",
          requirements: ["Library/acme/Fonts/EBGaramond"],
        },
        (n) => names[n],
      ),
    ).toBe("Installed Ink and what it requires: EB Garamond");
  });

  test("an available library lists its requirements, as its repository gives them", () => {
    const ink = libraryLists(data, "", {}, [], writeAll).groups[0].libraries[1];
    expect(ink.requirements).toEqual([
      {
        uri: "https://github.com/acme/libs/blob/main/Fonts/Lora.md",
        label: "Lora",
        installed: true,
      },
      { uri: INTER, label: "Inter Sans", installed: false },
    ]);
  });
});

describe("row actions", () => {
  const deps = () => ({
    update: vi.fn(async () => {}),
    revert: vi.fn(async () => {}),
    remove: vi.fn(async () => {}),
    open: vi.fn(async () => {}),
    copy: vi.fn(async () => {}),
  });

  test("an installed library can be updated, opened, copied and removed", () => {
    const row = libraryLists(sample, "", {}, [], writeAll).installed[1];
    expect(rowActions(row, true, deps()).map((a) => a.label)).toEqual([
      "Update",
      "Open page",
      "Copy URI",
      "Remove",
    ]);
  });

  test("a library changed locally offers Revert in place of Update", () => {
    const row = libraryLists(
      sample,
      "",
      {
        "Library/Acme/Tools": { state: "localChanged" },
      },
      [],
      writeAll,
    ).installed[1];
    expect(rowActions(row, true, deps()).map((a) => a.label)).toEqual([
      "Revert",
      "Open page",
      "Copy URI",
      "Remove",
    ]);
  });

  test("other states keep Update, and repositories never get Revert", () => {
    const lists = libraryLists(
      sample,
      "",
      {
        "Library/Acme/Tools": { state: "bothChanged" },
        "Library/Repository/Acme": { state: "localChanged" },
      },
      [],
      writeAll,
    );
    expect(
      rowActions(lists.installed[1], true, deps()).map((a) => a.label),
    ).toContain("Update");
    const repo = lists.repositories[1];
    expect(rowActions(repo, true, deps()).map((a) => a.label)).toContain(
      "Update",
    );
    expect(rowActions(repo, true, deps()).map((a) => a.label)).not.toContain(
      "Revert",
    );
  });

  test("a built-in library only opens; a stray plug only goes", () => {
    const [builtin, , , plug] = libraryLists(
      sample,
      "",
      {},
      [],
      writeAll,
    ).installed;
    expect(rowActions(builtin, true, deps()).map((a) => a.label)).toEqual([
      "Open page",
    ]);
    expect(rowActions(plug, true, deps()).map((a) => a.label)).toEqual([
      "Remove",
    ]);
  });
});

describe("read-only spaces", () => {
  const deps = () => ({
    update: vi.fn(async () => {}),
    revert: vi.fn(async () => {}),
    remove: vi.fn(async () => {}),
    open: vi.fn(async () => {}),
    copy: vi.fn(async () => {}),
  });

  test("rows only open and copy", () => {
    const rows = libraryLists(sample, "", {}, [], writeAll).installed;
    for (const row of rows) {
      const labels = rowActions(row, false, deps()).map((a) => a.label);
      expect(labels).not.toContain("Update");
      expect(labels).not.toContain("Remove");
    }
    expect(rowActions(rows[1], false, deps()).map((a) => a.label)).toEqual([
      "Open page",
      "Copy URI",
    ]);
  });

  test("the toolbar has no buttons: the server reaches no remotes either", () => {
    expect(toolbar({ writable: false, updatable: 3 })).toEqual({
      install: false,
      addRepository: false,
      check: false,
      updateAll: false,
    });
    expect(toolbar({ writable: true, updatable: 0 })).toEqual({
      install: true,
      addRepository: true,
      check: true,
      updateAll: false,
    });
    expect(toolbar({ writable: true, updatable: 2 }).updateAll).toBe(true);
  });
});

describe("read-only folders", () => {
  const deps = () => ({
    update: vi.fn(async () => {}),
    revert: vi.fn(async () => {}),
    remove: vi.fn(async () => {}),
    open: vi.fn(async () => {}),
    copy: vi.fn(async () => {}),
  });
  // Only Library/Acme is read-only, as the server reports it
  const writable = (path: string) => !inReadOnlyFolder(path, ["Library/Acme"]);

  test("a row in a read-only folder only opens and copies", () => {
    const lists = libraryLists(sample, "", {}, [], writeAll);
    const acme = lists.installed.find((r) => r.name === "Library/Acme/Tools")!;
    expect(rowTarget(acme)).toBe("Library/Acme/");
    expect(rowActions(acme, true, deps()).map((a) => a.label)).toEqual([
      "Update",
      "Open page",
      "Copy URI",
      "Remove",
    ]);
    expect(
      rowActions(acme, writable(rowTarget(acme)), deps()).map((a) => a.label),
    ).toEqual(["Open page", "Copy URI"]);
    expect(toolbar({ writable: writable("Library/"), updatable: 1 })).toEqual({
      install: true,
      addRepository: true,
      check: true,
      updateAll: true,
    });
  });

  test("a lookalike folder keeps its actions", () => {
    const row = libraryLists(
      {
        ...sample,
        installed: [
          {
            name: "Library/AcmeTools/Kit",
            uri: "github:acme/kit/Kit.md",
            mode: "pull",
          },
        ],
      },
      "",
      {},
      [],
      writeAll,
    ).installed[0];
    expect(rowTarget(row)).toBe("Library/AcmeTools/");
    expect(
      rowActions(row, writable(rowTarget(row)), deps()).map((a) => a.label),
    ).toEqual(["Update", "Open page", "Copy URI", "Remove"]);
  });

  test("Update all counts and updates only what it can write", async () => {
    const data: LibrariesViewModel = {
      ...sample,
      installed: [
        ...sample.installed,
        {
          name: "Library/Beta/Kit",
          uri: "github:beta/kit/Kit.md",
          mode: "pull",
        },
      ],
      repositories: [
        ...sample.repositories,
        {
          name: "Library/Acme/Repo",
          uri: "https://example.com/acme-repo.md",
          mode: "pull",
        },
      ],
    };
    const lists = libraryLists(data, "", {}, [], (name) =>
      writable(pageTarget(name)),
    );
    expect(lists.updatable).toBe(1);
    expect(lists.updatableRepositories).toBe(1);
    expect(libraryLists(data, "", {}, [], writeAll).updatable).toBe(2);
    expect(libraryLists(data, "", {}, [], writeAll).updatableRepositories).toBe(
      2,
    );

    const update = vi.fn(async () => ({
      ok: true as const,
      data: { changed: true },
    }));
    await updateAllLibraries(
      {
        ensureLoaded: async () => data,
        update,
        canWriteLibrary: (name) => writable(pageTarget(name)),
        dispatch: vi.fn(),
        setError: vi.fn(),
        setInfo: vi.fn(),
      },
      { running: false },
    );
    expect(update.mock.calls).toEqual([
      [{ name: "Library/Beta/Kit", uri: "github:beta/kit/Kit.md" }],
    ]);
  });

  test("a plug's target is its own file, a top-level page's its page", () => {
    const plug = libraryLists(sample, "", {}, [], writeAll).installed.find(
      (r) => r.kind === "plug",
    )!;
    expect(rowTarget(plug)).toBe("_plug/stray.plug.js");
    expect(
      rowTarget({
        kind: "library",
        name: "Gadgets",
        updatable: true,
        removable: true,
        openable: true,
      }),
    ).toBe("Gadgets.md");
  });
});

describe("loading", () => {
  test("until the first load, unless it failed", () => {
    const initial = initialLibrariesState();
    expect(isLoading(initial)).toBe(true);
    expect(isLoading({ ...initial, loaded: true })).toBe(false);
    const failed = librariesReducer(initial, {
      type: "loadFailed",
      message: "offline",
    });
    expect(isLoading(failed)).toBe(false);
    expect(failed.errors.installed).toBe("offline");
    // Dismissing the error doesn't bring Loading back.
    const dismissed = librariesReducer(failed, {
      type: "error",
      section: "installed",
    });
    expect(isLoading(dismissed)).toBe(false);
  });
});

describe("update all", () => {
  test("a second call while one runs does nothing", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const update = vi.fn(async () => {
      await gate;
      return { ok: true as const, data: { changed: true } };
    });
    const deps = {
      ensureLoaded: async () => sample,
      update,
      canWriteLibrary: writeAll,
      dispatch: vi.fn(),
      setError: vi.fn(),
      setInfo: vi.fn(),
    };
    const guard = { running: false };
    const first = updateAllLibraries(deps, guard);
    await updateAllLibraries(deps, guard);
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith({
      name: "Library/Acme/Tools",
      uri: "github:acme/tools/Tools.md",
    });
    release();
    await first;
    expect(guard.running).toBe(false);
    expect(deps.dispatch).toHaveBeenCalledWith({
      type: "unchecked",
      names: ["Library/Acme/Tools"],
    });
  });
});

describe("confirming", () => {
  test("a failing confirm dialog shows in the row's section, and nothing happens", async () => {
    const repo = libraryLists(sample, "", {}, [], writeAll).repositories[1];
    const act = vi.fn(async () => {});
    const setError = vi.fn();
    await confirmThen(repo, removeMessage(repo), act, {
      confirm: async () => {
        throw new Error("No UI");
      },
      setError,
    });
    expect(setError).toHaveBeenCalledWith("repositories", "No UI");
    expect(act).not.toHaveBeenCalled();
  });

  test("acts only once confirmed", async () => {
    const lib = libraryLists(sample, "", {}, [], writeAll).installed[1];
    const act = vi.fn(async () => {});
    const confirm = vi.fn(async () => false);
    await confirmThen(lib, "Sure?", act, { confirm, setError: vi.fn() });
    expect(confirm).toHaveBeenCalledWith("Sure?");
    expect(act).not.toHaveBeenCalled();
    confirm.mockResolvedValue(true);
    await confirmThen(lib, "Sure?", act, { confirm, setError: vi.fn() });
    expect(act).toHaveBeenCalledOnce();
  });
});

vi.mock("../../navigator/navigator.ts", () => ({ showView: vi.fn() }));

describe("showing the tab", () => {
  const show = (reload: () => Promise<unknown>, run = vi.fn(async () => {})) =>
    whileShowing({
      reload,
      take: () => takeWorkbenchTarget("Libraries")?.focus,
      run,
      subscribe: onWorkbenchTarget,
    });
  const request = (focus: LibrariesFocus) =>
    void openWorkbench({ tab: "Libraries", focus }, async () => {});

  test("runs a pending request once, and new ones only while showing", () => {
    const run = vi.fn(async () => {});
    request("install");
    const hide = show(async () => {}, run);
    expect(run).toHaveBeenCalledWith("install");
    request("updateAll");
    expect(run).toHaveBeenLastCalledWith("updateAll");
    hide();
    request("addRepository");
    expect(run).toHaveBeenCalledTimes(2);
    takeWorkbenchTarget("Libraries");
  });
});
