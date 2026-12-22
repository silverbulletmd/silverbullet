import { isTaggedFloat } from "../numeric.ts";
import {
  argError as argErrorFor,
  checkInteger as checkIntegerFor,
  checkNumber as checkNumberFor,
} from "./args.ts";

// Supported specifiers set: [diuoxXaAfeEgGcspq%]
// Supported flags set: [-+0# ]
// Width and precision via digits or `*`

type FormatSpec = {
  flags: number; // FLAG_*
  width: number;
  hasPrec: boolean;
  prec: number;
  spec: number;
};

const FLAG_MINUS = 1;
const FLAG_PLUS = 2;
const FLAG_ZERO = 4;
const FLAG_HASH = 8;
const FLAG_SPACE = 16;

function isDigit(c: number): boolean {
  return c >= 48 && c <= 57; // '0'..'9'
}

// Parse a format spec starting after '%' and return index of specifier.
function parseSpec(
  fmt: string,
  start: number,
): { spec: FormatSpec; end: number } {
  let i = start;
  const len = fmt.length;
  let flags = 0;

  outer: while (i < len) {
    switch (fmt.charCodeAt(i)) {
      case 45:
        flags |= FLAG_MINUS;
        i++;
        break; // '-'
      case 43:
        flags |= FLAG_PLUS;
        i++;
        break; // '+'
      case 48:
        flags |= FLAG_ZERO;
        i++;
        break; // '0'
      case 35:
        flags |= FLAG_HASH;
        i++;
        break; // '#'
      case 32:
        flags |= FLAG_SPACE;
        i++;
        break; // ' '
      default:
        break outer;
    }
  }

  let width = 0;
  if (i < len && fmt.charCodeAt(i) === 42) {
    // '*'
    width = -1;
    i++;
  } else {
    while (i < len && isDigit(fmt.charCodeAt(i))) {
      width = width * 10 + (fmt.charCodeAt(i) - 48);
      i++;
    }
  }

  let hasPrec = false;
  let prec = 0;
  if (i < len && fmt.charCodeAt(i) === 46) {
    // '.'
    hasPrec = true;
    i++;
    if (i < len && fmt.charCodeAt(i) === 42) {
      // '*'
      prec = -1;
      i++;
    } else {
      while (i < len && isDigit(fmt.charCodeAt(i))) {
        prec = prec * 10 + (fmt.charCodeAt(i) - 48);
        i++;
      }
    }
  }

  // Skip length modifiers [hlL] ignored in Lua
  while (
    i < len &&
    (fmt.charCodeAt(i) === 104 || // 'h'
      fmt.charCodeAt(i) === 108 || // 'l'
      fmt.charCodeAt(i) === 76) // 'L'
  ) {
    i++;
  }

  if (i >= len) {
    throw new Error(`invalid conversion '%${fmt.slice(start)}' to 'format'`);
  }

  return {
    spec: { flags, width, hasPrec, prec, spec: fmt.charCodeAt(i) },
    end: i,
  };
}

// pad a string to `width` respecting `FLAG_MINUS` and `FLAG_ZERO`
function pad(s: string, width: number, flags: number, numPad: boolean): string {
  if (width <= 0 || s.length >= width) return s;
  const n = width - s.length;
  if (numPad && flags & FLAG_ZERO && !(flags & FLAG_MINUS)) {
    let signLen = 0;
    if (s.charCodeAt(0) === 45 || s.charCodeAt(0) === 43) {
      // '-' or '+'
      signLen = 1;
    } else if (
      s.charCodeAt(0) === 48 &&
      (s.charCodeAt(1) === 120 || s.charCodeAt(1) === 88)
    ) {
      signLen = 2; // '0x' or '0X'
    }
    return s.slice(0, signLen) + "0".repeat(n) + s.slice(signLen);
  }
  if (flags & FLAG_MINUS) {
    return s + " ".repeat(n);
  }
  return " ".repeat(n) + s;
}

