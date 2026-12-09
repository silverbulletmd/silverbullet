import {
  linkWriteFormat,
  writtenLinkText,
} from "@silverbulletmd/silverbullet/lib/link_write";
import type { Path } from "@silverbulletmd/silverbullet/lib/ref";
import { fileName, folderName } from "@silverbulletmd/silverbullet/lib/resolve";
import { BasenameIndex } from "@silverbulletmd/silverbullet/lib/resolve_path";
import { index, lua, space } from "@silverbulletmd/silverbullet/syscalls";
import {
  getTextualBackRelationsToAny,
  type RelationObject,
} from "./relation.ts";

/** A relation known to span page text, which is what a rewrite needs. */
type RangedRelation = RelationObject & { range: [number, number] };

export function isPagePath(path: string): boolean {
  return path.endsWith(".md");
}

export function pageNameOf(path: string): string {
  return path.slice(0, -3);
}

/** What a rename writes for one file: its new path and the relations to splice. */
export type RenamePlan = {
  /** Old path → new path, in the order the files are moved. */
  renames: Map<string, string>;
  /** Page holding the relations → those relations (ranges in its current text). */
  relationsByPage: Map<string, RangedRelation[]>;
  /** Renamed target → the link text a wiki link to it gets. */
  wikiNames: Map<string, string>;
};

export function emptyPlan(): RenamePlan {
  return {
    renames: new Map(),
    relationsByPage: new Map(),
    wikiNames: new Map(),
  };
}

/** Collects every file a batch moves and every relation it rewrites. */
export async function planRenames(
  fileList: [string, string][],
  existing: Set<string>,
): Promise<RenamePlan> {
  const renames = new Map<string, string>(fileList);

  // Pages whose folder changes: their relative links need recomputing, and
  // documents only they link to move along with them.
  const folderMovers = new Map<string, string>();
  for (const [oldPath, newPath] of fileList) {
    if (
      isPagePath(oldPath) &&
      isPagePath(newPath) &&
      folderName(oldPath) !== folderName(newPath)
    ) {
      folderMovers.set(pageNameOf(oldPath), pageNameOf(newPath));
    }
  }

  const movers: Record<string, true> = {};
  for (const name of folderMovers.keys()) movers[name] = true;
  const ownRelations =
    folderMovers.size === 0
      ? []
      : await index.queryLuaObjects<RangedRelation>(
          "relation",
          {
            objectVariable: "_",
            where: await lua.parseExpression(
              `movers[_.page] and _.toTag == "document" and _.range ~= nil`,
            ),
          },
          { movers },
        );
  const documentCandidates = new Map<string, string>();
  for (const rel of ownRelations) {
    const oldFolder = folderName(rel.page);
    if (
      folderName(rel.to) !== oldFolder ||
      renames.has(rel.to) ||
      !existing.has(rel.to)
    ) {
      continue;
    }
    const newFolder = folderName(folderMovers.get(rel.page)!);
    documentCandidates.set(
      rel.to,
      oldFolder.length === 0
        ? `${newFolder}/${rel.to}`
        : `${newFolder}${rel.to.slice(oldFolder.length)}`.replace(/^\//, ""),
    );
  }
  if (documentCandidates.size > 0) {
    const linkingPages = new Map<string, Set<string>>();
    for (const rel of await getTextualBackRelationsToAny(
      documentCandidates.keys(),
    )) {
      if (!linkingPages.has(rel.to)) linkingPages.set(rel.to, new Set());
      linkingPages.get(rel.to)!.add(rel.page);
    }
    for (const [document, newDocument] of documentCandidates) {
      const pages = linkingPages.get(document);
      if (pages?.size === 1 && !existing.has(newDocument)) {
        renames.set(document, newDocument);
      }
    }
  }

  const targets: Record<string, true> = {};
  for (const oldPath of renames.keys()) {
    targets[isPagePath(oldPath) ? pageNameOf(oldPath) : oldPath] = true;
  }
  // at-mentions are excluded: their range covers literal `@nickname` text,
  // which the rename never rewrites.
  const relations = await index.queryLuaObjects<RangedRelation>(
    "relation",
    {
      objectVariable: "_",
      where: await lua.parseExpression(
        `(targets[_.to] or movers[_.page]) and _.range ~= nil and _.kind ~= "co-mention" and _.kind ~= "at-mention" and _.toTag ~= "url" and _.toTag ~= "identity"`,
      ),
    },
    { targets, movers },
  );
  const relationsByPage = new Map<string, RangedRelation[]>();
  for (const rel of relations) {
    const isTarget = renamedTarget(renames, rel.to) !== undefined;
    if (!isTarget && !folderMovers.has(rel.page)) continue;
    if (!relationsByPage.has(rel.page)) relationsByPage.set(rel.page, []);
    relationsByPage.get(rel.page)!.push(rel);
  }

  return {
    renames,
    relationsByPage,
    wikiNames: await plannedWikiNames(renames),
  };
}

/** The name a relation target `to` (a page name or document path) moves to. */
export function renamedTarget(
  renames: Map<string, string>,
  to: string,
): string | undefined {
  const asPage = renames.get(`${to}.md`);
  if (asPage !== undefined) {
    return isPagePath(asPage) ? pageNameOf(asPage) : asPage;
  }
  return renames.get(to);
}

/**
 * The link text a wiki link to each renamed file gets, worked out against the
 * space as it will be once the whole batch is done.
 */
async function plannedWikiNames(
  renames: Map<string, string>,
): Promise<Map<string, string>> {
  const writeFormat = await linkWriteFormat();
  const newPaths = [...renames.values()];
  const lookups = await space.lookupPaths(newPaths);
  const wikiNames = new Map<string, string>();
  for (const [oldPath, newPath] of renames) {
    const basenames = new BasenameIndex();
    basenames.rebuild([
      ...(lookups[newPath]?.candidates ?? []),
      ...newPaths.filter((path) => fileName(path) === fileName(newPath)),
    ]);
    for (const leaving of renames.keys()) {
      basenames.delete(leaving);
    }
    basenames.add(newPath);
    wikiNames.set(
      oldPath,
      writtenLinkText(newPath as Path, writeFormat, basenames),
    );
  }
  return wikiNames;
}
