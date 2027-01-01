import { throttle } from "@silverbulletmd/silverbullet/lib/async";
import { isLoadablePlugPath } from "@silverbulletmd/silverbullet/lib/library_pages";
import { BasenameIndex } from "@silverbulletmd/silverbullet/lib/resolve_path";
import type { SilverBulletHooks } from "@silverbulletmd/silverbullet/type/manifest";
import { builtinPlugPaths } from "../plugs/builtin_plugs.ts";
import type { CaptureInvocationContext } from "./capture/invocation.ts";
import { type ClientCore, setBaseUrl, setClientConfig } from "./client_core.ts";
import { clientCompiledBundles } from "./compiled_bundles.ts";
import type { Config } from "./config.ts";
import type { DataStore } from "./data/datastore.ts";
import type { DataStoreMQ } from "./data/mq.datastore.ts";
import type { ObjectIndex } from "./data/object_index.ts";
import type { EventInterest } from "./event_interest.ts";
import { recordMark } from "./lib/perf.ts";
import { CodeWidgetHook } from "./plugos/hooks/code_widget.ts";
import { CommandHook } from "./plugos/hooks/command.ts";
import { DocumentEditorHook } from "./plugos/hooks/document_editor.ts";
import type { EventHook } from "./plugos/hooks/event.ts";
import { MQHook } from "./plugos/hooks/mq.ts";
import { PanelViewHook } from "./plugos/hooks/panel_view.ts";
import { PlugNamespaceHook } from "./plugos/hooks/plug_namespace.ts";
import type { SlashCommandHook } from "./plugos/hooks/slash_command.ts";
import { SyscallHook } from "./plugos/hooks/syscall.ts";
import { KVPrimitivesManifestCache } from "./plugos/manifest_cache.ts";
import { WorkerSandbox } from "./plugos/sandboxes/worker_sandbox.ts";
import assetSyscalls from "./plugos/syscalls/asset.ts";
import { captureSyscalls } from "./plugos/syscalls/capture.ts";
import { clientStoreSyscalls } from "./plugos/syscalls/clientStore.ts";
import { codeWidgetSyscalls } from "./plugos/syscalls/code_widget.ts";
import {
  configSyscalls,
  configWriteSyscalls,
} from "./plugos/syscalls/config.ts";
import {
  dataStoreReadSyscalls,
  dataStoreWriteSyscalls,
} from "./plugos/syscalls/datastore.ts";
import { eventSyscalls } from "./plugos/syscalls/event.ts";
import { sandboxFetchSyscalls } from "./plugos/syscalls/fetch.ts";
import { iconSyscalls } from "./plugos/syscalls/icon.ts";
import { indexSyscalls } from "./plugos/syscalls/index.ts";
import { jsonschemaSyscalls } from "./plugos/syscalls/jsonschema.ts";
import { languageSyscalls } from "./plugos/syscalls/language.ts";
import { markdownSyscalls } from "./plugos/syscalls/markdown.ts";
import { mqSyscalls } from "./plugos/syscalls/mq.ts";
import { netSyscalls } from "./plugos/syscalls/net.ts";
import { searchSyscalls } from "./plugos/syscalls/search.ts";
import { serviceRegistrySyscalls } from "./plugos/syscalls/service_registry.ts";
import { shellSyscalls } from "./plugos/syscalls/shell.ts";
import {
  spaceReadSyscalls,
  spaceWriteSyscalls,
} from "./plugos/syscalls/space.ts";
import { systemSyscalls } from "./plugos/syscalls/system.ts";
import { type SysCallMapping, System } from "./plugos/system.ts";
import { createServerSearch } from "./search/server_search.ts";
import { ServiceRegistry } from "./service_registry.ts";
import type { Space } from "./space.ts";
import {
  BUSY_LIMIT_COMMAND_MS,
  type LuaBudget,
  makeLuaBudget,
} from "./space_lua/budget.ts";
import {
  type BudgetNotifier,
  offerStopNotification,
} from "./space_lua/budget_ui.ts";
import { fileChangedEvent } from "./space_lua/dependencies.ts";
import { PageScopes, pageScopeChangedEvent } from "./space_lua/page_scope.ts";
import { unquarantine } from "./space_lua/quarantine.ts";
import type { ILuaFunction } from "./space_lua/runtime.ts";
import { setBoundaryBudgetFactory } from "./space_lua/runtime.ts";
import { luaSyscalls } from "./space_lua/syscalls.ts";
import { SCRIPTS_RELOADED } from "./navigator/refresh_triggers.ts";
import { SpaceLuaEnvironment } from "./space_lua.ts";
import type { Tooling } from "./tooling_fetch.ts";
import type { Command } from "./types/command.ts";

