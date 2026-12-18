import type { IndexTransport } from "./query_plan.ts";

/**
 * `countTag` and `tagNames` as queries, for a transport whose `execute` runs
 * the whole plan (`pushdown`): the Wasm engine and Pro's native one. The KV
 * transport counts and lists from its keys instead, since it can run neither
 * plan.
 */
type QueryingTransport = Pick<IndexTransport, "execute" | "hydrateLocators">;

/** Objects indexed under `tag`. */
export async function countTagByQuery(
  transport: Pick<IndexTransport, "execute">,
  tag: string,
): Promise<number> {
  const resp = await transport.execute({
    kind: "single",
    pred: { kind: "tag", tag },
    count_only: true,
  });
  if (resp.kind !== "count") {
    return 0;
  }
  return resp.count + resp.overflow_candidates.length;
}

/** Names of the objects root-tagged `tag`, sorted. */
export async function tagNamesByQuery(
  transport: QueryingTransport,
): Promise<string[]> {
  const resp = await transport.execute({
    kind: "single",
    pred: {
      kind: "and",
      preds: [
        { kind: "tag", tag: "tag" },
        { kind: "root_tag", tag: "tag" },
      ],
    },
    project: [{ alias: "name", field: "name" }],
    distinct: true,
  });

  const names = new Set<string>();
  const add = (name: unknown) => {
    if (typeof name === "string") names.add(name);
  };
  if (resp.kind === "projected") {
    for (const row of resp.rows) add(row.name);
    if (resp.overflow_candidates.length > 0) {
      const extra = await transport.hydrateLocators(resp.overflow_candidates);
      for (const obj of extra) add(obj.name);
    }
  } else if (resp.kind === "overflow_bailout") {
    for (const obj of await transport.hydrateLocators(resp.docs)) {
      add(obj.name);
    }
  }
  return [...names].sort((a, b) => a.localeCompare(b));
}
