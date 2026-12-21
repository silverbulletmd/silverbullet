// Lazy `space-lua` blocks (`-- lazy: true`): instead of running at boot, a
// lazy block gets placeholders at the names it defines, and runs on the first
// use of any of them. One LazyRegistry per environment keeps the placeholders
// and the loads.
//
// Placeholders:
// - a function: a LazyFunction, callable, carrying the function's doc info;
// - a table: an empty LuaTable whose metatable loads, then forwards to the
//   real table;
// A function placeholder forwards to whatever sits at the name when it is
// called: the block's definition, or an override set meanwhile. A table
// placeholder settles when its block loads: from then on its metatable
// forwards synchronously to the table at the name then, so a copy captured
// before the load (`local labels = kit.labels`) stays cheap. A block that
// loaded keeps serving its placeholders after a reload retired its registry.
//
// A block's chunk is ordinary code, so its run overwrites its names. A name
// set to something else after the placeholders went in (an override) is put
// back once the run ends, however it ends; while the block's top-level code
// runs, all code sees its definitions there. A run that ends after a reload
// retired the registry leaves its names as they were before it. A slot that
// held another block's placeholder gets that block's definition back if the
// other block loaded meanwhile (two blocks may define the same name).
//
// Per block the registry keeps one BlockEntry: the block, its load state,
// and the placeholders to settle once it loaded.
//
// When a block starts loading, the registry preloads the blocks it uses
// (its `uses` matched against the names each block defines), and theirs in
// turn: fetched and parsed in parallel, so a chain of first uses only runs
// them, rather than waiting on one fetch after another.
import type { LuaFunctionInfo } from "../../plug-api/types/index.ts";
import type { ASTCtx } from "./ast.ts";
import {
  pathKey,
  type DefinedName,
  type LazyDefines,
} from "./compiler/defines.ts";
import {
  convertsToJSFunction,
  type ILuaFunction,
  LuaBuiltinFunction,
  LuaEnv,
  LuaFunction,
  LuaRuntimeError,
  LuaStackFrame,
  LuaTable,
  type LuaValue,
  luaCall,
  luaGet,
  luaLen,
  luaSet,
} from "./runtime.ts";

export type LazyBlock = {
  ref: string; // ToolBlock.ref
  defines: LazyDefines;
  /**
   * Fetches the block's code; resolves to what runs its chunk. Preloading
   * calls it ahead of the load, which then runs what it resolved to.
   */
  load: () => Promise<RunChunk>;
};

/** Runs a lazy block's fetched chunk */
export type RunChunk = (sf: LuaStackFrame) => Promise<void>;

// The sf.threadLocal key holding the refs of the blocks a frame runs inside,
// so a block using its own names while it runs doesn't wait for itself
const LOADING_THREAD_LOCAL = "_LAZY_LOADING";

type Container = LuaTable | LuaEnv;

/** A name's slot: the container it lives in, its key, what it holds */
type Slot = { container: Container; key: string; value: LuaValue };

/** A block's name (dotted) with its slot */
type NamedSlot = Slot & { name: string };

type BlockState =
  | { kind: "pending" }
  | { kind: "loading"; promise: Promise<void> }
  | { kind: "loaded" };

/** What the registry keeps per installed block */
type BlockEntry = {
  block: LazyBlock;
  state: BlockState;
  // The fetch a preload started, for the load to run
  fetch?: Promise<RunChunk>;
  // A concurrent run may need to restore a definition after replacing its placeholder.
  defined?: Map<string, LuaValue>;
  // Table placeholders and their paths, to settle once it loaded
  tableSlots: [LuaTable, string[]][];
  placeholders: Map<string, LuaTable | LazyFunction>;
};

class LazyFunction implements ILuaFunction {
  private readonly placeholderInfo: LuaFunctionInfo;
  // What a call went through to: a JS copy of this placeholder (see below)
  // outlives it, and then describes the real function
  private resolved?: LuaFunction;
  // Handed to JS (a tag's renderFrontmatter in config, say), it is a function
  readonly [convertsToJSFunction] = true;

  constructor(
    readonly registry: LazyRegistry,
    readonly ref: string,
    private readonly path: string[],
    info: Partial<LuaFunctionInfo> | undefined,
  ) {
    this.placeholderInfo = { kind: "lua", name: path.join("."), ...info };
  }

  get info(): LuaFunctionInfo {
    return this.resolved?.info ?? this.placeholderInfo;
  }

