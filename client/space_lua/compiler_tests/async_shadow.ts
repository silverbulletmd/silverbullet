// Async shadow mode for tests: while it is on, every function call result
// is wrapped in a resolved Promise. Compiled code is sync-first (it only
// yields when a value is a Promise), so in normal runs most await paths
// never execute; in shadow mode every expression that contains a call takes
// them: operands, table constructors, multiple returns, method receivers,
// for-in iterators, metamethods and loop/branch conditions.
//
// Use it in a test file as:
//
//   vi.mock("../compiler/rt.ts", async (importOriginal) => {
//     const { shadowRt } = await import("./async_shadow.ts");
//     return shadowRt(await importOriginal());
//   });
//
// then `setAsyncShadow(true, { LuaBuiltinFunction, LuaNativeJSFunction })`.
//
// This module imports nothing from the runtime: the vi.mock factory loads it
// while rt.ts itself is still being mocked.

type Fn = (...args: any[]) => any;

const state: { on: boolean } = ((globalThis as any).__luaAsyncShadow ??= {
  on: false,
});

function isThenable(v: unknown): boolean {
  return typeof (v as any)?.then === "function";
}

function shadowWrap<F extends Fn>(fn: F): F {
  return function (this: any, ...args: any[]) {
    const r = fn.apply(this, args);
    return state.on && !isThenable(r) ? Promise.resolve(r) : r;
  } as F;
}

/**
 * rt.ts with its call entry points wrapped. Generated code calls through
 * `rt.call` (bound as `C` in its preamble); metamethods and builtin
 * callbacks reach compiled Lua through `rt.runCompiled`
 * (LuaFunction.call → luaCompiler.run).
 */
export function shadowRt<T extends { call: Fn; runCompiled: Fn }>(orig: T): T {
  const call = shadowWrap(orig.call);
  return {
    ...orig,
    call,
    runCompiled: shadowWrap(orig.runCompiled),
    // Chunk entries bind their helpers from rt.$ (ENTRY_PREAMBLE)
    ...("$" in orig ? { $: { ...(orig as any).$, C: call } } : {}),
  };
}

type CallClass = { prototype: { call: Fn } };
const originals = new Map<CallClass, Fn>();

/**
 * Turns shadow mode on or off. The classes are the runtime's native function
 * classes (LuaBuiltinFunction, LuaNativeJSFunction), whose `call` gets
 * wrapped while shadow mode is on.
 */
export function setAsyncShadow(
  on: boolean,
  classes: Record<string, CallClass>,
): void {
  for (const cls of Object.values(classes)) {
    if (on && !originals.has(cls)) {
      originals.set(cls, cls.prototype.call);
      cls.prototype.call = shadowWrap(cls.prototype.call);
    } else if (!on && originals.has(cls)) {
      cls.prototype.call = originals.get(cls)!;
      originals.delete(cls);
    }
  }
  state.on = on;
}
