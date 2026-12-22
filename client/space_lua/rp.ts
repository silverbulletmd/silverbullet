// Result-or-Promise helpers

export type RP<T> = T | Promise<T>;

// Returns true when v is a Promise or has a then function.
// Optimized: skip the property access for primitives (number, string, boolean, null, undefined).
export function isPromise<T>(v: RP<T>): v is Promise<T> {
  return (
    typeof v === "object" && v !== null && typeof (v as any).then === "function"
  );
}

export function rpThen<A, B>(v: RP<A>, f: (a: A) => RP<B>): RP<B> {
  return isPromise(v) ? (v as Promise<A>).then(f) : f(v as A);
}

/**
 * Collect an array of Result-or-Promise values into a single array
 * avoiding Promise allocation when all inputs are synchronous.
 */
export function rpAll<T>(arr: RP<T>[]): RP<T[]> {
  for (let i = 0; i < arr.length; i++) {
    if (isPromise(arr[i])) {
      return Promise.all(arr as Promise<T>[]);
    }
  }
  return arr as T[];
}

/**
 * Runs `gen`, a generator written like an async function whose only yields
 * are `isPromise(v) ? yield v : v` where the async function had `await v`:
 * synchronously up to its first yield, then on from each Promise as it
 * settles (a rejection is thrown in at the yield). Returns its result, or a
 * Promise of it once it has yielded.
 */
export function rpRun<T>(gen: Generator<unknown, T, any>): RP<T> {
  return rpStep(gen, gen.next());
}

function rpStep<T>(
  gen: Generator<unknown, T, any>,
  r: IteratorResult<unknown, T>,
): RP<T> {
  if (r.done) return r.value;
  return Promise.resolve(r.value).then(
    (v) => rpStep(gen, gen.next(v)),
    (e) => rpStep(gen, gen.throw(e)),
  );
}
