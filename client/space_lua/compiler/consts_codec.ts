import { isTaggedFloat, makeLuaFloat, makeLuaZero } from "../numeric.ts";

class NotSerializable extends Error {}

/**
 * Constants as JSON. They are plain data (positions, error shapes, function
 * signatures, query ASTs), apart from numbers JSON can't hold. Script refs,
 * repeated in every position, go in a table (`refs`) and are stored as
 * their index. Returns undefined for anything else, which then isn't cached.
 * `ownRef` (the chunk's own script ref) is stored as `-1` instead, so the
 * result doesn't depend on it and `decodeConsts` can put any ref there.
 */
export function encodeConsts(
  consts: any[],
  ownRef?: string,
): string | undefined {
  const refs: string[] = [];
  const refIndex = new Map<string, number>();
  try {
    const json = JSON.stringify(consts, (key, v) => {
      if (key === "ref" && typeof v === "string") {
        if (ownRef !== undefined && v === ownRef) return -1;
        let i = refIndex.get(v);
        if (i === undefined) {
          i = refs.length;
          refs.push(v);
          refIndex.set(v, i);
        }
        return i;
      }
      if (typeof v === "number") {
        return Number.isFinite(v) && !Object.is(v, -0)
          ? v
          : { $num: Object.is(v, -0) ? "-0" : String(v) };
      }
      if (typeof v === "function" || typeof v === "symbol") {
        throw new NotSerializable();
      }
      if (v !== null && typeof v === "object") {
        if (isTaggedFloat(v)) {
          return { $float: Object.is(v.value, -0) ? "-0" : v.value };
        }
        const proto = Object.getPrototypeOf(v);
        if (proto !== Object.prototype && proto !== Array.prototype) {
          throw new NotSerializable();
        }
      }
      return v;
    });
    return `{"refs":${JSON.stringify(refs)},"consts":${json}}`;
  } catch (e) {
    if (e instanceof NotSerializable) return undefined;
    throw e;
  }
}

/** Constants from `encodeConsts`; `-1` refs become `ownRef`. */
export function decodeConsts(stored: string, ownRef?: string): any[] {
  // A plain parse plus a walk is several times faster than a reviver
  const { refs, consts } = JSON.parse(stored) as {
    refs: string[];
    consts: any[];
  };
  const fix = (v: any): any => {
    if (v === null || typeof v !== "object") return v;
    if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) {
        const x = v[i];
        if (x !== null && typeof x === "object") v[i] = fix(x);
      }
      return v;
    }
    if ("$num" in v) return v.$num === "-0" ? -0 : Number(v.$num);
    if ("$float" in v) {
      const n = v.$float === "-0" ? -0 : v.$float;
      return n === 0 ? makeLuaZero(n, "float") : makeLuaFloat(n);
    }
    for (const k in v) {
      const x = v[k];
      if (x !== null && typeof x === "object") v[k] = fix(x);
      // One shared string per ref (JSON.parse would allocate one per position)
      else if (k === "ref" && typeof x === "number") {
        v[k] = x === -1 ? ownRef : refs[x];
      }
    }
    return v;
  };
  return fix(consts);
}
