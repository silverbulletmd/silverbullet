import { appendFileSync } from "node:fs";
import { afterAll } from "vitest";

// SB_LUA_COMPILE_STATS=<file>: append the compiler's counters, one JSON line
// per test file (sum them for the whole suite). The compiler modules load only
// then: rt.ts reaches parse.ts and so CodeMirror, which would read the
// platform before a test file's vi.hoisted navigator stub
// (editor_state.test.ts), and a setup file that imports rt.ts would keep
// vi.mock("../compiler/rt.ts") in async_shadow.test.ts from taking effect.
if (process.env.SB_LUA_COMPILE_STATS) {
  const { compilerStats } = await import("../compiler/compile.ts");
  const { runtimeStats } = await import("../compiler/rt.ts");
  afterAll(() => {
    appendFileSync(
      process.env.SB_LUA_COMPILE_STATS!,
      `${JSON.stringify({ ...compilerStats, ...runtimeStats })}\n`,
    );
  });
}