  call(sf: LuaStackFrame, ...args: LuaValue[]): Promise<LuaValue> {
    return this.registry.real(this.ref, this.path, sf).then((fn) => {
      if (fn instanceof LuaFunction) this.resolved = fn;
      return luaCall(fn, args, (sf.astCtx ?? {}) as ASTCtx, sf);
    });
  }

  asString(): string {
    return `<lazy function ${this.path.join(".")}>`;
  }

  toString(): string {
    return this.asString();
  }
}

export class LazyRegistry {
  private retired = false;
  private readonly entries = new Map<string, BlockEntry>();
  // Table placeholders, by the ref of their block
  private readonly tables = new WeakMap<LuaTable, string>();
  // Each defined path → the ref of the block defining it; built on
  // the first load after an install
  private nameIndex: Map<string, string> | undefined;

  constructor(private readonly env: LuaEnv) {}

  /**
   * Places placeholders; creates missing namespace tables; returns false
   * (install nothing) when a namespace path is blocked by a non-table value
   * or any initializer needs ordinary eager assignment semantics.
   */
  install(block: LazyBlock): boolean {
    if (this.retired || !this.canInstall(block.defines)) return false;
    const { ref, defines } = block;
    const entry: BlockEntry = {
      block,
      state: { kind: "pending" },
      tableSlots: [],
      placeholders: new Map(),
    };
    this.entries.set(ref, entry);
    for (const ns of defines.namespaces) this.walk(ns, true);
    for (const name of defines.names) {
      const container = this.walk(name.path.slice(0, -1), true) as Container;
      this.place(entry, container, name);
    }
    this.nameIndex = undefined;
    return true;
  }

  isPlaceholderOf(value: unknown, ref: string): boolean {
    if (value instanceof LazyFunction) {
      return value.registry === this && value.ref === ref;
    }
    return value instanceof LuaTable && this.tables.get(value) === ref;
  }

  /**
   * Runs the block once; concurrent callers share one Promise; a failure
   * clears it so the next use retries.
   */
  ensureLoaded(ref: string, sf: LuaStackFrame): Promise<void> {
    const entry = this.entries.get(ref);
    // Loaded before a reload retired this registry: still usable
    if (entry?.state.kind === "loaded") return Promise.resolve();
    if (this.retired) {
      return Promise.reject(loadError(ref, "the space was reloaded", sf));
    }
    if (loadingRefs(sf).has(ref)) return Promise.resolve();
    if (!entry) {
      return Promise.reject(loadError(ref, "it is not installed", sf));
    }
    if (entry.state.kind === "loading") return entry.state.promise;
    // Registered before the work starts, so a synchronous failure clears it
    const promise = Promise.resolve().then(() => this.load(entry, sf));
    entry.state = { kind: "loading", promise };
    this.prefetchUses(ref);
    return promise;
  }

  /**
   * Preloads, once each, the blocks block `ref` uses and theirs in turn
   * that aren't loaded or loading. A used path matches the block defining
   * its longest prefix.
   */
  private prefetchUses(ref: string) {
    if (!this.nameIndex) {
      this.nameIndex = new Map();
      for (const [r, { block }] of this.entries) {
        for (const n of block.defines.names)
          this.nameIndex.set(pathKey(n.path), r);
      }
    }
    const index = this.nameIndex;
    const seen = new Set([ref]);
    const queue = [ref];
    while (queue.length > 0) {
      const uses = this.entries.get(queue.pop()!)?.block.defines.uses ?? [];
      for (const path of uses) {
        for (let i = path.length; i > 0; i--) {
          const used = index.get(pathKey(path.slice(0, i)));
          if (used === undefined) continue;
          if (!seen.has(used)) {
            seen.add(used);
            queue.push(used);
          }
          break;
        }
      }
    }
    for (const r of seen) {
      const entry = this.entries.get(r)!;
      if (r === ref || entry.state.kind !== "pending" || entry.fetch) {
        continue;
      }
      entry.fetch = fetchOf(entry.block);
      // Only a head start: the load itself reports any problem
      entry.fetch.catch(() => {});
    }
  }

  /**
   * Stops this registry: later loads of blocks not loaded yet throw, and a
   * run finishing after a reload leaves nothing written into its env.
   * Loaded blocks stay usable.
   */
  retire(): void {
    this.retired = true;
  }

