// Representative Space Lua workloads, compiled.
// Run: npx vitest bench client/space_lua/compiler/compile.bench.ts --run
import { bench, describe } from "vitest";
import { parseBlock } from "../parse.ts";
import { LuaBuiltinFunction, LuaEnv, LuaStackFrame } from "../runtime.ts";
import { luaBuildStandardEnv } from "../stdlib.ts";
import { compileChunkEntry, evalChunkEntry } from "./chunk_entry.ts";
import { evalStatement, runChunk } from "./compile.ts";
import { programs } from "../compiler_tests/probes/bench_programs.ts";
import * as rt from "./rt.ts";

const stdEnv = luaBuildStandardEnv();
// A syscall-like async builtin, to measure the cost of crossing into async.
stdEnv.setLocal(
  "asyncEcho",
  new LuaBuiltinFunction((_sf, v) => Promise.resolve(v)),
);

// Parsed once: the compiler caches per AST node, so this measures steady
// state (compile cost is reported separately in the write-up).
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

// Compiled only (the interpreter is gone). For interpreter numbers, run the
// same programs on main.
for (const [name, src] of Object.entries(programs)) {
  describe(name, () => {
    bench("compiled", () => run(src), { time: 1500 });
  });
}

// Call and index heavy, in statement mode: 1e6 t.f(i) calls and x.y reads.
// In-memory statement mode keeps full shapes, so this does not exercise the
// position table or the lazy error sites; see "entry mode" below. vitest bench
// records numbers, it is not a gate.
describe("calls_and_index", () => {
  bench(
    "compiled",
    () =>
      run(`
        local t = { f = function(i) return i end }
        local x = { y = 1 }
        local s = 0
        for i = 1, 1000000 do
          s = s + t.f(i) + x.y
        end
        return s
      `),
    { time: 1500 },
  );
});

// The same kind of workload compiled as a chunk entry and run as
// space_lua.ts runs it (`entry(rt, ref, code)`), so its call and index sites
// read ctx from the position table and LazyShape (error_sites.ts). These
// numbers watch the normal path's cost of error sites and positions; they are
// recorded, not enforced.
const ENTRY_REF = "Bench@0";
const entryChunks = new Map<string, any>();
function entryChunk(src: string) {
  let chunk = entryChunks.get(src);
  if (!chunk) {
    const source = compileChunkEntry(
      parseBlock(src, { ref: ENTRY_REF }),
      src,
    ).source();
    if (!source?.includes("rt.sites(")) {
      throw new Error("expected an entry with error sites");
    }
    chunk = evalChunkEntry(source)(rt, ENTRY_REF, src);
    entryChunks.set(src, chunk);
  }
  return chunk;
}

async function runEntry(src: string) {
  const { factory, ctx } = entryChunk(src);
  const env = new LuaEnv(stdEnv);
  await runChunk(
    factory,
    ctx,
    env,
    LuaStackFrame.createWithGlobalEnv(env, ctx),
  );
}

const entryPrograms: Record<string, string> = {
  // Plain-table index and call: t.f(i) + x.y
  plain_index: `
    local t = { f = function(i) return i end }
    local x = { y = 1 }
    local s = 0
    for i = 1, 1000000 do
      s = s + t.f(i) + x.y
    end
    return s
  `,
  // Index through an __index table, so luaGet reads the site's ctx
  metatable_index: `
    local base = { y = 1 }
    local x = setmetatable({}, { __index = base })
    local s = 0
    for i = 1, 1000000 do
      s = s + x.y
    end
    return s
  `,
  // Method call: o:m(i)
  method_call: `
    local o = { k = 1 }
    function o:m(i) return i + self.k end
    local s = 0
    for i = 1, 1000000 do
      s = s + o:m(i)
    end
    return s
  `,
  // Builtins that used to always return a Promise (sync-first now), 100k each
  pairs_loop: `
    local t = {}
    for i = 1, 100000 do t[i] = i end
    local s = 0
    for _, v in pairs(t) do s = s + v end
    return s
  `,
  table_insert_loop: `
    local t = {}
    for i = 1, 100000 do table.insert(t, i) end
    return #t
  `,
  helper_insert_loop: `
    local function add(t, v) table.insert(t, v) end
    local t = {}
    for i = 1, 100000 do add(t, i) end
    return #t
  `,
  assert_loop: `
    local n = 0
    for i = 1, 100000 do assert(i > 0) n = n + 1 end
    return n
  `,
  // Operator fast paths (binaryFastPath, unary), 1e6 each
  nil_check_loop: `
    local t = { 1, nil, 3 }
    local n = 0
    for i = 1, 1000000 do
      local v = t[i % 3 + 1]
      if v ~= nil then n = n + 1 end
      if nil == v then n = n - 1 end
    end
    return n
  `,
  table_eq_loop: `
    local a = { k = 1 }
    local t = { a, {} }
    local n = 0
    for i = 1, 1000000 do
      if t[i % 2 + 1] == a then n = n + 1 end
    end
    return n
  `,
  divide_loop: `
    local t = { d = 7 }
    local s = 0
    for i = 1, 1000000 do s = s + i / t.d + i ^ 0.5 end
    return s
  `,
  negate_loop: `
    local t = { k = 3 }
    local s = 0
    for i = 1, 1000000 do s = s + -i + -t.k end
    return s
  `,
  // `..` with an integer operand: "k" .. i
  concat_int_loop: `
    local n = 0
    for i = 1, 1000000 do
      local k = "k" .. i
      n = n + #k
    end
    return n
  `,
};

describe("entry mode", () => {
  for (const [name, src] of Object.entries(entryPrograms)) {
    bench(name, () => runEntry(src), { time: 1500 });
  }
});