function addSign(s: string, flags: number): string {
  if (flags & FLAG_PLUS) return `+${s}`;
  if (flags & FLAG_SPACE) return ` ${s}`;
  return s;
}

/**
 * Digits of a non-negative integer. Beyond 2^53 JS prints 17 significant
 * digits and zeros; Lua prints every digit of the value.
 */
function intDigits(abs: number, base: number): string {
  return abs < 2 ** 53 ? abs.toString(base) : BigInt(abs).toString(base);
}

function formatInt(n: number, spec: FormatSpec): string {
  const code = spec.spec;
  const v = Math.trunc(n);

  let base = 10;
  let unsigned = false;
  let upper = false;

  switch (code) {
    case 100:
    case 105: // 'd', 'i'
      break;
    case 117: // 'u'
      unsigned = true;
      break;
    case 111: // 'o'
      base = 8;
      unsigned = true;
      break;
    case 120: // 'x'
      base = 16;
      unsigned = true;
      break;
    case 88: // 'X'
      base = 16;
      unsigned = true;
      upper = true;
      break;
  }

  let neg = false;
  let digits: string;

  if (unsigned && v < 0) {
    // Reinterpret as 64-bit unsigned
    const bv = BigInt(v) + (1n << 64n);
    digits = bv.toString(base);
  } else if (unsigned) {
    digits = intDigits(v, base);
  } else {
    neg = v < 0;
    digits = intDigits(neg ? -v : v, base);
  }

  if (upper) digits = digits.toUpperCase();

  if (spec.hasPrec) {
    if (spec.prec === 0 && v === 0) {
      digits = "";
    } else if (digits.length < spec.prec) {
      digits = "0".repeat(spec.prec - digits.length) + digits;
    }
  }

  let prefix = "";
  if (spec.flags & FLAG_HASH) {
    if (base === 8 && (digits.length === 0 || digits.charCodeAt(0) !== 48)) {
      prefix = "0";
    } else if (base === 16 && v !== 0) {
      prefix = upper ? "0X" : "0x";
    }
  }

  let result: string;
  if (neg) {
    result = `-${prefix}${digits}`;
  } else {
    result = addSign(prefix + digits, spec.flags);
  }

  const numPad = !spec.hasPrec;
  return pad(result, spec.width, spec.flags, numPad);
}

// C's printf rounds the exact binary value of a double half to even. JS's
// toFixed/toExponential are exact too, except that they round exact ties
// up, and toFixed switches to exponent notation from 1e21. A tie at `p`
// digits is exactly representable, so rounding to `p + 1` digits ends in 5:
// only then, or past toFixed's range, take the exact (BigInt) path.

/** Exact decimal expansion of a finite positive double: 0.digits × 10^point */
function exactDecimal(abs: number): { digits: string; point: number } {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, abs);
  const bits = view.getBigUint64(0);
  const biased = Number((bits >> 52n) & 0x7ffn);
  let mant = bits & 0xfffffffffffffn;
  let e: number;
  if (biased === 0) {
    e = -1074; // subnormal
  } else {
    mant |= 1n << 52n;
    e = biased - 1075;
  }
  if (e >= 0) {
    const digits = (mant << BigInt(e)).toString();
    return { digits, point: digits.length };
  }
  // mant × 2^e = mant × 5^-e × 10^e
  const digits = (mant * 5n ** BigInt(-e)).toString();
  return { digits, point: digits.length + e };
}

/**
 * Rounds 0.digits × 10^point to its first `keep` digits, half to even.
 * A carry out of the top digit adds a digit and moves the point.
 */
