import type { Path } from "@silverbulletmd/silverbullet/lib/ref";
import type {
  FilterOption,
  Notification,
  PanelMode,
} from "@silverbulletmd/silverbullet/type/client";

import type {
  DocumentMeta,
  PageMeta,
} from "@silverbulletmd/silverbullet/type/index";
import type {
  ChooseOptions,
  ChooseVersionOptions,
  PickManyOptions,
} from "../../plug-api/syscalls/editor.ts";
import type { DeviceCode } from "../auth/device_flow.ts";
import type { LogEntry as WorkerLogEntry } from "../lib/logger.ts";
import type { SyncStatus } from "../spaces/sync.ts";
import type { Command } from "./command.ts";

export type PanelSlot = "lhs" | "rhs" | "bhs" | "modal";

export type PanelConfig = {
  mode?: PanelMode;
  html?: HTMLElement | HTMLElement[] | string;
  script?: string;
};

export type AppViewState = {
  current?: {
    path: Path;
    meta: PageMeta | DocumentMeta;
  };

  allPages: PageMeta[];

  isLoading: boolean;
  isMobile: boolean;
  isStandalone: boolean;
  unsavedChanges: boolean;
  isOnline: boolean;

  progressPercentage?: number;
  progressType?: string;

  panels: { [key: string]: PanelConfig };
  commands: Map<string, Command>;
  notifications: Notification[];

  uiOptions: {
    vimMode: boolean;
    markdownSyntaxRendering: boolean;
    markupBar: boolean;
    forcedROMode: boolean;
    browseMode: boolean;
    customStyles?: string;
  };

  showFilterBox: boolean;
  filterBoxLabel: string;
  filterBoxPlaceHolder: string;
  filterBoxOptions: FilterOption[];
  filterBoxHelpText: string;
  filterBoxAllowNew?: boolean;
  filterBoxNewHint?: string;
  filterBoxOnSelect: (option: FilterOption | undefined) => void;

  iconPicker?: {
    title?: string;
    initial?: string;
    onPick: (name: string | null | undefined) => void;
  };

  showPrompt: boolean;
  promptMessage?: string;
  promptDefaultValue?: string;
  promptPassword?: boolean;
  promptCallback?: (value: string | undefined) => void;

  /** The device code of a sign-in in progress (see MainUI.showDeviceCode) */
  deviceCode?: { id: number; code: DeviceCode; onCancel: () => void };

  /** The open editor.choose dialog, if any */
  choose?: {
    id: number;
    options: ChooseOptions;
    callback: (choice: string | undefined) => void;
  };

  /** The open editor.chooseVersion dialog, if any */
  chooseVersion?: {
    id: number;
    options: ChooseVersionOptions;
    callback: (choice: string | undefined) => void;
  };

  /** The open editor.pickMany dialog, if any */
  pickMany?: {
    id: number;
    options: PickManyOptions;
    callback: (ids: string[] | undefined) => void;
  };

  showConfirm: boolean;
  confirmMessage?: string;
  confirmDestructive?: boolean;
  confirmCallback?: (value: boolean) => void;
};

export const initialViewState: AppViewState = {
  isLoading: false,
  unsavedChanges: false,
  isOnline: true,
  uiOptions: {
    vimMode: false,
    markdownSyntaxRendering: false,
    markupBar: true,
    forcedROMode: false,
    browseMode: false,
  },
  isMobile: false,
  isStandalone: false,
  panels: {
    lhs: {},
    rhs: {},
    bhs: {},
    modal: {},
  },
  allPages: [],
  commands: new Map(),

  notifications: [],
  showFilterBox: false,
  filterBoxHelpText: "",
  filterBoxLabel: "",
  filterBoxOnSelect: () => {},
  filterBoxOptions: [],
  filterBoxPlaceHolder: "",

  showPrompt: false,
  showConfirm: false,
};

export type Action =
  | { type: "page-loaded"; path: Path; meta: PageMeta }
  | { type: "page-changed" }
  | { type: "page-saved" }
  | { type: "document-editor-loaded"; path: Path; meta: DocumentMeta }
  | { type: "document-editor-changed" }
  | { type: "document-editor-saved" }
  | { type: "online-status-change"; isOnline: boolean }
  | { type: "update-current-page-meta"; meta: PageMeta }
  | { type: "update-page-list"; allPages: PageMeta[] }
  | {
      type: "update-commands";
      commands: Map<string, Command>;
    }
  | { type: "show-notification"; notification: Notification }
  | { type: "dismiss-notification"; id: number }
  | {
      type: "show-panel";
      id: "rhs" | "lhs" | "bhs" | "modal";
      config: PanelConfig;
    }
  | { type: "hide-panel"; id: string }
  | {
      type: "show-filterbox";
      options: FilterOption[];
      placeHolder: string;
      helpText: string;
      label: string;
      allowNew?: boolean;
      newHint?: string;
      onSelect: (option: FilterOption | undefined) => void;
    }
  | { type: "hide-filterbox" }
  | {
      type: "show-iconpicker";
      title?: string;
      initial?: string;
      onPick: (name: string | null | undefined) => void;
    }
  | { type: "hide-iconpicker" }
  | {
      type: "show-prompt";
      message: string;
      defaultValue: string;
      password?: boolean;
      callback: (value: string | undefined) => void;
    }
  | { type: "hide-prompt" }
  | {
      type: "show-device-code";
      id: number;
      code: DeviceCode;
      onCancel: () => void;
    }
  | { type: "hide-device-code"; id: number }
  | {
      type: "show-choose";
      id: number;
      options: ChooseOptions;
      callback: (choice: string | undefined) => void;
    }
  | { type: "hide-choose"; id: number }
  | {
      type: "show-choose-version";
      id: number;
      options: ChooseVersionOptions;
      callback: (choice: string | undefined) => void;
    }
  | { type: "hide-choose-version"; id: number }
  | {
      type: "show-pick-many";
      id: number;
      options: PickManyOptions;
      callback: (ids: string[] | undefined) => void;
    }
  | { type: "hide-pick-many"; id: number }
  | {
      type: "show-confirm";
      message: string;
      destructive?: boolean;
      callback: (value: boolean) => void;
    }
  | { type: "hide-confirm" }
  | { type: "set-ui-option"; key: string; value: any }
  | {
      type: "set-progress";
      progressPercentage?: number;
      progressType?: string;
    };

