import { wrongSpacePathError } from "@silverbulletmd/silverbullet/constants";
import { throttleImmediately } from "@silverbulletmd/silverbullet/lib/async";
import {
  deriveDbName,
  exportKey,
  importKey,
} from "@silverbulletmd/silverbullet/lib/crypto";
import {
  handleShareTarget,
  isShareTarget,
  refreshShareEligibility,
} from "./capture/intake.ts";
import { openCaptureStore } from "./capture/store.ts";
import { EncryptedKvPrimitives } from "./data/encrypted_kv_primitives.ts";
import { IndexedDBKvPrimitives } from "./data/indexeddb_kv_primitives.ts";
import type { LocalKvPrimitives } from "./data/kv_primitives.ts";
import { initLogger } from "./lib/logger.ts";
import { cachesToDelete } from "./service_worker/cache_generations.ts";
import { WorkerLogout } from "./service_worker/logout.ts";
import { ProxyRouter } from "./service_worker/proxy_router.ts";
import { SyncEngine } from "./service_worker/sync_engine.ts";
import { getOrCreateClientId } from "./spaces/client_id.ts";
import { fsEndpoint } from "./spaces/constants.ts";
import { DataStoreSpacePrimitives } from "./spaces/datastore_space_primitives.ts";
import { HttpSpacePrimitives } from "./spaces/http_space_primitives.ts";
import { decodeSafetyText } from "./sync_recovery.ts";
import { deleteSpaceCaches } from "./tooling_cache.ts";
import type {
  ServiceWorkerSourceMessage,
  ServiceWorkerTargetMessage,
} from "./types/ui.ts";

const logger = initLogger("[Service Worker]");
// Each window shows these in its Workbench console. Posted directly, not via
// broadcastMessage, which itself logs when no window is listening
logger.forwardTo((entry) => {
  // @ts-expect-error: service worker API
  const clients: any = self.clients;
  clients
    .matchAll({ type: "window" })
    .then((windows: any[]) => {
      for (const w of windows) {
        w.postMessage({
          type: "log",
          entry,
        } satisfies ServiceWorkerSourceMessage);
      }
    })
    .catch(() => {
      // Best effort: the line is still in the server log buffer
    });
});

// Note: the only thing cached here is SilverBullet client assets, files are kept in IndexedDB
const CACHE_NAME = "{{CACHE_NAME}}";

//`location.href` minus this worker's filename will be our base URL, including any URL prefix
//(-1 is to remove the trailing '/')
const workerFilename = location.pathname.substring(
  location.pathname.lastIndexOf("/") + 1,
);
const baseURI = location.href.substring(
  0,
  location.href.length - workerFilename.length - 1,
);
const basePathName = location.pathname.substring(
  0,
  location.pathname.length - workerFilename.length - 1,
);

const precacheFiles = Object.fromEntries(
  // Dynamically replaced during build
  "{{PRECACHE_FILES}}"
    .split(",")
    .map((path) => [path, `${baseURI}${path}?v=${CACHE_NAME}`, path]),
); // Cache busting

const proxyRouter = new ProxyRouter(basePathName, baseURI, precacheFiles);
const captureStore = openCaptureStore(`${location.origin}${location.pathname}`);

let configuring = false;

// @ts-expect-error: debugging
globalThis.proxyRouter = proxyRouter;

