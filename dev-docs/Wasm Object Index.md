# Wasm Object Index: status and next steps

Status as of 2026-12-18, branch `index-only`. Architecture is described in `ARCHITECTURE.md` of the app repo ("browser object index"); this page records where the work stands, what was measured, and what is left.

## Where it stands

The browser object index runs on `silverbullet-index` (`server-index/`), compiled to Wasm by `server-index-wasm/`. `LocalWasmTransport` (`client/data/index_engine/wasm_transport.ts`) is what the browser runs. When it cannot start (no WebAssembly, a failed fetch, an IndexedDB error), the client falls back to `KvIndexTransport` and shows a notice that stays until dismissed, saying queries will be slow; the console has the error. Without both WebAssembly and IndexedDB (Lockdown Mode) the KV fallback has no storage either, so the notice asks to exempt the site instead. There is no `?indexEngine=kv` switch. Tests use `KvIndexTransport`. Pro's Node runtimes no longer do: they use the native engine in Pro's Rust host (Milestone 2).

Done on this branch:

- Engine, `QueryPlan` IR, planner and hybrid executor that push filters, sorts, limits, aggregates, projections and joins into Wasm and run the rest as Space Lua.
- `IndexedDBStore` with `pages`, `index_sections` (packs of 8), `wal` and `meta` (`head {gen, epoch}`, snapshot). Every write commits to IndexedDB before it reaches the engine, so tabs share one ordered history; `BroadcastChannel` deltas only save IDB reads.
- Query explanation: `index.explainQuery` and the Data tab's Plan view (see "Explaining queries").
- More of a query in the engine (`planner-pushdown`):
  - When only a row-wise `select` (and `distinct`) with `limit`/`offset` is left for Lua, the executor reads sorted rows from the engine in batches and stops once the limit is filled. Rows past that point never run `select`, and `normalizeSelectResults` sees only the rows read.
  - `name`/`text` push on `index.tag("X")` and `index.pages()` when a plan-time engine count finds no task, item or paragraph carrying the tag. `proseStored` is set on the source when `planCollections` (`hybrid_query.ts`) prepares it, so a plan depends on the data, as `index.data()` already does.
  - `select t` drops the select stage, keeping only `distinct` in Lua. `table.select(t, "a", ...)` (the builtin) plans as `{a = t.a, ...}`.
  - A pushed `select { ... }` leaves out a nil field and lines rows up with `normalizeSelectResults`, as Lua does.
- The `ObjectIndex` test suite runs against both engines.
- For a single source, `#query[[from ... where ...]]` requests a count when all predicates run in the engine. A Lua predicate, a source that reshapes rows, or an undecided match requires the normal row evaluation. The planner probes a tag for prose objects only when the query might read a prose column.
- Limited distinct projections request `omit_total`. The engine visits matches in query order until it has enough distinct rows for the offset and limit. Other projected queries retain their exact `total_matched`. For a single unordered field with few scalar values, distinct and grouping can instead read the matching postings and order groups by their first matching document. A large tie on the first sort key can use the second key’s postings for a limited two-key sort.
- For unordered joins with a pushed limit, the client requests `omit_total`. Rust can stop the last join after `offset + limit` pairs if there are no overflow candidates or further edges to check. Callers that need the full match count can leave out `omit_total`. For a small ordered page Rust retains the best pairs in stable order and counts the remaining matches. Large equality buckets can be sorted once and reused across probes.
- Joins can project top-level indexed columns from multiple sources. For limited distinct projections the planner can send `distinct_limit` as a hint. Rust may return only the required distinct prefix when every selected column is a complete scalar. Missing columns require Lua to normalize the full result before applying distinct, offset and limit. An unresolved predicate, an overflowing column or an older engine can return tuples instead, in which case Lua evaluates the original select.
- A leading equality on a legacy link target (`toPage`, `toFile`, or `toURL`) and a string literal can filter on the stored relation's `to` field. Lua still checks the projected link.
- Small pages of results ordered by `ref` can use a bounded sort. Large page replacements and upserts borrow keys from the incoming batch for a temporary lookup by tag and cleaned ref, so the existing page is scanned once. Neither optimization adds a persistent index.
- Performance work:
  - Columns grow by 1/8 with headroom instead of doubling.
  - The Wasm module is built with `opt-level = "s"` (`wasm-opt -Os`) instead of `"z"`; decoding is about 2.3× faster for ~23 KB more gzipped (197 KB vs 174 KB).
  - The build then always runs `wasm-opt -O3` from the pinned `binaryen` devDependency (a missing one fails the build), and query plans are read by hand from a JSON value instead of through serde's derives: about 175 KiB gzipped, gated at 176 KiB in `wasm_smoke.test.ts`.
  - `hydrateLocators` reads uncached pages 256 at a time in key order, each batch with a `getAll` per run of up to 16 wanted keys (the range reads in `idb_store.ts`) rather than a `get` per page, and caches the pages it reads without cloning them again. Fewer requests alone didn't help: in Chromium one `getAll` over 2,000 pages is slower than a `get` per page; the 16-record runs and the skipped clone took hydrating every task of the generated space from about 160 to 89 ms.
  - The module compiles while the snapshot is read from IndexedDB.
  - WAL records for page writes (`replace_page` and `upsert_page_objects`) store only `{op, page}`; the entries are read from `pages` at the same head (retrying if another tab moved it). Store format version is 5.
