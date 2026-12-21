import {
  notAuthenticatedError,
  offlineError,
} from "@silverbulletmd/silverbullet/constants";
import { safeRun } from "@silverbulletmd/silverbullet/lib/async";
import { applyCachedFonts } from "@silverbulletmd/silverbullet/lib/fonts";
import { loadConfig } from "./boot_config.ts";
import { loadBootFiles } from "./boot_fetch.ts";
import { Client } from "./client.ts";
import type { Config } from "./config.ts";
import { initLogger } from "./lib/logger.ts";
import { logoutInProgress } from "./logout.ts";
import { waitForLogout } from "./logout_state.ts";
import {
  flushCachesAndUnregisterServiceWorker,
  unregisterServiceWorkers,
} from "./service_worker/util.ts";
import { applyCachedTheme } from "./space_theme.ts";
import "./lib/polyfills.ts";
import { exportKey, importKey } from "@silverbulletmd/silverbullet/lib/crypto";
import { BoxProxy } from "./lib/box_proxy.ts";
import type { BootConfig } from "./types/ui.ts";
import "./debug.ts";
import { configureIcons } from "../plug-api/ui/icons/registry.ts";
import { hideBootIndicator } from "./lib/boot_indicator.ts";
import { recordMark } from "./lib/perf.ts";
import {
  compilerStats,
  setLuaSourceMaps,
} from "./space_lua/compiler/compile.ts";
import { runtimeStats } from "./space_lua/compiler/rt.ts";
import { generatedScript } from "./space_lua/compiler/sourcemap.ts";
import { bootBlocks } from "./tooling.ts";
import { bootToolingCache, cacheStorageToolingCache } from "./tooling_cache.ts";
import {
  fetchTooling,
  resolveBootTooling,
  type Tooling,
} from "./tooling_fetch.ts";
import { consoleLog } from "./workbench/console/console_log.ts";

// Initialize the runtime-bridge namespace. `??=` preserves any value an
// earlier init script may have already installed (desktop wrapper does this)
globalThis.sbRuntime ??= {};

const logger = initLogger("[Client]");

/**
 * Ask every same-origin SilverBullet service worker for an in-memory client
 * encryption key. Prefix-bound spaces have separate worker scopes, but an
 * account-managed server deliberately uses one salt and key across them.
 */
async function findEncryptionKey(
  accountManaged: boolean,
): Promise<CryptoKey | undefined> {
  if (!navigator.serviceWorker) {
    return undefined;
  }
  const registrations = accountManaged
    ? await navigator.serviceWorker.getRegistrations()
    : [await navigator.serviceWorker.getRegistration(document.baseURI)].filter(
        (registration): registration is ServiceWorkerRegistration =>
          !!registration,
      );
  if (registrations.length === 0) {
    return undefined;
  }
  return await new Promise<CryptoKey | undefined>((resolve) => {
    let settled = false;
    const finish = (key?: CryptoKey) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      navigator.serviceWorker.removeEventListener("message", listener);
      resolve(key);
    };
    const listener = (event: MessageEvent) => {
      if (event.data?.type === "encryption-key" && event.data.key) {
        void importKey(event.data.key).then(finish);
      }
    };
    const timeout = setTimeout(() => finish(), 250);
    navigator.serviceWorker.addEventListener("message", listener);
    for (const registration of registrations) {
      registration.active?.postMessage({ type: "get-encryption-key" });
    }
  });
}

