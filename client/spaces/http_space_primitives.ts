import {
  folderNotEmptyError,
  foldersUnsupportedError,
  isNetworkError,
  notFoundError,
  offlineError,
  pingTimeout,
  wrongSpacePathError,
} from "@silverbulletmd/silverbullet/constants";
import { idleTimeoutSignal } from "@silverbulletmd/silverbullet/lib/async";
import { encodePageURI } from "@silverbulletmd/silverbullet/lib/ref";
import type { FileMeta } from "@silverbulletmd/silverbullet/type/index";
import { flushCachesAndUnregisterServiceWorker } from "../../client/service_worker/util.ts";
import { headersToFileMeta } from "../lib/util.ts";
import {
  decodePull,
  InvalidPull,
  pullBody,
  pullMediaType,
  type PulledFile,
} from "./bulk_pull.ts";
import { fsEndpoint } from "./constants.ts";
import { etagForHash, hashFromEtag } from "./revision.ts";
import type { SpaceListing, SpacePrimitives } from "./space_primitives.ts";

const defaultFetchTimeout = 30000; // 30 seconds

export type WritePrecondition =
  | { type: "matchesHash"; hash: string }
  | { type: "notExists" };

export class PreconditionFailedError extends Error {}

/** The caller is authenticated but lacks the access level this route needs. */
export class PermissionDeniedError extends Error {
  constructor() {
    super("You do not have permission to do that");
    this.name = "PermissionDeniedError";
  }
}

export type ReconcileRequest = {
  baseHash: string;
  baseText: string;
  proposedHash: string;
  proposedText: string;
  source?: string;
};

export type ReconcileRevision = {
  algorithm: string;
  hash: string;
  size: number;
  lastModified: number;
};

export type ReconcileResponse =
  | {
      status: "applied" | "merged" | "conflicted";
      revision: ReconcileRevision;
      text: string;
    }
  | { status: "retry"; revision: ReconcileRevision };

export class ReconcileIneligibleError extends Error {}

export function parseReconcileResponse(
  status: number,
  body: unknown,
): ReconcileResponse | null {
  if (status === 404 || status === 405) {
    return null;
  }
  if (status === 409 || status === 413) {
    throw new ReconcileIneligibleError(`Reconcile ineligible: ${status}`);
  }
  if (status !== 200) {
    throw new Error(`Failed to reconcile: ${status}`);
  }
  return body as ReconcileResponse;
}

// WebKit (Safari, WKWebView) strips custom response headers (X-Last-Modified,
// etc.) when it recognizes a file extension in the URL. Encoding the last dot
// as %2E prevents this; the server decodes it transparently.
const isWebKit =
  typeof navigator !== "undefined" &&
  /AppleWebKit/.test(navigator.userAgent) &&
  !/Chrome/.test(navigator.userAgent);

function encodeExtensionDot(url: string): string {
  // Only encode the file extension dot, not dots in the path prefix (like /.fs).
  // Manipulate the raw string — Safari's URL.pathname setter rejects %2E.
  const fsIdx = url.indexOf("/.fs/");
  if (fsIdx < 0) return url;
  const afterFs = fsIdx + 5; // position after "/.fs/"
  const filePart = url.substring(afterFs);
  const qIdx = filePart.indexOf("?");
  const path = qIdx >= 0 ? filePart.substring(0, qIdx) : filePart;
  const rest = qIdx >= 0 ? filePart.substring(qIdx) : "";
  const lastDot = path.lastIndexOf(".");
  if (lastDot > path.lastIndexOf("/")) {
    return (
      url.substring(0, afterFs) +
      path.substring(0, lastDot) +
      "%2E" +
      path.substring(lastDot + 1) +
      rest
    );
  }
  return url;
}

export class HttpSpacePrimitives implements SpacePrimitives {
  private readonly baseUrl: string;
  private nextRequestId = 0;
  private latestConnectivityRequestId = 0;