function roundDigits(
  digits: string,
  point: number,
  keep: number,
): { digits: string; point: number } {
  if (keep < 0) return { digits: "", point };
  if (keep >= digits.length) return { digits, point };
  const next = digits.charCodeAt(keep) - 48;
  const up =
    next > 5 ||
    (next === 5 &&
      (/[1-9]/.test(digits.slice(keep + 1)) ||
        (keep > 0 && (digits.charCodeAt(keep - 1) - 48) % 2 === 1)));
  const kept = digits.slice(0, keep).split("");
  if (!up) return { digits: kept.join(""), point };
  let i = keep - 1;
  while (i >= 0 && kept[i] === "9") kept[i--] = "0";
  if (i < 0) return { digits: `1${kept.join("")}`, point: point + 1 };
  kept[i] = String.fromCharCode(kept[i].charCodeAt(0) + 1);
  return { digits: kept.join(""), point };
}

/** %.<prec>f of a finite non-negative number */
function toFixedC(abs: number, prec: number): string {
  if (abs < 1e21 && prec < 100) {
    const probe = abs.toFixed(prec + 1);
    if (probe[probe.length - 1] !== "5") return abs.toFixed(prec);
  }
  if (abs === 0) return prec > 0 ? `0.${"0".repeat(prec)}` : "0";
  const x = exactDecimal(abs);
  const r = roundDigits(x.digits, x.point, x.point + prec);
  let all = r.digits;
  let point = r.point;
  if (point < 1) {
    all = "0".repeat(1 - point) + all;
    point = 1;
  }
  all = all.padEnd(point + prec, "0");
  const int = all.slice(0, point);
  return prec > 0 ? `${int}.${all.slice(point, point + prec)}` : int;
}

/** %.<prec>e of a finite non-negative number, as mantissa and exponent */
function toExponentialC(
  abs: number,
  prec: number,
): { mant: string; exp: number } {
  if (prec < 100) {
    const probe = abs.toExponential(prec + 1);
    if (probe[probe.indexOf("e") - 1] !== "5") {
      const s = abs.toExponential(prec);
      const i = s.indexOf("e");
      return { mant: s.slice(0, i), exp: Number(s.slice(i + 1)) };
    }
  }
  if (abs === 0) {
    return { mant: prec > 0 ? `0.${"0".repeat(prec)}` : "0", exp: 0 };
  }
  const x = exactDecimal(abs);
  const r = roundDigits(x.digits, x.point, prec + 1);
  const d = r.digits.slice(0, prec + 1).padEnd(prec + 1, "0");
  return {
    mant: prec > 0 ? `${d[0]}.${d.slice(1)}` : d[0],
    exp: r.point - 1,
  };
}

/** C's exponent suffix: a sign and at least two digits */
function expSuffix(exp: number): string {
  const a = Math.abs(exp);
  return `e${exp < 0 ? "-" : "+"}${a < 10 ? "0" : ""}${a}`;
}

