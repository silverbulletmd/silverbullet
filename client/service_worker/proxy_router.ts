import {
  folderNotEmptyError,
  isNetworkError,
  notFoundError,
  offlineError,
  pingInterval,
} from "@silverbulletmd/silverbullet/constants";
import { decodePageURI } from "@silverbulletmd/silverbullet/lib/ref";
import { fileMetaToHeaders, headersToFileMeta } from "../lib/util.ts";
import { EventEmitter } from "../plugos/event.ts";
import { fsEndpoint } from "../spaces/constants.ts";
import type { SpacePrimitives } from "../spaces/space_primitives.ts";
import { buildLocalFileResponse } from "./byte_range.ts";
import type { SyncConfig, SyncEngine } from "./sync_engine.ts";
import {
  buildToolingPayload,
  listLibraryMetas,
  toolingEtag,
} from "./tooling_payload.ts";

// The server surfaces every space carries under its own base path. This worker
// can answer exactly two of them for its OWN space — `.client` from the
// install-time precache and `.fs` from locally synced files — and proxies the
// rest. Both lists below derive from this one, so a new surface is declared
// once instead of being kept in sync by hand.
const spaceSurfaces = [
  "/.client",
  "/.fs",
  "/.sync",
  "/.events",
  "/.auth",
  "/.config",
  "/.logout",
  "/.shell",
  "/.proxy",
  "/.logs",
  "/.revisions",
  "/.accounts",
  "/.tooling",
];
const locallyServed = ["/.client", "/.fs", "/.tooling"];

// How long a file read on a cold, offline worker waits for the page to send
// the configuration before giving up
const configurationWaitMs = 5000;

// Always straight to the server: the space surfaces we have no local answer
// for, plus the server-wide ones, which only ever exist at the origin root.
// Matched as a prefix of the *space-relative* path.
const alwaysProxy = [
  ...spaceSurfaces.filter((surface) => !locallyServed.includes(surface)),
  "/.dashboard",
  "/.setup",
  "/.instance",
];

const anotherSpaceSurface = new RegExp(
  `/[^/]+/\\.(${spaceSurfaces
    .map((surface) => surface.slice("/.".length))
    .join("|")})(/|$)`,
);

/**
 * Whether a space-relative path belongs to a *different* space on this origin.
 *
 * A space bound at "/" registers its worker at scope "/", so it is handed every
 * sibling space's requests too. A space surface one or more levels down —
 * "/notes/.client/auth.js" — is by definition not ours, since our own sit
 * directly under our base. Answering those from our precache is how a sibling's
 * login page came back as this space's app shell.
 */
export function belongsToAnotherSpace(pathname: string): boolean {
  return anotherSpaceSurface.test(pathname);
}

/**
 * The origin's space roots that fall inside this worker's scope, made
 * space-relative.
 *
 * A worker only ever sees requests under its own base, so prefixes outside it
 * are unreachable here; its own base is not a sibling. For a root-bound worker
 * (base "") that leaves every other prefix space.
 */
export function scopedSiblingPrefixes(
  basePathName: string,
  spacePrefixes: string[],
): string[] {
  return spacePrefixes
    .filter((prefix) => prefix.startsWith(`${basePathName}/`))
    .map((prefix) => prefix.slice(basePathName.length));
}

/**
 * Whether a space-relative path lies within a sibling space's root.
 *
 * `belongsToAnotherSpace` recognizes a sibling only by its *surfaces*
 * ("/private/.client/..."). A bare sibling root ("/private/") is
 * indistinguishable from one of our own pages without knowing the origin's
 * prefixes, and answering it from our precached shell hands the visitor this
 * space's `<base href>` under the sibling's URL.
 */
