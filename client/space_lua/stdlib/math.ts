import {
  LuaBuiltinFunction,
  LuaMultiRes,
  LuaRuntimeError,
  type LuaStackFrame,
  LuaTable,
} from "../runtime.ts";
import {
  isNegativeZero,
  isTaggedFloat,
  luaPow,
  makeLuaFloat,
} from "../numeric.ts";
import { luaOp } from "../operators.ts";
import { isPromise } from "../rp.ts";
import { luaToNumberDetailed } from "../tonumber.ts";
import { checkInteger, checkNumber } from "./args.ts";
import { LuaPRNG } from "./prng.ts";

// One PRNG per module load, auto-seeded at startup
const prng = new LuaPRNG();

/**
 * math.min/max: the first argument that wins, returned as is. Compared with
 * Lua's `<`, so `__lt` metamethods apply (and may return a Promise).
 */
function pickExtreme(
  name: string,
  sf: LuaStackFrame,
  args: any[],
  max: boolean,
): any {
  if (args.length === 0) {
    throw new LuaRuntimeError(
      `bad argument #1 to '${name}' (value expected)`,
      sf,
    );
  }
  const ctx = sf.astCtx ?? {};
  const from = (best: any, i: number): any => {
    for (; i < args.length; i++) {
      const a = args[i];
      const better = max
        ? luaOp("<", best, a, undefined, undefined, ctx, sf)
        : luaOp("<", a, best, undefined, undefined, ctx, sf);
      if (isPromise(better)) {
        const next = i + 1;
        return better.then((b: any) => from(b ? a : best, next));
      }
      if (better) best = a;
    }
    return best;
  };
  return from(args[0], 1);
}

function isLuaInteger(x: any): x is number {
  return typeof x === "number" && Number.isInteger(x) && !isNegativeZero(x);
}

/**
 * An integral float as Lua's floor/ceil/modf return it: an integer when it
 * fits in 64 bits (-0 becomes 0), else the float itself.
 */
function floatToInt(n: number): number {
  if (Number.isFinite(n) && n >= -(2 ** 63) && n < 2 ** 63) return n + 0;
  return makeLuaFloat(n);
}

