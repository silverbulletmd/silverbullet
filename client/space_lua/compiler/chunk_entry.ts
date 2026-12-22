// Compiled chunks as deterministic entries, to bundle and serve.
//
// An entry is the JS text of a function expression
// `function (rt, ref, code) { … }` that returns a chunk's `{ factory, ctx }`.
// Its text depends only on the Lua code: the chunk's own script ref is left
// out (positions are plain numbers, see the Compiler's entry mode, and
// encodeConsts' `ownRef`) and passed in when the entry is called, and there is
// no sourceURL. So one entry serves every block with the same code on a page,
// identified by `entryId(page, code)`. The caller passes the code too: error
// messages rebuild their call and index details from it (error_sites.ts).
// Compiles with source maps on have no entry.
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { ASTCtx, LuaBlock } from "../ast.ts";
import { ENTRY_PREAMBLE } from "./codegen_util.ts";
import {
  type BodyFactory,
  evalScript,
  generateChunk,
  luaSourceMapsEnabled,
} from "./compile.ts";
import { encodeConsts } from "./consts_codec.ts";

/**
 * A loaded entry: the chunk for the block with script ref `ref` and Lua
 * source `code`. Without `code`, nil-value errors lose their name detail.
 */
export type ChunkEntry = (
  rt: any,
  ref: string,
  code?: string,
) => { factory: BodyFactory; ctx: ASTCtx };

/**
 * An entry's id: `<page>#<sha256 of the code's UTF-8, lowercase hex>`, `page`
 * without `.md`. The server computes the same (testdata/lua_entry_ids.json).
 */
export function entryId(page: string, code: string): string {
  return `${page}#${bytesToHex(sha256(new TextEncoder().encode(code)))}`;
}

/**
 * Compiles a chunk, `block` parsed from `code`, as its entry runs it;
 * `source()` returns its entry, or undefined when its constants can't be
 * stored or source maps are on. The entry is built on demand, off the path
 * of loading scripts.
 */
export function compileChunkEntry(
  block: LuaBlock,
  code: string,
): {
  factory: BodyFactory;
  ctx: ASTCtx;
  source: () => string | undefined;
} {
  const sourceMaps = luaSourceMapsEnabled();
  const { factory, body, consts, prelude, chunkCtx } = generateChunk(block, {
    code,
  });
  const ctx = block.ctx;
  return {
    factory,
    ctx,
    source: () => {
      if (sourceMaps) return undefined;
      const encoded = encodeConsts(consts, ctx.ref);
      if (encoded === undefined) return undefined;
      return `function (rt, ref, code) {
${ENTRY_PREAMBLE}const A = rt.decodeConsts(${JSON.stringify(encoded)}, ref);
${prelude}
return { factory: ${body}, ctx: ${chunkCtx} };
}`;
    },
  };
}

/** Loads an entry from its source (tests, and when it isn't in a bundle). */
export function evalChunkEntry(source: string): ChunkEntry {
  return evalScript(`(${source})`);
}

/**
 * A bundle of entries as an ES module, sorted by id (by code point, the
 * order of their UTF-8 bytes). Lazy blocks aren't among the entries: `lazy`
 * lists each one's defines (encodeDefines) and chunk URL, in an export of
 * its own when there are any. The server writes the same text byte for byte.
 */
export function bundleSource(
  codegen: string,
  entries: [id: string, source: string][],
  lazy: [id: string, defines: string, url: string][] = [],
): string {
  let out = `export const codegen = ${JSON.stringify(codegen)};\nexport const chunks = {\n`;
  for (const [id, source] of byId(entries)) {
    out += `${JSON.stringify(id)}: ${source},\n`;
  }
  out += "};\n";
  if (lazy.length === 0) return out;
  out += "export const lazy = {\n";
  for (const [id, defines, url] of byId(lazy)) {
    out += `${JSON.stringify(id)}: {defines: ${JSON.stringify(defines)}, url: ${JSON.stringify(url)}},\n`;
  }
  return `${out}};\n`;
}

/**
 * A lazy block's chunk file: an ES module of its one entry. The server
 * writes the same text byte for byte.
 */
export function chunkModuleSource(
  codegen: string,
  id: string,
  source: string,
): string {
  return `export const codegen = ${JSON.stringify(codegen)};\nexport const id = ${JSON.stringify(id)};\nexport const entry = ${source};\n`;
}

function byId<T extends [string, ...unknown[]]>(list: T[]): T[] {
  return [...list].sort(([a], [b]) => compareCodePoints(a, b));
}

function compareCodePoints(a: string, b: string): number {
  const ia = a[Symbol.iterator]();
  const ib = b[Symbol.iterator]();
  for (;;) {
    const x = ia.next();
    const y = ib.next();
    if (x.done || y.done) return (x.done ? 0 : 1) - (y.done ? 0 : 1);
    const d = x.value.codePointAt(0)! - y.value.codePointAt(0)!;
    if (d !== 0) return d;
  }
}
