// Size of the JS the compiler generates for the bundled Library.
// Run: npx tsx client/space_lua/compiler_tests/probes/codegen_size.ts [dump.js]
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { parseBlock } from "../../parse.ts";
import { Compiler } from "../../compiler/codegen.ts";
import { PREAMBLE } from "../../compiler/codegen_util.ts";
import { encodeConsts } from "../../compiler/consts_codec.ts";

function walk(d: string, out: string[] = []) {
  for (const f of readdirSync(d)) {
    const p = join(d, f);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith(".md")) out.push(p);
  }
  return out;
}
const root = new URL("../../../../libraries/Library", import.meta.url).pathname;
let lua = 0;
let n = 0;
let marks = 0;
let consts = 0;
let compileMs = 0;
let constsJson = 0;
let evalMs = 0;
const plain: string[] = [];
const mapped: string[] = [];
for (const f of walk(root).sort()) {
  const md = readFileSync(f, "utf8");
  for (const m of md.matchAll(/```space-lua\n([\s\S]*?)```/g)) {
    let block;
    try {
      block = parseBlock(m[1], { ref: f });
    } catch {
      continue; // examples of invalid Lua in docs
    }
    const body = {
      type: "FunctionBody",
      parameters: [],
      block,
      ctx: block.ctx,
    } as any;
    const c = new Compiler();
    const t0 = performance.now();
    const src = c.compileFunctionBody(body, undefined, true, "chunk");
    compileMs += performance.now() - t0;
    plain.push(src);
    // Every chunk must still be valid JS (and what V8 costs to take it)
    const t1 = performance.now();
    new Function("rt", "A", `${PREAMBLE}\nreturn (ENV) => (${src});`);
    evalMs += performance.now() - t1;
    consts += c.pool.consts.length;
    constsJson += encodeConsts(c.pool.consts)?.length ?? 0;
    const cm = new Compiler({ sourceMaps: true });
    mapped.push(cm.compileFunctionBody(body, undefined, true, "chunk"));
    marks += cm.marks.length;
    lua += m[1].length;
    n++;
  }
}
const js = plain.join("\n");
const jsm = mapped.join("\n");
const kb = (x: number) => `${(x / 1024).toFixed(1)} KB`;
console.log(
  `chunks ${n}, lua ${kb(lua)}, js ${kb(js.length)} (${(js.length / lua).toFixed(2)}x), gzip ${kb(gzipSync(js).length)}, with marks ${kb(jsm.length)}, marks ${marks} (in text ${(jsm.match(/\/\*@\d+\*\//g) ?? []).length}), consts ${consts} (${kb(constsJson)} encoded), compile ${compileMs.toFixed(0)} ms, eval ${evalMs.toFixed(0)} ms`,
);
if (process.argv[2]) writeFileSync(process.argv[2], js);
