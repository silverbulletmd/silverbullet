// Index queries in two steps: `planCollections` prepares the sources against
// their engine and plans the query; `runPlanned` runs that plan.
// `index.explainQuery` takes only the first step, so an explanation is the
// plan a run executes.
import type { Config } from "../../config.ts";
import { walkLuaAst } from "../../space_lua/ast_walk.ts";
import type { LuaCollectionQuery } from "../../space_lua/query_collection.ts";
import type {
  LuaEnv,
  LuaStackFrame,
  LuaValue,
} from "../../space_lua/runtime.ts";
import {
  type PlannedSingle,
  responseLocators,
  runSingle,
} from "./hybrid_executor.ts";
import { type PlannedJoin, runJoin } from "./hybrid_join.ts";
import { NO_TRACE, type PlanTrace } from "./plan_notes.ts";
import { planJoinQuery } from "./planner_join.ts";
import {
  type IndexQueryCollection,
  type IndexSourceSpec,
  isIndexQueryCollection,
  PROSE_FIELDS,
  PROSE_ROOT_TAGS,
  type PreparedSource,
  reshapesRows,
} from "./planner_source.ts";
import type { IndexTransport } from "./query_plan.ts";
import { planSingleQuery } from "./query_planner.ts";

export type { PlannedJoin, PlannedSingle };

/** A collection a query reads, with the name the query binds it to. */
export type QuerySource = {
  name?: string;
  collection: IndexQueryCollection;
};

/** `data` plus every root tag declared by a tag record with parent "data". */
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
  });
  const tags = new Set<string>(["data"]);
  for (const obj of await transport.hydrateLocators(responseLocators(resp))) {
    if (obj?.parent === "data" && typeof obj.name === "string" && obj.name) {
      tags.add(obj.name);
    }
  }
  return [...tags];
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

const readsDataRootTags = (s: IndexSourceSpec) =>
  s.kind === "data" && !s.tag && !s.rootTags;

/**
 * The sources as the planner sees them: a `tag` source marked when its rows
 * store prose as columns, and `index.data()` with the data root tags read
 * from the index (once for all of them).
 */
async function prepareSources(
  transport: IndexTransport,
  collections: IndexQueryCollection[],
  query: LuaCollectionQuery,
): Promise<PreparedSource[]> {
  // Probing the tag costs a round trip to the host. A string key can
  // also name a prose column in t["name"] or table.select(t, "name").
  const checkProse =
    transport.pushdown &&
    collections.some((c) => c.indexSource.kind === "tag") &&
    walkLuaAst(query, (node) => {
      if (node.type === "Variable") return PROSE_FIELDS.has(node.name);
      if (node.type === "PropertyAccess")
        return PROSE_FIELDS.has(node.property);
      return node.type === "String" && PROSE_FIELDS.has(node.value);
    });
  const dataRootTags = collections.some((c) => readsDataRootTags(c.indexSource))
    ? await resolveDataRootTags(transport)
    : undefined;
  return Promise.all(
    collections.map(async ({ indexSource: s, rows }) => ({
      spec: checkProse ? await withProseStored(transport, s) : s,
      rows,
      dataRootTags: readsDataRootTags(s)
        ? dataRootTags
        : s.kind === "data"
          ? s.rootTags
          : undefined,
    })),
  );
}

/**
 * Plans `query` over `sources`: one source plans a single query, several a
 * join. Null when a join can't run in the engine (sources on different
 * engines, no pushable join edge, an engine without pushdown); the query
 * then runs as a cross join in Lua.
 */
export async function planCollections(
  sources: QuerySource[],
  query: LuaCollectionQuery,
  env: LuaEnv,
  sf: LuaStackFrame,
  config: Config,
  trace: PlanTrace = NO_TRACE,
): Promise<PlannedSingle | PlannedJoin | null> {
  const collections = sources.map((s) => s.collection);
  const { transport } = collections[0];
  if (collections.some((c) => c.transport !== transport)) {
    trace.warn("join", "join_source_unsupported");
    return null;
  }
  const prepared = await prepareSources(transport, collections, query);
  const ctx = { pushdown: transport.pushdown, config, trace };
  const run = { transport, query, env, sf, config };
  if (sources.length === 1) {
    const plan = await planSingleQuery(prepared[0], query, env, sf, ctx);
    return { kind: "single", ...run, source: prepared[0], ...plan };
  }
  // A cross join names every source
  const named = prepared.map((p, i) => ({ ...p, name: sources[i].name! }));
  const plan = await planJoinQuery(named, query, env, sf, ctx);
  return plan && { kind: "join", ...run, sources: named, ...plan };
}

export function runPlanned(planned: PlannedSingle | PlannedJoin) {
  return planned.kind === "single" ? runSingle(planned) : runJoin(planned);
}

/** Plans and runs `query` on one index collection. */
export async function executeHybridQuery(
  collection: IndexQueryCollection,
  query: LuaCollectionQuery,
  env: LuaEnv,
  sf: LuaStackFrame,
  config: Config,
): Promise<any[]> {
  const planned = await planCollections(
    [{ collection }],
    query,
    env,
    sf,
    config,
  );
  // One source always plans
  return runPlanned(planned!);
}

/** An index collection whose `query` runs through the index engine. */
export function makeIndexCollection(
  fields: Omit<IndexQueryCollection, "query">,
): IndexQueryCollection {
  const collection: IndexQueryCollection = {
    ...fields,
    query: (query, env, sf, config) =>
      executeHybridQuery(collection, query, env, sf, config ?? fields.config),
    async queryLength(query, env, sf, config) {
      const planned = await planCollections(
        [{ collection }],
        query,
        env,
        sf,
        config ?? fields.config,
      );
      if (planned?.kind !== "single") {
        throw new Error("Expected a single index source");
      }
      const { transport, plan, residual, source } = planned;
      if (
        transport.pushdown &&
        residual.isEmpty &&
        !reshapesRows(source.spec)
      ) {
        const resp = await transport.execute({
          kind: "single",
          ...plan,
          count_only: true,
        });
        if (resp.kind === "count" && resp.overflow_candidates.length === 0) {
          return resp.count;
        }
      }
      // Overflow and Lua predicates still need the rows. Reuse the plan so
      // row-invariant expressions are not evaluated a second time.
      return (await runSingle(planned)).length;
    },
    crossJoin: tryExecuteEvaluatedJoin,
  };
  return collection;
}

/**
 * Intercept multi-source `from a = ..., b = ...` queries (`runCrossJoin` in
 * `query_build.ts` asks the first source's collection) when every evaluated
 * source is an `IndexQueryCollection` sharing one `IndexTransport` and the `where` clause contains at least one
 * pushable join predicate.
 */
export async function tryExecuteEvaluatedJoin(
  evaluated: { name: string; value: LuaValue }[],
  query: LuaCollectionQuery,
  env: LuaEnv,
  sf: LuaStackFrame,
  config?: Config,
): Promise<any[] | null> {
  if (evaluated.length < 2) return null;
  const sources: QuerySource[] = [];
  for (const { name, value } of evaluated) {
    if (!isIndexQueryCollection(value)) return null;
    sources.push({ name, collection: value });
  }
  const planned = await planCollections(
    sources,
    query,
    env,
    sf,
    config ?? sources[0].collection.config,
  );
  return planned && runPlanned(planned);
}
