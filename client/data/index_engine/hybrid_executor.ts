import type { Config } from "../../config.ts";
import { macrotaskYield, YIELD_EVERY_MS } from "../../space_lua/budget.ts";
import { evalExpression } from "../../space_lua/compiler/compile.ts";
import {
  applyQuery,
  distinctKey,
  type LuaCollectionQuery,
  normalizeSelectResults,
  planQuery,
} from "../../space_lua/query_collection.ts";
import {
  jsToLuaValue,
  LuaEnv,
  type LuaStackFrame,
  LuaTable,
  type LuaValue,
  luaKeys,
  singleResult,
} from "../../space_lua/runtime.ts";
import { SLIQ_NULL } from "../../space_lua/sliq_null.ts";
import {
  buildSourcePredicate,
  enrichIndexObject,
  type IndexQueryCollection,
  type IndexRows,
  type IndexSourceSpec,
  type MultiKeyProjectionInfo,
  PROSE_ROOT_TAGS,
  type PreparedSource,
  type ResidualPlan,
} from "./planner_source.ts";
import type {
  DocLocator,
  IndexTransport,
  ProjectField,
  QueryResponse,
} from "./query_plan.ts";
import { planSingleQuery } from "./query_planner.ts";
// Registers the cross-join executor (a module-global hook) as before the split.
import "./hybrid_join.ts";

const LOCATOR_CHUNK_SIZE = 500;

/** The plan's response for the `LOCATOR_CHUNK_SIZE` locators from `offset`. */
type LocatorChunks = (offset: number) => Promise<QueryResponse>;

/**
 * Reads `plan`'s locators a chunk at a time. An engine that pushes down
 * slices them itself; one that doesn't scans its whole source on every
 * call, so it is asked once and its locators are sliced here.
 */
function locatorChunks(
  transport: IndexTransport,
  plan: Awaited<ReturnType<typeof planSingleQuery>>["plan"],
): LocatorChunks {
  if (transport.pushdown) {
    return (offset) =>
      transport.execute({
        kind: "single",
        ...plan,
        offset,
        limit: LOCATOR_CHUNK_SIZE,
      });
  }
  let all: Promise<QueryResponse> | undefined;
  return async (offset) => {
    all ??= transport.execute({ kind: "single", ...plan });
    const resp = await all;
    if (resp.kind !== "locators") return resp;
    return {
      ...resp,
      docs: resp.docs.slice(offset, offset + LOCATOR_CHUNK_SIZE),
    };
  };
}

/** `data` plus every root tag declared by a tag record with parent "data". */
export async function resolveDataRootTags(
  transport: IndexTransport,
): Promise<string[]> {
  const resp = await transport.execute({
    kind: "single",
    pred: {
      kind: "and",
      preds: [
        { kind: "tag", tag: "tag" },
        { kind: "root_tag", tag: "tag" },
        { kind: "eq", field: "parent", value: "data" },
      ],
    },
  });
  const locators =
    resp.kind === "locators"
      ? [...resp.docs, ...resp.overflow_candidates]
      : resp.kind === "overflow_bailout"
        ? resp.docs
        : [];
  const tags = new Set<string>(["data"]);
  for (const obj of await transport.hydrateLocators(locators)) {
    if (obj?.parent === "data" && typeof obj.name === "string" && obj.name) {
      tags.add(obj.name);
    }
  }
  return [...tags];
}

async function hydrateAndEnrich(
  transport: IndexTransport,
  locators: DocLocator[],
  source: IndexSourceSpec,
  config: Config,
  rows: IndexRows,
): Promise<any[]> {
  if (locators.length === 0) return [];
  const rawDocs = await transport.hydrateLocators(locators);
  const out: any[] = [];
  for (const obj of rawDocs) {
    const enriched = enrichIndexObject(obj, source, rows, config);
    if (enriched !== undefined) {
      out.push(enriched);
    }
  }
  return out;
}

function toSelectValue(val: unknown): LuaValue {
  if (val === null || val === undefined) {
    return SLIQ_NULL;
  }
  return jsToLuaValue(val);
}

