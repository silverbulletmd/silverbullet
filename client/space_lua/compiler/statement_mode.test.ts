// Statement mode (boot config, console input): each top-level statement runs
// on its own, and its `local`s live in the env, so later statements see them.
import { expect, test } from "vitest";
import { parseBlock } from "../parse.ts";
import { LuaEnv, LuaStackFrame } from "../runtime.ts";
import { luaBuildStandardEnv } from "../stdlib.ts";
import { evalStatement } from "./compile.ts";

/** Runs each line's statements one at a time in one env; returns what each printed or raised */
async function runStatements(lines: string[]): Promise<string[]> {
  const env = new LuaEnv(luaBuildStandardEnv());
  const out: string[] = [];
  env.set("out", (...args: unknown[]) => {
    out.push(args.map(String).join(" "));
  });
  for (const line of lines) {
    const chunk = parseBlock(line, {});
    const sf = LuaStackFrame.createWithGlobalEnv(env, chunk.ctx);
    try {
      for (const s of chunk.statements) await evalStatement(s, env, sf);
    } catch (e: any) {
      out.push(`error: ${e.message}`);
    }
  }
  return out;
}

test("a top-level local function sees itself and later statements see it", async () => {
  expect(
    await runStatements([
      "local function f(n) if n == 0 then return 0 end return n + f(n - 1) end",
      "out(f(3))",
    ]),
  ).toEqual(["6"]);
});

test("a top-level const local stays const in later statements", async () => {
  expect(
    await runStatements([
      "local c <const> = 5",
      "out(c)",
      "c = 6",
      "out(c)",
      "local g = function() return c end",
      "out(g())",
    ]),
  ).toEqual(["5", "error: attempt to assign to const variable 'c'", "5", "5"]);
});

test("top-level locals without values are nil, also when attributed", async () => {
  expect(
    await runStatements(["local a, b <const> = 1", "local u", "out(a, b, u)"]),
  ).toEqual(["1 null null"]);
});
