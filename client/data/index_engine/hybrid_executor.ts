import type { ObjectValue } from "@silverbulletmd/silverbullet/type/index";
import { Config } from "../../config.ts";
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
import { setCrossJoinExecutor } from "../../space_lua/query_build.ts";
import { SLIQ_NULL } from "../../space_lua/sliq_null.ts";
import {
  cleanRefKey,
  type DocLocator,
  type IndexTransport,
  type ProjectField,
  type QueryResponse,
} from "./query_plan.ts";
import {
  buildSourcePredicate,
  enrichIndexObject,
  getCollectionTransport,
  type IndexEnricher,
  type IndexSourceSpec,
  isIndexQueryCollection,
  type MultiKeyProjectionInfo,
  planJoinQuery,
  PROSE_ROOT_TAGS,
  planSingleQuery,
  type ResidualPlan,
} from "./query_planner.ts";

const LOCATOR_CHUNK_SIZE = 500;

async function resolveDataRootTags(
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
    project: [{ alias: "name", field: "name" }],
    distinct: true,
  });

  const tags = new Set<string>(["data"]);
  if (resp.kind === "projected") {
    for (const row of resp.rows) {
      if (typeof row.name === "string" && row.name) {
        tags.add(row.name);
      }
    }
    if (resp.overflow_candidates.length > 0) {
      const extra = await transport.hydrateLocators(resp.overflow_candidates);
      for (const obj of extra) {
        if (
          obj?.parent === "data" &&
          typeof obj.name === "string" &&
          obj.name
        ) {
          tags.add(obj.name);
        }
      }
    }
  } else if (resp.kind === "overflow_bailout") {
    const docs = await transport.hydrateLocators(resp.docs);
    for (const obj of docs) {
      if (obj?.parent === "data" && typeof obj.name === "string" && obj.name) {
        tags.add(obj.name);
      }
    }
  }
  return [...tags];
}