- Anchored Lua patterns push down as prefix filters: `string.find(f, "^lit")`, `f:match("^lit")` and `string.sub(f, 1, #lit) == lit` run as `{kind = "prefix"}` when the pattern is a plain literal; anything else, `plain`/`init` arguments and non-string fields stay in Lua.
- `where` and `having` follow Lua truthiness (only `nil` and `false` drop a row) in the engine and in plain Lua. The KV fallback is scan-only: it evaluates source predicates, and the Lua residual evaluates `where` and `having`.
- Strings reach the engine well-formed: `wellFormedJson` swaps lone UTF-16 surrogates (which Lua strings can hold, and the engine's JSON parser refuses) for U+FFFD in values and keys. Values stay as written in the store, but an object's key fields (`page`, `tag`, `ref` and the tags it is indexed under) are made well-formed by `ObjectIndex` before any transport sees them (`wellFormedKeys`), so the engine, IndexedDB, the payload cache, hydration and the KV fallback all key it by the same string. Should the engine still refuse a record the store has committed, its page is dropped from the engine in that record's generation, identically on replay and in every tab, instead of blocking later writes.

Gates at the last commit: `make check` clean; `npx vitest run` and `cargo test -p silverbullet-index` pass; clippy is clean on the workspace; the Wasm build is about 165.7 KB gzipped (gate 176 KiB).

## Explaining queries

`index.explainQuery(queryText, bindings?)` (`client/plugos/syscalls/index.ts`, implemented in `client/data/index_engine/query_explain.ts`) reports how a `query[[...]]` would be planned, without running it: it calls the same `planCollections` a run does, and stops before `runPlanned`. It returns which clauses the index engine runs, which stay in Space Lua and why, and the engine's plan printed as Lua (`plan_print.ts`). Only native `index.<name>` syscalls marked `collectionFactory` (they only build a collection), `limit`/`offset` expressions and the row-invariant values the planner evaluates while planning (a comparison value that doesn't depend on the object, as in `where t.due < myFn()`, just as a run evaluates it once) are evaluated; nothing else in the query runs. A source that can't be an index collection (a nested query, a table constructor) gives `kind = "lua"`; any other source the explainer doesn't evaluate (a variable, a function call, `tags.task`) gives `kind = "unknown"` with a `source_not_explainable` note, since it may well run in the engine (for `tags.X` the note suggests `index.objects("X")`; the explainer can't recognise Std's `tags` table, because compiled Space Lua functions keep no body to inspect). On the KV engine the engine part is only the source (`kv_engine`): `KvIndexTransport` declares `pushdown: false` and evaluates only source predicates, so the planner keeps every clause in Lua, and joins run as a Lua cross product (`kv_join`).

An `index.data()` explanation depends on the tags in the index: without a tag, `data` resolves the data root tags present when explaining, as a run does, so the plan changes as data blocks with new tags are indexed.

The Data tab's query editor shows the same result in its "Plan" view (`client/workbench/query/query_plan_view.ts` and `.tsx`).

The planner records the reasons as notes while it plans (`plan_notes.ts`), so an explanation can't disagree with what a run does. The reason codes and their messages live in `plan_notes.ts` (`PlanNoteReason`, `REASON_MESSAGES`); tools and tests match on the codes, so keep them stable. A new planner bail-out needs a reason code with a message and a test case that asserts it.

## Measurements

