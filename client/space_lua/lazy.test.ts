import { describe, expect, test } from "vitest";
import { compileChunk, evalStatement, runChunk } from "./compiler/compile.ts";
import { analyzeDefines, type LazyDefines } from "./compiler/defines.ts";
import { type LazyBlock, LazyRegistry } from "./lazy.ts";
import { parseBlock } from "./parse.ts";
import {
  LuaBuiltinFunction,
  LuaEnv,
  type LuaFunction,
  LuaStackFrame,
  LuaTable,
  type LuaValue,
  luaCall,
  luaFunctionInfo,
  luaGet,
  luaLen,
  luaSet,
  luaValueToJS,
} from "./runtime.ts";
import { luaBuildStandardEnv } from "./stdlib.ts";

const REF = "Library/X@12";

const WIDGET_DEFINES: LazyDefines = {
  namespaces: [["widgets"]],
  uses: [],
  names: [
    {
      path: ["widgets", "calendar"],
      kind: "function",
      info: {
        kind: "lua",
        name: "widgets.calendar",
        description: "A calendar",
        parameters: [{ name: "n" }],
      },
    },
    { path: ["widgets", "clock"], kind: "function" },
    { path: ["Kit"], kind: "table" },
  ],
};

type Define = (target: LuaTable | LuaEnv, key: string, value: LuaValue) => void;

/** A plain store, as a block's compiled top-level code does */
function store(
  target: LuaTable | LuaEnv,
  key: string,
  value: LuaValue,
  sf: LuaStackFrame,
) {
  if (target instanceof LuaEnv) void target.set(key, value);
  else void target.set(key, value, sf);
}

/** A global env with its registry, and a fake block defining by plain stores */
function setup(
  defines: LazyDefines = WIDGET_DEFINES,
  body: (
    define: Define,
    env: LuaEnv,
    sf: LuaStackFrame,
  ) => void | Promise<void> = widgetBody,
) {
  const env = luaBuildStandardEnv();
  const registry = new LazyRegistry(env);
  const sf = LuaStackFrame.createWithGlobalEnv(env);
  const state = { runs: 0 };
  const block: LazyBlock = {
    ref: REF,
    defines,
    load: async () => async (runSf) => {
      state.runs++;
      await body(
        (target, key, value) => store(target, key, value, runSf),
        env,
        runSf,
      );
    },
  };
  const run = async (code: string) => {
    await evalStatement(parseBlock(code, { ref: "Test@0" }), env, sf);
  };
  const global = (name: string) => luaValueToJS(env.get(name), sf);
  return { env, registry, sf, block, state, run, global };
}

function widgetBody(define: Define, env: LuaEnv) {
  const widgets = env.get("widgets") as LuaTable;
  define(
    widgets,
    "calendar",
    new LuaBuiltinFunction((_sf, n) => `calendar ${n}`),
  );
  define(widgets, "clock", new LuaBuiltinFunction(() => "tick"));
  define(widgets, "version", 3);
  const kit = new LuaTable();
  void kit.rawSet("cells", 42);
  void kit.rawSet(1, "a");
  void kit.rawSet(2, "b");
  define(env, "Kit", kit);
}

