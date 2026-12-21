/**
 * Subscribes to the server's /.events SSE stream (file-system change events)
 * and uses it as a poll accelerator: events trigger the existing single-file
 * sync (service-worker mode) and the existing getFileMeta snapshot probe,
 * which fires file:changed and everything downstream. When the endpoint is
 * unavailable, the subscriber keeps probing in the background every 60s and
 * reconnects immediately on the browser's 'online' event, with the client's
 * polling as the backstop in the meantime.
 *
 * The stream also carries a named `sync` event (see `onSyncState`), which
 * the server sends only on a `SyncState` transition.
 */

import {
  isMarkdownPath,
  type Path,
} from "@silverbulletmd/silverbullet/lib/ref";
import type { SyncState } from "@silverbulletmd/silverbullet/type/revisions";

export type RealtimeFsEventRevision = {
  algorithm: string;
  hash: string;
  size: number;
  lastModified: number;
};

export type RealtimeFsEventOrigin = {
  kind: "user" | "external";
  displayName?: string;
  clientId?: string;
  source?: string;
};

export type RealtimeFsEvent = {
  name: string;
  action: "change" | "delete" | "resync" | "rename";
  lastModified: number;
  /**
   * The revision the server now holds. Passed on to the sync engine, which
   * needs it to tell a change made in the same millisecond as the last one it
   * recorded from an echo of its own push.
   */
  revision?: RealtimeFsEventRevision;
  origin?: RealtimeFsEventOrigin;
  /** Rename only: the new path (`name` is the old one). */
  to?: string;
  /** Rename only: sha256 of the text the rename copied. */
  sourceHash?: string;
};

export type RealtimeHooks = {
  /**
   * Records a change event's attribution before any sync/probe work starts.
   * Called eagerly because the file:changed dispatch this origin will label
   * can be triggered by ANY concurrent metadata fetch, not just probeFile's.
   * `lastModified` names the revision the origin made, so it can't be pinned
   * on a later change to the same file.
   */
  noteOrigin: (
    name: string,
    origin: RealtimeFsEventOrigin,
    lastModified: number,
  ) => void;
  /**
   * Another client renamed `from` to `to`. Delivered at once rather than
   * batched: an editor with `from` open is holding its saves until it hears.
   */
  fileRenamed: (
    from: string,
    to: string,
    sourceHash: string | undefined,
    origin: RealtimeFsEventOrigin | undefined,
  ) => void;
  /** Records who deleted `name`, ahead of the listing that notices it. */
  noteDeletion: (name: string, origin: RealtimeFsEventOrigin) => void;
  /** getFileMeta through EventedSpacePrimitives (fires file:changed) */
  probeFile: (name: string) => Promise<unknown>;
  /** sync.performFileSync syscall */
  syncFile: (
    name: string,
    lastModified?: number,
    revisionHash?: string,
  ) => Promise<unknown>;
  /** sync.performSpaceSync syscall */
  syncSpace: () => Promise<unknown>;
  /** Retries the editor's save if it failed while the connection was down */
  retryFailedSave: () => Promise<unknown>;
  /** fetchFileListWhenIdle (dispatches deletion/list events) */
  refreshFileList: () => Promise<unknown>;
  serviceWorkerActive: () => boolean;
  /** Reports event-stream health to the service worker; sent as a heartbeat (not a one-shot flag) because a closed tab sends no disconnect, so the receiving end must decay it via TTL rather than rely on a sticky flag. Only ever refreshed by traffic actually received: a half-open connection stays "open" indefinitely while delivering nothing, and health claimed from connection state alone would keep the polling backstop suppressed. */
  notifyStatus: (connected: boolean) => void;
};

// Transport-level batching: this window exists to minimize crossings of the
// window<->service-worker sync boundary (N postMessages collapse into one
// performSpaceSync), NOT to classify activity for the user.
const BATCH_WINDOW_MS = 250;
const BATCH_THRESHOLD = 4;
const MAX_RETRY_MS = 30_000;
const UNSUPPORTED_RETRY_MS = 60_000;
const HEARTBEAT_THROTTLE_MS = 5_000;

/** How long one heartbeat from the stream vouches for it: the same window the
 * service worker's sync engine trusts (the server pings every 30s). */
export const REALTIME_HEALTH_TTL_MS = 45_000;
const FILE_LIST_BACKSTOP_MS = 60_000;

/**
 * Whether the periodic file-list poll should run now. Without a service
 * worker each listing is a full walk of the space on the server, and while
 * the event stream is live it already reports every change, so the poll
 * drops to the backstop pace the service worker's sync uses.
 */
export function fileListPollDue(
  now: number,
  lastPoll: number,
  realtimeHealthyUntil: number,
  serviceWorkerActive: boolean,
): boolean {
  if (serviceWorkerActive || now >= realtimeHealthyUntil) return true;
  return now - lastPoll >= FILE_LIST_BACKSTOP_MS;
}

