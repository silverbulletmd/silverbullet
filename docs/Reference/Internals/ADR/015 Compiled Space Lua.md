---
tags: adr
status: accepted
date: "2026-12-17"
deciders: "[[Zef Hemel]]"
owner: "[[Zef Hemel]]"
lastReviewed: "2026-12-17"
dependsOn:
  - "[[ADR/005 Space Lua]]"
  - "[[ADR/012 Space Lua and Style Lives in Library]]"
related:
  - "[[ADR/001 Offline-First PWA]]"
  - "[[ADR/007 Core Application Logic on the Client]]"
  - "[[ADR/010 Rust Backend]]"
references:
- client/space_lua/compiler/compile.ts
- client/space_lua/compiler/codegen.ts
- client/space_lua/compiler/rt.ts
- client/space_lua/compiler/chunk_entry.ts
- client/space_lua/compiler/defines.ts
- client/space_lua/lazy.ts
- client/space_lua.ts
- client/compiled_bundles.ts
- build/build_lua_std.ts
- server/src/lua_cache/mod.rs
- server/src/handlers/lua_bundle.rs
---
# Context
[[Reference/Space Lua]] started as a simple tree-walking interpreter ([[ADR/005 Space Lua]]). That served well while Space Lua was glue, but the importance of performance is growing when Lua is in heavier use. A lot of new functionality (e.g. built part of [[^Library/Std]]) is implemented in Space Lua these days.

Two costs grew with it:

* **Performance and memory use.** The interpreter allocates a lot of memory, and an interpreter just isn’t _that_ fast..
* **Boot.** Every client parsed every `space-lua` block on every boot, before anything could run.

Any replacement had to keep what makes Space Lua work inside SilverBullet: *sync-first* evaluation (code that never meets a promise runs synchronously; code that does waits for it without the caller noticing), the same runtime values and JS interop. It also had to keep working offline ([[ADR/001 Offline-First PWA]]).

# Decision
Space Lua **compiles to JavaScript**, and the interpreter is removed. A few decisions come with that:

1. **Compiled Lua is reused**. The libraries that ship with SilverBullet are compiled when the client is built. A space’s own scripts are compiled by the first client that runs them, uploaded to the server, and served to every other client and device as one bundle.
2. **Code most pages never run is not loaded at boot.** A block marked `-- lazy: true` gets placeholders at boot and runs on first use ([[Reference/Space Lua#Definition loading]]). This is especially valuable for [[Reference/API/widgets]] that are significant is code size.

# Implementation and architecture
For a walkthrough of how the compiler works, see [[Architecture/Space Lua Compiler]].

## The compiler
The compiler emits ordinary JavaScript functions for bodies that never need to pause. A function like `function add(a, b) return a + b end` can also run directly. Adding numbers finishes synchronously. If an `__add` metamethod returns a promise, the runtime starts a generator to wait for that result.

Each chunk’s top level and functions that can pause mid-body use JavaScript **generators**. A small driver steps the generator synchronously until it yields a promise. The driver resumes it with the resolved value or throws the rejection back into it, so `pcall`, `<close>` and `finally` work across asynchronous calls.

Compiled `for` loops over the built-in `pairs` and `ipairs` iterators reuse one key-value buffer per loop. Each iteration still gets its own local variables, so closures keep the values they captured.

The rest stays the same:

* **Runtime values.** Compiled code uses the interpreter's values (`LuaTable`, `LuaMultiRes`, tagged floats, `LuaFunction`) and calls its helpers on slow paths, so interop and metatable semantics didn't change.
* **Variables.** Lua locals become JS `let` bindings, so closures capture them directly and loops get Lua's per-iteration capture for free. Globals resolve through the `LuaEnv` the function closed over.
* **Queries.** [[Space Lua/Integrated Query]] clauses see compiled locals through a `BridgeEnv`.

## Chunks as cacheable entries
To be shared, a compiled chunk must be a pure function of its input and always produce the same resulting JS code. An entry is identified by its page and a hash of its code (`page#sha256(code)`), under a **codegen hash** computed at build time from the bundled compiler code. Any change to the compiler or to the rules that classify blocks gives a new hash, and every older cache is ignored.

**The server never runs or parses the JS.** It only joins the stored entries into one ES module.

**Who may upload.** The server can't tell whether uploaded JS is an honest compilation of its Lua. It accepts an entry only from a user who may write the entry's page, and that page must be a `Library/` page whose current text contains the code. This is the same rule that guards file writes (for now anybody with write access to the space). The server re-checks it whenever it builds a bundle, deleting entries whose uploader lost access. The first upload for an id wins; later ones are refused as conflicts. Clients only look up an entry for a block they already decided to run, so the cache can't widen *where* code comes from. Clients that may not cache on the device, compile in memory and import no bundles.

**The cache manages itself.** On the server it lives outside the space folder (`<data root>/lua-cache/<space id>/`; Desktop keeps it in the app's data folder). Entries no longer on their page leave the bundle at once and are deleted after 7 days unserved. A 64 MB cap per space evicts the least recently served.

**Offline.** After a boot that fetched a fresh manifest, the client stores the manifest, the space bundle and its lazy chunks in a per-space Cache Storage cache, swapped in as one set. The service worker answers those URLs from there first.

## Lazy blocks
`defines.ts` reads a lazy block's (marked with `-- lazy: true`) AST, without running it, to find the global names its top-level statements define. Each name is a function or a table constructor. A namespace guard such as `kit = kit or {}` makes `kit` shared rather than one of the block's names. It also records the global paths the block uses anywhere, as a preloading hint. A block that assigns a plain or computed value to an exported name isn't lazy; it runs at boot, and lint says why.

At boot, `LazyRegistry` (`lazy.ts`) puts a placeholder at each name, in the block's place in the load order, so priorities hold:

* **A function placeholder** is callable. On call, it loads the block, then calls whatever sits at the name by then.
* **A table placeholder** is an empty table whose metatable loads the block, then forwards. Once loaded, it forwards synchronously.

The first use fetches the block's chunk, runs it, and starts fetching, in parallel, the chunks of the lazy blocks it uses and the ones they use in turn. A lazy block compiles to exactly the same code as an eager one. The registry keeps a user's override instead: right before the chunk runs, it notes what each of the block's names holds, and afterwards it puts back anything other than the block's own placeholders. If the run fails, it puts back everything, so the next use retries.

Lazy Std blocks ship as their own `.client/lua-chunk-<hash>.js` files. A space's lazy blocks are uploaded with their defines. the server treats an entry as lazy exactly when it carries defines, lists it in the bundle's `lazy` table, and serves it as a separate chunk. The client alone decides which blocks are lazy.

# Consequences
## Positive
* **Much faster Lua.** Loop-, call- and table-heavy code runs 2.5–88× faster than the interpreter and allocates 3–200× less. Code dominated by built-in functions gains least.
* **Faster boot.** Compiled code is shared, so a typical boot parses and compiles nothing. Lazy widgets cut the Std library's code loaded at boot from about 2.1 MB to 0.8 MB, and Lua loads 25–45% faster across Chromium, Firefox and WebKit.
* **Works offline.** The Std bundle and lazy Std chunks are precached with the client, and the space bundle is kept per space.
* **No new trust boundary for code.** Only people who may write a `Library/` page can upload, and they could already run any JavaScript through Space Lua's `js` API.

## Negative / trade-offs
* **Opaque uploaded code.** The server can't check that an entry matches its Lua. A `Library/` writer could serve JavaScript that differs from the Lua that reviewers read, which matters where `Library/` editors aren't all trusted.
* **A compiler to maintain.** The compiler, its runtime and its codegen rules are more code, and subtler code, than the interpreter was, which is why the test tooling above exists. The output format is a contract between the TypeScript client and the Rust server.
* **Lazy blocks have edges.** While a lazy block's top-level code runs, its definitions replace any override of the same name. Registrations (`command.define`, `event.listen`, …) belong in eager blocks; lint warns about them. A page that uses a lazy widget pays a small first-use cost, which preloading keeps to one round of parallel fetches.
* **Read-only spaces get no space bundle.** Nobody can upload there, so visitors compile the space's own scripts in memory each session. The Std library is unaffected.

# Alternatives considered
* **Keep the interpreter and optimize it.** Rejected: the per-call environments and variable lookup chains are inherent to tree-walking, which is where most of the time and garbage went.
* **Compile to `async` functions instead of generators.** Rejected: every `await` is a microtask hop even on a plain value, which would change timing and make tight loops slow. Generators keep code that never meets a promise synchronous.
* **Compile on the server.** Rejected for now: the compiler is TypeScript and the server is Rust, and clients can compile and upload just as well. Doing so would remove the trust question above.
* **Cache compiled code per client only** (IndexedDB or Cache Storage, the first design). Rejected: every client and device still compiled everything once, and caches couldn't be shared or managed.