describe("LazyRegistry", () => {
  test("a function placeholder loads once and calls the real function", async () => {
    const { registry, block, state, run, global } = setup();
    expect(registry.install(block)).toBe(true);
    expect(state.runs).toBe(0);
    await run(`
      ty = type(widgets.calendar)
      info = spacelua.describe("widgets.calendar")
    `);
    expect(global("ty")).toBe("function");
    expect(global("info")).toMatchObject({
      name: "widgets.calendar",
      description: "A calendar",
      parameters: [{ name: "n" }],
    });
    expect(state.runs).toBe(0);
    await run(`a = widgets.calendar(1); b = widgets.calendar(2)`);
    expect(global("a")).toBe("calendar 1");
    expect(global("b")).toBe("calendar 2");
    expect(state.runs).toBe(1);
  });

  test("a function placeholder handed to JS is a JS function that loads its block", async () => {
    // As tag.define stores `renderFrontmatter = objectForm.render` in config
    const realEnv = luaBuildStandardEnv();
    await evalStatement(
      parseBlock("function f(n) return 'calendar ' .. n end", { ref: REF }),
      realEnv,
      LuaStackFrame.createWithGlobalEnv(realEnv),
    );
    const real = realEnv.get("f") as LuaFunction;
    const { env, registry, block, state, sf } = setup(
      WIDGET_DEFINES,
      (define, env) => define(env.get("widgets") as LuaTable, "calendar", real),
    );
    registry.install(block);
    const widgets = env.get("widgets") as LuaTable;
    const fn = luaValueToJS(widgets.rawGet("calendar"), sf);
    expect(typeof fn).toBe("function");
    expect(state.runs).toBe(0);
    expect(fn[luaFunctionInfo].description).toBe("A calendar");
    expect(await fn(7)).toBe("calendar 7");
    expect(state.runs).toBe(1);
    // Once called, it describes the real function ("Go to definition")
    expect(fn[luaFunctionInfo]).toBe(real.info);
  });

  test("a table placeholder loads on read, length, pairs and write", async () => {
    for (const [code, expected] of [
      ["r = Kit.cells", 42],
      ["r = #Kit", 2],
      ["r = 0; for k, v in pairs(Kit) do r = r + 1 end", 3],
      ["Kit.x = 1", undefined],
    ] as const) {
      const { registry, block, state, run, global, env } = setup();
      registry.install(block);
      expect(env.get("Kit")).toBeInstanceOf(LuaTable);
      await run(code);
      expect(state.runs).toBe(1);
      const real = env.get("Kit") as LuaTable;
      expect(registry.isPlaceholderOf(real, REF)).toBe(false);
      if (expected === undefined) {
        expect(real.rawGet("x")).toBe(1);
      } else {
        expect(global("r")).toBe(expected);
      }
    }
  });

  test("a scalar export leaves the whole block for eager execution", () => {
    const { registry, block, env } = setup({
      ...WIDGET_DEFINES,
      names: [
        ...WIDGET_DEFINES.names,
        { path: ["widgets", "size"], kind: "value" },
      ],
    });
    expect(registry.install(block)).toBe(false);
    expect(env.get("widgets")).toBe(null);
  });
  test("a name set after install overrides the lazy definition", async () => {
    const { registry, block, state, run, global } = setup();
    registry.install(block);
    await run(`
      widgets.calendar = function() return "mine" end
      widgets.clock()
      r = widgets.calendar()
    `);
    expect(state.runs).toBe(1);
    expect(global("r")).toBe("mine");
  });

  test("a compiled block's run keeps overrides set since install; including nil", async () => {
    const code = `-- lazy: true
widgets = widgets or {}
function widgets.f() return "f" end
function widgets.g() return "g" end
widgets.v = {}
Kit = { n = 1 }
widgets.seen = {widgets.g()}`;
    const env = luaBuildStandardEnv();
    const registry = new LazyRegistry(env);
    const sf = LuaStackFrame.createWithGlobalEnv(env);
    const chunk = parseBlock(code, { ref: REF });
    const factory = compileChunk(chunk);
    expect(
      registry.install({
        ref: REF,
        defines: analyzeDefines(chunk),
        load: async () => async (runSf) => {
          await runChunk(factory, chunk.ctx, env, runSf);
        },
      }),
    ).toBe(true);
    const widgets = env.get("widgets") as LuaTable;
    const mine = new LuaBuiltinFunction(() => "mine");
    void widgets.rawSet("g", mine);
    void widgets.rawSet("v", 5);
    env.set("Kit", null);
    await registry.ensureLoaded(REF, sf);
    expect(widgets.rawGet("g")).toBe(mine);
    expect(widgets.rawGet("v")).toBe(5);
    expect(await luaCall(widgets.rawGet("f"), [], {}, sf)).toBe("f");
    expect(env.get("Kit")).toBe(null);
    // While it ran, the block saw its own definition
    expect(widgets.rawGet("seen").rawGet(1)).toBe("g");
  });

  test("a failed run puts overrides back too", async () => {
    const { registry, block, run, env } = setup(
      WIDGET_DEFINES,
      (define, env) => {
        widgetBody(define, env);
        throw new Error("boom");
      },
    );
    registry.install(block);
    const mine = new LuaTable();
    env.set("Kit", mine);
    await expect(run("widgets.clock()")).rejects.toThrow(/boom/);
    expect(env.get("Kit")).toBe(mine);
  });

  test("without an install, a block's run defines everything", async () => {
    const { block, sf, env } = setup();
    env.set("widgets", new LuaTable());
    await (await block.load())(sf);
    expect((env.get("widgets") as LuaTable).rawGet("version")).toBe(3);
  });

  test("concurrent uses of two names run the block once", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { registry, block, state, run, global } = setup(
      WIDGET_DEFINES,
      async (define, env) => {
        await gate;
        widgetBody(define, env);
      },
    );
    registry.install(block);
    const both = Promise.all([
      run("a = widgets.calendar(1)"),
      run("b = widgets.clock()"),
    ]);
    release();
    await both;
    expect(state.runs).toBe(1);
    expect(global("a")).toBe("calendar 1");
    expect(global("b")).toBe("tick");
  });

  test("a run that throws synchronously still retries on next use", async () => {
    const { registry, block, run, global, env, sf } = setup();
    let fail = true;
    const syncBlock: LazyBlock = {
      ...block,
      load: async () => (runSf) => {
        if (fail) {
          fail = false;
          throw new Error("compile failed");
        }
        widgetBody(
          (target, key, value) => store(target, key, value, runSf),
          env,
        );
        return Promise.resolve();
      },
    };
    registry.install(syncBlock);
    await expect(run("a = widgets.calendar(1)")).rejects.toThrow(
      /^Could not load lazy script Library\/X@12: compile failed/,
    );
    await run("a = widgets.calendar(1)");
    expect(global("a")).toBe("calendar 1");
    await expect(registry.ensureLoaded(REF, sf)).resolves.toBeUndefined();
  });

  test("a failed load rejects with the block's ref and retries on next use", async () => {
    let fail = true;
    const { registry, block, state, run, global, env } = setup(
      WIDGET_DEFINES,
      (define, env) => {
        if (fail) {
          fail = false;
          throw new Error("boom");
        }
        widgetBody(define, env);
      },
    );
    registry.install(block);
    await expect(run("a = widgets.calendar(1)")).rejects.toThrow(
      /^Could not load lazy script Library\/X@12: boom/,
    );
    const widgets = env.get("widgets") as LuaTable;
    expect(registry.isPlaceholderOf(widgets.rawGet("calendar"), REF)).toBe(
      true,
    );
    await run("a = widgets.calendar(1)");
    expect(global("a")).toBe("calendar 1");
    expect(state.runs).toBe(2);
  });

  test("a retired registry writes nothing and loads no more", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { registry, block, run, env, sf } = setup(
      WIDGET_DEFINES,
      async (define, env) => {
        await gate;
        widgetBody(define, env);
      },
    );
    registry.install(block);
    const widgets = env.get("widgets") as LuaTable;
    const before = {
      calendar: widgets.rawGet("calendar"),
      clock: widgets.rawGet("clock"),
      version: widgets.rawGet("version"),
    };
    // An override is put back too
    const mine = new LuaTable();
    env.set("Kit", mine);
    const pending = run("a = widgets.calendar(1)");
    registry.retire();
    release();
    await expect(pending).rejects.toThrow(/Could not load lazy script/);
    expect(widgets.rawGet("calendar")).toBe(before.calendar);
    expect(widgets.rawGet("clock")).toBe(before.clock);
    expect(widgets.rawGet("version")).toBe(before.version);
    expect(env.get("Kit")).toBe(mine);
    await expect(registry.ensureLoaded(REF, sf)).rejects.toThrow(
      /^Could not load lazy script Library\/X@12: /,
    );

    // A new environment with its own registry is unaffected
    const fresh = setup();
    fresh.registry.install(fresh.block);
    await fresh.run("a = widgets.calendar(1)");
    expect(fresh.global("a")).toBe("calendar 1");
  });

  test("placeholders captured before a load keep working once the registry is retired", async () => {
    const { registry, block, run, env, sf } = setup();
    registry.install(block);
    // As `local kit = Kit` in a script that ran before the block loaded
    const kit = env.get("Kit") as LuaTable;
    const calendar = (env.get("widgets") as LuaTable).rawGet("calendar");
    await run("a = widgets.calendar(1)");
    registry.retire();
    await expect(registry.ensureLoaded(REF, sf)).resolves.toBeUndefined();
    expect(await luaCall(calendar, [2], {}, sf)).toBe("calendar 2");
    // Settled: the table placeholder forwards synchronously now
    expect(luaGet(kit, "cells", null, sf)).toBe(42);
    expect(luaLen(kit, sf)).toBe(2);
    expect(luaSet(kit, "x", 5, sf)).toBeUndefined();
    expect((env.get("Kit") as LuaTable).rawGet("x")).toBe(5);
    expect(luaGet(kit, "x", null, sf)).toBe(5);
    env.set("captured", kit);
    await run("n = 0; for k in pairs(captured) do n = n + 1 end");
    expect(env.get("n")).toBe(4);
  });

  test("install places nothing when a namespace path is blocked", async () => {
    const { registry, block, env, sf } = setup();
    env.set("widgets", "not a table");
    expect(registry.install(block)).toBe(false);
    expect(env.get("widgets")).toBe("not a table");
    expect(env.get("Kit")).toBe(null);
    await expect(registry.ensureLoaded(REF, sf)).rejects.toThrow(
      /it is not installed/,
    );
  });

  test("install creates a missing namespace as an empty table", () => {
    const { registry, block, env } = setup();
    expect(env.get("widgets")).toBe(null);
    expect(registry.install(block)).toBe(true);
    const widgets = env.get("widgets") as LuaTable;
    expect(widgets).toBeInstanceOf(LuaTable);
    expect(registry.isPlaceholderOf(widgets.rawGet("calendar"), REF)).toBe(
      true,
    );
  });

  test("a later install of the same name replaces the earlier placeholder", async () => {
    const { registry, block, run, global, env } = setup();
    registry.install(block);
    let otherRuns = 0;
    const other: LazyBlock = {
      ref: "Library/Y@1",
      defines: {
        namespaces: [["widgets"]],
        uses: [],
        names: [{ path: ["widgets", "calendar"], kind: "function" }],
      },
      load: async () => (sf) => {
        otherRuns++;
        store(
          env.get("widgets") as LuaTable,
          "calendar",
          new LuaBuiltinFunction(() => "other"),
          sf,
        );
        return Promise.resolve();
      },
    };
    registry.install(other);
    await run("widgets.clock(); r = widgets.calendar()");
    expect(global("r")).toBe("other");
    expect(otherRuns).toBe(1);
  });

  test("loading a block preloads the blocks it uses, and theirs, once each; their loads run what was preloaded", async () => {
    const env = luaBuildStandardEnv();
    const registry = new LazyRegistry(env);
    const sf = LuaStackFrame.createWithGlobalEnv(env);
    const loads: string[] = [];
    const block = (
      ref: string,
      fn: string,
      uses: string[][],
      body: () => Promise<void> | void,
    ): LazyBlock => ({
      ref,
      defines: {
        names: [{ path: ["kit", fn], kind: "function" }],
        namespaces: [["kit"]],
        uses,
      },
      load: async () => {
        loads.push(ref);
        return async (runSf) => {
          await body();
          store(
            env.get("kit") as LuaTable,
            fn,
            new LuaBuiltinFunction(() => fn),
            runSf,
          );
        };
      },
    });
    registry.install(
      block(
        "A",
        "a",
        [
          ["kit", "b", "x"],
          ["string", "upper"],
        ],
        () => {},
      ),
    );
    registry.install(block("B", "b", [["kit", "c"]], () => {}));
    registry.install(block("C", "c", [["kit", "a"]], () => {}));
    registry.install(block("D", "d", [], () => {}));
    await evalStatement(parseBlock("kit.a()", { ref: "Test@0" }), env, sf);
    expect(loads.sort()).toEqual(["A", "B", "C"]);
    await evalStatement(
      parseBlock("kit.b(); kit.c()", { ref: "Test@0" }),
      env,
      sf,
    );
    expect(loads.sort()).toEqual(["A", "B", "C"]);
  });

  describe("two blocks defining the same name", () => {
    /** Blocks A (defining `a` and `dup`) and B (defining `dup`), B installed last */
    function twoBlocks(
      runA: (sf: LuaStackFrame) => Promise<void>,
      runB: () => Promise<void>,
    ) {
      const env = luaBuildStandardEnv();
      const registry = new LazyRegistry(env);
      const sf = LuaStackFrame.createWithGlobalEnv(env);
      registry.install({
        ref: "A",
        defines: {
          namespaces: [],
          uses: [],
          names: [
            { path: ["a"], kind: "function" },
            { path: ["dup"], kind: "function" },
          ],
        },
        load: async () => runA,
      });
      registry.install({
        ref: "B",
        defines: {
          namespaces: [],
          uses: [],
          names: [{ path: ["dup"], kind: "function" }],
        },
        load: async () => runB,
      });
      const call = (name: string, callSf = sf) =>
        luaCall(env.get(name), [], {}, callSf);
      return { env, call };
    }
    const fn = (v: string) => new LuaBuiltinFunction(() => v);
    const tick = () => new Promise((r) => setTimeout(r, 1));

    test("A loading B from its top level keeps B's definition", async () => {
      const { env, call } = twoBlocks(
        async (runSf) => {
          await call("dup", runSf); // loads B
          void env.set("dup", fn("fromA"));
          void env.set("a", fn("a"));
        },
        async () => void env.set("dup", fn("fromB")),
      );
      await call("a");
      expect(await call("dup")).toBe("fromB");
    });

    test("A and B loading at once keep B's definition", async () => {
      const { env, call } = twoBlocks(
        async () => {
          await tick();
          void env.set("dup", fn("fromA"));
          void env.set("a", fn("a"));
          await tick();
          await tick();
        },
        async () => {
          await tick();
          void env.set("dup", fn("fromB"));
        },
      );
      await Promise.all([call("a"), call("dup")]);
      expect(await call("dup")).toBe("fromB");
    });
  });

  test("a name set while the block's code is fetched overrides it", async () => {
    let fetched!: () => void;
    const fetching = new Promise<void>((r) => (fetched = r));
    const { registry, block, run, env } = setup();
    registry.install({
      ...block,
      load: async () => {
        const runChunk = await block.load();
        await fetching;
        return runChunk;
      },
    });
    const loading = run("widgets.clock()");
    const mine = new LuaTable();
    env.set("Kit", mine);
    fetched();
    await loading;
    expect(env.get("Kit")).toBe(mine);
  });
});