async function hydrateAndEnrich(
  transport: IndexTransport,
  locators: DocLocator[],
  source: IndexSourceSpec,
  config: Config,
  enricher?: IndexEnricher,
): Promise<any[]> {
  if (locators.length === 0) return [];
  const rawDocs = await transport.hydrateLocators(locators);
  const out: any[] = [];
  for (const obj of rawDocs) {
    const enriched = enrichIndexObject(obj, source, config, enricher);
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

function hasPostWhereResidualStages(residual: ResidualPlan): boolean {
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
  enricher?: IndexEnricher,
  resolvedDataRootTags?: string[],
): Promise<any[]> {
  const offendingDocs = await hydrateAndEnrich(
    transport,
    [offending],
    source,
    config,
    enricher,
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
  const allDocs = await hydrateAndEnrich(
    transport,
    locs,
    source,
    config,
    enricher,
  );
  return applyQuery(allDocs, query, env, sf, config);
}

async function filterDocsWithWhere(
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
  for (const doc of docs) {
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
  source: IndexSourceSpec,
  query: LuaCollectionQuery,
  plan: Awaited<ReturnType<typeof planSingleQuery>>["plan"],
  residual: ResidualPlan,
  env: LuaEnv,
  sf: LuaStackFrame,
  config: Config,
  enricher?: IndexEnricher,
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
    const resp = await transport.execute({
      kind: "single",
      ...plan,
      offset: chunkOffset,
      limit: LOCATOR_CHUNK_SIZE,
    });

    if (resp.kind === "error_bailout") {
      return fallbackErrorBailout(
        transport,
        resp.offending,
        source,
        query,
        env,
        sf,
        config,
        enricher,
        resolvedDataRootTags,
      );
    }

    if (resp.kind === "overflow_bailout") {
      const allDocs = await hydrateAndEnrich(
        transport,
        resp.docs,
        source,
        config,
        enricher,
      );
      return applyQuery(allDocs, query, env, sf, config);
    }

    if (resp.kind !== "locators") {
      throw new Error(
        `Unexpected response kind '${resp.kind}' during chunked locator streaming`,
      );
    }

    const [batchDocs, overflowDocs] = await Promise.all([
      hydrateAndEnrich(transport, resp.docs, source, config, enricher),
      !checkedOverflow && resp.overflow_candidates.length > 0
        ? hydrateAndEnrich(
            transport,
            resp.overflow_candidates,
            source,
            config,
            enricher,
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
 * `normalizeSelectResults` sees only the rows read: the same trade the KV
 * engine makes for `select ... limit` (`KvIndexTransport.queryTag`).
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
  source: IndexSourceSpec,
  query: LuaCollectionQuery,
  plan: Awaited<ReturnType<typeof planSingleQuery>>["plan"],
  residual: ResidualPlan,
  env: LuaEnv,
  sf: LuaStackFrame,
  config: Config,
  enricher?: IndexEnricher,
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
        enricher,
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
    const resp = await transport.execute({
      kind: "single",
      ...plan,
      offset: chunkOffset,
      limit: LOCATOR_CHUNK_SIZE,
    });

    if (resp.kind === "error_bailout") {
      return fallbackErrorBailout(
        transport,
        resp.offending,
        source,
        query,
        env,
        sf,
        config,
        enricher,
        resolvedDataRootTags,
      );
    }
    if (resp.kind === "overflow_bailout") {
      const allDocs = await hydrateAndEnrich(
        transport,
        resp.docs,
        source,
        config,
        enricher,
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
async function withProseStored(
  transport: IndexTransport,
  source: IndexSourceSpec,
): Promise<IndexSourceSpec> {
  if (source.kind !== "tag" || source.proseStored !== undefined) return source;
  return {
    ...source,
    proseStored: await tagHoldsNoProseRows(transport, source.tag),
  };
}

/**
 * The source as the planner sees it: with its enricher, and for `index.data()`
 * the data root tags read from the index.
 */
export async function prepareSingleSource(
  transport: IndexTransport,
  source: IndexSourceSpec,
  enricher?: IndexEnricher,
): Promise<{ source: IndexSourceSpec; resolvedDataRootTags?: string[] }> {
  source = await withProseStored(transport, source);
  const resolvedDataRootTags =
    source.kind === "data" && !source.tag && !source.rootTags
      ? await resolveDataRootTags(transport)
      : source.kind === "data"
        ? source.rootTags
        : undefined;
  return {
    source: enricher ? { ...source, enricher } : source,
    resolvedDataRootTags,
  };
}

export async function executeHybridQuery(
  transport: IndexTransport,
  source: IndexSourceSpec,
  query: LuaCollectionQuery,
  env: LuaEnv,
  sf: LuaStackFrame,
  config: Config = new Config(),
  enricher?: IndexEnricher,
): Promise<any[]> {
  const { source: effectiveSource, resolvedDataRootTags } =
    await prepareSingleSource(transport, source, enricher);

  const { plan, residual } = await planSingleQuery(
    effectiveSource,
    query,
    env,
    sf,
    config,
    resolvedDataRootTags,
  );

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
      source,
      query,
      plan,
      residual,
      env,
      sf,
      config,
      enricher,
      resolvedDataRootTags,
    );
    if (streamed) return streamed;
  }

  if (canStreamChunks) {
    return executeChunkedHybridQuery(
      transport,
      source,
      query,
      plan,
      residual,
      env,
      sf,
      config,
      enricher,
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
        enricher,
        resolvedDataRootTags,
      );

    case "overflow_bailout": {
      const hydrated = await hydrateAndEnrich(
        transport,
        resp.docs,
        source,
        config,
        enricher,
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
          enricher,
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
        hydrateAndEnrich(transport, resp.docs, source, config, enricher),
        resp.overflow_candidates.length > 0
          ? hydrateAndEnrich(
              transport,
              resp.overflow_candidates,
              source,
              config,
              enricher,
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

function locatorKey(loc: DocLocator): string {
  return `${loc.page}\0${loc.tag}\0${loc.ref}`;
}

export async function resolveJoinSources(
  transport: IndexTransport,
  sources: { name: string; source: IndexSourceSpec }[],
): Promise<
  { name: string; source: IndexSourceSpec; resolvedDataRootTags?: string[] }[]
> {
  const needsDataRootTags = sources.some(
    (s) => s.source.kind === "data" && !s.source.tag && !s.source.rootTags,
  );
  const sharedRootTags = needsDataRootTags
    ? await resolveDataRootTags(transport)
    : undefined;

  return Promise.all(
    sources.map(async (s) => ({
      ...s,
      source: await withProseStored(transport, s.source),
      resolvedDataRootTags:
        s.source.kind === "data" && !s.source.tag && !s.source.rootTags
          ? sharedRootTags
          : s.source.kind === "data"
            ? s.source.rootTags
            : undefined,
    })),
  );
}

async function executePlannedJoin(
  transport: IndexTransport,
  sources: { name: string; source: IndexSourceSpec }[],
  planned: NonNullable<Awaited<ReturnType<typeof planJoinQuery>>>,
  query: LuaCollectionQuery,
  env: LuaEnv,
  sf: LuaStackFrame,
  config: Config,
): Promise<any[]> {
  let { plan, residual } = planned;
  let resp: QueryResponse = await transport.execute({
    kind: "join",
    ...plan,
  });

  if (resp.kind === "error_bailout") {
    const rawDocs = await transport.hydrateLocators([resp.offending]);
    if (rawDocs.length > 0 && query.where) {
      const dummy = new LuaTable();
      for (let i = 0; i < sources.length; i++) {
        void dummy.rawSet(
          sources[i].name,
          enrichIndexObject(rawDocs[0], sources[i].source, config),
        );
      }
      await planQuery({ where: query.where }, env, sf).matches(dummy);
    }
    throw new Error(`Join execution error bailout: ${resp.reason}`);
  }

  // If Rust join order_by or offset hit overflow, re-run join without sort/slice
  // so Rust still resolves the join pairs cleanly without Cartesian fallback.
  if (resp.kind === "overflow_bailout") {
    plan = {
      ...plan,
      order_by: [],
      offset: 0,
      limit: null,
    };
    residual = {
      where: residual.where,
      orderBy: query.orderBy,
      groupBy: query.groupBy,
      having: query.having,
      select: query.select,
      limit: query.limit,
      offset: query.offset,
      distinct: Boolean(query.select) && (query.distinct ?? false),
      isEmpty: false,
    };
    resp = await transport.execute({ kind: "join", ...plan });
  }

  if (resp.kind !== "join_pairs") {
    throw new Error(`Unexpected response kind '${resp.kind}' for join query`);
  }

  // Batch hydrate all unique locators referenced in both confirmed and overflow tuples.
  const uniqueLocators: DocLocator[] = [];
  const seenKeys = new Set<string>();
  const collectTupleLocators = (tuples: DocLocator[][]) => {
    for (const tuple of tuples) {
      for (const loc of tuple) {
        const k = locatorKey(loc);
        if (!seenKeys.has(k)) {
          seenKeys.add(k);
          uniqueLocators.push(loc);
        }
      }
    }
  };
  collectTupleLocators(resp.tuples);
  collectTupleLocators(resp.overflow_candidates);

  const rawByKey = new Map<string, ObjectValue>();
  if (uniqueLocators.length > 0) {
    const rawObjects = await transport.hydrateLocators(uniqueLocators);
    for (const obj of rawObjects) {
      const page = obj.page ?? obj.name ?? "";
      if (obj.tag && obj.ref) {
        rawByKey.set(`${page}\0${obj.tag}\0${obj.ref}`, obj);
        rawByKey.set(`${page}\0${obj.tag}\0${cleanRefKey(obj.ref, page)}`, obj);
      }
    }
    if (rawObjects.length === uniqueLocators.length) {
      for (let i = 0; i < uniqueLocators.length; i++) {
        rawByKey.set(locatorKey(uniqueLocators[i]), rawObjects[i]);
      }
    }
  }

  const enrichedCache = new Map<string, any>();
  const getEnrichedForSource = (srcIdx: number, loc: DocLocator): any => {
    const k = locatorKey(loc);
    const cacheKey = `${srcIdx}\0${k}`;
    if (enrichedCache.has(cacheKey)) return enrichedCache.get(cacheKey);
    const raw = rawByKey.get(k);
    if (!raw) return undefined;
    const enriched = enrichIndexObject(raw, sources[srcIdx].source, config);
    enrichedCache.set(cacheKey, enriched);
    return enriched;
  };

  const buildTupleRows = (tuples: DocLocator[][]): LuaTable[] => {
    const rows: LuaTable[] = [];
    for (const tuple of tuples) {
      const row = new LuaTable();
      let complete = true;
      for (let i = 0; i < sources.length; i++) {
        const val = getEnrichedForSource(i, tuple[i]);
        if (val === undefined) {
          complete = false;
          break;
        }
        void row.rawSet(sources[i].name, val);
      }
      if (complete) rows.push(row);
    }
    return rows;
  };

  const confirmedRows = buildTupleRows(resp.tuples);
  const overflowRows = buildTupleRows(resp.overflow_candidates);

  let combined: LuaTable[];
  if (residual.where) {
    const residualWhereQuery: LuaCollectionQuery = { where: residual.where };
    const fullWhereQuery: LuaCollectionQuery = { where: query.where };
    const [passingConfirmed, passingOverflow] = await Promise.all([
      filterDocsWithWhere(confirmedRows, residualWhereQuery, env, sf),
      filterDocsWithWhere(overflowRows, fullWhereQuery, env, sf),
    ]);
    combined = [...passingConfirmed, ...passingOverflow];
  } else if (overflowRows.length > 0) {
    const fullWhereQuery: LuaCollectionQuery = { where: query.where };
    const passingOverflow = await filterDocsWithWhere(
      overflowRows,
      fullWhereQuery,
      env,
      sf,
    );
    combined = [...confirmedRows, ...passingOverflow];
  } else {
    combined = confirmedRows;
  }

  if (hasPostWhereResidualStages(residual)) {
    return applyQuery(
      combined,
      {
        objectVariable: undefined,
        orderBy: residual.orderBy,
        groupBy: residual.groupBy,
        having: residual.having,
        select: residual.select,
        limit: residual.limit,
        offset: residual.offset,
        distinct: residual.distinct,
      },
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

export async function executeJoinQuery(
  transport: IndexTransport,
  sources: { name: string; source: IndexSourceSpec }[],
  query: LuaCollectionQuery,
  env: LuaEnv,
  sf: LuaStackFrame,
  config: Config = new Config(),
): Promise<any[]> {
  const resolvedSources = await resolveJoinSources(transport, sources);
  const planned = await planJoinQuery(resolvedSources, query, env, sf, config);
  if (planned) {
    return executePlannedJoin(
      transport,
      sources,
      planned,
      query,
      env,
      sf,
      config,
    );
  }

  // Fallback when called directly without pushable join edges
  const arrays: { name: string; items: any[] }[] = [];
  for (const s of resolvedSources) {
    const docs = await executeHybridQuery(
      transport,
      s.source,
      { distinct: false },
      env,
      sf,
      config,
    );
    arrays.push({ name: s.name, items: docs });
  }

  let product: Record<string, any>[] = [{}];
  for (const { name, items } of arrays) {
    const next: Record<string, any>[] = [];
    for (const combo of product) {
      for (const item of items) {
        next.push({ ...combo, [name]: item });
      }
    }
    product = next;
  }

  const rows = product.map((combo) => {
    const row = new LuaTable();
    for (const k in combo) {
      void row.rawSet(k, combo[k]);
    }
    return row;
  });

  return applyQuery(
    rows,
    { ...query, objectVariable: undefined },
    env,
    sf,
    config,
  );
}

/**
 * Intercept multi-source `from a = ..., b = ...` queries (`runCrossJoin` in
 * `query_build.ts`) when every
 * evaluated source is an `IndexQueryCollection` sharing one `IndexTransport` and
 * the `where` clause contains at least one pushable join predicate.
 */
export async function tryExecuteEvaluatedJoin(
  evaluated: { name: string; value: LuaValue }[],
  query: LuaCollectionQuery,
  env: LuaEnv,
  sf: LuaStackFrame,
  config?: Config,
): Promise<any[] | null> {
  if (evaluated.length < 2) return null;

  let sharedTransport: IndexTransport | undefined;
  let collectionConfig: Config | undefined;
  const sources: { name: string; source: IndexSourceSpec }[] = [];

  for (const item of evaluated) {
    if (!isIndexQueryCollection(item.value)) {
      return null;
    }
    const transport = getCollectionTransport(item.value);
    if (!transport) return null;
    if (!sharedTransport) {
      sharedTransport = transport;
    } else if (sharedTransport !== transport) {
      return null;
    }
    if (!collectionConfig && item.value.config) {
      collectionConfig = item.value.config;
    }
    sources.push({
      name: item.name,
      source: {
        ...item.value.indexSource,
        enricher: item.value.enricher ?? item.value.indexSource.enricher,
      } as IndexSourceSpec,
    });
  }

  if (!sharedTransport) return null;

  const resolvedConfig = config ?? collectionConfig ?? new Config();
  const resolvedSources = await resolveJoinSources(sharedTransport, sources);
  const planned = await planJoinQuery(
    resolvedSources,
    query,
    env,
    sf,
    resolvedConfig,
  );
  if (!planned) return null;

  return executePlannedJoin(
    sharedTransport,
    sources,
    planned,
    query,
    env,
    sf,
    resolvedConfig,
  );
}

setCrossJoinExecutor(tryExecuteEvaluatedJoin);
