import type { ObjectValue } from "@silverbulletmd/silverbullet/type/index";
import type { Description } from "../../../plug-api/ui/description.ts";
import type { RowSummary } from "../../../plug-api/ui/tree_types.ts";
import type {
  Decoration,
  ReorderRequest,
  Row,
  SourceCtx,
  ViewMeta,
} from "../types.ts";

// Re-exported so views importing shapes from "./types.ts" don't also need
// "../types.ts" directly.
export type { Decoration, Row, SourceCtx, ViewMeta };

/**
 * Every built-in's row object is genuinely an indexed `ObjectValue` (`ref`
 * and `tag` guaranteed) unless a view says otherwise by supplying its own
 * `T`. `Record<string, any>`, not the bare default, because `ObjectValue`'s
 * own default type parameter is `any` -- and `X & any` collapses to `any`,
 * silently dropping the `ref`/`tag` guarantee this exists to keep. Loosely
 * typed for anything past `ref`/`tag`, same as the `Obj` alias this replaces
 * was for everything.
 */
export type RowSpec<T = ObjectValue<Record<string, any>>> = {
  primary?: (obj: T) => string;
  /** Tree mode: what a row reads as in place of its last path segment. */
  label?: (obj: T) => string | undefined;
  description?: (obj: T) => Description | undefined;
  summary?: (obj: T) => RowSummary | undefined;
  decorations?: (obj: T) => Decoration[] | undefined;
  cssClass?: (obj: T) => string | undefined;
  icon?: (obj: T) => string | undefined;
};

export type Segment<T = ObjectValue<Record<string, any>>> = {
  label: string;
  icon?: string;
  prefix?: string;
  placeholder?: string;
  helpText?: string;
  default?: boolean;
  where?: (obj: T) => boolean;
};

/** Where an action runs: `segment` is the label of the segment the panel
 * shows, if it has segments. */
export type ActionCtx = { segment?: string };

export type ActionSpec<T = ObjectValue<Record<string, any>>> = {
  icon?: string;
  label: string;
  requireMode?: "rw";
  /** Also offered in the tree header's menu, run on the root folder
   * (`{ name: "", isFolder: true }`) where `when` agrees. */
  root?: boolean;
  when?: (obj: T) => boolean;
  run: (obj: T, ctx: ActionCtx) => Promise<any> | any;
};

export type BuiltinView<T = ObjectValue<Record<string, any>>> = {
  meta: Omit<ViewMeta, "segments" | "name"> & { segments?: never };
  segments?: Segment<T>[];
  actions?: ActionSpec<T>[];
  row: RowSpec<T>;
  source: (ctx: SourceCtx) => Promise<T[]>;
  /**
   * @returns `false` to keep the panel open (see the Lua `onSelect` docs), or
   * {@link EXPAND_ROW} for a tree row that should open rather than act.
   */
  onSelect: (obj: T, ctx: { from?: string; dock?: string }) => Promise<any>;
  onCreate?: (phrase: string) => Promise<any>;
  /** Keyed by `KeyboardEvent.key`; see `navigator.define`'s `keymap` field. */
  keymap?: Record<
    string,
    (obj: T, ctx: { dock?: string }) => Promise<any> | any
  >;
  onMove?: (obj: T, newName: string) => Promise<any>;
  onReorder?: (req: ReorderRequest) => Promise<any>;
};

/** Everything a view leaves at its defaults, so each one only says what differs. */
/**
 * `onSelect` sentinel: expand this tree row (if it isn't already) and leave
 * the panel open. For a parent row whose own selection has no other meaning.
 */
export const EXPAND_ROW = "navigator:expand";

/**
 * Thrown by a `source` when the view has nothing to show for a reason that
 * isn't a failure; the panel shows it as a neutral empty state rather than
 * an error.
 */
export class NoticeError extends Error {
  constructor(
    title: string,
    readonly detail?: string,
  ) {
    super(title);
  }
}

export function baseMeta(over: Partial<ViewMeta>): BuiltinView["meta"] {
  return {
    title: over.title ?? "",
    mode: "list",
    dock: "modal",
    hierarchy: { field: "name", separator: "/" },
    foldersFirst: true,
    expandAll: false,
    expansionScope: "view",
    followEditor: false,
    refreshOn: [],
    hasMove: false,
    hasReorder: false,
    hasCreate: false,
    refreshOnOpen: false,
    limit: 200,
    search: "client",
    hasRowIcon: true,
    pathCompletion: false,
    hashtagFilter: false,
    ...over,
  } as BuiltinView["meta"];
}
