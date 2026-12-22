import { expandRefreshTriggers } from "../refresh_triggers.ts";
import type { ActionMeta } from "../types.ts";
import {
  HISTORY_DOCKS,
  REVISIONS_CHANGED_EVENT,
} from "./revisions_constants.ts";
import { type BuiltinView, baseMeta } from "./types.ts";

export type BuiltinMetaDescriptor = {
  meta: BuiltinView["meta"];
  keys?: string[];
  actions?: ActionMeta[];
  hasMove?: boolean;
  hasReorder?: boolean;
};

const DOCK = "rhs";

export const pageHistoryViewMeta = baseMeta({
  title: "Page History",
  noFilter: true,
  mode: "tree",
  dock: DOCK,
  supportedDocks: HISTORY_DOCKS,
  expandAll: true,
  expansionScope: "page",
  foldersFirst: false,
  hasRowIcon: true,
  refreshOn: expandRefreshTriggers([
    "navigate",
    "edit",
    REVISIONS_CHANGED_EVENT,
  ]),
  refreshOnOpen: true,
});

export const spaceLogViewMeta = baseMeta({
  title: "Space History",
  placeholder: "Search commit message or author",
  mode: "tree",
  dock: DOCK,
  supportedDocks: HISTORY_DOCKS,
  foldersFirst: false,
  hasRowIcon: true,
  refreshOn: ["file:changed", "file:deleted", REVISIONS_CHANGED_EVENT],
  refreshOnOpen: true,
  search: "source",
});

export const gitStatusViewMeta = baseMeta({
  title: "Git status",
  mode: "list",
  dock: DOCK,
  noFilter: true,
  refreshOn: [REVISIONS_CHANGED_EVENT],
  refreshOnOpen: true,
});

export const gitConflictsViewMeta = baseMeta({
  title: "Git conflicts",
  emptyText: "No unresolved Git conflicts. Open Git status for sync progress.",
  dock: DOCK,
  mode: "list",
  noFilter: true,
  limit: 10000,
  refreshOn: ["file:changed", "file:deleted", REVISIONS_CHANGED_EVENT],
  refreshOnOpen: true,
});

export const recentChangesViewMeta = baseMeta({
  title: "Recent Changes",
  placeholder: "Filter by page or person",
  mode: "tree",
  dock: "modal",
  supportedDocks: HISTORY_DOCKS,
  expandAll: true,
  foldersFirst: false,
  hasRowIcon: true,
  tallRows: true,
  refreshOn: ["file:changed", "file:deleted", REVISIONS_CHANGED_EVENT],
  refreshOnOpen: true,
  search: "client",
  // Page names and people, not the headings in the description.
  filterFields: {
    primary: { weight: 1.0, segments: true },
    people: 0.8,
  },
});

const gitSyncActions: ActionMeta[] = [
  {
    icon: "refresh-cw",
    label: "Sync now",
    hasWhen: true,
    requireMode: "rw",
    root: undefined,
  },
  {
    icon: "alert-triangle",
    label: "Review conflicts",
    hasWhen: true,
    requireMode: undefined,
    root: undefined,
  },
];

export const pageHistoryDescriptor: BuiltinMetaDescriptor = {
  meta: pageHistoryViewMeta,
  keys: [" "],
};

export const spaceLogDescriptor: BuiltinMetaDescriptor = {
  meta: spaceLogViewMeta,
  keys: [" "],
  actions: gitSyncActions,
};

export const gitStatusDescriptor: BuiltinMetaDescriptor = {
  meta: gitStatusViewMeta,
  actions: gitSyncActions,
};

export const gitConflictsDescriptor: BuiltinMetaDescriptor = {
  meta: gitConflictsViewMeta,
  actions: [
    {
      icon: "check",
      label: "Keep This space",
      hasWhen: true,
      requireMode: "rw",
      root: undefined,
    },
    {
      icon: "download",
      label: "Keep Remote repository",
      hasWhen: true,
      requireMode: "rw",
      root: undefined,
    },
    {
      icon: "trash",
      label: "Keep deletion",
      hasWhen: true,
      requireMode: "rw",
      root: undefined,
    },
    {
      icon: "edit-3",
      label: "Keep edited version",
      hasWhen: true,
      requireMode: "rw",
      root: undefined,
    },
    {
      icon: "download",
      label: "Download This space",
      hasWhen: true,
      requireMode: undefined,
      root: undefined,
    },
    {
      icon: "download",
      label: "Download Remote repository",
      hasWhen: true,
      requireMode: undefined,
      root: undefined,
    },
  ],
};

export const recentChangesDescriptor: BuiltinMetaDescriptor = {
  meta: recentChangesViewMeta,
  keys: [" "],
};
