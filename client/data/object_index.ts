import { libraryPageLua } from "@silverbulletmd/silverbullet/lib/library_pages";
import type {
  IndexQueueBody,
  KV,
  KvKey,
} from "@silverbulletmd/silverbullet/type/datastore";
import type {
  FileMeta,
  ObjectValue,
} from "@silverbulletmd/silverbullet/type/index";
import { relationToLink } from "../../plugs/index/link.ts";
import type { Config } from "../config.ts";
import type { EventHook } from "../plugos/hooks/event.ts";
import { validateObject } from "../plugos/syscalls/jsonschema.ts";
import type { Space } from "../space.ts";
import {
  getAggregateSpec,
  getBuiltinAggregateEntries,
} from "../space_lua/aggregates.ts";
import { YIELD_EVERY_MS } from "../space_lua/budget.ts";
import { tagChangedEvent } from "../space_lua/dependencies.ts";
import { parseExpressionString } from "../space_lua/parse.ts";
import {
  ArrayQueryCollection,
  applyQuery,
  type LuaCollectionQuery,
  type LuaQueryCollection,
} from "../space_lua/query_collection.ts";
import {
  jsToLuaValue,
  type LuaEnv,
  LuaStackFrame,
  LuaTable,
  LuaEnv as RuntimeLuaEnv,
} from "../space_lua/runtime.ts";
import type { DataStore } from "./datastore.ts";
import { executeHybridQuery } from "./index_engine/hybrid_executor.ts";
import { KvIndexTransport } from "./index_engine/kv_transport.ts";
import {
  cleanRefKey,
  DESIRED_INDEX_VERSION,
  type IndexEntry,
  type IndexTransport,
  type QueryResponse,
  toWellFormed,
  wellFormedKeys,
} from "./index_engine/query_plan.ts";
import type {
  IndexQueryCollection,
  IndexSourceSpec,
} from "./index_engine/query_planner.ts";
import type { DataStoreMQ } from "./mq.datastore.ts";

// The tag page decorations the index was last built with, so a change re-indexes only the pages with that tag
const tagDecorationsKey = ["$tagDecorations"];

// Bump `DESIRED_INDEX_VERSION` (in index_engine/query_plan.ts) every time a full reindex is needed
const desiredIndexVersion = DESIRED_INDEX_VERSION;

type TagDefinition = {
  tagPage?: string;
  metatable?: any;
  mustValidate?: boolean;
  schema?: any;
  /** The tag's icon, and the default page icon for pages carrying it (except `page`) */
  icon?: string;
  /** Defaults for the `pageDecoration` of every page carrying this tag; its `icon` is ignored */
  pageDecoration?: Record<string, any>;
  validate?: (o: ObjectValue) => Promise<string | null | undefined>;
  transform?: (
    o: ObjectValue,
  ) =>
    | Promise<ObjectValue[] | ObjectValue>
    | ObjectValue[]
    | ObjectValue
    | null;
};

export class ObjectValidationError extends Error {
  constructor(
    message: string,
    readonly object: ObjectValue,
  ) {
    super(message);
  }
}

export class ObjectIndex {
  // True while a wholesale reindex (manual or version-bump) is running in
  // this window
  public rebuildInProgress = false;
  private indexReadyAnnounced = false;
  private readonly transport: IndexTransport;
  private readonly kvTransport?: KvIndexTransport;

  /**
   * How long a memoized full-tag scan stays valid. Same-window index writes
   * invalidate immediately; the TTL bounds staleness from writes made by
   * another window/tab sharing the IndexedDB.
   */
  scanMemoTTLMs = 5000;
  /**
   * The most rows a tag may have for its scan to be memoized and shared. A
   * bigger tag is read from the store by each query, which keeps only the
   * rows it matches, so memory follows the result rather than the tag. For
   * clients with a small heap; unbounded by default.
   */
  scanMemoMaxRows = Number.POSITIVE_INFINITY;
  /** How long a memoized scan runs before it lets input and rendering in. */
  scanYieldEveryMs = YIELD_EVERY_MS;

  // Tags written since the last flush: announced once the batch settles, so a
  // listener never sees a page between clearing and rewriting its objects
  private changedTags = new Set<string>();
  // The engine's whole state was replaced, so any tag may have changed,
  // including tags that no longer exist
  private allTagsChanged = false;
  private flushTimer?: ReturnType<typeof setTimeout>;
  private unsubTransport?: () => void;
  private static readonly TAG_FLUSH_IDLE_MS = 500;