  private async load(entry: BlockEntry, sf: LuaStackFrame): Promise<void> {
    const { block } = entry;
    const { ref } = block;
    try {
      const fetch = entry.fetch ?? fetchOf(block);
      entry.fetch = undefined;
      const runChunk = await fetch;
      if (this.retired) throw new Error("the space was reloaded");
      await this.runRestoring(entry, runChunk, sf);
      if (this.retired) throw new Error("the space was reloaded");
    } catch (e: any) {
      entry.state = { kind: "pending" };
      throw loadError(ref, e?.message ?? String(e), sf, e);
    }
    entry.state = { kind: "loaded" };
    this.settleTables(entry);
  }

  /**
   * Runs the block's chunk, then puts back what its names held right before
   * (overrides on success, everything on failure or retirement), however the run ends.
   */
  private async runRestoring(
    entry: BlockEntry,
    runChunk: RunChunk,
    sf: LuaStackFrame,
  ) {
    const { ref } = entry.block;
    const before = this.slots(entry.block);
    let ran = false;
    try {
      // The block's own frame: it knows it is running
      const threadLocal = new LuaEnv(sf.threadLocal);
      threadLocal.setLocal(
        LOADING_THREAD_LOCAL,
        new Set([...loadingRefs(sf), ref]),
      );
      await runChunk(new LuaStackFrame(threadLocal, sf.astCtx, sf));
      ran = !this.retired;
    } finally {
      // Before putting back: another block's run may restore these
      if (ran) {
        entry.defined = new Map(
          this.slots(entry.block).map((s) => [s.name, s.value]),
        );
      }
      for (const { container, key, value, name } of before) {
        if (ran && value === entry.placeholders.get(name)) continue;
        write(container, key, this.restored(value, name));
      }
    }
  }

  /**
   * What to put back for `value` at `name`: another block's placeholder
   * gives way to that block's definition once that block ran.
   */
  private restored(value: LuaValue, name: string): LuaValue {
    const other =
      value instanceof LazyFunction && value.registry === this
        ? value.ref
        : value instanceof LuaTable
          ? this.tables.get(value)
          : undefined;
    if (other === undefined) return value;
    const defined = this.entries.get(other)?.defined;
    return defined?.has(name) ? defined.get(name) : value;
  }

  /**
   * Points each table placeholder of a loaded block straight at the table
   * now at its name. One whose name holds no table (or a placeholder) keeps
   * forwarding through `real`, which reports what's wrong on use.
   */
  private settleTables(entry: BlockEntry) {
    for (const [placeholder, path] of entry.tableSlots) {
      const value = this.lookup(path)?.value;
      if (value instanceof LuaTable && !this.tables.has(value)) {
        placeholder.metatable = settledMetatable(value, this.env);
      }
    }
    entry.tableSlots = [];
  }

  /** The slots of the block's names whose container exists, as they are */
  private slots(block: LazyBlock): NamedSlot[] {
    const found: NamedSlot[] = [];
    for (const { path } of block.defines.names) {
      const slot = this.lookup(path);
      if (slot) found.push({ ...slot, name: pathKey(path) });
    }
    return found;
  }

  /** Whether a slot of block `ref` holds something: not nil, not its placeholder */
  private isReal(value: LuaValue, ref: string): boolean {
    return (
      value !== null && value !== undefined && !this.isPlaceholderOf(value, ref)
    );
  }

  /** Walks to the container of `path` without creating; reads the last key */
  private lookup(path: string[]): Slot | undefined {
    const container = this.walk(path.slice(0, -1), false);
    if (container === null || container === "blocked") return undefined;
    const key = path[path.length - 1];
    return { container, key, value: read(container, key) };
  }

  /** Checks a block's names can all be placed, without changing anything */
  private canInstall(defines: LazyDefines): boolean {
    if (defines.names.length === 0) return false;
    // Containers that will be tables once the namespaces exist
    const namespaces = new Set<string>();
    for (const ns of defines.namespaces) {
      if (this.walk(ns, false) === "blocked") return false;
      for (let i = 1; i <= ns.length; i++) {
        namespaces.add(pathKey(ns.slice(0, i)));
      }
    }
    for (const { path, kind } of defines.names) {
      const containerPath = path.slice(0, -1);
      const container = this.walk(containerPath, false);
      if (container === "blocked") return false;
      if (container === null && !namespaces.has(pathKey(containerPath))) {
        return false;
      }
      if (kind === "value") return false;
    }
    return true;
  }

