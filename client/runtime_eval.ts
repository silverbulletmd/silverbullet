import { evalStatement } from "./space_lua/compiler/compile.ts";
import { parseBlock as parseLua } from "./space_lua/parse.ts";
import { LuaEnv, LuaStackFrame } from "./space_lua/runtime.ts";
import { toRuntimeJSON } from "./space_lua/runtime_json.ts";

export type RuntimeEvalOptions = {
  /**
   * Keep undeclared-global assignments inside this call (the default), so
   * one caller cannot leave globals behind for the next one in a shared env.
   * A client that serves a single person can turn this off, so a call's
   * globals reach the space env as they would from that person's editor.
   */
  isolateGlobals?: boolean;
};

/**
 * Evaluates a Runtime API Lua script against the space's Lua env and returns
 * the JSON-ready value of its first return value.
 */
export async function evalRuntimeLua(
  code: string,
  spaceLuaEnv: LuaEnv,
  { isolateGlobals = true }: RuntimeEvalOptions = {},
): Promise<unknown> {
  const ast = parseLua(code);
  const scriptEnv = new LuaEnv(spaceLuaEnv, { boundary: isolateGlobals });
  const tl = new LuaEnv();
  tl.setLocal("_GLOBAL", spaceLuaEnv);
  const sf = new LuaStackFrame(tl, ast.ctx);
  const result = await evalStatement(ast, scriptEnv, sf);
  const returnValue =
    result &&
    typeof result === "object" &&
    "ctrl" in result &&
    result.ctrl === "return" &&
    Array.isArray(result.values)
      ? result.values[0]
      : result;
  return toRuntimeJSON(returnValue, { env: scriptEnv, sf });
}

export function evalRuntimeLuaExpression(
  expr: string,
  spaceLuaEnv: LuaEnv,
  options?: RuntimeEvalOptions,
): Promise<unknown> {
  return evalRuntimeLua(`return ${expr}`, spaceLuaEnv, options);
}