const mqTimeout = 10000;
const mqTimeoutRetry = 3;

/**
 * The editor's side of a `ClientSystem`, installed by `registerUiParts`. A
 * headless client has none.
 */
export type ClientSystemUi = {
  notifier: BudgetNotifier;
  /** Syscalls that need the editor or the browser, registered by `init`. */
  syscalls(): SysCallMapping[];
  /** Pages search leaves out. */
  hiddenPages(): Set<string>;
  scriptsLoading(): void;
  scriptsLoaded(): void;
  refreshAfterIndex(): Promise<void>;
};

/**
 * Handles the extension-related mechanisms of the client by wrapping a PlugOS System object as well as Space Lua environments
 */
/** Per-file change events, so a render that read a file re-runs on that file only. */
export function wirePerFileEvents(hook: EventHook): void {
  for (const event of ["file:changed", "file:deleted"]) {
    hook.addLocalListener(event, (path: string) =>
      hook.dispatchEvent(fileChangedEvent(path)),
    );
  }
}

/** Config keys `applyScriptDefinitions` reads. */
const definitionKeys = new Set(["commands", "slashCommands", "codeWidgets"]);

export class ClientSystem {
  system!: System<SilverBulletHooks>;
  commandHook!: CommandHook;
  slashCommandHook?: SlashCommandHook;
  namespaceHook!: PlugNamespaceHook;
  codeWidgetHook!: CodeWidgetHook;
  documentEditorHook!: DocumentEditorHook;
  mqHook!: MQHook;

  serviceRegistry!: ServiceRegistry;
  captureContext?: CaptureInvocationContext;

  spaceLuaEnv: SpaceLuaEnvironment;
  readonly pageScopes: PageScopes;
  readonly scriptCommands = new Map<string, Command>();
  readonly luaCodeWidgets = new Map<
    string,
    { language: string; render: ILuaFunction }
  >();
  scriptsLoaded: boolean = false;
  ui?: ClientSystemUi;
  private loadLuaScriptsInFlight: Promise<void> | undefined;

  readonly allKnownFiles = new BasenameIndex();

  get eventInterest(): EventInterest {
    return this.client.eventInterest;
  }
  public knownFilesLoaded: boolean = false;