  /**
   * The table (or env) at `path`; null when a part is missing (created with
   * `create`), "blocked" when a part is not a plain table.
   */
  private walk(path: string[], create: boolean): Container | null | "blocked" {
    let container: Container = this.env;
    for (const key of path) {
      let v = read(container, key);
      if (v === null || v === undefined) {
        if (!create) return null;
        v = new LuaTable();
        write(container, key, v);
      } else if (!(v instanceof LuaTable) || this.tables.has(v)) {
        return "blocked";
      }
      container = v;
    }
    return container;
  }

  private place(entry: BlockEntry, container: Container, name: DefinedName) {
    const { ref } = entry.block;
    const key = name.path[name.path.length - 1];
    let placeholder: LuaTable | LazyFunction;
    if (name.kind === "function") {
      placeholder = new LazyFunction(this, ref, name.path, name.info);
    } else {
      const table = new LuaTable();
      table.metatable = forwardingMetatable(
        (sf) => this.real(ref, name.path, sf),
        this.env,
      );
      this.tables.set(table, ref);
      entry.tableSlots.push([table, name.path]);
      placeholder = table;
    }
    entry.placeholders.set(pathKey(name.path), placeholder);
    write(container, key, placeholder);
  }

  /** What sits at `path` once block `ref` loaded (a placeholder's target) */
  async real(
    ref: string,
    path: string[],
    sf: LuaStackFrame,
  ): Promise<LuaValue> {
    await this.ensureLoaded(ref, sf);
    const value = this.lookup(path)?.value;
    if (!this.isReal(value, ref)) {
      throw new LuaRuntimeError(
        `Lazy script ${ref} did not define ${path.join(".")}`,
        sf,
      );
    }
    return value;
  }
}

function forwardingMetatable(
  real: (sf: LuaStackFrame) => Promise<LuaValue>,
  env: LuaEnv,
): LuaTable {
  const mt = new LuaTable();
  void mt.rawSet(
    "__index",
    new LuaBuiltinFunction((sf, _t, k) =>
      real(sf).then((t) => luaGet(t, k, sf.astCtx, sf)),
    ),
  );
  void mt.rawSet(
    "__newindex",
    new LuaBuiltinFunction((sf, _t, k, v) =>
      real(sf).then((t) => luaSet(t, k, v, sf)),
    ),
  );
  void mt.rawSet(
    "__len",
    new LuaBuiltinFunction((sf, _t) => real(sf).then((t) => luaLen(t, sf))),
  );
  void mt.rawSet(
    "__pairs",
    new LuaBuiltinFunction((sf, _t) =>
      real(sf).then((t) =>
        luaCall(env.get("pairs"), [t], (sf.astCtx ?? {}) as ASTCtx, sf),
      ),
    ),
  );
  return mt;
}

/** A settled table placeholder's metatable: forwards to `real` synchronously */
function settledMetatable(real: LuaTable, env: LuaEnv): LuaTable {
  const mt = new LuaTable();
  void mt.rawSet("__index", real);
  void mt.rawSet("__newindex", real);
  void mt.rawSet("__len", new LuaBuiltinFunction((sf) => luaLen(real, sf)));
  void mt.rawSet(
    "__pairs",
    new LuaBuiltinFunction((sf) =>
      luaCall(env.get("pairs"), [real], (sf.astCtx ?? {}) as ASTCtx, sf),
    ),
  );
  return mt;
}

function read(container: Container, key: string): LuaValue {
  return container instanceof LuaEnv
    ? container.get(key)
    : container.rawGet(key);
}

function write(container: Container, key: string, value: LuaValue) {
  if (container instanceof LuaEnv) void container.set(key, value);
  else void container.rawSet(key, value);
}

/** The block's fetch; a synchronous throw rejects it */
function fetchOf(block: LazyBlock): Promise<RunChunk> {
  return Promise.resolve().then(() => block.load());
}

function loadingRefs(sf: LuaStackFrame): Set<string> {
  return (sf.threadLocal.get(LOADING_THREAD_LOCAL) as Set<string>) ?? new Set();
}

function loadError(
  ref: string,
  message: string,
  sf: LuaStackFrame,
  cause?: Error,
): LuaRuntimeError {
  return new LuaRuntimeError(
    `Could not load lazy script ${ref}: ${message}`,
    sf,
    cause,
  );
}