  constructor(
    private ds: DataStore,
    private config: Config,
    private eventHook: EventHook,
    private mq: DataStoreMQ,
    transport?: IndexTransport,
  ) {
    if (transport) {
      this.transport = transport;
      if (transport instanceof KvIndexTransport) {
        transport.setLimits(this);
        this.kvTransport = transport;
      }
    } else {
      const kvTransport = new KvIndexTransport(ds, this, desiredIndexVersion);
      this.transport = kvTransport;
      this.kvTransport = kvTransport;
    }

    this.unsubTransport = this.transport.onChanged((event) => {
      if (event.fullReload) {
        this.allTagsChanged = true;
        this.scheduleTagNotifications(event.changedTags);
      } else if (event.remote && event.changedTags.length > 0) {
        this.scheduleTagNotifications(event.changedTags);
      }
    });

    this.eventHook.addLocalListener("file:deleted", (path: string) => {
      return this.clearFileIndex(path);
    });
    this.eventHook.addLocalListener("mq:emptyQueue:indexQueue", () =>
      this.flushChangedTags(),
    );

    // file:listed follows the change events that enqueue index work; both
    // listing and queue drain are needed to establish completion.
    let indexStarted = false;
    let finishInitialIndex: (() => Promise<void>) | undefined;
    // The queue announces a drain, not the state of being empty, so a client
    // that has already listed and drained gets no further event. Both signals
    // re-check the other rather than waiting for one that has been spent.
    const finishIfDrained = async () => {
      if (finishInitialIndex && (await this.mq.isQueueEmpty("indexQueue"))) {
        await finishInitialIndex();
      }
    };

    let lastFileList: FileMeta[] | undefined;
    this.eventHook.addLocalListener("file:listed", (allFiles: FileMeta[]) => {
      indexStarted = true;
      lastFileList = allFiles;
      return finishIfDrained();
    });

    void this.isIndexAvailable().then((available) => {
      if (!available) {
        const emptyQueueHandler = async () => {
          console.debug("Index queue empty, checking if index is complete");
          // Theoretically we could get empty queue notifications before the file:listed event has been triggered, so let's account for this
          if (indexStarted) {
            await finishInitialIndex?.();
          }
        };
        // Guards against the two arming paths (a drained queue and a fresh
        // listing) overlapping and both acting on the same missing set.
        let finishing = false;
        let outstanding = Infinity;
        finishInitialIndex = async () => {
          if (finishing) {
            return;
          }
          finishing = true;
          try {
            // Queue drain alone cannot prove completeness after an interrupted boot.
            // Requeue missing files while the set shrinks, stopping if none make progress.
            const missingFiles = lastFileList
              ? await this.findUnindexedPages(lastFileList)
              : [];
            if (missingFiles.length > 0) {
              if (missingFiles.length < outstanding) {
                outstanding = missingFiles.length;
                console.warn(
                  "[index]",
                  `Initial index is missing ${missingFiles.length} page(s), queueing them`,
                );
                await this.mq.batchSend(
                  "indexQueue",
                  missingFiles.map((path): IndexQueueBody => ({ path })),
                );
                // Still armed: the drain after these index re-runs this check
                return;
              }
              console.warn(
                "[index]",
                `Giving up on ${missingFiles.length} page(s) that never indexed`,
              );
            }
            finishInitialIndex = undefined;
            console.info("Initial index complete, reloading editor state");
            await this.completeFullIndex();
            this.eventHook.removeLocalListener(
              "mq:emptyQueue:indexQueue",
              emptyQueueHandler,
            );
            void this.eventHook.dispatchEvent("editor:reloadState");
          } finally {
            finishing = false;
          }
        };
        this.eventHook.addLocalListener(
          "mq:emptyQueue:indexQueue",
          emptyQueueHandler,
        );
        if (indexStarted) {
          void finishIfDrained();
        }
      }
    });
  }

  getTransport(): IndexTransport {
    return this.transport;
  }

  /** Which engine answers queries: the KV scan (Node, tests) or Wasm. */
  engine(): "wasm" | "kv" {
    return this.kvTransport ? "kv" : "wasm";
  }

  async close(): Promise<void> {
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    this.changedTags.clear();
    this.allTagsChanged = false;
    this.unsubTransport?.();
    this.unsubTransport = undefined;
    await this.transport.close();
  }

  private enricher(key: KvKey, value: any): any {
    const tag = key[1];
    const mt = this.config.get<LuaTable | undefined>(
      ["tags", tag, "metatable"],
      undefined,
    );
    if (!mt) {
      return value;
    }
    value = jsToLuaValue(value);
    value.metatable = mt;
    return value;
  }

  private createCollection(
    source: IndexSourceSpec,
    legacyQuery: (
      query: LuaCollectionQuery,
      env: LuaEnv,
      sf: LuaStackFrame,
      config?: Config,
    ) => Promise<any[]>,
  ): LuaQueryCollection {
    if (this.kvTransport) {
      return { query: legacyQuery };
    }
    return this.engineCollection(source);
  }

  /** A collection the index engine answers; callers handle KV themselves. */
  private engineCollection(source: IndexSourceSpec): LuaQueryCollection {
    const collection: IndexQueryCollection = {
      indexSource: source,
      transport: this.transport,
      config: this.config,
      query: (query, env, sf, config?) =>
        executeHybridQuery(
          this.transport,
          source,
          query,
          env,
          sf,
          config ?? this.config,
        ),
    };
    return collection;
  }

  /**
   * Returns a LuaQueryCollection representation of all objects with a specific tag
   * @param tagName name of the tag
   */
  objectsWithTag(tagName: string): LuaQueryCollection {
    if (!tagName) {
      throw new Error("Tag name is required");
    }
    if (tagName === "link") {
      // Special handling of deprecated "link" (virtual collection implementation)
      return this.linkObjects();
    }
    return this.createCollection(
      { kind: "tag", tag: tagName },
      (query, env, sf, config?) =>
        this.kvTransport!.queryTag(
          tagName,
          query,
          env,
          sf,
          (key, value) => this.enricher(key, value),
          config,
        ),
    );
  }

