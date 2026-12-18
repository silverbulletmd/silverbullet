import type { ObjectValue } from "@silverbulletmd/silverbullet/type/index";
import { Config } from "../../config.ts";
import { setCrossJoinExecutor } from "../../space_lua/query_build.ts";
import {
  applyQuery,
  type LuaCollectionQuery,
  planQuery,
} from "../../space_lua/query_collection.ts";
import {
  type LuaEnv,
  type LuaStackFrame,
  LuaTable,
  type LuaValue,
} from "../../space_lua/runtime.ts";
import {
  filterDocsWithWhere,
  hasPostWhereResidualStages,
  resolveDataRootTags,
  withProseStored,
} from "./hybrid_executor.ts";
import { planJoinQuery } from "./planner_join.ts";
import {
  enrichIndexObject,
  getCollectionTransport,
  type IndexSourceSpec,
  isIndexQueryCollection,
} from "./planner_source.ts";
import {
  cleanRefKey,
  type DocLocator,
  type IndexTransport,
  type QueryResponse,
} from "./query_plan.ts";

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
      source: await withProseStored(transport, { ...s.source, transport }),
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