  constructor(
    readonly url: string,
    readonly expectedSpacePath: string,
    private authErrorCallback: (message: string, ...args: any[]) => void,
    private bearerToken?: string,
    // Best-effort attribution (never load-bearing): sent as X-Client-Id/
    // X-Source on mutating requests only (PUT/DELETE/reconcile), never GETs.
    private clientId?: string,
    private source?: string,
    private connectivityCallback?: (isOnline: boolean) => void,
    private expectedOwner?: string,
  ) {
    this.baseUrl = url.endsWith(fsEndpoint)
      ? url.slice(0, -fsEndpoint.length)
      : url;
  }

  private clientHeaders(): Record<string, string> {
    const headers: Record<string, string> = {};
    if (this.clientId) headers["X-Client-Id"] = this.clientId;
    if (this.source) headers["X-Source"] = this.source;
    return headers;
  }

  private reportConnectivity(requestId: number, isOnline: boolean): void {
    if (requestId < this.latestConnectivityRequestId) return;
    this.latestConnectivityRequestId = requestId;
    this.connectivityCallback?.(isOnline);
  }

  public async authenticatedFetch(
    url: string,
    { readPost, ...options }: RequestInit & { readPost?: boolean },
    fetchTimeout: number = defaultFetchTimeout,
  ): Promise<Response> {
    const requestId = ++this.nextRequestId;
    if (!options.headers) {
      options.headers = {};
    }
    options.headers = {
      ...options.headers,
      "X-Sync-Mode": "true",
    };
    if (this.bearerToken) {
      options.headers = {
        ...options.headers,
        Authorization: `Bearer ${this.bearerToken}`,
      };
    }

    try {
      if (isWebKit) {
        url = encodeExtensionDot(url);
      }
      if (fetchTimeout > 0) {
        options.signal = AbortSignal.timeout(fetchTimeout);
      }
      options.redirect = "manual";
      const result = await fetch(url, options);
      if (result.status >= 500 && result.status < 600) {
        this.reportConnectivity(requestId, false);
        throw offlineError;
      }
      this.reportConnectivity(requestId, true);
      const redirectHeader = result.headers.get("location");

      if (result.type === "opaqueredirect" && !redirectHeader) {
        console.log("Result", result, "for", url, JSON.stringify(options));
        // This is a scenario where the server sent a redirect, but this redirect is not visible to the client, likely due to CORS
        // The best we can do is to reload the page and hope that the server will redirect us to the correct location
        this.authErrorCallback(
          "You are not authenticated, reloading to reauthenticate",
          "reload",
        );
        throw Error("Not authenticated");
      }

      // Attempting to handle various authentication proxies
      if (result.status >= 300 && result.status < 400) {
        if (redirectHeader) {
          this.authErrorCallback(
            "Received an authentication redirect",
            redirectHeader,
          );
          throw new Error("Redirected");
        } else {
          console.error("Got a redirect status but no location header", result);
        }
      }
      if (result.status === 403) {
        throw new PermissionDeniedError();
      }
      if (result.status === 401) {
        // An anonymous visitor refused a write gets 401+Location per spec, but
        // signing in is not the remedy for a write that will stay refused —
        // routing it through the auth callback throws them to the login page
        // mid-session. Only a refused *read* means "you need to sign in".
        const method = (options.method ?? "GET").toUpperCase();
        if (!readPost && method !== "GET" && method !== "HEAD") {
          throw new PermissionDeniedError();
        }
        if (redirectHeader) {
          this.authErrorCallback("You are not authenticated ", redirectHeader);
        } else {
          this.authErrorCallback(
            "You are not authenticated, going to reload and hope that that kicks off authentication",
            "reload",
          );
        }
        throw new Error("Not authenticated");
      }
      return result;
    } catch (e: any) {
      // AbortSignal.timeout() throws a DOMException with name "TimeoutError".
      // Preserve timeouts as a distinct error even though the connection is
      // unavailable until a later request succeeds.
      if (e.name === "TimeoutError") {
        console.warn("Request timed out for", url);
        this.reportConnectivity(requestId, false);
        throw new Error(`Request timed out after ${fetchTimeout}ms`);
      }
      if (isNetworkError(e)) {
        console.error("Got error fetching, throwing offline", url, e.message);
        this.reportConnectivity(requestId, false);
        throw offlineError;
      }
      throw e;
    }
  }

