import type { ObjectValue } from "@silverbulletmd/silverbullet/type/index";
import type { Config } from "../../config.ts";
import {
  applyQuery,
  type LuaCollectionQuery,
  planQuery,
} from "../../space_lua/query_collection.ts";
import {
  type LuaEnv,
  type LuaStackFrame,
  LuaTable,
} from "../../space_lua/runtime.ts";
import {
  filterDocsWithWhere,
  hasPostWhereResidualStages,
  projectedRows,
} from "./hybrid_executor.ts";
import type { NamedSource } from "./planner_join.ts";
import { enrichIndexObject, type JoinPlan } from "./planner_source.ts";
import {
  cleanRefKey,
  type DocLocator,
  type IndexTransport,
  type QueryResponse,
} from "./query_plan.ts";

function locatorKey(loc: DocLocator): string {
  return `${loc.page}\0${loc.tag}\0${loc.ref}`;
}

/** A join, planned and ready to run (`runPlanned`). */
export type PlannedJoin = JoinPlan & {
  kind: "join";
  transport: IndexTransport;
  sources: NamedSource[];
  query: LuaCollectionQuery;
  env: LuaEnv;
  sf: LuaStackFrame;
  config: Config;
};

/** Runs a planned join: the engine pairs rows, Lua runs the residual. */
export async function runJoin(planned: PlannedJoin): Promise<any[]> {
  const { transport, sources, query, env, sf, config } = planned;
  let { plan, residual } = planned;
  let resp: QueryResponse = await transport.execute({
    kind: "join",
    ...plan,
  });

  if (resp.kind === "projected") {
    const { finish } = planQuery(
      { ...query, where: undefined, orderBy: undefined },
      env,
      sf,
      config,
    );
    return finish(projectedRows(resp.rows, residual.scalarProjectAlias));
  }
  if (plan.project) {
    // Overflow or an older engine returns tuples. Reapply the original select.
    residual = { ...residual, select: query.select, isEmpty: false };
  }

  if (resp.kind === "error_bailout") {
    const rawDocs = await transport.hydrateLocators([resp.offending]);
    if (rawDocs.length > 0 && query.where) {
      const dummy = new LuaTable();
      for (let i = 0; i < sources.length; i++) {
        void dummy.rawSet(
          sources[i].name,
          enrichIndexObject(
            rawDocs[0],
            sources[i].spec,
            sources[i].rows,
            config,
          ),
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
      project: undefined,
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
    const { spec, rows } = sources[srcIdx];
    const enriched = enrichIndexObject(raw, spec, rows, config);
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