/**
 * Client configuration that is set at boot time, doesn't change at runtime
 */
export type BootConfig = {
  spaceFolderPath: string;
  shareOwnerId: string;
  indexPage: string;
  readOnly: boolean;
  logPush?: boolean;
  syncDocuments?: boolean;
  syncIgnore?: string;
  // These are all configured via ?query parameters, e.g. ?disableSpaceLua=1
  disableSpaceLua?: boolean;
  disableSpaceStyle?: boolean;
  disablePlugs?: boolean;
  performWipe?: boolean;
  performReset?: boolean;

  enableClientEncryption: boolean;
  accountManaged?: boolean;
  disableServiceWorker?: boolean;
  /** Keep the datastore in memory: a "Shared computer" session leaves
   * nothing on the device. */
  ephemeralStorage?: boolean;
  syncProtocolVersion?: number;
  /** The server keeps folders, empty ones included, and serves them in the
   * `/.fs?folders=1` listing and through trailing-slash PUT/DELETE. */
  folders?: boolean;
  revisions?: "managed" | "unmanaged" | "disabled";
  /** Where others reach this space: absent means `document.baseURI`, `null`
   * means nowhere (a Desktop space that doesn't sync). Ends with a slash. */
  publicUrl?: string | null;
  /** Every other space root on this origin, e.g. ["/private", "/work"]. */
  spacePrefixes?: string[];
  /** Repository pages (names without .md) the server ships, e.g. "Library/Repository/Std". */
  bundledRepositories?: string[];
};

/**
 * Messages sent client -> service worker
 */
export type ServiceWorkerTargetMessage =
  | {
      type:
        | "logout-sync"
        | "logout-cancel"
        | "logout-clear"
        | "logout-complete"
        | "logout-revoked"
        | "logout-preserve"
        | "logout-force";
      id: string;
      localLockIncomplete?: boolean;
    }
  | {
      type: "skip-waiting";
    }
  | { type: "config"; config: BootConfig }
  | { type: "flush-cache" }
  | { type: "shutdown" }
  | { type: "wipe-data" }
  | {
      type: "perform-file-sync";
      path: string;
      remoteLastModified?: number;
      remoteRevisionHash?: string;
    }
  | { type: "perform-space-sync" }
  | { type: "declare-divergent-base"; path: string; baseText: string }
  | { type: "realtime-status"; connected: boolean }
  | { type: "force-connection-status"; enabled: boolean }
  | { type: "get-encryption-key" }
  | { type: "set-encryption-key"; key: string }
  | { type: "list-safety" }
  | { type: "get-safety"; hash: string };
/**
 * Events received from the service worker -> client
 */
export type ServiceWorkerSourceMessage =
  | {
      // A line the service worker logged, for the Workbench console
      type: "log";
      entry: WorkerLogEntry;
    }
  | {
      type: "sync-status";
      status: Omit<SyncStatus, "snapshot">;
    }
  | {
      type: "sync-conflict";
      path: string;
    }
  | {
      type: "suppressed-deletion";
      path: string;
    }
  | {
      // The server refused a change to a file this user may only read;
      // `undone`: the server's state was put back locally
      type: "write-refused";
      path: string;
      undone: boolean;
    }
  | {
      type: "space-sync-complete";
      operations: number;
    }
  | {
      type: "file-sync-complete";
      path: string;
      operations: number;
    }
  | {
      type: "file-synced";
      path: string;
    }
  | {
      type: "sync-error";
      message: string;
      path?: string;
    }
  | {
      type: "online-status";
      isOnline: boolean;
    }
  | {
      type: "auth-error";
      message: string;
      actionOrRedirectHeader: string;
    }
  | {
      type: "cacheFlushed";
    }
  | {
      type: "dataWiped";
    }
  | {
      type: "service-worker-started";
    }
  | {
      type: "encryption-key";
      key: string;
    }
  | {
      type: "server-version";
      serverVersion: string;
    }
  | {
      type: "safety-list";
      entries: { hash: string; size: number; ts: number; binary: boolean }[];
    }
  | {
      type: "safety-content";
      hash: string;
      data: Uint8Array | null;
    };

export function syncMessageNotification(
  msg: ServiceWorkerSourceMessage,
): { style: "error" | "info"; text: string } | null {
  switch (msg.type) {
    case "sync-conflict":
      return {
        style: "error",
        text: `Sync conflict in ${msg.path} — open the page to resolve`,
      };
    case "suppressed-deletion":
      return {
        style: "info",
        text: `Deletion of ${msg.path} was suppressed — it was edited elsewhere`,
      };
    case "write-refused":
      return {
        style: "error",
        text: msg.undone
          ? `You can only read ${msg.path}, so your change was undone`
          : `You can only read ${msg.path}, so your change wasn't saved to the server`,
      };
    default:
      return null;
  }
}