export function belongsToSiblingSpace(
  pathname: string,
  siblingPrefixes: string[],
): boolean {
  return siblingPrefixes.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

/**
 * Whether a request may be answered from the local base store while the very
 * first sync cycle is still running (i.e. before `fullSyncConfirmed`).
 * Non-markdown reads qualify even without the X-Sync-Mode header: plug worker
 * scripts and attachments are fetched by the browser itself, and proxying an
 * already-synced .plug.js on a slow link can push the worker boot past its
 * 5s creation timeout. Bare .md navigations keep proxy-first behavior.
 */
export function isInitialSyncLocalReadCandidate(
  method: string,
  pathname: string,
  headers: Headers,
): boolean {
  return (
    (method === "GET" || method === "HEAD") &&
    pathname.startsWith(`${fsEndpoint}/`) &&
    pathname.length > fsEndpoint.length + 1 &&
    (headers.has("X-Sync-Mode") || !pathname.endsWith(".md"))
  );
}

/**
 * Whether a request is a server-sent event stream (EventSource always asks for
 * `text/event-stream`). The worker must not proxy these: a stream it forwards
 * with `fetch()` is not canceled when the page that opened it goes away, and
 * if the reverse proxy holds back the stream's bytes, Chrome never notices the
 * reader is gone. Every page load then leaks one connection, and over HTTP/1.1
 * (six per host) the whole space stalls after a handful of reloads. Left
 * alone, the browser fetches the stream itself and closes it with the page.
 */
export function isEventStreamRequest(request: Request): boolean {
  return request.headers.get("Accept")?.includes("text/event-stream") ?? false;
}

export type ProxyRouterEvents = {
  // Use case: the user likely has this file open in the editor, so it's good to prioritize syncing it
  observedRequest: (path: string) => void;
  // Use case: client showing the "yellow bar" indicating not being online
  onlineStatusUpdated: (isOnline: boolean) => void;
};

/**
 * Implements a service worker level HTTP proxy (fetch requests) that serves /.fs calls locally for synced spaces.
 *
 * Offline serving strategy:
 * - Static client assets (HTML, JS, CSS) are always served from the pre-cache (populated on SW install).
 * - File system (/.fs) requests are served locally from IndexedDB once a full sync has been confirmed.
 * - Before a full sync is confirmed, requests are proxied to the server. If the server is unreachable
 *   (network error), we fall through to serve locally so the app still works offline.
 * - `fullSyncConfirmed` is restored from the persisted sync snapshot on SW restart, so previously
 *   synced spaces serve locally immediately without needing a new sync cycle.
 */
export class ProxyRouter extends EventEmitter<ProxyRouterEvents> {
  // Tracks whether at least one full sync cycle has completed. Once true, /.fs
  // requests are served from local IndexedDB instead of being proxied. On SW
  // restart this is recovered from the persisted sync snapshot (see configure()).
  private fullSyncConfirmed = false;

  // Assumed online until checkOnline() determines otherwise. In airplane mode
  // the ping fails instantly; when the server is down but network is available
  // the ping times out after `pingTimeout` ms (see constants.ts).
  online = true;

  localSpacePrimitives?: SpacePrimitives;
  syncEngine?: SyncEngine;

  private siblingPrefixes: string[] = [];

  // Requests that wait for configure(), see waitForConfiguration()
  private configurationWaiters: (() => void)[] = [];

  constructor(
    private basePathName: string,
    private baseURI: string,
    private precacheFiles: Record<string, string>,
  ) {
    super();
    void this.checkOnline();
    setInterval(() => {
      void this.checkOnline();
    }, pingInterval);
  }

  setSpacePrefixes(spacePrefixes: string[]) {
    this.siblingPrefixes = scopedSiblingPrefixes(
      this.basePathName,
      spacePrefixes,
    );
  }

  /**
   * A page attached to this already-configured worker. The worker may have
   * kept running while none of its pages were open (another space was), so
   * the server may have changed since its last cycle: sync the whole space
   * now rather than at the next timed cycle.
   */
  pageAttached(syncConfig: SyncConfig) {
    this.syncEngine!.setSyncConfig(syncConfig);
    this.syncEngine!.requestSpaceSync();
  }

  /**
   * Called as soon the service worker is configured, and the service worker is ready to start serving requests.
   */
  configure(syncEngine: SyncEngine) {
    this.localSpacePrimitives = syncEngine.local;
    this.syncEngine = syncEngine;

    // If a previous sync snapshot exists with data, we can serve locally
    // immediately instead of waiting for a new sync cycle to complete.
    // This survives service worker restarts because the snapshot is
    // persisted in IndexedDB.
    if (syncEngine.snapshot.files.size > 0 && !syncEngine.initialSyncPending) {
      this.fullSyncConfirmed = true;
      console.log(
        "Previous sync snapshot found with",
        syncEngine.snapshot.files.size,
        "files, serving requests locally immediately",
      );
    }

    syncEngine.on({
      spaceSyncComplete: () => {
        if (!this.fullSyncConfirmed) {
          this.fullSyncConfirmed = true;
          console.log(
            "First full sync confirmed, will now start serving requests locally",
          );
        }
      },
    });

    for (const notify of this.configurationWaiters.splice(0)) {
      notify();
    }
  }

  /**
   * Resolves true once configured, or false after `timeoutMs` without.
   */
  private waitForConfiguration(timeoutMs: number): Promise<boolean> {
    if (this.localSpacePrimitives) return Promise.resolve(true);
    return new Promise((resolve) => {
      const notify = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        this.configurationWaiters = this.configurationWaiters.filter(
          (waiter) => waiter !== notify,
        );
        resolve(false);
      }, timeoutMs);
      this.configurationWaiters.push(notify);
    });
  }

  /**
   * Stops service worker operation only to be continued after reconfiguration
   */
  reset() {
    this.localSpacePrimitives = undefined;
    this.fullSyncConfirmed = false;
    console.log("Shutting down proxy router and linked components");
    if (this.syncEngine) {
      this.syncEngine.stop();
      this.syncEngine = undefined;
    }
  }

  async checkOnline() {
    if (this.syncEngine) {
      try {
        const serverVersion = await this.syncEngine.remote.ping();
        this.online = true;

        if (serverVersion) {
          const clients = await (self as any).clients.matchAll();
          for (const client of clients) {
            client.postMessage({
              type: "server-version",
              serverVersion,
            });
          }
        }
      } catch (e: any) {
        if (e.message === notFoundError.message) {
          // The server says no space is bound at this worker's scope anymore
          // (it moved or was removed). Going offline would answer navigations
          // to a space created since, which this worker doesn't know as a
          // sibling, with this space's precached shell, so step aside
          // instead. Online even if an earlier check failed: tabs this worker
          // still controls must reach the server.
          console.warn("No space is served here anymore, unregistering");
          this.online = true;
          this.reset();
          await (self as any).registration.unregister();
          return;
        }
        this.online = false;
      } finally {
        void this.emit("onlineStatusUpdated", this.online);
      }
    } else {
      console.debug(
        "Sync engine not initialized yet, cannot check online status",
      );
    }
  }

  /**
   * Handles /.fs fetch events from the service worker.
   * @param event FetchEvent from the service worker
   */
  public onFetch(event: any) {
    if (isEventStreamRequest(event.request)) {
      // Not calling respondWith hands the request back to the browser
      return;
    }

    const url = new URL(event.request.url);

    const pathname = url.pathname.substring(this.basePathName.length); //url.pathname with any URL prefix removed

    // The server templates the shell per request (title, head HTML, rendered
    // index page), so "/" takes the network-first navigation path below like
    // every other page, and the precached copy is only the offline fallback.
    const cacheKey =
      pathname === "/"
        ? undefined
        : this.precacheFiles[pathname] || event.request.url;

    event.respondWith(
      (async () => {
        const request = event.request;
        const requestUrl = new URL(request.url);
        try {
          if (!requestUrl.href.startsWith(this.baseURI)) {
            return fetch(request);
          }

          const cachedResponse = cacheKey && (await caches.match(cacheKey));
          if (cachedResponse) {
            return cachedResponse;
          }

          const pathname = requestUrl.pathname.substring(
            this.basePathName.length,
          );

          // An asset outside this build's precache is the previous build's,
          // asked for by a tab that loaded before this worker took over. The
          // previous generation's cache keeps it, under that build's `?v=`.
          if (
            pathname.startsWith("/.client/") &&
            !this.precacheFiles[pathname]
          ) {
            const previous = await caches.match(request.url, {
              ignoreSearch: true,
            });
            if (previous) {
              return previous;
            }
          }

          // Paths that can never be served locally (auth, shell, etc.) — always proxy.
          // If the proxy fails, there's no local fallback, so let the outer catch
          // return 503.
          if (alwaysProxy.find((prefix) => pathname.startsWith(prefix))) {
            return await fetch(request);
          }

          // Another space, reachable only because this worker's scope covers
          // its prefix. Never ours to answer — including while we believe we
          // are offline, when the SPA-shell fallback below would otherwise
          // hand back this space's shell under the sibling's URL.
          if (
            belongsToAnotherSpace(pathname) ||
            belongsToSiblingSpace(pathname, this.siblingPrefixes)
          ) {
            return await fetch(request);
          }

          // Not yet configured (no sync engine / local storage) — must proxy.
          // A navigation still has the precached shell to fall back to: a
          // cold worker only gets its configuration from the page this
          // navigation loads, so launching an installed app offline lands
          // here.
          if (!this.localSpacePrimitives || !this.syncEngine) {
            if (request.mode === "navigate") {
              return await this.navigateOrShell(request);
            }
            if (
              !pathname.startsWith(fsEndpoint) ||
              (request.method !== "GET" && request.method !== "HEAD")
            ) {
              return await fetch(request);
            }
            // The page that just loaded is about to send that configuration,
            // and its first file reads race it. With the server unreachable,
            // wait for it and answer from the local copy below.
            try {
              return await fetch(request);
            } catch (e: any) {
              if (e.message !== "Offline" && !isNetworkError(e)) throw e;
              this.online = false;
              if (!(await this.waitForConfiguration(configurationWaitMs))) {
                throw e;
              }
            }
          }

          if (!this.fullSyncConfirmed && this.online) {
            // A file the initial sync has already pulled down can be served
            // locally right away, a miss falls through to the proxy fetch
            // below.
            if (
              isInitialSyncLocalReadCandidate(
                request.method,
                pathname,
                request.headers,
              )
            ) {
              const path = decodePageURI(pathname.slice(fsEndpoint.length + 1));
              try {
                if (request.headers.has("x-get-meta")) {
                  const meta =
                    await this.localSpacePrimitives!.getFileMeta(path);
                  return new Response(null, {
                    headers: fileMetaToHeaders(meta),
                  });
                }
                const { meta, data } =
                  await this.localSpacePrimitives!.readFile(path);
                return buildLocalFileResponse(meta, data, request);
              } catch {
                // Not synced yet (or unreadable) — proxy as before.
              }
            }
            try {
              return await fetch(request);
            } catch (e: any) {
              if (e.message === "Offline" || isNetworkError(e)) {
                console.info(
                  "Detected offline, marking offline and falling through",
                );
                this.online = false;
              } else {
                throw e;
              }
            }
          }

          if (
            pathname.startsWith(fsEndpoint) &&
            pathname.endsWith(".md") &&
            !request.headers.has("X-Sync-Mode")
          ) {
            // This handles the case of ending up with a .md URL in the browser address bar (likely due to a auth proxy redirect)
            return Response.redirect(
              `${pathname.slice(fsEndpoint.length, -3)}`,
            );
          } else if (pathname.startsWith(fsEndpoint)) {
            return this.handleRequest(pathname, request);
          } else if (pathname === "/.tooling" && request.method === "GET") {
            return await this.handleTooling(request);
          } else if (request.mode === "navigate") {
            return await this.navigateOrShell(request);
          } else {
            // Only a navigation may be answered with the app shell.
            return await fetch(request);
          }
        } catch (e: any) {
          console.warn("Fetch failed for", request.url, "error:", e.message);
          this.online = false;
          return new Response(offlineError.message, {
            status: 503, // Service Unavailable
          });
        }
      })(),
    );
  }

  /**
   * A navigation goes to the network while online, since the server templates
   * the shell per request, and falls back to the precached shell offline.
   */
  private async navigateOrShell(request: Request): Promise<Response> {
    if (this.online) {
      try {
        return await fetch(request);
      } catch (e: any) {
        if (e.message !== "Offline" && !isNetworkError(e)) {
          throw e;
        }
        this.online = false;
      }
    }
    return (await caches.match(this.precacheFiles["/"])) || fetch(request);
  }

  async handleTooling(request?: Request): Promise<Response> {
    const metas = await listLibraryMetas(this.localSpacePrimitives!);
    const etag = toolingEtag(metas);
    const ifNoneMatch = request?.headers.get("If-None-Match");
    if (ifNoneMatch && ifNoneMatch.includes(etag)) {
      return new Response(null, {
        status: 304,
        headers: {
          ETag: etag,
          "Cache-Control": "private, no-cache",
        },
      });
    }
    const payload = await buildToolingPayload(
      this.localSpacePrimitives!,
      metas,
    );
    return new Response(JSON.stringify(payload), {
      headers: {
        "Content-Type": "application/json",
        ETag: etag,
        "Cache-Control": "private, no-cache",
      },
    });
  }

  handleRequest(pathname: string, request: Request): Promise<Response> {
    const path = decodePageURI(pathname.slice(fsEndpoint.length + 1));
    if (path.endsWith("/")) {
      return this.handleFolderRequest(path.slice(0, -1), request);
    }
    switch (request.method) {
      case "GET": {
        if (!path) {
          return this.handleFileListing(
            new URL(request.url).searchParams.has("folders"),
          );
        } else {
          return this.handleGet(path, request);
        }
      }
      case "HEAD": {
        return path ? this.handleGet(path, request) : fetch(request);
      }
      case "PUT": {
        return this.handlePut(path, request);
      }
      case "DELETE": {
        return this.handleDelete(path, request);
      }
      default: {
        console.log("Unhandled method", request.method, "proxying to server");
        return fetch(request);
      }
    }
  }

  /**
   * Shortcut to nonSyncedFiles kept in snapshot
   */
  get nonSyncedFiles() {
    return this.syncEngine!.snapshot.nonSyncedFiles;
  }

  private inFlightListing?: Promise<string>;
  private inFlightListingWithFolders?: Promise<string>;

  async handleFileListing(withFolders = false): Promise<Response> {
    if (!this.syncEngine || !this.localSpacePrimitives) {
      throw new Error("This should not happen");
    }

    if (this.syncEngine.initialSyncPending) {
      return new Response(offlineError.message, { status: 503 });
    }
    const existing = withFolders
      ? this.inFlightListingWithFolders
      : this.inFlightListing;
    const pending =
      existing ??
      this.buildFileListingJson(withFolders).finally(() => {
        if (withFolders) {
          this.inFlightListingWithFolders = undefined;
        } else {
          this.inFlightListing = undefined;
        }
      });
    if (!existing) {
      if (withFolders) {
        this.inFlightListingWithFolders = pending;
      } else {
        this.inFlightListing = pending;
      }
    }
    const body = await pending;
    return new Response(body, {
      headers: {
        "Content-Type": "application/json",
      },
    });
  }

  private async buildFileListingJson(withFolders: boolean): Promise<string> {
    const local = this.localSpacePrimitives!;
    const { files, folders } = withFolders
      ? await local.fetchListing()
      : { files: await local.fetchFileList(), folders: undefined };
    const localFileNames = new Set(files.map((f) => f.name));
    for (const nonSyncedFile of this.nonSyncedFiles.values()) {
      // Snapshots persisted by older versions may hold entries without meta
      if (nonSyncedFile && !localFileNames.has(nonSyncedFile.name)) {
        files.push(nonSyncedFile);
      }
    }
    // Answers like the server does: the plain array unless folders were
    // asked for and are supported, then with the server's read-only folders
    // as of the last sync (see `SpaceListing.readOnlyFolders`)
    let listing: unknown = files;
    if (folders) {
      const readOnlyFolders = this.syncEngine!.readOnlyFolders;
      listing = {
        files,
        folders,
        readOnlyFolders:
          readOnlyFolders === undefined ? null : [...readOnlyFolders],
      };
    }
    return JSON.stringify(listing);
  }

  /**
   * Creates (PUT) or deletes (DELETE) a folder locally. Folders reach the
   * server on the next full sync, so this asks for one.
   */
  async handleFolderRequest(path: string, request: Request): Promise<Response> {
    const local = this.localSpacePrimitives;
    if (!this.syncEngine || !local) {
      throw new Error("This should not happen");
    }
    if (!path) {
      return fetch(request);
    }
    try {
      if (request.method === "PUT") {
        await local.createFolder(path);
      } else if (request.method === "DELETE") {
        const recursive = new URL(request.url).searchParams.has("recursive");
        await local.deleteFolder(path, { recursive });
      } else {
        return fetch(request);
      }
      this.syncEngine.requestSpaceSync();
      return new Response(null, { status: 204 });
    } catch (e: any) {
      if (e.message === notFoundError.message) {
        return new Response(e.message, { status: 404 });
      }
      if (e.message === folderNotEmptyError.message) {
        return new Response(e.message, { status: 409 });
      }
      console.error("Error changing folder", path, e.message);
      return new Response(e.message, { status: 500 });
    }
  }

  async handleGet(path: string, request: Request): Promise<Response> {
    if (!this.syncEngine || !this.localSpacePrimitives) {
      throw new Error("This should not happen");
    }

    try {
      if (request.headers.has("x-get-meta")) {
        const meta = await this.localSpacePrimitives.getFileMeta(path);
        if (request.headers.has("x-observing")) {
          setTimeout(() => {
            void this.emit("observedRequest", path);
          });
        }
        return new Response(null, {
          headers: fileMetaToHeaders(meta),
        });
      } else {
        const { meta, data } = await this.localSpacePrimitives.readFile(path);
        return buildLocalFileResponse(meta, data, request);
      }
    } catch (err: any) {
      if (err.message === notFoundError.message && this.online) {
        console.debug("No local copy of", path, "proxying to server");
        return fetch(request);
      } else if (err.message === notFoundError.message) {
        console.warn(
          "No local copy of",
          path,
          "and offline, so will 404 on this one",
        );
        // TODO: What could be nice here is to check if this is a nonSyncedFile and if so serve some sort of offline placeholder
        return new Response(notFoundError.message, {
          status: 404,
        });
      }
      console.error("Error reading", path, err.message);
      return new Response(err.message, {
        status: 500,
      });
    }
  }

  async handlePut(path: string, request: Request): Promise<Response> {
    if (!this.syncEngine || !this.localSpacePrimitives) {
      throw new Error("This should not happen");
    }
    try {
      if (!this.syncEngine.isSyncCandidate(path) && this.online) {
        console.log("Handling file write for non-synced file", path);
        const resp = await fetch(request);
        // Update the nonSynced snapshot in place for later file listing consistency
        const meta = headersToFileMeta(path, resp.headers);
        if (meta) {
          this.nonSyncedFiles.set(path, meta);
        }
        return resp;
      } else {
        const body = await request.arrayBuffer();
        const meta = await this.localSpacePrimitives.writeFile(
          path,
          new Uint8Array(body),
          // Note: there are going to be many cases where no meta is supplied in the request, this is ok, in that case this argument will be undefined
          headersToFileMeta(path, request.headers),
        );
        this.syncEngine.requestFileSync(path, { type: "local" });

        return new Response("OK", {
          status: 200,
          headers: fileMetaToHeaders(meta),
        });
      }
    } catch (e: any) {
      console.error("Error writing", path, e.message);
      return new Response(e.message, {
        status: 500,
      });
    }
  }

  async handleDelete(path: string, request: Request): Promise<Response> {
    if (!this.syncEngine || !this.localSpacePrimitives) {
      throw new Error("This should not happen");
    }

    try {
      if (!this.syncEngine.isSyncCandidate(path)) {
        console.log("Handling file delete for non-synced file", path);
        this.nonSyncedFiles.delete(path);
        return fetch(request);
      }
      await this.localSpacePrimitives.deleteFile(path);
      // Push it now, like a write: left to the next full sync, a deletion
      // waits up to a minute, and an edit landing elsewhere in that gap
      // silently wins over it.
      this.syncEngine.requestFileSync(path, { type: "local" });
      return new Response("OK", {
        status: 200,
      });
    } catch (e: any) {
      console.error("Error deleting", path, e.message);
      if (e.message === notFoundError.message) {
        return new Response(notFoundError.message, {
          status: 404,
        });
      }
      return new Response(e.message, {
        status: 500,
      });
    }
  }
}