function buildMultiKeyTable(
  rawObj: Record<string, any>,
  multiKey: MultiKeyProjectionInfo,
): LuaTable {
  const kt = new LuaTable();
  for (let i = 0; i < multiKey.rustFields.length; i++) {
    const rawVal = rawObj[multiKey.rustFields[i]] ?? null;
    const luaVal = jsToLuaValue(rawVal);
    kt.rawSetArrayIndex(i + 1, luaVal);
    const keyName = multiKey.keyNames[i];
    if (keyName) {
      void kt.rawSet(keyName, luaVal);
    }
  }
  return kt;
}

/**
 * A projected row as Lua's `select { k = v, ... }` builds it: a nil field
 * leaves its key out, and `normalizeSelectResults` then fills in SQL nulls
 * only for keys another row has.
 */
function projectedRowToLuaTable(row: Record<string, any>): LuaTable {
  const tbl = new LuaTable();
  for (const [k, v] of Object.entries(row)) {
    if (v !== null && v !== undefined) void tbl.rawSet(k, jsToLuaValue(v));
  }
  return tbl;
}

function recordToSelectLuaTable(
  row: Record<string, any>,
  multiKey?: MultiKeyProjectionInfo,
): LuaTable {
  const tbl = new LuaTable();
  const multiAliases = multiKey ? new Set(multiKey.aliases) : undefined;
  for (const [k, v] of Object.entries(row)) {
    if (
      multiKey &&
      multiAliases?.has(k) &&
      v !== null &&
      typeof v === "object" &&
      !Array.isArray(v)
    ) {
      void tbl.rawSet(
        k,
        buildMultiKeyTable(v as Record<string, any>, multiKey),
      );
    } else {
      void tbl.rawSet(k, toSelectValue(v));
    }
  }
  return tbl;
}

async function evalSelectForOverflowItem(
  item: any,
  query: LuaCollectionQuery,
  projectFields: ProjectField[] | null | undefined,
  env: LuaEnv,
  sf: LuaStackFrame,
): Promise<LuaValue> {
  const itemEnv = new LuaEnv(env);
  if (query.objectVariable) {
    itemEnv.setLocal(query.objectVariable, item);
  } else {
    itemEnv.setLocal("_", item);
    if (item && typeof item === "object") {
      for (const k of luaKeys(item)) {
        itemEnv.setLocal(
          k,
          item instanceof LuaTable ? item.rawGet(k) : (item as any)[k],
        );
      }
    }
  }
  const result = singleResult(await evalExpression(query.select!, itemEnv, sf));
  if (!(result instanceof LuaTable)) return result;

  if (projectFields) {
    for (const pf of projectFields) {
      const v = result.rawGet(pf.alias);
      if (v === null || v === undefined) {
        void result.rawSet(pf.alias, SLIQ_NULL);
      }
    }
  }
  for (const k of luaKeys(result)) {
    const v = result.rawGet(k);
    if (v === null || v === undefined) {
      void result.rawSet(k, SLIQ_NULL);
    }
  }
  return result;
}

export function hasPostWhereResidualStages(residual: ResidualPlan): boolean {
  return Boolean(
    residual.orderBy ||
      residual.groupBy ||
      residual.having ||
      residual.select ||
      residual.limit !== undefined ||
      residual.offset !== undefined ||
      residual.distinct,
  );
}

function buildPostWhereQuery(
  query: LuaCollectionQuery,
  residual: ResidualPlan,
): LuaCollectionQuery {
  return {
    objectVariable: query.objectVariable,
    orderBy: residual.orderBy,
    groupBy: residual.groupBy,
    having: residual.having,
    select: residual.select,
    limit: residual.limit,
    offset: residual.offset,
    distinct: residual.distinct,
  };
}