  /**
   * Virtual `link` collection for backwards compatibility: scans `relation` records, projecting each
   * into the legacy `link` shape via `relationToLink`.
   */
  linkObjects(): LuaQueryCollection {
    return this.createCollection({ kind: "links" }, (query, env, sf, config?) =>
      this.kvTransport!.queryTag(
        "relation",
        query,
        env,
        sf,
        (key, value) => {
          const link = relationToLink(value);
          if (!link) return undefined;
          return this.enricher(key, link);
        },
        config,
      ),
    );
  }

  contentPages(tagName?: string): LuaQueryCollection {
    if (this.kvTransport) {
      return this.pagesWhere((v) => `not (${libraryPageLua(v)})`, tagName);
    }
    return this.engineCollection({ kind: "content_pages", tag: tagName });
  }

  libraryPages(tagName?: string): LuaQueryCollection {
    if (this.kvTransport) {
      return this.pagesWhere(libraryPageLua, tagName);
    }
    return this.engineCollection({ kind: "library_pages", tag: tagName });
  }

  /** Pages matching `condition`, optionally only those carrying a user tag */
  private pagesWhere(
    condition: (varName: string) => string,
    tagName?: string,
  ): LuaQueryCollection {
    if (tagName) {
      return this.filteredTag(
        tagName,
        (v) => `${v}.tag == "page" and ${condition(v)}`,
      );
    }
    return this.filteredTag("page", condition);
  }

  aspiringPages(): LuaQueryCollection {
    return this.objectsWithTag("aspiring-page");
  }

  ambiguousLinks(): LuaQueryCollection {
    return this.objectsWithTag("ambiguous-link");
  }

  relations(kind?: string): LuaQueryCollection {
    if (kind) {
      // `kind` isn't part of the key, so on KV this still scans every relation --
      // but rejecting in the enricher skips both enrichment and the Lua
      // predicate for the rows that don't match, and never materializes them.
      return this.createCollection(
        { kind: "relations", relationKind: kind },
        (query, env, sf, config?) =>
          this.kvTransport!.queryTag(
            "relation",
            query,
            env,
            sf,
            (key, value) =>
              value?.kind === kind ? this.enricher(key, value) : undefined,
            config,
          ),
      );
    }
    return this.objectsWithTag("relation");
  }

  rootTaggedObjects(rootTag: string, tag?: string): LuaQueryCollection {
    if (tag) {
      if (this.kvTransport) {
        return this.filteredTag(
          tag,
          (varName) => `${varName}.tag == "${rootTag}"`,
        );
      }
      return this.engineCollection({ kind: "root_tag", rootTag, tag });
    }
    return this.objectsWithTag(rootTag);
  }

  /**
   * Tag records only: the "tag" collection also holds anything a user tagged
   * #tag (e.g. a paragraph), which has no tag name.
   */
  tagRecords(): LuaQueryCollection {
    if (this.kvTransport) {
      return this.filteredTag("tag", (varName) => `${varName}.tag == "tag"`);
    }
    return this.engineCollection({ kind: "tag_records" });
  }

  /**
   * Objects from fenced data blocks: ```data uses the built-in `data` root tag,
   * each ```#name block a user-defined one. With `tag`, only data objects
   * carrying it.
   */
  dataObjects(tag?: string): LuaQueryCollection {
    if (tag) {
      if (this.kvTransport) {
        return this.filteredTag(
          tag,
          (varName) =>
            `table.find(${varName}.itags, function(t) return t == "data" end)`,
        );
      }
      return this.engineCollection({ kind: "data", tag });
    }
    return this.createCollection(
      { kind: "data" },
      async (query, env, sf, config?) => {
        // Every user-defined root tag is declared by a tag object with parent "data"
        const rootTags = new Set(["data"]);
        for await (const { value } of this.kvTransport!.scanTagRawRows("tag")) {
          if (value?.parent === "data") rootTags.add(value.name);
        }
        const objects: any[] = [];
        for (const rootTag of rootTags) {
          for await (const { key, value } of this.kvTransport!.scanTagRawRows(
            rootTag,
          )) {
            // Also stored under each user tag; only count it under its root tag
            if (value?.tag !== rootTag || !value.itags?.includes("data")) {
              continue;
            }
            const item = this.enricher(key, structuredClone(value));
            if (item !== undefined) objects.push(item);
          }
        }
        return applyQuery(objects, query, env, sf, config);
      },
    );
  }

  subPages(pageName: string): LuaQueryCollection {
    if (this.kvTransport) {
      const prefix = JSON.stringify(`${pageName}/`);
      return this.filteredTag(
        "page",
        (varName) => `string.startsWith(${varName}.name, ${prefix})`,
      );
    }
    return this.engineCollection({ kind: "sub_pages", page: pageName });
  }

  private filteredTag(
    tagName: string,
    buildFilterExpr: (varName: string) => string,
  ): LuaQueryCollection {
    return {
      query: (query, env, sf, config?): Promise<any[]> => {
        const varName = query.objectVariable || "_";
        const filter = parseExpressionString(buildFilterExpr(varName));
        const where = query.where
          ? {
              type: "Binary" as const,
              operator: "and",
              left: filter,
              right: query.where,
              ctx: {},
            }
          : filter;
        return this.kvTransport!.queryTag(
          tagName,
          { ...query, where },
          env,
          sf,
          (key, value) => this.enricher(key, value),
          config,
        );
      },
    };
  }

