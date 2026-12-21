import { expect, test } from "vitest";
import "fake-indexeddb/auto";
import { EncryptedKvPrimitives } from "./encrypted_kv_primitives.ts";
import { deriveCTRKeyFromPassword } from "@silverbulletmd/silverbullet/lib/crypto";

import { IndexedDBKvPrimitives } from "./indexeddb_kv_primitives.ts";
import { allTests } from "./kv_primitives.test.ts";

test("Test IDB key primitives", async () => {
  const db = new IndexedDBKvPrimitives("test");
  await db.init();
  await allTests(db);
  db.close();
});

test.each([true, false])(
  "a local save aborts every guarded write, encrypted=%s",
  async (encrypted) => {
    const db = new IndexedDBKvPrimitives(crypto.randomUUID());
    await db.init();
    const kv = encrypted
      ? new EncryptedKvPrimitives(
          db,
          await deriveCTRKeyFromPassword("test", new Uint8Array(32)),
        )
      : db;
    if (kv instanceof EncryptedKvPrimitives) await kv.init();
    const keys = [
      ["meta", "b.md"],
      ["meta", "a.md"],
      ["$sync", "initial", "attempt", "0"],
    ];
    await kv.batchSet([{ key: keys[1], value: "local" }]);
    await expect(
      kv.batchInsert(
        keys.slice(0, 2).map((key) => ({ key, value: "incoming" })),
        [{ key: keys[2], value: "receipt" }],
        () => {},
      ),
    ).rejects.toMatchObject({ name: "ConstraintError" });
    expect(await kv.batchGet(keys)).toEqual([undefined, "local", undefined]);
    kv.close();
  },
);
