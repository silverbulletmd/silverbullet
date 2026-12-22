import { parseBlock } from "../../parse.ts";
import { LuaBuiltinFunction, LuaEnv, LuaStackFrame } from "../../runtime.ts";
import { luaBuildStandardEnv } from "../../stdlib.ts";
import { evalStatement } from "../../compiler/compile.ts";
import { programs } from "./bench_programs.ts";

const stdEnv = luaBuildStandardEnv();
stdEnv.setLocal(
  "asyncEcho",
  new LuaBuiltinFunction((_sf, v) => Promise.resolve(v)),
);
const parsed = new Map<string, any>();
const parse = (src: string) => {
  let b = parsed.get(src);
  if (!b) parsed.set(src, (b = parseBlock(src, {})));
  return b;
};

async function run(src: string) {
  const block = parse(src);
  const env = new LuaEnv(stdEnv);
  await evalStatement(block, env, LuaStackFrame.createWithGlobalEnv(env));
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[s.length >> 1];
};

// Plain-JS calibration: shows whether the JIT is on.
function calib() {
  let s = 0;
  for (let i = 0; i < 5e6; i++) s = (s + i * 3) % 1000003;
  return s;
}

(globalThis as any).runBench = async (reps = 9, only?: string) => {
  const out: any[] = [];
  calib();
  const t = performance.now();
  calib();
  calib();
  calib();
  out.push({
    name: "JS calibration loop 5M",
    interp: (performance.now() - t) / 3,
    comp: null,
  });
  for (const [name, src] of Object.entries(programs)) {
    if (only && !name.includes(only)) continue;
    const res: any = { name };
    // Compiled only; for interpreter numbers, run this probe on main
    for (const mode of ["comp"]) {
      await run(src);
      await run(src); // warm
      const ts: number[] = [];
      for (let i = 0; i < reps; i++) {
        let n = 0;
        const t0 = performance.now();
        let el = 0;
        do {
          await run(src);
          n++;
          el = performance.now() - t0;
        } while (el < 150 || n < 2);
        ts.push(el / n);
      }
      res[mode] = median(ts);
    }
    out.push(res);
  }
  return out;
};
(globalThis as any).benchReady = true;