  /**
   * Returns a queryable collection of all aggregate functions:
   *
   * - builtin,
   * - user-defined, and
   * - aliases.
   *
   * Every row has all columns: `builtin`, `name`, `description`,
   * `initialize`, `iterate`, `finish` and `target`.
   */
  aggregates(): LuaQueryCollection {
    const entries: Record<string, any>[] = [];

    // Builtins are always listed (even if overridden)
    for (const entry of getBuiltinAggregateEntries()) {
      entries.push({
        builtin: true,
        name: entry.name,
        description: entry.description,
        initialize: true,
        iterate: true,
        finish: entry.hasFinish,
        target: null,
      });
    }

    const userAggs: Record<string, any> = this.config.get("aggregates", {});
    for (const [key, spec] of Object.entries(userAggs)) {
      const aliasTarget =
        spec instanceof LuaTable ? spec.rawGet("alias") : (spec?.alias ?? null);
      if (typeof aliasTarget === "string") {
        const resolved = getAggregateSpec(aliasTarget, this.config);
        entries.push({
          builtin: false,
          name: key,
          description:
            spec instanceof LuaTable
              ? (spec.rawGet("description") ?? resolved?.description ?? "")
              : (spec?.description ?? resolved?.description ?? ""),
          initialize: resolved ? !!resolved.initialize : false,
          iterate: resolved ? !!resolved.iterate : false,
          finish: resolved ? !!resolved.finish : false,
          target: aliasTarget,
        });
      } else {
        let hasInit = false;
        let hasIter = false;
        let hasFin = false;
        let desc = "";
        if (spec instanceof LuaTable) {
          hasInit = !!spec.rawGet("initialize");
          hasIter = !!spec.rawGet("iterate");
          hasFin = !!spec.rawGet("finish");
          desc = spec.rawGet("description") ?? "";
        } else if (spec) {
          hasInit = !!spec.initialize;
          hasIter = !!spec.iterate;
          hasFin = !!spec.finish;
          desc = spec.description ?? "";
        }
        entries.push({
          builtin: false,
          name: key,
          description: desc,
          initialize: hasInit,
          iterate: hasIter,
          finish: hasFin,
          target: null,
        });
      }
    }
    return new ArrayQueryCollection(entries);
  }

  async getObjectByRef(page: string, tag: string, ref: string) {
    [page, tag, ref] = [page, tag, ref].map(toWellFormed);
    if (tag === "link") {
      // Look up the corresponding relation and project it. Relation
      // refs are bare `page@pos`, matching what virtual link records
      // expose, so the lookup key transfers as-is.
      const rel = await this.transport.getByRef(page, "relation", ref);
      return rel ? relationToLink(rel) : undefined;
    }
    return this.transport.getByRef(page, tag, ref);
  }

  private reindexingForVersionBump = false;

  async ensureFullIndex(space: Space) {
    if (await this.hasFullIndexCompleted()) {
      // Another window may have finished the reindex this one was waiting on
      await this.announceIndexReady();
      return;
    }

    // A fresh install has no version and indexes lazily. An interrupted reindex
    // also has no version, but its marker requires resuming the rebuild.
    const currentIndexVersion = await this.getCurrentIndexVersion();
    if (
      currentIndexVersion === undefined &&
      !(await this.isReindexInProgress())
    ) {
      console.debug("No index version found, assuming fresh install");
      return;
    }

    // Guard against concurrent invocations (e.g. one from
    // `space-sync-complete` and another from a follow-up `server-version`
    // SW message) — only one version-bump reindex should run at a time.
    if (this.reindexingForVersionBump) {
      return;
    }
    this.reindexingForVersionBump = true;
    try {
      // Wait out any indexing currently in flight (e.g. just-synced files
      // being indexed) so we don't fight the worker over the queue.
      await this.mq.awaitEmptyQueue("indexQueue");

      // Serialize the reindex across every open window/tab: the whole
      // space lives in a single shared IndexedDB object store, and two
      // windows clearing + rewriting it concurrently serialize on that
      // one store and can wedge each other (one window's `get` blocks
      // forever behind the other's bulk delete).
      await this.withLock(async () => {
        // Re-read the version now that we hold the lock — another window
        // (or a concurrent path here) may have already completed the bump
        // while we were queued behind it.
        if (await this.hasFullIndexCompleted()) {
          void this.announceIndexReady();
          return;
        }

        console.info(
          "[index]",
          "Performing a full space reindex, this could take a while...",
          currentIndexVersion,
          desiredIndexVersion,
        );

        await this.reindexSpaceUnlocked(space);

        void this.eventHook.dispatchEvent("editor:reloadState");
      });
    } finally {
      this.reindexingForVersionBump = false;
    }
  }

  /**
   * Full space reindex. Public entry point (used by the manual
   * "Space: Reindex" command and the `index.reindexSpace` syscall) — takes
   * the cross-window lock so it can't race a concurrent reindex (auto or
   * manual) running in another window. The auto path (`ensureFullIndex`)
   * already holds the lock, so it calls `reindexSpaceUnlocked` directly to
   * avoid re-entering the (non-reentrant) lock and deadlocking on itself.
   */
  reindexSpace(space: Space): Promise<void> {
    return this.withLock(() => this.reindexSpaceUnlocked(space));
  }

