import type {
  CompletionContext,
  CompletionResult,
} from "@codemirror/autocomplete";
import { history } from "@codemirror/commands";
import { syntaxTree } from "@codemirror/language";
import type { Compartment, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { jitter, sleep } from "@silverbulletmd/silverbullet/lib/async";
import { deriveDbName } from "@silverbulletmd/silverbullet/lib/crypto";
import { applyFonts } from "@silverbulletmd/silverbullet/lib/fonts";
import {
  encodePageURI,
  encodeRef,
  getNameFromPath,
  isMarkdownPath,
  type Path,
  parseToRef,
  type Ref,
} from "@silverbulletmd/silverbullet/lib/ref";
import type { CachedTheme } from "@silverbulletmd/silverbullet/lib/themes";
import type {
  AppEvent,
  ClickEvent,
  CompleteEvent,
  EnrichedClickEvent,
  SlashCompletions,
} from "@silverbulletmd/silverbullet/type/client";
import type {
  IndexQueueBody,
  KvKey,
} from "@silverbulletmd/silverbullet/type/datastore";
import type {
  FileMeta,
  PageMeta,
} from "@silverbulletmd/silverbullet/type/index";
import type { SyncState } from "@silverbulletmd/silverbullet/type/revisions";
import { keyboardHint } from "../plug-api/lib/shortcut.ts";
import type { ResolveAnchorResult } from "../plugs/index/types.ts";
import { version as publicVersion } from "../version.json";
import type { ClientCore } from "./client_core.ts";
import { ClientSystem } from "./client_system.ts";
import { registerUiParts } from "./client_ui_parts.ts";
import { withCompletionInfo } from "./codemirror/editing/completion_info.ts";
import { createEditorState } from "./codemirror/editor_state.ts";
import { originLabel } from "./codemirror/external_presence.ts";
import { reloadAllWidgets } from "./codemirror/widgets/code_widget.ts";
import {
  awaitRenderSettled,
  renderBusySelector,
} from "./codemirror/widgets/render_settle.ts";
import type { Config } from "./config.ts";
import { ContentManager } from "./content_manager.ts";
import { openClientKv } from "./data/client_kv.ts";
import { Augmenter } from "./data/data_augmenter.ts";
import { DataStore } from "./data/datastore.ts";
import { EncryptedKvPrimitives } from "./data/encrypted_kv_primitives.ts";
import { IndexedDBStore } from "./data/index_engine/idb_store.ts";
import { KvIndexTransport } from "./data/index_engine/kv_transport.ts";
import { InMemoryPayloadStore } from "./data/index_engine/memory_store.ts";
import type { IndexTransport } from "./data/index_engine/query_plan.ts";
import { LocalWasmTransport } from "./data/index_engine/wasm_transport.ts";
import type { KvPrimitives } from "./data/kv_primitives.ts";
import { DataStoreMQ } from "./data/mq.datastore.ts";
import { ObjectIndex } from "./data/object_index.ts";
import { MainUI } from "./editor_ui.tsx";
import { EventInterest } from "./event_interest.ts";
import { setGitSyncStreamConnected } from "./git_sync_status.ts";
import { hideBootIndicator, setBootStatus } from "./lib/boot_indicator.ts";
import { isValidEditor } from "./lib/command_filters.ts";
import { installHoverReveal } from "./lib/hover_reveal.ts";
import { isMobileDevice, primeSoftKeyboard } from "./lib/mobile.ts";
import { recordMark, timedSpan } from "./lib/perf.ts";
import {
  logoutInProgress,
  registerLogoutParticipant,
  saveCurrentEditor,
} from "./logout.ts";
import { waitForLogout } from "./logout_state.ts";
import { isSafeUrl } from "./markdown_renderer/sanitize_html.ts";
import {
  isModalOpen,
  open as openNavigatorView,
} from "./navigator/navigator.ts";
import {
  REVISIONS_CHANGED_EVENT,
  SYNC_CONFLICT,
  SYNC_ERROR,
  SYNC_PAUSED,
} from "./navigator/views/revisions_constants.ts";
import { PathPageNavigator, parseRefFromURI } from "./navigator.ts";
import type { EventResultWithSource } from "./plugos/hooks/event.ts";
import { EventHook } from "./plugos/hooks/event.ts";
import {
  fileListPollDue,
  REALTIME_HEALTH_TTL_MS,
  RealtimeEvents,
  type RealtimeFsEventOrigin,
} from "./realtime_events.ts";
import { evalRuntimeLua, evalRuntimeLuaExpression } from "./runtime_eval.ts";
import { broadcastReload } from "./sandbox/widget_sandbox_iframe.ts";
import { registerSaveOnHide } from "./save_on_hide.ts";
import { newServiceWorkerReady } from "./service_worker/util.ts";
import { Space } from "./space.ts";
import { LuaBudgetStopped, macrotaskYield } from "./space_lua/budget.ts";
import { parseExpressionString } from "./space_lua/parse.ts";
import type { LuaCollectionQuery } from "./space_lua/query_collection.ts";
import { LuaRuntimeError } from "./space_lua/runtime.ts";
import { resolveASTReference } from "./space_lua.ts";
import { SpaceStyles } from "./space_style.ts";
import { SpaceTheme } from "./space_theme.ts";
import { CheckedSpacePrimitives } from "./spaces/checked_space_primitives.ts";
import { getOrCreateClientId } from "./spaces/client_id.ts";
import { fsEndpoint } from "./spaces/constants.ts";
import {
  type ChangedFile,
  EventedSpacePrimitives,
} from "./spaces/evented_space_primitives.ts";
import { HttpSpacePrimitives } from "./spaces/http_space_primitives.ts";
import { shouldFlashSyncNotification } from "./sync_notification.ts";
import { fetchTooling, type Tooling } from "./tooling_fetch.ts";
import type { Command, PaletteCommand } from "./types/command.ts";
import type {
  BootConfig,
  ServiceWorkerSourceMessage,
  ServiceWorkerTargetMessage,
} from "./types/ui.ts";
import { syncMessageNotification } from "./types/ui.ts";
import { WidgetCache } from "./widget_cache.ts";
import type { WriteAccess } from "./workbench/shared/write_access.ts";

// Fetch the file list ever so often, this will implicitly kick off a snapshot comparison resulting in the indexing of changed pages
const fetchFileListInterval = 10000;

// Cap on waiting for the sync engine to record a divergent base: a wedged
// worker must delay a save, never block it indefinitely.
const declareDivergentBaseTimeout = 5000;

/**
 * The ping's network time, from Resource Timing where available: it runs
 * alongside plug loading, whose main-thread work would otherwise inflate a
 * wall-clock measurement past the "local server" threshold sync uses.
 */
function pingDuration(start: number): number {
  const entries = (performance.getEntriesByType?.("resource") ??
    []) as PerformanceResourceTiming[];
  const entry = entries.findLast(
    (e) => e.name.endsWith("/.ping") && e.startTime >= start,
  );
  return entry
    ? entry.responseEnd - entry.startTime
    : performance.now() - start;
}

/**
 * The page navigator's browsing modes, as segments of `std.pages`. Each
 * names its segment, the default one included: an open that names none goes
 * back to the segment last picked, and the Page Picker command means Pages.
 */
function pickerSegment(mode: "page" | "library" | "document" | "all") {
  switch (mode) {
    case "library":
      return "Library";
    case "document":
      return "Documents";
    case "all":
      return "All";
    default:
      return "Pages";
  }
}

// Runtime API bridge: written by the client when running headless to evaluate Lua in the live client.
export type SBRuntime = {
  /** Exposes the Lua eval API. Desktop sets it in visible editor windows too. */
  headless?: boolean;
  /** Loaded with `?headless`: no one sees or types into this window. */
  unseen?: boolean;
  captureId?: string;
  ready?: boolean;
  evalLua?: (expr: string) => Promise<unknown>;
  evalLuaScript?: (script: string) => Promise<unknown>;
  /** Resolves once the current page has finished rendering (see editor.awaitRender). */
  awaitRender?: (timeoutMs: number) => Promise<boolean>;
};

declare global {
  var client: Client;
  var sbRuntime: SBRuntime;
}

// How long a realtime event's attribution stays usable while the sync
// round-trip it describes completes; matches the performFileSync timeout so
// an origin can't outlive the sync it belongs to.
const REALTIME_ORIGIN_TTL_MS = 30_000;
// How long a change that reached us before its realtime event (e.g. noticed
// by polling) waits for that event to say who made it
const REALTIME_ORIGIN_WAIT_MS = 1500;

const SYNC_FLASH_DEDUP_MS = 5_000;

const SYNC_PROGRESS_MESSAGES = new Set([
  "file-synced",
  "file-sync-complete",
  "space-sync-complete",
  "sync-status",
]);

/** Where the client's page list came from, see `Client.pageListSource` */
export type PageListSource = "none" | "listing" | "index";

export class Client implements ClientCore {
  eventHook: EventHook;
  // The event names rendered results depend on (see event_interest.ts)
  eventInterest: EventInterest;

  space!: Space;

  clientSystem!: ClientSystem;
  eventedSpacePrimitives!: EventedSpacePrimitives;
  httpSpacePrimitives!: HttpSpacePrimitives;
  private checkedSpacePrimitives!: CheckedSpacePrimitives;
  /** Settled by boot's refresh of the read-only folders (`writeAccessKnown`). */
  private bootWriteAccess = Promise.withResolvers<boolean>();
  realtimeEvents?: RealtimeEvents;
  private realtimeHealthyUntil = 0;
  private lastFileListPoll = 0;
  private syncNotificationId?: number;
  private lastSyncState?: SyncState;
  // Who made which revision of a file, per the realtime stream: a change is
  // labeled with an origin only when it lands on that exact revision, so a
  // name noted for one save (our own, say) can't be pinned on a later one.
  private realtimeOrigins = new Map<
    string,
    { origin: RealtimeFsEventOrigin; time: number; lastModified: number }
  >();
  private clientId?: string;
  // Changes waiting for the realtime event that names their origin
  private originWaiters = new Map<
    string,
    {
      lastModified: number;
      resolve: (origin: RealtimeFsEventOrigin | undefined) => void;
    }
  >();
  private recentSyncFlashes = new Map<string, number>();

  ui!: MainUI;
  /** The Wasm index couldn't start this boot, so the KV index runs instead */
  private indexFellBack = false;
  readonly spaceStyles = new SpaceStyles(this);
  readonly spaceTheme: SpaceTheme;
  /**
   * Space Lua has run, so the config (`fonts`, `theme`) is final. Before
   * that, the fonts and theme the boot cache showed are better guesses.
   */
  configLoaded = false;
  ds!: DataStore;
  mq!: DataStoreMQ;
  // Used to store additional pageMeta outside the page index itself persistent between client runs (specifically: lastOpened)
  pageMetaAugmenter!: Augmenter;
  // Used to store additional command data outside the objects themselves persistent between client rusn (specifically: lastRun)
  commandAugmenter!: Augmenter;

  editorView!: EditorView;
  commandKeyHandlerCompartment?: Compartment;
  vimCompartment?: Compartment;
  themeCompartment?: Compartment;
  indentUnitCompartment?: Compartment;
  undoHistoryCompartment?: Compartment;
  markdownLanguageCompartment?: Compartment;

  contentManager!: ContentManager;
  fullSyncCompleted = false;
  // Paths the sync engine has pulled down this session, fed by "file-synced"
  // messages
  readonly syncedPaths = new Set<string>();
  // Seeded at boot so a client that never hears from the sync engine at all
  // still has a point to measure the stall from.
  lastSyncProgressAt = Date.now();
  // Boot-time server round trip in ms; undefined when the ping failed
  serverPingMs?: number;
  private versionMismatchNotified = false;
  // True once we've confirmed the server reports the same publicVersion as
  // this client bundle and the plugs the server is shipping are aligned with the running build.
  private versionsInSync = false;

  // Set to true once the system is ready (plugs loaded)
  public systemReady: boolean = false;
  // Set to true once the object index has been fully built at least once
  public fullIndexCompleted: boolean = false;
  // Where viewState.allPages came from. "listing" is the plain file listing
  // a cold client shows before the index exists: page meta without
  // pageDecoration (no link prefixes, icons, or `renderWidgets: false`).
  public pageListSource: PageListSource = "none";
  // Guard so we only do the loading→ready editor rebuild once.
  private widgetReadyDispatched: boolean = false;
  // Resolves once widgets may render and the editor was rebuilt for it. On a
  // cold client that is before the initial index: queries may still see
  // partial data, and the editor is rebuilt again when the index completes.
  public widgetsReady!: Promise<void>;
  private resolveWidgetsReady!: () => void;
  // Resolves once the editor was rebuilt with an index-backed page list:
  // widgets render complete data and page decorations. Headless readiness,
  // awaitRender and tests that must not type mid-rebuild wait on this.
  public indexedRenderReady!: Promise<void>;
  private resolveIndexedRenderReady!: () => void;
  private pageNavigator!: PathPageNavigator;
  private onLoadRef: Ref;
  dbPrefix?: string;
  syncMode = false;
  widgetCache!: WidgetCache;
  objectIndex!: ObjectIndex;
  /** The current `/.tooling` payload: boot's, until a reload fetches it again. */
  private toolingPayload: Tooling | undefined;

  get tooling(): Tooling | undefined {
    return this.toolingPayload;
  }

  get baseUrl(): string {
    return document.baseURI;
  }

  constructor(
    private parent: Element,
    public bootConfig: BootConfig,
    readonly config: Config,
    tooling?: Tooling,
    /** What `applyCachedTheme` put on screen. */
    bootTheme?: CachedTheme,
  ) {
    this.toolingPayload = tooling;
    this.spaceTheme = new SpaceTheme(this, bootTheme);
    this.eventHook = new EventHook(this.config);
    this.eventInterest = new EventInterest(this.eventHook);
    // The third case should only ever happen when the user provides an invalid index env variable
    this.onLoadRef = parseRefFromURI() || this.getIndexRef();
    this.widgetsReady = new Promise<void>((resolve) => {
      this.resolveWidgetsReady = resolve;
    });
    this.indexedRenderReady = new Promise<void>((resolve) => {
      this.resolveIndexedRenderReady = resolve;
    });
  }

  /**
   * This is a separated from the constructor to allow for async initialization
   */
  /**
   * `index`: a Wasm index `prestartIndex` started for this boot config, used
   * when it is the one this client would open (same database, no encryption).
   */
  async init(encryptionKey?: CryptoKey, index?: PrestartedIndex) {
    recordMark("sb:client-init");
    const baseUri = document.baseURI.replace(/\/$/, "");
    const dbName = await deriveDbName(
      "data",
      this.bootConfig.spaceFolderPath,
      baseUri,
      encryptionKey,
    );
    let kvPrimitives: KvPrimitives = await timedSpan("idb-open", () =>
      openClientKv(this.bootConfig, dbName),
    );

    if (encryptionKey) {
      kvPrimitives = new EncryptedKvPrimitives(kvPrimitives, encryptionKey);
      await (kvPrimitives as EncryptedKvPrimitives).init();
      console.log("Enabled client-side encryption");
    }
    this.ds = new DataStore(kvPrimitives);

    this.pageMetaAugmenter = new Augmenter(this.ds, ["aug", "pageMeta"]);
    this.commandAugmenter = new Augmenter(this.ds, ["aug", "command"]);

    this.mq = new DataStoreMQ(this.ds, this.eventHook);

    this.widgetCache = new WidgetCache(this.ds, this.eventInterest);
    this.contentManager = new ContentManager(this);
    if (!(await waitForLogout())) {
      this.ds.kv.close();
      void index?.then((p) => p.transport.close()).catch(() => {});
      return;
    }
    registerLogoutParticipant(() => saveCurrentEditor(this));

    const indexDbName = await deriveDbName(
      "index",
      this.bootConfig.spaceFolderPath,
      baseUri,
      encryptionKey,
    );
    const prestarted = await index?.catch(() => undefined);
    const reuse =
      !encryptionKey &&
      prestarted?.dbName === indexDbName &&
      prestarted.ephemeral === !!this.bootConfig.ephemeralStorage;
    if (prestarted && !reuse) void prestarted.transport.close();
    const wasm = reuse
      ? prestarted.transport
      : new LocalWasmTransport(
          this.bootConfig.ephemeralStorage
            ? new InMemoryPayloadStore(indexDbName)
            : new IndexedDBStore(
                indexDbName,
                encryptionKey ? { encryptionKey } : undefined,
              ),
        );
    const { transport, fellBack } = await timedSpan("index-init", () =>
      startIndexTransport(wasm, () => new KvIndexTransport(this.ds)),
    );
    this.indexFellBack = fellBack;
    if (fellBack) {
      // The KV index is about to be (re)built; let a later boot that runs
      // Wasm purge it again.
      await resetLegacyKvIndexCleanup(this.ds);
    }

    this.objectIndex = new ObjectIndex(
      this.ds,
      this.config,
      this.eventHook,
      this.mq,
      transport,
    );

    if (!fellBack && !this.bootConfig.ephemeralStorage) {
      this.scheduleLegacyKvIndexCleanup();
    }

    // Seed the full-index readiness flag from persistent state so a
    // warm reload doesn't unnecessarily flash loading spinners. A stale
    // stored version (older than `desiredIndexVersion`) still counts as
    // ready: the entries are queryable while `ensureFullIndex` waits for
    // sync + version confirmation. See `ObjectIndex.isIndexAvailable`.
    this.fullIndexCompleted = await this.objectIndex.isIndexAvailable();

    // Results of expressions an edit removed must not linger until the next
    // page switch
    let sweepTimer: ReturnType<typeof setTimeout> | undefined;
    this.eventHook.addLocalListener("editor:pageModified", () => {
      clearTimeout(sweepTimer);
      sweepTimer = setTimeout(() => this.widgetCache.sweepPrewarm(), 1000);
    });

    // The initial index may be completed by another window, which fires no
    // `editor:reloadState` here (see `ClientSystem.afterIndexCompleted`)
    void this.pollForIndexCompletion();

    this.clientSystem = new ClientSystem(
      this,
      this.mq,
      this.ds,
      this.eventHook,
      this.objectIndex,
      this.bootConfig.readOnly,
    );
    registerUiParts(this.clientSystem, this);

    await timedSpan("init-space", () => this.initSpace());

    this.ui = new MainUI(this);
    this.ui.render(this.parent);
    if (this.indexFellBack) {
      this.ui.flashNotification(indexFallbackNotice(), "error", {
        timeout: 0,
      });
    }
    // With an index, the page list needs no plugs or scripts: query it while
    // they load, since widgets wait for it. Without one it comes from a
    // listing, which must wait for the auth ping.
    const initialPageList = this.fullIndexCompleted
      ? this.loadPageList()
          .then((loaded) => loaded && this.applyPageList(loaded))
          .catch(console.error)
      : undefined;
    // Styles only need the payload, so they don't wait for plugs or scripts
    this.spaceTheme.onChange((theme) => {
      this.spaceStyles.themeChanged();
      this.setEditorScheme(theme.scheme === "dark");
      // The theme may suggest fonts, a preview's included
      this.applySpaceFonts();
      if (this.contentManager.isDocumentEditor()) {
        this.contentManager.documentEditor.updateTheme();
      }
    });
    await this.applySpaceTheme();
    this.spaceStyles.load();
    this.registerUnsavedChangesWarning();
    registerSaveOnHide(
      document,
      globalThis as unknown as Window,
      () => this.ui.viewState.unsavedChanges,
      () => this.contentManager.save(true),
    );

    this.editorView = new EditorView({
      state: createEditorState(this, { kind: "page", pageName: "" }, "", true),
      parent: document.getElementById("sb-editor")!,
    });
    const contentDOM = this.editorView.contentDOM;
    this.widgetCache.setWidth(contentDOM.clientWidth);
    if (typeof ResizeObserver !== "undefined") {
      new ResizeObserver(() =>
        this.widgetCache.setWidth(contentDOM.clientWidth),
      ).observe(contentDOM);
    }

    this.focus();

    this.clientSystem.init();

    if (this.bootConfig.performWipe) {
      if (confirm("Are you sure you want to wipe the client?")) {
        await this.wipeClient();
        alert("Wipe done. Please reload the page or navigate away.");
        return;
      }
    }
    if (this.bootConfig.performReset) {
      if (
        confirm(
          "Are you sure you want to reset the client? This will wipe all local data and re-sync everything.",
        )
      ) {
        await this.wipeClient();
        location.reload();
        return;
      }
    }

    await timedSpan("widget-cache-load", () => this.widgetCache.load());

    // Ping the remote space to ensure we're authenticated properly, if not will
    // result in a redirect to auth page. Plugs load meanwhile: on a slow link
    // waiting for the ping first costs a full round trip.
    const pingStart = performance.now();
    const pinged = timedSpan("ping", () => this.httpSpacePrimitives.ping())
      .then(() => undefined)
      .catch((e: Error) => e);
    setBootStatus("Loading plugs…");
    const plugsLoaded = timedSpan("load-plugs", () => this.loadPlugs())
      .then(() => undefined)
      .catch((e: Error) => e);
    const pingError = await pinged;
    if (pingError?.message === "Not authenticated") {
      console.warn("Not authenticated, redirecting to auth page");
      return;
    }
    if (pingError) {
      console.warn(
        "Could not reach remote server, we're offline or the server is down",
        pingError,
      );
    } else {
      this.serverPingMs = pingDuration(pingStart);
    }
    const plugsError = await plugsLoaded;
    if (plugsError) throw plugsError;
    recordMark("sb:plugs-loaded");

    setBootStatus("Loading scripts…");
    await timedSpan("load-lua-scripts", () =>
      this.clientSystem.loadLuaScripts(this.tooling),
    );
    // On a fresh client or a reindex, indexing fires it once it's done
    void this.objectIndex.announceIndexReady();
    setBootStatus("Opening page…");
    // Widgets' ⋯ menus show on a resting mouse, like the line handle
    installHoverReveal();
    await timedSpan("init-navigator", () => this.initNavigator());
    hideBootIndicator();
    await this.eventHook.dispatchEvent("system:ready");
    this.systemReady = true;
    recordMark("sb:system-ready");
    this.maybeDispatchWidgetsReady();

    // When the service worker is disabled (desktop app / headless) there's no
    // SW proxy performing the `server-version` handshake that normally sets
    // `versionsInSync`. The bundled client and server are a matching set, so
    // treat versions as in sync. This both lets us check the index immediately
    // AND lets `space-sync-complete` signals — bridged in from the native sync
    // engine — drive the version-bump reindex after each sync cycle (otherwise
    // the gate in `handleServiceWorkerMessage` would stay permanently closed).
    if (this.bootConfig.disableServiceWorker) {
      this.versionsInSync = true;
      void this.objectIndex.ensureFullIndex(this.space);
    }

    this.initHeadlessRuntime();

    await this.eventedSpacePrimitives.enable();

    setInterval(() => {
      void this.dispatchAppEvent("cron:secondPassed");
    }, 1000);

    // Styles went in at render; fonts needed the scripts' configuration, and
    // the theme setting may come from a script outside the boot pre-pass
    this.configLoaded = true;
    this.applySpaceFonts();
    void this.applySpaceTheme();

    await timedSpan("editor-init", () => this.dispatchAppEvent("editor:init"));

    client.editorView.dispatch({
      effects: client.undoHistoryCompartment?.reconfigure([]),
    });
    client.editorView.dispatch({
      effects: client.undoHistoryCompartment?.reconfigure([history()]),
    });

    if (initialPageList) {
      // Only now: the file list fetch must not run before events are enabled
      void initialPageList.then(() => this.refreshFileList());
    } else {
      this.updatePageListCache().catch(console.error);
    }
    // Off the boot path: `writeAccess` answers from these folders
    void this.refreshWriteAccess().then(this.bootWriteAccess.resolve);
  }

  private registerUnsavedChangesWarning() {
    globalThis.addEventListener("beforeunload", (event) => {
      if (!this.ui.viewState.unsavedChanges) return;
      event.preventDefault();
      event.returnValue = true;
    });
  }

  async initSpace() {
    const clientId = await getOrCreateClientId(this.ds.kv);
    this.clientId = clientId;
    this.httpSpacePrimitives = new HttpSpacePrimitives(
      document.baseURI.replace(/\/*$/, "") + fsEndpoint,
      this.bootConfig.spaceFolderPath,
      (message, actionOrRedirectHeader) => {
        if (logoutInProgress()) return;
        alert(message);
        if (!actionOrRedirectHeader || actionOrRedirectHeader === "reload") {
          location.reload();
        } else {
          location.href = actionOrRedirectHeader;
        }
      },
      // Bearer token injected by an embedder (e.g. the Tauri App) as
      // `globalThis.silverbullet.bearerToken` before the bundle loads.
      // Undefined in a normal browser deployment, which leaves
      // HttpSpacePrimitives in its default cookie-only auth mode.
      (globalThis as { silverbullet?: { bearerToken?: string } }).silverbullet
        ?.bearerToken,
      clientId,
      // These fetches only actually reach the network when the service
      // worker isn't intercepting them.
      "editor",
      this.bootConfig.disableServiceWorker || !globalThis.isSecureContext
        ? (isOnline) => {
            if (this.ui.viewState.isOnline !== isOnline) {
              this.ui.viewDispatch({
                type: "online-status-change",
                isOnline,
              });
            }
          }
        : undefined,
    );

    this.checkedSpacePrimitives = new CheckedSpacePrimitives(
      this.httpSpacePrimitives,
      this.bootConfig.readOnly,
    );
    this.eventedSpacePrimitives = new EventedSpacePrimitives(
      this.checkedSpacePrimitives,
      this.eventHook,
      this.ds,
    );

    setInterval(() => {
      const now = Date.now();
      if (
        !fileListPollDue(
          now,
          this.lastFileListPoll,
          this.realtimeHealthyUntil,
          !!globalThis.navigator?.serviceWorker?.controller,
        )
      ) {
        return;
      }
      this.lastFileListPoll = now;
      void this.eventedSpacePrimitives.fetchFileList().catch((error) => {
        this.reportError(error, "polling the file list");
      });
    }, fetchFileListInterval + jitter());

    this.eventHook.addLocalListener(
      "file:changedBatch",
      async (changed: ChangedFile[]) => {
        console.debug("Queueing index for", changed.length, "file(s)");
        await this.mq.batchSend(
          "indexQueue",
          changed.map(
            ({ name, isNew }): IndexQueueBody => ({
              path: name,
              cleared: isNew,
            }),
          ),
        );
      },
    );

    const space = new Space(
      this.eventedSpacePrimitives,
      this.eventHook,
      (name, page) =>
        this.clientSystem.localSyscall("index.resolveAnchor", [name, page]),
    );

    this.space = space;

    this.eventHook.addLocalListener(
      "file:changed",
      (path: string, oldHash: number, newHash: number, ownWrite: boolean) => {
        if (
          !this.space.watchInterval ||
          this.currentPath() !== path ||
          oldHash === undefined ||
          ownWrite
        ) {
          return;
        }
        if (isMarkdownPath(path)) {
          void this.originOf(path, newHash).then((origin) =>
            this.contentManager
              .reloadPageContent(originLabel(origin))
              .catch(console.error),
          );
        } else {
          this.ui.flashNotification("Document changed elsewhere, reloading");
          void this.reloadEditor();
        }
      },
    );

    // A save reads the page's metadata back before the index has caught up;
    // refresh the top bar's decoration once the open page is re-indexed
    this.eventHook.addLocalListener("page:indexed", (name: string) => {
      const meta = this.currentPageMeta();
      if (name !== this.currentName() || !meta) return;
      this.contentManager
        .refreshCurrentPageMeta(name, meta)
        .catch(console.error);
    });

    // Widgets that read a changed scope refresh on their own (live triggers);
    // the open page's directives re-key against its rebuilt scope
    this.eventHook.addLocalListener("pageScopes:changed", (pages: string[]) => {
      if (pages.includes(this.currentName())) this.editorView.dispatch({});
    });

    // The user's role changed: the open page switches mode in place
    this.eventHook.addLocalListener(
      "file:permissionChanged",
      (path: string, perm: FileMeta["perm"]) => {
        this.contentManager.applyPermission(path, perm);
      },
    );

    // Links show whether their target exists
    this.eventHook.addLocalListener("file:changed", (fileName: string) => {
      const known = this.clientSystem.allKnownFiles;
      if (known.has(fileName)) return;
      known.add(fileName);
      this.refreshDecorations();
    });
    this.eventHook.addLocalListener(
      "file:deleted",
      (fileName: string, how?: string) => {
        // Someone else's deletion of the open page, noticed by a listing
        if (how !== "local" && fileName === this.currentPath()) {
          void this.contentManager
            .onOpenPageRemoved(fileName as Path)
            .catch(console.error);
        }
      },
    );
    this.eventHook.addLocalListener(
      "file:renamed",
      (renames: { from: string; to: string; sourceHash?: string }[]) =>
        void this.realtimeEvents?.announceRenames(renames, this.clientId),
    );
    this.eventHook.addLocalListener("file:deleted", (fileName: string) => {
      const known = this.clientSystem.allKnownFiles;
      if (!known.has(fileName)) return;
      known.delete(fileName);
      this.refreshDecorations();
    });
    this.eventHook.addLocalListener("file:listed", (allFiles: FileMeta[]) => {
      const known = this.clientSystem.allKnownFiles;
      const changed =
        !this.clientSystem.knownFilesLoaded ||
        allFiles.length !== known.size ||
        allFiles.some((f) => !known.has(f.name));
      known.clear();
      allFiles.forEach((f) => {
        known.add(f.name);
      });
      this.clientSystem.knownFilesLoaded = true;
      if (changed) this.refreshDecorations();
    });

    this.space.watch();

    this.realtimeEvents = new RealtimeEvents({
      noteOrigin: (name, origin, lastModified) => {
        const now = Date.now();
        for (const [k, v] of this.realtimeOrigins) {
          if (now - v.time >= REALTIME_ORIGIN_TTL_MS) {
            this.realtimeOrigins.delete(k);
          }
        }
        this.realtimeOrigins.set(name, { origin, time: now, lastModified });
        const waiter = this.originWaiters.get(name);
        if (waiter?.lastModified === lastModified) {
          this.originWaiters.delete(name);
          this.realtimeOrigins.delete(name);
          waiter.resolve(origin);
        }
      },
      fileRenamed: (from, to, sourceHash, origin) => {
        if (origin?.clientId && origin.clientId === this.clientId) return;
        this.contentManager.remoteRenamed(from as Path, {
          to,
          sourceHash,
          label: originLabel(origin),
        });
      },
      noteDeletion: (name, origin) => {
        if (origin.clientId && origin.clientId === this.clientId) return;
        this.contentManager.remoteDeleted(name, originLabel(origin));
      },
      probeFile: (name) =>
        this.eventedSpacePrimitives.getFileMeta(name, false, "cheap"),
      syncFile: (name, lastModified, revisionHash) =>
        this.clientSystem
          .localSyscall("sync.performFileSync", [
            name,
            lastModified,
            revisionHash,
          ])
          .catch((e) => console.warn("[realtime] sync nudge failed", e)),
      syncSpace: () =>
        this.clientSystem
          .localSyscall("sync.performSpaceSync", [])
          .catch((e) => console.warn("[realtime] sync nudge failed", e)),
      retryFailedSave: () => this.contentManager.retryFailedSave(),
      // A resync or reconnect may follow a folder rule change. The file
      // list doesn't carry the read-only folders, so they take a listing of
      // their own: two fetches, but only on a resync, while the frequent
      // idle poll stays on the smaller file list.
      refreshFileList: () =>
        Promise.all([
          this.eventedSpacePrimitives.fetchFileListWhenIdle(),
          this.refreshWriteAccess(),
        ]),
      serviceWorkerActive: () =>
        !!globalThis.navigator?.serviceWorker?.controller,
      notifyStatus: (connected) => {
        this.realtimeHealthyUntil = connected
          ? Date.now() + REALTIME_HEALTH_TTL_MS
          : 0;
        if (setGitSyncStreamConnected(connected)) {
          void this.eventHook.dispatchEvent(REVISIONS_CHANGED_EVENT, {});
        }
        void this.postServiceWorkerMessage({
          type: "realtime-status",
          connected,
        });
      },
    });
    this.realtimeEvents.onSyncState((state) => this.handleSyncState(state));
    // A commit landed: refresh open history views (Recent Changes, Revisions).
    this.realtimeEvents.onHistoryChanged(
      () => void this.eventHook.dispatchEvent(REVISIONS_CHANGED_EVENT, {}),
    );
    this.realtimeEvents.start(
      `${document.baseURI.replace(/\/*$/, "")}/.events`,
    );
  }

  private handleSyncState(state: SyncState) {
    void this.eventHook.dispatchEvent(REVISIONS_CHANGED_EVENT, {});

    const isNewProblem = shouldFlashSyncNotification(state, this.lastSyncState);
    this.lastSyncState = state;

    if (state.state === "conflicted" && state.paths.length > 0) {
      if (!isNewProblem) return;
      this.flashSyncNotification(SYNC_CONFLICT(state.paths.length), [
        {
          name: "Review conflicts",
          run: () => {
            void this.openNavigatorView("std.gitConflicts");
          },
        },
      ]);
      return;
    }
    if (state.state === "error") {
      if (!isNewProblem) return;
      this.flashSyncNotification(SYNC_ERROR, [
        {
          name: "View Git status",
          run: () => {
            void this.openNavigatorView("std.gitStatus");
          },
        },
      ]);
      return;
    }
    if (state.state === "paused") {
      if (!isNewProblem) return;
      this.flashSyncNotification(SYNC_PAUSED(state.reason), [
        {
          name: "View Git status",
          run: () => {
            void this.openNavigatorView("std.gitStatus");
          },
        },
      ]);
      return;
    }
    if (this.syncNotificationId !== undefined) {
      this.ui.dismissNotification(this.syncNotificationId);
      this.syncNotificationId = undefined;
    }
  }

  private flashSyncNotification(
    message: string,
    actions: { name: string; run: () => void }[],
  ) {
    if (this.syncNotificationId !== undefined) {
      this.ui.dismissNotification(this.syncNotificationId);
    }
    this.syncNotificationId = this.ui.flashNotification(message, "error", {
      timeout: 0,
      actions,
    });
  }

  currentPath(): Path {
    return this.ui.viewState.current?.path || this.onLoadRef.path;
  }

  currentName(): string {
    return getNameFromPath(
      this.ui.viewState.current?.path || this.onLoadRef.path,
    );
  }

  currentPageMeta(): PageMeta | undefined {
    return this.ui.viewState.current?.meta;
  }

  /** The page list the client shows. */
  allPages(): PageMeta[] {
    return this.ui?.viewState.allPages ?? [];
  }

  dispatchAppEvent(name: AppEvent, ...args: any[]): Promise<any[]> {
    return this.eventHook.dispatchEvent(name, ...args);
  }

  dispatchAppEventWithSources(
    name: AppEvent,
    ...args: any[]
  ): Promise<EventResultWithSource[]> {
    return this.eventHook.dispatchEventWithSources(name, ...args);
  }

  dispatchClickEvent(clickEvent: ClickEvent) {
    const editorState = this.editorView.state;
    const sTree = syntaxTree(editorState);
    const currentNode = sTree.resolveInner(clickEvent.pos);

    const parentNodes: string[] = this.extractParentNodes(
      editorState,
      currentNode,
    );
    const enrichedEvent: EnrichedClickEvent = {
      ...clickEvent,
      parentNodes,
    };
    return this.dispatchAppEvent("page:click", enrichedEvent);
  }

  save(immediate = false): Promise<void> {
    return this.contentManager.save(immediate);
  }

  reportError(e: any, context: string = "") {
    if (e instanceof LuaBudgetStopped) {
      console.info(
        `Script stopped by the user during ${context || "execution"}`,
      );
      return;
    }

    console.error(context ? `Error during ${context}:` : "Unhandled error:", e);

    // Errors can arrive before the UI exists, e.g. while booting
    if (
      !this.ui ||
      e.message === "Offline" ||
      e.name === "AbortError" ||
      e.name === "TimeoutError"
    ) {
      return;
    }

    if (e instanceof LuaRuntimeError) {
      this.ui.flashNotification(`Lua error: ${e.message}`, "error");
      const origin = resolveASTReference(e.sf.astCtx!);
      if (origin) {
        void client.navigate(origin);
      }
    } else {
      this.ui.flashNotification(`Error: ${e.message}`, "error");
    }
  }

  /**
   * Opens a navigator view, reporting whether it actually got one.
   */
  async openNavigatorView(
    name: string,
    opts?: {
      segment?: string;
      phrase?: string;
      dropdown?: unknown;
      focus?: boolean;
    },
  ): Promise<boolean> {
    try {
      // `quiet`, because an unknown view here is not an error the user made:
      // it means the space redefined this picker in Space Lua that hasn't
      // been indexed yet, and the caller may have a fallback of its own.
      return (await openNavigatorView(name, { ...opts, quiet: true })) === true;
    } catch (e: any) {
      console.warn("Could not open navigator view", name, e);
      return false;
    }
  }

  async startPageNavigate(
    mode: "page" | "library" | "document" | "all",
  ): Promise<void> {
    await this.openNavigatorView("std.pages", {
      segment: pickerSegment(mode),
    });
  }

  queryLuaObjects<T>(
    tag: string,
    query: LuaCollectionQuery,
    scopedVariables?: Record<string, any>,
  ): Promise<T[]> {
    return this.objectIndex.queryLuaObjects(
      this.clientSystem.spaceLuaEnv.env,
      tag,
      query,
      scopedVariables,
    );
  }

  /**
   * In headless mode, expose Lua eval functions on globalThis for CDP access
   * and signal readiness once the full index is complete.
   */
  private initHeadlessRuntime() {
    globalThis.sbRuntime.awaitRender = (timeoutMs: number) =>
      awaitRenderSettled({
        ready: this.indexedRenderReady,
        isBusy: () => !!this.editorView.dom.querySelector(renderBusySelector),
        timeoutMs,
      });
    if (!globalThis.sbRuntime.headless) {
      return;
    }
    console.log("[RuntimeAPI] Headless mode, exposing eval functions");
    const spaceLuaEnv = this.clientSystem.spaceLuaEnv;

    // A browser runtime serves one person, so a call's globals stay in their
    // space env, as from their editor.
    const shared = { isolateGlobals: false };
    globalThis.sbRuntime.evalLua = (expr: string) =>
      evalRuntimeLuaExpression(expr, spaceLuaEnv.env, shared);
    globalThis.sbRuntime.evalLuaScript = (code: string) =>
      evalRuntimeLua(code, spaceLuaEnv.env, shared);

    // Signal readiness once the editor renders from a complete index, so
    // Runtime API calls see complete data and tests don't type into the
    // editor mid-rebuild.
    void this.indexedRenderReady.then(() => {
      console.log(
        "[RuntimeAPI] Ready (eval functions exposed + widgets ready)",
      );
      globalThis.sbRuntime.ready = true;
    });
  }

  async updatePageListCache() {
    const loaded = await this.loadPageList();
    if (!loaded) return;
    this.applyPageList(loaded);
    this.refreshFileList();
  }

  private async loadPageList(): Promise<
    { allPages: PageMeta[]; indexAvailable: boolean } | undefined
  > {
    console.debug("Updating page list cache");
    // Use the looser `isIndexAvailable` check: stale-but-present index
    // entries are still queryable, so we can take the index branch.
    const indexAvailable = await this.objectIndex.isIndexAvailable();

    let allPages: PageMeta[] = [];

    if (indexAvailable) {
      console.debug(
        "Initial index complete, loading full page list via index.",
      );
      allPages = await timedSpan("page-list-query", () =>
        this.queryLuaObjects<PageMeta>("page", {}),
      );
      await timedSpan("page-list-augment", () =>
        this.pageMetaAugmenter.augmentObjectArray(allPages, "ref"),
      );
      const aspiringPageNames = await timedSpan("aspiring-page-query", () =>
        this.queryLuaObjects<string>("aspiring-page", {
          select: parseExpressionString("name"),
          distinct: true,
        }),
      );
      allPages.push(
        ...aspiringPageNames.map(
          (name): PageMeta => ({
            ref: name,
            tag: "page",
            _isAspiring: true,
            name: name,
            created: "", // Aspiring pages don't have timestamps yet
            lastModified: "", // Aspiring pages don't have timestamps yet
            perm: "rw",
          }),
        ),
      );
    } else {
      console.debug(
        "Initial sync not complete or index plug not loaded. Fetching page list directly using space.fetchPageList().",
      );
      try {
        allPages = await this.space.fetchPageList();
      } catch (e) {
        console.error("Failed to list pages directly from space:", e);
        this.ui.flashNotification(
          "Could not fetch page list directly.",
          "error",
        );
        return;
      }
      // An index-backed list landed while this listing was in flight
      if (this.pageListSource === "index") return;
    }
    return { allPages, indexAvailable };
  }

  private applyPageList({
    allPages,
    indexAvailable,
  }: {
    allPages: PageMeta[];
    indexAvailable: boolean;
  }) {
    // Widgets render from either source; `adoptIndexedPageList` replaces a
    // listing once the index completes. Set before the view dispatch below:
    // widgets shouldn't wait for the page-list reducer + UI re-render.
    if (this.pageListSource === "none") recordMark("sb:page-list-loaded");
    this.pageListSource = indexAvailable ? "index" : "listing";
    this.maybeDispatchWidgetsReady();

    this.ui.viewDispatch({
      type: "update-page-list",
      allPages: allPages,
    });
    this.refreshDecorations();
  }

  private refreshFileList() {
    void this.space.spacePrimitives.fetchFileList().catch((error) => {
      this.reportError(error, "refreshing the file list");
    });
  }

  private scheduleLegacyKvIndexCleanup(): void {
    let started = false;
    const runCleanup = () => {
      if (started) return;
      started = true;
      void purgeLegacyKvIndexOnce(this.ds).catch((err) => {
        console.warn("[index] Failed to purge legacy KV index:", err);
      });
    };
    const onReady = async () => {
      if (await this.objectIndex.hasFullIndexCompleted()) {
        this.eventHook.removeLocalListener("index:ready", onReady);
        runCleanup();
      }
    };
    this.eventHook.addLocalListener("index:ready", onReady);
    void this.objectIndex.hasFullIndexCompleted().then((done) => {
      if (done) {
        this.eventHook.removeLocalListener("index:ready", onReady);
        runCleanup();
      }
    });
  }

  /**
   * Dispatches `editor:reloadState` once the initial index is found complete
   * without this window having heard of it, then stops.
   */
  private async pollForIndexCompletion() {
    while (!this.fullIndexCompleted) {
      await sleep(2000);
      if (this.fullIndexCompleted) return;
      if (await this.objectIndex.hasFullIndexCompleted()) {
        await this.eventHook.dispatchEvent("editor:reloadState");
        return;
      }
    }
  }

  /**
   * Swaps a page list fetched before the index existed for the index-backed
   * one, before the editor rebuild that follows the initial index, so the
   * rebuilt widgets get page decorations.
   */
  async adoptIndexedPageList(): Promise<void> {
    if (this.pageListSource === "index") return;
    try {
      await this.updatePageListCache();
    } catch (e) {
      console.error("Could not load the indexed page list", e);
    }
  }

  /**
   * If we just transitioned from "loading" to "ready" for widget
   * rendering, rebuild the editor so the loading placeholders get replaced
   * with real widgets. Doesn't wait for the index: see `widgetRenderMode`.
   * Fires at most once per session.
   */
  public maybeDispatchWidgetsReady() {
    if (this.widgetReadyDispatched) return;
    if (
      this.systemReady &&
      this.clientSystem.scriptsLoaded &&
      this.pageListSource !== "none"
    ) {
      this.widgetReadyDispatched = true;
      // Tables and other rendered blocks drew before scripts were in
      this.rebuildEditorState({ rerenderWidgets: true });
      this.resolveWidgetsReady();
      this.settleIndexedRender();
      recordMark("sb:widgets-ready");
      const marks = performance
        .getEntriesByType("mark")
        .filter((m) => m.name.startsWith("sb:"));
      console.log(
        "[Boot]",
        marks
          .map((m) => `${m.name.slice(3)}=${Math.round(m.startTime)}ms`)
          .join(" "),
      );
      const spans = performance
        .getEntriesByType("measure")
        .filter(
          (m) =>
            m.name.startsWith("sb:") &&
            !m.name.startsWith("sb:lua-script:") &&
            !m.name.startsWith("sb:widget:"),
        );
      console.debug(
        "[Boot spans]",
        spans
          .map((m) => `${m.name.slice(3)}=${Math.round(m.duration)}ms`)
          .join(" "),
      );
      const idbStats = (globalThis as any).sbIdbStats;
      if (idbStats) {
        console.debug("[Boot idb]", JSON.stringify(idbStats));
      }
    }
  }

  /**
   * The command palette's data, as data: everything a navigator source needs
   * to draw and order the palette, with the two things no query can reach
   * (`lastRun`, and the AST context the cursor is in) already applied.
   */
  async listPaletteCommands(): Promise<PaletteCommand[]> {
    // Built fresh rather than read off `viewState`: that map is only as
    // current as the last `commandsUpdated` the UI happened to receive, and
    // Space Lua's commands register after it. The hook is the authority.
    const commands = this.clientSystem.commandHook.buildAllCommands();
    await this.commandAugmenter.augmentObjectMap(commands);
    const out: PaletteCommand[] = [];
    for (const def of this.getCommandsByContext(
      commands,
      this.getContext(),
    ).values()) {
      if (def.hide) continue;
      out.push({
        name: def.name,
        priority: Number(def.priority) || 0,
        lastRun: def.lastRun,
        // Prettified here rather than in the source: which shortcut applies
        // (and how it is written) is a property of this client's platform --
        // as is having a keyboard at all. A touch client gets no hint, so the
        // palette spends that width on the command's name instead.
        hint: isMobileDevice() ? undefined : keyboardHint(def),
        icon: typeof def.icon === "string" ? def.icon : undefined,
      });
    }
    return out;
  }

  async startCommandPalette(): Promise<void> {
    await this.openNavigatorView("std.commands");
  }

  /**
   * Saves when a command was last run to the datastore for command palette ordering
   */
  async registerCommandRun(name: string) {
    await this.commandAugmenter.setAugmentation(name, {
      lastRun: Date.now(),
    });
  }

  async loadPlugs() {
    await this.clientSystem.reloadPlugsFromSpace(this.space);
    await this.dispatchAppEvent("plugs:loaded");
  }

  reconfigureLanguage() {
    this.contentManager.reconfigureLanguage();
  }

  /**
   * Resolves `indexedRenderReady` if the editor's last rebuild drew widgets
   * from an index-backed page list. Called after the two rebuilds that can be
   * the first such: the widget-ready one, and the one after the index.
   */
  public settleIndexedRender() {
    if (this.widgetReadyDispatched && this.pageListSource === "index") {
      this.resolveIndexedRenderReady();
    }
  }

  private decorationRefreshQueued = false;

  /**
   * Rebuild the editor's decorations after state they read outside the page
   * changed (the page list, known files). Typing only rebuilds the blocks it
   * touches, so it no longer refreshes them in passing.
   */
  refreshDecorations() {
    if (this.decorationRefreshQueued) return;
    this.decorationRefreshQueued = true;
    setTimeout(() => {
      this.decorationRefreshQueued = false;
      this.editorView?.dispatch({});
    });
  }

  /**
   * Rebuild the editor's extensions from the current configuration. With
   * `rerenderWidgets`, widgets also render again in place, for when what they
   * show may have changed (scripts, config or the index loaded).
   */
  rebuildEditorState(opts?: { rerenderWidgets?: boolean }) {
    this.contentManager.rebuildEditorState();
    if (opts?.rerenderWidgets) {
      broadcastReload();
      void reloadAllWidgets();
    }
  }

  async completeWithEvent(
    context: CompletionContext,
    eventName: AppEvent,
  ): Promise<CompletionResult | SlashCompletions | null> {
    const editorState = context.state;
    const selection = editorState.selection.main;
    const line = editorState.doc.lineAt(selection.from);
    const linePrefix = line.text.slice(0, selection.from - line.from);

    const sTree = syntaxTree(editorState);
    const currentNode = sTree.resolveInner(editorState.selection.main.from);

    const parentNodes: string[] = this.extractParentNodes(
      editorState,
      currentNode,
    );

    const results = await this.dispatchAppEvent(eventName, {
      pageName: this.currentName(),
      linePrefix,
      pos: selection.from,
      parentNodes,
    } as CompleteEvent);

    let currentResult: CompletionResult | null = null;
    for (const result of results) {
      if (!result) {
        continue;
      }
      if (currentResult) {
        if (currentResult.from !== result.from) {
          console.error(
            "Got completion results from multiple sources with different `from` locators, cannot deal with that",
          );
          console.error(
            "Previously had",
            currentResult,
            "now also got",
            result,
          );
          return null;
        } else {
          currentResult = {
            from: result.from,
            options: [...currentResult.options, ...result.options],
          };
        }
      } else {
        currentResult = result;
      }
    }
    if (!currentResult) {
      return null;
    }
    return {
      ...currentResult,
      options: currentResult.options.map(withCompletionInfo),
    };
  }

  /**
   * Whether this user may write `path`, from what the client already knows:
   * the whole space's mode and the read-only folders of the last listing.
   * Those are refreshed at boot, on a resync or reconnect, and by
   * `refreshWriteAccess`; until the boot refresh lands, the answer is writable.
   * `folder` names the read-only folder that is the reason, when one is (not
   * for a whole read-only space). A file's own `perm` isn't consulted here;
   * writes check it as they go.
   */
  writeAccess(path: string): WriteAccess {
    if (this.bootConfig.readOnly) {
      return { writable: false };
    }
    const folder = this.checkedSpacePrimitives.readOnlyFolderFor(path);
    if (folder === undefined) {
      return { writable: true };
    }
    return folder === "" ? { writable: false } : { writable: false, folder };
  }

  /**
   * Brings `writeAccess` up to date with the server's read-only folders. A
   * tool that gates on `writeAccess` calls this when it opens. Never rejects:
   * resolves to whether `writeAccess` now knows the folders (not after a
   * failed listing, or from a service worker that hasn't synced yet).
   */
  async refreshWriteAccess(): Promise<boolean> {
    if (this.bootConfig.readOnly) {
      return true;
    }
    try {
      return await this.checkedSpacePrimitives.refreshReadOnlyFolders();
    } catch (e: any) {
      console.warn("Could not refresh read-only folders", e.message);
      return false;
    }
  }

  /**
   * Resolves once boot has listed the read-only folders, to whether
   * `writeAccess` knew them then. Until boot gets there, `writeAccess`
   * answers writable for every path.
   */
  writeAccessKnown(): Promise<boolean> {
    return this.bootWriteAccess.promise;
  }

  isReadOnlyMode(): boolean {
    return this.bootConfig.readOnly || this.currentPageMeta()?.perm === "ro";
  }

  public extractParentNodes(editorState: EditorState, currentNode: SyntaxNode) {
    const parentNodes: string[] = [];
    if (currentNode) {
      let node: SyntaxNode | null = currentNode;
      do {
        if (["FencedCode", "FrontMatter"].includes(node.name)) {
          const body = editorState.sliceDoc(node.from + 3, node.to - 3);
          parentNodes.push(`${node.name}:${body}`);
        } else if (node.name === "LuaDirective") {
          const body = editorState.sliceDoc(node.from + 2, node.to - 1);
          parentNodes.push(`${node.name}:${body}`);
        } else {
          parentNodes.push(node.name);
        }
        node = node.parent;
      } while (node);
    }
    return parentNodes;
  }

  editorComplete(context: CompletionContext): Promise<CompletionResult | null> {
    return this.completeWithEvent(
      context,
      "editor:complete",
    ) as Promise<CompletionResult | null>;
  }

  reloadEditor() {
    return this.contentManager.reloadEditor();
  }

  focus() {
    const viewState = this.ui.viewState;
    if (
      [
        viewState.showFilterBox,
        viewState.showConfirm,
        viewState.showPrompt,
      ].some(Boolean) ||
      // A palette, picker or modal dialog (such as a share capture) opened
      // while the client was still loading keeps
      // its focus: the load's own focus call comes after it.
      isModalOpen() ||
      document.querySelector('.sb-anchored-menu, [aria-modal="true"]')
    ) {
      return;
    }

    if (this.contentManager.isDocumentEditor()) {
      this.contentManager.documentEditor.focus();
    } else {
      this.editorView.focus();
    }
  }

  getIndexRef(): Ref {
    return parseToRef(this.bootConfig.indexPage) || { path: "index.md" };
  }

  /**
   * Navigates the client to a particular ref (ingoring previous state)
   */
  navigate(ref: Ref | null, replaceState = false, newWindow = false) {
    return this._navigate(ref, replaceState, newWindow, false);
  }

  /**
   * Opens a particular ref in the client restoring previous state if available
   */
  open(ref: Ref | null, replaceState = false, newWindow = false) {
    return this._navigate(ref, replaceState, newWindow, true);
  }

  private async _navigate(
    ref: Ref | null,
    replaceState = false,
    newWindow = false,
    restore = false,
  ) {
    ref ??= this.getIndexRef();

    // Resolve $-anchor refs into a concrete page + position. The page
    // navigator only knows about position/header/linecolumn details, so
    // we have to translate here.
    if (ref.details?.type === "anchor") {
      const anchorName = ref.details.name;
      const pageFilter = ref.path
        ? ref.path.endsWith(".md")
          ? ref.path.slice(0, -3)
          : ref.path
        : undefined;
      const result: ResolveAnchorResult = await this.clientSystem.localSyscall(
        "index.resolveAnchor",
        [anchorName, pageFilter],
      );
      if (!result.ok) {
        if (result.reason === "missing") {
          this.ui.flashNotification(
            `Anchor not found: $${anchorName}`,
            "error",
          );
        } else {
          const pages = result.hits.map((h) => h.page).join(", ");
          this.ui.flashNotification(
            `Duplicate anchor $${anchorName} on pages: ${pages}`,
            "error",
          );
        }
        return;
      }
      ref = {
        ...ref,
        path: `${result.page}.md`,
        details: { type: "position", pos: result.range[0] },
      };
    }

    if (newWindow) {
      console.log(
        "Navigating to new page in new window",
        `${document.baseURI}${encodePageURI(encodeRef(ref))}`,
      );
      const win = globalThis.open(
        `${document.baseURI}${encodePageURI(encodeRef(ref))}`,
        "_blank",
      );
      if (win) {
        win.focus();
      }
      return;
    }

    await this.pageNavigator!.navigate(ref, replaceState, restore);
    this.focus();
  }

  openUrl(url: string, existingWindow = false) {
    if (!isSafeUrl(url, true)) return;
    if (!existingWindow) {
      const win = globalThis.open(url, "_blank");
      if (win) {
        win.focus();
      }
    } else {
      location.href = url;
    }
  }

  /**
   * Fetches `/.tooling` and makes it the current payload. When fetching fails
   * the current payload stays, which is none if there never was one.
   */
  async fetchTooling(): Promise<Tooling | undefined> {
    try {
      this.toolingPayload = await fetchTooling(
        globalThis.fetch.bind(globalThis),
      );
    } catch (e) {
      console.error("Could not fetch Library pages:", e);
    }
    return this.toolingPayload;
  }

  /**
   * Waits for the config: before it, the cached fonts are a better guess
   * than the defaults. Library fonts are only known from tooling; without
   * it, keeps the cached fonts rather than replacing them by a fallback.
   */
  private applySpaceFonts(): void {
    if (!this.configLoaded) return;
    try {
      applyFonts(this.config.get("fonts", {}), {
        indexReady: this.tooling !== undefined,
        themeFonts: this.spaceTheme.active?.fonts,
        // A previewed theme's suggested fonts must not be the next boot's
        cache: !this.spaceTheme.previewing,
      });
    } catch (e) {
      // A broken font entry must not stop styles or the editor from loading.
      console.error("Could not apply fonts", e);
    }
    for (const fn of this.fontsAppliedListeners) fn();
  }

  private fontsAppliedListeners = new Set<() => void>();

  /**
   * Calls `fn` after the configured fonts were applied (again), e.g. after a
   * reload of the config; returns an unsubscribe function. A font preview
   * re-applies itself on top.
   */
  onFontsApplied(fn: () => void): () => void {
    this.fontsAppliedListeners.add(fn);
    return () => this.fontsAppliedListeners.delete(fn);
  }

  private applySpaceTheme(): Promise<void> {
    return this.spaceTheme.apply().then(
      () => {},
      (e) => console.error("Could not apply theme", e),
    );
  }

  /** The editor's light or dark look (CodeMirror's `darkTheme` facet) follows the theme. */
  private setEditorScheme(dark: boolean): void {
    const { editorView, themeCompartment } = this;
    if (
      editorView &&
      themeCompartment?.get(editorView.state) !== undefined &&
      editorView.state.facet(EditorView.darkTheme) !== dark
    ) {
      editorView.dispatch({
        effects: themeCompartment.reconfigure(EditorView.theme({}, { dark })),
      });
    }
  }

  /**
   * Applies fonts, the theme and the current tooling's styles; scripts have
   * run, so the config is final. The theme goes first: the styles' record
   * reads its sheets.
   */
  async loadCustomStyles(): Promise<void> {
    this.configLoaded = true;
    this.applySpaceFonts();
    await this.applySpaceTheme();
    this.spaceStyles.load();
  }

  /** Fetches `/.tooling` again and applies its styles. */
  async reloadCustomStyles(): Promise<void> {
    await this.fetchTooling();
    await this.loadCustomStyles();
  }

  async runCommandByName(name: string, args?: any[]) {
    // `viewState.commands` is only as current as the last `commandsUpdated`
    // the UI received; the hook is the authority, and Space Lua's commands in
    // particular register after that snapshot is taken.
    const cmd =
      this.ui.viewState.commands.get(name) ??
      this.clientSystem.commandHook.buildAllCommands().get(name);
    if (!cmd) {
      throw new Error(`Command ${name} not found`);
    }
    // Still inside the tap that ran it, if any: iOS raises the keyboard only then
    if (cmd.opensInput) primeSoftKeyboard();
    return args ? await cmd.run!(args) : await cmd.run!();
  }

  getCommandsByContext(
    allCommands: Map<string, Command>,
    context?: string,
  ): Map<string, Command> {
    const currentEditor = client.contentManager.documentEditor?.name;
    const readOnly = this.isReadOnlyMode();
    const commands = new Map(allCommands);
    for (const [k, v] of allCommands.entries()) {
      if (v.contexts && (!context || !v.contexts.includes(context))) {
        commands.delete(k);
      }

      const requiredEditor = v.requireEditor;
      if (!isValidEditor(currentEditor, requiredEditor)) {
        commands.delete(k);
      }

      // Hide write-mode commands when the current page (or space) is read-only.
      // CommandHook only filters on the space-wide read-only flag, so per-page
      // read-only pages would otherwise still expose "rw" commands here.
      if (readOnly && v.requireMode === "rw") {
        commands.delete(k);
      }
    }

    return commands;
  }

  getContext(): string | undefined {
    const state = this.editorView.state;
    const selection = state.selection.main;
    if (selection.empty) {
      return syntaxTree(state).resolveInner(selection.from).type.name;
    }
    return;
  }

  async handleServiceWorkerMessage(message: ServiceWorkerSourceMessage) {
    const notification = syncMessageNotification(message);
    if (notification) {
      // One conflict can surface through more than one reconcile site (the
      // background sync cycle and the save path), each broadcasting its own
      // report — show the identical flash once, not per site.
      const now = Date.now();
      const lastShown = this.recentSyncFlashes.get(notification.text);
      if (lastShown === undefined || now - lastShown > SYNC_FLASH_DEDUP_MS) {
        this.recentSyncFlashes.set(notification.text, now);
        this.ui.flashNotification(notification.text, notification.style);
      }
    }
    if (SYNC_PROGRESS_MESSAGES.has(message.type)) {
      this.lastSyncProgressAt = Date.now();
    }
    switch (message.type) {
      case "file-synced": {
        if (!this.fullSyncCompleted) {
          this.syncedPaths.add(message.path);
        }
        break;
      }
      case "space-sync-complete": {
        const isFirstSync = !this.fullSyncCompleted;
        this.fullSyncCompleted = true;
        // fullSyncCompleted supersedes per-path tracking
        this.syncedPaths.clear();
        // The sync knows the server's read-only folders now (an unsynced
        // service worker doesn't), and a rule may have changed since
        void this.refreshWriteAccess();
        // Only trigger a version-bump reindex once we've also confirmed the
        // server is on the same publicVersion as this client — otherwise the
        // reindex could run against stale plug code that's about to be
        // replaced by the in-progress upgrade.
        if (this.versionsInSync) {
          void this.objectIndex.ensureFullIndex(this.space);
        }

        if (!isFirstSync && message.operations > 0) {
          // What the sync changed locally (a permission included) shows in
          // this tab without waiting for the next poll
          void this.eventedSpacePrimitives.fetchFileListWhenIdle();
        }
        if (isFirstSync && message.operations > 0) {
          // First sync pulled new content — reload the current page
          // (it may have been empty because the file didn't exist locally yet)
          void this.reloadEditor();
          // Scripts and styles are already complete: until the first sync,
          // the service worker passes `/.tooling` through to the server
          void this.clientSystem.refreshAfterIndex();
        }
        break;
      }
      case "online-status": {
        this.ui.viewDispatch({
          type: "online-status-change",
          isOnline: message.isOnline,
        });
        break;
      }
      case "auth-error": {
        if (logoutInProgress()) break;
        alert(message.message);
        if (
          !message.actionOrRedirectHeader ||
          message.actionOrRedirectHeader === "reload"
        ) {
          location.reload();
        } else {
          location.href = message.actionOrRedirectHeader;
        }
        break;
      }
      case "server-version": {
        if (message.serverVersion === publicVersion) {
          const wasInSync = this.versionsInSync;
          this.versionsInSync = true;
          // If sync already completed before we learned versions were aligned,
          // kick off the deferred reindex check now.
          if (!wasInSync && this.fullSyncCompleted) {
            void this.objectIndex.ensureFullIndex(this.space);
          }
        } else if (!this.versionMismatchNotified) {
          this.versionMismatchNotified = true;
          // Only offer the reload once the new worker serves the new bundle,
          // so a single reload is enough
          void newServiceWorkerReady().then(() =>
            this.ui.flashNotification(
              "A new version of SilverBullet client is available. Reload to update.",
              "warning",
              {
                timeout: 0,
                actions: [{ name: "Reload", run: () => location.reload() }],
              },
            ),
          );
        }
        break;
      }
    }

    await this.eventHook.dispatchEvent(
      `service-worker:${message.type}`,
      message,
    );
  }

  private async initNavigator() {
    this.pageNavigator = new PathPageNavigator(this);

    this.pageNavigator.subscribe(async (locationState) => {
      console.debug(`Now navigating to ${encodeRef(locationState)}`);

      if (isMarkdownPath(locationState.path)) {
        await this.contentManager.loadPage(locationState);
      } else {
        await this.contentManager.loadDocumentEditor(locationState);
      }

      // Persist this page as the last opened page, we'll use this for cold start PWA loads
      await this.ds.set(["client", "lastOpenedPath"], locationState.path);
    });

    let ref = this.onLoadRef;

    if (ref.details?.type === "header" && ref.details.header === "boot") {
      const path = (await this.ds.get(["client", "lastOpenedPath"])) as Path;

      if (path) {
        console.log("Navigating to last opened page", getNameFromPath(path));
        ref = { path };
      } else {
        // Strip the #boot detail — it's not a real header
        delete ref.details;
      }
    }

    await this.navigate(ref, true);

    console.debug("Focusing editor");
    this.focus();
  }

  async wipeClient() {
    console.log("Wiping IndexedDB databses not connected to this space...");
    const dbName = (this.ds.kv as any).dbName;
    const suffix = dbName.replace("sb_data", "");
    if (indexedDB.databases) {
      const allDbs = await indexedDB.databases();
      for (const db of allDbs) {
        if (!db.name?.endsWith(suffix)) {
          console.log("Deleting database", db.name);
          indexedDB.deleteDatabase(db.name!);
        }
      }
    }
    if (navigator.serviceWorker?.controller) {
      await new Promise<void>((resolve) => {
        navigator.serviceWorker.addEventListener("message", async (e: any) => {
          const message: ServiceWorkerSourceMessage = e.data;
          if (message.type === "dataWiped") {
            console.log(
              "Got data wipe confirm, uninstalling service worker now",
            );
            const registrations =
              await navigator.serviceWorker.getRegistrations();
            for (const registration of registrations) {
              await registration.unregister();
            }
            console.log("Unregistered all service workers");
            resolve();
          }
        });
        navigator.serviceWorker?.getRegistration().then((registration) => {
          console.log(
            "Sending data wipe request to service worker",
            registration,
          );
          registration?.active?.postMessage({
            type: "wipe-data",
          } as ServiceWorkerTargetMessage);
        });
      });
    } else {
      console.info(
        "Service workers not enabled (no HTTPS?), so not unregistering.",
      );
    }
    console.log("Stopping all systems");
    this.space.unwatch();
    this.realtimeEvents?.stop();

    console.log("Clearing data store");
    await this.objectIndex?.clearIndex();
    await this.ds.kv.clear();
    console.log("Clearing complete.");
  }

  public async postServiceWorkerMessage(message: ServiceWorkerTargetMessage) {
    const registration = await navigator.serviceWorker?.getRegistration();
    if (!registration?.active) {
      // This causes too much noise
      // console.warn("No active service worker, skipping message:", message.type);
      return;
    }
    registration.active.postMessage(message);
  }

  /**
   * Who made revision `lastModified` of `path`, per the realtime stream. A
   * change can be noticed (by polling, or another fetch) before its event
   * arrives; while the stream is up, wait briefly for it rather than show
   * the change unattributed.
   */
  private originOf(
    path: string,
    lastModified: number,
  ): Promise<RealtimeFsEventOrigin | undefined> {
    const entry = this.realtimeOrigins.get(path);
    if (entry?.lastModified === lastModified) {
      this.realtimeOrigins.delete(path);
      return Promise.resolve(
        Date.now() - entry.time < REALTIME_ORIGIN_TTL_MS
          ? entry.origin
          : undefined,
      );
    }
    if (Date.now() >= this.realtimeHealthyUntil) {
      return Promise.resolve(undefined);
    }
    this.originWaiters.get(path)?.resolve(undefined);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.originWaiters.get(path)?.resolve === settle) {
          this.originWaiters.delete(path);
        }
        resolve(undefined);
      }, REALTIME_ORIGIN_WAIT_MS);
      const settle = (origin: RealtimeFsEventOrigin | undefined) => {
        clearTimeout(timer);
        resolve(origin);
      };
      this.originWaiters.set(path, { lastModified, resolve: settle });
    });
  }

  /**
   * Who most recently changed `path` according to the realtime stream, as a
   * presence label, for changes that reach the editor some other way than
   * the file:changed listener (e.g. merged in by our own save).
   */
  public recentOriginLabel(path: string): string {
    const entry = this.realtimeOrigins.get(path);
    return originLabel(
      entry &&
        entry.origin.clientId !== this.clientId &&
        Date.now() - entry.time < REALTIME_ORIGIN_TTL_MS
        ? entry.origin
        : undefined,
    );
  }

  public canDeferExternalUpdate(): boolean {
    return !!globalThis.navigator?.serviceWorker?.controller;
  }

  /**
   * Tells the sync engine that the page about to be written descends from
   * `baseText` rather than from whatever the local replica holds now (see
   * SyncEngine.declareDivergentBase for what it does with that).
   */
  public async declareDivergentBase(
    path: string,
    baseText: string,
  ): Promise<void> {
    const worker = (
      await globalThis.navigator?.serviceWorker?.getRegistration()
    )?.active;
    if (!worker) {
      return;
    }
    const channel = new MessageChannel();
    const acknowledged = new Promise<boolean>((resolve) => {
      const settle = (delivered: boolean) => {
        clearTimeout(timer);
        channel.port1.close();
        resolve(delivered);
      };
      const timer = setTimeout(
        () => settle(false),
        declareDivergentBaseTimeout,
      );
      channel.port1.onmessage = () => settle(true);
      worker.postMessage(
        {
          type: "declare-divergent-base",
          path,
          baseText,
        } as ServiceWorkerTargetMessage,
        [channel.port2],
      );
    });
    if (!(await acknowledged)) {
      console.warn(
        "Service worker did not acknowledge divergent base, saving anyway:",
        path,
      );
    }
  }
}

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

