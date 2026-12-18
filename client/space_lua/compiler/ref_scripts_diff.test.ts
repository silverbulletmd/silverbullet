// The *_test.lua scripts of the pure subset (nothing Space Lua leaves out,
// see unsupportedUse in ref_lua.ts), run under reference Lua 5.4: this
// checks the hand-written expectations themselves. Every top-level statement
// runs on its own (runScriptCasesRef), so each divergence shows. A failure
// must be listed in KNOWN below, with why (keyed by the statement's first
// line, plus "(line +n)" for the failing line of a multi-line statement);
// a listed failure that no longer fails is reported too, so the list stays
// true. Local only: skipped without a lua5.4 binary (see findLua54).
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import {
  findLua54,
  runScriptCasesRef,
  unsupportedUse,
} from "../compiler_tests/ref_lua.ts";

const dir = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Why a statement may fail under Lua 5.4 */
const PLATFORM = "platform: macOS printf prints NaN as 'nan' (glibc: '-nan')";
const EXTENSION = "Space Lua extension, not in Lua 5.4";
const UTF16 =
  "divergence: Space Lua strings are UTF-16 code units; Lua 5.4 strings are bytes";
const GOTO_AT_COMPILE =
  "divergence: Lua rejects an invalid goto when compiling the chunk; Space Lua raises when the function runs";

/**
 * Known failures per script, as the first line of the failing top-level
 * statement (a `do` block reports its first inner line), or "(chunk)" for a
 * compile error of the whole script.
 */
const KNOWN: Record<string, Record<string, string>> = {
  "arithmetic_test.lua": {
    "assertEquals(tostring(0.0/0.0), '-nan', 'tostring: NaN')": PLATFORM,
    "assertEquals(tostring(1.0%0.0), '-nan', 'tostring: NaN from modulo')":
      PLATFORM,
    "assertEquals(tostring((-1.0)%0.0), '-nan', 'tostring: NaN from neg modulo')":
      PLATFORM,
    'assertEquals(0.0/0.0 .. "", "-nan", ".. nan")': PLATFORM,
  },
  "assert_test.lua": {
    'check(not ok and err == "from call", "a call\'s second result is the message")':
      "divergence: Lua 5.4 prefixes assert's message with the caller's position",
  },
  // Each case is a function whose goto Lua 5.4 rejects (no visible label,
  // jump into a local's scope, duplicate label); runScriptCasesRef stubs it
  // out so the rest of the script still runs. Keyed by the line Lua names.
  "goto_test.lua": {
    "local function f() goto missing; do ::missing:: end end (line +1)":
      GOTO_AT_COMPILE,
    "local function f() ::dup:: ::dup:: end": GOTO_AT_COMPILE,
    "local function f() (line +3)": GOTO_AT_COMPILE,
    "local function f() (line +6)": GOTO_AT_COMPILE,
    "local function f() (line +4)": GOTO_AT_COMPILE,
    "local function f() (line +5)": GOTO_AT_COMPILE,
    "local function f_bad(flag) (line +7)": GOTO_AT_COMPILE,
    "local function inner() (line +7)": GOTO_AT_COMPILE,
    "local function outer() (line +5)": GOTO_AT_COMPILE,
    "local function outer() (line +6)": GOTO_AT_COMPILE,
  },
  "language_core_test.lua": {
    'local emptyJS = js.window.JSON.parse("[]")': EXTENSION,
    "for i, v in ipairs(emptyJS) do": EXTENSION,
    'for i, v in ipairs(js.window.JSON.parse("null") or {}) do': EXTENSION,
    'local r = query [[from p = data where type(p.favorite) == "table" and p.favorite.color == "blue"]]':
      EXTENSION,
    "assertEqual(#r, 1)": EXTENSION,
    'assertEqual(r[1].name, "John")': EXTENSION,
    'assertEqual(next(nil), nil, "nil table case")':
      "divergence: Space Lua's next(nil) returns nil, Lua raises",
    'assertEqual(k, "a")': "unspecified: next's order",
    'assertEqual(v, "a value")': "unspecified: next's order",
    'assertEqual(k, "b")': "unspecified: next's order",
    'assertEqual(v, "b value")': "unspecified: next's order",
    'local a0 = js.window.JSON.parse("[]")': EXTENSION,
    'local a = js.window.JSON.parse("[1, 2, 3]")': EXTENSION,
    'local o = js.window.JSON.parse(\'{ "a": 1, "b": null }\')': EXTENSION,
    'local arr = js.window.JSON.parse("[1, 2]")': EXTENSION,
  },
  "metamethods_test.lua": {
    'assertThrows("attempt to compare", function() return ({} < {}) end) (line +92)':
      "reference build: Homebrew's lua@5.4 has LUA_COMPAT_5_3, so a <= b falls back to not (b < a); Space Lua follows the 5.4 manual",
  },
  "stdlib/format_test.lua": {
    'assertEquals(string.format("%f", 0/0), "-nan", "%f: nan")': PLATFORM,
    'assertEquals(string.format("%e", 0/0), "-nan", "%e: nan")': PLATFORM,
    'assertEquals(string.format("%g", 0/0), "-nan", "%g: nan")': PLATFORM,
    'assertEquals(string.format("%.14g", 0/0), "-nan", "%.14g: nan")': PLATFORM,
    'assertEquals(string.format("%a", 0/0), "-nan", "%a: nan")': PLATFORM,
    'assertEquals(string.format("%.0a", 1.5), "0x2p+0", "%a: prec0 1.5")':
      "platform: macOS printf rounds %.0a of 1.5 to 0x1p+0 (glibc: 0x2p+0)",
  },
  "stdlib/os_test.lua": {
    'assertEquals(os.date("!%s", ts), "1136214245")':
      "extension: Space Lua's os.date supports %s",
    'assertEquals(os.date("!%z", ts), "+0000")':
      "divergence: Space Lua's !%z is +0000; C strftime gives the local offset",
    'assertEquals(os.date("!%Y-%m-%d %H:%M", 1760000000123 / 1000), "2025-10-09 08:53")':
      "extension: Space Lua's os.date accepts a fractional time",
  },
  "stdlib/pattern_test.lua": {
    'assertEqual(string.find("héllo wörld", "%s"), 6)': UTF16,
    'assertEqual(string.match("héllo wörld", "w(.)rld"), "ö")': UTF16,
  },
  "stdlib/string_test.lua": {
    'local parts = string.split("a,b,c", ",")': EXTENSION,
    'assertEqual(parts[1], "a")': EXTENSION,
    'assertEqual(parts[2], "b")': EXTENSION,
    'assertEqual(parts[3], "c")': EXTENSION,
    'assertEqual(string.startsWith("hello world", "hello"), true)': EXTENSION,
    'assertEqual(string.startsWith("hello world", "world"), false)': EXTENSION,
    'assertEqual(string.endsWith("hello world", "world"), true)': EXTENSION,
    'assertEqual(string.endsWith("hello world", "hello"), false)': EXTENSION,
    'for match in string.matchRegexAll("hellolllbl", "(l+)") do': EXTENSION,
    "assertEqual(#matches, 3)": EXTENSION,
    'assertEqual(matches[1][1], "ll")': EXTENSION,
    'assertEqual(matches[2][1], "lll")': EXTENSION,
    'assertEqual(matches[3][1], "l")': EXTENSION,
    'assertEqual(string.escapeHtml("plain text"), "plain text")': EXTENSION,
    "assertEqual(string.escapeHtml([[<a href=\"x\">Tom & 'Jerry'</a>]]),":
      EXTENSION,
    'assertEqual(string.escapeHtml("&lt;"), "&amp;lt;")': EXTENSION,
    'assertEqual(("<b>"):escapeHtml(), "&lt;b&gt;")': EXTENSION,
  },
  "stdlib/table_test.lua": {
    "assertEqual(table.concat( (line +22)": PLATFORM,
  },
};

