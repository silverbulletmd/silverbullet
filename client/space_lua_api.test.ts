import { expect, test } from "vitest";
import { Config } from "./config.ts";
import { configSyscalls } from "./plugos/syscalls/config.ts";
import { System } from "./plugos/system.ts";
import { evalExpression } from "./space_lua/compiler/compile.ts";
import { WIDGET_AS_TEXT_MESSAGE } from "./space_lua/fragment.ts";
import { parseExpressionString } from "./space_lua/parse.ts";
import { renderThread } from "./space_lua/render_thread.ts";
import { isPromise } from "./space_lua/rp.ts";
import {
  type ILuaFunction,
  LuaEnv,
  LuaStackFrame,
  type LuaTable,
} from "./space_lua/runtime.ts";
import { luaBuildStandardEnv } from "./space_lua/stdlib.ts";
import { exposeSyscalls } from "./space_lua_api.ts";

test("documented syscalls retain metadata when exposed to Lua", async () => {
  const system = new System();
  system.registerSyscalls([], {
    "example.greet": {
      callback: (_ctx, name: string) => `Hello ${name}`,
      description: "Greets someone.",
      parameters: [{ name: "name", type: "string" }],
      returns: [{ type: "string" }],
      see: "API/example",
    },
  });

  const env = new LuaEnv(luaBuildStandardEnv());
  exposeSyscalls(env, system);
  const namespace = env.get("example") as LuaTable;
  const fn = namespace.get("greet") as ILuaFunction;
  expect(fn.info).toEqual({
    kind: "syscall",
    name: "example.greet",
    description: "Greets someone.",
    parameters: [{ name: "name", type: "string" }],
    returns: [{ type: "string" }],
    see: "API/example",
  });

  const sf = LuaStackFrame.createWithGlobalEnv(env);
  const spacelua = env.get("spacelua", sf) as LuaTable;
  const renderDocumentation = spacelua.get(
    "renderApiDocumentation",
    sf,
  ) as ILuaFunction;
  expect(await renderDocumentation.call(sf, "example")).toContain(
    "## example.greet",
  );
  expect(await renderDocumentation.call(sf)).toContain("## print");
  expect(renderDocumentation.info?.parameters?.[0]?.optional).toBe(true);
});

test("legacy syscall registrations get an API page reference", () => {
  const system = new System();
  system.registerSyscalls([], {
    "example.ping": () => "pong",
  });
  expect(system.registeredSyscalls.get("example.ping")?.see).toBe(
    "API/example",
  );
});

test("a syscall's dependsOn reaches the thread tracker; its info leaves it out", async () => {
  const system = new System<any>();
  system.registerSyscalls([], {
    "demo.read": {
      callback: (_ctx: any, name: string) => `read ${name}`,
      dependsOn: (name: string) => [`demo:${name}`],
      description: "Reads.",
    },
    "demo.broken": {
      callback: () => 1,
      dependsOn: () => {
        throw new Error("boom");
      },
    },
  });
  const env = new LuaEnv(luaBuildStandardEnv());
  exposeSyscalls(env, system);
  const seen: string[] = [];
  const { env: e, sf } = renderThread(env, null, {
    track: (ev) => seen.push(ev),
  });
  expect(
    await evalExpression(parseExpressionString('demo.read("x")'), e, sf),
  ).toBe("read x");
  expect(
    await evalExpression(parseExpressionString("demo.broken()"), e, sf),
  ).toBe(1);
  expect(seen).toEqual(["demo:x"]);
  const info = (env.get("demo") as any).get("read").info;
  expect(info.dependsOn).toBeUndefined();
});