// This is the in-memory store of an encryption key that SB clients and the index engine can share without asking for it constantly
let encryptionKeyMemoryStore: CryptoKey | undefined;
let keyGeneration = 0;
let syncDatabaseName: string | undefined;
const workerLogout = new WorkerLogout(
  async () => {
    // @ts-expect-error: service worker API
    const clients = await self.clients.matchAll({
      type: "window",
      includeUncontrolled: true,
    });
    return clients.filter(
      (client: { frameType: string }) => client.frameType !== "nested",
    );
  },
  async () => {
    keyGeneration++;
    encryptionKeyMemoryStore = undefined;
    proxyRouter.reset();
    await (await captureStore).destroy();
    // Must not stop the unregistration below
    await deleteSpaceCaches().catch((e) =>
      console.error("Could not delete cached Library pages:", e),
    );
    // @ts-expect-error: service worker API
    await self.registration.unregister();
  },
  async () => {
    const engine = proxyRouter.syncEngine;
    if (engine) {
      while ((await engine.syncSpace()) !== 0) {
        if (!workerLogout.active) throw new Error("Logout was canceled.");
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return syncDatabaseName ? [syncDatabaseName] : [];
    } else if (
      (await indexedDB.databases()).some((db) =>
        db.name?.startsWith("sb_files_"),
      )
    ) {
      throw new Error(
        "Open this space to synchronize its local data, or force logout to discard it.",
      );
    }
    return [];
  },
);

// Let's clean this encryptionKey if there's no more clients left for a little while, asking to re-enter
setInterval(() => {
  // @ts-expect-error: service worker API
  globalThis.clients.matchAll().then((clients) => {
    if (clients.length === 0 && encryptionKeyMemoryStore) {
      console.info("No more clients, flushing encryption key");
      encryptionKeyMemoryStore = undefined;
    }
  });
}, 5000); // little while is 5s

self.addEventListener("message", async (event: any) => {
  const message: ServiceWorkerTargetMessage = event.data;
  switch (message.type) {
    case "logout-sync":
    case "logout-cancel":
    case "logout-clear":
    case "logout-complete":
    case "logout-revoked":
    case "logout-preserve":
    case "logout-force": {
      event.waitUntil(workerLogout.handle(message, event.ports[0]));
      break;
    }
    case "skip-waiting": {
      // @ts-expect-error: Skip waiting to activate this service worker immediately
      self.skipWaiting();
      break;
    }
    case "shutdown": {
      proxyRouter.reset();
      break;
    }
    case "flush-cache": {
      const cacheNames = await caches.keys();

      await Promise.all(
        cacheNames.map((cacheName) => {
          if (cacheName !== CACHE_NAME) {
            console.log("Removing cache", cacheName);
            return caches.delete(cacheName);
          }
        }),
      );
      broadcastMessage({
        type: "cacheFlushed",
      });
      break;
    }
    case "wipe-data": {
      await (await captureStore).clear();
      await deleteSpaceCaches().catch((e) =>
        console.error("Could not delete cached Library pages:", e),
      );
      if (proxyRouter.syncEngine) {
        await proxyRouter.syncEngine.wipe();
      } else {
        console.warn(
          "Sync engine not started, deleting sync databases directly",
        );
        for (const db of await indexedDB.databases()) {
          if (db.name?.startsWith("sb_files_")) {
            await new Promise<void>((resolve) => {
              const req = indexedDB.deleteDatabase(db.name!);
              req.onsuccess = req.onerror = req.onblocked = () => resolve();
            });
          }
        }
      }
      // Always confirm, otherwise the client waits for ever (e.g. when the
      // worker was restarted and has no sync engine yet)
      broadcastMessage({
        type: "dataWiped",
      });
      break;
    }
    case "perform-file-sync": {
      if (proxyRouter.syncEngine) {
        proxyRouter.syncEngine.requestFileSync(
          message.path,
          message.remoteLastModified !== undefined
            ? {
                type: "remote",
                lastModified: message.remoteLastModified,
                hash: message.remoteRevisionHash,
              }
            : { type: "any" },
        );
      } else {
        console.warn(
          "Ignoring perform-file-sync request, proxy not configured yet",
        );
      }

      break;
    }
    case "perform-space-sync": {
      if (proxyRouter.syncEngine) {
        proxyRouter.syncEngine.requestSpaceSync();
      } else {
        console.warn(
          "Ignoring perform-space-sync request, proxy not configured yet",
        );
      }
      break;
    }
    case "declare-divergent-base": {
      await proxyRouter.syncEngine?.declareDivergentBase(
        message.path,
        message.baseText,
      );
      // The client waits for this before writing the divergent buffer.
      event.ports[0]?.postMessage({ type: "divergent-base-declared" });
      break;
    }
    case "realtime-status": {
      proxyRouter.syncEngine?.notifyRealtimeStatus(message.connected);
      break;
    }
    case "get-encryption-key": {
      if (workerLogout.active) break;
      event.source.postMessage({
        type: "encryption-key",
        key:
          encryptionKeyMemoryStore &&
          (await exportKey(encryptionKeyMemoryStore)),
      } as ServiceWorkerSourceMessage);
      break;
    }
    case "set-encryption-key": {
      if (workerLogout.active) break;
      const generation = keyGeneration;
      const key = await importKey(message.key);
      if (generation !== keyGeneration || workerLogout.active) break;
      encryptionKeyMemoryStore = key;
      console.info("Encryption phrase set");
      event.ports[0]?.postMessage({ type: "encryption-key-set" });
      break;
    }
    case "list-safety": {
      const raw = (await proxyRouter.syncEngine?.listSafety()) ?? [];
      const entries = await Promise.all(
        raw.map(async (entry) => {
          const data = await proxyRouter.syncEngine?.getSafety(entry.hash);
          return {
            ...entry,
            binary: data ? decodeSafetyText(data) === null : true,
          };
        }),
      );
      event.source.postMessage({
        type: "safety-list",
        entries,
      } as ServiceWorkerSourceMessage);
      break;
    }
    case "get-safety": {
      const data =
        (await proxyRouter.syncEngine?.getSafety(message.hash)) ?? null;
      event.source.postMessage({
        type: "safety-content",
        hash: message.hash,
        data,
      } as ServiceWorkerSourceMessage);
      break;
    }
    case "config": {
      if (workerLogout.active) break;
      const generation = keyGeneration;
      const encryptionKey = encryptionKeyMemoryStore;
      const config = message.config;
      await (await captureStore).configure(
        config.shareOwnerId ?? "",
        !!config.shareOwnerId &&
          !config.readOnly &&
          !config.enableClientEncryption &&
          !config.disableServiceWorker,
      );
      // Refreshed ahead of the configured check: a space added since this
      // worker booted must stop being answered locally right away.
      proxyRouter.setSpacePrefixes(config.spacePrefixes ?? []);
      if (
        proxyRouter.syncEngine &&
        proxyRouter.syncEngine.owner !== config.shareOwnerId
      ) {
        proxyRouter.reset();
      }
      if (isConfigured()) {
        console.debug(
          "Service worker already configured: updating configs and syncing",
        );
        proxyRouter.pageAttached({
          syncDocuments: config.syncDocuments,
          syncIgnore: config.syncIgnore,
        });

        return;
      } else {
        console.debug("Service being configured with", config);
      }
      if (configuring) {
        console.debug("Configuration already in progress, skipping");
        return;
      }
      configuring = true;
      const configureStart = performance.now();
      setTimeout(() => {
        configuring = false;
      }, 5000);
      try {
        if (config.enableClientEncryption) {
          if (!encryptionKey) {
            console.error(
              "Supposed to use encryption, but no phrase set yet, auth error",
            );
            broadcastMessage({
              type: "auth-error",
              message: "Re-authentication required, redirecting...",
              actionOrRedirectHeader: ".auth",
            });
            return;
          }
        }

        const spaceFolderPath = config.spaceFolderPath;
        const dbName = await deriveDbName(
          "files",
          spaceFolderPath,
          baseURI,
          encryptionKey,
        );

        if (config.logPush) {
          setInterval(() => {
            void logger.postToServer(".logs", "service_worker");
          }, 1000);
        }

        let kv: LocalKvPrimitives = new IndexedDBKvPrimitives(dbName);
        await (kv as IndexedDBKvPrimitives).init();
        console.debug("Using IndexedDB database", dbName);

        if (encryptionKey) {
          kv = new EncryptedKvPrimitives(kv, encryptionKey);
          await (kv as EncryptedKvPrimitives).init();
          console.log("Enabled client-side encryption for synced files");
        }

        const local = new DataStoreSpacePrimitives(kv);

        const clientId = await getOrCreateClientId(kv);

        const remote = new HttpSpacePrimitives(
          basePathName + fsEndpoint,
          spaceFolderPath,
          (message, actionOrRedirectHeader) => {
            console.error(
              "[service proxy error]",
              message,
              actionOrRedirectHeader,
            );
            if (message === wrongSpacePathError.message) {
              proxyRouter.reset();
            }
            broadcastMessage({
              type: "auth-error",
              message,
              actionOrRedirectHeader,
            });
          },
          undefined,
          clientId,
          "sync",
          undefined,
          config.shareOwnerId,
        );

        const syncEngine = new SyncEngine(
          kv,
          local,
          remote,
          config.shareOwnerId,
        );
        syncEngine.setSyncConfig({
          syncDocuments: config.syncDocuments,
          syncIgnore: config.syncIgnore,
        });
        const syncStartBegin = performance.now();
        try {
          await syncEngine.start();
        } catch (e) {
          syncEngine.stop();
          broadcastMessage({ type: "sync-error", message: String(e) });
          return;
        }

        if (generation !== keyGeneration || workerLogout.active) {
          syncEngine.stop();
          return;
        }
        syncDatabaseName = dbName;
        proxyRouter.configure(syncEngine);
        console.debug(
          `[Boot] service worker configured in ${Math.round(
            performance.now() - configureStart,
          )}ms (sync engine start: ${Math.round(
            performance.now() - syncStartBegin,
          )}ms)`,
        );

        proxyRouter.on({
          observedRequest: (path) => {
            // This is triggered for the currently open file, we want to proactively sync it to keep it up to date
            proxyRouter.syncEngine?.requestFileSync(path, { type: "probe" });
          },
          onlineStatusUpdated: (isOnline) => {
            broadcastMessage({
              type: "online-status",
              isOnline,
            });
          },
        });
        syncEngine.on({
          syncProgress: (status) => {
            broadcastMessage({
              type: "sync-status",
              status,
            });
          },
          syncConflict: (path) => {
            console.warn("Sync conflict detected:", path);
            broadcastMessage({
              type: "sync-conflict",
              path,
            });
          },
          suppressedDeletion: (path) => {
            broadcastMessage({
              type: "suppressed-deletion",
              path,
            });
          },
          writeRefused: (path, undone) => {
            broadcastMessage({
              type: "write-refused",
              path,
              undone,
            });
          },
          spaceSyncComplete: (operations) => {
            broadcastMessage({
              type: "space-sync-complete",
              operations,
            });
          },
          fileSyncComplete: (path, operations) => {
            broadcastMessage({
              type: "file-sync-complete",
              path,
              operations,
            });
          },
          fileSynced: (path) => {
            broadcastMessage({
              type: "file-synced",
              path,
            });
          },
          syncError: (error, path) => {
            broadcastMessage({
              type: "sync-error",
              message: error.message,
              path,
            });
          },
        });
      } finally {
        configuring = false;
      }
      break;
    }
  }
});

function broadcastMessage(message: ServiceWorkerSourceMessage) {
  // @ts-expect-error: service worker API
  const clients: any = self.clients;
  clients
    .matchAll({
      type: "window",
    })
    .then((clients: any[]) => {
      clients.forEach((client) => {
        client.postMessage(message);
      });
      if (clients.length === 0) {
        console.debug(
          "No clients are listening for messages, dropping message",
          message,
        );
      }
    });
}

const throttledServiceWorkerStarted = throttleImmediately(() => {
  broadcastMessage({
    type: "service-worker-started",
  });
}, 100);

self.addEventListener("fetch", (event: any) => {
  if (!isConfigured()) {
    throttledServiceWorkerStarted();
  }

  if (isShareTarget(event.request, basePathName, location.origin)) {
    event.respondWith(
      captureStore.then(async (store) => {
        await refreshShareEligibility(store, `${baseURI}/.config`);
        return handleShareTarget(event.request, basePathName, store);
      }),
    );
    return;
  }

  const url = new URL(event.request.url);
  const captureId = url.searchParams.get("capture");
  if (
    event.request.mode === "navigate" &&
    url.origin === location.origin &&
    url.pathname === `${basePathName}/` &&
    captureId
  ) {
    event.respondWith(
      (async () => {
        const store = await captureStore;
        const config = await store.getConfiguration();
        if (config && (await store.get(captureId, config.ownerId))) {
          const shell = await caches.match(precacheFiles["/"]);
          if (shell) return shell;
        }
        return fetch(event.request);
      })(),
    );
    return;
  }

  proxyRouter.onFetch(event);
});

self.addEventListener("install", (event: any) => {
  console.debug("Installing service worker...");
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      console.debug("Now pre-caching client files");
      await cache.addAll(
        Object.values<string>(precacheFiles).map(
          (url) => new Request(url, { cache: "reload" }),
        ),
      );
      console.debug(Object.keys(precacheFiles).length, "client files cached");
      // @ts-expect-error: Force the waiting service worker to become the active service worker
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event: any) => {
  console.debug("Activating new service worker!");

  if (!isConfigured()) {
    throttledServiceWorkerStarted();
  }

  event.waitUntil(
    (async () => {
      await Promise.all(
        cachesToDelete(await caches.keys(), CACHE_NAME).map((cacheName) => {
          console.log("Removing old cache", cacheName);
          return caches.delete(cacheName);
        }),
      );
      // @ts-expect-error: Take control of all clients as soon as the service worker activates
      await clients.claim();
    })(),
  );
});

console.debug("Service worker loaded");

function isConfigured() {
  return !!proxyRouter.syncEngine;
}
