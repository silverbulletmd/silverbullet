// Reference Lua 5.4 for differential tests: finds a `lua5.4` binary and runs
// source with it; runs the same source in Space Lua with `print` captured.
// Local-only: CI has no lua5.4, and the tests that use this skip there.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import type { LuaBlock, LuaStatement } from "../ast.ts";
import { parseBlock } from "../parse.ts";
import {
  LuaBuiltinFunction,
  LuaEnv,
  LuaStackFrame,
  luaToString,
} from "../runtime.ts";
import { luaBuildStandardEnv } from "../stdlib.ts";
import { evalStatement } from "../compiler/compile.ts";

let lua54: string | null | undefined;

/** `LUA54`, else `lua5.4`/`lua54` on PATH, else Homebrew's keg-only lua@5.4. */
export function findLua54(): string | null {
  if (lua54 !== undefined) return lua54;
  const candidates = [
    process.env.LUA54,
    "lua5.4",
    "lua54",
    "/opt/homebrew/opt/lua@5.4/bin/lua5.4",
    "/usr/local/opt/lua@5.4/bin/lua5.4",
  ].filter((c): c is string => !!c);
  lua54 = null;
  for (const c of candidates) {
    if (c.includes("/") && !existsSync(c)) continue;
    const r = spawnSync(c, ["-v"], { encoding: "utf-8" });
    if (r.status === 0 && /Lua 5\.4/.test(r.stdout + r.stderr)) {
      lua54 = c;
      break;
    }
  }
  return lua54;
}

/**
 * Lua 5.4 features Space Lua does not support, by design or not yet
 * (docs/Reference/Space Lua/Quirks.md): coroutines, _ENV, and the
 * libraries and functions that make no sense in SilverBullet (files,
 * processes, modules, the debug library). Differential tests stay away from
 * them: a difference there is not a bug. (Hex float literals are
 * unsupported too, but a pattern can't tell them from hex float strings,
 * which are supported; the scripts don't use them.)
 */
const UNSUPPORTED =
  /\b(?:coroutine|debug|io|package|utf8)\.|\b(?:require|collectgarbage|loadfile|warn|_ENV)\b|\bstring\.dump\b|\bmath\.(?:max|min)integer\b|\bos\.(?:execute|exit|getenv|remove|rename|setlocale|tmpname)\b/;

/** The first use of an unsupported feature in `src`, comments aside */
export function unsupportedUse(src: string): string | undefined {
  const code = src.replace(/--\[(=*)\[[\s\S]*?\]\1\]|--[^\n]*/g, "");
  return code.match(UNSUPPORTED)?.[0];
}

export type LuaRun = {
  out: string[];
  /** The error message, when the chunk raised one */
  error: string | null;
};