safeRun(async () => {
  // Before anything awaits, so the first paint already uses the last fonts
  // and theme.
  applyCachedFonts();
  const bootTheme = applyCachedTheme();
  consoleLog.install({
    console,
    addEventListener: globalThis.addEventListener.bind(globalThis),
    serviceWorker: navigator.serviceWorker,
  });
  if (!(await waitForLogout())) return;
  const clientReady = Promise.withResolvers<Client>();
  navigator.serviceWorker?.addEventListener("message", (event) => {
    // Sync can finish while init is still loading the index and plugins.
    void clientReady.promise.then((client) =>
      client.handleServiceWorkerMessage(event.data),
    );
  });
  recordMark("sb:boot-start");
  // Space Lua compiles to JavaScript. ?luaDebug=1 (sticky via localStorage,
  // ?luaDebug=0 turns it off) adds source maps, so DevTools shows, steps
  // through and profiles the original Lua; it costs memory (each compiled
  // function embeds its script), so it is off by default.
  const luaDebug = new URLSearchParams(location.search).get("luaDebug");
  if (luaDebug !== null) localStorage.setItem("luaDebug", luaDebug);
  if (localStorage.getItem("luaDebug") === "1") {
    setLuaSourceMaps(true);
    console.log("[Lua] Source maps for compiled Space Lua enabled");
  }
  (globalThis as any).sbLuaCompiler = {
    compilerStats,
    runtimeStats,
    generated: generatedScript,
  };
  let bootConfig: BootConfig | undefined;
  let config: Config | undefined;
  // Placeholder proxy for Client object to be swapped in later
  const clientProxy = new BoxProxy({});
  // Alongside the boot config, which decides what a failed fetch falls back to.
  // When client encryption isn't opted in, read the pre-parsed cached tooling
  // first so warm boots can start immediately (stale-while-revalidate) and
  // revalidate with `If-None-Match` in the background.
  const encryptionOptedIn = !!localStorage.getItem("enableEncryption");
  const cacheKeyPrefix = `silverbullet.${document.baseURI}.`;
  const bootFetchDeps = {
    fetch: globalThis.fetch.bind(globalThis),
    storage: localStorage,
    cacheKeyPrefix,
    logoutInProgress,
    resetAndReload: async () => {
      await unregisterServiceWorkers();
      console.log("Ok, now going to reload, let's hope for the best");
      location.reload();
    },
    navigate: (url: string) => {
      location.href = url;
    },
  };
  const cachedToolingPromise = !encryptionOptedIn
    ? (cacheStorageToolingCache(document.baseURI)
        ?.read()
        .catch(() => undefined) ?? Promise.resolve(undefined))
    : Promise.resolve(undefined);
  const toolingFetch = cachedToolingPromise.then((cached) =>
    fetchTooling(globalThis.fetch.bind(globalThis), { cached }).catch(
      (e: Error) => e,
    ),
  );
  const configFetch = loadBootFiles(".config", bootFetchDeps);
  let tooling: Tooling | undefined;
  let backgroundToolingRevalidation:
    | Promise<{ fresh: Tooling; cachedEtag?: string } | undefined>
    | undefined;
  try {
    const cachedConfigText = !encryptionOptedIn
      ? localStorage.getItem(`${cacheKeyPrefix}.config`)
      : null;
    const cachedTooling = await cachedToolingPromise;
    let usedWarmCache = false;
    if (cachedConfigText && cachedTooling?.etag) {
      try {
        const parsed = JSON.parse(cachedConfigText);
        if (
          typeof parsed === "object" &&
          parsed !== null &&
          !Array.isArray(parsed) &&
          !parsed.ephemeralStorage &&
          !(parsed.enableClientEncryption && encryptionOptedIn)
        ) {
          bootConfig = parsed;
          tooling = cachedTooling.tooling;
          usedWarmCache = true;
          const cache = bootToolingCache(
            bootConfig!,
            document.baseURI,
            encryptionOptedIn,
          );
          // Revalidate `.config` and `.tooling` in the background without
          // blocking boot; auth redirects still fire from `loadBootFiles`.
          void configFetch.catch(() => {});
          backgroundToolingRevalidation = toolingFetch.then(async (fetched) => {
            if (fetched instanceof Error) return undefined;
            await resolveBootTooling(fetched, cache, cachedTooling);
            if (fetched.etag !== cachedTooling.etag) {
              return { fresh: fetched, cachedEtag: cachedTooling.etag };
            }
            return undefined;
          });
        }
      } catch {
        // Malformed cached config — fall through to blocking fetch.
      }
    }
    if (!usedWarmCache) {
      const { configText } = await configFetch;
      bootConfig = JSON.parse(configText);
      const cache = bootToolingCache(
        bootConfig!,
        document.baseURI,
        encryptionOptedIn,
      );
      tooling = await resolveBootTooling(
        await toolingFetch,
        cache,
        cache ? cachedTooling : undefined,
      );
    }
    if (!navigator.serviceWorker) bootConfig!.disableServiceWorker = true;
    if (!globalThis.isSecureContext) bootConfig!.enableClientEncryption = false;
  } catch (e: any) {
    if (e.message === offlineError.message) {
      alert(
        "Could not process config and no cached copy, please connect to the Internet",
      );
      return;
    }
    if (e.message === notAuthenticatedError.message) {
      // A redirect to the login page is already under way; stop booting.
      return;
    }
    // Anything else (e.g. no space is bound at this URL and nothing is cached)
    // leaves bootConfig undefined. Falling through would throw an opaque
    // TypeError further down and bury the real cause — stop here and report
    // what actually failed.
    console.error("Could not load boot config:", e);
    alert(`Could not load this space: ${e.message}`);
    return;
  }
  try {
    // Blocks run isolated: one that fails to parse or run is logged and skipped
    config = await loadConfig(
      bootBlocks(tooling?.scripts ?? []),
      clientProxy.buildProxy(),
      !!bootConfig?.readOnly,
    );
  } catch (e: any) {
    console.error("Boot error", e);
    alert("Could not load boot scripts, check your browser's logs");
    return;
  }

  let encryptionKey: CryptoKey | undefined;
  if (
    localStorage.getItem("enableEncryption") &&
    bootConfig?.enableClientEncryption
  ) {
    console.log("Initializing encryption");
    console.log("Querying SilverBullet service workers for an encryption key");
    encryptionKey = await findEncryptionKey(!!bootConfig.accountManaged);
    if (!encryptionKey) {
      console.warn(
        "No client encryption key available, redirecting to auth page",
      );
      location.href = ".auth";
      throw new Error("Not authenticated");
    }
  } else {
    bootConfig!.enableClientEncryption = false;
  }

  await augmentBootConfig(bootConfig!, config!);

  const isHeadless = new URLSearchParams(location.search).has("headless");
  globalThis.sbRuntime.captureId =
    new URLSearchParams(location.search).get("capture") ?? undefined;
  const reviewGitConflicts =
    new URLSearchParams(location.search).get("gitConflicts") === "1";
  // Expose headless flag on the runtime bridge so client.init() can detect
  // it after URL params are stripped.
  if (isHeadless) {
    globalThis.sbRuntime.headless = true;
    globalThis.sbRuntime.unseen = true;
  }

  if (location.search) {
    const newURL = new URL(location.href);
    newURL.search = "";
    history.pushState({}, "", newURL.toString());
  }
  recordMark("sb:config-loaded");
  console.log("Booting SilverBullet client");
  console.debug("Boot config", bootConfig, config.values);

  const swDisabled = !!bootConfig?.disableServiceWorker;
  if (swDisabled && navigator.serviceWorker) {
    await flushCachesAndUnregisterServiceWorker();
  }
  if (!isHeadless && !swDisabled && navigator.serviceWorker) {
    const workerURL = new URL("service_worker.js", document.baseURI);
    const configureWorker = async (registration: ServiceWorkerRegistration) => {
      const worker = registration.active;
      if (!worker) return;
      if (encryptionKey) {
        worker.postMessage({
          type: "set-encryption-key",
          key: await exportKey(encryptionKey),
        });
      }
      worker.postMessage({
        type: "config",
        config: bootConfig,
      });
    };
    // An unconfigured worker announces itself on every request it serves,
    // and the browser can deliver a backlog of those at once (on first
    // install, for one). Answer once per configuration attempt: the worker
    // gives an attempt this long before it accepts another.
    const configAttemptMs = 5000;
    let configAttempts = 0;
    let lastConfigSent = 0;
    navigator.serviceWorker.addEventListener("message", (event) => {
      if (event.data.type === "service-worker-started") {
        const now = Date.now();
        if (now - lastConfigSent < configAttemptMs) return;
        configAttempts =
          now - lastConfigSent < 3 * configAttemptMs ? configAttempts + 1 : 1;
        lastConfigSent = now;
        console.debug("Service worker started, sending config");
        navigator.serviceWorker.ready.then(configureWorker);
        if (configAttempts > 2) {
          // Attempts failing back to back are not normal: Safari sometimes gets
          // stuck on a database connection when the service worker is updated,
          // and only restarting the browser fixes it
          console.warn(
            "Something is wrong with the sync engine, please quit your browser and restart it.",
          );
        }
      }
    });
    navigator.serviceWorker
      .register(workerURL, {
        type: "module",
        //limit the scope of the service worker to any potential URL prefix
        scope: workerURL.pathname.substring(
          0,
          workerURL.pathname.lastIndexOf("/") + 1,
        ),
      })
      .then((registration) => {
        console.debug("Service worker registered...");

        // Send the shared encryption key before configuration initializes the
        // encrypted data store for this prefix.
        if (registration.active) lastConfigSent = Date.now();
        void configureWorker(registration);

        registration.addEventListener("updatefound", () => {
          const newWorker = registration.installing;
          console.debug("New service worker installing...");

          if (newWorker) {
            newWorker.addEventListener("statechange", () => {
              if (
                newWorker.state === "installed" &&
                navigator.serviceWorker.controller
              ) {
                console.log(
                  "New service worker installed and ready to take over.",
                );
                newWorker.postMessage({ type: "skip-waiting" });
              }
            });
          }
        });
      })
      .catch((e) => {
        // Some browsers refuse service workers (private windows, embedded
        // views); the client works without one, only not offline
        console.warn("Service worker unavailable, running without it:", e);
      });
  } else {
    console.info("Service worker disabled.");
  }
  if (!(await waitForLogout())) return;
  // Relative, like other client assets, so a URL prefix keeps working
  configureIcons({
    url: ".client/icons.json",
    keywordsUrl: ".client/icon-tags.json",
  });
  const client = new Client(
    document.getElementById("sb-root")!,
    bootConfig!,
    config!,
    tooling,
    bootTheme,
  );
  if (bootConfig!.logPush) {
    setInterval(() => {
      void logger.postToServer(".logs", "client");
    }, 1000);
  }
  globalThis.client = client;
  clientProxy.setTarget(client);
  try {
    await client.init(encryptionKey);
    if (backgroundToolingRevalidation) {
      void backgroundToolingRevalidation.then((changed) => {
        if (changed) {
          void client.applyFreshTooling(changed.fresh);
        }
      });
    }
  } finally {
    // A failed or abandoned boot must not leave a spinner spinning forever
    hideBootIndicator();
  }
  clientReady.resolve(client);
  if (reviewGitConflicts) await client.openNavigatorView("std.gitConflicts");
});