export type PrestartedIndex = Promise<{
  dbName: string;
  ephemeral: boolean;
  transport: LocalWasmTransport;
}>;

/**
 * Starts loading the (unencrypted) Wasm index as soon as the boot config is
 * known, while boot still waits on the network for tooling and runs the
 * config scripts: on a warm reload that is the whole index init, off the
 * critical path. `Client.init` takes it over, and reports a failure.
 */
export function prestartIndex(bootConfig: BootConfig): PrestartedIndex {
  const ephemeral = !!bootConfig.ephemeralStorage;
  return deriveDbName(
    "index",
    bootConfig.spaceFolderPath,
    document.baseURI.replace(/\/$/, ""),
  ).then((dbName) => {
    const transport = new LocalWasmTransport(
      ephemeral ? new InMemoryPayloadStore(dbName) : new IndexedDBStore(dbName),
    );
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

export async function resetLegacyKvIndexCleanup(ds: DataStore): Promise<void> {
  if (await ds.get(legacyIndexCleanedKey)) {
    await ds.delete(legacyIndexCleanedKey);
  }
}

export async function purgeLegacyKvIndexOnce(ds: DataStore): Promise<boolean> {
  if (await ds.get(legacyIndexCleanedKey)) {
    return false;
  }
  const keys: KvKey[] = [["$indexVersion"], ["$reindexInProgress"]];
  for (const prefix of [["idx"], ["ridx"]]) {
    for await (const { key } of ds.query({ prefix })) {
      keys.push(key);
    }
  }
  const deleteChunkSize = 500;
  for (let i = 0; i < keys.length; i += deleteChunkSize) {
    await ds.batchDelete(keys.slice(i, i + deleteChunkSize));
    await macrotaskYield();
  }
  await ds.set(legacyIndexCleanedKey, true);
  if (keys.length > 2) {
    console.log(
      `[index] Purged ${keys.length} legacy KV index keys from DataStore`,
    );
  }
  return true;
}
