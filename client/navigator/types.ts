import type { Ref } from "@silverbulletmd/silverbullet/lib/ref";
import type {
  ActionMeta,
  Decoration,
  Row,
} from "../../plug-api/ui/tree_types.ts";

export type { ActionMeta, Decoration, Row };

export type FilterFields = Record<
  string,
  number | { weight: number; segments?: boolean }
>;

export type NavigatorHook =
  | "meta"
  | "rows"
  | "content"
  | "select"
  | "create"
  | "key"
  | "action"
  | "rowState"
  | "dropdown"
  | "move"
  | "reorder";

/** Moves `name` (a child segment of `folder`, `""` = root) before or after
 * its sibling `anchor`; a null anchor puts it last. */
export type ReorderRequest = {
  folder: string;
  name: string;
  anchor: string | null;
  position: "before" | "after";
};

/** Why a view has no rows when that's a setting, not a failure (e.g.
 * revision history switched off): shown as a neutral empty state. */
export type ViewNotice = { title: string; detail?: string };

export type SegmentMeta = {
  label: string;
  icon?: string;
  hasWhere: boolean;
  default?: boolean;
  prefix?: string;
  placeholder?: string;
  helpText?: string;
};

export type DropdownMeta = {
  placeholder?: string;
  allLabel?: string;
};

/** One selectable entry of a view's dropdown, as its `options` produced it. */
export type DropdownOption = {
  label: string;
  value: any;
};

export type SourceCtx = {
  phrase: string;
  segment?: string;
  dock?: string;
  /** The selected dropdown option's value; undefined for the built-in first option. */
  dropdown?: unknown;
};

export const WINDOW_DOCKS = ["lhs", "rhs", "bhs"] as const;
export const PAGE_DOCKS = ["page-top", "page-bottom"] as const;
export const ALL_DOCKS = [...WINDOW_DOCKS, "modal", ...PAGE_DOCKS] as const;

export function isPageDock(dock: string): boolean {
  return (PAGE_DOCKS as readonly string[]).includes(dock);
}
export function isWindowDock(dock: string): boolean {
  return (WINDOW_DOCKS as readonly string[]).includes(dock);
}

export const TABLE_COLUMN_TYPES = [
  "ref",
  "number",
  "boolean",
  "url",
  "text",
  "markdown",
] as const;
export type TableColumnType = (typeof TABLE_COLUMN_TYPES)[number];

export type TableColumn = {
  attribute?: string;
  label: string;
  type?: TableColumnType;
};

export type ViewMeta = {
  name: string;
  title: string;
  definition?: Ref;
  label?: string;
  placeholder?: string;
  helpText?: string;
  stripPrefix?: string;
  mode: "list" | "tree" | "table";
  columns?: TableColumn[];
  hasContent?: boolean;
  /** Rows run several lines (a description under the title), so as a modal
   * the list gets more room than the picker-sized cap of seven rows. */
  tallRows?: boolean;
  hasSelect?: boolean;
  dock: (typeof ALL_DOCKS)[number];
  supportedDocks?: string[];
  hierarchy: { field: string; separator: string };
  foldersFirst: boolean;
  selectableFolders?: boolean;
  expandAll: boolean;
  expansionScope: "view" | "page";
  filterFields?: FilterFields;
  inlineFilter?: boolean;
  /** `filter = false`: no phrase filtering; the input is hidden but stays the
   * panel's focus home so the keyboard pipeline keeps working. */
  noFilter?: boolean;
  emptyText?: string;
  followEditor: boolean;
  refreshOn: string[];
  hasMove: boolean;
  hasReorder: boolean;
  uploadFiles?: boolean;
  hasCreate: boolean;
  /** A create phrase ending in the hierarchy separator makes a folder:
   * `onCreate` gets it with the separator still on. */
  createsFolders?: boolean;
  refreshOnOpen: boolean;
  /** A modal open without a phrase starts from the phrase this view last
   * queried in this tab (in memory only), selected so typing replaces it. */
  rememberPhrase?: boolean;
  keys?: string[];
  actions?: ActionMeta[];
  segments?: SegmentMeta[];
  dropdown?: DropdownMeta;
  limit: number;
  search: "client" | "source";
  hasRowIcon: boolean;
  prefixViews?: Record<string, string>;
  createIcon?: string;
  pathCompletion: boolean;
  hashtagFilter: boolean;
  ephemeral?: boolean;
  openOnStart?: boolean;
  defaultOpen?: boolean;
  frame?: "full" | "minimal";
  /** Order within a page dock: higher draws first (default 0). */
  priority?: number;
  builtin?: boolean;
};
