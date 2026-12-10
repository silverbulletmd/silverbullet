import {
  getNameFromPath,
  type Path,
} from "@silverbulletmd/silverbullet/lib/ref";
import { fileName } from "@silverbulletmd/silverbullet/lib/resolve";
import { AliasIndex } from "@silverbulletmd/silverbullet/lib/resolve_path";
import type { AliasEntry } from "../../plug-api/lib/aliases.ts";
import { index, lua, mq, space } from "@silverbulletmd/silverbullet/syscalls";
import {
  getTextualBackRelationsToAny,
  type RelationObject,
} from "./relation.ts";

const pendingPaths = new Set<string>();
const pendingAliases = new Map<string, AliasEntry[]>();
const pendingPages = new Set<string>();
let flushTimer: ReturnType<typeof setTimeout> | undefined;

const toName = (path: string) => getNameFromPath(path as Path);

/**
 * Finds the pages to re-index now that the files at these paths appeared or
 * disappeared. Exported for tests; the timer-driven flush below is the
 * production caller.
 */
export async function collectPagesToReindex(
  paths: string[],
): Promise<Set<string>> {
  const basenames = [...new Set(paths.map((path) => fileName(path)))];

  // Every file that currently answers to one of these names: a bare link to any
  // of them may now land somewhere else.
  const lookups = await space.lookupPaths(basenames);
  const targets = new Set<string>();
  for (const basename of basenames) {
    targets.add(toName(basename));
    for (const candidate of lookups[basename]?.candidates ?? []) {
      targets.add(toName(candidate));
    }
  }
  // Relations store *resolved* paths, so the affected file's own path is a
  // target in its own right: after a delete, or the delete half of a
  // folder-to-folder move, no candidate lookup returns it anymore — yet that
  // is exactly the name the stale relations point at.
  for (const path of paths) {
    targets.add(toName(path));
  }

  // Links that resolved to nothing, or through an alias, may have a target
  // now: a page that takes an alias's name wins over the alias.
  const wanted = new Set(basenames.map((b) => toName(b).toLowerCase()));
  const matchesName = (name: unknown) =>
    wanted.has(toName(fileName(String(name))).toLowerCase());

  const pages = new Set<string>();
  const relations = await getTextualBackRelationsToAny(targets, {
    includeAliasLinks: true,
  });
  for (const relation of relations) {
    if (
      targets.has(relation.to) ||
      (relation.toAlias !== undefined && matchesName(relation.toAlias))
    ) {
      pages.add(relation.page);
    }
  }

  const aspiring = await index.queryLuaObjects<any>("aspiring-page", {});
  for (const record of aspiring) {
    if (matchesName(record.name)) {
      pages.add(record.page);
    }
  }
  return pages;
}

/**
 * Finds the pages whose links change meaning because these pages now declare
 * exactly these aliases (as `aliasEntriesOf` gives them, keyed by declaring
 * page name). Works from the linking pages' own records rather than from the
 * declaring page's previous aliases, which indexing that page has already
 * cleared:
 *
 * - an aspiring link one of the aliases now reaches;
 * - an alias-ambiguous link whose candidates gain or lose the page;
 * - a link that resolved to the page through an alias it no longer reaches.
 *
 * A link already resolved the way the current aliases say is left alone, so
 * re-indexing converges: saving an aliased page re-queues nothing once its
 * linking pages caught up, and a page never re-queues itself. Exported for
 * tests.
 */
export async function collectPagesForAliases(
  changes: Map<string, AliasEntry[]>,
): Promise<Set<string>> {
  // One index over every changed page's aliases: each record is matched once,
  // however many pages changed (a full re-index reports all of them at once).
  const changed = new AliasIndex([...changes.values()].flat());
  const reached = (name: unknown): Set<string> =>
    typeof name === "string"
      ? new Set([...changed.pagesMatching(`${name}.md` as Path)].map(toName))
      : new Set();

  const pages = new Set<string>();
  const add = (linking: string, declaring: string) => {
    if (linking !== declaring) {
      pages.add(linking);
    }
  };

  const aspiring = await index.queryLuaObjects<any>("aspiring-page", {});
  for (const record of aspiring) {
    for (const page of reached(record.name)) {
      add(record.page, page);
    }
  }

  const ambiguous = await index.queryLuaObjects<any>("ambiguous-link", {});
  for (const record of ambiguous) {
    const reaching = reached(record.name);
    const listed: string[] = Array.isArray(record.candidates)
      ? record.candidates.filter((page: string) => changes.has(page))
      : [];
    // Gaining the page: the link now reaches it but doesn't list it
    for (const page of reaching) {
      if (!listed.includes(page)) add(record.page, page);
    }
    // Losing it: page-name ambiguity never consults aliases, so only a link
    // with no page match can lose a candidate here
    if (record.viaAlias) {
      for (const page of listed) {
        if (!reaching.has(page)) add(record.page, page);
      }
    }
  }

  const viaAlias = await index.queryLuaObjects<RelationObject>("relation", {
    objectVariable: "_",
    where: await lua.parseExpression(`_.toAlias ~= nil`),
  });
  for (const relation of viaAlias) {
    if (
      changes.has(relation.to) &&
      !reached(relation.toAlias).has(relation.to)
    ) {
      add(relation.page, relation.to);
    }
  }
  return pages;
}