  constructor(
    private client: ClientCore,
    protected mq: DataStoreMQ,
    public ds: DataStore,
    public eventHook: EventHook,
    private objectIndex: ObjectIndex,
    public readOnlyMode: boolean,
  ) {
    this.system = new System(undefined, {
      manifestCache: new KVPrimitivesManifestCache<SilverBulletHooks>(
        ds.kv,
        "manifest",
      ),
    });

    setBaseUrl(client.baseUrl);
    setClientConfig(client.config);
    const compiled = clientCompiledBundles(
      client.bootConfig,
      // A client without a DOM (ClientCore) has no localStorage
      typeof localStorage !== "undefined" &&
        !!localStorage.getItem("enableEncryption"),
      // The read-only folders are the last listing's (`Client.writeAccess`)
      (path) => !this.readOnlyMode && this.client.writeAccess(path).writable,
      () => this.client.writeAccessKnown(),
    );
    // Compiled scripts stored by earlier versions; a cheap prefix scan once
    // there are none left
    ds.batchDeletePrefix(["luaCompiledScripts"]).catch((e) =>
      console.warn("[Lua] Could not delete old compiled scripts:", e),
    );
    this.spaceLuaEnv = new SpaceLuaEnvironment(
      this.system,
      () => this.ui?.notifier,
      compiled.bundles,
      compiled.upload,
    );
    this.pageScopes = new PageScopes({
      readPageText: async (name) => {
        try {
          return (await this.client.space.readPage(name)).text;
        } catch {
          return null;
        }
      },
      spaceEnv: () => this.spaceLuaEnv.env,
      pageMeta: (name) =>
        this.client.objectIndex.getObjectByRef(name, "page", name),
      interest: this.eventInterest,
      // Scopes and widgets that read an invalidated page refresh on these
      onInvalidated: async (pages) => {
        await this.eventHook.dispatchEvent("pageScopes:changed", pages);
        for (const p of pages) {
          await this.eventHook.dispatchEvent(pageScopeChangedEvent(p));
        }
      },
    });
    this.serviceRegistry = new ServiceRegistry(this.eventHook, client.config);

    setInterval(() => {
      mq.requeueTimeouts(mqTimeout, mqTimeoutRetry, true).catch(console.error);
    }, mqTimeout / 2);

    this.system.addHook(this.eventHook);

    this.namespaceHook = new PlugNamespaceHook();
    this.system.addHook(this.namespaceHook);

    this.codeWidgetHook = new CodeWidgetHook();
    this.system.addHook(this.codeWidgetHook);

    this.documentEditorHook = new DocumentEditorHook();
    this.system.addHook(this.documentEditorHook);

    this.system.addHook(new PanelViewHook());

    this.commandHook = new CommandHook(
      this.readOnlyMode,
      this.scriptCommands,
      !!this.client.bootConfig.disableServiceWorker,
      !!this.client.bootConfig.accountManaged,
    );
    this.mqHook = new MQHook(this.system, this.mq, this.client.config);
    this.system.addHook(this.mqHook);

    this.system.addHook(new SyscallHook());

    // Scripts and styles don't come from the index, so a finished index only
    // needs the editor's index-backed parts redone.
    this.eventHook.addLocalListener("editor:reloadState", () =>
      this.afterIndexCompleted(),
    );
    this.watchScriptDefinitions(this.client.config);

    const onPageChanged = (page: string) => this.pageScopes.pageChanged(page);
    this.eventHook.addLocalListener("page:saved", (page: string) =>
      onPageChanged(page),
    );
    for (const event of ["file:changed", "file:deleted"]) {
      this.eventHook.addLocalListener(event, (path: string) => {
        if (path.endsWith(".md")) return onPageChanged(path.slice(0, -3));
      });
    }

    wirePerFileEvents(this.eventHook);

    setBoundaryBudgetFactory(() =>
      makeLuaBudget({
        busyLimitMs: BUSY_LIMIT_COMMAND_MS,
        onLimit: (b) => this.offerStopBoundary(b),
      }),
    );
  }

  private offerStopBoundary(budget: LuaBudget) {
    const notifier = this.ui?.notifier;
    if (!notifier) return;
    offerStopNotification(
      notifier,
      "A Lua script has been running for a while",
      budget,
    );
  }

  init() {
    // Init is called after the editor is initialized, so we can safely add the command hook
    this.system.addHook(this.commandHook);
    if (this.slashCommandHook) this.system.addHook(this.slashCommandHook);

    // Client code reusing plug-facing helpers (the navigator's built-in
    // views) reaches syscalls through plug-api's late-bound global.
    (globalThis as any).syscall = (name: string, ...args: any[]) =>
      this.system.localSyscall(name, args);

    const search = createServerSearch(this.client, {
      hiddenPages: () => this.ui?.hiddenPages() ?? new Set(),
    });
    this.system.registerSyscalls(
      [],
      eventSyscalls(this.eventHook, this.client),
      spaceReadSyscalls(this.client),
      systemSyscalls(this.client, this.readOnlyMode),
      markdownSyscalls(this.client),
      assetSyscalls(this.system),
      codeWidgetSyscalls(this.codeWidgetHook),
      languageSyscalls(),
      jsonschemaSyscalls(),
      indexSyscalls(this.objectIndex, this.client),
      luaSyscalls(
        this.system,
        () => this.spaceLuaEnv.env,
        async (page) => (await this.pageScopes.tryGet(page))?.env ?? null,
      ),
      mqSyscalls(this.mq),
      serviceRegistrySyscalls(this.serviceRegistry),
      captureSyscalls(() => this.captureContext, this.client),
      dataStoreReadSyscalls(this.ds, this),
      dataStoreWriteSyscalls(this.ds),
      clientStoreSyscalls(this.ds),
      configSyscalls(this.client.config),
      searchSyscalls(search),
      iconSyscalls(),
      ...(this.ui?.syscalls() ?? []),
    );
    // Plugs need the fetch permission; Space Lua has always had net.*
    this.system.registerSyscalls(["fetch"], netSyscalls(this.client));

    if (!this.readOnlyMode) {
      this.system.registerSyscalls([], spaceWriteSyscalls(this.client));
      this.system.registerSyscalls([], configWriteSyscalls());
      this.system.registerSyscalls(
        ["fetch"],
        sandboxFetchSyscalls(this.client),
      );

      this.system.registerSyscalls(["shell"], shellSyscalls(this.client));
    }
  }

