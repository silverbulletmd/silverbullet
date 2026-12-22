// Argument checks of Lua's C library (luaL_check*), for builtins that take
// Lua values. Messages match Lua's for a direct call: the function is named
// without its table (`bad argument #1 to 'len'`).
import { isTaggedFloat } from "../numeric.ts";
import { luaFormatNumber, luaTypeName } from "../runtime.ts";
import { luaToNumberDetailed } from "../tonumber.ts";

export function argError(argNo: number, fname: string, msg: string): Error {
  return new Error(`bad argument #${argNo} to '${fname}' (${msg})`);
}

/** luaL_checklstring: a string, or a number in its Lua text form */
export function checkString(v: unknown, argNo: number, fname: string): string {
  if (typeof v === "string") return v;
  if (typeof v === "number") return luaFormatNumber(v);
  if (isTaggedFloat(v)) return luaFormatNumber(v.value, "float");
  throw argError(argNo, fname, `string expected, got ${luaTypeName(v)}`);
}

/** luaL_optlstring */
export function optString(
  v: unknown,
  argNo: number,
  fname: string,
  def: string,
): string {
  return v === null || v === undefined ? def : checkString(v, argNo, fname);
}

/** luaL_checknumber: a number, or a string that converts to one */
export function checkNumber(v: unknown, argNo: number, fname: string): number {
  if (typeof v === "number") return v;
  if (isTaggedFloat(v)) return v.value;
  if (typeof v === "string") {
    const n = luaToNumberDetailed(v);
    if (n) return n.value;
  }
  throw argError(argNo, fname, `number expected, got ${luaTypeName(v)}`);
}

/** luaL_checkinteger: as checkNumber, and integral within 64 bits */
export function checkInteger(v: unknown, argNo: number, fname: string): number {
  const n = checkNumber(v, argNo, fname);
  if (!Number.isInteger(n) || n < -(2 ** 63) || n >= 2 ** 63) {
    throw argError(argNo, fname, "number has no integer representation");
  }
  return n + 0;
}

/** luaL_optinteger */
export function optInteger(
  v: unknown,
  argNo: number,
  fname: string,
  def: number,
): number {
  return v === null || v === undefined ? def : checkInteger(v, argNo, fname);
}
