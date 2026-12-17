import {
  encodeRef,
  parseToRef,
  type Ref,
} from "@silverbulletmd/silverbullet/lib/ref";
import type {
  CompiledBundles,
  UploadEntry,
  UploadResult,
} from "./compiled_bundles.ts";
import { recordMeasure } from "./lib/perf.ts";
import type { System } from "./plugos/system.ts";
import type { ASTCtx } from "./space_lua/ast.ts";
import {
  BUSY_LIMIT_DEFAULT_MS,
  type LuaBudget,
  LuaBudgetStopped,
  makeLuaBudget,
} from "./space_lua/budget.ts";
import {
  type BudgetNotifier,
  offerStopNotification,
} from "./space_lua/budget_ui.ts";
import {
  type ChunkEntry,
  compileChunkEntry,
  entryId,
} from "./space_lua/compiler/chunk_entry.ts";
import { runChunk } from "./space_lua/compiler/compile.ts";
import * as rt from "./space_lua/compiler/rt.ts";
import { LazyRegistry } from "./space_lua/lazy.ts";
import { parseBlock } from "./space_lua/parse.ts";
import {
  isQuarantined,
  quarantine,
  reconcileQuarantine,
} from "./space_lua/quarantine.ts";
import {
  LuaEnv,
  LuaFunction,
  LuaRuntimeError,
  LuaStackFrame,
  luaFunctionInfo,
} from "./space_lua/runtime.ts";
import { recordLuaSource } from "./space_lua/source_registry.ts";
import { buildLuaEnv } from "./space_lua_api.ts";
import {
  analyzeDefines,
  decodeDefines,
  encodeDefines,
  type LazyDefines,
} from "./space_lua/compiler/defines.ts";
import type { LazyBlock } from "./space_lua/lazy.ts";
import type { ToolBlock } from "./tooling.ts";

/** How running a space script went. */
export type ScriptOutcome =
  | { status: "loaded" }
  | { status: "failed"; error: unknown }
  /** Stopped by the budget during this load, and so quarantined from the next. */
  | { status: "stopped" };

/**
 * A space script in the last load. A quarantined script was skipped, and a
 * lazy one (`ToolBlock.lazy`) waits for its first use, so neither has a run
 * time; the others record how long their run (or lazy load) took.
 */
export type ScriptRecord = {
  ref: string;
  source: string;
  priority: number;
  /** Runs in the early boot pre-pass too (`ToolBlock.boot`). */
  boot: boolean;
} & (
  | (ScriptOutcome & { ms: number })
  | { status: "quarantined" }
  | { status: "lazy" }
);

export type ScriptStatus = ScriptRecord["status"];

/** A script that ran in the last load, so it has a run time. */
export function hasRun(
  r: ScriptRecord,
): r is Extract<ScriptRecord, { ms: number }> {
  return r.status !== "quarantined" && r.status !== "lazy";
}

/** A compiled chunk ready to run (see compile.ts runChunk). */
export type CompiledScript = {
  factory: Parameters<typeof runChunk>[0];
  ctx: ASTCtx;
};

/** A script compiled in this load, to upload for the space bundle. */
type PendingUpload = {
  id: string;
  page: string;
  code: string;
  source: () => string | undefined;
  /** A lazy block's defined names (encodeDefines) */
  defines?: string;
};

/**
 * A script's chunk as a bundle has it (`entry`), and whether compiling it
 * here instead uploads it (`defines` for a lazy block).
 */
export type ScriptChunk = {
  entry?: ChunkEntry;
  upload: false | { defines?: string };
};

/** One load of the space's scripts, in load order. */
export type ScriptLoad = {
  scripts: ScriptRecord[];
  loadedAt: number;
  ms: number;
};

/** Why load listeners hear of a load: a reload, or a lazy block's run. */
export type LoadCause = "reload" | "lazy-loaded" | "lazy-failed";

/**
 * A load listener calling `fn` on all but a lazy block's successful load,
 * which defines functions and tables, not configuration or failure counts.
 */
export function unlessLazyLoad(
  fn: () => void,
): (load: ScriptLoad, cause: LoadCause) => void {
  return (_load, cause) => {
    if (cause !== "lazy-loaded") fn();
  };
}