async function fallbackErrorBailout(
  transport: IndexTransport,
  offending: DocLocator,
  source: IndexSourceSpec,
  query: LuaCollectionQuery,
  env: LuaEnv,
  sf: LuaStackFrame,
  config: Config,
  rows: IndexRows,
  resolvedDataRootTags?: string[],
): Promise<any[]> {
  const offendingDocs = await hydrateAndEnrich(
    transport,
    [offending],
    source,
    config,
    rows,
  );
  if (offendingDocs.length > 0 && query.where) {
    // Re-running Space Lua's `where` on the single offending doc throws the exact LuaRuntimeError with AST context.
    await planQuery(query, env, sf).matches(offendingDocs[0]);
  }

  // If `where` didn't throw (e.g., error occurred in `having` or `min`/`max`), evaluate full query in Space Lua.
  const allResp = await transport.execute({
    kind: "single",
    pred: buildSourcePredicate(source, resolvedDataRootTags),
    strict_errors: false,
  });
  const locs =
    allResp.kind === "locators"
      ? [...allResp.docs, ...allResp.overflow_candidates]
      : allResp.kind === "overflow_bailout"
        ? allResp.docs
        : [];
  const allDocs = await hydrateAndEnrich(transport, locs, source, config, rows);
  return applyQuery(allDocs, query, env, sf, config);
}

export async function filterDocsWithWhere(
  docs: any[],
  query: LuaCollectionQuery,
  env: LuaEnv,
  sf: LuaStackFrame,
  maxPass?: number,
): Promise<any[]> {
  if (!query.where) {
    return maxPass !== undefined ? docs.slice(0, maxPass) : docs;
  }
  const { matches } = planQuery(query, env, sf);
  const out: any[] = [];
  // Each match resolves as a microtask, so a long scan (every row of a
  // source on KV) would otherwise hold the main thread until it is done
  let lastYield = performance.now();
  for (const doc of docs) {
    if (performance.now() - lastYield >= YIELD_EVERY_MS) {
      await macrotaskYield();
      lastYield = performance.now();
    }
    if (await matches(doc)) {
      out.push(doc);
      if (maxPass !== undefined && out.length >= maxPass) {
        break;
      }
    }
  }
  return out;
}

async function executeChunkedHybridQuery(
  transport: IndexTransport,
  chunks: LocatorChunks,
  source: IndexSourceSpec,
  query: LuaCollectionQuery,
  residual: ResidualPlan,
  env: LuaEnv,
  sf: LuaStackFrame,
  config: Config,
  rows: IndexRows,
  resolvedDataRootTags?: string[],
): Promise<any[]> {
  const need = (query.offset ?? 0) + query.limit!;
  const survivors: any[] = [];
  const residualWhereQuery: LuaCollectionQuery = {
    objectVariable: query.objectVariable,
    where: residual.where,
  };

  let chunkOffset = 0;
  let checkedOverflow = false;

  while (survivors.length < need) {
    const resp = await chunks(chunkOffset);

    if (resp.kind === "error_bailout") {
      return fallbackErrorBailout(
        transport,
        resp.offending,
        source,
        query,
        env,
        sf,
        config,
        rows,
        resolvedDataRootTags,
      );
    }

    if (resp.kind === "overflow_bailout") {
      const allDocs = await hydrateAndEnrich(
        transport,
        resp.docs,
        source,
        config,
        rows,
      );
      return applyQuery(allDocs, query, env, sf, config);
    }

    if (resp.kind !== "locators") {
      throw new Error(
        `Unexpected response kind '${resp.kind}' during chunked locator streaming`,
      );
    }

    const [batchDocs, overflowDocs] = await Promise.all([
      hydrateAndEnrich(transport, resp.docs, source, config, rows),
      !checkedOverflow && resp.overflow_candidates.length > 0
        ? hydrateAndEnrich(
            transport,
            resp.overflow_candidates,
            source,
            config,
            rows,
          )
        : Promise.resolve([]),
    ]);

    if (!checkedOverflow) {
      checkedOverflow = true;
      if (overflowDocs.length > 0) {
        const passingOverflow = await filterDocsWithWhere(
          overflowDocs,
          query,
          env,
          sf,
        );
        survivors.push(...passingOverflow);
      }
    }

    if (survivors.length < need && batchDocs.length > 0) {
      const remaining = need - survivors.length;
      const passingBatch = await filterDocsWithWhere(
        batchDocs,
        residualWhereQuery,
        env,
        sf,
        remaining,
      );
      survivors.push(...passingBatch);
    }

    chunkOffset += LOCATOR_CHUNK_SIZE;
    if (chunkOffset >= resp.total_matched || resp.docs.length === 0) {
      break;
    }
  }

  if (hasPostWhereResidualStages(residual)) {
    return applyQuery(
      survivors,
      buildPostWhereQuery(query, residual),
      env,
      sf,
      config,
    );
  }
  return survivors;
}