  /**
   * Fires `index:ready` if the index is already complete and this boot hasn't
   * yet: at boot, or when another window finished the index. Indexing in this
   * window fires it from `completeFullIndex`.
   */
  async announceIndexReady(): Promise<void> {
    if (this.indexReadyAnnounced) return;
    if (!(await this.hasFullIndexCompleted())) return;
    // A concurrent call may have announced while this one awaited
    if (this.indexReadyAnnounced) return;
    await this.dispatchIndexReady();
  }

  /** Where every full index and reindex in this window ends. */
  private async completeFullIndex() {
    await this.markFullIndexComplete();
    void this.dispatchIndexReady();
  }

  private async dispatchIndexReady() {
    this.indexReadyAnnounced = true;
    await this.eventHook.dispatchEvent("index:ready");
  }

  private async reindexSpaceUnlocked(space: Space) {
    // In-memory mirror for the UI: the boot progress label shows during any
    // wholesale rebuild, and `fullIndexCompleted` never flips back to false
    // after a first boot.
    this.rebuildInProgress = true;
    try {
      // Record that a reindex is underway *before* we delete the version key,
      // so an interruption between here and `markFullIndexComplete` is
      // recoverable (see `ensureFullIndex`).
      await this.markReindexInProgress();
      console.log("Clearing page index...");
      await this.clearIndex();
      await this.markFullIndexInComplete();

      const files = await space.deduplicatedFileList();

      console.log("Queing", files.length, "pages to be indexed.");
      const startTime = Date.now();
      await this.mq.batchSend(
        "indexQueue",
        // `clearIndex` above already dropped every file's entries, so tell the
        // indexer not to clear them again one file at a time.
        files.map(
          (file): IndexQueueBody => ({ path: file.name, cleared: true }),
        ),
      );
      await this.mq.awaitEmptyQueue("indexQueue");
      await this.completeFullIndex();
      console.log("Full index completed after", Date.now() - startTime, "ms");
    } finally {
      this.rebuildInProgress = false;
    }
  }