KV vs Wasm on the benchmark space (`browser-bench` harness, seeded the same way for both engines):

| | KV | Wasm |
|---|---|---|
| Seeding (Chromium) | 387 s | 15 s |
| Linked Mentions, cold (Chromium) | 994 ms | 12 ms |
| Linked Tasks, cold (Chromium) | 602 ms | 7 ms |
| Top 20 due tasks, cold (Chromium) | 180 ms | 1 ms |
| Task × project join (Chromium) | did not finish in 18 min | 4 ms |
| Linked Mentions (WebKit) | 6.3 s | 18 ms |
| Linked Mentions (iOS Simulator Safari) | 8.5 s | 87 ms |

After the performance commits:

- Cold boot in Chromium: 73–93 ms → 41–50 ms; in the iOS Simulator: 207–368 ms → 55–215 ms (noisy).
- With slim WAL records: batch writes 12.9–17.6 s → 8.2 s, compaction 0.64–0.94 s → 0.1 s.
- No measurable gain from IndexedDB `durability: "relaxed"`, JSON-string payloads, or skipping the duplicate check.

iOS was only tested with the index-engine harness in Safari in the Simulator and by loading a test space there, not on a real device.

## Testing by hand

A generator for a large, interlinked test space lives outside version control (`tmp/gen-test-space.mjs`, ignored; run `node tmp/gen-test-space.mjs <folder> [notes]`): 300 people, 200 projects, 3,000 journal days and 6,000 notes, plus a `Test Queries` page with urgent tasks, soonest due, tasks per project, active priority-1 projects, a task × project join, pages per tag and recent changes. Serve it with a `spaces.json` pointing at the folder and an empty `users.json`:

```
./target/release/silverbullet -p 3311 <dataroot>
```

In the iOS Simulator use `http://127.0.0.1:3311`, not `localhost`.

## Known issues

- `reportError` throws "Cannot read properties of undefined (reading 'flashNotification')" when an error is reported before the UI exists. Not yet checked on `main`.
- `workbench_configuration.test.ts` is flaky.
- Query widgets that render during a full reindex were once seen to show "No results" and stay that way when indexing finished, after moving the test space. Not reproduced since, on this branch or on `main` (e86924060), in Chromium with and without the service worker: on a fresh client with a generated 5,502-page space opened on its `Test Queries` page, with a manual reindex followed by opening a page of widgets, and with a reindex run from another tab. In each case the widgets fill in once indexing ends. A related cross-tab cause is fixed: a tab that fell behind another tab's reindex (backgrounded past a compaction, or after a clear or epoch change) reloads its engine from IndexedDB, and used to announce only the WAL tail's tags, so most widgets were never refreshed. A reload is now a `fullReload` event, and `ObjectIndex` treats it as every tag changed.

## Next steps

Roughly in order:

1. **Real-device iOS test.** Serve over HTTPS (service worker and crypto need it) and measure cold boot, memory and query latency on an iPhone, including a Home Screen PWA, and with Lockdown Mode on (it can disable WebAssembly, which puts the client on the slow KV fallback).
2. **Measure a full reindex** of a large space end to end in the real app, not just the harness.
3. **Further boot work:** decode snapshot packs as they are read instead of after all are read; tighten the section decode loop.
4. **Memory:** measure steady-state memory against the ~25–35 MB target at 25k pages and cut where it's over.
5. **Merge into Core `main`**, then commit the app repo's doc updates (`ARCHITECTURE.md`, `AGENTS.md`, `SERVER_INVARIANTS.md`).
6. **Rebase the Lua compiler branch** onto this one once merged.
7. **Milestone 2: Pro's Node runtime runs the native engine in its Rust host.** Pro's host runs `silverbullet-index` natively, one engine per space, and its Node workers reach it through an `IndexTransport` over the host pipe (`HostIndexTransport`), so `ObjectIndex` keeps its validation, transforms and tag decorations. Pro keeps the index in the space's `store.redb`: the engine's snapshot sections, and one record per object in `index_objects`, keyed by (page, tag, ref). The Rust host reads the matching objects from `index_objects` and streams them to the workers as rows in bounded batches. Pro's KV index and its memoized scans are gone. In Core, `KvIndexTransport` stays: it is the browser's fallback when the Wasm engine can't start, and what tests run by default. (The earlier ideas of a native engine in Desktop's backend, `/.index/query` and `/.index/snapshot`, and an HTTP transport for thin clients are dropped.)
