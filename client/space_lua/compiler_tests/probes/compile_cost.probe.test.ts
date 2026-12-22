import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "vitest";
import { extractSpaceLuaFromPageText } from "../../../space_lua_blocks_test_util.ts";
import type { LuaFunctionBody } from "../../ast.ts";
import { parseBlock } from "../../parse.ts";
import {
  compileChunk,
  compileFunction,
  compilerStats,
  setLuaSourceMaps,
} from "../../compiler/compile.ts";

function librarySources() {
  const root = resolve(__dirname, "../../../../libraries/Library");
  const files = readdirSync(root, { recursive: true }).filter(
    (f): f is string => typeof f === "string" && f.endsWith(".md"),
  );
  const sources: { ref: string; code: string }[] = [];
  for (const f of files) {
    const lua = extractSpaceLuaFromPageText(
      readFileSync(resolve(root, f), "utf-8"),
    );
    if (lua) {
      sources.push({ ref: `Library/${f.replace(/\.md$/, "")}@0`, code: lua });
    }
  }
  return sources;
}

function functionBodies(
  node: any,
  out: LuaFunctionBody[] = [],
): LuaFunctionBody[] {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const n of node) functionBodies(n, out);
    return out;
  }
  if (node.type === "FunctionBody") out.push(node);
  for (const k of Object.keys(node)) {
    if (k !== "ctx") functionBodies(node[k], out);
  }
  return out;
}

test("compile cost over Library/", () => {
  const sources = librarySources();
  const bytes = sources.reduce((n, s) => n + s.code.length, 0);
  let t = performance.now();
  const blocks = sources.map((s) => parseBlock(s.code, {}));
  const parseMs = performance.now() - t;
  t = performance.now();
  let ok = 0;
  for (const b of blocks) if (compileChunk(b)) ok++;
  const compileMs = performance.now() - t;
  console.log(
    `\n${sources.length} pages, ${(bytes / 1024).toFixed(0)} KB Lua: parse ${parseMs.toFixed(1)} ms, compile (codegen + eval) ${compileMs.toFixed(1)} ms, ${ok}/${blocks.length} chunks compiled`,
  );
});

test("source map overhead: every Library/ function compiled on its own", () => {
  const sources = librarySources();
  for (const sourceMaps of [false, true]) {
    setLuaSourceMaps(sourceMaps);
    // Fresh ASTs, so nothing comes from the per-body cache
    const bodies = sources.flatMap((s) =>
      functionBodies(parseBlock(s.code, { ref: s.ref })),
    );
    const before = compilerStats.scriptChars;
    const t = performance.now();
    for (const b of bodies) compileFunction(b);
    const ms = performance.now() - t;
    const chars = compilerStats.scriptChars - before;
    console.log(
      `sourceMaps=${sourceMaps}: ${bodies.length} functions, ${ms.toFixed(0)} ms, generated scripts ${(chars / 1024).toFixed(0)} KB`,
    );
  }
  setLuaSourceMaps(false);
});