export class SpaceLuaEnvironment {
  env: LuaEnv;
  /**
   * The last completed load, replaced whole when a reload finishes and when
   * one of its lazy blocks runs.
   */
  lastLoad: ScriptLoad | undefined;
  private sources = new Map<string, string>();
  private listeners = new Set<(load: ScriptLoad, cause: LoadCause) => void>();
  private live?: ScriptExecution;
  private generation = 0;
  private readonly uploads: UploadQueue;
  get uploading() {
    return this.uploads.uploading;
  }
  constructor(
    private system: System<any>,
    private notifier?: () => BudgetNotifier | undefined,
    /** Compiled Space Lua bundles (skips parse and codegen). */
    private bundles?: () => Promise<CompiledBundles>,
    /** Uploads scripts compiled here for the space bundle. */
    upload?: (entries: UploadEntry[]) => Promise<UploadResult | undefined>,
  ) {
    this.env = buildLuaEnv(system);
    this.uploads = new UploadQueue(upload);
  }

  sourceFor(ref: string): string | undefined {
    return this.sources.get(ref);
  }

  /**
   * Called when a reload finishes (`reload`) and when a lazy block's run
   * replaces its record (`lazy-loaded`, `lazy-failed`). A lazy load defines
   * functions and tables, not configuration: most listeners skip
   * `lazy-loaded`, the scripts view hears it to show the block loaded.
   */
  onLoad(fn: (load: ScriptLoad, cause: LoadCause) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private publish(load: ScriptLoad, cause: LoadCause) {
    this.lastLoad = load;
    this.sources = new Map(load.scripts.map((s) => [s.ref, s.source]));
    for (const fn of this.listeners) fn(load, cause);
  }

  async reload(allScripts: ToolBlock[]) {
    const generation = ++this.generation;
    const start = performance.now();
    let bundles: CompiledBundles | undefined;
    try {
      bundles = await this.bundles?.();
    } catch (e) {
      console.error("[Lua] Could not load compiled bundles:", e);
    }
    if (generation !== this.generation) return;
    reconcileQuarantine(allScripts.map((script) => script.ref));
    const load = new ScriptExecution(
      buildLuaEnv(this.system),
      bundles,
      this.live?.used,
      this.uploads,
      this.notifier,
      (outcome) => {
        if (this.live !== load || !this.lastLoad) return;
        this.publish(
          { ...this.lastLoad, scripts: [...load.records] },
          outcome.status === "loaded" ? "lazy-loaded" : "lazy-failed",
        );
        load.flush();
      },
    );
    await load.run(allScripts, start, () => generation === this.generation);
    if (generation !== this.generation) {
      load.registry.retire();
      return;
    }
    this.live?.registry.retire();
    this.live = load;
    this.env = load.env;
    void bundles?.keepOffline();
    this.publish(
      {
        scripts: [...load.records],
        loadedAt: Date.now(),
        ms: performance.now() - start,
      },
      "reload",
    );
    load.flush();
  }
}

class UploadQueue {
  constructor(
    readonly upload?: (
      entries: UploadEntry[],
    ) => Promise<UploadResult | undefined>,
  ) {}
  readonly uploaded = new Set<string>();
  uploading: Promise<void> = Promise.resolve();
  send(pending: PendingUpload[]) {
    if (!this.upload || pending.length === 0) return;
    const upload = this.upload;
    const previous = this.uploading;
    this.uploading = (async () => {
      await previous;
      // Building entries takes a while: let what waits on the load go first
      await new Promise((resolve) => setTimeout(resolve, 0));
      const entries: UploadEntry[] = [];
      const ids: string[] = [];
      for (const p of pending) {
        let source: string | undefined;
        try {
          source = p.source();
        } catch (e) {
          // Skipped (and not tried again this session); the rest still go
          console.warn(`[Lua] Could not prepare ${p.id} for upload:`, e);
          this.uploaded.add(p.id);
          continue;
        }
        if (source === undefined) {
          // Its constants can't be stored: there's nothing to upload
          this.uploaded.add(p.id);
        } else {
          entries.push({
            page: p.page,
            code: p.code,
            source,
            ...(p.defines !== undefined ? { defines: p.defines } : {}),
          });
          ids.push(p.id);
        }
      }
      if (entries.length === 0) return;
      try {
        const result = await upload(entries);
        // Accepted or refused, not sent again; a failed upload is retried
        // when a later load compiles the script again
        for (const id of ids) this.uploaded.add(id);
        if (result?.refused.length) {
          console.info(
            `[Lua] Server refused ${result.refused.length} compiled scripts:`,
            result.refused,
          );
        }
      } catch (e) {
        console.warn("[Lua] Could not upload compiled scripts:", e);
      }
    })();
  }
}

class ScriptExecution {
  readonly registry: LazyRegistry;
  readonly records: ScriptRecord[] = [];
  readonly used = new Map<string, CompiledScript>();
  private pendingUploads = new Map<string, PendingUpload>();
  constructor(
    readonly env: LuaEnv,
    private readonly bundles: CompiledBundles | undefined,
    private previous: Map<string, CompiledScript> | undefined,
    private readonly uploads: UploadQueue,
    private readonly notifier: (() => BudgetNotifier | undefined) | undefined,
    private readonly ran: (outcome: ScriptOutcome) => void,
  ) {
    this.registry = new LazyRegistry(env);
  }
  flush() {
    this.uploads.send([...this.pendingUploads.values()]);
    this.pendingUploads.clear();
  }
  private offerStop(script: ToolBlock, budget: LuaBudget) {
    const notifier = this.notifier?.();
    if (!notifier) {
      return;
    }
    offerStopNotification(
      notifier,
      `Lua script ${script.ref} has been running for a while`,
      budget,
      () => quarantine(script.ref, script.code),
    );
  }

