import { isPromise, rpRun } from "./rp.ts";

export function evalPromiseValues(vals: any[]): Promise<any[]> | any[] {
  const promises = [];
  const promiseResults = new Array(vals.length);
  for (let i = 0; i < vals.length; i++) {
    if (isPromise(vals[i])) {
      promises.push(
        (vals[i] as Promise<any>).then((v: any) => (promiseResults[i] = v)),
      );
    } else {
      promiseResults[i] = vals[i];
    }
  }
  if (promises.length === 0) {
    return promiseResults;
  }
  return Promise.all(promises).then(() => promiseResults);
}

// The quicksort below is written like an async function, with
// `P(v) ? yield v : v` for `await v`, and run by rpRun: synchronous until the
// comparator returns a Promise, and the same comparisons in the same order
// either way.

type Compare = (a: any, b: any) => number | Promise<number>;

/** The mid value among x, y and z */
function* pivotOf(
  x: any,
  y: any,
  z: any,
  compare: Compare,
): Generator<unknown, any, any> {
  let c = compare(x, y);
  if ((isPromise(c) ? yield c : c) < 0) {
    c = compare(y, z);
    if ((isPromise(c) ? yield c : c) < 0) {
      return y;
    }
    c = compare(z, x);
    if ((isPromise(c) ? yield c : c) < 0) {
      return x;
    }
    return z;
  }
  c = compare(y, z);
  if ((isPromise(c) ? yield c : c) > 0) {
    return y;
  }
  c = compare(z, x);
  if ((isPromise(c) ? yield c : c) > 0) {
    return x;
  }
  return z;
}

// Iterative, with the ranges still to sort on a heap stack: nested `yield*`
// frames would overflow the native stack on bad pivots (n - 1 deep on
// reverse-sorted input). Popping the left range before the right one keeps
// the recursive version's comparison order.
function* quickSortBody(
  arr: any[],
  compare: Compare,
  left: number,
  right: number,
): Generator<unknown, any[], any> {
  const ranges: number[] = [left, right];
  while (ranges.length > 0) {
    const hi = ranges.pop()!;
    const lo = ranges.pop()!;
    if (!(lo < hi)) continue;
    let i = lo,
      j = hi,
      tmp;
    const pivot = yield* pivotOf(
      arr[i],
      arr[i + Math.floor((j - i) / 2)],
      arr[j],
      compare,
    );
    while (true) {
      // `!(c < 0)`, not `c >= 0`: a NaN or undefined result stops the scan,
      // as `while (c < 0)` did
      while (true) {
        const c = compare(arr[i], pivot);
        if (!((isPromise(c) ? yield c : c) < 0)) break;
        i++;
      }
      while (true) {
        const c = compare(pivot, arr[j]);
        if (!((isPromise(c) ? yield c : c) < 0)) break;
        j--;
      }
      if (i >= j) {
        break;
      }
      tmp = arr[i];
      arr[i] = arr[j];
      arr[j] = tmp;

      i++;
      j--;
    }
    ranges.push(j + 1, hi, lo, i - 1);
  }
  return arr;
}

/**
 * Quicksort, in place, with a comparator that may return a Promise
 * @param arr array to sort
 * @param compare comparing function
 * @returns the array, or a Promise of it once the comparator returned one
 */
export function rpQuickSort(
  arr: any[],
  compare: Compare,
  left = 0,
  right = arr.length - 1,
): any[] | Promise<any[]> {
  return rpRun(quickSortBody(arr, compare, left, right));
}

/**
 * iterative async merge sort
 * @param arr tagged array of { val, idx } elements
 * @param compare async comparator returning <0, 0, or >0
 */
export async function asyncMergeSort(
  arr: { val: any; idx: number }[],
  compare: (
    a: { val: any; idx: number },
    b: { val: any; idx: number },
  ) => number | Promise<number>,
): Promise<void> {
  const n = arr.length;
  if (n <= 1) return;
  const work = new Array(n);

  for (let size = 1; size < n; size *= 2) {
    for (let left = 0; left < n; left += 2 * size) {
      const mid = Math.min(left + size, n);
      const right = Math.min(left + 2 * size, n);

      let i = left,
        j = mid,
        k = left;
      while (i < mid && j < right) {
        // A sync comparator (no `using` function) costs no microtask per step
        let cmp = compare(arr[i], arr[j]);
        if (isPromise(cmp)) cmp = await cmp;
        if (cmp <= 0) work[k++] = arr[i++];
        else work[k++] = arr[j++];
      }
      while (i < mid) work[k++] = arr[i++];
      while (j < right) work[k++] = arr[j++];
      for (let m = left; m < right; m++) arr[m] = work[m];
    }
  }
}

/**
 * A cache keyed by source text that empties itself when it reaches `max`
 * entries: no bookkeeping per hit, and the hot set rebuilds after a clear.
 */
export class TextCache<V> {
  private readonly map = new Map<string, V>();

  constructor(private readonly max: number) {}

  get(key: string, make: () => V): V {
    let v = this.map.get(key);
    if (v === undefined) {
      v = make();
      if (this.map.size >= this.max) this.map.clear();
      this.map.set(key, v);
    }
    return v;
  }
}
