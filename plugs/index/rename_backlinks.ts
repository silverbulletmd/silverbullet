import type { Path } from "@silverbulletmd/silverbullet/lib/ref";
import {
  BasenameIndex,
  resolvePath,
} from "@silverbulletmd/silverbullet/lib/resolve_path";
import { isMetaTag } from "@silverbulletmd/silverbullet/lib/tags";
import {
  editor,
  index,
  lua,
  space,
  system,
} from "@silverbulletmd/silverbullet/syscalls";
import {
  isInvalidAliasesValue,
  normalizeAliases,
} from "../../plug-api/lib/aliases.ts";
import type { ChooseOptions } from "../../plug-api/syscalls/editor.ts";
import { loadAliasIndex } from "./alias_index.ts";
import { extractFrontmatter, patchFrontmatter } from "./api.ts";
import { isPagePath, pageNameOf, type RenamePlan } from "./rename_plan.ts";

/**
 * What a rename does about linking pages it can't rewrite: ask the user,
 * keep each old name as an alias of the moved page, rename anyway (those
 * links break), or rename nothing.
 */
export type UnwritableBacklinksMode = "ask" | "alias" | "ignore" | "cancel";

/** Keys are the moved files' old paths. */
export type BacklinkCheck = {
  /** Old path → names of the linking pages that can't be rewritten. */
  unwritable: Map<string, string[]>;
  /** Old path → why its old name can't be kept as an alias (Markdown). */
  aliasBlocked: Map<string, string>;
};

/** What a rename settled on for unwritable linking pages. */
export type UnwritableDecision = "alias" | "ignore";

/** A check that found nothing: every linking page can be rewritten. */
export function noUnwritable(): BacklinkCheck {
  return { unwritable: new Map(), aliasBlocked: new Map() };
}

const maxListedPages = 5;

function displayName(path: string): string {
  return isPagePath(path) ? pageNameOf(path) : path;
}

/**
 * Finds the pages a rename would have to rewrite but can't (a read-only space,
 * or a page whose `perm` is `ro`), and for each moved file with such pages
 * whether its old name could be kept as an alias. Links that reach a moved
 * page through an alias are never rewritten, so they don't count.
 */
export async function checkUnwritableBacklinks(
  plan: RenamePlan,
  existing: Set<string>,
): Promise<BacklinkCheck> {
  const check = noUnwritable();

  // Linking page → moved old paths its (non-alias) links point at
  const linksByPage = new Map<string, Set<string>>();
  for (const [page, relations] of plan.relationsByPage) {
    if (plan.renames.has(`${page}.md`)) continue;
    for (const rel of relations) {
      if (rel.toAlias !== undefined) continue;
      const movedPath = movedPathOf(plan.renames, rel.to);
      if (movedPath === undefined) continue;
      if (!linksByPage.has(page)) linksByPage.set(page, new Set());
      linksByPage.get(page)!.add(movedPath);
    }
  }
  if (linksByPage.size === 0) {
    return check;
  }

  const movedPages = [...plan.renames.keys()]
    .filter(isPagePath)
    .map(displayName);
  const names: Record<string, true> = {};
  for (const name of [...linksByPage.keys(), ...movedPages]) {
    names[name] = true;
  }
  const pageObjects = await index.queryLuaObjects<{
    name: string;
    perm?: string;
    tags?: string[];
  }>(
    "page",
    {
      objectVariable: "_",
      where: await lua.parseExpression(`names[_.name]`),
    },
    { names },
  );
  const pageByName = new Map(pageObjects.map((p) => [p.name, p]));

  const readOnlySpace = (await system.getMode()) === "ro";
  for (const [page, movedPaths] of linksByPage) {
    if (!readOnlySpace && pageByName.get(page)?.perm !== "ro") continue;
    for (const movedPath of movedPaths) {
      if (!check.unwritable.has(movedPath)) {
        check.unwritable.set(movedPath, []);
      }
      check.unwritable.get(movedPath)!.push(page);
    }
  }
  for (const pages of check.unwritable.values()) {
    pages.sort();
  }
  if (check.unwritable.size === 0) {
    return check;
  }

  // The space as it will be once the batch is done, minus the moved pages'
  // own aliases: does an old name still reach some other page?
  const postIndex = new BasenameIndex();
  postIndex.rebuild(existing);
  for (const oldPath of plan.renames.keys()) postIndex.delete(oldPath);
  for (const newPath of plan.renames.values()) postIndex.add(newPath);
  const aliasesWithoutMoved = await loadAliasIndex({
    exclude: [...plan.renames.keys()].filter(isPagePath).map(pageNameOf),
  });

  for (const oldPath of check.unwritable.keys()) {
    const oldName = displayName(oldPath);
    if (!isPagePath(oldPath) || !isPagePath(plan.renames.get(oldPath)!)) {
      check.aliasBlocked.set(
        oldPath,
        `**${oldName}** is a document, so its old name can't be kept as an alias.`,
      );
      continue;
    }
    const tags = pageByName.get(oldName)?.tags ?? [];
    if (tags.some(isMetaTag)) {
      check.aliasBlocked.set(
        oldPath,
        `**${oldName}** is a meta page, so its aliases don't work as links.`,
      );
      continue;
    }
    const resolved = resolvePath(
      oldPath as Path,
      "" as Path,
      postIndex,
      aliasesWithoutMoved,
    );
    // Still reaching the moved page itself (a folder move keeps a qualified
    // link's suffix) is fine: the alias only makes that explicit.
    if (resolved.exists && resolved.path !== plan.renames.get(oldPath)) {
      check.aliasBlocked.set(
        oldPath,
        `**${oldName}** can't be kept as an alias: \`[[${oldName}]]\` would then open ${displayName(resolved.path)}.`,
      );
    }
  }
  return check;
}

