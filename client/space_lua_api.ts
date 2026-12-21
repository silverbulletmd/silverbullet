import { isWidgetValue, WIDGET_AS_TEXT_MESSAGE } from "./space_lua/fragment.ts";
import { luaBuildStandardEnv } from "./space_lua/stdlib.ts";
import {
  LuaBuiltinFunction,
  LuaEnv,
  LuaNativeJSFunction,
  type LuaRuntimeError,
  LuaStackFrame,
  LuaTable,
} from "./space_lua/runtime.ts";
import { EMPTY_SYSCALL_CTX, type System } from "./plugos/system.ts";
import { resolveASTReference } from "./space_lua.ts";
import { CONFIG_UNSET } from "./config.ts";

export function buildLuaEnv(system: System<any>) {
  const env = new LuaEnv(luaBuildStandardEnv());

  exposeSyscalls(env, system);

  return env;
}

/**
 * Exposes all registered syscalls to Lua, automatically converting Lua arguments to JS values
 * If a syscall is prefixed with `lua:` it exposes the syscall as a native Lua function, skipping the argument conversion0
 */
export function exposeSyscalls(env: LuaEnv, system: System<any>) {
  const nativeFs = new LuaStackFrame(env, null);
  for (const [syscallName, syscall] of system.registeredSyscalls) {
    const isLuaNativeSyscall = syscallName.startsWith("lua:");
    let cleanSyscallName = syscallName;
    if (isLuaNativeSyscall) {
      cleanSyscallName = syscallName.slice("lua:".length);
    }
    const [ns, fn] = cleanSyscallName.split(".");
    if (!env.has(ns)) {
      env.set(ns, new LuaTable(), nativeFs);
    }
    const {
      callback: _callback,
      requiredPermissions: _requiredPermissions,
      dependsOn,
      ...metadata
    } = syscall;
    const definition = {
      kind: "syscall" as const,
      name: cleanSyscallName,
      ...metadata,
    };
    const stringParams = ((metadata as any).parameters ?? [])
      .map((p: { type?: string }, idx: number) =>
        p.type === "string" ? idx : -1,
      )
      .filter((idx: number) => idx >= 0);
    const checkWidgetArg = (v: unknown) => {
      if (isWidgetValue(v)) {
        throw new Error(WIDGET_AS_TEXT_MESSAGE);
      }
    };
    const luaFn = isLuaNativeSyscall
      ? (() => {
          let reg = syscall;
          let ver = system.syscallVersion;
          const refresh = () => {
            if (system.syscallVersion !== ver) {
              const current = system.registeredSyscalls.get(syscallName);
              if (!current) {
                throw new Error(`Unregistered syscall ${syscallName}`);
              }
              reg = current;
              ver = system.syscallVersion;
            }
            return reg;
          };
          return new LuaBuiltinFunction({
            callback: function (sf, a0, a1, a2) {
              const current = refresh();
              const ctx = { sf };
              switch (arguments.length) {
                case 1:
                  return current.callback(ctx);
                case 2:
                  return current.callback(ctx, a0);
                case 3:
                  return current.callback(ctx, a0, a1);
                case 4:
                  return current.callback(ctx, a0, a1, a2);
                default: {
                  const args = new Array(arguments.length - 1);
                  for (let i = 1; i < arguments.length; i++) {
                    args[i - 1] = arguments[i];
                  }
                  return current.callback(ctx, ...args);
                }
              }
            },
            ...definition,
          });
        })()
      : new LuaNativeJSFunction({
          callback: (...args) => {
            for (const idx of stringParams) {
              checkWidgetArg(args[idx]);
            }
            return system.localSyscallSync(syscallName, args);
          },
          syscall: {
            system,
            name: syscallName,
            cleanName: cleanSyscallName,
            reg: syscall,
            ver: system.syscallVersion,
            stringParams,
            ctx: EMPTY_SYSCALL_CTX,
            checkWidgetArg,
          },
          observe: dependsOn
            ? (sf, args) => {
                const track = sf.threadState.track;
                if (!track) return;
                try {
                  for (const event of dependsOn(...args)) track(event);
                } catch (e) {
                  console.error(`dependsOn of ${cleanSyscallName} failed`, e);
                }
              }
            : undefined,
          ...definition,
        });
    env.get(ns, nativeFs).set(fn, luaFn, nativeFs);
  }
  // Constants that live alongside syscalls in their namespace
  if (env.has("config")) {
    env.get("config", nativeFs).set("unset", CONFIG_UNSET, nativeFs);
  }
}

export async function buildThreadLocalEnv(
  system: System<any>,
  globalEnv: LuaEnv,
) {
  const tl = new LuaEnv();
  if (system.registeredSyscalls.has("editor.getCurrentPageMeta")) {
    const currentPageMeta = await system.localSyscall(
      "editor.getCurrentPageMeta",
      [],
    );
    if (currentPageMeta) {
      tl.setLocal("currentPage", currentPageMeta);
    } else {
      tl.setLocal("currentPage", {
        name: await system.localSyscall("editor.getCurrentPage", []),
      });
    }
  }
  tl.setLocal("_GLOBAL", globalEnv);
  return tl;
}

export async function handleLuaError(e: LuaRuntimeError, system: System<any>) {
  console.error("Lua eval exception", e.message, e.sf?.astCtx);
  if (e.sf?.astCtx?.ref) {
    await system.localSyscall("editor.flashNotification", [
      `Lua error: ${e.message}`,
      "error",
    ]);

    const ref = resolveASTReference(e.sf.astCtx);
    if (!ref) return;

    await system.localSyscall("editor.flashNotification", [
      `Navigating to the place in the code where this error occurred in ${ref.path}`,
      "info",
    ]);
    await system.localSyscall("editor.navigate", [ref]);
  }
}
