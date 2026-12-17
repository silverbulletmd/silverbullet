// Source maps for compiled Lua: generated JS carries `/*@n*/` markers naming
// the Lua construct (AST ctx) the code after them implements. `withSourceMap`
// turns those into a v3 source map pointing at the original Lua script, so
// DevTools shows Lua files, lines and function names for compiled code.
import type { ASTCtx } from "../ast.ts";
import { luaSourceFor } from "../source_registry.ts";

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function vlq(n: number): string {
  let v = n < 0 ? (-n << 1) | 1 : n << 1;
  let out = "";
  do {
    let digit = v & 31;
    v >>>= 5;
    if (v > 0) digit |= 32;
    out += B64[digit];
  } while (v > 0);
  return out;
}

function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

/** 0-based line and column of `offset` (binary search over line starts). */
function lineCol(starts: number[], offset: number): [number, number] {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return [lo, offset - starts[lo]];
}

const startsCache = new Map<string, number[]>();
function cachedStarts(text: string): number[] {
  let s = startsCache.get(text);
  if (!s) {
    s = lineStarts(text);
    startsCache.set(text, s);
    if (startsCache.size > 200) {
      startsCache.delete(startsCache.keys().next().value!);
    }
  }
  return s;
}

/** URL DevTools lists a Lua script under. */
export function luaSourceUrl(ref: string): string {
  return `sb-lua:///${encodeURI(ref)}.lua`;
}

let scriptCounter = 0;

/** Unique URL for one generated script, grouped under its Lua script's ref. */
function scriptUrl(ref: string | undefined, label: string): string {
  return `sb-lua-gen:///${encodeURI(ref ?? "lua")}/${encodeURIComponent(label)}-${++scriptCounter}.js`;
}

/**
 * Appends `//# sourceURL` and (when the marked ctxs have known source text)
 * an inline `//# sourceMappingURL` to `script`.
 */
export function withSourceMap(
  script: string,
  marks: ASTCtx[],
  label: string,
  includeMap = true,
): string {
  if (!includeMap) {
    const ref = marks.find((m) => typeof m?.ref === "string")?.ref;
    const url = scriptUrl(ref, label);
    return remember(url, `${script}\n//# sourceURL=${url}`);
  }
  const genStarts = lineStarts(script);
  const sources: string[] = [];
  let firstRef: string | undefined;
  const contents: string[] = [];
  const sourceIndex = new Map<string, number>();
  // [genLine, genCol, srcIdx, srcLine, srcCol]
  const segs: number[][] = [];
  const re = /\/\*@(\d+)\*\//g;
  for (let m = re.exec(script); m; m = re.exec(script)) {
    const ctx = marks[+m[1]];
    const ref = ctx?.ref;
    if (typeof ref !== "string" || ctx.from === undefined) continue;
    let idx = sourceIndex.get(ref);
    if (idx === undefined) {
      const text = luaSourceFor(ref);
      if (text === undefined) continue;
      idx = sources.length;
      firstRef ??= ref;
      sourceIndex.set(ref, idx);
      sources.push(luaSourceUrl(ref));
      contents.push(text);
    }
    const [gl, gc] = lineCol(genStarts, m.index);
    const [sl, sc] = lineCol(cachedStarts(contents[idx]), ctx.from);
    segs.push([gl, gc, idx, sl, sc]);
  }
  const url = scriptUrl(firstRef, label);
  let out = `${script}\n//# sourceURL=${url}`;
  if (segs.length === 0) return remember(url, out);

  let mappings = "";
  let prevLine = 0;
  let pSrc = 0;
  let pSrcLine = 0;
  let pSrcCol = 0;
  let pGenCol = 0;
  for (const [gl, gc, si, sl, sc] of segs) {
    if (gl !== prevLine) {
      mappings += ";".repeat(gl - prevLine);
      prevLine = gl;
      pGenCol = 0;
    } else if (mappings.length && !mappings.endsWith(";")) {
      mappings += ",";
    }
    mappings +=
      vlq(gc - pGenCol) +
      vlq(si - pSrc) +
      vlq(sl - pSrcLine) +
      vlq(sc - pSrcCol);
    pGenCol = gc;
    pSrc = si;
    pSrcLine = sl;
    pSrcCol = sc;
  }
  const map = {
    version: 3,
    file: url,
    sources,
    sourcesContent: contents,
    names: [],
    mappings,
  };
  const b64 = btoa(unescape(encodeURIComponent(JSON.stringify(map))));
  out += `\n//# sourceMappingURL=data:application/json;charset=utf-8;base64,${b64}`;
  return remember(url, out);
}

// The most recent generated scripts by URL, to inspect generated code
// (`globalThis.sbLuaCompiler.generated(url)` in the client) and in tests.
const RECENT_MAX = 50;
const recent = new Map<string, string>();
function remember(url: string, script: string): string {
  recent.set(url, script);
  if (recent.size > RECENT_MAX) recent.delete(recent.keys().next().value!);
  return script;
}

export function generatedScript(url: string): string | undefined {
  return recent.get(url);
}