/** The old path of the moved file a relation target `to` names, if any. */
function movedPathOf(
  renames: Map<string, string>,
  to: string,
): string | undefined {
  if (renames.has(`${to}.md`)) return `${to}.md`;
  if (renames.has(to)) return to;
  return undefined;
}

function pageList(pages: string[]): string {
  const lines = pages.slice(0, maxListedPages).map((page) => `* [[${page}]]`);
  if (pages.length > maxListedPages) {
    lines.push(`* and ${pages.length - maxListedPages} more`);
  }
  return lines.join("\n");
}

function pagesLinkHere(count: number): string {
  return count === 1
    ? "1 page links here but can't be updated:"
    : `${count} pages link here but can't be updated:`;
}

/**
 * The `editor.choose` options asking what to do about the unwritable pages
 * `check` found. `confirmSummary`, from a folder or prefix move, opens the
 * message, so the user answers one dialog for the whole move.
 */
export function renameDialog(
  check: BacklinkCheck,
  confirmSummary?: string,
): ChooseOptions {
  const moved = [...check.unwritable.keys()];
  const aliasPossible = moved.some((path) => !check.aliasBlocked.has(path));
  const paragraphs: string[] = [];
  if (confirmSummary) paragraphs.push(confirmSummary);

  if (moved.length === 1) {
    const [oldPath] = moved;
    const pages = check.unwritable.get(oldPath)!;
    paragraphs.push(pagesLinkHere(pages.length), pageList(pages));
    const blocked = check.aliasBlocked.get(oldPath);
    paragraphs.push(
      blocked === undefined
        ? `Their links will break unless **${displayName(oldPath)}** stays an alias of the renamed page.`
        : `Their links will break. ${blocked}`,
    );
  } else {
    for (const oldPath of moved) {
      const pages = check.unwritable.get(oldPath)!;
      paragraphs.push(
        `**${displayName(oldPath)}**: ${pagesLinkHere(pages.length)}`,
        pageList(pages),
      );
      const blocked = check.aliasBlocked.get(oldPath);
      if (blocked !== undefined) paragraphs.push(blocked);
    }
    paragraphs.push(
      aliasPossible
        ? "Their links will break unless the old names stay aliases of the renamed pages."
        : "Their links will break.",
    );
  }

  const title =
    moved.length === 1
      ? `Rename "${displayName(moved[0])}"`
      : `Rename ${moved.length} files`;
  const choices: ChooseOptions["choices"] = aliasPossible
    ? [
        { id: "cancel", label: "Cancel" },
        { id: "ignore", label: "Rename anyway", destructive: true },
        { id: "alias", label: "Rename, keep alias", default: true },
      ]
    : [
        // With no alias to keep, Enter must not mean "break the links"
        { id: "cancel", label: "Cancel", default: true },
        { id: "ignore", label: "Rename anyway", destructive: true },
      ];
  return { title, message: paragraphs.join("\n\n"), choices };
}

/**
 * Adds each moved page's old name to its `aliases` frontmatter, keeping the
 * aliases it already has and dropping any alias equal to its new name. A
 * page whose `aliases` is not a list is left untouched and reported.
 * @param moves `[oldPath, newPath]` pairs of pages already renamed
 * @returns the pages that could not be updated
 */