  /**
   * Cross-window mutual exclusion for global reindex work.
   */
  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const locks =
      typeof navigator !== "undefined" ? (navigator as any)?.locks : undefined;
    if (!locks?.request) {
      return fn();
    }
    const dbName = (this.ds.kv as any).dbName ?? "default";
    const lockName =
      this.transport.getReindexLockName?.() ?? `sb-reindex:${dbName}`;
    try {
      return await locks.request(lockName, fn);
    } catch (err) {
      // Plain HTTP LAN contexts may reject navigator.locks with SecurityError.
      if (
        err &&
        typeof err === "object" &&
        (err as { name?: unknown }).name === "SecurityError"
      ) {
        return fn();
      }
      throw err;
    }
  }

  public hasFullIndexCompleted(): Promise<boolean> {
    return this.transport.hasFullIndexCompleted();
  }

  public async getCurrentIndexVersion(): Promise<number | undefined> {
    if (this.kvTransport) {
      return this.kvTransport.getCurrentIndexVersion();
    }
    if (await this.transport.hasFullIndexCompleted()) {
      return desiredIndexVersion;
    }
    if (await this.transport.isAvailable()) {
      return 0;
    }
    return undefined;
  }

  /**
   * True once any full indexing pass has ever completed for this
   * space, regardless of whether the stored version matches the current
   * `desiredIndexVersion`.
   */
  public isIndexAvailable(): Promise<boolean> {
    return this.transport.isAvailable();
  }

  async awaitIndexQueueDrain(): Promise<void> {
    await this.mq.awaitEmptyQueue("indexQueue");
  }

  /**
   * Markdown files from `files` that have no `page` object in the index.
   */
  private async findUnindexedPages(files: FileMeta[]): Promise<string[]> {
    const indexedPages = new Set<string>();
    const resp = await this.transport.execute({
      kind: "single",
      pred: { kind: "root_tag", tag: "page" },
    });
    collectResponsePages(resp, indexedPages);

    const missing: string[] = [];
    for (const file of files) {
      if (
        file.name.endsWith(".md") &&
        !indexedPages.has(file.name.slice(0, -3))
      ) {
        missing.push(file.name);
      }
    }
    return missing;
  }

  markFullIndexComplete(): Promise<void> {
    return this.transport.markFullIndexComplete();
  }

  markFullIndexInComplete(): Promise<void> {
    return this.transport.markFullIndexIncomplete();
  }

  private markReindexInProgress(): Promise<void> {
    return this.transport.markReindexInProgress();
  }

  private isReindexInProgress(): Promise<boolean> {
    return this.transport.isReindexInProgress();
  }

  cleanKey(ref: string, page: string) {
    return cleanRefKey(ref, page);
  }

  /**
   * Drops memoized scans, so the next query also sees what another window
   * or runtime sharing the index wrote within the TTL. Without `tags`, drops
   * every tag's.
   */
  forgetScans(tags?: Iterable<string>): void {
    this.kvTransport?.forgetScans(tags);
  }

  /**
   * Makes the next query see everything other windows or runtimes sharing
   * the index have written: drops memoized KV scans, and brings the Wasm
   * engine up to date with the store instead of waiting for broadcasts.
   */
  async catchUpWithOtherWindows(): Promise<void> {
    this.forgetScans();
    await this.transport.catchUp?.();
  }

  private scheduleTagNotifications(tags: Iterable<string>): void {
    let touched = false;
    for (const tag of tags) {
      this.changedTags.add(tag);
      touched = true;
    }
    if (!touched && !this.hasPendingTagNotifications()) return;
    clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(
      () => void this.flushChangedTags(),
      ObjectIndex.TAG_FLUSH_IDLE_MS,
    );
  }

  private async flushChangedTags(): Promise<void> {
    clearTimeout(this.flushTimer);
    // An idle pause or another worker's drain can occur between clearing a
    // page's old objects and writing its replacements.
    if (!(await this.mq.isQueueEmpty("indexQueue"))) {
      // The final failed job can be dropped without another drain event.
      clearTimeout(this.flushTimer);
      if (this.hasPendingTagNotifications()) {
        this.flushTimer = setTimeout(
          () => void this.flushChangedTags(),
          ObjectIndex.TAG_FLUSH_IDLE_MS,
        );
      }
      return;
    }
    const tags = new Set(this.changedTags);
    this.changedTags.clear();
    if (this.allTagsChanged) {
      this.allTagsChanged = false;
      for (const tag of await this.everyKnownTag()) tags.add(tag);
    }
    for (const tag of tags) {
      await this.eventHook.dispatchEvent(tagChangedEvent(tag));
    }
  }

  private hasPendingTagNotifications(): boolean {
    return this.allTagsChanged || this.changedTags.size > 0;
  }

  /**
   * Every tag someone could be waiting on: those listened for by name, which
   * covers tags the reload removed, and those now in the index, for
   * wildcard listeners.
   */
  private async everyKnownTag(): Promise<Set<string>> {
    const prefix = tagChangedEvent("");
    const tags = new Set<string>();
    for (const name of this.eventHook.listEvents()) {
      if (name.startsWith(prefix) && !name.includes("*")) {
        tags.add(name.slice(prefix.length));
      }
    }
    for (const tag of await this.transport.tagNames()) tags.add(tag);
    return tags;
  }

  queryLuaObjects<T>(
    globalEnv: LuaEnv,
    tag: string,
    query: LuaCollectionQuery,
    scopedVariables?: Record<string, any>,
  ): Promise<ObjectValue<T>[]> {
    const sf = LuaStackFrame.createWithGlobalEnv(globalEnv);
    let env = globalEnv;
    if (scopedVariables) {
      env = new RuntimeLuaEnv(globalEnv);
      for (const [key, value] of Object.entries(scopedVariables)) {
        env.setLocal(key, jsToLuaValue(value));
      }
    }
    if (tag === "link") {
      return this.linkObjects().query(query, env, sf, this.config) as Promise<
        ObjectValue<T>[]
      >;
    }
    if (this.kvTransport) {
      return this.kvTransport.queryTag(
        tag,
        query,
        env,
        sf,
        undefined,
        this.config,
      );
    }
    const hasMt =
      this.config.get(["tags", tag, "metatable"], undefined) !== undefined;
    return executeHybridQuery(
      this.transport,
      { kind: "tag", tag },
      query,
      env,
      sf,
      this.config,
      hasMt ? (obj) => obj : undefined,
    ) as Promise<ObjectValue<T>[]>;
  }

  async batchSet(page: string, kvs: KV[]): Promise<void> {
    page = toWellFormed(page);
    kvs = kvs.map(({ key, value }) => ({
      key: wellFormedKey(key),
      value: value && typeof value === "object" ? wellFormedKeys(value) : value,
    }));
    if (this.kvTransport) {
      const res = await this.kvTransport.batchSet(page, kvs);
      this.scheduleTagNotifications(res.changed_tags);
      return;
    }
    const byCanonical = new Map<string, IndexEntry>();
    for (const { key, value } of kvs) {
      if (!value?.tag) continue;
      const tag = String(key[0]);
      const refKey = cleanRefKey(value.ref ?? String(key[1] ?? page), page);
      const canon = `${value.tag}\0${refKey}`;
      let entry = byCanonical.get(canon);
      if (!entry) {
        entry = { object: value, indexed_tags: [] };
        byCanonical.set(canon, entry);
      }
      if (!entry.indexed_tags.includes(tag)) {
        entry.indexed_tags.push(tag);
      }
    }
    const entries = [...byCanonical.values()];
    if (entries.length > 0) {
      const res = await this.transport.upsertPageObjects(page, entries);
      this.scheduleTagNotifications(res.changed_tags);
    }
  }

  async batchDelete(page: string, keys: KvKey[]): Promise<void> {
    page = toWellFormed(page);
    keys = keys.map(wellFormedKey);
    if (this.kvTransport) {
      const res = await this.kvTransport.batchDelete(page, keys);
      this.scheduleTagNotifications(res.changed_tags);
      return;
    }
    const changed = new Set<string>();
    for (const key of keys) {
      const res = await this.transport.deleteObject(
        page,
        String(key[0]),
        String(key[1]),
      );
      for (const t of res.changed_tags) changed.add(t);
    }
    this.scheduleTagNotifications(changed);
  }

  /**
   * Clears all keys for a given file
   * @param file
   */
  public async clearFileIndex(file: string): Promise<void> {
    if (file.endsWith(".md")) {
      file = file.replace(/\.md$/, "");
    }
    const res = await this.transport.clearPage(toWellFormed(file));
    this.scheduleTagNotifications(res.changed_tags);
  }

  /** Number of index rows under a tag, counted from keys without reading values. */
  public countTag(tag: string): Promise<number> {
    return this.transport.countTag(tag);
  }

  /**
   * Returns distinct tag names recorded in the space: user tags (hashtags,
   * frontmatter tags) and root tags declared by ```#name data blocks.
   * Built-in tags (`page`, `task`, `item`, …) are implicit and not listed here.
   */
  public tagNames(): Promise<string[]> {
    return this.transport.tagNames();
  }

  /**
   * Clears the entire index
   */
  public clearIndex(): Promise<void> {
    return this.transport.clearAll();
  }

  /**
   * Indexes entities in the data store
   */
  public async indexObjects<T>(
    page: string,
    objects: ObjectValue<T>[],
  ): Promise<void> {
    const entries = await this.processObjectsToEntries<T>(page, objects, false);
    if (entries.length > 0) {
      const res = await this.transport.upsertPageObjects(
        toWellFormed(page),
        entries,
      );
      this.scheduleTagNotifications(res.changed_tags);
    }
  }

  /**
   * Validate and transform objects, throws a ValidationError when it fails
   * @param page
   * @param objects
   * @throw ValidationError
   */
  public async validateObjects<T>(page: string, objects: ObjectValue<T>[]) {
    await this.processObjectsToEntries(page, objects, true);
  }

  /**
   * Run the full indexing pipeline (validation, multi-tag expansion,
   * tag transforms) and return the resulting objects each paired with
   * the tag they're indexed under. Read-only: no DB writes.
   */
  public async previewProcessedObjects(
    page: string,
    objects: ObjectValue[],
  ): Promise<{ tag: string; object: ObjectValue }[]> {
    const entries = await this.processObjectsToEntries(page, objects, false);
    const out: { tag: string; object: ObjectValue }[] = [];
    for (const entry of entries) {
      for (const tag of entry.indexed_tags) {
        out.push({ tag, object: entry.object });
      }
    }
    return out;
  }

  private async processObjectsToEntries<T>(
    _page: string,
    objects: ObjectValue<T>[],
    throwOnValidationErrors: boolean,
  ): Promise<IndexEntry<T>[]> {
    const entries: IndexEntry<T>[] = [];
    const tagDefinitions: Record<string, TagDefinition> = this.config.get(
      "tags",
      {},
    );
    // Taking this iteration approach as new objects may be pushed into this array on the fly
    while (objects.length > 0) {
      const obj = wellFormedKeys(objects.shift()!);
      if (!obj.tag) {
        console.error("Object has no tag", obj, "this shouldn't happen");
        continue;
      }
      // Run validations and transforms first, tracking the final value
      // (transforms may mutate the obj in place, or return a fresh object
      // with the same ref). Only after all tag iterations finish do we
      // emit entries — so tags without a transform write the same final state
      // as tags with one, instead of an earlier snapshot.
      let current: ObjectValue<T> = obj;
      const tagsToWrite: string[] = [];
      const allTags = [obj.tag, ...(obj.tags || [])].map((t) =>
        typeof t === "string" ? toWellFormed(t) : t,
      );
      for (const tag of allTags) {
        const tagDefinition = tagDefinitions[tag];
        if (
          tagDefinition?.schema &&
          (tagDefinition?.mustValidate || throwOnValidationErrors)
        ) {
          const validationError = validateObject(
            tagDefinition?.schema,
            current,
          );
          if (validationError) {
            if (!throwOnValidationErrors) {
              console.warn(
                `Object failed ${tag} validation so won't be indexed:`,
                current,
                "Validation error:",
                validationError,
              );
              continue;
            } else {
              throw new ObjectValidationError(validationError, current);
            }
          }
        }
        if (
          tagDefinition?.validate &&
          (tagDefinition?.mustValidate || throwOnValidationErrors)
        ) {
          const validationError = await tagDefinition.validate(current);
          if (validationError) {
            if (!throwOnValidationErrors) {
              console.warn(
                `Object failed ${tag} validation so won't be indexed:`,
                current,
                "Validation error:",
                validationError,
              );
              continue;
            } else {
              throw new ObjectValidationError(validationError, current);
            }
          }
        }
        if (tagDefinition?.transform) {
          let newObjects;
          try {
            newObjects = await tagDefinition.transform(current);
          } catch (e: any) {
            throw new ObjectValidationError(e.message, current);
          }

          if (!newObjects) {
            tagsToWrite.push(tag);
            continue;
          }

          if (!Array.isArray(newObjects)) {
            newObjects = [newObjects];
          }
          // A transform function _must_ either return an empty list of objects to index, or return at least one object with the same ref
          // If this doesn't happen, we may end up in an infinite loop.
          let foundAssignedRef = false;
          for (const newObj of newObjects) {
            if (!newObj.ref) {
              console.error(
                "transform result object did not contain ref",
                newObj,
              );
              continue;
            }
            if (toWellFormed(newObj.ref) === current.ref) {
              // Same-ref result: adopt as the new current value so subsequent
              // transforms (and the final writes) see the transformed state.
              current = wellFormedKeys(newObj);
              foundAssignedRef = true;
            } else {
              objects.push(newObj);
            }
          }
          if (!foundAssignedRef && newObjects.length) {
            throw new Error(
              `transform() result objects for ${tag} did not contain result with original ref.`,
            );
          }
          tagsToWrite.push(tag);
        } else {
          tagsToWrite.push(tag);
        }
      }
      current = withTagDecorations(current, tagDefinitions);
      if (tagsToWrite.length > 0) {
        entries.push({
          object: current,
          indexed_tags: [...new Set(tagsToWrite)],
        });
      }
    }
    return entries;
  }

  /**
   * Re-queues the pages carrying a tag whose `pageDecoration` changed since the
   * last call (persisted, so changes made while closed count too), because the
   * decoration is baked into indexed page objects.
   */
  async reindexChangedTagDecorations(): Promise<void> {
    const current = tagDecorationsOf(
      this.config.get<Record<string, TagDefinition>>("tags", {}),
    );
    const previous: Record<string, string> =
      (await this.ds.get(tagDecorationsKey)) ?? {};
    const changed = [
      ...new Set([...Object.keys(current), ...Object.keys(previous)]),
    ].filter((tag) => current[tag] !== previous[tag]);
    if (changed.length === 0) return;
    const pages = new Set<string>();
    for (const tag of changed) {
      const resp = await this.transport.execute({
        kind: "single",
        pred: {
          kind: "and",
          preds: [
            { kind: "tag", tag },
            { kind: "root_tag", tag: "page" },
          ],
        },
      });
      collectResponsePages(resp, pages);
    }
    if (pages.size > 0) {
      await this.mq.batchSend(
        "indexQueue",
        [...pages].map((page): IndexQueueBody => ({ path: `${page}.md` })),
      );
    }
    await this.ds.set(tagDecorationsKey, current);
  }

  async deleteObject(page: string, tag: string, ref: string): Promise<void> {
    const res = await this.transport.deleteObject(
      toWellFormed(page),
      toWellFormed(tag),
      toWellFormed(ref),
    );
    this.scheduleTagNotifications(res.changed_tags);
  }
}