  async fetchFileList(): Promise<FileMeta[]> {
    const resp = await this.authenticatedFetch(this.url, {
      method: "GET",
    });

    await this.validateSpacePathFromHeaders(resp);
    return resp.json();
  }

  /**
   * Files and folders in one request. A server without folder support
   * ignores the parameter and returns the plain file array, which is how
   * this tells the two apart, whatever the boot config said.
   */
  async fetchListing(): Promise<SpaceListing> {
    const resp = await this.authenticatedFetch(`${this.url}?folders=1`, {
      method: "GET",
    });

    await this.validateSpacePathFromHeaders(resp);
    return this.parseListing(resp);
  }

  async fetchPullListing(): Promise<SpaceListing | null> {
    const resp = await this.authenticatedFetch(`${this.url}?folders=1`, {
      method: "GET",
    });
    if (resp.headers.get("X-SilverBullet-Pull") !== "1") {
      await resp.body?.cancel();
      return null;
    }
    await this.validatePullIdentity(resp);
    return this.parseListing(resp);
  }

  private async parseListing(resp: Response): Promise<SpaceListing> {
    const body = await resp.json();
    if (Array.isArray(body)) {
      return { files: body };
    }
    // The server leaves `readOnlyFolders` out when there are none; a
    // service worker that hasn't synced yet sends `null` (unknown)
    return {
      files: body.files,
      folders: body.folders,
      ...(body.readOnlyFolders !== null && {
        readOnlyFolders: body.readOnlyFolders ?? [],
      }),
    };
  }

  async pullFiles(
    paths: string[],
    signal: AbortSignal,
  ): Promise<PulledFile[] | null> {
    const idle = idleTimeoutSignal(signal, defaultFetchTimeout);
    try {
      const resp = await this.authenticatedFetch(
        `${this.baseUrl}/.sync/pull`,
        {
          method: "POST",
          readPost: true,
          headers: {
            "Content-Type": "application/json",
            Accept: pullMediaType,
          },
          body: pullBody(paths),
          signal: idle.signal,
        },
        0,
      );
      idle.touch();
      if ([400, 404, 405, 406, 413].includes(resp.status)) return null;
      if (resp.status !== 200)
        throw new Error(`Bulk sync failed: ${resp.status}`);
      await this.validatePullIdentity(resp);
      if (
        !resp.body ||
        resp.headers.get("Content-Type")?.split(";")[0] !== pullMediaType
      )
        return null;
      return await decodePull(resp.body, paths, idle.touch);
    } catch (e) {
      if (e instanceof InvalidPull) return null;
      throw e;
    } finally {
      idle.cancel();
    }
  }

  async createFolder(path: string): Promise<void> {
    const res = await this.authenticatedFetch(
      `${this.url}/${encodePageURI(path)}/`,
      { method: "PUT", headers: this.clientHeaders() },
    );
    if (res.status === 405) {
      throw foldersUnsupportedError;
    }
    if (!res.ok) {
      throw Error(`Failed to create folder: ${res.statusText}`);
    }
  }

  async deleteFolder(
    path: string,
    opts?: { recursive?: boolean },
  ): Promise<void> {
    const query = opts?.recursive ? "?recursive=1" : "";
    const res = await this.authenticatedFetch(
      `${this.url}/${encodePageURI(path)}/${query}`,
      { method: "DELETE", headers: this.clientHeaders() },
    );
    if (res.status === 404) {
      throw notFoundError;
    }
    if (res.status === 405) {
      throw foldersUnsupportedError;
    }
    if (res.status === 409) {
      throw folderNotEmptyError;
    }
    if (!res.ok) {
      throw Error(`Failed to delete folder: ${res.statusText}`);
    }
  }

