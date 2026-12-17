import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { wikiLink } from "../lib/wiki_link.ts";
import { evalStatement } from "../space_lua/compiler/compile.ts";
import { parseBlock } from "../space_lua/parse.ts";
import {
  jsToLuaValue,
  LuaEnv,
  LuaStackFrame,
  LuaTable,
  luaValueToJS,
} from "../space_lua/runtime.ts";
import { luaBuildStandardEnv } from "../space_lua/stdlib.ts";
import { extractSpaceLuaFromPageText } from "../space_lua_blocks_test_util.ts";

/** A Lua runtime with the table widget's libraries loaded and its syscalls mocked. */
export type TableEnv = {
  /** Runs Lua and returns the global `out` as JS */
  lua(code: string): Promise<any>;
  /** Runs Lua and returns the global `out` as a Lua value (for widgets and DOM nodes) */
  luaRaw(code: string): Promise<any>;
  /** The writes `object.update` has accepted, in order */
  updatesLog: { target: any; patch: any; options?: any }[];
  /** The notifications `editor.flashNotification` was asked to show */
  flashes: { msg: string; kind?: string }[];
  /** The targets `editor.navigate` was asked to open */
  navigations: string[];
  /** Declares (or, with null, removes) a tag's schema for `index.tagSchema` and `config.get` */
  setSchema(tag: string, schema: object | null): void;
  /** Lets the next `n` `object.update` calls succeed, then fails one */
  failNextUpdates(n: number): void;
  /** Makes `jsonschema.validateObject` return "invalid" for these values */
  rejectValues(values: unknown[]): void;
  /** Sets what `system.getMode()` returns (`"rw"` by default) */
  setMode(mode: "rw" | "ro"): void;
  /** How many times `system.getMode()` was called since the last reset */
  modeReads(): number;
  /** The calls `system.invokeFunction` received, in order */
  invocations: { name: string; args: any[] }[];
  /** Replaces what `system.invokeFunction` does after recording a call (by default it returns true) */
  onInvoke(fn: (name: string, ...args: any[]) => unknown): void;
  /** The pages `space.pageExists` knows of */
  setPages(names: string[]): void;
  /** What `clientStore` holds on this "device", by key, as JS */
  stored: Map<string, unknown>;
  /** Forgets the session's views, as a reload does; the client store stays */
  reload(): void;
  /** Clears the table views registry, the client store, schemas, rejected values, the mode and its read count, the pages, the failure counter, all logs, the `system` and `space` mocks (a test may have replaced a function on them) and the Lua global `out` */
  reset(): void;
  /** Waits for asynchronous Lua DOM event handlers */
  flush(): Promise<void>;
};

async function libraryCode(libPath: string) {
  const source = await readFile(
    path.resolve(`libraries/Library/${libPath}.md`),
    "utf8",
  );
  return extractSpaceLuaFromPageText(source);
}

/** The pages in a library folder, highest `-- priority:` first, as Lua code */
async function folderLibrary(folder: string) {
  let names: string[];
  try {
    names = await readdir(path.resolve(`libraries/Library/${folder}`));
  } catch {
    return [];
  }
  const scripts = await Promise.all(
    names
      .filter((name) => name.endsWith(".md"))
      .map(async (name) => {
        const code = await libraryCode(`${folder}/${name.slice(0, -3)}`);
        const priority = Number(code.match(/-- priority: (\d+)/)?.[1] ?? 0);
        return { name, code, priority };
      }),
  );
  return scripts
    .sort((a, b) => b.priority - a.priority || a.name.localeCompare(b.name))
    .map(({ code }) => code);
}

async function pageExists(libPath: string) {
  try {
    await readFile(path.resolve(`libraries/Library/${libPath}.md`));
    return true;
  } catch {
    return false;
  }
}

/**
 * Builds a fresh runtime with `Std/APIs/*`, the inputs and the table
 * libraries loaded. Call `setSchema`, `failNextUpdates`, `rejectValues` and
 * clear the logs in a `beforeEach` so tests don't depend on each other.
 */