function formatFloat(n: number, spec: FormatSpec): string {
  const code = spec.spec;
  const upper = code === 69 || code === 71 || code === 70;
  // 'E'=69 'G'=71 'F'=70 'e'=101 'g'=103 'f'=102
  const lower = code | 32; // to lowercase

  // Lua convention
  if (!Number.isFinite(n)) {
    let s: string;
    if (n !== n) {
      s = upper ? "-NAN" : "-nan";
    } else if (n > 0) {
      s = upper ? "INF" : "inf";
      s = addSign(s, spec.flags);
    } else {
      s = upper ? "-INF" : "-inf";
    }
    return pad(s, spec.width, spec.flags, false);
  }

  const neg = n < 0 || (n === 0 && 1 / n === -Infinity);
  const abs = neg ? -n : n;
  const prec = spec.hasPrec ? spec.prec : 6;

  let body: string;

  if (lower === 102) {
    // 'f'
    body = toFixedC(abs, prec);
  } else if (lower === 101) {
    // 'e'
    const e = toExponentialC(abs, prec);
    body = `${e.mant}${expSuffix(e.exp)}`;
  } else {
    // 'g'
    const gPrec = prec === 0 ? 1 : prec;
    // C rule: X is the exponent 'e' style would print (after rounding, 0
    // for zero); use 'e' unless gPrec > X >= -4
    const e = toExponentialC(abs, gPrec - 1);
    if (e.exp < -4 || e.exp >= gPrec) {
      body = `${e.mant}${expSuffix(e.exp)}`;
    } else {
      body = toFixedC(abs, gPrec - 1 - e.exp);
    }
    // Strip trailing zeros unless '#' flag
    if (!(spec.flags & FLAG_HASH)) {
      body = stripTrailingZerosG(body);
    }
  }

  if (upper) {
    body = body.toUpperCase();
  }

  // Alt flag for 'f'/'e': ensure decimal point exists
  if (spec.flags & FLAG_HASH && lower !== 103) {
    if (body.indexOf(".") === -1) {
      const eIdx = body.indexOf("e");
      const EIdx = body.indexOf("E");
      const expIdx = eIdx !== -1 ? eIdx : EIdx;
      if (expIdx !== -1) {
        body = `${body.slice(0, expIdx)}.${body.slice(expIdx)}`;
      } else {
        body = `${body}.`;
      }
    }
  }

  // Alt flag for 'g': keep trailing zeros but ensure decimal point
  if (spec.flags & FLAG_HASH && lower === 103) {
    if (body.indexOf(".") === -1) {
      const expIdx = findExpIndex(body);
      if (expIdx !== -1) {
        body = `${body.slice(0, expIdx)}.${body.slice(expIdx)}`;
      } else {
        body = `${body}.`;
      }
    }
  }

  let result: string;
  if (neg) {
    result = `-${body}`;
  } else {
    result = addSign(body, spec.flags);
  }

  return pad(result, spec.width, spec.flags, true);
}

function findExpIndex(s: string): number {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 101 || c === 69) return i; // 'e' or 'E'
  }
  return -1;
}

// Strip trailing zeros from '%g' output
function stripTrailingZerosG(s: string): string {
  const expIdx = findExpIndex(s);
  const mantissa = expIdx !== -1 ? s.slice(0, expIdx) : s;
  const exp = expIdx !== -1 ? s.slice(expIdx) : "";

  const dotIdx = mantissa.indexOf(".");
  if (dotIdx === -1) return s; // nothing to strip

  let end = mantissa.length;
  while (end > dotIdx + 1 && mantissa.charCodeAt(end - 1) === 48) {
    // '0'
    end--;
  }
  if (end === dotIdx + 1) {
    end = dotIdx;
  }

  return mantissa.slice(0, end) + exp;
}

// Format a number as hexadecimal floating-point (%a/%A)
function formatHexFloat(n: number, spec: FormatSpec): string {
  const code = spec.spec;
  const upper = code === 65; // 'A'

  if (!Number.isFinite(n)) {
    let s: string;
    if (n !== n) {
      s = upper ? "-NAN" : "-nan";
    } else if (n > 0) {
      s = upper ? "INF" : "inf";
      s = addSign(s, spec.flags);
    } else {
      s = upper ? "-INF" : "-inf";
    }
    return pad(s, spec.width, spec.flags, false);
  }

  const neg = n < 0 || (n === 0 && 1 / n === -Infinity);
  const abs = neg ? -n : n;

  let body: string;
  if (abs === 0) {
    const prec = spec.hasPrec ? spec.prec : 0;
    if (prec > 0) {
      body = `0x0.${"0".repeat(prec)}p+0`;
    } else {
      body = "0x0p+0";
    }
  } else {
    body = hexFloatBody(abs, spec);
  }

  if (upper) body = body.toUpperCase();

  // Alt flag: ensure decimal point
  if (spec.flags & FLAG_HASH) {
    const pIdx = findPIndex(body);
    if (pIdx !== -1) {
      let hasDot = false;
      for (let k = 0; k < pIdx; k++) {
        if (body.charCodeAt(k) === 46) {
          // '.'
          hasDot = true;
          break;
        }
      }
      if (!hasDot) {
        body = `${body.slice(0, pIdx)}.${body.slice(pIdx)}`;
      }
    }
  }

  let result: string;
  if (neg) {
    result = `-${body}`;
  } else {
    result = addSign(body, spec.flags);
  }

  return pad(result, spec.width, spec.flags, true);
}

