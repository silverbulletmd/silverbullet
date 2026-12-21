---
tags: component
partOf: "[[Architecture/Client]]"
connectsTo:
- "[[Architecture/Space Lua]]"
- "[[Architecture/Server]]"
- "[[Architecture/Service Worker]]"
references:
- client/space_lua/compiler/compile.ts
- client/space_lua/compiler/analysis.ts
- client/space_lua/compiler/codegen.ts
- client/space_lua/compiler/expression_emitter.ts
- client/space_lua/compiler/rt.ts
- client/space_lua/compiler/chunk_entry.ts
- client/space_lua/lazy.ts
- client/space_lua.ts
- client/compiled_bundles.ts
- build/build_lua_std.ts
- server/src/lua_cache/mod.rs
---
[[Reference/Space Lua]] runs by compiling Lua to JavaScript and then running it. Every chunk, function, statement and expression is turned into JS source, and from then on runs as ordinary JavaScript in the browser’s engine. For why SilverBullet made this choice, and the trade-offs, read [[ADR/015 Compiled Space Lua]].

# Where it fits
The compiler lives entirely in the [[Architecture/Client]], between the Lua parser and the Lua runtime values ([[Architecture/Space Lua]]). The [[Architecture/Server]] stores and serves compiled code but never compiles, parses or runs it. The [[Architecture/Service Worker]] keeps compiled code available offline.

```mermaid
graph LR
    subgraph Build["Client build"]
        STD["Library/Std scripts"] --> SB["Std bundle<br/>+ lazy chunks"]
    end
    subgraph Client["Client (browser tab)"]
        LIB["space-lua blocks<br/>on Library pages"] --> P["Parser"]
        P --> C["Compiler"]
        C --> JS["JS functions"]
        JS --> RT["rt + Lua runtime values"]
        RT --> SYS["Syscalls"]
    end
    subgraph Server
        LC["Lua cache<br/>(per space)"] --> BUN["Space bundle"]
    end
    SB --> JS
    C -- "upload entries" --> LC
    BUN -- "GET .lua-bundle" --> JS
    SW["Service Worker<br/>(offline copy)"] -.-> JS
```

The compiler is used in two ways:
* **Just in time, in memory.** Anything evaluated at runtime (a `${…}` expression on a page, a query clause, a command typed into the Lua console, a function called for the first time) compiles the moment it is first needed.
* **Ahead of time, shared.** The scripts in `space-lua` blocks on `Library/` pages compile into *entries*: deterministic JS text that can be cached and shared. The Std library’s entries are built with the client. A space’s own entries are compiled by the first client that runs them, uploaded to the server, and served to every other client as one bundle. Most boots therefore parse and compile no Lua at all.

# The pipeline
Compiling one chunk goes through four steps:

1. **Parse.** `parse.ts` turns Lua source into an AST. Each node carries a `ctx` (script ref and source offsets) used for error messages and source maps.
2. **Analyse.** `analysis.ts` walks each function body and records facts about its local bindings, keyed by declaration node so shadowing can’t confuse it: local functions that are never reassigned, locals that always hold a plain integer, locals no closure or query ever mutates, and locals that always hold a fresh table without a metatable. The [[#Fast paths]] depend on these facts.
3. **Generate.** `codegen.ts` emits statements and `expression_emitter.ts` emits expressions. Constants that aren’t plain literals, such as source positions, error shapes and function signatures, go in a constant pool (`constant_pool.ts`) that the code reads as `A[i]`.
4. **Evaluate.** `compile.ts` wraps the code in a factory, `(function(rt, A) { … })`, and runs it with indirect `eval`. The result is a function that takes a `LuaEnv` and returns the compiled body.

The results are cached per AST node (in `WeakMap`s), so each node compiles once. Lua functions compile lazily, on their first call. Expression sources are also cached by their text, because the query engine often evaluates fresh copies of the same clause AST.

# What compiled code looks like
Take this Lua function:

```lua
function double(x)
  return x * 2
end
```

The compiler emits roughly this (reformatted, and trimmed of position bookkeeping):

```javascript
ENV.set("double", $m(A[1], ENV, {
  direct: function double(sf, x = null) {
    let $0;
    return typeof x === "number" && (/* result is a valid Lua number */)
      ? $0                                                      // fast path
      : rt.tailResult($o("*", x, 2, undefined, "int", A, 0, sf), sf);  // slow path
  },
}), sf);
```

In this code:

* **Lua globals live in `ENV`.** `function double` is a global assignment, so it becomes `ENV.set(...)`. Free variables resolve through the `LuaEnv` the function closed over (`$g(ENV, "name", sf)`).
* **Lua locals become JS `let` bindings**, keeping their Lua names where possible. Closures capture them directly, and each loop iteration gets fresh bindings, as Lua requires.
* **Common operations are inlined.** When both operands are numbers, arithmetic runs inline. Everything else, such as metamethods, string coercion or integer/float tagging, falls back to a runtime helper (`$o`, the operator slow path).
* **The function is `direct`.** Nothing in its body can pause, so it is a plain JS function, not a generator.

The short names (`$m`, `$o`, `$g`, `C1`, `P0`, …) are helpers from `rt.ts`, bound once at the top of every compiled script (`PREAMBLE` in `codegen_util.ts`). Generated code calls them for everything that isn’t inlined: calls, indexing, assignment, `<close>` handling, budget ticks and operator slow paths.

# Sync-first execution
Space Lua is *sync-first*: code that never meets a promise runs synchronously, and code that does waits for it without the caller noticing. Syscalls like `editor.getCurrentPage()` may return a promise, and Lua code calls them as if they were ordinary functions. The compiler preserves this with two shapes of function:

* **Direct functions** are plain JS functions. The compiler picks this shape when no expression in the body can pause, like `double` above. If the final operation of a sole `return` turns out to be asynchronous (an `__mul` metamethod that returns a promise, say), `rt.tailResult` starts the driver just for that.
* **Generator functions** are used for each chunk’s top level and for any function that might pause mid-body. Every point that may produce a promise is wrapped as `(P(V = <expr>) ? yield V : V)`: if the value is a promise, yield it, otherwise keep going. A small driver (`rt.runChunk`) steps the generator synchronously until it yields a promise, then resumes it with the resolved value or throws the rejection back in. Because the generator’s own `try`/`finally` stays intact across the pause, `pcall`, `<close>` variables and error handling work unchanged across asynchronous calls.

The compiler uses generators instead of `async` functions because every `await` costs a microtask even on a plain value, which would make tight loops slow and change timing. With generators, a function that never meets a promise never leaves synchronous execution.

# Fast paths
Beyond inline arithmetic, the compiler uses the analysis to skip runtime work where it can prove that’s safe:

* **Direct local calls.** A call to a local function that is never reassigned bypasses the general call machinery (`D0`–`D3`). When that function is direct and never pauses, the call is fully synchronous (`S0`–`S3`).
* **Property calls.** `obj.method(a, b)` with up to three simple arguments uses a combined index-and-call helper (`P0`–`P3`), which avoids allocating an argument array.
* **Known integers.** Arithmetic on locals that always hold an integer, and on integer literals, skips the integer/float checks.
* **`pairs` and `ipairs` loops** reuse one key-value buffer per loop instead of allocating per iteration.
* **Budget ticks.** Every loop back-edge (and backward `goto`) decrements a per-thread budget counter, so a long-running script is noticed and the user can be offered a button to stop it.

# Runtime values and interop
Compiled code uses the same runtime values as the rest of Space Lua (`runtime.ts`): `LuaTable`, `LuaMultiRes` for multiple return values, tagged floats, `LuaFunction`, and native JS functions. The operator semantics themselves live in `operators.ts`, shared with the rest of the runtime. As a result, [[Space Lua/JavaScript Interop|JavaScript interop]], metatables and syscalls behave as they did with the old interpreter.

The query engine evaluates [[Space Lua/Integrated Query|integrated query]] clauses such as `where` and `select` per row, against an environment. Clauses compile like any other expression, and see the compiled function’s locals through a `BridgeEnv`.

# Chunk entries
A space’s scripts can only be shared if their compiled form depends on nothing but their Lua code. `chunk_entry.ts` compiles a chunk in **entry mode**, which differs from in-memory compilation in a few ways:

* **No embedded script ref.** Source positions in the chunk’s own script are stored as plain numbers in a compact integer table (`Q[i]`, encoded by `compact_ints.ts`), and the ref is passed in when the entry runs. The same entry therefore serves every block with identical code on a page.
* **Error details are rebuilt on demand.** Call and index *shapes*, which a message like “attempt to call a nil value (field ‘foo’)” needs, are stored as positions only. When such an error happens, `error_sites.ts` re-parses the chunk’s source to recover them.
* **Constants as JSON.** The constant pool is serialised by `consts_codec.ts`.

An entry is the JS text of `function (rt, ref, code) { … }`, identified as `page#sha256(code)`. It is valid only for one **codegen hash**, a hash of the compiler code computed at build time, so any compiler change invalidates every cached entry at once.

## How scripts load at boot
For each `space-lua` block on a `Library/` page, the client (`client/space_lua.ts`) takes the first of these that works:

1. **Already loaded.** On `System: Reload`, a block whose code didn’t change reuses the previous run’s compiled chunk.
2. **From a bundle.** `compiled_bundles.ts` loads the Std bundle that ships with the client and the space bundle that the server builds from uploaded entries (`GET .lua-bundle`). If the block’s entry is there, it runs without parsing.
3. **Compile now.** Otherwise the client parses and compiles the block in memory, runs it, and queues the entry for upload (`POST .lua-bundle/entries`).

Loading never fails because of a bundle: a bundle that can’t be fetched, was built by a different codegen, or doesn’t import is logged and skipped, and its scripts compile in memory instead.

On the server, `server/src/lua_cache` stores entries per space, outside the space folder, and joins the current ones into a single ES module. It treats the JS as opaque text. An upload is accepted only from a user who may write the entry’s `Library/` page, and only while that page contains the code. Entries that stop matching their page leave the bundle immediately and are cleaned up later. Deleting the cache is always safe, because clients compile and upload again.

After a successful boot, the client copies the manifest, the space bundle and its lazy chunks into Cache Storage. The service worker serves them from there when offline.

## Lazy blocks
A block marked `-- lazy: true` isn’t run at boot. `defines.ts` reads its AST, without running it, to find the global names it defines. `LazyRegistry` (`lazy.ts`) then installs placeholders for those names, which load and run the block’s chunk on first use. Lazy blocks compile to exactly the same code as eager ones. They ship as separate chunk files instead of inside the main bundle. See [[Reference/Space Lua#Definition loading]] for the user-facing rules, and `lazy_lint.ts` for the warnings about what shouldn’t be lazy.

# Debugging compiled Lua
* **Source maps.** Open SilverBullet with `?luaDebug=1` (sticky; `?luaDebug=0` turns it off). Compiled code then carries `/*@n*/` position markers, which `sourcemap.ts` turns into a v3 source map, so DevTools shows, steps through and profiles the original Lua scripts, with Lua function names. This costs memory, so it’s off by default, and entries aren’t produced while it’s on.
* **Statistics.** `globalThis.sbLuaCompiler.compilerStats` in the browser console counts compiled chunks, functions and expressions.

# How it’s tested
The compiler replaced a tree-walking interpreter, and its behaviour is pinned to it. Beyond the unit tests next to each module in `client/space_lua/compiler/`:

* **Async shadow mode** (`compiler_tests/async_shadow.ts`) wraps every call result in a resolved promise. This forces the code down every pause-and-resume path that normal, mostly synchronous runs rarely take.
* **Differential tests against reference Lua 5.4** run random programs (`lua_fuzz_diff.test.ts`) and the `*_test.lua` scripts (`ref_scripts_diff.test.ts`) in both real Lua and Space Lua and compare the output. They only run locally, when a `lua5.4` binary is installed.
* **Bundle round-trip tests** (`bundle_roundtrip.test.ts`) take every Space Lua block in `libraries/` and every `*_test.lua` script through the path shipped code takes: chunk entry, bundle text, ES module import, run.

# Code map
| File | Role |
|---|---|
| `client/space_lua/compiler/compile.ts` | Entry points (`evalExpression`, `evalStatement`, `compileFunction`, …) and caches |
| `client/space_lua/compiler/analysis.ts` | Per-function binding analysis that enables fast paths |
| `client/space_lua/compiler/codegen.ts` | Statements, functions, scopes |
| `client/space_lua/compiler/expression_emitter.ts` | Expressions, calls, operators |
| `client/space_lua/compiler/constant_pool.ts`, `consts_codec.ts`, `compact_ints.ts` | Constants and how entries store them |
| `client/space_lua/compiler/rt.ts` | Runtime helpers that generated code calls, and the generator driver |
| `client/space_lua/compiler/chunk_entry.ts` | Deterministic, shareable chunk entries and bundle formatting |
| `client/space_lua/compiler/error_sites.ts` | Rebuilding error details from source on demand |
| `client/space_lua/compiler/sourcemap.ts` | Source maps from position markers |
| `client/space_lua/compiler/defines.ts`, `lazy_lint.ts`, `client/space_lua/lazy.ts` | Lazy blocks |
| `client/space_lua.ts` | Script loading at boot: reuse, bundle, or compile and upload |
| `client/compiled_bundles.ts` | Fetching, importing and caching bundles offline |
| `build/build_lua_std.ts` | Building the Std bundle with the client |
| `server/src/lua_cache/` | Server-side entry storage and bundle building |
