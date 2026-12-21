/**
 * The built-in navigation pickers' static half of the registry: meta,
 * dispatch, and validation. `registry.ts` layers the Space Lua half (and the
 * one `navigator.handle` entry point) on top. Each view's own definition
 * lives in `./views/*.ts`.
 */

import { editor, system } from "@silverbulletmd/silverbullet/syscalls";
import type {
  NavigatorHook,
  Row,
  SourceCtx,
  ViewMeta,
  ViewNotice,
} from "./types.ts";
import { RESERVED_KEYS } from "./view_spec.ts";
import { anchorPicker } from "./views/anchors.ts";
import { commandPalette } from "./views/commands.ts";
import { pagePicker } from "./views/pages.ts";
import {
  type BuiltinMetaDescriptor,
  gitConflictsDescriptor,
  gitStatusDescriptor,
  pageHistoryDescriptor,
  recentChangesDescriptor,
  spaceLogDescriptor,
} from "./views/revisions_meta.ts";
import { spaceTreeView } from "./views/space_tree.ts";
import { tagPicker } from "./views/tags.ts";
import { type BuiltinView, NoticeError } from "./views/types.ts";
import { WORKBENCH_VIEW, workbenchView } from "./views/workbench.ts";

async function isReadOnly(): Promise<boolean> {
  if ((await system.getMode()) === "ro") return true;
  return (await editor.getUiOption("forcedROMode")) === true;
}

// Row types belong to individual views; this registry treats their payloads
// as opaque until the receiving callback handles them.
const views: Record<string, BuiltinView<any>> = {
  "std.pages": pagePicker,
  "std.anchors": anchorPicker,
  "std.tags": tagPicker,
  "std.commands": commandPalette,
  "std.spaceTree": spaceTreeView,
  [WORKBENCH_VIEW]: workbenchView,
};

type LazyBuiltinView = {
  descriptor: BuiltinMetaDescriptor;
  load: () => Promise<BuiltinView<any>>;
};

const lazyViews: Record<string, LazyBuiltinView> = {
  "std.pageHistory": {
    descriptor: pageHistoryDescriptor,
    load: () => import("./views/revisions.ts").then((m) => m.pageHistoryView),
  },
  "std.spaceLog": {
    descriptor: spaceLogDescriptor,
    load: () => import("./views/revisions.ts").then((m) => m.spaceLogView),
  },
  "std.recentChanges": {
    descriptor: recentChangesDescriptor,
    load: () =>
      import("./views/recent_changes.ts").then((m) => m.recentChangesView),
  },
  "std.gitConflicts": {
    descriptor: gitConflictsDescriptor,
    load: () => import("./views/revisions.ts").then((m) => m.gitConflictsView),
  },
  "std.gitStatus": {
    descriptor: gitStatusDescriptor,
    load: () => import("./views/revisions.ts").then((m) => m.gitStatusView),
  },
};

const loadingViews = new Map<string, Promise<BuiltinView<any>>>();

async function resolveView(
  name: string,
): Promise<BuiltinView<any> | undefined> {
  if (views[name]) return views[name];
  const lazy = lazyViews[name];
  if (!lazy) return undefined;
  let promise = loadingViews.get(name);
  if (!promise) {
    promise = lazy
      .load()
      .then((view) => {
        validateKeymaps({ [name]: view });
        views[name] = view;
        loadingViews.delete(name);
        return view;
      })
      .catch((err) => {
        loadingViews.delete(name);
        throw err;
      });
    loadingViews.set(name, promise);
  }
  return promise;
}

// Validate built-ins at module load: unlike navigator.define, they have no
// registration call that could reject keys shadowing panel navigation.
export function validateKeymaps(
  registry: Record<string, Pick<BuiltinView, "keymap">>,
): void {
  for (const [name, view] of Object.entries(registry)) {
    for (const key of Object.keys(view.keymap ?? {})) {
      if (RESERVED_KEYS.has(key)) {
        throw new Error(
          `navigator builtin "${name}": keymap key "${key}" is reserved by built-in navigation`,
        );
      }
    }
  }
}

validateKeymaps(views);

let revisionsAvailable = false;
let gitAvailable = false;

const REVISION_VIEWS = new Set([
  "std.pageHistory",
  "std.spaceLog",
  "std.recentChanges",
]);

export function setRevisionsAvailable(
  available: boolean,
  readableGit = available,
): void {
  revisionsAvailable = available;
  gitAvailable = readableGit;
}

function hidden(name: string): boolean {
  return (
    (REVISION_VIEWS.has(name) && !revisionsAvailable) ||
    ((name === "std.gitConflicts" || name === "std.gitStatus") && !gitAvailable)
  );
}

export function builtinViewNames(): string[] {
  return [...new Set([...Object.keys(views), ...Object.keys(lazyViews)])];
}

function viewMetaFromDescriptor(
  name: string,
  descriptor: BuiltinMetaDescriptor,
): ViewMeta {
  return {
    ...descriptor.meta,
    name,
    builtin: true,
    hasMove: descriptor.hasMove ?? false,
    hasReorder: descriptor.hasReorder ?? false,
    keys: descriptor.keys,
    actions: descriptor.actions,
  } as ViewMeta;
}