function wellFormedKey(key: KvKey): KvKey {
  return key.map((part) =>
    typeof part === "string" ? toWellFormed(part) : part,
  );
}

function collectResponsePages(resp: QueryResponse, out: Set<string>): void {
  if (resp.kind === "locators") {
    for (const loc of resp.docs) out.add(loc.page);
    for (const loc of resp.overflow_candidates) out.add(loc.page);
  } else if (resp.kind === "overflow_bailout") {
    for (const loc of resp.docs) out.add(loc.page);
  } else if (resp.kind === "projected") {
    for (const row of resp.rows) {
      if (typeof row.page === "string") out.add(row.page);
    }
    for (const loc of resp.overflow_candidates) out.add(loc.page);
  }
}

function isRecord(v: unknown): v is Record<string, any> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * What a tag contributes to its pages' decoration: its `pageDecoration`
 * fields, with the tag's own `icon` as the icon. The `page` tag is on every
 * page, so its icon only labels the tag.
 */
function tagPageDecoration(
  tag: string,
  def: TagDefinition | undefined,
): Record<string, any> | undefined {
  const { icon: _ignored, ...fields } = isRecord(def?.pageDecoration)
    ? def.pageDecoration
    : {};
  const icon = (def as any)?.icon;
  if (tag !== "page" && typeof icon === "string" && icon) {
    return { ...fields, icon };
  }
  return Object.keys(fields).length > 0 ? fields : undefined;
}