export class RealtimeEvents {
  private source?: EventSource;
  private retryDelay = 1000;
  private everConnected = false;
  private stopped = false;
  private pending = new Map<string, RealtimeFsEvent>();
  private flushTimer?: ReturnType<typeof setTimeout>;
  private url?: string;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private loggedUnsupported = false;
  private lastHeartbeatAt = 0;
  private syncListeners: ((s: SyncState) => void)[] = [];
  private historyListeners: (() => void)[] = [];

  constructor(private hooks: RealtimeHooks) {}

  /** Registers a listener for the named `sync` SSE event, which the server
   * sends only on a `SyncState` transition (never every tick). Client-level,
   * not panel-scoped: a caller must not need Space History open to hear it. */
  onSyncState(cb: (s: SyncState) => void) {
    this.syncListeners.push(cb);
  }

  /** Registers a listener for the named `history` SSE event: the space's
   * history moved on (a commit, a sweep, a pull). Carries nothing; history
   * views reload what they show. */
  onHistoryChanged(cb: () => void) {
    this.historyListeners.push(cb);
  }

  start(url: string) {
    this.stopped = false;
    this.url = url;
    (globalThis as any).addEventListener?.("online", this.onOnline);
    this.connect(url);
  }

  stop() {
    this.stopped = true;
    (globalThis as any).removeEventListener?.("online", this.onOnline);
    this.source?.close();
    this.source = undefined;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    this.reportDown();
  }