export function builtinMeta(name: string): ViewMeta | undefined {
  if (hidden(name)) return undefined;
  const view = views[name];
  if (!view) {
    const lazy = lazyViews[name];
    return lazy ? viewMetaFromDescriptor(name, lazy.descriptor) : undefined;
  }
  return {
    ...view.meta,
    name,
    builtin: true,
    hasMove: !!view.onMove,
    hasReorder: !!view.onReorder,
    keys: view.keymap ? Object.keys(view.keymap) : undefined,
    actions: view.actions?.map((action) => ({
      icon: action.icon,
      label: action.label,
      hasWhen: action.when !== undefined,
      requireMode: action.requireMode,
      root: action.root,
    })),
    segments: view.segments?.map((segment) => ({
      label: segment.label,
      icon: segment.icon,
      hasWhere: segment.where !== undefined,
      default: segment.default === true,
      prefix: segment.prefix,
      placeholder: segment.placeholder,
    })),
  } as ViewMeta;
}

async function builtinRows(
  view: BuiltinView<any>,
  ctx: SourceCtx = { phrase: "" },
): Promise<Row[] | { error: string } | { notice: ViewNotice }> {
  try {
    const objs = await view.source(ctx);
    return objs.map((obj) => ({
      obj,
      primary: view.row.primary?.(obj) ?? obj.name ?? obj.ref,
      label: view.row.label?.(obj),
      description: view.row.description?.(obj),
      summary: view.row.summary?.(obj),
      decorations: view.row.decorations?.(obj),
      cssClass: view.row.cssClass?.(obj),
    }));
  } catch (e: any) {
    if (e instanceof NoticeError) {
      return { notice: { title: e.message, detail: e.detail } };
    }
    // The panel renders this rather than emptying itself, same as the Lua
    // bridge does with a throwing source.
    return { error: e?.message ?? String(e) };
  }
}

/**
 * One pass over the whole batch, exactly as the Lua bridge does it: every
 * segment predicate and every row icon, for every object the panel may draw.
 */
function builtinRowState(view: BuiltinView<any>, objs: any[]) {
  // Source-mode views filter in their source; no segment masks are computed.
  const wantsSegments = view.segments && view.meta.search !== "source";
  const wantsActions = !!view.actions;
  return objs.map((obj) => {
    const entry: { segments?: boolean[]; actions?: boolean[]; icon?: string } =
      {};
    if (wantsSegments) {
      entry.segments = view.segments!.map((segment) => {
        if (!segment.where) return true;
        // Fail-closed: a throwing predicate drops the row from its segment
        // rather than taking down the pass.
        try {
          return segment.where(obj) === true;
        } catch {
          return false;
        }
      });
    }
    if (wantsActions) {
      entry.actions = view.actions!.map((action) => {
        if (!action.when) return true;
        // Same fail-closed rule as segments: a throwing predicate hides its
        // action rather than taking down the whole pass.
        try {
          return action.when(obj) === true;
        } catch {
          return false;
        }
      });
    }
    // Guarded per row, like the Lua bridge: one throwing icon costs that row
    // its icon, not the whole pass -- which the panel would read as every
    // segment being empty.
    try {
      const icon = view.row.icon?.(obj);
      if (icon) entry.icon = icon;
    } catch {}
    return entry;
  });
}

/**
 * What the Lua bridge's `runHandler` does, for the TS registry's handlers: a
 * throwing `onSelect`/`onCreate` becomes a notification rather than a
 * rejection nobody catches. The panel dispatches these fire-and-forget, so an
 * escaping error would leave the user with a panel that silently did nothing
 * (or, for the modal, one that vanished without acting).
 */
async function runHandler<T>(
  what: string,
  fn: () => Promise<T>,
): Promise<T | undefined> {
  try {
    return await fn();
  } catch (e: any) {
    await editor.flashNotification(
      `navigator ${what}: ${e?.message ?? e}`,
      "error",
    );
    return undefined;
  }
}

/**
 * The whole built-in registry behind one dispatcher, keyed by the same
 * `hook` the panel sends every registry through `navigator.handle`
 * (`registry.ts`). `meta` isn't handled here -- `builtinMeta` above already
 * answers it directly, without needing a view to route through.
 */
export async function builtinHandle(
  name: string,
  hook: NavigatorHook,
  args: any,
): Promise<any> {
  if (hidden(name)) return undefined;
  const view = await resolveView(name);
  if (!view) return undefined;
  switch (hook) {
    case "rows":
      return await builtinRows(view, args.ctx);
    case "rowState":
      return builtinRowState(view, args.objs ?? []);
    case "select":
      return await runHandler("onSelect", () =>
        view.onSelect(args.obj, { from: args.from, dock: args.dock }),
      );
    case "create": {
      if (!view.onCreate) return undefined;
      return await runHandler("onCreate", () => view.onCreate!(args.phrase));
    }
    case "key": {
      const fn = view.keymap?.[args.key];
      if (!fn) return undefined;
      return await runHandler("keymap", () =>
        fn(args.obj, { dock: args.dock }),
      );
    }
    case "action": {
      // `index` is 1-based from the engine (`engine.ts`'s `action()`), same
      // as Lua's own `actions` table.
      const action = view.actions?.[args.index - 1];
      if (!action) return undefined;
      if (action.requireMode === "rw" && (await isReadOnly())) {
        await editor.flashNotification(
          `navigator: ${action.label} is unavailable in read-only mode`,
          "error",
        );
        return undefined;
      }
      return await runHandler("action", () =>
        action.run(args.obj, { segment: args.segment }),
      );
    }
    case "move": {
      if (!view.onMove) return undefined;
      return await runHandler("onMove", () =>
        view.onMove!(args.obj, args.newName),
      );
    }
    case "reorder": {
      if (!view.onReorder) return undefined;
      if (await isReadOnly()) {
        await editor.flashNotification(
          "navigator: Reorder is unavailable in read-only mode",
          "error",
        );
        return undefined;
      }
      return await runHandler("onReorder", () => view.onReorder!(args.req));
    }
    default:
      return undefined;
  }
}
