import { describe, expect, test } from "vitest";
import { DataStore } from "../datastore.ts";
import { MemoryKvPrimitives } from "../memory_kv_primitives.ts";
import { KvIndexTransport } from "./kv_transport.ts";
import type { QueryPlan } from "./query_plan.ts";

async function makeTransport(): Promise<KvIndexTransport> {
  const transport = new KvIndexTransport(
    new DataStore(new MemoryKvPrimitives()),
  );
  await transport.upsertPageObjects("Library/Std", [
    {
      object: { ref: "Library/Std", tag: "page", name: "Library/Std" },
      indexed_tags: ["page"],
    },
  ]);
  for (const name of ["A", "B", "C"]) {
    await transport.upsertPageObjects(name, [
      {
        object: { ref: name, tag: "page", name, tags: ["t"] },
        indexed_tags: ["page", "t"],
      },
      {
        object: { ref: `${name}@1`, tag: "task", page: name, tags: ["t"] },
        indexed_tags: ["task", "t"],
      },
    ]);
  }
  return transport;
}

describe("KvIndexTransport", () => {
  test("pushes nothing down", () => {
    const transport = new KvIndexTransport(
      new DataStore(new MemoryKvPrimitives()),
    );
    expect(transport.pushdown).toBe(false);
  });

  test("evaluates source predicates, sliced by offset and limit", async () => {
    const transport = await makeTransport();
    const resp = await transport.execute({
      kind: "single",
      pred: {
        kind: "and",
        preds: [
          { kind: "tag", tag: "t" },
          { kind: "root_tag", tag: "page" },
          {
            kind: "not",
            pred: { kind: "prefix", field: "name", prefix: "Library/" },
          },
        ],
      },
      offset: 1,
      limit: 1,
    });
    expect(resp).toMatchObject({
      kind: "locators",
      total_matched: 3,
      docs: [{ page: "B", tag: "page", ref: "B" }],
    });
  });

  test("counts what a source predicate matches", async () => {
    const transport = await makeTransport();
    const resp = await transport.execute({
      kind: "single",
      pred: {
        kind: "and",
        preds: [
          { kind: "tag", tag: "t" },
          {
            kind: "or",
            preds: [
              { kind: "root_tag", tag: "task" },
              { kind: "root_tag", tag: "item" },
            ],
          },
        ],
      },
      count_only: true,
    });
    expect(resp).toMatchObject({ kind: "count", count: 3 });
  });

  test.each<[string, QueryPlan]>([
    [
      "group by",
      { kind: "single", pred: { kind: "tag", tag: "page" }, group_by: ["x"] },
    ],
    [
      "order by",
      {
        kind: "single",
        pred: { kind: "tag", tag: "page" },
        order_by: [{ field: "name" }],
      },
    ],
    [
      "select",
      {
        kind: "single",
        pred: { kind: "tag", tag: "page" },
        project: [{ alias: "n", field: "name" }],
      },
    ],
    [
      "a range",
      {
        kind: "single",
        pred: { kind: "range", field: "n", min: { value: 1 } },
      },
    ],
    [
      "a join",
      {
        kind: "join",
        sources: [
          { alias: "a", pred: { kind: "tag", tag: "page" } },
          { alias: "b", pred: { kind: "tag", tag: "task" } },
        ],
        edges: [],
      },
    ],
  ])("refuses %s", async (_name, plan) => {
    const transport = await makeTransport();
    await expect(transport.execute(plan)).rejects.toThrow(
      /source predicates only/,
    );
  });
});
