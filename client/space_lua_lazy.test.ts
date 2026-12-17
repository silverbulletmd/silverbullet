// Lazy blocks (`-- lazy: true`) through a whole reload: boot installs
// placeholders instead of running them, and the first use loads them.
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  type BundleModule,
  loadCompiledBundles,
  type UploadEntry,
} from "./compiled_bundles.ts";
import {
  compileChunkEntry,
  entryId,
  evalChunkEntry,
} from "./space_lua/compiler/chunk_entry.ts";
import {
  analyzeDefines,
  decodeDefines,
  encodeDefines,
} from "./space_lua/compiler/defines.ts";
import { parseBlock } from "./space_lua/parse.ts";
import {
  LuaBuiltinFunction,
  LuaStackFrame,
  type LuaTable,
  luaGet,
} from "./space_lua/runtime.ts";
import { evalRuntimeLua, evalRuntimeLuaExpression } from "./runtime_eval.ts";
import {
  type LoadCause,
  type ScriptRecord,
  SpaceLuaEnvironment,
} from "./space_lua.ts";
import { collectTooling, type ToolBlock } from "./tooling.ts";
import { System } from "./plugos/system.ts";

vi.mock("./sandbox/widget_sandbox_iframe.ts", () => ({}));

/** The scripts of Library pages, `{ page: lua }`, in tooling order. */
function scriptsOf(pages: Record<string, string>): ToolBlock[] {
  return collectTooling(
    Object.entries(pages).map(([page, lua]) => ({
      path: `${page}.md`,
      lastModified: 0,
      text: `# ${page}\n\n\`\`\`space-lua\n${lua}\n\`\`\`\n`,
    })),
  ).scripts;
}

const LAZY_WIDGETS = `-- lazy: true
widgets = widgets or {}
print("lazy widgets ran")
function widgets.hello() return "std" end
function widgets.other() return "other" end`;

const noBundles = async () => ({
  get: () => undefined,
  lazyInfo: () => undefined,
  loadLazy: async () => undefined,
  keepOffline: async () => {},
});

function status(sle: SpaceLuaEnvironment, page: string) {
  return sle.lastLoad!.scripts.find((s: ScriptRecord) =>
    s.ref.startsWith(`${page}@`),
  )?.status;
}

function call(sle: SpaceLuaEnvironment, expr: string) {
  return evalRuntimeLuaExpression(expr, sle.env);
}

const logged = (log: ReturnType<typeof vi.spyOn>, text: string) =>
  log.mock.calls.filter((c: unknown[]) => c.some((a) => String(a) === text))
    .length;