// Find index of 'p' or 'P' in hex float string
function findPIndex(s: string): number {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 112 || c === 80) return i; // 'p' or 'P'
  }
  return -1;
}

// Number of bits needed to represent a positive bigint
function bitLength(n: bigint): number {
  let bits = 0;
  let v = n;
  while (v > 0n) {
    bits++;
    v >>= 1n;
  }
  return bits;
}

// Decompose a positive non-zero finite float into `0xH.HHHpN` form
function hexFloatBody(abs: number, spec: FormatSpec): string {
  const buf = new Float64Array(1);
  const view = new DataView(buf.buffer);
  view.setFloat64(0, abs);
  const bits = view.getBigUint64(0);
  const biasedExp = Number((bits >> 52n) & 0x7ffn);
  const frac = bits & 0xfffffffffffffn;

  let exponent: number;
  let mantBits: bigint;

  if (biasedExp === 0) {
    if (frac === 0n) return "0x0p+0";
    const shift = 52 - bitLength(frac) + 1;
    mantBits = frac << BigInt(shift);
    exponent = -1022 - shift;
  } else {
    exponent = biasedExp - 1023;
    mantBits = frac | (1n << 52n);
  }

  let firstDigit = Number(mantBits >> 52n);
  const restBits = mantBits & ((1n << 52n) - 1n);

  // 13 hex digits from 52 bits
  let fracHex = hexDigits52(restBits);

  if (spec.hasPrec) {
    if (spec.prec < 13) {
      const carry = roundHexInPlace(fracHex, spec.prec);
      if (carry) firstDigit++;
      fracHex = truncHexDigits(fracHex, spec.prec);
    } else {
      fracHex = padHexRight(fracHex, spec.prec);
    }
  } else {
    fracHex = stripHexTrailingZeros(fracHex);
  }

  const expSign = exponent >= 0 ? "+" : "";
  if (fracHex.length > 0) {
    return `0x${firstDigit}.${fracHex}p${expSign}${exponent}`;
  }
  return `0x${firstDigit}p${expSign}${exponent}`;
}

// Convert 52-bit value to 13 hex digits, zero-padded
function hexDigits52(bits: bigint): string {
  const s = bits.toString(16);
  if (s.length >= 13) return s;
  return "0".repeat(13 - s.length) + s;
}

// Parse one hex char to its numeric value
function hexVal(c: number): number {
  if (c >= 48 && c <= 57) return c - 48; // '0'..'9'
  if (c >= 97 && c <= 102) return c - 87; // 'a'..'f'
  if (c >= 65 && c <= 70) return c - 55; // 'A'..'F'
  return 0;
}

function roundHexInPlace(digits: string, prec: number): boolean {
  if (prec >= digits.length) return false;

  const nextVal = hexVal(digits.charCodeAt(prec));
  if (nextVal < 8) return false;

  if (prec === 0) return true;

  const arr = new Array<number>(prec);
  for (let i = 0; i < prec; i++) {
    arr[i] = hexVal(digits.charCodeAt(i));
  }

  let carry = 1;
  for (let i = prec - 1; i >= 0 && carry; i--) {
    arr[i] += carry;
    if (arr[i] >= 16) {
      arr[i] = 0;
      carry = 1;
    } else {
      carry = 0;
    }
  }

  return carry === 1;
}

