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
export function shadowRt<
  T extends {
    call: Fn;
    call0: Fn;
    call1: Fn;
    call2: Fn;
    call3: Fn;
    dcall0: Fn;
    dcall1: Fn;
    dcall2: Fn;
    dcall3: Fn;
    callProp0: Fn;
    callProp1: Fn;
    callProp2: Fn;
    callProp3: Fn;
    runCompiled: Fn;
    forInNext: Fn;
  },
>(orig: T): T {
  const call = shadowWrap(orig.call);
  const call0 = shadowWrap(orig.call0);
  const call1 = shadowWrap(orig.call1);
  const call2 = shadowWrap(orig.call2);
  const call3 = shadowWrap(orig.call3);
  const dcall0 = shadowWrap(orig.dcall0);
  const dcall1 = shadowWrap(orig.dcall1);
  const dcall2 = shadowWrap(orig.dcall2);
  const dcall3 = shadowWrap(orig.dcall3);
  const callProp0 = shadowWrap(orig.callProp0);
  const callProp1 = shadowWrap(orig.callProp1);
  const callProp2 = shadowWrap(orig.callProp2);
  const callProp3 = shadowWrap(orig.callProp3);
  return {
    ...orig,
    call,
    call0,
    call1,
    call2,
    call3,
    dcall0,
    dcall1,
    dcall2,
    dcall3,
    callProp0,
    callProp1,
    callProp2,
    callProp3,
    runCompiled: shadowWrap(orig.runCompiled),
    forInNext: shadowWrap(orig.forInNext),
    // Chunk entries bind their helpers from rt.$ (ENTRY_PREAMBLE)
    ...("$" in orig
      ? {
          $: {
            ...(orig as any).$,
            C: call,
            C0: call0,
            C1: call1,
            C2: call2,
            C3: call3,
            D0: dcall0,
            D1: dcall1,
            D2: dcall2,
            D3: dcall3,
            P0: callProp0,
            P1: callProp1,
            P2: callProp2,
            P3: callProp3,
          },
        }
      : {}),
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
