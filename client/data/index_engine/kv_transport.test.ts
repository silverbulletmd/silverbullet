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

  // `index.tasks("t")` listens on `task` only, and its answer changes.
  test("a secondary tag's delete announces the root tag too", async () => {
    const transport = await makeTransport();
    const res = await transport.deleteObject("A", "t", "A@1");
    expect(res.changed_tags).toEqual(["t", "task"]);
  });

  // The engine announces the tags a replaced object loses and its root tag.
  test("an upsert unindexes and announces the tags the replaced object lost, and the root tag", async () => {
    const transport = await makeTransport();
    const res = await transport.upsertPageObjects("A", [
      {
        object: { ref: "A@1", tag: "task", page: "A", tags: [] },
        indexed_tags: ["task"],
      },
    ]);
    expect(res.changed_tags).toEqual(["t", "task"]);
    expect(await transport.countTag("t")).toBe(3 + 2);
    const resp = await transport.execute({
      kind: "single",
      pred: { kind: "tag", tag: "t" },
    });
    expect(resp).toMatchObject({
      kind: "locators",
      docs: expect.not.arrayContaining([
        expect.objectContaining({ ref: "A@1" }),
      ]),
    });
  });

  test("an upsert of a new object announces its root tag even when not indexed under it", async () => {
    const transport = await makeTransport();
    const res = await transport.upsertPageObjects("D", [
      {
        object: { ref: "D@1", tag: "task", page: "D", tags: ["u"] },
        indexed_tags: ["u"],
      },
    ]);
    expect(res.changed_tags).toEqual(["task", "u"]);
  });

  describe("a transform that changed .tags", () => {
    // The object's `.tags` no longer lists what it was indexed under.
    async function seeded() {
      const ds = new DataStore(new MemoryKvPrimitives());
      const transport = new KvIndexTransport(ds);
      await transport.upsertPageObjects("A", [
        {
          object: { ref: "A@1", tag: "task", page: "A", tags: ["x"] },
          indexed_tags: ["task", "x", "stale"],
        },
      ]);
      const ridx = async () => {
        const keys: string[] = [];
        for await (const { key } of ds.query({ prefix: ["ridx", "A"] })) {
          keys.push(String(key[2]));
        }
        return keys.sort();
      };
      return { transport, ridx };
    }

    test("delete by root tag removes every ridx row of the ref", async () => {
      const { transport, ridx } = await seeded();
      expect(await ridx()).toEqual(["stale", "task", "x"]);
      const res = await transport.deleteObject("A", "task", "A@1");
      expect(res.changed_tags).toEqual(["stale", "task", "x"]);
      expect(await ridx()).toEqual([]);
      expect(await transport.countTag("stale")).toBe(0);
    });

    test("upsert removes the ridx rows of the tags it drops", async () => {
      const { transport, ridx } = await seeded();
      await transport.upsertPageObjects("A", [
        {
          object: { ref: "A@1", tag: "task", page: "A", tags: [] },
          indexed_tags: ["task"],
        },
      ]);
      expect(await ridx()).toEqual(["task"]);
    });

    test("deleting what is not there announces nothing", async () => {
      const { transport } = await seeded();
      const res = await transport.deleteObject("A", "task", "A@nope");
      expect(res.changed_tags).toEqual([]);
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

test("an or of tags scans only those tags", async () => {
  const ds = new DataStore(new MemoryKvPrimitives());
  const transport = new KvIndexTransport(ds);
  await transport.upsertPageObjects("P", [
    {
      object: { ref: "P@1", tag: "data", page: "P", itags: ["data"] },
      indexed_tags: ["data"],
    },
    {
      object: {
        ref: "P@2",
        tag: "contact",
        page: "P",
        tags: ["data"],
        itags: ["contact", "data"],
      },
      indexed_tags: ["contact", "data"],
    },
    {
      object: { ref: "P@3", tag: "task", page: "P", itags: ["task"] },
      indexed_tags: ["task"],
    },
  ]);
  const prefixes: unknown[] = [];
  const query = ds.query.bind(ds);
  ds.query = (opts) => {
    prefixes.push(opts.prefix);
    return query(opts);
  };
  const rootPred = (tag: string) => ({
    kind: "and" as const,
    preds: [
      { kind: "tag" as const, tag },
      { kind: "root_tag" as const, tag },
    ],
  });
  const resp = await transport.execute({
    kind: "single",
    pred: {
      kind: "and",
      preds: [
        { kind: "or", preds: [rootPred("data"), rootPred("contact")] },
        { kind: "includes", field: "itags", value: "data" },
      ],
    },
  });
  expect(
    resp.kind === "locators" && resp.docs.map((d) => d.ref).sort(),
  ).toEqual(["P@1", "P@2"]);
  expect(prefixes).toEqual([
    ["idx", "data"],
    ["idx", "contact"],
  ]);
});