function truncHexDigits(digits: string, prec: number): string {
  if (prec === 0) return "";

  const nextVal = hexVal(digits.charCodeAt(prec));
  if (nextVal < 8) return digits.slice(0, prec);

  const arr = new Array<number>(prec);
  for (let i = 0; i < prec; i++) {
    arr[i] = hexVal(digits.charCodeAt(i));
  }

  let carry = 1;
  for (let i = prec - 1; i >= 0 && carry; i--) {
    arr[i] += carry;
    if (arr[i] >= 16) {
      arr[i] = 0;
    } else {
      carry = 0;
    }
  }

  let out = "";
  for (let i = 0; i < prec; i++) {
    out += arr[i].toString(16);
  }

  return out;
}

function padHexRight(s: string, len: number): string {
  if (s.length >= len) return s;
  return s + "0".repeat(len - s.length);
}

function stripHexTrailingZeros(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 48) {
    // '0'
    end--;
  }
  if (end === s.length) return s;
  return s.slice(0, end);
}

function quoteString(s: string): string {
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 34 || c === 92 || c === 10) {
      // '"', '\\', '\n': backslash + literal char
      out += "\\";
      out += String.fromCharCode(c);
    } else if (c < 32 || c === 127) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : -1;
      const isNextDigit = next >= 48 && next <= 57;
      if (isNextDigit) {
        const ds = c.toString();
        out += "\\";
        if (ds.length < 3) out += "0".repeat(3 - ds.length);
        out += ds;
      } else {
        out += `\\${c.toString()}`;
      }
    } else {
      out += String.fromCharCode(c);
    }
  }
  out += '"';
  return out;
}

// Format a float for %q: hex representation preserving full precision
function quoteFloat(n: number): string {
  if (n !== n) return "(0/0)";
  if (n === Infinity) return "1e9999";
  if (n === -Infinity) return "-1e9999";

  const spec: FormatSpec = {
    flags: 0,
    width: 0,
    hasPrec: false,
    prec: 0,
    spec: 97, // 'a'
  };
  return formatHexFloat(n, spec);
}

function formatQ(v: unknown, argNo: number): string {
  if (v === null || v === undefined) return "nil";
  if (v === true) return "true";
  if (v === false) return "false";
  if (typeof v === "string") return quoteString(v);
  if (isTaggedFloat(v)) return quoteFloat(v.value);
  if (typeof v === "number") {
    if (Number.isInteger(v) && !(v === 0 && 1 / v === -Infinity)) {
      // math.mininteger has no decimal literal (its negation overflows)
      if (v === -(2 ** 63)) return "0x8000000000000000";
      return (v < 0 ? "-" : "") + intDigits(Math.abs(v), 10);
    }
    return quoteFloat(v);
  }
  throw argError(argNo, "value has no literal form");
}

function formatChar(n: number): string {
  return String.fromCharCode(n & 0xff);
}

const objectIds = new WeakMap<WeakKey, number>();
const stringIds = new Map<string, number>();
let nextId = 1;

function toPointer(v: unknown): string {
  if (v === null || v === undefined) return "(null)";
  if (typeof v === "boolean" || typeof v === "number") return "(null)";

  // Primitives (strings, symbols, etc.) cannot be `WeakMap` keys
  if (typeof v !== "object" && typeof v !== "function") {
    const key = String(v);
    let id = stringIds.get(key);
    if (id === undefined) {
      id = nextId++;
      stringIds.set(key, id);
    }
    return `0x${id.toString(16).padStart(14, "0")}`;
  }

  const obj = v as object;
  let id = objectIds.get(obj);
  if (id === undefined) {
    id = nextId++;
    objectIds.set(obj, id);
  }
  return `0x${id.toString(16).padStart(14, "0")}`;
}

function formatPointer(v: unknown, spec: FormatSpec): string {
  const s = toPointer(v);
  // `%p` only supports width and '-' flag, no precision
  return pad(s, spec.width, spec.flags, false);
}

function argError(argNo: number, msg: string): Error {
  return argErrorFor(argNo, "format", msg);
}
const checkNumber = (v: unknown, argNo: number) =>
  checkNumberFor(v, argNo, "format");
const checkInteger = (v: unknown, argNo: number) =>
  checkIntegerFor(v, argNo, "format");

