import {
  getNameFromPath,
  type Path,
  parseToRef,
} from "@silverbulletmd/silverbullet/lib/ref";
import { folderName } from "@silverbulletmd/silverbullet/lib/resolve";
import { AliasIndex } from "@silverbulletmd/silverbullet/lib/resolve_path";
import type { FilterOption } from "@silverbulletmd/silverbullet/type/client";
import type { PageMeta } from "@silverbulletmd/silverbullet/type/index";
import { aliasEntriesOf } from "../../plug-api/lib/aliases.ts";

// PageMeta.lastModified is indexed as a local-time string (see
// space.ts:fileMetaToPageMeta / localDateString), not the epoch number the
// wire-level FileMeta and file:changed event hashes use. Parsing it back
// recovers a comparable number; a Date-Time string without a zone offset is
// parsed as local time per the ES spec, which is exactly how it was built.
export function parsePageMetaLastModified(
  lastModified: string,
): number | undefined {
  return lastModified ? Date.parse(lastModified) || undefined : undefined;
}

// Cached by page-list identity: rendering looks a page up for every link, and
// parsing every page's ref per link is O(links * pages).
let pageByPathCache: { pages: PageMeta[]; map: Map<string, PageMeta> } | null =
  null;

/** The pages by ref path; the first page wins, as with `allPages.find` */
export function pageByPath(allPages: PageMeta[]): Map<string, PageMeta> {
  if (pageByPathCache?.pages === allPages) {
    return pageByPathCache.map;
  }
  const map = new Map<string, PageMeta>();
  for (const p of allPages) {
    const path = parseToRef(p.ref)?.path;
    if (path !== undefined && !map.has(path)) {
      map.set(path, p);
    }
  }
  pageByPathCache = { pages: allPages, map };
  return map;
}

let aliasIndexCache: { pages: PageMeta[]; index: AliasIndex } | null = null;

/**
 * The page aliases that resolve as link targets, cached by page-list identity
 * like {@link pageByPath}. Aspiring rows declare nothing, and meta pages are
 * left out by `aliasEntriesOf`.
 */
export function aliasIndex(allPages: PageMeta[]): AliasIndex {
  if (aliasIndexCache && aliasIndexCache.pages === allPages) {
    return aliasIndexCache.index;
  }
  const index = new AliasIndex(
    (allPages ?? [])
      .filter((p) => !p._isAspiring)
      .flatMap((p) =>
        aliasEntriesOf({ name: p.name, aliases: p.aliases, tags: p.tags }),
      ),
  );
  aliasIndexCache = { pages: allPages, index };
  return index;
}

/**
 * The rows and hint of the "Which page?" picker shown when a name matches
 * several pages. Each row carries the page's `path`.
 */
export function whichPagePicker(
  link: string,
  candidates: Path[],
): {
  label: string;
  options: (FilterOption & { path: Path })[];
  helpText: string;
} {
  return {
    label: "Which page?",
    options: candidates.map((path) => ({
      name: getNameFromPath(path),
      description: folderName(path) || "space root",
      path,
    })),
    helpText: `“${link}” matches ${candidates.length} pages. Pick the one to open.`,
  };
}
