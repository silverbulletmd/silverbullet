/**
 * The space's `view.defaults` table: per-view presentation defaults, sitting
 * between a client's own datastore override and the view's declared value.
 * Everything here is pure — resolution against a particular view's
 * `supportedDocks` happens in `dock_state.ts`, which is the only place that
 * knows what a given view supports.
 */

import { MAX_DOCK_WIDTH, MIN_DOCK_SIZE } from "../../plug-api/ui/dock_size.ts";
import { ALL_DOCKS, WINDOW_DOCKS } from "./types.ts";

export type ViewDefaults = {
  dock?: string;
  open?: boolean;
  collapsed?: boolean;
  width?: number;
  height?: number;
  foldersFirst?: boolean;
};

export type ViewDefaultsTable = Record<string, ViewDefaults>;

// The space's configured foldersFirst per view, as the navigator's meta reads it
let foldersFirstByView: Record<string, boolean> = {};

export function setConfiguredFoldersFirst(table: ViewDefaultsTable): void {
  foldersFirstByView = {};
  for (const [name, entry] of Object.entries(table)) {
    if (entry.foldersFirst !== undefined) {
      foldersFirstByView[name] = entry.foldersFirst;
    }
  }
}

export function configuredFoldersFirst(name: string): boolean | undefined {
  return foldersFirstByView[name];
}

function isTable(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function normalizeViewDefaults(raw: unknown): ViewDefaultsTable {
  if (!isTable(raw)) return {};
  const out: ViewDefaultsTable = {};
  for (const [name, value] of Object.entries(raw)) {
    if (!isTable(value)) {
      console.warn(`view.defaults: ignoring "${name}", expected a table`);
      continue;
    }
    const entry: ViewDefaults = {};
    const { dock, open, collapsed, width, height, foldersFirst } = value;
    if (dock !== undefined) {
      if (
        typeof dock === "string" &&
        (ALL_DOCKS as readonly string[]).includes(dock)
      ) {
        entry.dock = dock;
      } else {
        console.warn(`view.defaults: ignoring dock for "${name}": ${dock}`);
      }
    }
    if (open !== undefined) {
      if (typeof open === "boolean") entry.open = open;
      else console.warn(`view.defaults: ignoring open for "${name}"`);
    }
    if (collapsed !== undefined) {
      if (typeof collapsed === "boolean") entry.collapsed = collapsed;
      else console.warn(`view.defaults: ignoring collapsed for "${name}"`);
    }
    if (width !== undefined) {
      if (typeof width === "number" && Number.isFinite(width)) {
        entry.width = Math.min(MAX_DOCK_WIDTH, Math.max(MIN_DOCK_SIZE, width));
      } else {
        console.warn(`view.defaults: ignoring width for "${name}"`);
      }
    }
    if (height !== undefined) {
      if (typeof height === "number" && Number.isFinite(height)) {
        // The upper bound depends on the window, so it applies when the dock opens
        entry.height = Math.max(MIN_DOCK_SIZE, height);
      } else {
        console.warn(`view.defaults: ignoring height for "${name}"`);
      }
    }
    if (foldersFirst !== undefined) {
      if (typeof foldersFirst === "boolean") entry.foldersFirst = foldersFirst;
      else console.warn(`view.defaults: ignoring foldersFirst for "${name}"`);
    }
    if (Object.keys(entry).length > 0) out[name] = entry;
  }
  return out;
}

/** Folds the pre-`view.defaults` dock tables in underneath, in the order given. */
export function mergeLegacyDocks(
  defaults: ViewDefaultsTable,
  ...legacy: unknown[]
): ViewDefaultsTable {
  const out: ViewDefaultsTable = { ...defaults };
  for (const table of legacy) {
    if (!isTable(table)) continue;
    for (const [name, dock] of Object.entries(table)) {
      if (typeof dock !== "string") continue;
      if (out[name]?.dock !== undefined) continue;
      out[name] = { ...out[name], dock };
    }
  }
  return out;
}

export type DockedView = {
  slot: (typeof WINDOW_DOCKS)[number];
  view: string;
  size: number;
};

/**
 * The `view.defaults` that reproduces `docked` for someone opening the space
 * fresh. Views open on a window dock that aren't docked now are closed;
 * page-docked and unrelated entries, and `ignore`d views, are kept as they are.
 */
export function layoutDefaults(
  existing: ViewDefaultsTable,
  docked: DockedView[],
  dockOf: (name: string) => string | undefined,
  ignore: string[] = [],
): ViewDefaultsTable {
  const out: ViewDefaultsTable = {};
  for (const [name, entry] of Object.entries(existing)) {
    if (ignore.includes(name)) {
      out[name] = entry;
      continue;
    }
    const dock = dockOf(name);
    const onWindowDock =
      dock !== undefined && (WINDOW_DOCKS as readonly string[]).includes(dock);
    out[name] =
      entry.open === true && onWindowDock ? { ...entry, open: false } : entry;
  }
  for (const { slot, view, size } of docked) {
    if (ignore.includes(view)) continue;
    out[view] = {
      ...out[view],
      dock: slot,
      open: true,
      [slot === "bhs" ? "height" : "width"]: size,
    };
  }
  return out;
}