describe("lazy blocks", () => {
  const memory = new Map<string, string>();
  let log: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    memory.clear();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => memory.get(k) ?? null,
      setItem: (k: string, v: string) => memory.set(k, v),
    });
    log = vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  test("failed initialization restores the original lazy bindings for retry", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const sle = new SpaceLuaEnvironment(new System());
    await sle.reload(
      scriptsOf({
        "Library/Colors":
          '-- lazy: true\nfunction shade() return 42 end\nerror("failed")',
      }),
    );
    for (let i = 0; i < 2; i++)
      await expect(call(sle, "shade()")).rejects.toThrow(/failed/);
  });
  test("a later nil assignment survives loading a sibling", async () => {
    const sle = new SpaceLuaEnvironment(new System());
    await sle.reload(
      scriptsOf({
        "Library/Box":
          "-- lazy: true\nfunction shade() return 5 end\nfunction paint() return 42 end",
        "Library/Z": "shade = nil",
      }),
    );
    expect(await call(sle, "shade == nil")).toBe(true);
    expect(await call(sle, "paint()")).toBe(42);
    expect(await call(sle, "shade == nil")).toBe(true);
  });
  test("a guarded table with defaults initializes eagerly", async () => {
    const sle = new SpaceLuaEnvironment(new System());
    await sle.reload(
      scriptsOf({
        "Library/Colors": "-- lazy: true\ncolors = colors or {red = 42}",
      }),
    );
    expect(status(sle, "Library/Colors")).toBe("loaded");
    expect(await call(sle, "colors.red")).toBe(42);
  });
  test("a dotted key and a nested path install distinct functions", async () => {
    const sle = new SpaceLuaEnvironment(new System());
    await sle.reload(
      scriptsOf({
        "Library/Colors":
          '-- lazy: true\ncolors = colors or {}\ncolors.red = colors.red or {}\ncolors["red.dark"] = function() return 42 end\nfunction colors.red.dark() return 43 end',
      }),
    );
    expect(await call(sle, 'colors["red.dark"]()')).toBe(42);
    expect(await call(sle, "colors.red.dark()")).toBe(43);
  });
  test("a slower earlier reload cannot replace a newer one", async () => {
    const slow = Promise.withResolvers<void>();
    const sle = new SpaceLuaEnvironment(
      new System(),
      undefined,
      vi.fn(noBundles).mockImplementationOnce(async () => {
        await slow.promise;
        return noBundles();
      }),
    );
    const first = sle.reload(scriptsOf({ "Library/Old": "result = 1" }));
    await sle.reload(scriptsOf({ "Library/New": "result = 2" }));
    slow.resolve();
    await first;
    expect(sle.env.get("result")).toBe(2);
  });
  test("a lazy block doesn't run at boot, and runs once on first use", async () => {
    const sle = new SpaceLuaEnvironment(new System());
    await sle.reload(
      scriptsOf({
        "Library/Widgets": LAZY_WIDGETS,
        "Library/User": "greeting = 'hi'",
      }),
    );
    expect(logged(log, "lazy widgets ran")).toBe(0);
    expect(status(sle, "Library/Widgets")).toBe("lazy");
    expect(status(sle, "Library/User")).toBe("loaded");

    expect(await call(sle, "widgets.hello()")).toBe("std");
    expect(await call(sle, "widgets.other()")).toBe("other");
    expect(await call(sle, "widgets.hello()")).toBe("std");
    expect(logged(log, "lazy widgets ran")).toBe(1);
    expect(status(sle, "Library/Widgets")).toBe("loaded");
  });

  test("a lazy load tells load listeners why, with a fresh load", async () => {
    const sle = new SpaceLuaEnvironment(new System());
    const heard: [ScriptRecord[], LoadCause][] = [];
    sle.onLoad((load, cause) => heard.push([load.scripts, cause]));
    await sle.reload(scriptsOf({ "Library/Widgets": LAZY_WIDGETS }));
    expect(heard.map(([, cause]) => cause)).toEqual(["reload"]);
    const first = sle.lastLoad!;

    await call(sle, "widgets.hello()");
    expect(heard.map(([, cause]) => cause)).toEqual(["reload", "lazy-loaded"]);
    expect(heard[1][0][0].status).toBe("loaded");
    expect(sle.lastLoad!.scripts).toBe(heard[1][0]);
    // The load heard before is left as it was
    expect(first.scripts[0].status).toBe("lazy");
    expect(sle.lastLoad!.loadedAt).toBe(first.loadedAt);
  });

  test("a script at boot can use a lazy block installed before it", async () => {
    const sle = new SpaceLuaEnvironment(new System());
    await sle.reload(
      scriptsOf({
        "Library/Widgets": LAZY_WIDGETS,
        "Library/User": "-- priority: -1\ngreeting = widgets.hello()",
      }),
    );
    expect(await call(sle, "greeting")).toBe("std");
    expect(status(sle, "Library/Widgets")).toBe("loaded");
    expect(logged(log, "lazy widgets ran")).toBe(1);
  });

  test("a lazy block compiled in memory leaves an override set before its load alone", async () => {
    const sle = new SpaceLuaEnvironment(new System(), undefined, noBundles);
    await sle.reload(scriptsOf({ "Library/Widgets": LAZY_WIDGETS }));
    await evalRuntimeLua(
      `widgets.hello = function() return "mine" end`,
      sle.env,
    );
    expect(await call(sle, "widgets.other()")).toBe("other");
    expect(await call(sle, "widgets.hello()")).toBe("mine");
  });

  // A user's page overriding one function of a Std lazy block: whatever
  // order the priorities give, the outcome is the eager run's
  describe.each([
    { priority: 10, expected: "std" }, // the user page runs first
    { priority: -10, expected: "mine" }, // the user page runs after
  ])("a user override at priority $priority", ({ priority, expected }) => {
    const pages = (std: string) => ({
      "Library/Mine": `-- priority: ${priority}
widgets = widgets or {}
widgets.hello = function() return "mine" end`,
      "Library/Std/Widgets": std,
    });

    async function outcome(std: string, first: string) {
      const sle = new SpaceLuaEnvironment(new System());
      await sle.reload(scriptsOf(pages(std)));
      return [
        await call(sle, first),
        await call(sle, "widgets.hello()"),
        await call(sle, "widgets.other()"),
      ];
    }

    test.each(["widgets.other()", "widgets.hello()"])(
      "matches the eager run, first using %s",
      async (first) => {
        const eager = await outcome(
          LAZY_WIDGETS.replace("-- lazy: true\n", ""),
          first,
        );
        const lazy = await outcome(LAZY_WIDGETS, first);
        expect(lazy).toEqual(eager);
        expect(lazy[1]).toBe(expected);
      },
    );
  });

  test("a lazy block that defines no names runs at boot", async () => {
    const sle = new SpaceLuaEnvironment(new System());
    await sle.reload(
      scriptsOf({
        "Library/Guard": `-- lazy: true
x = x or {}
print("guard ran")`,
      }),
    );
    expect(logged(log, "guard ran")).toBe(1);
    expect(status(sle, "Library/Guard")).toBe("loaded");
    expect(await call(sle, "type(x)")).toBe("table");
  });

  test("a lazy block's error surfaces on first use, and the scripts view shows it failed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const sle = new SpaceLuaEnvironment(new System());
    const causes: LoadCause[] = [];
    sle.onLoad((_, cause) => causes.push(cause));
    await sle.reload(
      scriptsOf({
        "Library/Broken": `-- lazy: true
widgets = widgets or {}
error("bad block")
function widgets.boom() return 1 end`,
      }),
    );
    expect(status(sle, "Library/Broken")).toBe("lazy");
    await expect(call(sle, "widgets.boom()")).rejects.toThrow(
      /Could not load lazy script Library\/Broken@\d+: .*bad block/,
    );
    const record = sle.lastLoad!.scripts[0];
    expect(record.status).toBe("failed");
    expect(record.status === "failed" && record.error).toBeTruthy();
    expect(causes).toEqual(["reload", "lazy-failed"]);
    // The placeholder stays: the next use tries again
    await expect(call(sle, "widgets.boom()")).rejects.toThrow(
      /Could not load lazy script/,
    );
  });

  test("a reload while a lazy load is pending retires the old registry", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const scripts = scriptsOf({
      "Library/Slow": `-- lazy: true
widgets = widgets or {}
gate()
function widgets.hello() return "loaded" end`,
    });
    const sle = new SpaceLuaEnvironment(new System());
    await sle.reload(scripts);
    let open!: () => void;
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    sle.env.set("gate", new LuaBuiltinFunction(() => opened));
    const oldEnv = sle.env;
    const pending = call(sle, "widgets.hello()");
    pending.catch(() => {});

    await sle.reload(scripts);
    expect(sle.env).not.toBe(oldEnv);
    open();
    await expect(pending).rejects.toThrow(/the space was reloaded/);
    // Nothing of the old load reached the new environment or its records
    expect(status(sle, "Library/Slow")).toBe("lazy");

    sle.env.set("gate", new LuaBuiltinFunction(() => null));
    expect(await call(sle, "widgets.hello()")).toBe("loaded");
    expect(status(sle, "Library/Slow")).toBe("loaded");
  });

  test("names captured from a lazy block keep working after a reload", async () => {
    const scripts = scriptsOf({
      "Library/Kit": `-- lazy: true
kit = kit or {}
kit.labels = { "a", "b" }
function kit.label(i) return kit.labels[i] end`,
    });
    const sle = new SpaceLuaEnvironment(new System());
    await sle.reload(scripts);
    const oldEnv = sle.env;
    // Captured before the block loads, as a script's locals would be
    await evalRuntimeLua("labels = kit.labels; label = kit.label", oldEnv, {
      isolateGlobals: false,
    });
    expect(status(sle, "Library/Kit")).toBe("lazy");
    expect(await call(sle, "label(1)")).toBe("a");
    expect(status(sle, "Library/Kit")).toBe("loaded");

    await sle.reload(scripts);
    expect(sle.env).not.toBe(oldEnv);
    expect(await evalRuntimeLuaExpression("label(2)", oldEnv)).toBe("b");
    expect(await evalRuntimeLuaExpression("labels[2]", oldEnv)).toBe("b");
    // Settled: reading through the captured table is synchronous
    const labels = oldEnv.get("labels") as LuaTable;
    expect(luaGet(labels, 1, null, LuaStackFrame.lostFrame)).toBe("a");
  });

  test("a lazy block compiled in memory uploads with its defines", async () => {
    const upload = vi.fn(async (_entries: UploadEntry[]) => undefined);
    const sle = new SpaceLuaEnvironment(
      new System(),
      undefined,
      noBundles,
      upload,
    );
    const scripts = scriptsOf({ "Library/Widgets": LAZY_WIDGETS });
    await sle.reload(scripts);
    await sle.uploading;
    // Not compiled at boot, so nothing to upload yet
    expect(upload).not.toHaveBeenCalled();

    await call(sle, "widgets.hello()");
    await sle.uploading;
    expect(upload).toHaveBeenCalledTimes(1);
    const [entry] = upload.mock.calls[0][0];
    expect(entry.page).toBe("Library/Widgets");
    expect(entry.code).toBe(scripts[0].code);
    expect(decodeDefines(entry.defines!)).toEqual(
      analyzeDefines(parseBlock(scripts[0].code, { ref: scripts[0].ref })),
    );
  });

  test("a lazy block that runs eagerly uploads once, with its defines", async () => {
    // A root-level plain value: nothing can be installed, so it runs at boot
    const [script] = scriptsOf({
      "Library/Eager": `-- lazy: true
lzversion = 3
function lzhello() return "hi" end`,
    });
    const id = entryId(script.page, script.code);
    const parsed = () => parseBlock(script.code, { ref: script.ref });
    const defines = encodeDefines(analyzeDefines(parsed()));

    // First boot: compiled here, uploaded with its defines
    const upload = vi.fn(async (_entries: UploadEntry[]) => undefined);
    const first = new SpaceLuaEnvironment(
      new System(),
      undefined,
      noBundles,
      upload,
    );
    await first.reload([script]);
    await first.uploading;
    expect(status(first, "Library/Eager")).toBe("loaded");
    expect(upload).toHaveBeenCalledTimes(1);
    expect(upload.mock.calls[0][0][0].defines).toBe(defines);

    // The server has it now: the chunk is used, nothing uploaded again
    const real = evalChunkEntry(
      compileChunkEntry(parsed(), script.code).source()!,
    );
    const chunk = vi.fn(real);
    const listed =
      (loadLazy: () => Promise<typeof real | undefined>) => async () => ({
        get: () => undefined,
        lazyInfo: (i: string) =>
          i === id ? { defines, url: "chunk.js" } : undefined,
        loadLazy,
        keepOffline: async () => {},
      });
    const again = vi.fn(async (_entries: UploadEntry[]) => undefined);
    const second = new SpaceLuaEnvironment(
      new System(),
      undefined,
      listed(async () => chunk),
      again,
    );
    await second.reload([script]);
    await second.uploading;
    expect(chunk).toHaveBeenCalledTimes(1);
    expect(await call(second, "lzhello()")).toBe("hi");
    expect(again).not.toHaveBeenCalled();

    // Its chunk can't be fetched: compiled here, still not uploaded
    const third = new SpaceLuaEnvironment(
      new System(),
      undefined,
      listed(async () => undefined),
      again,
    );
    await third.reload([script]);
    await third.uploading;
    expect(await call(third, "lzhello()")).toBe("hi");
    expect(again).not.toHaveBeenCalled();
  });

  // Review Focus 4: offline after an upgrade, the new space bundle lists a
  // chunk that isn't cached yet
  test("a space chunk that can't be fetched offline compiles from source", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const [script] = scriptsOf({ "Library/Widgets": LAZY_WIDGETS });
    const id = entryId(script.page, script.code);
    const chunkUrl = ".lua-bundle/C1/chunk/0123456789abcdef0123456789abcdef.js";
    const spaceUrl = ".lua-bundle/C1/S1.js";
    const space: BundleModule = {
      codegen: "C1",
      chunks: {},
      lazy: {
        [id]: {
          defines: encodeDefines(
            analyzeDefines(parseBlock(script.code, { ref: script.ref })),
          ),
          url: chunkUrl,
        },
      },
    };
    const imported: string[] = [];
    const bundles = () =>
      loadCompiledBundles({
        fetchFn: (async () => {
          throw new TypeError("Failed to fetch");
        }) as typeof fetch,
        importFn: async (url) => {
          imported.push(url);
          if (url === spaceUrl) return space;
          throw new TypeError("Failed to fetch dynamically imported module");
        },
        codegen: "C1",
        stdUrl: undefined,
        offline: {
          readManifest: async () =>
            JSON.stringify({ codegen: "C1", space: spaceUrl }),
          replace: async () => {},
        },
      });
    const sle = new SpaceLuaEnvironment(new System(), undefined, bundles);
    await sle.reload([script]);
    expect(status(sle, "Library/Widgets")).toBe("lazy");
    expect(await call(sle, "widgets.hello()")).toBe("std");
    expect(imported).toEqual([spaceUrl, chunkUrl]);
    expect(status(sle, "Library/Widgets")).toBe("loaded");
    expect(logged(log, "lazy widgets ran")).toBe(1);
    // A warning, not an error: the block was recovered
    expect(
      warn.mock.calls.some((c: unknown[]) =>
        String(c[0]).startsWith(`[Lua] Could not load lazy chunk ${chunkUrl}`),
      ),
    ).toBe(true);
    expect(error).not.toHaveBeenCalled();
  });

  test("after a load, the space's chunks are kept for offline use", async () => {
    const keepOffline = vi.fn(async () => {});
    const sle = new SpaceLuaEnvironment(new System(), undefined, async () => ({
      ...(await noBundles()),
      keepOffline,
    }));
    await sle.reload(scriptsOf({ "Library/Widgets": LAZY_WIDGETS }));
    expect(keepOffline).toHaveBeenCalledTimes(1);
  });
});
