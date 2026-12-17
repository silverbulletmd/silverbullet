import {
  jsToLuaValue,
  LuaBuiltinFunction,
  LuaMultiRes,
  LuaRuntimeError,
  type LuaStackFrame,
  LuaTable,
  type LuaValue,
  luaToString,
  luaTruthy,
  luaTypeName,
  luaRejection,
} from "../runtime.ts";
import { isTaggedFloat } from "../numeric.ts";
import { isPromise } from "../rp.ts";
import { isWidgetValue, WIDGET_AS_TEXT_MESSAGE } from "../fragment.ts";
import {
  argError,
  checkInteger,
  checkString,
  optInteger,
  optString,
} from "./args.ts";
import { formatArgSpecs, luaFormat } from "./format.ts";
import {
  type CaptureResult,
  type GsubCallbacks,
  patternFind,
  patternGmatch,
  patternGsub,
  patternMatch,
} from "./pattern.ts";
import { strPackFn, strPackSizeFn, strUnpackFn } from "./string_pack.ts";

/** Lua's posrelat: a negative position counts from the end */
function posRelat(pos: number, len: number): number {
  if (pos >= 0) return pos;
  if (-pos > len) return 0;
  return len + pos + 1;
}

function capturesToLua(caps: CaptureResult[]): any {
  if (caps.length === 0) return null;
  if (caps.length === 1) {
    const c = caps[0];
    return "s" in c ? c.s : c.position;
  }
  return new LuaMultiRes(caps.map((c) => ("s" in c ? c.s : c.position)));
}

