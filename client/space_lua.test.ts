import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ClientSystem } from "./client_system.ts";
import { System } from "./plugos/system.ts";
import type { LuaFunctionCallStatement } from "./space_lua/ast.ts";
import {
  type ChunkEntry,
  compileChunkEntry,
  entryId,
  evalChunkEntry,
} from "./space_lua/compiler/chunk_entry.ts";
import { evalExpression } from "./space_lua/compiler/compile.ts";
import * as rt from "./space_lua/compiler/rt.ts";
import { parseBlock } from "./space_lua/parse.ts";
import { quarantine } from "./space_lua/quarantine.ts";
import {
  LuaBuiltinFunction,
  LuaEnv,
  LuaRuntimeError,
  LuaStackFrame,
  luaValueToJS,
} from "./space_lua/runtime.ts";
import { luaSourceFor } from "./space_lua/source_registry.ts";
import {
  luaDefinitionRef,
  SpaceLuaEnvironment,
  shipsWithBuild,
} from "./space_lua.ts";
import type { ToolBlock } from "./tooling.ts";

vi.mock("./sandbox/widget_sandbox_iframe.ts", () => ({}));
// A script whose ref names `SourceThrows` fails to build its upload source
vi.mock("./space_lua/compiler/chunk_entry.ts", async (importOriginal) => {
  const original =
    await importOriginal<
      typeof import("./space_lua/compiler/chunk_entry.ts")
    >();
  return {
    ...original,
    compileChunkEntry: (
      block: Parameters<typeof original.compileChunkEntry>[0],
      code: string,
    ) => {
      const compiled = original.compileChunkEntry(block, code);
      return block.ctx.ref?.includes("SourceThrows")
        ? {
            ...compiled,
            source: () => {
              throw new Error("no source");
            },
          }
        : compiled;
    },
  };
});

function block(ref: string, code: string, priority = 0): ToolBlock {
  const [page, pos] = ref.split("@");
  return {
    ref,
    page,
    pos: Number(pos),
    code,
    priority,
    boot: false,
    lazy: false,
  };
}

test("reload runs blocks in the given order, past a failing one", async () => {
  vi.stubGlobal("localStorage", {
    getItem: () => null,
    setItem: () => {},
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  const env = new SpaceLuaEnvironment(new System());

  await env.reload([
    block("B1@0", "order = 'b1'; nil_value.y = 2"),
    block("B2@0", "order = order .. ',b2'"),
  ]);

  expect(env.env.get("order")).toBe("b1,b2");
  expect(env.lastLoad!.scripts.map((s) => [s.ref, s.status])).toEqual([
    ["B1@0", "failed"],
    ["B2@0", "loaded"],
  ]);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test("Lua definition references survive conversion to JavaScript", () => {
  const block = parseBlock("_(function() return 1 end)", {
    ref: "Test/Page@10",
  });
  const expression = (block.statements[0] as LuaFunctionCallStatement).call
    .args[0];
  const fn = evalExpression(
    expression,
    new LuaEnv(),
    new LuaStackFrame(new LuaEnv(), expression.ctx),
  );
  const expected = {
    path: "Test/Page.md",
    details: { type: "position", pos: 33 },
  };
  expect(luaDefinitionRef(fn)).toEqual(expected);
  expect(luaDefinitionRef(luaValueToJS(fn, LuaStackFrame.lostFrame))).toEqual(
    expected,
  );
});

test("Builtins and ordinary JavaScript functions have no Lua definition", () => {
  const builtin = new LuaBuiltinFunction({ callback: () => 1 });
  expect(luaDefinitionRef(builtin)).toBeNull();
  expect(
    luaDefinitionRef(luaValueToJS(builtin, LuaStackFrame.lostFrame)),
  ).toBeNull();
  expect(luaDefinitionRef(() => 1)).toBeNull();
});

test("reload records each script's outcome in load order", async () => {
  const scripts = [
    block("Alpha@0", "x = 1", 10),
    block("Beta@5", "nil_value.y = 2"),
    block("Gamma@9", "y = x + 1"),
    block("Delta@20", "while true do end"),
  ];
  const memory = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => memory.get(k) ?? null,
    setItem: (k: string, v: string) => memory.set(k, v),
  });
  quarantine("Delta@20", "while true do end");
  const env = new SpaceLuaEnvironment(new System());
  const loads: unknown[] = [];
  env.onLoad((load) => loads.push(load));
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});

  await env.reload(scripts);

  const load = env.lastLoad!;
  expect(loads).toEqual([load]);
  expect(load.scripts.map((s) => [s.ref, s.priority, s.status])).toEqual([
    ["Alpha@0", 10, "loaded"],
    ["Beta@5", 0, "failed"],
    ["Gamma@9", 0, "loaded"],
    ["Delta@20", 0, "quarantined"],
  ]);
  const failed = load.scripts[1];
  expect(failed.status === "failed" && failed.error).toBeInstanceOf(
    LuaRuntimeError,
  );
  expect(env.sourceFor("Gamma@9")).toBe("y = x + 1");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test("while scripts reload, the previous environment stays in use until all have run", async () => {
  const memory = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => memory.get(k) ?? null,
    setItem: (k: string, v: string) => memory.set(k, v),
  });
  const sle = new SpaceLuaEnvironment(new System());
  vi.spyOn(console, "log").mockImplementation(() => {});
  await sle.reload([block("Defs@0", "late = 1")]);
  expect(sle.env.get("late")).toBe(1);

  // A failing script logs mid-reload: look at what a render would see then
  const seen: unknown[] = [];
  vi.spyOn(console, "error").mockImplementation(() => {
    seen.push(sle.env.get("late"));
  });
  await sle.reload([
    block("Broken@0", "nil_value.y = 2", 10),
    block("Defs@0", "late = 2"),
  ]);
  expect(seen).toEqual([1]);
  expect(sle.env.get("late")).toBe(2);
});

