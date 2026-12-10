import type { Path } from "@silverbulletmd/silverbullet/lib/ref";
import { editor, space, system } from "@silverbulletmd/silverbullet/syscalls";
import type { FeedEntry } from "@silverbulletmd/silverbullet/type/revisions";
import { ANONYMOUS_USERNAME } from "../../accounts.ts";
import {
  type ChangeRow,
  entryDescription,
  MORE,
  pageName,
  rowDescription,
  toRows,
} from "./recent_changes_rows.ts";
import { type Batch, Pager } from "./pager.ts";
import { type DiffLine, openPreview, parseDiff } from "./revision_preview.ts";
import {
  describeFailure,
  exactTime,
  HISTORY_DOCKS,
  loadMoreRows,
  REVISIONS_CHANGED_EVENT,
  timeChip,
} from "./revisions.ts";
import {
  type BuiltinView,
  baseMeta,
  type Decoration,
  EXPAND_ROW,
  NoticeError,
} from "./types.ts";

const DOCK = "modal";

let me: Promise<string | undefined> | undefined;

/** The signed-in account's name as commits carry it, looked up once. */
function currentAccount(): Promise<string | undefined> {
  me ??= system.getProfile().then(
    (profile) =>
      profile.fullName ??
      (profile.username === ANONYMOUS_USERNAME ? undefined : profile.username),
    () => undefined,
  );
  return me;
}

async function fetchBatch(
  _key: string,
  cursor: string | undefined,
): Promise<Batch<FeedEntry>> {
  let changes;
  try {
    changes = await space.getRecentChanges(cursor);
  } catch (e) {
    if (cursor === undefined || (e as { status?: number }).status !== 400) {
      throw describeFailure(e);
    }
    // The cursor's history is gone (rewritten, or collected away), so the
    // list starts over from the newest batch.
    return { ...(await fetchBatch(_key, undefined)), restart: true };
  }
  // A server without the feed reads `_feed` as a file name and answers with
  // that file's (empty) history.
  if (!Array.isArray(changes?.entries)) {
    throw new NoticeError(
      "Recent changes need a newer SilverBullet server for this space",
    );
  }
  return { items: changes.entries, more: changes.more, cursor: changes.cursor };
}

const feed = new Pager(fetchBatch);

async function feedRows(): Promise<ChangeRow[]> {
  const { items, more } = await feed.list("");
  // A batch can come back empty while older ones follow, so only an empty
  // list with nothing left to load means there is no history.
  if (items.length === 0 && !more) throw new NoticeError("No history yet");
  return toRows(items, more, new Date(), await currentAccount());
}

/** `+a −r`, leaving out a zero side; nothing for a delete or a rename (the
 * edit under the new name carries the rename commit's change). */
function changeText(entry: FeedEntry): string | undefined {
  if (entry.kind !== "edit") return undefined;
  const parts: string[] = [];
  if (entry.added > 0) parts.push(`+${entry.added}`);
  if (entry.removed > 0) parts.push(`−${entry.removed}`);
  return parts.length ? parts.join(" ") : undefined;
}

/** Most important first: tall rows lay chips out from the right edge
 * (`.sb-nav-root-tall` in the navigator styles), so the time sits flush
 * right with the people beside it, and a narrow row drops the line counts
 * first. */
function decorations(row: ChangeRow): Decoration[] | undefined {
  const entry = row.entry;
  if (!entry) return undefined;
  const chips: Decoration[] = [timeChip(entry.timestamp * 1000)];
  if (row.peopleText) chips.push({ text: row.peopleText, position: "right" });
  if (entry.space) chips.push({ text: entry.space, position: "right" });
  const change = changeText(entry);
  if (change) chips.push({ text: change, position: "right" });
  return chips;
}

function icon(row: ChangeRow): string {
  if (row.name === MORE) return "chevron-down";
  switch (row.entry?.kind) {
    case undefined:
      return "calendar";
    case "rename":
      return "corner-up-right";
    case "delete":
      return "file-minus";
    default:
      return "file-text";
  }
}

async function preview(
  row: ChangeRow,
  focus: boolean,
  dock = DOCK,
): Promise<false> {
  const entry = row.entry!;
  let diff: DiffLine[] | undefined;
  // A rename line previews the page's content, not a diff. An edit that
  // began with a rename diffs from the old path, or the whole page would
  // read as added.
  if (entry.kind !== "rename") {
    try {
      diff = parseDiff(
        await space.getRangeDiff(
          entry.path,
          entry.fromRev,
          entry.toRev,
          entry.renamedFrom,
        ),
      );
    } catch {
      // A 404 is "nothing to diff"; any other failure is no better a diff.
      // Either way the preview opens on the content view instead.
    }
  }
  const meta = [
    row.peopleText,
    exactTime(entry.timestamp * 1000),
    changeText(entry),
  ]
    .filter(Boolean)
    .join(" · ");
  openPreview({
    path: entry.path,
    // Unrestorable, but the content view still needs a revision to read: the
    // page as of the burst's last commit (for a delete, the preview falls
    // back to the version just before it).
    rev: entry.toRev,
    header: `${row.label} — ${meta}`,
    message:
      entry.kind === "rename" && entry.from
        ? `Renamed from ${pageName(entry.from)}`
        : (entryDescription(entry) ?? ""),
    diff,
    canRestore: false,
    focus,
    dock,
  });
  return false;
}

export const recentChangesView: BuiltinView<ChangeRow> = {
  meta: baseMeta({
    title: "Recent Changes",
    placeholder: "Filter by page or person",
    mode: "tree",
    dock: DOCK,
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
  }),
  row: {
    primary: (row) => (row.name === MORE ? "Load more…" : row.label),
    label: (row) => (row.name === MORE ? "Load more…" : row.label),
    description: (row) => (row.entry ? rowDescription(row.entry) : undefined),
    decorations,
    icon,
    cssClass: () => "sb-nav-noband",
  },
  source: feedRows,
  onSelect: (row, ctx) => {
    if (row.name === MORE) {
      return loadMoreRows(feed);
    }
    const entry = row.entry;
    if (!entry) return Promise.resolve(EXPAND_ROW);
    // A deleted page has nothing to open: show what was deleted.
    if (entry.kind === "delete") return preview(row, true, ctx.dock);
    // Its result decides the panel: a modal closes, a docked panel stays.
    return editor.navigate({ path: entry.path as Path });
  },
  keymap: {
    " ": (row, ctx) => (row.entry ? preview(row, false, ctx.dock) : false),
  },
};