export const stringApi = new LuaTable({
  byte: new LuaBuiltinFunction({
    callback: (_sf, sv: unknown, iv?: unknown, jv?: unknown) => {
      const s = checkString(sv, 1, "byte");
      let i = posRelat(optInteger(iv, 2, "byte", 1), s.length);
      let j = posRelat(optInteger(jv, 3, "byte", i), s.length);
      if (j > s.length) j = s.length;
      if (i < 1) i = 1;
      const result = [];
      for (let k = i; k <= j; k++) {
        result.push(s.charCodeAt(k - 1));
      }
      return new LuaMultiRes(result);
    },
    description:
      "Returns the numeric character codes in the inclusive range from `i` to `j`.",
    parameters: [
      { name: "s", type: "string" },
      { name: "i", type: "integer", optional: true },
      { name: "j", type: "integer", optional: true },
    ],
    returns: [{ type: "integer", description: "One result per character." }],
  }),
  char: new LuaBuiltinFunction({
    callback: (_sf, ...args: unknown[]) => {
      let out = "";
      for (let k = 0; k < args.length; k++) {
        const c = checkInteger(args[k], k + 1, "char");
        if (c < 0 || c > 255)
          throw argError(k + 1, "char", "value out of range");
        out += String.fromCharCode(c);
      }
      return out;
    },
    description: "Creates a string from numeric character codes.",
    signatures: ["string.char(...): string"],
    returns: [{ type: "string" }],
  }),
  find: new LuaBuiltinFunction({
    callback: (_sf, sv: unknown, pv: unknown, iv?: unknown, plain = false) => {
      const s = checkString(sv, 1, "find");
      const pattern = checkString(pv, 2, "find");
      const init = optInteger(iv, 3, "find", 1);
      const r = patternFind(s, pattern, init, luaTruthy(plain));
      if (!r) return null;
      const result: any[] = [r.start, r.end];
      for (const c of r.captures) {
        result.push("s" in c ? c.s : c.position);
      }
      return new LuaMultiRes(result);
    },
    description:
      "Finds the first Lua-pattern match and returns its bounds followed by captures.",
    parameters: [
      { name: "s", type: "string" },
      { name: "pattern", type: "string" },
      { name: "init", type: "integer", optional: true },
      { name: "plain", type: "boolean", optional: true },
    ],
    returns: [
      { type: "integer|nil", description: "Start index or `nil`." },
      { type: "integer", description: "End index." },
    ],
  }),
  format: new LuaBuiltinFunction({
    callback: (_sf, format: unknown, ...args: any[]) => {
      let fmt: string;
      if (typeof format === "string") {
        fmt = format;
      } else if (typeof format === "number" || isTaggedFloat(format)) {
        fmt = luaToString(format) as string;
      } else {
        throw new Error(
          `bad argument #1 to 'format' (string expected, got ${luaTypeName(format)})`,
        );
      }
      // `%s` takes tostring of its argument, which may run __tostring
      const specs = formatArgSpecs(fmt);
      let pending: Promise<unknown>[] | undefined;
      for (let i = 0; i < specs.length && i < args.length; i++) {
        if (specs[i] !== 115 || typeof args[i] === "string") continue;
        const s = luaToString(args[i]);
        if (isPromise(s)) {
          (pending ??= []).push(s.then((v) => (args[i] = v)));
        } else {
          args[i] = s;
        }
      }
      if (pending) {
        return Promise.all(pending).then(() => luaFormat(fmt, ...args));
      }
      return luaFormat(fmt, ...args);
    },
    description: "Formats values according to a C-style format string.",
    signatures: ["string.format(format, ...): string"],
    parameters: [
      { name: "format", type: "string" },
      {
        name: "...",
        description: "Values consumed by conversion specifiers.",
      },
    ],
    returns: [{ type: "string" }],
    examples: [
      { code: 'print(string.format("Name: %s, score: %.1f", "Ada", 9.5))' },
    ],
  }),
  gmatch: new LuaBuiltinFunction({
    callback: (_sf, sv: unknown, pv: unknown, iv?: unknown) => {
      const s = checkString(sv, 1, "gmatch");
      const pattern = checkString(pv, 2, "gmatch");
      const init = optInteger(iv, 3, "gmatch", 1);
      const iter = patternGmatch(s, pattern, init);
      return () => {
        const caps = iter();
        if (!caps) return;
        return capturesToLua(caps);
      };
    },
    description:
      "Returns an iterator over successive Lua-pattern matches and captures.",
    parameters: [
      { name: "s", type: "string" },
      { name: "pattern", type: "string" },
      { name: "init", type: "integer", optional: true },
    ],
    returns: [{ type: "function", description: "Match iterator." }],
    examples: [
      {
        code: 'for word in string.gmatch("hello world", "%w+") do\n  print(word)\nend',
      },
    ],
  }),
  gsub: new LuaBuiltinFunction({
    callback: (sf, sv: unknown, pv: unknown, repl: any, nv?: unknown) => {
      try {
        const s = checkString(sv, 1, "gsub");
        const pattern = checkString(pv, 2, "gsub");
        const n =
          nv === null || nv === undefined
            ? undefined
            : checkInteger(nv, 4, "gsub");
        const callbacks: GsubCallbacks = {};
        if (
          typeof repl === "string" ||
          typeof repl === "number" ||
          isTaggedFloat(repl)
        ) {
          callbacks.replString = checkString(repl, 3, "gsub");
        } else if (repl instanceof LuaTable) {
          callbacks.replTable = (key: string) => {
            const v = repl.get(key);
            if (v === null || v === undefined || v === false) return null;
            return typeof v === "number"
              ? String(v)
              : String(isTaggedFloat(v) ? v.value : v);
          };
        } else if (repl?.call) {
          callbacks.replFunction = (...caps: CaptureResult[]) => {
            const args = caps.map((c) => ("s" in c ? c.s : c.position));
            const toRepl = (result: any) => {
              if (result instanceof LuaMultiRes) {
                result = result.values[0];
              }
              if (result === null || result === undefined || result === false) {
                return null;
              }
              return luaToString(result);
            };
            const r = repl.call(sf, ...args);
            return isPromise(r) ? r.then(toRepl) : toRepl(r);
          };
        } else {
          throw argError(
            3,
            "gsub",
            `string/function/table expected, got ${luaTypeName(repl)}`,
          );
        }
        const done = ([result, count]: [string, number]) =>
          new LuaMultiRes([result, count]);
        const r = patternGsub(s, pattern, callbacks, n);
        return isPromise(r) ? r.then(done) : done(r);
      } catch (e) {
        return luaRejection(e);
      }
    },
    description:
      "Replaces Lua-pattern matches using a string, table, or function replacement.",
    parameters: [
      { name: "s", type: "string" },
      { name: "pattern", type: "string" },
      { name: "replacement", type: "string|table|function" },
      { name: "n", type: "integer", optional: true },
    ],
    returns: [
      { type: "string", description: "Result string." },
      { type: "integer", description: "Number of replacements." },
    ],
    examples: [
      {
        code: 'local result, count = string.gsub("hello hello", "hello", "hi", 1)\nprint(result, count) -- hi hello  1',
      },
    ],
  }),
  len: new LuaBuiltinFunction({
    callback: (_sf, s: unknown) => checkString(s, 1, "len").length,
    description: "Returns the length of a string.",
    parameters: [{ name: "s", type: "string" }],
    returns: [{ type: "integer" }],
  }),
  lower: new LuaBuiltinFunction({
    callback: (_sf, s: unknown) => checkString(s, 1, "lower").toLowerCase(),
    description: "Returns a copy of a string converted to lowercase.",
    parameters: [{ name: "s", type: "string" }],
    returns: [{ type: "string" }],
  }),
  upper: new LuaBuiltinFunction({
    callback: (_sf, s: unknown) => checkString(s, 1, "upper").toUpperCase(),
    description: "Returns a copy of a string converted to uppercase.",
    parameters: [{ name: "s", type: "string" }],
    returns: [{ type: "string" }],
  }),
  match: new LuaBuiltinFunction({
    callback: (_sf, sv: unknown, pv: unknown, iv?: unknown) => {
      const s = checkString(sv, 1, "match");
      const pattern = checkString(pv, 2, "match");
      const init = optInteger(iv, 3, "match", 1);
      const caps = patternMatch(s, pattern, init);
      if (!caps) return null;
      return capturesToLua(caps);
    },
    description:
      "Returns captures from the first Lua-pattern match, or `nil` when none is found.",
    parameters: [
      { name: "s", type: "string" },
      { name: "pattern", type: "string" },
      { name: "init", type: "integer", optional: true },
    ],
    returns: [{ description: "Pattern captures, whole match, or `nil`." }],
    examples: [
      { code: 'local year, month = string.match("2024-03", "(%d+)%-(%d+)")' },
    ],
  }),
  rep: new LuaBuiltinFunction({
    callback: (_sf, sv: unknown, nv: unknown, sepv?: unknown) => {
      const s = checkString(sv, 1, "rep");
      const n = checkInteger(nv, 2, "rep");
      const sep = optString(sepv, 3, "rep", "");
      if (n <= 0) return "";
      const parts: string[] = [];
      for (let i = 0; i < n; i++) {
        parts.push(s);
      }
      return parts.join(sep);
    },
    description:
      "Returns `n` copies of a string joined by an optional separator.",
    parameters: [
      { name: "s", type: "string" },
      { name: "n", type: "integer" },
      { name: "sep", type: "string", optional: true },
    ],
    returns: [{ type: "string" }],
  }),
  reverse: new LuaBuiltinFunction({
    callback: (_sf, s: unknown) =>
      checkString(s, 1, "reverse").split("").reverse().join(""),
    description: "Returns a string with its characters in reverse order.",
    parameters: [{ name: "s", type: "string" }],
    returns: [{ type: "string" }],
  }),
  sub: new LuaBuiltinFunction({
    callback: (_sf, sv: unknown, iv: unknown, jv?: unknown) => {
      const s = checkString(sv, 1, "sub");
      const i = checkInteger(iv, 2, "sub");
      const j = optInteger(jv, 3, "sub", -1);
      const len = s.length;
      let start: number;
      if (i > 0) {
        start = i;
      } else if (i < -len) {
        start = 1;
      } else {
        start = i === 0 ? 1 : len + i + 1;
      }
      let end: number;
      if (j > len) {
        end = len;
      } else if (j >= 0) {
        end = j;
      } else if (j < -len) {
        end = 0;
      } else {
        end = len + j + 1;
      }
      if (start <= end) {
        return s.substring(start - 1, end);
      }
      return "";
    },
    description:
      "Returns the substring from inclusive index `i` through `j`, supporting negative indices.",
    parameters: [
      { name: "s", type: "string" },
      { name: "i", type: "integer" },
      { name: "j", type: "integer", optional: true },
    ],
    returns: [{ type: "string" }],
  }),

  split: new LuaBuiltinFunction({
    callback: (_sf, s: string, sep: string) => s.split(sep),
    description:
      "Splits a string on a literal separator and returns the substrings.",
    parameters: [
      { name: "s", type: "string" },
      { name: "sep", type: "string" },
    ],
    returns: [{ type: "table" }],
    examples: [
      {
        code: 'for part in each(string.split("a,b,c", ",")) do\n  print(part)\nend',
      },
    ],
  }),

  pack: strPackFn,
  unpack: strUnpackFn,
  packsize: strPackSizeFn,

  // Non-standard extensions
  startsWith: new LuaBuiltinFunction({
    callback: (_sf, s: string, prefix: string) => s.startsWith(prefix),
    description: "Returns whether a string starts with a literal prefix.",
    parameters: [
      { name: "s", type: "string" },
      { name: "prefix", type: "string" },
    ],
    returns: [{ type: "boolean" }],
  }),
  endsWith: new LuaBuiltinFunction({
    callback: (_sf, s: string, suffix: string) => s.endsWith(suffix),
    description: "Returns whether a string ends with a literal suffix.",
    parameters: [
      { name: "s", type: "string" },
      { name: "suffix", type: "string" },
    ],
    returns: [{ type: "boolean" }],
  }),
  trim: new LuaBuiltinFunction({
    callback: (_sf, s: string) => s.trim(),
    description: "Removes whitespace from both ends of a string.",
    parameters: [{ name: "s", type: "string" }],
    returns: [{ type: "string" }],
  }),
  trimStart: new LuaBuiltinFunction({
    callback: (_sf, s: string) => s.trimStart(),
    description: "Removes whitespace from the beginning of a string.",
    parameters: [{ name: "s", type: "string" }],
    returns: [{ type: "string" }],
  }),
  trimEnd: new LuaBuiltinFunction({
    callback: (_sf, s: string) => s.trimEnd(),
    description: "Removes whitespace from the end of a string.",
    parameters: [{ name: "s", type: "string" }],
    returns: [{ type: "string" }],
  }),
  escapeHtml: new LuaBuiltinFunction({
    callback: (_sf, s: string) =>
      String(s)
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;")
        .replaceAll("'", "&#39;"),
    description:
      "Escapes `&`, `<`, `>`, `\"` and `'` so the text can be placed safely inside HTML, for example in a `widget.html` string.",
    parameters: [{ name: "s", type: "string" }],
    returns: [{ type: "string" }],
    examples: [
      { code: 'widget.html("<b>" .. string.escapeHtml(page.name) .. "</b>")' },
    ],
  }),
  matchRegex: new LuaBuiltinFunction({
    callback: (_sf, s: string, pattern: string) => {
      const regex = new RegExp(pattern);
      const result = s.match(regex);
      return jsToLuaValue(result);
    },
    description:
      "Matches a string with a JavaScript regular expression and returns the match array.",
    parameters: [
      { name: "s", type: "string" },
      { name: "pattern", type: "string" },
    ],
    returns: [{ type: "table|nil" }],
    examples: [
      {
        code: 'local match = string.matchRegex("hello123", "([a-z]+)([0-9]+)")\nprint(match[1], match[2], match[3])',
      },
    ],
  }),
  matchRegexAll: new LuaBuiltinFunction({
    callback: (_sf, s: string, pattern: string) => {
      const regex = new RegExp(pattern, "g");
      return () => {
        const match = regex.exec(s);
        if (!match) {
          return;
        }
        return jsToLuaValue(match);
      };
    },
    description:
      "Returns an iterator over all JavaScript regular-expression matches.",
    parameters: [
      { name: "s", type: "string" },
      { name: "pattern", type: "string" },
    ],
    returns: [
      { type: "function", description: "Iterator yielding match arrays." },
    ],
    examples: [
      {
        code: 'for match in string.matchRegexAll("a1b2", "([a-z])([0-9])") do\n  print(match[1], match[2], match[3])\nend',
      },
    ],
  }),
});

// A widget passed as text would otherwise be stringified into its table dump.
for (const key of stringApi.keys()) {
  const fn = stringApi.rawGet(key);
  if (!(fn instanceof LuaBuiltinFunction)) continue;
  const inner = fn.fn;
  void stringApi.rawSet(
    key,
    new LuaBuiltinFunction({
      ...(fn.info as any),
      callback: (sf: LuaStackFrame, ...args: LuaValue[]) => {
        if (args.some(isWidgetValue)) {
          throw new LuaRuntimeError(WIDGET_AS_TEXT_MESSAGE, sf);
        }
        return inner(sf, ...args);
      },
    }),
  );
}