/**
 * Augments the boot config with values from the page's search params
 * as well as Lua-based configuration from Library/Config
 */
async function augmentBootConfig(bootConfig: BootConfig, config: Config) {
  bootConfig.syncDocuments = config.get<boolean>(["sync", "documents"], false);
  let syncIgnore = config!.get<string | string[]>(["sync", "ignore"], "");
  if (Array.isArray(syncIgnore)) {
    syncIgnore = syncIgnore.join("\n");
  }
  bootConfig.syncIgnore = syncIgnore;

  const urlParams = new URLSearchParams(location.search);
  if (urlParams.has("readOnly")) {
    bootConfig.readOnly = true;
  }
  if (urlParams.has("disableSpaceLua")) {
    bootConfig.disableSpaceLua = true;
  }
  if (urlParams.has("disablePlugs")) {
    bootConfig.disablePlugs = true;
  }
  if (urlParams.has("disableSpaceStyle")) {
    bootConfig.disableSpaceStyle = true;
  }
  if (urlParams.has("wipeClient")) {
    bootConfig.performWipe = true;
  }
  if (urlParams.has("resetClient")) {
    bootConfig.performReset = true;
  }
}

if (!globalThis.indexedDB) {
  alert(
    "SilverBullet requires IndexedDB to operate and it is not available in your browser. Please use a recent version of Chrome, Firefox (not in private mode) or Safari.",
  );
}