/** The scripts of the pure subset (no queries, js, space, crypto, …) */
const SCRIPTS = [
  "arithmetic_test.lua",
  "assert_test.lua",
  "goto_test.lua",
  "language_core_test.lua",
  "len_test.lua",
  "lume_test.lua",
  "metamethods_test.lua",
  "parenthesized_test.lua",
  "tonumber_test.lua",
  "truthiness_test.lua",
  "stdlib/format_test.lua",
  "stdlib/load_test.lua",
  "stdlib/math_test.lua",
  "stdlib/os_test.lua",
  "stdlib/pattern_test.lua",
  "stdlib/string_pack_test.lua",
  "stdlib/string_test.lua",
  "stdlib/table_test.lua",
];

const lua54 = findLua54();

for (const script of SCRIPTS) {
  test.skipIf(!lua54)(`[Lua 5.4] ${script}`, () => {
    const src = readFileSync(resolve(dir, script), "utf-8");
    // Only scripts within what Space Lua supports belong in SCRIPTS
    expect(unsupportedUse(src)).toBeUndefined();
    const failures = runScriptCasesRef(src);
    const known = KNOWN[script] ?? {};
    const failed = new Set(failures.map((f) => f.head));
    const unexpected = failures
      .filter((f) => !(f.head in known))
      .map((f) => `${script}:${f.line}: ${f.head}\n    ${f.error}`);
    // "unspecified" entries may pass or fail (Lua randomizes its hash seed)
    const stale = Object.keys(known).filter(
      (h) => !failed.has(h) && !known[h].startsWith("unspecified"),
    );
    expect(unexpected, "fails under Lua 5.4, not in KNOWN").toEqual([]);
    expect(stale, "in KNOWN, but passes under Lua 5.4 now").toEqual([]);
  });
}

if (!lua54) {
  test.skip("[Lua 5.4] reference Lua not found: set LUA54 or install lua5.4", () => {});
}