  /**
   * The /.fs file listing exposes the currently served space path; if this doesn't match what the client expects, the client has to restart.
   * (/.ping is unauthenticated and deliberately omits it, so this is a no-op there.)
   */
  async validateSpacePathFromHeaders(resp: Response) {
    if (resp.status !== 200) return;
    const path = resp.headers.get("X-Space-Path");
    if (this.expectedSpacePath && path && path !== this.expectedSpacePath) {
      console.log("Expected space path", this.expectedSpacePath);
      console.log("Got space path", path);
      await flushCachesAndUnregisterServiceWorker();
      this.authErrorCallback(wrongSpacePathError.message, "reload");
      throw wrongSpacePathError;
    }
    const owner = resp.headers.get("X-SilverBullet-Owner");
    if (this.expectedOwner && owner !== null && owner !== this.expectedOwner)
      throw new Error("Sync account changed");
  }

  /**
   * Bulk pull installs files without comparing them first, so it also needs
   * the identity headers to be present, not just consistent.
   */
  private async validatePullIdentity(resp: Response) {
    await this.validateSpacePathFromHeaders(resp);
    if (resp.status !== 200) return;
    if (!resp.headers.get("X-Space-Path")) throw wrongSpacePathError;
    if (this.expectedOwner && !resp.headers.has("X-SilverBullet-Owner"))
      throw new Error("Sync account changed");
  }

  async readFile(path: string): Promise<{ data: Uint8Array; meta: FileMeta }> {
    const { data, meta } = await this.readFileWithHash(path);
    return { data, meta };
  }

  async readFileWithHash(
    path: string,
  ): Promise<{ data: Uint8Array; meta: FileMeta; remoteHash?: string }> {
    const res = await this.authenticatedFetch(
      `${this.url}/${encodePageURI(path)}`,
      {
        method: "GET",
        headers: {
          // This header won't trigger CORS preflight requests but can be interpreted on the server
          Accept: "application/octet-stream",
        },
      },
    );
    if (res.status === 404) {
      throw notFoundError;
    }
    if (!res.ok) {
      // E.g. a proxy's 429: its body must never be taken for file content
      throw new Error(`Failed to read file: ${res.status}`);
    }
    return {
      data: new Uint8Array(await res.arrayBuffer()),
      meta: headersToFileMeta(path, res.headers)!,
      remoteHash: hashFromEtag(res.headers.get("ETag")),
    };
  }

  async writeFile(
    path: string,
    data: Uint8Array,
    meta?: FileMeta,
  ): Promise<FileMeta> {
    const { meta: resultMeta } = await this.writeFileConditional(
      path,
      data,
      meta,
    );
    return resultMeta;
  }

  async writeFileStream(
    path: string,
    data: Blob,
    meta?: FileMeta,
  ): Promise<FileMeta> {
    const headers: Record<string, string> = {
      "Content-Type": "application/octet-stream",
      ...this.clientHeaders(),
    };
    if (meta) {
      headers["X-Created"] = `${meta.created}`;
      headers["X-Last-Modified"] = `${meta.lastModified}`;
      headers["X-Perm"] = `${meta.perm}`;
    }
    const res = await this.authenticatedFetch(
      `${this.url}/${encodePageURI(path)}`,
      {
        method: "PUT",
        headers,
        body: data,
      },
      0, // No timeout for uploads — transfer time depends on file size and connection speed
    );
    if (!res.ok) {
      throw new Error(`Failed to write file: ${res.status}`);
    }
    return headersToFileMeta(path, res.headers)!;
  }