  /** Runs `tooling`'s scripts; without it, fetches `/.tooling` first. */
  async loadLuaScripts(tooling?: Tooling): Promise<void> {
    if (this.loadLuaScriptsInFlight) {
      // A load already running may use older scripts than those passed in
      if (!tooling) return this.loadLuaScriptsInFlight;
      const next = () => this.loadLuaScripts(tooling);
      return this.loadLuaScriptsInFlight.then(next, next);
    }
    this.loadLuaScriptsInFlight = this.loadLuaScriptsImpl(tooling).finally(
      () => {
        this.loadLuaScriptsInFlight = undefined;
      },
    );
    return this.loadLuaScriptsInFlight;
  }

  /** Resolves once no script load is running. */
  async scriptsSettled(): Promise<void> {
    while (this.loadLuaScriptsInFlight) {
      await this.loadLuaScriptsInFlight.catch(() => {});
    }
  }

  /** Lifts quarantine from these scripts and loads them again. */
  async reEnableScripts(refs: string[]): Promise<void> {
    for (const ref of refs) unquarantine(ref);
    await this.loadLuaScripts();
  }

  private async loadLuaScriptsImpl(tooling?: Tooling) {
    if (this.client.bootConfig.disableSpaceLua) {
      console.info("Space Lua scripts are disabled, skipping loading scripts");
      return;
    }
    const scripts =
      (tooling ?? (await this.client.fetchTooling()))?.scripts ?? [];
    // Boot's views render after this load; a reload's are already on screen
    const reloading = this.scriptsLoaded;
    this.client.config.clear();
    this.ui?.scriptsLoading();
    try {
      await this.spaceLuaEnv.reload(scripts);
      // Only after a complete reload: a partial config would look like removed decorations
      this.objectIndex.reindexChangedTagDecorations().catch((e) => {
        console.error("Could not re-index pages for tag decorations:", e);
      });
      this.objectIndex.announceScriptsLoaded().catch((e) => {
        console.error("Error in an index:scriptsLoaded listener:", e);
      });
    } catch (e: any) {
      console.error("Error loading Lua script:", e.message);
    }

    this.applyScriptDefinitions();
    this.mqHook.throttledReloadQueues();

    this.scriptsLoaded = true;
    recordMark("sb:scripts-loaded");
    this.ui?.scriptsLoaded();
    if (reloading) {
      this.eventHook.dispatchEvent(SCRIPTS_RELOADED).catch((e) => {
        console.error(`Error in a ${SCRIPTS_RELOADED} listener:`, e);
      });
    }
  }

  /**
   * Definitions made after a load (from `index:ready` or any other listener,
   * a command, the console) go live without a reload, in one throttled
   * rebuild. A load in flight applies them itself when done.
   */
  private watchScriptDefinitions(config: Config) {
    const apply = throttle(() => {
      if (!this.loadLuaScriptsInFlight) this.applyScriptDefinitions();
    }, 200);
    config.onChange((path) => {
      if (definitionKeys.has(path[0])) apply();
    });
  }

