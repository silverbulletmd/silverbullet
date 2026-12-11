// @vitest-environment happy-dom
import { expect, test } from "vitest";
import { Client } from "./client.ts";

test("a completed full sync refreshes write access", async () => {
  let refreshes = 0;
  const client = Object.assign(Object.create(Client.prototype), {
    fullSyncCompleted: true,
    syncedPaths: new Set(),
    versionsInSync: false,
    recentSyncFlashes: new Map(),
    eventHook: { dispatchEvent: async () => {} },
    refreshWriteAccess: async () => {
      refreshes++;
    },
  }) as Client;
  await client.handleServiceWorkerMessage({
    type: "space-sync-complete",
    operations: 0,
  });
  expect(refreshes).toBe(1);
});