/**
 * Re-indexes the pages whose links may have changed meaning now that files
 * carrying these names have appeared or disappeared.
 *
 * Link resolution is stateful: `[[Notes]]` means whichever file currently
 * carries that name. So adding or removing a file silently changes what links
 * *elsewhere* point at — and those pages are never re-indexed on their own,
 * because their bytes did not change. Renaming a page into a folder is the
 * visible case: the bare links to it keep working, but every relation still
 * names the old page and its linked mentions vanish.
 *
 * Driven by file events rather than by the operations that cause them: an event
 * means the client's file listing has already caught up, which is not true
 * inside a compound operation like a rename (see `EventedSpacePrimitives`,
 * which suppresses events and defers `fetchFileList` while one is in flight).
 */
async function flushPending(): Promise<void> {
  const paths = [...pendingPaths];
  const aliases = new Map(pendingAliases);
  const pages = new Set(pendingPages);
  pendingPaths.clear();
  pendingAliases.clear();
  pendingPages.clear();

  if (paths.length > 0) {
    for (const page of await collectPagesToReindex(paths)) {
      pages.add(page);
    }
  }
  if (aliases.size > 0) {
    for (const page of await collectPagesForAliases(aliases)) {
      pages.add(page);
    }
  }
  if (pages.size === 0) {
    return;
  }

  await mq.batchSend(
    "indexQueue",
    [...pages].map((page) => `${page}.md`),
  );
}

/**
 * Buffered because a sync, a space load, or a `git checkout` delivers files in
 * bursts, and every arrival would otherwise trigger its own set of index
 * queries. One pass once the burst settles finds the same pages.
 */
function scheduleInvalidation(path: string) {
  pendingPaths.add(path);
  armFlushTimer();
}

/**
 * The alias lists last reported per page in this worker. Lets a page with no
 * aliases, before or now, skip the alias check on every save; a page this
 * worker has not seen yet is checked once.
 */
const knownAliases = new Map<string, string[]>();

/**
 * Schedules re-indexing of the pages whose links resolve differently now that
 * `pageName` declares `entries` as its aliases. Same buffering as file
 * events: indexing a whole space reports every page's aliases in one burst.
 */
export function scheduleAliasInvalidation(
  pageName: string,
  entries: AliasEntry[],
  linkingPages: Iterable<string> = [],
): void {
  const aliases = entries.map((entry) => entry.alias as string);
  const previous = knownAliases.get(pageName);
  knownAliases.set(pageName, aliases);
  if (aliases.length > 0 || previous === undefined || previous.length > 0) {
    pendingAliases.set(pageName, entries);
  }
  // Pages known to link to the aliases whose evidence is already gone: the
  // page indexer deletes the aspiring-page records its aliases now satisfy
  // before the flush could find them.
  for (const page of linkingPages) {
    if (page !== pageName) {
      pendingPages.add(page);
    }
  }
  if (pendingAliases.size > 0 || pendingPages.size > 0) {
    armFlushTimer();
  }
}

function armFlushTimer() {
  if (flushTimer !== undefined) {
    clearTimeout(flushTimer);
  }
  flushTimer = setTimeout(() => {
    flushTimer = undefined;
    flushPending().catch((e) =>
      console.error("[index] Link invalidation failed", e),
    );
  }, 500);
}

export function invalidateOnFileAppeared(
  path: string,
  oldHash: number | undefined,
) {
  // A plain edit cannot change what any link resolves to — only the arrival of
  // a file can, which is what an absent previous hash means.
  if (oldHash === undefined) {
    scheduleInvalidation(path);
  }
}

export function invalidateOnFileDeleted(path: string) {
  scheduleInvalidation(path);
}
