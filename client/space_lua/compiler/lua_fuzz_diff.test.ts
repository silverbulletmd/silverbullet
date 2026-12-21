// Differential fuzzing against reference Lua 5.4: seeded random programs
// (lua_gen.ts) over the subset where Space Lua means to agree with Lua 5.4
// (int/float arithmetic, strings, tables, control flow, closures, varargs,
// goto, metatables) run in Lua 5.4, in Space Lua, and in Space Lua in async
// shadow mode (async_shadow.ts). All three must print the same output.
// A mismatch is shrunk to a small program and reported with its seed.
//
// Local only: skipped when no lua5.4 is installed (see ref_lua.ts).
//
//   LUA_FUZZ_SEED=1 LUA_FUZZ_COUNT=5000 npx vitest run client/space_lua/compiler/lua_fuzz_diff.test.ts
import { afterEach, expect, test, vi } from "vitest";
import { parseBlock } from "../parse.ts";
import { isPromise } from "../rp.ts";
import {
  LuaBuiltinFunction,
  LuaEnv,
  LuaNativeJSFunction,
  LuaStackFrame,
} from "../runtime.ts";
import { luaBuildStandardEnv } from "../stdlib.ts";
import { shrink } from "../compiler_tests/shrink.ts";
import { setAsyncShadow } from "../compiler_tests/async_shadow.ts";
import { evalStatement } from "./compile.ts";
import {
  generateProgram,
  PRELUDE,
  printProgram,
  type Prog,
} from "../compiler_tests/lua_gen.ts";
import {
  findLua54,
  type LuaRun,
  runRefLua,
  runSpaceLua,
  unsupportedUse,
} from "../compiler_tests/ref_lua.ts";

vi.mock("./rt.ts", async (importOriginal) => {
  const { shadowRt } = await import("../compiler_tests/async_shadow.ts");
  return shadowRt(await importOriginal<typeof import("./rt.ts")>());
});

const FIRST_SEED = Number(process.env.LUA_FUZZ_SEED ?? 1);
const COUNT = Number(process.env.LUA_FUZZ_COUNT ?? 500);
/** Mismatches beyond this many are counted but not shrunk */
const MAX_SHRUNK = 3;

const nativeClasses = { LuaBuiltinFunction, LuaNativeJSFunction };
afterEach(() => setAsyncShadow(false, nativeClasses));

/** Output plus whether it ended in an error; NaN's sign is the platform's printf */
function render(run: LuaRun): string {
  return (
    run.out.join("\n").replace(/-nan/g, "nan") + (run.error ? "\n<error>" : "")
  );
}

async function runSpace(src: string, async: boolean): Promise<string> {
  setAsyncShadow(async, nativeClasses);
  try {
    return render(await runSpaceLua(src));
  } finally {
    setAsyncShadow(false, nativeClasses);
  }
}

type Mismatch = { mode: "sync" | "async"; ref: string; got: string };

async function compare(p: Prog): Promise<Mismatch | null> {
  const src = printProgram(p);
  // The generator stays within what Space Lua supports
  expect(unsupportedUse(src)).toBeUndefined();
  const ref = render(runRefLua(src));
  for (const mode of ["sync", "async"] as const) {
    const got = await runSpace(src, mode === "async");
    if (got !== ref) return { mode, ref, got };
  }
  return null;
}

function firstDifference(m: Mismatch): string {
  const a = m.ref.split("\n");
  const b = m.got.split("\n");
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return `line ${i + 1}: Lua 5.4 printed ${JSON.stringify(a[i])}, Space Lua (${m.mode}) ${JSON.stringify(b[i])}`;
}

test("async shadow mode is active here", async () => {
  setAsyncShadow(true, nativeClasses);
  const chunk = parseBlock("local t = { tostring(1) }", {});
  const env = new LuaEnv(luaBuildStandardEnv());
  const r = evalStatement(
    chunk,
    env,
    LuaStackFrame.createWithGlobalEnv(env, chunk.ctx),
  );
  expect(isPromise(r)).toBe(true);
  await r;
});

test.skipIf(!findLua54())(
  `random programs agree with Lua 5.4, seeds ${FIRST_SEED}..${FIRST_SEED + COUNT - 1}`,
  async () => {
    const reports: string[] = [];
    let mismatches = 0;
    for (let seed = FIRST_SEED; seed < FIRST_SEED + COUNT; seed++) {
      const p = generateProgram(seed);
      const m = await compare(p);
      if (!m) continue;
      mismatches++;
      if (mismatches > MAX_SHRUNK) continue;
      const small = await shrink(
        p,
        async (q) => (await compare(q))?.mode === m.mode,
      );
      const sm = (await compare(small)) ?? m;
      reports.push(
        `seed ${seed}: ${firstDifference(sm)}\n` +
          // The prelude (P, S, TS, ...) is in lua_gen.ts
          printProgram(small).slice(PRELUDE.length),
      );
    }
    expect(
      mismatches,
      `${mismatches} of ${COUNT} programs differ from Lua 5.4` +
        ` (rerun one with LUA_FUZZ_SEED=<seed> LUA_FUZZ_COUNT=1)\n\n` +
        reports.join("\n\n"),
    ).toBe(0);
  },
  600_000,
);