/** Each tag's page decoration contribution, serialized for comparison */
function tagDecorationsOf(
  tagDefinitions: Record<string, TagDefinition>,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [tag, def] of Object.entries(tagDefinitions)) {
    const decoration = tagPageDecoration(tag, def);
    if (decoration) result[tag] = JSON.stringify(decoration);
  }
  return result;
}

/**
 * A page with the `pageDecoration` defaults of its tags filled in. The page's
 * own decoration (frontmatter or a transform) wins, then the first tag that
 * sets a field; CSS classes from all of them combine.
 */
export function withTagDecorations<T>(
  obj: ObjectValue<T>,
  tagDefinitions: Record<string, TagDefinition>,
): ObjectValue<T> {
  if (obj.tag !== "page") return obj;
  const fromTags = [...(obj.tags ?? []), obj.tag]
    .map((tag) => tagPageDecoration(tag, tagDefinitions[tag]))
    .filter((d): d is Record<string, any> => d !== undefined);
  if (fromTags.length === 0) return obj;
  const own: Record<string, any> = isRecord((obj as any).pageDecoration)
    ? (obj as any).pageDecoration
    : {};
  const merged: Record<string, any> = Object.assign(
    {},
    ...fromTags.toReversed(),
    own,
  );
  const cssClasses = [
    ...new Set(
      [...fromTags, own].flatMap((d) =>
        Array.isArray(d.cssClasses) ? d.cssClasses : [],
      ),
    ),
  ];
  if (cssClasses.length > 0) merged.cssClasses = cssClasses;
  return { ...obj, pageDecoration: merged };
}