  /**
   * Makes the commands, slash commands and code widgets scripts defined live,
   * including those defined after loading.
   */
  applyScriptDefinitions() {
    this.scriptCommands.clear();
    for (const [name, command] of Object.entries(
      this.client.config.get<Record<string, Command>>("commands", {}),
    )) {
      this.scriptCommands.set(name, command);
    }

    this.luaCodeWidgets.clear();
    for (const [language, def] of Object.entries(
      this.client.config.get<
        Record<string, { language: string; render: ILuaFunction }>
      >("codeWidgets", {}),
    )) {
      if (def && typeof (def as any).render?.call === "function") {
        this.luaCodeWidgets.set(language, def);
      }
    }

    this.commandHook.throttledBuildAllCommandsAndEmit();
    this.slashCommandHook?.throttledBuildAllCommands();
  }

  async loadPlugFromPath(path: string, lastModified: number) {
    if (!isLoadablePlugPath(path)) {
      throw new Error(`Plugs only load from under Library/, not ${path}`);
    }
    await this.system.loadPlug(WorkerSandbox.forPath(path), path, lastModified);
  }

  async reloadPlugsFromSpace(space: Space) {
    console.debug("(Re)loading plugs");
    await this.system.unloadAll();

    let allPlugs = await space.listPlugs();
    const skipped = allPlugs.filter(({ name }) => !isLoadablePlugPath(name));
    if (skipped.length > 0) {
      console.warn(
        "Not loading plugs outside Library/:",
        skipped.map(({ name }) => name),
      );
      allPlugs = allPlugs.filter(({ name }) => isLoadablePlugPath(name));
    }
    if (this.client.bootConfig.disablePlugs) {
      allPlugs = allPlugs.filter(({ name }) => builtinPlugPaths.includes(name));

      console.warn("Not loading custom plugs as `disablePlugs` has been set");
    }

    const failed: { name: string; lastModified: number }[] = [];
    await Promise.all(
      allPlugs.map((fileMeta) =>
        this.loadPlugFromPath(fileMeta.name, fileMeta.lastModified).catch(
          (e) => {
            console.error(
              `Could not load plug ${fileMeta.name} error: ${e.message}`,
            );
            failed.push({
              name: fileMeta.name,
              lastModified: fileMeta.lastModified,
            });
          },
        ),
      ),
    );
    if (failed.length > 0) {
      this.retryFailedPlugs(failed, 1);
    }
  }

  private retryFailedPlugs(
    plugs: { name: string; lastModified: number }[],
    attempt: number,
  ) {
    const delayMs = attempt * 10000;
    console.warn(
      `Retrying ${plugs.length} failed plug load(s) in ${delayMs}ms (attempt ${attempt}/3)`,
    );
    setTimeout(async () => {
      const stillFailing: { name: string; lastModified: number }[] = [];
      for (const plug of plugs) {
        try {
          await this.loadPlugFromPath(plug.name, plug.lastModified);
          console.log(`Plug ${plug.name} loaded on retry`);
        } catch (e: any) {
          console.error(
            `Retry failed for plug ${plug.name} error: ${e.message}`,
          );
          stillFailing.push(plug);
        }
      }
      if (stillFailing.length > 0 && attempt < 3) {
        this.retryFailedPlugs(stillFailing, attempt + 1);
      }
    }, delayMs);
  }

  localSyscall(name: string, args: any[]) {
    return this.system.localSyscall(name, args);
  }

  public async reloadState() {
    console.log(
      "Now loading space scripts, custom styles and rebuilding editor state",
    );
    await this.reloadTooling();
    await this.refreshAfterIndex();
  }

  /** Fetches `/.tooling` once, then loads its scripts and applies its styles. */
  public async reloadTooling() {
    const tooling = await this.client.fetchTooling();
    await this.loadLuaScripts(tooling);
    // Before the docks: opening a docked view can be slow or fail, and the
    // page shouldn't wait unstyled for it
    await this.client.loadCustomStyles();
  }

  /**
   * The one handler for the initial index completing, in this window or
   * (found by `Client.pollForIndexCompletion`) another. The page list is
   * adopted before the rebuild: a cold client's listing lacks page
   * decorations.
   */
  public async afterIndexCompleted() {
    this.client.fullIndexCompleted = true;
    this.pageScopes.clear();
    await this.client.adoptIndexedPageList();
    await this.refreshAfterIndex();
    this.client.settleIndexedRender();
  }

  /** What `reloadState` does once scripts and styles are loaded. */
  public async refreshAfterIndex() {
    await this.ui?.refreshAfterIndex();
  }
}