  private compiledChunk(
    script: ToolBlock,
    id: string,
    chunk: ScriptChunk,
  ): CompiledScript {
    const key = compiledKey(id, script);
    const known = this.used.get(key) ?? this.previous?.get(key);
    if (known) {
      // Parsing records the source; error frames and source maps need it
      recordLuaSource(script.ref, script.code);
      this.used.set(key, known);
      return known;
    }
    if (chunk.entry) {
      try {
        const compiled = chunk.entry(rt, script.ref, script.code);
        recordLuaSource(script.ref, script.code);
        this.used.set(key, compiled);
        return compiled;
      } catch (e) {
        console.error(`[Lua] Bundled script ${script.ref} failed to load:`, e);
      }
    }
    const ast = parseBlock(script.code, { ref: script.ref });
    const { factory, ctx, source } = compileChunkEntry(ast, script.code);
    const compiled = { factory, ctx };
    this.used.set(key, compiled);
    if (
      this.uploads.upload &&
      chunk.upload &&
      !this.uploads.uploaded.has(id) &&
      !shipsWithBuild(script.page)
    ) {
      this.pendingUploads.set(id, {
        id,
        page: script.page,
        code: script.code,
        source,
        defines: chunk.upload.defines,
      });
    }
    return compiled;
  }

  /**
   * Runs one script in `env` with its own budget, logging a failure the way
   * script loading always has. `tl`: the frame's thread-local env.
   */
  private async runScript(
    script: ToolBlock,
    id: string,
    tl: LuaEnv,
    source: ScriptChunk,
  ): Promise<ScriptOutcome> {
    try {
      const chunk = this.compiledChunk(script, id, source);
      const scriptEnv = new LuaEnv(this.env);
      const budget = makeLuaBudget({
        busyLimitMs: BUSY_LIMIT_DEFAULT_MS,
        onLimit: (b) => this.offerStop(script, b),
      });
      const sf = new LuaStackFrame(tl, chunk.ctx, undefined, undefined, {
        closeStack: undefined,
        budget,
      });
      try {
        await runChunk(chunk.factory, chunk.ctx, scriptEnv, sf);
      } finally {
        budget.finished = true;
      }
      return { status: "loaded" };
    } catch (e: any) {
      if (e instanceof LuaBudgetStopped) {
        console.info(`Script ${script.ref} stopped by the user`);
        return { status: "stopped" };
      }
      const origin =
        e instanceof LuaRuntimeError ? resolveASTReference(e.sf.astCtx!) : null;
      if (origin) {
        console.error(
          `Error evaluating script: ${e.message} at [[${encodeRef(origin)}]]`,
          e,
        );
      } else {
        console.error(
          `Error evaluating script: ${e.message} for script: ${script.code}`,
          e,
        );
      }
      return { status: "failed", error: e };
    }
  }

  private async lazyChunk(
    script: ToolBlock,
    id: string,
    defines: LazyDefines,
  ): Promise<ScriptChunk> {
    const { bundles } = this;
    let entry: ChunkEntry | undefined;
    if (
      !this.previous?.has(compiledKey(id, script)) &&
      !this.used.has(compiledKey(id, script))
    ) {
      try {
        entry = (await bundles?.loadLazy(id)) ?? bundles?.get(id);
      } catch (e) {
        console.error(`[Lua] Could not load lazy script ${script.ref}:`, e);
      }
    }
    const listed = entry !== undefined || bundles?.lazyInfo(id) !== undefined;
    return {
      entry,
      upload: listed ? false : { defines: encodeDefines(defines) },
    };
  }