/**
 * Whether only a row-wise `select` and/or `distinct`, with `limit`/`offset`,
 * are left for Lua, so rows can be read in the engine's order until the
 * limit is filled. Rows past that point never run `select`, and
 * `normalizeSelectResults` sees only the rows read.
 */
function canStreamSelect(
  plan: Awaited<ReturnType<typeof planSingleQuery>>["plan"],
  residual: ResidualPlan,
  query: LuaCollectionQuery,
): boolean {
  return (
    residual.where === undefined &&
    !residual.orderBy &&
    !residual.groupBy &&
    !residual.having &&
    (residual.select !== undefined || residual.distinct) &&
    residual.limit !== undefined &&
    residual.limit > 0 &&
    !plan.group_by &&
    !plan.aggregates &&
    !plan.project &&
    query.limit !== undefined
  );
}

/** How many locators to hydrate and select at a time. */
const SELECT_BATCH_MIN = 16;

async function executeStreamingSelectQuery(
  transport: IndexTransport,
  chunks: LocatorChunks,
  source: IndexSourceSpec,
  query: LuaCollectionQuery,
  residual: ResidualPlan,
  env: LuaEnv,
  sf: LuaStackFrame,
  config: Config,
  rows: IndexRows,
  resolvedDataRootTags?: string[],
): Promise<any[] | undefined> {
  const residualQuery = buildPostWhereQuery(query, residual);
  const lua = planQuery(residualQuery, env, sf, config);
  // A `select` that isn't row-wise (an aggregate) needs every row
  if (residual.select !== undefined && !lua.select) return undefined;

  const limit = residual.limit!;
  const need = (residual.offset ?? 0) + limit;
  const batchSize = Math.max(SELECT_BATCH_MIN, need);
  const selected: any[] = [];
  const seen = new Set<unknown>();
  let finished: any[] | undefined;
  const filled = () =>
    (residual.distinct ? seen.size : selected.length) >= need;

  const take = async (
    locators: DocLocator[],
    undecided = false,
  ): Promise<boolean> => {
    for (let i = 0; i < locators.length; i += batchSize) {
      let docs = await hydrateAndEnrich(
        transport,
        locators.slice(i, i + batchSize),
        source,
        config,
        rows,
      );
      // The engine couldn't decide the pushed `where` for these: Lua does
      if (undecided) docs = await filterDocsWithWhere(docs, query, env, sf);
      for (const doc of docs) {
        const value = lua.select ? await lua.select(doc) : doc;
        selected.push(value);
        if (residual.distinct) seen.add(distinctKey(value));
        if (filled()) {
          // `finish` may merge rows `seen` kept apart: then read on
          const results = await lua.finish(selected.slice());
          if (results.length >= limit) {
            finished = results;
            return true;
          }
        }
      }
    }
    return false;
  };

  let chunkOffset = 0;
  let checkedOverflow = false;
  while (true) {
    const resp = await chunks(chunkOffset);

    if (resp.kind === "error_bailout") {
      return fallbackErrorBailout(
        transport,
        resp.offending,
        source,
        query,
        env,
        sf,
        config,
        rows,
        resolvedDataRootTags,
      );
    }
    if (resp.kind === "overflow_bailout") {
      const allDocs = await hydrateAndEnrich(
        transport,
        resp.docs,
        source,
        config,
        rows,
      );
      return applyQuery(allDocs, query, env, sf, config);
    }
    if (resp.kind !== "locators") {
      throw new Error(
        `Unexpected response kind '${resp.kind}' during select streaming`,
      );
    }

    // Overflow candidates only come without an engine sort (it bails out
    // instead). Like the chunked path, they go first, in no defined order.
    if (!checkedOverflow) {
      checkedOverflow = true;
      if (await take(resp.overflow_candidates, true)) return finished;
    }
    if (await take(resp.docs)) return finished;

    chunkOffset += LOCATOR_CHUNK_SIZE;
    if (chunkOffset >= resp.total_matched || resp.docs.length === 0) {
      break;
    }
  }
  return lua.finish(selected);
}

