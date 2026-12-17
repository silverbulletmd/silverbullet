// Lists of integers as short strings, for the tables a chunk entry carries
// (positions, error sites; chunk_entry.ts). A value is written as base-32
// groups, low group first, one character each: the low 5 bits of a
// character's digit are data, 32 says another group follows. The digits are
// URL-safe base-64, so the string needs no escaping in JS or JSON.

const DIGITS =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** Digit value by char code, -1 for other characters. */
const VALUE = new Int8Array(128).fill(-1);
for (let i = 0; i < DIGITS.length; i++) VALUE[DIGITS.charCodeAt(i)] = i;

/** `values`, non-negative safe integers, as a string; throws on others. */
export function encodeUints(values: readonly number[]): string {
  let out = "";
  for (const v of values) {
    if (!Number.isSafeInteger(v) || v < 0) {
      throw new RangeError(`not a non-negative safe integer: ${v}`);
    }
    let n = v;
    while (n >= 32) {
      out += DIGITS[32 + (n % 32)];
      n = Math.floor(n / 32);
    }
    out += DIGITS[n];
  }
  return out;
}

/** The values `encodeUints` encoded as `s`; throws on malformed input. */
export function decodeUints(s: string): number[] {
  const out: number[] = [];
  let n = 0;
  let scale = 1;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    const d = c < 128 ? VALUE[c] : -1;
    if (d < 0) throw new RangeError(`bad digit at ${i}`);
    if (d >= 32) {
      n += (d - 32) * scale;
      scale *= 32;
    } else {
      out.push(n + d * scale);
      n = 0;
      scale = 1;
    }
  }
  if (scale !== 1) throw new RangeError("truncated value");
  return out;
}

/** A signed integer as a non-negative one: 0, -1, 1, -2, … → 0, 1, 2, 3, … */
export function zigzag(n: number): number {
  return n >= 0 ? 2 * n : -2 * n - 1;
}

export function unzigzag(u: number): number {
  return u % 2 === 0 ? u / 2 : -(u + 1) / 2;
}