  private lazyBlock(
    script: ToolBlock,
    id: string,
    defines: LazyDefines,
    index: number,
  ): LazyBlock {
    const record = this.records[index];
    return {
      ref: script.ref,
      defines,
      load: async () => {
        const fetchStart = performance.now();
        const chunk = await this.lazyChunk(script, id, defines);
        const fetchMs = performance.now() - fetchStart;
        return async (sf) => {
          const start = performance.now();
          // Keeps the frame's loading state (lazy.ts)
          const tl = new LuaEnv(sf.threadLocal);
          tl.setLocal("_GLOBAL", this.env);
          const outcome = await this.runScript(script, id, tl, chunk);
          const end = performance.now();
          recordMeasure(`sb:lua-lazy:${script.ref}`, start, end);
          // Fetch and run, without any wait between them
          const ms = fetchMs + end - start;
          this.records[index] = { ...record, ...outcome, ms };
          this.ran(outcome);
          if (outcome.status === "failed") throw outcome.error;
          if (outcome.status === "stopped")
            throw new Error("stopped by the user");
        };
      },
    };
  }
  async run(
    allScripts: ToolBlock[],
    totalStart: number,
    current: () => boolean,
  ) {
    const { records, env, registry, bundles } = this;
    try {
      const tl = new LuaEnv();
      tl.setLocal("_GLOBAL", env);
      for (const script of allScripts) {
        if (!current()) return;
        const base = {
          ref: script.ref,
          source: script.code,
          priority: script.priority,
          boot: script.boot,
        };
        if (isQuarantined(script.ref, script.code)) {
          records.push({ ...base, status: "quarantined" });
          continue;
        }
        const id = entryId(script.page, script.code);
        let chunk: ScriptChunk = { entry: bundles?.get(id), upload: {} };
        if (script.lazy) {
          const defines = lazyDefines(script, id, bundles);
          if (defines) {
            // Installed in its place in the order, so priorities hold
            records.push({ ...base, status: "lazy" });
            const index = records.length - 1;
            const block = this.lazyBlock(script, id, defines, index);
            if (registry.install(block)) continue;
            records.pop();
            // Nothing to install: it runs now, as any script, as a lazy
            // block (so its code is in a chunk file, not the bundle)
            chunk = await this.lazyChunk(script, id, defines);
          }
        }
        const scriptStart = performance.now();
        const outcome = await this.runScript(script, id, tl, chunk);
        const ms = performance.now() - scriptStart;
        recordMeasure(
          `sb:lua-script:${script.ref}`,
          scriptStart,
          scriptStart + ms,
        );
        records.push({ ...base, ...outcome, ms });
      }

      const slowest = records
        .filter(hasRun)
        .filter((r) => r.ms >= 2)
        .sort((a, b) => b.ms - a.ms)
        .slice(0, 3)
        .map((r) => `${r.ref} ${r.ms.toFixed(1)}ms`)
        .join(", ");
      console.debug(
        `[Lua] Loaded ${allScripts.length} scripts in ${Math.round(
          performance.now() - totalStart,
        )}ms${slowest ? ` (slowest: ${slowest})` : ""}`,
      );
    } catch (e: any) {
      console.error("Error reloading Lua scripts:", e.message);
    } finally {
      this.previous = undefined;
    }
  }
}

function lazyDefines(
  script: ToolBlock,
  id: string,
  bundles: CompiledBundles | undefined,
): LazyDefines | undefined {
  const info = bundles?.lazyInfo(id);
  const listed = info && decodeDefines(info.defines);
  if (listed) return listed;
  try {
    return analyzeDefines(parseBlock(script.code, { ref: script.ref }));
  } catch {
    // Run eagerly, which reports the error as for any script
    return undefined;
  }
}

/** A compiled chunk's key in `compiled`: its entry id and block ref */
function compiledKey(id: string, script: ToolBlock): string {
  return `${id}\n${script.ref}`;
}

/**
 * Whether a page ships with the client build (everything in
 * `libraries/Library/`). Its scripts are in the Std bundle and nobody may
 * write its pages, so the server would refuse them: never uploaded.
 */
export function shipsWithBuild(page: string): boolean {
  return (
    page === "Library/Std" ||
    page.startsWith("Library/Std/") ||
    page.startsWith("Library/Repository/")
  );
}

export function resolveASTReference(ctx?: ASTCtx): Ref | null {
  if (!ctx?.ref) {
    return null;
  }
  const ref = parseToRef(ctx.ref);
  if (!ref) {
    return null;
  }

  if (ref.details?.type === "position") {
    ref.details.pos =
      (ref.details.pos as number) + "```space-lua\n".length + ctx.from!;
  }

  return ref;
}

export function luaDefinitionRef(fn: unknown): Ref | null {
  const info =
    fn instanceof LuaFunction
      ? fn.info
      : typeof fn === "function"
        ? (fn as typeof fn & { [luaFunctionInfo]?: LuaFunction["info"] })[
            luaFunctionInfo
          ]
        : undefined;
  return info?.kind === "lua" ? resolveASTReference(info.source) : null;
}