/**
 * Whether no task, item or paragraph carries `tag`: those keep `name` and
 * `text` in their payload only, so the engine can't compare them.
 */
async function tagHoldsNoProseRows(
  transport: IndexTransport,
  tag: string,
): Promise<boolean> {
  const resp = await transport.execute({
    kind: "single",
    pred: {
      kind: "and",
      preds: [
        { kind: "tag", tag },
        {
          kind: "or",
          preds: [...PROSE_ROOT_TAGS].map((rt) => ({
            kind: "root_tag" as const,
            tag: rt,
          })),
        },
      ],
    },
    count_only: true,
  });
  return (
    resp.kind === "count" &&
    resp.count === 0 &&
    resp.overflow_candidates.length === 0
  );
}

/** A `tag` source, marked when its rows all store `name`/`text` as columns. */
export async function withProseStored(
  transport: IndexTransport,
  source: IndexSourceSpec,
): Promise<IndexSourceSpec> {
  if (
    source.kind !== "tag" ||
    source.proseStored !== undefined ||
    !transport.pushdown
  ) {
    return source;
  }
  return {
    ...source,
    proseStored: await tagHoldsNoProseRows(transport, source.tag),
  };
}

/**
 * The source as the planner sees it: for a `tag` source whether its rows
 * store prose as columns, and for `index.data()` the data root tags read
 * from the index.
 */
export async function prepareSingleSource(
  transport: IndexTransport,
  source: IndexSourceSpec,
  rows: IndexRows,
): Promise<PreparedSource> {
  const spec = await withProseStored(transport, source);
  const dataRootTags =
    spec.kind === "data" && !spec.tag && !spec.rootTags
      ? await resolveDataRootTags(transport)
      : spec.kind === "data"
        ? spec.rootTags
        : undefined;
  return { spec, rows, dataRootTags };
}

