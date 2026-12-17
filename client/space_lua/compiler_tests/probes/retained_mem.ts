// Heap retained by compiled Library chunks once the AST is no longer
// referenced from outside: what generated code keeps alive.
// Run from this folder after dump_lib.ts:
//   node --expose-gc --import ../../../../node_modules/tsx/dist/esm/index.mjs retained_mem.ts
import { readFileSync } from "node:fs";
import { parseBlock } from "../../parse.ts";
import { compileChunk } from "../../compiler/compile.ts";

const sources: { ref: string; code: string }[] = JSON.parse(
  readFileSync(new URL("lib_sources.json", import.meta.url), "utf8"),
);
const gc = () => {
  for (let i = 0; i < 4; i++) (globalThis as any).gc();
  return process.memoryUsage().heapUsed;
};
const h0 = gc();
let blocks: any[] | undefined = sources.map((s) =>
  parseBlock(s.code, { ref: s.ref }),
);
const h1 = gc();
const factories = blocks.map((b) => compileChunk(b));
const h2 = gc();
blocks = undefined;
const h3 = gc();
const mb = (n: number) => +(n / 1048576).toFixed(1);
console.log(
  JSON.stringify({
    astMB: mb(h1 - h0),
    astPlusCompiledMB: mb(h2 - h0),
    retainedAfterDroppingAstMB: mb(h3 - h0),
    chunks: factories.length,
  }),
);