export const mathApi = new LuaTable({
  huge: 1 / 0,
  pi: Math.PI,

  // math.type(x) => "integer" | "float" | nil
  type: new LuaBuiltinFunction({
    callback: (_sf, x?: any) => {
      if (x === undefined) {
        throw new LuaRuntimeError(
          "bad argument #1 to 'type' (value expected)",
          _sf,
        );
      }
      if (isTaggedFloat(x)) {
        return "float";
      }
      if (typeof x === "number") {
        if (!Number.isFinite(x) || isNegativeZero(x)) {
          return "float";
        }
        return Number.isInteger(x) ? "integer" : "float";
      }
      if (typeof x === "bigint") {
        return "integer";
      }
      return null;
    },
    description:
      "Returns `integer` or `float` for a number, or `nil` for other values.",
    parameters: [{ name: "x", description: "Value to inspect." }],
    returns: [{ type: "string|nil", description: "Numeric subtype or `nil`." }],
  }),

  /**
   * If the value x is representable as a Lua integer, returns an integer
   * with that value. Otherwise returns nil.
   * Strings are NOT accepted — only Lua number values.
   */
  tointeger: new LuaBuiltinFunction({
    callback: (_sf, ...args: any[]) => {
      if (args.length === 0) {
        throw new LuaRuntimeError(
          "bad argument #1 to 'tointeger' (value expected)",
          _sf,
        );
      }
      const x = args[0];
      // Only values that fit in a 64-bit integer; -0.0 becomes 0
      const fits = (n: number) =>
        Number.isInteger(n) && n >= -(2 ** 63) && n < 2 ** 63 ? n + 0 : null;
      if (typeof x === "number") return fits(x);
      if (isTaggedFloat(x)) return fits(x.value);
      if (typeof x === "string") {
        // Lua's string-to-number conversion, not JS Number ("" is not 0)
        const det = luaToNumberDetailed(x);
        return det ? fits(det.value) : null;
      }
      return null;
    },
    description:
      "Converts a value to an integer when it has an exact finite integral representation.",
    parameters: [{ name: "x", description: "Value to convert." }],
    returns: [
      { type: "integer|nil", description: "Converted integer or `nil`." },
    ],
  }),

  /**
   * When called without arguments, returns a pseudo-random float with
   * uniform distribution in the range [0,1). When called with two
   * integers m and n, math.random returns a pseudo-random integer
   * with uniform distribution in the range [m, n]. The call
   * math.random(n), for a positive n, is equivalent to
   * math.random(1,n). The call math.random(0) produces an integer
   * with all bits (pseudo)random.
   */
  random: new LuaBuiltinFunction({
    callback: (_sf, m?: number, n?: number, ...rest: unknown[]) => {
      if (rest.length > 0) {
        throw new LuaRuntimeError("wrong number of arguments", _sf);
      }
      if (m === null) m = undefined;
      if (n === null) n = undefined;
      if (m !== undefined) m = checkInteger(m, 1, "random");
      if (n !== undefined) n = checkInteger(n, 2, "random");
      try {
        return prng.random(m, n);
      } catch (e: any) {
        throw new LuaRuntimeError(e.message, _sf);
      }
    },
    description:
      "Returns a pseudo-random float or an integer in a requested inclusive range.",
    signatures: [
      "math.random(): number",
      "math.random(n): integer",
      "math.random(m, n): integer",
    ],
    parameters: [
      { name: "m", type: "integer", optional: true },
      { name: "n", type: "integer", optional: true },
    ],
    returns: [{ type: "number", description: "Pseudo-random result." }],
    examples: [
      {
        code: "print(math.random())\nprint(math.random(10))\nprint(math.random(5, 10))",
      },
    ],
  }),
  /**
   * Seeds the pseudo-random generator. With no arguments, uses a
   * time-based seed. Returns the two seed integers used (Lua 5.4 contract).
   */
  randomseed: new LuaBuiltinFunction({
    callback: (_sf, x?: number, y?: number) => {
      if (x === null) x = undefined;
      if (y === null) y = undefined;
      if (x !== undefined) x = checkInteger(x, 1, "randomseed");
      if (y !== undefined) y = checkInteger(y, 2, "randomseed");
      const [s1, s2] = prng.randomseed(x, y);
      return new LuaMultiRes([s1, s2]);
    },
    description:
      "Seeds the pseudo-random generator and returns the two seeds used.",
    signatures: [
      "math.randomseed(): integer, integer",
      "math.randomseed(x, y): integer, integer",
    ],
    parameters: [
      { name: "x", type: "integer", optional: true },
      { name: "y", type: "integer", optional: true },
    ],
    returns: [
      { type: "integer", description: "First seed." },
      { type: "integer", description: "Second seed." },
    ],
  }),

  abs: new LuaBuiltinFunction({
    callback: (_sf, x: any) =>
      isLuaInteger(x)
        ? Math.abs(x)
        : makeLuaFloat(Math.abs(checkNumber(x, 1, "abs"))),
    description: "Returns the absolute value of `x`.",
    parameters: [{ name: "x", type: "number" }],
    returns: [{ type: "number" }],
  }),
  ceil: new LuaBuiltinFunction({
    callback: (_sf, x: number) =>
      floatToInt(Math.ceil(checkNumber(x, 1, "ceil"))),
    description: "Returns the smallest integer greater than or equal to `x`.",
    parameters: [{ name: "x", type: "number" }],
    returns: [{ type: "integer" }],
  }),
  floor: new LuaBuiltinFunction({
    callback: (_sf, x: number) =>
      floatToInt(Math.floor(checkNumber(x, 1, "floor"))),
    description: "Returns the largest integer less than or equal to `x`.",
    parameters: [{ name: "x", type: "number" }],
    returns: [{ type: "integer" }],
  }),
  max: new LuaBuiltinFunction({
    callback: (sf, ...args: any[]) => pickExtreme("max", sf, args, true),
    description: "Returns the greatest of its arguments.",
    signatures: ["math.max(x, ...): number"],
    returns: [{ type: "number" }],
  }),
  min: new LuaBuiltinFunction({
    callback: (sf, ...args: any[]) => pickExtreme("min", sf, args, false),
    description: "Returns the least of its arguments.",
    signatures: ["math.min(x, ...): number"],
    returns: [{ type: "number" }],
  }),

  fmod: new LuaBuiltinFunction({
    callback: (sf, x: any, y: any) => {
      // Two integers: an integer (C `%` truncates, like JS); else C fmod
      if (isLuaInteger(x) && isLuaInteger(y)) {
        if (y === 0) {
          throw new LuaRuntimeError("bad argument #2 to 'fmod' (zero)", sf);
        }
        return (x % y) + 0;
      }
      return makeLuaFloat(
        checkNumber(x, 1, "fmod") % checkNumber(y, 2, "fmod"),
      );
    },
    description:
      "Returns the remainder of `x / y` with the quotient rounded toward zero.",
    parameters: [
      { name: "x", type: "number" },
      { name: "y", type: "number" },
    ],
    returns: [{ type: "number" }],
  }),
  modf: new LuaBuiltinFunction({
    callback: (_sf, x: number) => {
      if (isLuaInteger(x)) return new LuaMultiRes([x, makeLuaFloat(0)]);
      const xn = checkNumber(x, 1, "modf");
      const ip = Math.trunc(xn);
      // The fractional part is always a float; inf has none
      const frac = makeLuaFloat(xn === ip ? 0 : xn - ip);
      return new LuaMultiRes([floatToInt(ip), frac]);
    },
    description: "Splits `x` into its integral and fractional parts.",
    parameters: [{ name: "x", type: "number" }],
    returns: [
      { type: "integer", description: "Integral part." },
      { type: "float", description: "Fractional part." },
    ],
    examples: [{ code: "local integer, fraction = math.modf(3.14)" }],
  }),

  // Returns m and e such that x = m * 2^e, 0.5 <= |m| < 1 (or m=0 when x=0).
  // e is an integer. Mirrors C99/Lua.
  // Special cases: frexp(0) = (0, 0); frexp(+-inf/nan) = (x, 0).
  frexp: new LuaBuiltinFunction({
    callback: (_sf, x: number) => {
      const xn = checkNumber(x, 1, "frexp");
      if (xn === 0 || !Number.isFinite(xn) || Number.isNaN(xn)) {
        return new LuaMultiRes([xn, 0]);
      }
      const abs = Math.abs(xn);
      let e = Math.floor(Math.log2(abs)) + 1;
      let m = xn / 2 ** e;
      if (Math.abs(m) >= 1.0) {
        e += 1;
        m /= 2;
      }
      if (Math.abs(m) < 0.5) {
        e -= 1;
        m *= 2;
      }
      return new LuaMultiRes([m, e]);
    },
    description:
      "Decomposes `x` into a normalized fraction and a power-of-two exponent.",
    parameters: [{ name: "x", type: "number" }],
    returns: [
      { type: "number", description: "Fraction." },
      { type: "integer", description: "Exponent." },
    ],
  }),

  // Returns m * 2^e (the inverse of frexp).  Mirrors C99/Lua.
  ldexp: new LuaBuiltinFunction({
    callback: (_sf, m: number, e: number) =>
      checkNumber(m, 1, "ldexp") * 2 ** checkInteger(e, 2, "ldexp"),
    description: "Returns `m * 2^e`, the inverse of `math.frexp`.",
    parameters: [
      { name: "m", type: "number" },
      { name: "e", type: "integer" },
    ],
    returns: [{ type: "number" }],
  }),

  exp: new LuaBuiltinFunction({
    callback: (_sf, x: number) =>
      makeLuaFloat(Math.exp(checkNumber(x, 1, "exp"))),
    description: "Returns `e` raised to `x`.",
    parameters: [{ name: "x", type: "number" }],
    returns: [{ type: "number" }],
  }),
  log: new LuaBuiltinFunction({
    callback: (_sf, x: number, base?: number) => {
      const xn = checkNumber(x, 1, "log");
      if (base === undefined || base === null)
        return makeLuaFloat(Math.log(xn));
      // Lua uses log2 and log10 for those bases (exact for powers)
      const b = checkNumber(base, 2, "log");
      if (b === 2) return makeLuaFloat(Math.log2(xn));
      if (b === 10) return makeLuaFloat(Math.log10(xn));
      return makeLuaFloat(Math.log(xn) / Math.log(b));
    },
    description:
      "Returns the logarithm of `x`, using the natural base unless another base is supplied.",
    parameters: [
      { name: "x", type: "number" },
      { name: "base", type: "number", optional: true },
    ],
    returns: [{ type: "number" }],
    examples: [{ code: "print(math.log(100, 10)) -- 2" }],
  }),
  // Power function (deprecated in Lua 5.4 but retained for compatibility)
  pow: new LuaBuiltinFunction({
    callback: (_sf, x: number, y: number) =>
      makeLuaFloat(luaPow(checkNumber(x, 1, "pow"), checkNumber(y, 2, "pow"))),
    description: "Returns `x` raised to the power `y`.",
    parameters: [
      { name: "x", type: "number" },
      { name: "y", type: "number" },
    ],
    returns: [{ type: "number" }],
    deprecated: "Use the `^` operator instead.",
  }),
  sqrt: new LuaBuiltinFunction({
    callback: (_sf, x: number) =>
      makeLuaFloat(Math.sqrt(checkNumber(x, 1, "sqrt"))),
    description: "Returns the square root of `x`.",
    parameters: [{ name: "x", type: "number" }],
    returns: [{ type: "number" }],
  }),

  cos: new LuaBuiltinFunction({
    callback: (_sf, x: number) =>
      makeLuaFloat(Math.cos(checkNumber(x, 1, "cos"))),
    description: "Returns the cosine of `x` radians.",
    parameters: [{ name: "x", type: "number" }],
    returns: [{ type: "number" }],
  }),
  sin: new LuaBuiltinFunction({
    callback: (_sf, x: number) =>
      makeLuaFloat(Math.sin(checkNumber(x, 1, "sin"))),
    description: "Returns the sine of `x` radians.",
    parameters: [{ name: "x", type: "number" }],
    returns: [{ type: "number" }],
  }),
  tan: new LuaBuiltinFunction({
    callback: (_sf, x: number) =>
      makeLuaFloat(Math.tan(checkNumber(x, 1, "tan"))),
    description: "Returns the tangent of `x` radians.",
    parameters: [{ name: "x", type: "number" }],
    returns: [{ type: "number" }],
  }),
  acos: new LuaBuiltinFunction({
    callback: (_sf, x: number) =>
      makeLuaFloat(Math.acos(checkNumber(x, 1, "acos"))),
    description: "Returns the arc cosine of `x` in radians.",
    parameters: [{ name: "x", type: "number" }],
    returns: [{ type: "number" }],
  }),
  asin: new LuaBuiltinFunction({
    callback: (_sf, x: number) =>
      makeLuaFloat(Math.asin(checkNumber(x, 1, "asin"))),
    description: "Returns the arc sine of `x` in radians.",
    parameters: [{ name: "x", type: "number" }],
    returns: [{ type: "number" }],
  }),
  atan: new LuaBuiltinFunction({
    callback: (_sf, y: number, x?: number) => {
      if (x === undefined || x === null) {
        return makeLuaFloat(Math.atan(checkNumber(y, 1, "atan")));
      }
      return makeLuaFloat(
        Math.atan2(checkNumber(y, 1, "atan"), checkNumber(x, 2, "atan")),
      );
    },
    description:
      "Returns the arc tangent of `y/x` in radians, using `1` for omitted `x`.",
    parameters: [
      { name: "y", type: "number" },
      { name: "x", type: "number", optional: true },
    ],
    returns: [{ type: "number" }],
  }),

  // Hyperbolic functions (deprecated in Lua 5.4 but retained for compatibility)
  cosh: new LuaBuiltinFunction({
    callback: (_sf, x: number) =>
      makeLuaFloat(Math.cosh(checkNumber(x, 1, "cosh"))),
    description: "Returns the hyperbolic cosine of `x`.",
    parameters: [{ name: "x", type: "number" }],
    returns: [{ type: "number" }],
    deprecated: "Retained for compatibility with older Lua versions.",
  }),
  sinh: new LuaBuiltinFunction({
    callback: (_sf, x: number) =>
      makeLuaFloat(Math.sinh(checkNumber(x, 1, "sinh"))),
    description: "Returns the hyperbolic sine of `x`.",
    parameters: [{ name: "x", type: "number" }],
    returns: [{ type: "number" }],
    deprecated: "Retained for compatibility with older Lua versions.",
  }),
  tanh: new LuaBuiltinFunction({
    callback: (_sf, x: number) =>
      makeLuaFloat(Math.tanh(checkNumber(x, 1, "tanh"))),
    description: "Returns the hyperbolic tangent of `x`.",
    parameters: [{ name: "x", type: "number" }],
    returns: [{ type: "number" }],
    deprecated: "Retained for compatibility with older Lua versions.",
  }),

  deg: new LuaBuiltinFunction({
    callback: (_sf, x: number) =>
      makeLuaFloat((checkNumber(x, 1, "deg") * 180) / Math.PI),
    description: "Converts an angle from radians to degrees.",
    parameters: [{ name: "x", type: "number" }],
    returns: [{ type: "number" }],
    examples: [{ code: "print(math.deg(math.pi)) -- 180" }],
  }),
  rad: new LuaBuiltinFunction({
    callback: (_sf, x: number) =>
      makeLuaFloat((checkNumber(x, 1, "rad") * Math.PI) / 180),
    description: "Converts an angle from degrees to radians.",
    parameters: [{ name: "x", type: "number" }],
    returns: [{ type: "number" }],
  }),
  ult: new LuaBuiltinFunction({
    callback: (_sf, m: number, n: number) => {
      // Unsigned 64-bit comparison: negative integers are above 2^63
      const u = (v: number) => BigInt.asUintN(64, BigInt(v));
      return u(checkInteger(m, 1, "ult")) < u(checkInteger(n, 2, "ult"));
    },
    description: "Compares two integers as unsigned 32-bit values.",
    parameters: [
      { name: "m", type: "integer" },
      { name: "n", type: "integer" },
    ],
    returns: [{ type: "boolean" }],
    examples: [{ code: "print(math.ult(2, 3)) -- true" }],
  }),

  cosineSimilarity: new LuaBuiltinFunction({
    callback: (sf, vecA: LuaTable | number[], vecB: LuaTable | number[]) => {
      if (vecA instanceof LuaTable) {
        vecA = vecA.toJSArray();
      }
      if (vecB instanceof LuaTable) {
        vecB = vecB.toJSArray();
      }

      if (vecA.length !== vecB.length) {
        throw new LuaRuntimeError("Vectors must be of the same length", sf);
      }

      let dotProduct = 0;
      let normA = 0;
      let normB = 0;

      for (let i = 0; i < vecA.length; i++) {
        dotProduct += vecA[i] * vecB[i];
        normA += vecA[i] ** 2;
        normB += vecB[i] ** 2;
      }

      return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
    },
    description:
      "Returns the cosine similarity between two equal-length numeric vectors.",
    parameters: [
      { name: "vecA", type: "table" },
      { name: "vecB", type: "table" },
    ],
    returns: [{ type: "number", description: "Cosine similarity." }],
    examples: [{ code: "print(math.cosineSimilarity({1, 2, 3}, {4, 5, 6}))" }],
  }),
});
