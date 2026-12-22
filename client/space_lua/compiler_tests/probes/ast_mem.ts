import { readFileSync } from "node:fs";
import { parseBlock } from "../../parse.ts";
import { compileChunk, compilerStats } from "../../compiler/compile.ts";

const sources = JSON.parse(readFileSync("lib_sources.json", "utf8"));
const gc = () => {
  for (let i = 0; i < 4; i++) (globalThis as any).gc();
  return process.memoryUsage().heapUsed;
};
const h0 = gc();
const blocks = sources.map((s: any) => parseBlock(s.code, { ref: s.ref }));
const h1 = gc();
const fs = blocks.map((b: any) => compileChunk(b));
const h2 = gc();
const lua = sources.reduce((n: number, s: any) => n + s.code.length, 0);
console.log(
  JSON.stringify({
    luaKB: Math.round(lua / 1024),
    astMB: +((h1 - h0) / 1048576).toFixed(1),
    compiledMB: +((h2 - h1) / 1048576).toFixed(1),
    genKB: Math.round(compilerStats.scriptChars / 1024),
    keep: blocks.length + fs.length,
  }),
);
