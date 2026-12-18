// Opening the client's index at boot: the Wasm engine (reusing one started
// early when it is the right one), the KV engine when Wasm can't start, and
// the one-time purge of the KV index data an older client left behind.
import { deriveDbName } from "@silverbulletmd/silverbullet/lib/crypto";
import type { BootConfig } from "../../types/ui.ts";
import type { EventHook } from "../../plugos/hooks/event.ts";
import { timedSpan } from "../../lib/perf.ts";
import type { DataStore } from "../datastore.ts";
import type { KvKey } from "@silverbulletmd/silverbullet/type/datastore";
import { IndexedDBStore } from "./idb_store.ts";
import {
  KV_INDEX_VERSION_KEY,
  KV_REINDEX_IN_PROGRESS_KEY,
  KvIndexTransport,
} from "./kv_transport.ts";
import { InMemoryPayloadStore } from "./memory_store.ts";
import type { IndexTransport } from "./query_plan.ts";
import { LocalWasmTransport } from "./wasm_transport.ts";

const legacyIndexCleanedKey: KvKey = ["$legacyIndexCleaned"];

export const INDEX_ENGINE_FALLBACK =
  "SilverBullet's fast index couldn't start in this browser, so it is using a slower one: queries may be slow, and the first indexing can take minutes. Check the browser console for details.";

export const INDEX_ENGINE_LOCKDOWN =
  "This browser blocks WebAssembly and local storage, as Lockdown Mode does, so SilverBullet's index can't run and queries may be slow or empty. To fix this, exempt this site from Lockdown Mode (on iPhone and iPad: Settings > Privacy & Security > Lockdown Mode > Configure Web Browsing).";

/**
 * The notice for a client that fell back to the KV index. Without both
 * WebAssembly and IndexedDB (Lockdown Mode disables both), the KV index has
 * no storage either: the fix is exempting the site.
 */
export function indexFallbackNotice(
  env: { WebAssembly?: unknown; indexedDB?: unknown } = globalThis,
): string {
  return env.WebAssembly === undefined && env.indexedDB === undefined
    ? INDEX_ENGINE_LOCKDOWN
    : INDEX_ENGINE_FALLBACK;
}

/** The Wasm index over IndexedDB, or memory for an ephemeral space. */
export function makeWasmTransport(
  dbName: string,
  ephemeral: boolean,
  encryptionKey?: CryptoKey,
): LocalWasmTransport {
  return new LocalWasmTransport(
    ephemeral
      ? new InMemoryPayloadStore(dbName)
      : new IndexedDBStore(
          dbName,
          encryptionKey ? { encryptionKey } : undefined,
        ),
  );
}

export type PrestartedIndex = Promise<{
  dbName: string;
  ephemeral: boolean;
  transport: LocalWasmTransport;
}>;

/**
 * Starts loading the (unencrypted) Wasm index as soon as the boot config is
 * known, while boot still waits on the network for tooling and runs the
 * config scripts: on a warm reload that is the whole index init, off the
 * critical path. `openIndex` takes it over, and reports a failure.
 */
export function prestartIndex(bootConfig: BootConfig): PrestartedIndex {
  const ephemeral = !!bootConfig.ephemeralStorage;
  return deriveDbName(
    "index",
    bootConfig.spaceFolderPath,
    document.baseURI.replace(/\/$/, ""),
  ).then((dbName) => {
    const transport = makeWasmTransport(dbName, ephemeral);
    transport.init().catch(() => {});
    return { dbName, ephemeral, transport };
  });
}

/**
 * Starts the Wasm index, or, when it can't start (no WebAssembly, a failed
 * fetch, an IndexedDB error), the KV index instead, so the editor still
 * works. `fellBack` says which one runs.
 */
export async function startIndexTransport(
  wasm: IndexTransport,
  makeKv: () => IndexTransport,
): Promise<{ transport: IndexTransport; fellBack: boolean }> {
  try {
    await wasm.init();
    return { transport: wasm, fellBack: false };
  } catch (err) {
    // `init` loads the Wasm module and reads the IndexedDB snapshot: say
    // which failed by including the error itself
    console.error(
      `[index] The index engine failed to start, falling back to the KV index: ${err instanceof Error ? err.message : String(err)}`,
      err,
    );
    await wasm.close().catch(() => {});
    const kv = makeKv();
    await kv.init();
    return { transport: kv, fellBack: true };
  }
}

/**
 * Opens the index for this boot: the prestarted Wasm index when it is the one
 * this client would open (same database, no encryption), else a new one; the
 * KV index when Wasm can't start. Falling back re-arms the legacy purge, as
 * the KV index is about to be rebuilt.
 */
export async function openIndex(opts: {
  ds: DataStore;
  bootConfig: BootConfig;
  dbName: string;
  encryptionKey?: CryptoKey;
  prestarted?: Awaited<PrestartedIndex>;
}): Promise<{ transport: IndexTransport; fellBack: boolean }> {
  const { ds, bootConfig, dbName, encryptionKey, prestarted } = opts;
  const ephemeral = !!bootConfig.ephemeralStorage;
  const reuse =
    !encryptionKey &&
    prestarted?.dbName === dbName &&
    prestarted.ephemeral === ephemeral;
  if (prestarted && !reuse) void prestarted.transport.close();
  const wasm = reuse
    ? prestarted.transport
    : makeWasmTransport(dbName, ephemeral, encryptionKey);
  const opened = await timedSpan("index-init", () =>
    startIndexTransport(wasm, () => new KvIndexTransport(ds)),
  );
  if (opened.fellBack) await resetLegacyKvIndexCleanup(ds);
  return opened;
}

export async function resetLegacyKvIndexCleanup(ds: DataStore): Promise<void> {
  if (await ds.get(legacyIndexCleanedKey)) {
    await ds.delete(legacyIndexCleanedKey);
  }
}

/** Deletes the KV index data an older client left, once. */
export async function purgeLegacyKvIndexOnce(ds: DataStore): Promise<boolean> {
  if (await ds.get(legacyIndexCleanedKey)) {
    return false;
  }
  await new KvIndexTransport(ds).clearAll();
  await ds.batchDelete([KV_INDEX_VERSION_KEY, KV_REINDEX_IN_PROGRESS_KEY]);
  await ds.set(legacyIndexCleanedKey, true);
  return true;
}

/**
 * Purges the legacy KV index once the Wasm index has completed its first full
 * index, so a failed first index never leaves a user with neither.
 */
export function scheduleLegacyKvIndexCleanup(
  ds: DataStore,
  eventHook: EventHook,
  hasFullIndexCompleted: () => Promise<boolean>,
): void {
  let started = false;
  const runCleanup = () => {
    if (started) return;
    started = true;
    void purgeLegacyKvIndexOnce(ds).catch((err) => {
      console.warn("[index] Failed to purge legacy KV index:", err);
    });
  };
  const onReady = async () => {
    if (await hasFullIndexCompleted()) {
      eventHook.removeLocalListener("index:ready", onReady);
      runCleanup();
    }
  };
  eventHook.addLocalListener("index:ready", onReady);
  void hasFullIndexCompleted().then((done) => {
    if (done) {
      eventHook.removeLocalListener("index:ready", onReady);
      runCleanup();
    }
  });
}