/** Plans and runs `query` on an index collection. */
export async function executeHybridQuery(
  collection: IndexQueryCollection,
  query: LuaCollectionQuery,
  env: LuaEnv,
  sf: LuaStackFrame,
  config: Config,
): Promise<any[]> {
  const { transport, indexSource: source, rows } = collection;
  const prepared = await prepareSingleSource(transport, source, rows);
  const resolvedDataRootTags = prepared.dataRootTags;

  const { plan, residual } = await planSingleQuery(prepared, query, env, sf, {
    pushdown: transport.pushdown,
    config,
  });

  // Use chunked locator streaming when residual `where` + `limit` coexist
  // without residual sorts, groupings, or distinct deduplication.
  const canStreamChunks =
    residual.where !== undefined &&
    !residual.orderBy &&
    !residual.groupBy &&
    !residual.having &&
    !residual.distinct &&
    (!plan.order_by || plan.order_by.length === 0) &&
    !plan.group_by &&
    !plan.project &&
    query.limit !== undefined &&
    query.limit > 0;

  if (canStreamSelect(plan, residual, query)) {
    const streamed = await executeStreamingSelectQuery(
      transport,
      locatorChunks(transport, plan),
      source,
      query,
      residual,
      env,
      sf,
      config,
      rows,
      resolvedDataRootTags,
    );
    if (streamed) return streamed;
  }

  if (canStreamChunks) {
    return executeChunkedHybridQuery(
      transport,
      locatorChunks(transport, plan),
      source,
      query,
      residual,
      env,
      sf,
      config,
      rows,
      resolvedDataRootTags,
    );
  }

  const resp = await transport.execute({ kind: "single", ...plan });

  switch (resp.kind) {
    case "error_bailout":
      return fallbackErrorBailout(
        transport,
        resp.offending,
        source,
        query,
        env,
        sf,
        config,
        rows,
        resolvedDataRootTags,
      );

    case "overflow_bailout": {
      const hydrated = await hydrateAndEnrich(
        transport,
        resp.docs,
        source,
        config,
        rows,
      );
      return applyQuery(hydrated, query, env, sf, config);
    }

    case "groups":
      return resp.groups.map((row) => {
        if (residual.scalarProjectAlias) {
          const val = row[residual.scalarProjectAlias];
          if (
            residual.multiKeyProjection?.aliases.includes(
              residual.scalarProjectAlias,
            ) &&
            val !== null &&
            typeof val === "object" &&
            !Array.isArray(val)
          ) {
            return buildMultiKeyTable(
              val as Record<string, any>,
              residual.multiKeyProjection,
            );
          }
          return jsToLuaValue(val ?? null);
        }
        return recordToSelectLuaTable(row, residual.multiKeyProjection);
      });

    case "projected": {
      const out = resp.rows.map((row) =>
        residual.scalarProjectAlias
          ? jsToLuaValue(row[residual.scalarProjectAlias] ?? null)
          : projectedRowToLuaTable(row),
      );

      if (resp.overflow_candidates.length > 0 && query.select) {
        const overflowDocs = await hydrateAndEnrich(
          transport,
          resp.overflow_candidates,
          source,
          config,
          rows,
        );
        const passingOverflow = await filterDocsWithWhere(
          overflowDocs,
          query,
          env,
          sf,
        );
        for (const doc of passingOverflow) {
          if (
            plan.limit !== null &&
            plan.limit !== undefined &&
            out.length >= plan.limit
          ) {
            break;
          }
          out.push(
            await evalSelectForOverflowItem(doc, query, plan.project, env, sf),
          );
        }
      }
      return residual.scalarProjectAlias ? out : normalizeSelectResults(out);
    }

    case "locators": {
      const [docs, overflowDocs] = await Promise.all([
        hydrateAndEnrich(transport, resp.docs, source, config, rows),
        resp.overflow_candidates.length > 0
          ? hydrateAndEnrich(
              transport,
              resp.overflow_candidates,
              source,
              config,
              rows,
            )
          : Promise.resolve([]),
      ]);

      let combined: any[];
      if (residual.where) {
        const residualWhereQuery: LuaCollectionQuery = {
          objectVariable: query.objectVariable,
          where: residual.where,
        };
        const [passingDocs, passingOverflow] = await Promise.all([
          filterDocsWithWhere(docs, residualWhereQuery, env, sf),
          filterDocsWithWhere(overflowDocs, query, env, sf),
        ]);
        combined = [...passingDocs, ...passingOverflow];
      } else if (overflowDocs.length > 0) {
        const passingOverflow = await filterDocsWithWhere(
          overflowDocs,
          query,
          env,
          sf,
        );
        combined = [...docs, ...passingOverflow];
      } else {
        combined = docs;
      }

      if (hasPostWhereResidualStages(residual)) {
        return applyQuery(
          combined,
          buildPostWhereQuery(query, residual),
          env,
          sf,
          config,
        );
      }
      if (plan.limit !== null && plan.limit !== undefined) {
        return combined.slice(0, plan.limit);
      }
      return combined;
    }

    default:
      throw new Error(`Unexpected response kind '${resp.kind}'`);
  }
}

/** An index collection whose `query` runs through the index engine. */
export function makeIndexCollection(
  fields: Omit<IndexQueryCollection, "query">,
): IndexQueryCollection {
  const collection: IndexQueryCollection = {
    ...fields,
    query: (query, env, sf, config) =>
      executeHybridQuery(collection, query, env, sf, config ?? fields.config),
  };
  return collection;
}