export async function setupTableEnv(): Promise<TableEnv> {
  const env = new LuaEnv(luaBuildStandardEnv());
  const updatesLog: TableEnv["updatesLog"] = [];
  const flashes: TableEnv["flashes"] = [];
  const navigations: string[] = [];
  const schemas = new Map<string, any>();
  let updatesBeforeFailure = Number.POSITIVE_INFINITY;
  let rejected: string[] = [];
  let mode: "rw" | "ro" = "rw";
  let modeReads = 0;
  const invocations: TableEnv["invocations"] = [];
  const defaultInvoke = () => true;
  let invoke: (name: string, ...args: any[]) => unknown = defaultInvoke;
  let pages = new Set<string>();
  const stored = new Map<string, unknown>();

  const toJs = (v: unknown) => luaValueToJS(v, LuaStackFrame.lostFrame);

  async function run(code: string) {
    const block = parseBlock(code);
    const frame = LuaStackFrame.createWithGlobalEnv(env, block.ctx);
    try {
      await evalStatement(block, new LuaEnv(env), frame);
    } catch (e: any) {
      throw new Error(String(e?.message ?? e));
    }
    return frame;
  }
  const lua = async (code: string) => {
    const frame = await run(code);
    return luaValueToJS(env.get("out"), frame);
  };
  const luaRaw = async (code: string) => {
    await run(code);
    return env.get("out");
  };

  env.set(
    "jsonschema",
    jsToLuaValue({
      validateObject: (_schema: unknown, value: unknown) =>
        rejected.includes(JSON.stringify(toJs(value))) ? "invalid" : undefined,
    }),
  );
  env.set("icon", jsToLuaValue({ svg: () => null }));
  // Object Form registers its renderers with `tag.define`; the table doesn't need them
  env.set("tag", jsToLuaValue({ define: () => undefined }));
  env.set(
    "markdown",
    jsToLuaValue({
      link: (target: unknown, alias?: string) =>
        wikiLink(toJs(target), alias as any),
    }),
  );
  env.set(
    "identity",
    jsToLuaValue({
      list: (text: unknown) =>
        String(text ?? "")
          .split(/[\s,]+/)
          .filter((s) => s.startsWith("@")),
    }),
  );
  env.set(
    "index",
    jsToLuaValue({
      tagSchema: (tag: string) => schemas.get(tag) ?? null,
    }),
  );
  env.set(
    "config",
    jsToLuaValue({
      // The widgets register themselves as query widgets; these tests don't read that
      setLuaValue: () => undefined,
      get: (configPath: unknown, defaultValue?: unknown) => {
        const keys = toJs(configPath) as string[];
        let v: any =
          keys[0] === "tags" && keys.length >= 3 && keys[2] === "schema"
            ? schemas.get(keys[1])
            : undefined;
        for (const k of keys.slice(3)) {
          if (v === null || typeof v !== "object") return defaultValue;
          v = v[k];
        }
        return v ?? defaultValue;
      },
    }),
  );
  env.set(
    "object",
    jsToLuaValue({
      update: (target: unknown, patch: unknown, options?: unknown) => {
        if (updatesBeforeFailure <= 0) {
          updatesBeforeFailure = Number.POSITIVE_INFINITY;
          throw new Error("disk full");
        }
        updatesBeforeFailure--;
        updatesLog.push({
          target: toJs(target),
          patch: toJs(patch),
          options: options === undefined ? undefined : toJs(options),
        });
      },
    }),
  );
  // Fresh tables, so a function a test assigned in Lua doesn't outlive it
  const installSystem = () => {
    env.set(
      "system",
      jsToLuaValue({
        getMode: () => {
          modeReads++;
          return mode;
        },
        invokeFunction: (name: string, ...args: unknown[]) => {
          const jsArgs = args.map(toJs);
          invocations.push({ name, args: jsArgs });
          return invoke(name, ...jsArgs);
        },
      }),
    );
    env.set(
      "space",
      jsToLuaValue({ pageExists: (name: string) => pages.has(name) }),
    );
  };
  installSystem();
  env.set(
    "clientStore",
    jsToLuaValue({
      get: (key: string) => jsToLuaValue(stored.get(key) ?? null),
      set: (key: string, value: unknown) => {
        stored.set(key, toJs(value));
      },
      delete: (key: string) => {
        stored.delete(key);
      },
    }),
  );
  env.set(
    "editor",
    jsToLuaValue({
      flashNotification: (msg: string, kind?: string) => {
        flashes.push({ msg, kind });
      },
      navigate: (ref: unknown) => {
        navigations.push(String(toJs(ref)));
      },
    }),
  );

  await run(await libraryCode("Std/APIs/DOM"));
  await run(await libraryCode("Std/APIs/Widget"));
  await run(await libraryCode("Std/APIs/Schema"));
  // Date.md also defines slash commands, which these tests don't need
  await run("slashCommand = slashCommand or { define = function() end }");
  await run(await libraryCode("Std/APIs/Date"));
  await run("widgets = widgets or {}");
  await run(await libraryCode("Std/Widgets/Query Widgets"));
  for (const code of await folderLibrary("Std/Widgets/Inputs")) await run(code);
  await run(await libraryCode("Std/Widgets/Object Form"));
  for (const code of await folderLibrary("Std/Widgets/DataKit"))
    await run(code);
  for (const code of await folderLibrary("Std/Widgets/Table")) await run(code);
  if (await pageExists("Std/Widgets/Table")) {
    await run(await libraryCode("Std/Widgets/Table"));
  }
  for (const code of await folderLibrary("Std/Widgets/Board")) await run(code);
  if (await pageExists("Std/Widgets/Board")) {
    await run(await libraryCode("Std/Widgets/Board"));
  }
  for (const code of await folderLibrary("Std/Widgets/Calendar"))
    await run(code);
  if (await pageExists("Std/Widgets/Calendar")) {
    await run(await libraryCode("Std/Widgets/Calendar"));
  }

  // The views registry lives for the session, as a reload would drop it
  const dropViews = () => {
    const screen = (env.get("dataKit") as LuaTable | undefined)?.rawGet(
      "screen",
    );
    if (screen instanceof LuaTable) screen.rawSet("views", new LuaTable());
  };

  return {
    lua,
    luaRaw,
    stored,
    reload: dropViews,
    updatesLog,
    flashes,
    navigations,
    setSchema: (tag, schema) => {
      if (schema === null) schemas.delete(tag);
      else schemas.set(tag, schema);
    },
    failNextUpdates: (n) => {
      updatesBeforeFailure = n;
    },
    rejectValues: (values) => {
      rejected = values.map((v) => JSON.stringify(v));
    },
    setMode: (m) => {
      mode = m;
    },
    modeReads: () => modeReads,
    invocations,
    onInvoke: (fn) => {
      invoke = fn;
    },
    setPages: (names) => {
      pages = new Set(names);
    },
    reset: () => {
      mode = "rw";
      modeReads = 0;
      invoke = defaultInvoke;
      pages = new Set();
      invocations.length = 0;
      installSystem();
      schemas.clear();
      rejected = [];
      updatesBeforeFailure = Number.POSITIVE_INFINITY;
      updatesLog.length = 0;
      flashes.length = 0;
      navigations.length = 0;
      env.set("out", null);
      stored.clear();
      dropViews();
    },
    flush: () => new Promise((r) => setTimeout(r, 0)),
  };
}