test("config.unset removes fields merged from Lua", async () => {
  const config = new Config();
  const system = new System<any>();
  system.registerSyscalls([], configSyscalls(config));
  const env = new LuaEnv(luaBuildStandardEnv());
  exposeSyscalls(env, system);
  const sf = LuaStackFrame.createWithGlobalEnv(env);
  const run = (code: string) =>
    evalExpression(parseExpressionString(code), env, sf);

  await run(
    'config.merge({"commands", "Say hello"}, {key = "Ctrl-h", run = function() return "hi" end})',
  );
  await run('config.merge({"commands", "Say hello"}, {key = config.unset})');
  const def = config.get<any>(["commands", "Say hello"], null);
  expect(Object.keys(def)).toEqual(["run"]);
  expect(await def.run()).toBe("hi");
  expect(await run("config.unset == config.unset")).toBe(true);
});

test("synchronous syscalls return plain values without wrapping in a Promise", () => {
  const system = new System<any>();
  system.registerSyscalls([], {
    "sync.add": {
      callback: (_ctx, a: number, b: number) => a + b,
    },
    "lua:sync.frame": {
      callback: (ctx, x: number) => (ctx.sf ? x * 2 : -1),
    },
  });
  const env = new LuaEnv(luaBuildStandardEnv());
  exposeSyscalls(env, system);
  const sf = LuaStackFrame.createWithGlobalEnv(env);

  const r1 = evalExpression(parseExpressionString("sync.add(2, 3)"), env, sf);
  expect(isPromise(r1)).toBe(false);
  expect(r1).toBe(5);

  const r2 = evalExpression(parseExpressionString("sync.frame(7)"), env, sf);
  expect(isPromise(r2)).toBe(false);
  expect(r2).toBe(14);
});

test("re-registering a syscall after exposeSyscalls refreshes the cached handler", () => {
  const system = new System<any>();
  system.registerSyscalls([], {
    "swap.val": { callback: () => "v1" },
    "lua:swap.luaVal": { callback: () => "l1" },
  });
  const env = new LuaEnv(luaBuildStandardEnv());
  exposeSyscalls(env, system);
  const sf = LuaStackFrame.createWithGlobalEnv(env);

  expect(evalExpression(parseExpressionString("swap.val()"), env, sf)).toBe(
    "v1",
  );
  expect(evalExpression(parseExpressionString("swap.luaVal()"), env, sf)).toBe(
    "l1",
  );

  system.registerSyscalls([], {
    "swap.val": { callback: () => "v2" },
    "lua:swap.luaVal": { callback: () => "l2" },
  });
  expect(evalExpression(parseExpressionString("swap.val()"), env, sf)).toBe(
    "v2",
  );
  expect(evalExpression(parseExpressionString("swap.luaVal()"), env, sf)).toBe(
    "l2",
  );
});

test("string-typed syscall parameters still reject widget values on fast and slow paths", () => {
  const system = new System<any>();
  system.registerSyscalls([], {
    "str.one": {
      callback: (_ctx, s: string) => s,
      parameters: [{ name: "s", type: "string" }],
    },
    "str.five": {
      callback: (
        _ctx,
        _a: number,
        _b: number,
        _c: number,
        _d: number,
        s: string,
      ) => s,
      parameters: [
        { name: "a", type: "number" },
        { name: "b", type: "number" },
        { name: "c", type: "number" },
        { name: "d", type: "number" },
        { name: "s", type: "string" },
      ],
    },
  });
  const env = new LuaEnv(luaBuildStandardEnv());
  exposeSyscalls(env, system);
  const sf = LuaStackFrame.createWithGlobalEnv(env);

  expect(() =>
    evalExpression(
      parseExpressionString('str.one({ _isWidget = true, markdown = "x" })'),
      env,
      sf,
    ),
  ).toThrow(WIDGET_AS_TEXT_MESSAGE);

  expect(() =>
    evalExpression(
      parseExpressionString(
        'str.five(1, 2, 3, 4, { _isWidget = true, markdown = "x" })',
      ),
      env,
      sf,
    ),
  ).toThrow(WIDGET_AS_TEXT_MESSAGE);
});