describe("compiled bundles", () => {
  const memory = new Map<string, string>();
  beforeEach(() => {
    memory.clear();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => memory.get(k) ?? null,
      setItem: (k: string, v: string) => memory.set(k, v),
    });
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const bundlesOf = (chunks: Record<string, ChunkEntry>) => async () => ({
    get: (id: string) => chunks[id],
    lazyInfo: () => undefined,
    loadLazy: async () => undefined,
    keepOffline: async () => {},
  });

  test("bundle hit skips parsing", async () => {
    // The bundled entry differs from the code: running it shows no compile
    const code = "where = 'compiled'";
    const bundled = evalChunkEntry(
      compileChunkEntry(
        parseBlock("where = 'bundle'", { ref: "Library/Hit@0" }),
        "where = 'bundle'",
      ).source()!,
    );
    const upload = vi.fn(async () => undefined);
    const env = new SpaceLuaEnvironment(
      new System(),
      undefined,
      bundlesOf({ [entryId("Library/Hit", code)]: bundled }),
      upload,
    );
    await env.reload([block("Library/Hit@7", code)]);
    await env.uploading;

    expect(env.env.get("where")).toBe("bundle");
    expect(luaSourceFor("Library/Hit@7")).toBe(code);
    expect(upload).not.toHaveBeenCalled();
  });

  test("miss compiles and uploads once", async () => {
    const upload = vi.fn(async () => undefined);
    const env = new SpaceLuaEnvironment(
      new System(),
      undefined,
      bundlesOf({}),
      upload,
    );
    const scripts = [
      block("Library/A@0", "a = 1"),
      block("Library/B@3", "b = a + 1"),
    ];
    await env.reload(scripts);
    await env.uploading;
    expect(env.env.get("b")).toBe(2);
    expect(upload).toHaveBeenCalledTimes(1);
    const entries = (upload.mock.calls[0] as any)[0];
    expect(entries.map((e: any) => [e.page, e.code])).toEqual([
      ["Library/A", "a = 1"],
      ["Library/B", "b = a + 1"],
    ]);
    // The uploaded source is the entry for that code
    const loaded = evalChunkEntry(entries[1].source)(
      rt,
      "Library/B@3",
      "b = a + 1",
    );
    expect(loaded.ctx.ref).toBe("Library/B@3");

    await env.reload(scripts);
    await env.uploading;
    expect(env.env.get("b")).toBe(2);
    expect(upload).toHaveBeenCalledTimes(1);
  });

  test("a miss on a page that ships with the build is not uploaded", async () => {
    const upload = vi.fn(async () => undefined);
    const env = new SpaceLuaEnvironment(
      new System(),
      undefined,
      bundlesOf({}),
      upload,
    );
    await env.reload([
      block("Library/Std@0", "s0 = 1"),
      block("Library/Std/APIs/Thing@0", "s1 = 1"),
      block("Library/Repository/Foo@0", "s2 = 1"),
      block("Library/Mine@0", "m = 1"),
    ]);
    await env.uploading;
    expect(env.env.get("s1")).toBe(1);
    expect(upload).toHaveBeenCalledTimes(1);
    const entries = (upload.mock.calls[0] as any)[0];
    expect(entries.map((e: any) => e.page)).toEqual(["Library/Mine"]);
    expect(shipsWithBuild("Library/Stdlib")).toBe(false);
  });

  test("refused id is not uploaded again in the session", async () => {
    const code = "c = 1";
    const id = entryId("Library/C", code);
    const upload = vi.fn(async () => ({
      accepted: [],
      refused: [{ id, reason: "nope" }],
    }));
    const env = new SpaceLuaEnvironment(
      new System(),
      undefined,
      bundlesOf({}),
      upload,
    );
    await env.reload([block("Library/C@0", code)]);
    await env.uploading;
    expect(upload).toHaveBeenCalledTimes(1);
    // Dropped from the session, then back: compiled again, not uploaded again
    await env.reload([]);
    await env.reload([block("Library/C@0", code)]);
    await env.uploading;
    expect(env.env.get("c")).toBe(1);
    expect(upload).toHaveBeenCalledTimes(1);
  });

  test("an entry whose source throws is skipped, the rest upload", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const upload = vi.fn(async () => undefined);
    const env = new SpaceLuaEnvironment(
      new System(),
      undefined,
      bundlesOf({}),
      upload,
    );
    const scripts = [
      block("Library/SourceThrows@0", "t = 1"),
      block("Library/Fine@0", "f = 1"),
    ];
    await env.reload(scripts);
    await env.uploading;
    expect(upload).toHaveBeenCalledTimes(1);
    const entries = (upload.mock.calls[0] as any)[0];
    expect(entries.map((e: any) => e.page)).toEqual(["Library/Fine"]);
    expect(warn).toHaveBeenCalled();
    // Remembered: not tried again this session
    await env.reload([]);
    await env.reload(scripts);
    await env.uploading;
    expect(upload).toHaveBeenCalledTimes(1);
  });

  test("an error while boot is loading scripts is detailed", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const code = "local t = {}\nlocal y = t.x.z";
    const bundled = evalChunkEntry(
      compileChunkEntry(
        parseBlock(code, { ref: "Library/Err@0" }),
        code,
      ).source()!,
    );
    const env = new SpaceLuaEnvironment(
      new System(),
      undefined,
      bundlesOf({ [entryId("Library/Err", code)]: bundled }),
    );
    await env.reload([block("Library/Err@4", code)]);
    const logged = error.mock.calls.map((c) => String(c[0])).join("\n");
    expect(logged).toContain(
      "Error evaluating script: attempt to index a nil value (field 'x')",
    );
    expect(warn).not.toHaveBeenCalled();
  });

  test("a failing bundle load falls back to compiling", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const env = new SpaceLuaEnvironment(new System(), undefined, async () => {
      throw new Error("boom");
    });
    await env.reload([block("Library/D@0", "d = 4")]);
    expect(env.env.get("d")).toBe(4);
  });

  test("disableSpaceLua imports no bundle", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    const bundles = vi.fn(bundlesOf({}));
    const fetchTooling = vi.fn(async () => undefined);
    const clientSystem = {
      client: { bootConfig: { disableSpaceLua: true }, fetchTooling },
      spaceLuaEnv: new SpaceLuaEnvironment(new System(), undefined, bundles),
    };
    await (ClientSystem.prototype as any).loadLuaScriptsImpl.call(
      clientSystem,
      { scripts: [block("Library/E@0", "e = 5")] },
    );
    expect(bundles).not.toHaveBeenCalled();
    expect(fetchTooling).not.toHaveBeenCalled();
  });
});