export async function addOldNamesAsAliases(
  moves: [string, string][],
): Promise<{ path: string; error: string }[]> {
  const failures: { path: string; error: string }[] = [];
  for (const [oldPath, newPath] of moves) {
    const oldName = displayName(oldPath);
    const newName = displayName(newPath);
    try {
      const text = await space.readPage(newName);
      const { frontmatter } = await extractFrontmatter(text);
      if (isInvalidAliasesValue(frontmatter.aliases)) {
        // Lint reports a non-list value; replacing it would silently drop
        // what the user wrote there.
        throw new Error("its `aliases` value is not a list");
      }
      const aliases = normalizeAliases(frontmatter.aliases).filter(
        (alias) => alias !== newName,
      );
      if (!aliases.includes(oldName)) aliases.push(oldName);
      const patched = await patchFrontmatter(text, [
        { op: "set-key", path: "aliases", value: aliases },
      ]);
      if (patched !== text) {
        await space.writePage(newName, patched);
      }
    } catch (e: any) {
      failures.push({
        path: newPath,
        error: `could not keep "${oldName}" as an alias: ${e.message}`,
      });
    }
  }
  return failures;
}

/**
 * Settles what a rename does about unwritable linking pages: the one place a
 * rename talks to the user once it is planned. "ask" shows the rename dialog,
 * which also carries `confirmSummary`; with nothing to ask about,
 * `confirmSummary` is shown on its own.
 * @returns the decision, or undefined to rename nothing
 */
export async function decideUnwritable(
  check: BacklinkCheck,
  mode: UnwritableBacklinksMode,
  confirmSummary?: string,
): Promise<UnwritableDecision | undefined> {
  const count = unwritableCount(check);
  if (count > 0 && mode === "ask") {
    const choice = await editor.choose(renameDialog(check, confirmSummary));
    return choice === "alias" || choice === "ignore" ? choice : undefined;
  }
  if (count > 0 && mode === "cancel") {
    await editor.flashNotification(
      `Rename canceled: ${pagesCount(count)} that can't be updated ${count === 1 ? "links" : "link"} to the renamed files`,
      "error",
    );
    return undefined;
  }
  if (
    confirmSummary !== undefined &&
    !(await editor.confirm(confirmSummary, { destructive: true }))
  ) {
    return undefined;
  }
  const aliasPossible = [...check.unwritable.keys()].some(
    (path) => !check.aliasBlocked.has(path),
  );
  return mode === "alias" && aliasPossible ? "alias" : "ignore";
}

/** Every linking page the rename can't rewrite, so leaves alone. */
export function unwritablePages(check: BacklinkCheck): Set<string> {
  return new Set([...check.unwritable.values()].flat());
}

/**
 * Keeps the old name of each renamed page some unwritable page links to as an
 * alias, adding any failure to `result.failures`.
 * @returns the old names kept
 */
export async function keepOldNames(
  result: {
    renamed: { from: string; to: string }[];
    failures: { path: string; error: string }[];
  },
  check: BacklinkCheck,
): Promise<string[]> {
  const moves: [string, string][] = result.renamed
    .filter(
      ({ from }) => check.unwritable.has(from) && !check.aliasBlocked.has(from),
    )
    .map(({ from, to }) => [from, to]);
  const failures = await addOldNamesAsAliases(moves);
  result.failures.push(...failures);
  const failed = new Set(failures.map(({ path }) => path));
  return moves
    .filter(([, to]) => !failed.has(to))
    .map(([from]) => displayName(from));
}

/**
 * The rename notification's account of unwritable linking pages: the old
 * names kept as aliases, and how many pages still link to an old name.
 */
export function unwritableOutcome(
  check: BacklinkCheck,
  decision: UnwritableDecision,
  keptAliases: string[],
): string {
  const kept = new Set(keptAliases.map((name) => `${name}.md`));
  // Pages whose links to a moved file now break: every unwritable one, save
  // those linking only to pages that kept their old name
  const stillBroken = unwritableCount(check, (path) => !kept.has(path));
  let outcome = "";
  if (decision === "alias" && keptAliases.length === 1) {
    outcome = `, kept "${keptAliases[0]}" as an alias`;
  } else if (decision === "alias" && keptAliases.length > 1) {
    outcome = `, kept ${keptAliases.length} old names as aliases`;
  }
  if (stillBroken > 0) {
    outcome = `${outcome}, ${pagesCount(stillBroken)} still ${stillBroken === 1 ? "links" : "link"} to the old name`;
  }
  return outcome;
}

/** Distinct linking pages the rename can't rewrite, among the moved files `include` accepts. */
function unwritableCount(
  check: BacklinkCheck,
  include: (path: string) => boolean = () => true,
): number {
  const pages = new Set<string>();
  for (const [path, linking] of check.unwritable) {
    if (include(path)) for (const page of linking) pages.add(page);
  }
  return pages.size;
}

function pagesCount(count: number): string {
  return count === 1 ? "1 read-only page" : `${count} read-only pages`;
}