/**
 * The conversion each argument of `fmt` goes to, in order (42, `*`, for a
 * `*` width or precision). string.format uses it to convert the `%s`
 * arguments with tostring (which may run `__tostring`) before formatting.
 */
export function formatArgSpecs(fmt: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < fmt.length; i++) {
    if (fmt.charCodeAt(i) !== 37) continue;
    if (fmt.charCodeAt(i + 1) === 37) {
      i++;
      continue;
    }
    if (i + 1 >= fmt.length) break; // luaFormat raises
    const { spec, end } = parseSpec(fmt, i + 1);
    if (spec.width === -1) out.push(42);
    if (spec.prec === -1) out.push(42);
    out.push(spec.spec);
    i = end;
  }
  return out;
}

/**
 * Lua's string.format over Lua values: numbers may be tagged floats, numeric
 * conversions take numbers or numeric strings, `%s` takes strings (other
 * values are formatted with String: string.format converts them first).
 */
export function luaFormat(fmt: string, ...args: any[]): string {
  let out = "";
  let ai = 0; // arg index
  const len = fmt.length;
  let i = 0;

  while (i < len) {
    const c = fmt.charCodeAt(i);
    if (c !== 37) {
      let j = i + 1;
      while (j < len && fmt.charCodeAt(j) !== 37) j++;
      out += fmt.slice(i, j);
      i = j;
      continue;
    }

    i++;
    if (i >= len) {
      throw new Error("invalid conversion '%' to 'format'");
    }

    // '%%' into literal '%'
    if (fmt.charCodeAt(i) === 37) {
      out += "%";
      i++;
      continue;
    }

    const specStart = i;
    const { spec, end } = parseSpec(fmt, i);
    i = end + 1;
    // Argument `ai` is Lua's argument #ai + 2 (the format is #1)
    const next = (): any => {
      if (ai >= args.length) throw argError(ai + 2, "no value");
      return args[ai++];
    };

    let width = spec.width;
    if (width === -1) {
      width = checkInteger(next(), ai + 1);
      if (width < 0) {
        spec.flags |= FLAG_MINUS;
        width = -width;
      }
      spec.width = width;
    }
    if (spec.prec === -1) {
      let p = checkInteger(next(), ai + 1);
      if (p < 0) {
        spec.hasPrec = false;
        p = 0;
      }
      spec.prec = p;
    }

    const code = spec.spec;
    switch (code) {
      case 97:
      case 65: // 'a', 'A'
        out += formatHexFloat(checkNumber(next(), ai + 1), spec);
        break;
      case 100:
      case 105:
      case 117: // 'd', 'i', 'u'
      case 111:
      case 120:
      case 88: // 'o', 'x', 'X'
        out += formatInt(checkInteger(next(), ai + 1), spec);
        break;
      case 102:
      case 101:
      case 69: // 'f', 'e', 'E'
      case 103:
      case 71:
      case 70: // 'g', 'G', 'F'
        out += formatFloat(checkNumber(next(), ai + 1), spec);
        break;
      case 99: // 'c'
        out += pad(
          formatChar(checkInteger(next(), ai + 1)),
          spec.width,
          spec.flags,
          false,
        );
        break;
      case 112: {
        // 'p'
        out += formatPointer(next(), spec);
        break;
      }
      case 113: {
        // 'q'
        if (end !== specStart) {
          throw new Error("specifier '%q' cannot have modifiers");
        }
        out += formatQ(next(), ai + 1);
        break;
      }
      case 115: {
        // 's'
        let s = String(next());
        if (spec.hasPrec && s.length > spec.prec) {
          s = s.slice(0, spec.prec);
        }
        out += pad(s, spec.width, spec.flags, false);
        break;
      }
      default:
        throw new Error(
          `invalid conversion '%${fmt.slice(specStart, end + 1)}' to 'format'`,
        );
    }
  }

  return out;
}