  /**
   * Tells the server about pages this client renamed, so editors elsewhere
   * with the old page open move along instead of taking the deletion for the
   * end of it. Only once both halves have reached the server, which refuses
   * to relay anything else. Best effort: without it they see a deletion.
   */
  async announceRenames(
    renames: { from: string; to: string; sourceHash?: string }[],
    clientId?: string,
  ): Promise<void> {
    if (!this.url) return;
    for (const { from, to, sourceHash } of renames) {
      if (!isMarkdownPath(from as Path) || !isMarkdownPath(to as Path)) {
        continue;
      }
      try {
        if (this.hooks.serviceWorkerActive()) {
          for (const path of [to, from]) {
            await this.hooks.syncFile(path);
          }
        }
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
        };
        if (clientId) headers["X-Client-Id"] = clientId;
        const resp = await fetch(`${this.url}/rename`, {
          method: "POST",
          headers,
          body: JSON.stringify({ from, to, sourceHash }),
        });
        if (!resp.ok && resp.status !== 404) {
          console.warn("Rename announcement refused", from, to, resp.status);
        }
      } catch (e) {
        console.warn("Could not announce rename", from, to, e);
      }
    }
  }

  /** Reports health, at most once per throttle window. */
  private onReceipt = () => {
    const now = Date.now();
    if (now - this.lastHeartbeatAt < HEARTBEAT_THROTTLE_MS) return;
    this.lastHeartbeatAt = now;
    this.hooks.notifyStatus(true);
  };

  private reportDown() {
    this.lastHeartbeatAt = 0;
    this.hooks.notifyStatus(false);
  }

  private onSyncEvent = (evt: Event) => {
    this.onReceipt();
    const data = (evt as MessageEvent).data;
    try {
      const state = JSON.parse(data) as SyncState;
      for (const cb of this.syncListeners) cb(state);
    } catch (e) {
      console.warn("[realtime] Could not parse sync event", data, e);
    }
  };

  private onHistoryEvent = () => {
    this.onReceipt();
    for (const cb of this.historyListeners) cb();
  };

  private onOnline = () => {
    if (this.stopped || !this.url) return;
    if (!this.retryTimer) {
      // The stream survived the outage (or never noticed it), so no reopen
      // will catch up for us. Must never spawn a second EventSource here.
      this.catchUp();
      return;
    }
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.retryDelay = 1000;
    this.connect(this.url);
  };

  /**
   * After a gap, saves what the editor couldn't, pushes what the service
   * worker queued while offline and pulls what changed meanwhile. Left to the worker's own schedule, offline
   * edits wait up to a minute to reach anyone else.
   */
  private catchUp() {
    void (async () => {
      // First, so a save that failed offline is in the replica the sync
      // pushes (or, without a service worker, on the server) right away
      await this.hooks.retryFailedSave();
      if (this.hooks.serviceWorkerActive()) {
        await this.hooks.syncSpace();
      }
      await this.hooks.refreshFileList();
    })().catch(console.error);
  }

  private scheduleReconnect(delay: number) {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.connect(this.url!);
    }, delay);
  }

  private connect(url: string) {
    if (this.stopped) return;
    const source = new EventSource(url);
    this.source = source;
    source.onopen = () => {
      this.retryDelay = 1000;
      if (this.everConnected) {
        // Reconnected after a gap: catch up on anything we missed
        this.catchUp();
      }
      this.everConnected = true;
      this.onReceipt();
    };
    source.onmessage = (msg) => {
      this.onReceipt();
      try {
        this.handleEvent(JSON.parse(msg.data));
      } catch (e) {
        console.warn("[realtime] Could not parse event", msg.data, e);
      }
    };
    // The server's keep-alive: a named event because EventSource never
    // surfaces SSE comments, so on a quiet stream this is the only proof of
    // liveness the browser gets. Carries no payload.
    source.addEventListener("ping", this.onReceipt);
    source.addEventListener("sync", this.onSyncEvent);
    source.addEventListener("history", this.onHistoryEvent);
    source.onerror = () => {
      // A fatal error (404, wrong content-type) sets readyState to CLOSED
      // before onerror fires; a transient one (connection refused, DNS
      // hiccup, server not warmed up yet) leaves it at CONNECTING. A hard
      // offline failure can land in either bucket depending on the engine,
      // so "unsupported" only slows the retry down -- it never ends it.
      const unsupported =
        !this.everConnected && source.readyState === EventSource.CLOSED;
      source.close();
      this.reportDown();
      if (this.stopped) return;
      if (unsupported) {
        if (!this.loggedUnsupported) {
          console.info(
            "[realtime] /.events unavailable, polling remains primary; will keep probing",
          );
          this.loggedUnsupported = true;
        }
        this.scheduleReconnect(UNSUPPORTED_RETRY_MS);
        return;
      }
      this.scheduleReconnect(this.retryDelay);
      this.retryDelay = Math.min(this.retryDelay * 2, MAX_RETRY_MS);
    };
  }

  /** Exposed for tests; queues an event into the coalescing window. */
  handleEvent(ev: RealtimeFsEvent) {
    if (ev.action === "rename") {
      if (ev.to) {
        this.hooks.fileRenamed(ev.name, ev.to, ev.sourceHash, ev.origin);
      }
      return;
    }
    this.pending.set(ev.name, ev);
    // this.flushTimer stays truthy for the whole lifetime of a flush (see
    // runFlush), not just while the timer is pending, so events arriving
    // mid-flush join the next batch instead of kicking off an overlapping
    // one.
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => void this.runFlush(), BATCH_WINDOW_MS);
    }
  }

  private async runFlush() {
    await this.flush();
    this.flushTimer = undefined;
    if (this.pending.size > 0 && !this.stopped) {
      this.flushTimer = setTimeout(() => void this.runFlush(), BATCH_WINDOW_MS);
    }
  }

  private async flush() {
    const batch = [...this.pending.values()];
    this.pending.clear();
    const resync = batch.some((e) => e.action === "resync");
    const deletes = batch.filter((e) => e.action === "delete");
    const changes = batch.filter((e) => e.action === "change");
    for (const ev of changes) {
      if (ev.origin) {
        this.hooks.noteOrigin(ev.name, ev.origin, ev.lastModified);
      }
    }
    try {
      if (resync || changes.length >= BATCH_THRESHOLD) {
        // Flood/resync: one space sync (SW mode) + one list fetch, whose
        // snapshot comparison regenerates the right per-file events locally
        // (this covers any deletes in the batch too)
        if (this.hooks.serviceWorkerActive()) {
          await this.hooks.syncSpace();
        }
        await this.hooks.refreshFileList();
        return;
      }
      for (const ev of changes) {
        try {
          if (this.hooks.serviceWorkerActive()) {
            await this.hooks.syncFile(
              ev.name,
              ev.lastModified,
              // Only sha256, which is what the sync engine can compare local
              // content against; anything else is no evidence at all.
              ev.revision?.algorithm === "sha256"
                ? ev.revision.hash
                : undefined,
            );
          }
          await this.hooks.probeFile(ev.name);
        } catch (e) {
          console.warn("[realtime] Error processing event", ev.name, e);
        }
      }
      for (const ev of deletes) {
        if (ev.origin) {
          this.hooks.noteDeletion(ev.name, ev.origin);
        }
      }
      if (deletes.length > 0) {
        if (this.hooks.serviceWorkerActive()) {
          // Without this the local replica keeps the file, and the listing
          // below with it, until the worker's next full sync.
          for (const ev of deletes) {
            await this.hooks
              .syncFile(ev.name, ev.lastModified, undefined)
              .catch((e) =>
                console.warn("[realtime] Error syncing deletion", ev.name, e),
              );
          }
        }
        await this.hooks.refreshFileList();
      }
    } catch (e) {
      console.warn("[realtime] Error processing events", e);
    }
  }
}
