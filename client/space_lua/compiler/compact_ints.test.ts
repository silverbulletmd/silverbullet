import { describe, expect, test } from "vitest";
import { decodeUints, encodeUints, unzigzag, zigzag } from "./compact_ints.ts";
import {
  encodePositions,
  encodeSites,
  positions,
  SITE_CALL,
  SITE_INDEX,
  SITE_METHOD,
  sites,
} from "./error_sites.ts";

/** A small seeded PRNG (mulberry32), so failures reproduce. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A random non-negative integer, mostly small, sometimes huge. */
function randomUint(r: () => number): number {
  switch (Math.floor(r() * 4)) {
    case 0:
      return Math.floor(r() * 32);
    case 1:
      return Math.floor(r() * 5000);
    case 2:
      return Math.floor(r() * 2 ** 31);
    default:
      return Math.floor(r() * Number.MAX_SAFE_INTEGER);
  }
}

const EDGES = [0, 1, 31, 32, 33, 1023, 1024, 2 ** 31 - 1, 2 ** 31, 2 ** 32];
const MAX = Number.MAX_SAFE_INTEGER;

describe("compact ints", () => {
  test("edge values round-trip", () => {
    for (const v of [...EDGES, MAX]) {
      expect(decodeUints(encodeUints([v]))).toEqual([v]);
    }
    expect(decodeUints(encodeUints([...EDGES, MAX]))).toEqual([...EDGES, MAX]);
    expect(encodeUints([])).toBe("");
    expect(decodeUints("")).toEqual([]);
  });

  test("random lists round-trip", () => {
    const r = rng(1);
    for (let n = 0; n < 500; n++) {
      const values = Array.from({ length: Math.floor(r() * 40) }, () =>
        randomUint(r),
      );
      expect(decodeUints(encodeUints(values))).toEqual(values);
    }
  });

  test("small values take one character, and need no escaping", () => {
    const s = encodeUints(Array.from({ length: 32 }, (_, i) => i));
    expect(s.length).toBe(32);
    const big = encodeUints([MAX, 2 ** 40, 12345]);
    expect(JSON.stringify(big)).toBe(`"${big}"`);
    expect(big).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  test("bad values and strings throw", () => {
    for (const v of [-1, 0.5, Number.NaN, Infinity, MAX + 1]) {
      expect(() => encodeUints([v])).toThrow(RangeError);
    }
    expect(() => decodeUints("A!")).toThrow(RangeError);
    expect(() => decodeUints("é")).toThrow(RangeError);
    // A continued group at the end
    expect(() => decodeUints(encodeUints([1000]).slice(0, -1))).toThrow(
      RangeError,
    );
  });

  test("zigzag round-trips signed values", () => {
    expect([0, -1, 1, -2, 2].map(zigzag)).toEqual([0, 1, 2, 3, 4]);
    const r = rng(2);
    const values = [0, -1, 1, 2 ** 40, -(2 ** 40), 2 ** 51, -(2 ** 51)];
    for (let n = 0; n < 500; n++) {
      values.push(Math.floor((r() - 0.5) * 2 ** 33));
    }
    for (const v of values) {
      expect(zigzag(v)).toBeGreaterThanOrEqual(0);
      expect(unzigzag(zigzag(v))).toBe(v);
    }
  });
});

describe("encoded positions", () => {
  const decode = (flat: number[]) =>
    positions("R", "code", encodePositions(flat));
  const plain = (flat: number[]) => positions("R", "code", flat);

  test("edge positions decode as their number list does", () => {
    const flat = [
      [0, 0], // empty at 0
      [5, 5], // from == to
      [3, 9], // decreasing from
      [0, 2],
      [100000, 100004], // large offset
      [7, 3], // to before from
      [2 ** 31, 2 ** 31 + 1],
      [1, 1],
    ].flat();
    expect(decode(flat)).toEqual(plain(flat));
    expect(decode([])).toEqual(plain([]));
  });

  test("random positions decode as their number list does", () => {
    const r = rng(3);
    for (let n = 0; n < 300; n++) {
      const flat: number[] = [];
      const count = Math.floor(r() * 50);
      for (let i = 0; i < count; i++) {
        const from = Math.floor(r() * 200000);
        flat.push(from, from + Math.floor((r() - 0.1) * 300));
      }
      expect(decode(flat)).toEqual(plain(flat));
    }
  });
});

describe("encoded sites", () => {
  const p = positions(
    "R",
    undefined,
    Array.from({ length: 2000 }, (_, i) => i),
  );
  const view = (lazy: any[]) =>
    lazy.map((s) => [s.posIndex, s.kind, s.ctx, s.p === p]);
  const decode = (flat: number[]) => view(sites(p, encodeSites(flat)));
  const plain = (flat: number[]) => view(sites(p, flat));

  test("edge sites decode as their number list does", () => {
    const flat = [
      [0, SITE_CALL],
      [0, SITE_INDEX], // same position, another kind
      [5, SITE_METHOD],
      [2, SITE_INDEX], // decreasing posIndex
      [999, SITE_CALL], // large jump
      [998, SITE_METHOD],
    ].flat();
    expect(decode(flat)).toEqual(plain(flat));
    expect(decode([])).toEqual(plain([]));
  });

  test("random sites decode as their number list does", () => {
    const r = rng(4);
    for (let n = 0; n < 300; n++) {
      const flat: number[] = [];
      let pos = 0;
      const count = Math.floor(r() * 60);
      for (let i = 0; i < count; i++) {
        // Mostly in order, sometimes back or far ahead
        pos = Math.max(0, Math.min(999, pos + Math.floor((r() - 0.2) * 20)));
        flat.push(pos, Math.floor(r() * 3));
      }
      expect(decode(flat)).toEqual(plain(flat));
    }
  });

  test("a bad kind throws", () => {
    expect(() => encodeSites([0, 3])).toThrow(RangeError);
  });
});
