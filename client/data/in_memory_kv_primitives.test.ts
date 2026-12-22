import { expect, test } from "vitest";
import { readFileSync } from "node:fs";
import { InMemoryKvPrimitives } from "./in_memory_kv_primitives.ts";
import { allTests } from "./kv_primitives.test.ts";

test("InMemoryKvPrimitives passes the shared KV suite", async () => {
  await allTests(new InMemoryKvPrimitives());
});

// The browser bundle cannot resolve Node built-ins; a "Shared computer"
// session loads this store in the editor.
test("InMemoryKvPrimitives imports nothing from Node", () => {
  const source = readFileSync(
    new URL("./in_memory_kv_primitives.ts", import.meta.url),
    "utf-8",
  );
  expect(source).not.toMatch(/from\s+["']node:/);
});

test("guarded inserts are atomic for duplicate or occupied keys and a failed guard", async () => {
  const db = new InMemoryKvPrimitives();
  const a = { key: ["a"], value: 1 },
    b = { key: ["b"], value: 2 };
  await db.batchSet([b]);
  for (const inserts of [
    [a, b],
    [a, a],
  ]) {
    await expect(
      db.batchInsert(inserts, [{ key: ["c"], value: 3 }], () => {}),
    ).rejects.toMatchObject({ name: "ConstraintError" });
  }
  await expect(
    db.batchInsert([a], [], () => {
      throw new Error("cancel");
    }),
  ).rejects.toThrow("cancel");
  expect(await db.batchGet([["a"], ["b"], ["c"]])).toEqual([
    undefined,
    2,
    undefined,
  ]);
  await db.batchInsert([a], [{ key: ["b"], value: 4 }], () => {});
  expect(await db.batchGet([["a"], ["b"]])).toEqual([1, 4]);
});
