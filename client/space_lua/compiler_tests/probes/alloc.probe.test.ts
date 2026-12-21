import { constants, PerformanceObserver } from "node:perf_hooks";
import { getHeapStatistics } from "node:v8";
import { test } from "vitest";
import { parseBlock } from "../../parse.ts";
import { LuaBuiltinFunction, LuaEnv, LuaStackFrame } from "../../runtime.ts";
import { luaBuildStandardEnv } from "../../stdlib.ts";
import { evalStatement } from "../../compiler/compile.ts";
import { programs } from "./bench_programs.ts";

// Needs NODE_OPTIONS=--expose-gc; skipped otherwise.
test.skipIf(!(globalThis as any).gc)(
  "allocation probe",
  async () => {
    const gc = (globalThis as any).gc as () => void;
    const stdEnv = luaBuildStandardEnv();
    stdEnv.setLocal(
      "asyncEcho",
      new LuaBuiltinFunction((_sf, v) => Promise.resolve(v)),
    );
    const rows: string[] = [];
    for (const [name, src] of Object.entries(
      programs as Record<string, string>,
    )) {
      const block = parseBlock(src, {});
      const measure = async () => {
        const run = async () => {
          const env = new LuaEnv(stdEnv);
          const sf = LuaStackFrame.createWithGlobalEnv(env);
          await evalStatement(block, env, sf);
        };
        await run(); // warm + compile
        gc();
        let scavenges = 0;
        const obs = new PerformanceObserver((list) => {
          for (const e of list.getEntries()) {
            if ((e as any).detail?.kind === constants.NODE_PERFORMANCE_GC_MINOR)
              scavenges++;
          }
        });
        obs.observe({ entryTypes: ["gc"] });
        const before = getHeapStatistics().total_allocated_bytes;
        for (let r = 0; r < 10; r++) await run();
        const allocated = getHeapStatistics().total_allocated_bytes - before;
        await new Promise((r) => setTimeout(r, 50));
        obs.disconnect();
        return { scavenges, allocated };
      };
      const { scavenges, allocated } = await measure();
      const bytes = Number.isFinite(allocated)
        ? `, ${Math.round(allocated / 10)} bytes/run`
        : "";
      rows.push(
        `${name.padEnd(44)} young-gen GCs per 10 runs: ${String(scavenges).padStart(5)}${bytes}`,
      );
    }
    console.log(`\n${rows.join("\n")}`);
  },
  120000,
);