function runRefLuaRaw(src: string, timeoutMs = 10_000) {
  const bin = findLua54();
  if (!bin) throw new Error("lua5.4 not found");
  const r = spawnSync(bin, ["-"], {
    input: src,
    encoding: "utf-8",
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error) throw r.error;
  return r;
}

/** Runs `src` as a chunk in reference Lua 5.4. */
export function runRefLua(src: string, timeoutMs = 10_000): LuaRun {
  const r = runRefLuaRaw(src, timeoutMs);
  const out = r.stdout === "" ? [] : r.stdout.replace(/\n$/, "").split("\n");
  if (r.status === 0) return { out, error: null };
  const error =
    r.stderr.match(/^\S*lua5?\.?4?: (.*)$/m)?.[1] ?? r.stderr.trim();
  return { out, error };
}

/** Runs `src` as a chunk in Space Lua; `print` writes to `out`. */
export async function runSpaceLua(src: string): Promise<LuaRun> {
  const out: string[] = [];
  let chunk: LuaBlock;
  try {
    chunk = parseBlock(src, {});
  } catch (e: any) {
    return { out, error: `parse: ${e?.message ?? e}` };
  }
  const env = new LuaEnv(luaBuildStandardEnv());
  env.set(
    "print",
    new LuaBuiltinFunction(async (_sf, ...args) => {
      const parts: string[] = [];
      for (const a of args) parts.push(await luaToString(a));
      out.push(parts.join("\t"));
    }),
  );
  const sf = LuaStackFrame.createWithGlobalEnv(env, chunk.ctx);
  try {
    await evalStatement(chunk, env, sf);
    return { out, error: null };
  } catch (e: any) {
    return { out, error: String(e?.message ?? e) };
  }
}

function isDeclaration(s: LuaStatement): boolean {
  return (
    s.type === "Local" ||
    s.type === "LocalFunction" ||
    s.type === "Function" ||
    s.type === "Label" ||
    s.type === "Goto" ||
    s.type === "Return" ||
    s.type === "Semicolon"
  );
}

export type CaseFailure = {
  /** 1-based line of the failing top-level statement */
  line: number;
  /**
   * What KNOWN lists match: the statement's first line, trimmed, plus the
   * line the error points at when the statement spans several lines (so
   * one entry cannot cover a whole `do` block)
   */
  head: string;
  error: string;
};

/**
 * Runs a test script in reference Lua 5.4 so that one failing assertion does
 * not hide the rest: every top-level statement other than a declaration runs
 * inside its own `pcall`, in order, so state set up by earlier statements
 * carries over. A statement Lua rejects when compiling (Space Lua raises
 * some of those errors at run time instead) fails on its own with Lua's
 * message, and the rest still runs. Returns each failing statement, or a
 * whole-chunk error at line 0.
 */
export function runScriptCasesRef(src: string): CaseFailure[] {
  const block: LuaBlock = parseBlock(src, {});
  type Case = { line: number; endLine: number; head: string };
  const cases: Case[] = [];
  const lineOf = (offset: number) => src.slice(0, offset).split("\n").length;
  // Each statement as code, given the cases Lua refused to compile
  const pieces: ((stubs: Map<number, string>) => string)[] = [];
  let pos = 0;
  for (const s of block.statements) {
    const from = s.ctx.from!;
    const to = s.ctx.to!;
    const gap = src.slice(pos, from);
    pieces.push(() => gap);
    const text = src.slice(from, to);
    pos = to;
    if (isDeclaration(s) && !(s.type === "Local" && s.expressions?.length)) {
      pieces.push(() => text);
      continue;
    }
    const plainLocal =
      s.type === "Local" && s.names.every((n) => !n.attributes?.length);
    if (s.type === "Local" && !plainLocal) {
      pieces.push(() => text);
      continue;
    }
    const id = cases.length;
    cases.push({
      line: lineOf(from),
      endLine: lineOf(to),
      head: text.split("\n")[0].trim(),
    });
    // The error handler prefixes the innermost line inside this case, also
    // when a helper (assertEqual) raised it from its own line
    const where = (id: number) =>
      `function(e) return __W(e, ${cases[id].line}, ${cases[id].endLine}) end`;
    const report = (e: string) =>
      `io.stderr:write("\\0CASE ${id} ", tostring(${e}), "\\n")`;
    // A stub keeps the line count, so messages still point into the script
    const stub = (msg: string) =>
      `do ${report(JSON.stringify(`compile: ${msg}`))} end${"\n".repeat(text.split("\n").length - 1)}`;
    if (s.type === "Local") {
      // `local a, b = e` → evaluate `e` inside the case's pcall (before the
      // new names exist, so `local x = x` still reads the outer x), then
      // declare: a failing initializer (a Space Lua extension) is one failure
      const names = s.names.map((n) => n.name).join(", ");
      const exprs = s.expressions!.map((e) => src.slice(e.ctx.from, e.ctx.to));
      pieces.push((stubs) =>
        stubs.has(id)
          ? `${stub(stubs.get(id)!)} local ${names}`
          : `__R = table.pack(xpcall(function() return ${exprs.join(", ")} end, ${where(id)})) ` +
            `if not __R[1] then ${report("__R[2]")} end ` +
            `local ${names} = table.unpack(__R, 2, __R[1] and __R.n or 1)`,
      );
    } else {
      // Kept on one line so line numbers in messages still match the script
      pieces.push((stubs) =>
        stubs.has(id)
          ? stub(stubs.get(id)!)
          : `do local __ok, __e = xpcall(function() ${text} end, ${where(id)}) ` +
            `if not __ok then ${report("__e")} end end`,
      );
    }
  }
  const tail = src.slice(pos);
  pieces.push(() => tail);

  // On the first line, so line numbers still match the script
  const prelude =
    "local __W = function(e, a, b) for lv = 2, 60 do " +
    "local i = debug.getinfo(lv, 'Sl') if not i then break end " +
    "if i.short_src == 'stdin' and i.currentline >= a and i.currentline <= b then " +
    "return 'stdin:' .. i.currentline .. ': ' .. tostring(e) end end " +
    "return tostring(e) end ";
  const stubs = new Map<number, string>();
  for (;;) {
    const r = runRefLuaRaw(prelude + pieces.map((p) => p(stubs)).join(""));
    // A compile error: nothing ran, so there is no traceback
    const compile =
      r.status !== 0 && !/stack traceback/.test(r.stderr)
        ? r.stderr.match(/stdin:(\d+): (.*)/)
        : null;
    const hit = compile
      ? cases.findIndex(
          (c) => c.line <= +compile[1] && +compile[1] <= c.endLine,
        )
      : -1;
    if (compile && hit >= 0 && !stubs.has(hit)) {
      stubs.set(hit, `stdin:${compile[1]}: ${compile[2]}`);
      continue;
    }
    const failures: CaseFailure[] = [];
    for (const m of r.stderr.matchAll(/\0CASE (\d+) (.*)/g)) {
      const c = cases[+m[1]];
      const at = m[2].match(/stdin:(\d+):/)?.[1];
      const head =
        at && c.line < +at && +at <= c.endLine
          ? `${c.head} (line +${+at - c.line})`
          : c.head;
      failures.push({ line: c.line, head, error: m[2] });
    }
    if (r.status !== 0) {
      failures.push({ line: 0, head: "(chunk)", error: r.stderr.trim() });
    }
    return failures;
  }
}