  async writeFileConditional(
    path: string,
    data: Uint8Array,
    meta?: FileMeta,
    precondition?: WritePrecondition,
  ): Promise<{ meta: FileMeta; remoteHash?: string }> {
    const headers: Record<string, string> = {
      "Content-Type": "application/octet-stream",
      ...this.clientHeaders(),
    };
    if (meta) {
      headers["X-Created"] = `${meta.created}`;
      headers["X-Last-Modified"] = `${meta.lastModified}`;
      headers["X-Perm"] = `${meta.perm}`;
    }
    if (precondition) {
      if (precondition.type === "matchesHash") {
        headers["If-Match"] = etagForHash(precondition.hash);
      } else {
        headers["If-None-Match"] = "*";
      }
    }

    const res = await this.authenticatedFetch(
      `${this.url}/${encodePageURI(path)}`,
      {
        method: "PUT",
        headers,
        // Casting to any due to TypeScript fetch type limitations
        body: data as any,
      },
      0, // No timeout for uploads — transfer time depends on file size and connection speed
    );
    if (res.status === 412) {
      throw new PreconditionFailedError(`Precondition failed for ${path}`);
    }
    if (!res.ok) {
      throw new Error(`Failed to write file: ${res.status}`);
    }
    return {
      meta: headersToFileMeta(path, res.headers)!,
      remoteHash: hashFromEtag(res.headers.get("ETag")),
    };
  }

  async reconcile(
    path: string,
    req: ReconcileRequest,
  ): Promise<ReconcileResponse | null> {
    const res = await this.authenticatedFetch(
      `${this.url}/${encodePageURI(path)}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...this.clientHeaders(),
        },
        body: JSON.stringify(req),
      },
    );
    const body = res.status === 200 ? await res.json() : undefined;
    return parseReconcileResponse(res.status, body);
  }

  async deleteFile(path: string): Promise<void> {
    await this.deleteFileConditional(path);
  }

  async deleteFileConditional(
    path: string,
    expectedHash?: string,
  ): Promise<void> {
    const headers: Record<string, string> = { ...this.clientHeaders() };
    if (expectedHash !== undefined) {
      headers["If-Match"] = etagForHash(expectedHash);
    }
    const req = await this.authenticatedFetch(
      `${this.url}/${encodePageURI(path)}`,
      {
        method: "DELETE",
        headers,
      },
    );
    if (req.status === 412) {
      throw new PreconditionFailedError(`Precondition failed for ${path}`);
    }
    if (req.status !== 200) {
      throw Error(`Failed to delete file: ${req.statusText}`);
    }
  }

  async getFileMeta(
    path: string,
    observing?: boolean,
    mode?: "cheap",
  ): Promise<FileMeta> {
    const res = await this.authenticatedFetch(
      `${this.url}/${encodePageURI(path)}`,
      // Use GET with X-Get-Meta because iOS Safari omits credentials on HEAD.
      // The server may omit the body when it recognizes this header.
      {
        method: "GET",
        headers: {
          "X-Get-Meta": mode === "cheap" ? "cheap" : "true",
          ...(observing ? { "X-Observing": "true" } : {}),
        },
      },
    );
    if (res.status === 404) {
      throw notFoundError;
    }
    if (!res.ok) {
      throw new Error(`Failed to get file meta: ${res.statusText}`);
    }
    return headersToFileMeta(path, res.headers)!;
  }

  // If not: throws an error or invokes a redirect
  async ping(): Promise<string | undefined> {
    const parentEndpoint = `${this.baseUrl}/.ping`;
    const resp = await this.authenticatedFetch(
      parentEndpoint,
      {
        method: "GET",
        headers: {
          Accept: "application/json",
        },
      },
      pingTimeout,
    );

    if (!resp.ok) {
      throw new Error(`Ping failed: ${resp.status} ${resp.statusText}`);
    }

    await this.validateSpacePathFromHeaders(resp);

    const serverVersion = resp.headers.get("X-Server-Version") ?? undefined;

    // Consume the response body to avoid leaks
    await resp.text();

    return serverVersion;
  }
}
