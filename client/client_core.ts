import type { Client, PageListSource } from "./client.ts";
import type { ClientSystem } from "./client_system.ts";
import type { Config } from "./config.ts";
import type { ContentManager } from "./content_manager.ts";
import type { DataStoreMQ } from "./data/mq.datastore.ts";
import type { ObjectIndex } from "./data/object_index.ts";
import type { EventInterest } from "./event_interest.ts";
import type { EventHook } from "./plugos/hooks/event.ts";
import type { Space } from "./space.ts";
import type { EventedSpacePrimitives } from "./spaces/evented_space_primitives.ts";
import type { HttpSpacePrimitives } from "./spaces/http_space_primitives.ts";
import type { BootConfig } from "./types/ui.ts";

/**
 * What `ClientSystem` and the syscalls that work without an editor need from
 * their client. `Client` implements it; a headless runtime can too.
 */
export type ClientCore = Pick<
  Client,
  | "currentPath"
  | "currentName"
  | "currentPageMeta"
  | "allPages"
  | "dispatchAppEvent"
  | "dispatchAppEventWithSources"
  | "reportError"
  | "runCommandByName"
  | "listPaletteCommands"
  | "registerCommandRun"
  | "loadPlugs"
  | "loadCustomStyles"
  | "reloadCustomStyles"
  | "wipeClient"
  | "fetchTooling"
  | "adoptIndexedPageList"
  | "settleIndexedRender"
  | "writeAccess"
  | "writeAccessKnown"
> & {
  /** Like `document.baseURI`: the space's URL, with a trailing slash. */
  readonly baseUrl: string;
  bootConfig: BootConfig;
  readonly config: Config;
  space: Space;
  clientSystem: ClientSystem;
  eventHook: EventHook;
  eventInterest: EventInterest;
  objectIndex: ObjectIndex;
  mq: DataStoreMQ;
  httpSpacePrimitives: Pick<HttpSpacePrimitives, "url" | "authenticatedFetch">;
  eventedSpacePrimitives: Pick<
    EventedSpacePrimitives,
    "fetchFileListWhenIdle" | "getSnapshot" | "isSnapshotEmpty"
  >;
  contentManager: Pick<ContentManager, "saveOverDiskChanges">;
  pageListSource: PageListSource;
  fullIndexCompleted: boolean;
  fullSyncCompleted: boolean;
};

let currentBaseUrl: string | undefined;
let currentConfig: Config | undefined;

/** Sets the base URL that code without a client at hand reads (see `baseUrl`). */
export function setBaseUrl(url: string): void {
  currentBaseUrl = url;
}

/** Sets the config that code without a client at hand reads (see `clientConfig`). */
export function setClientConfig(config: Config): void {
  currentConfig = config;
}

/** The running client's `ClientCore.config`, for queries; none before one exists. */
export function clientConfig(): Config | undefined {
  return currentConfig;
}

/** The running client's `ClientCore.baseUrl`, before one exists `document.baseURI`. */
export function baseUrl(): string {
  if (currentBaseUrl !== undefined) return currentBaseUrl;
  return typeof document !== "undefined" ? document.baseURI : "";
}
