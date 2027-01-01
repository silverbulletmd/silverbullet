import { notFoundError } from "@silverbulletmd/silverbullet/constants";
import { race, sleep } from "@silverbulletmd/silverbullet/lib/async";
import { hashSHA256 } from "@silverbulletmd/silverbullet/lib/crypto";
import {
  linkWriteFormat,
  writtenLinkText,
} from "@silverbulletmd/silverbullet/lib/link_write";
import { isValidPath, parseToRef } from "@silverbulletmd/silverbullet/lib/ref";
import { BasenameIndex } from "@silverbulletmd/silverbullet/lib/resolve_path";
import type { ParseTree } from "@silverbulletmd/silverbullet/lib/tree";
import {
  addParentPointers,
  findNodeOfType,
  findParentMatching,
  nodeAtPos,
} from "@silverbulletmd/silverbullet/lib/tree";
import {
  editor,
  events,
  markdown,
  mq,
  space,
} from "@silverbulletmd/silverbullet/syscalls";
import { findRenameConflict, shouldDeleteOldPath } from "./refactor_case.ts";
import { spliceReference } from "./refactor_splice.ts";
import { applySplices, type Splice, yamlRegions } from "./refactor_yaml.ts";
import {
  getTextualBackRelations,
  isWikiLinkAt,
  type RelationObject,
} from "./relation.ts";
import {
  type BacklinkCheck,
  checkUnwritableBacklinks,
  decideUnwritable,
  keepOldNames,
  noUnwritable,
  type UnwritableBacklinksMode,
  unwritableOutcome,
  unwritablePages,
} from "./rename_backlinks.ts";
import {
  emptyPlan,
  isPagePath,
  pageNameOf,
  planRenames,
  type RenamePlan,
  renamedTarget,
} from "./rename_plan.ts";
import { requalifyCollisions } from "./requalify.ts";

/**
 * Renames a single page.
 * @param cmdDef Optional command arguments
 * @param cmdDef.oldPage The current name of the page to rename. Defaults to
 *   the current page selected in the editor.
 * @param cmdDef.page The name to rename the page to. If not provided the
 *   user will be prompted to enter a new name.
 * @param cmdDef.onUnwritableBacklinks What to do about linking pages that
 *   can't be rewritten; defaults to "ignore". Interactive callers pass "ask".
 * @returns True if the rename succeeded; otherwise, false.
 */
export async function renamePageCommand(cmdDef: any) {
  const oldName: string = cmdDef.oldPage || (await editor.getCurrentPage());
  let newName: string =
    cmdDef.page || (await editor.prompt(`Rename ${oldName} to:`, oldName));
  if (newName === undefined) {
    return false;
  }
  newName = newName.trim();
  if (newName === "") {
    void editor.flashNotification(
      "Must provide a non-empty page title.",
      "error",
    );
    return false;
  }
  const pageList: [string, string][] = [[`${oldName}.md`, `${newName}.md`]];
  return await batchRenameFiles(pageList, {
    onUnwritableBacklinks: cmdDef.onUnwritableBacklinks,
  });
}

export async function renamePageLinkCommand(cmdDef?: {
  onUnwritableBacklinks?: UnwritableBacklinksMode;
}) {
  const mdTree = await markdown.parseMarkdown(await editor.getText());
  const link = nodeAtPos(mdTree, await editor.getCursor());
  if (!link) {
    console.error("No link found at cursor position...");
    return;
  }
  addParentPointers(mdTree);
  let node: ParseTree | null = link;
  if (node.type !== "WikiLink") {
    node = findParentMatching(node, (t) => t.type === "WikiLink");
    if (!node) {
      console.error("No link found at cursor position");
      return;
    }
  }
  const wikiLinkPage = findNodeOfType(node, "WikiLinkPage");
  if (!wikiLinkPage) {
    console.error("No link found at cursor position");
    return;
  }
  const oldName = wikiLinkPage.children![0].text!;

  let newName = await editor.prompt(`Rename ${oldName} to:`, oldName);
  if (newName === undefined) {
    return false;
  }
  newName = newName.trim();
  if (newName === "") {
    void editor.flashNotification(
      "Must provide a non-empty page title.",
      "error",
    );
    return false;
  }
  const pageList: [string, string][] = [[`${oldName}.md`, `${newName}.md`]];
  await batchRenameFiles(pageList, {
    onUnwritableBacklinks: cmdDef?.onUnwritableBacklinks,
  });
}

/**
 * Renames a single document.
 * @param cmdDef Optional command arguments
 * @param cmdDef.oldDocument The current name of the document to rename.
 * @param cmdDef.document The name to rename the document to. If not provided the
 *   user will be prompted to enter a new name.
 * @param cmdDef.onUnwritableBacklinks What to do about linking pages that
 *   can't be rewritten; defaults to "ignore".
 * @returns True if the rename succeeded; otherwise, false.
 */
export async function renameDocumentCommand(cmdDef: any) {
  const oldName: string = cmdDef.oldDocument || (await editor.getCurrentPath());
  let newName: string =
    cmdDef.document || (await editor.prompt(`Rename ${oldName} to:`, oldName));
  if (newName === undefined) {
    return false;
  }
  newName = newName.trim();
  if (newName === "") {
    void editor.flashNotification(
      "Must provide a non-empty document name.",
      "error",
    );
    return false;
  }
  const pageList: [string, string][] = [[oldName, newName]];
  await batchRenameFiles(pageList, {
    onUnwritableBacklinks: cmdDef.onUnwritableBacklinks,
  });
  return true;
}

/** How long a rename waits for the index to catch up before going ahead. */
const indexCatchUpTimeoutMs = 10_000;

/** Old page names of the batch running now, and the names they move to. */
const pagesLeaving = new Set<string>();
const pagesArriving = new Set<string>();

/**
 * Whether `pageName` is a page a rename is moving away from right now. While
 * both copies exist that is not a name collision to requalify.
 */
export function isLeavingByRename(pageName: string): boolean {
  return pagesLeaving.has(pageName);
}

/**
 * Whether `pageName` is being written by a rename right now. Requalifying it
 * then would race the rename's own link rewrites, so the rename requalifies
 * every page it wrote once it is done.
 */
export function isArrivingByRename(pageName: string): boolean {
  return pagesArriving.has(pageName);
}

export type BatchRenameOptions = {
  /** What to do about linking pages the rename can't rewrite. Defaults to
   * "ignore", so scripted renames never prompt. */
  onUnwritableBacklinks?: UnwritableBacklinksMode;
  /** Asks the user to confirm the batch with this text first. When there are
   * unwritable linking pages and the mode is "ask", the rename dialog shows
   * it instead, so the user answers exactly one dialog. */
  confirmSummary?: string;
};

/**
 * Renames any amount of files, updating every link to and inside them.
 * Page paths carry their `.md` extension.
 *
 * The whole batch is planned from one index snapshot before any file is
 * touched: writing a page only queues it for reindexing while deleting one
 * clears it at once, so asking the index between renames misses the links of
 * pages renamed earlier in the same batch.
 * @param fileList An array of tuples containing [FileToBeRenamed, NewFileName]
 * @returns True if every file was renamed; otherwise, false.
 */
export async function batchRenameFiles(
  fileList: [string, string][],
  { onUnwritableBacklinks = "ignore", confirmSummary }: BatchRenameOptions = {},
): Promise<boolean> {
  // Only the "ask" dialog can carry the batch's confirmation, and it needs the
  // plan first. Every other mode asks before any work, so a cancel costs nothing.
  const foldConfirmation = onUnwritableBacklinks === "ask";
  if (confirmSummary !== undefined && !foldConfirmation) {
    // Never ask about a move that can't happen: prepareRename refuses it too,
    // but only after the question
    try {
      if (await refuseReadOnlySources(fileList, await listFilePerms())) {
        return false;
      }
    } catch (e: any) {
      await editor.flashNotification(e.message, "error");
      return false;
    }
    if (!(await editor.confirm(confirmSummary, { destructive: true }))) {
      return false;
    }
  }

  const prepared = await prepareRename(fileList);
  if (prepared === undefined) {
    return false;
  }
  const { plan, check } = prepared;
  const decision = await decideUnwritable(
    check,
    onUnwritableBacklinks,
    foldConfirmation ? confirmSummary : undefined,
  );
  if (decision === undefined) {
    return false;
  }
  if (plan.renames.size === 0) {
    return true;
  }
  if (!prepared.indexCaughtUp) {
    // Told once the user has decided, so it never stands in for the question
    await editor.flashNotification(
      "Indexing is still catching up: links in recently changed pages may not be updated",
      "error",
    );
  }

  const currentPage = await editor.getCurrentPage();
  const currentPath = await editor.getCurrentPath();
  const result = await executeRenamePlan(plan, unwritablePages(check));
  const keptAliases =
    decision === "alias" ? await keepOldNames(result, check) : [];

  if (result.renamed.length > 0) {
    // Listeners (the space tree's saved order, say) follow these file paths.
    await events.dispatchEvent("file:renamed", result.renamed);
  }

  const indexCaughtUp = await awaitIndexCatchUp();
  for (const { to } of result.renamed) {
    if (isPagePath(to) && indexCaughtUp) {
      await requalifyCollisions(pageNameOf(to));
    }
  }

  const movedCurrent = result.renamed.find(
    ({ from }) =>
      from === currentPath ||
      (isPagePath(from) && pageNameOf(from) === currentPage),
  );
  if (movedCurrent) {
    await editor.navigate(
      isPagePath(movedCurrent.to)
        ? pageNameOf(movedCurrent.to)
        : movedCurrent.to,
      true,
    );
  }

  await reportRenames(
    plan,
    result,
    unwritableOutcome(check, decision, keptAliases),
  );
  return result.failures.length === 0;
}

type FilePerm = "ro" | "rw";

/**
 * Every existing file's path (pages with their `.md`) with its permission, as
 * the listing reports it: `"ro"` for a file in a read-only folder, say.
 */
async function listFilePerms(): Promise<Map<string, FilePerm>> {
  const [documents, pages] = await Promise.all([
    space.listDocuments(),
    space.listPages(),
  ]);
  return new Map([
    ...documents.map((doc) => [doc.name, doc.perm] as const),
    ...pages.map((page) => [`${page.name}.md`, page.perm] as const),
  ]);
}

/**
 * Refuses a batch that would move a file the user can only read (one in a
 * read-only folder, say) before anything is written: the copy would land but
 * the original couldn't be deleted, leaving two. Moving *into* a read-only
 * folder needs no check here, as writing the copy fails first. Sources missing
 * from `perms` don't exist, and the batch skips them.
 * @returns true when the batch was refused (the user is told why)
 */
async function refuseReadOnlySources(
  fileList: [string, string][],
  perms: Map<string, FilePerm>,
): Promise<boolean> {
  const readOnly = fileList.find(
    ([oldPath, newPath]) =>
      oldPath.trim() !== newPath.trim() && perms.get(oldPath) === "ro",
  );
  if (readOnly === undefined) {
    return false;
  }
  const [oldPath] = readOnly;
  const name = isPagePath(oldPath) ? pageNameOf(oldPath) : oldPath;
  await editor.flashNotification(
    `You can only read ${name}, so it can't be renamed`,
    "error",
  );
  return true;
}

/**
 * Validates a batch and plans it from one index snapshot, with the linking
 * pages it can't rewrite. Files whose name doesn't change or that don't exist
 * are dropped, so the plan may move nothing.
 * A batch moving a file the user can only read is refused whole.
 * @returns undefined when the batch is invalid (the user is told why)
 */
async function prepareRename(
  fileList: [string, string][],
): Promise<
  { plan: RenamePlan; check: BacklinkCheck; indexCaughtUp: boolean } | undefined
> {
  await editor.save();

  fileList = fileList.filter(([oldName, newName]) => {
    if (oldName.trim() === newName.trim()) {
      console.log(`${oldName}'s name unchanged, skipping`);
      return false;
    }
    return true;
  });
  if (fileList.length === 0) {
    return { plan: emptyPlan(), check: noUnwritable(), indexCaughtUp: true };
  }

  let perms: Map<string, FilePerm>;
  let indexCaughtUp: boolean;
  try {
    // Compares against the file list rather than probing with getFileMeta: on
    // a case-insensitive filesystem a probe for `oldname.md` resolves the
    // existing `OldName.md`, which made every case-only rename impossible.
    perms = await listFilePerms();
    const existingPaths = [...perms.keys()];
    // Backlinks come from the index. Listing just queued any files changed
    // outside the editor (a sync, a git pull) for reindexing; until that is
    // done the index still holds their old links, and the rename would skip
    // them silently.
    indexCaughtUp = await awaitIndexCatchUp();

    for (const [oldName, newName] of fileList) {
      // It's a FILEname not a PAGEname.
      if (!isValidPath(newName)) {
        throw new Error(`Name invalid: ${newName}`);
      }
      const conflict = findRenameConflict(existingPaths, oldName, newName);
      if (conflict === newName) {
        throw new Error(
          `${newName} already exists, cannot rename to existing file.`,
        );
      } else if (conflict !== undefined) {
        throw new Error(
          `${newName} differs only in casing from ${conflict}, cannot rename.`,
        );
      }
    }
  } catch (e: any) {
    await editor.flashNotification(e.message, "error");
    return undefined;
  }

  const existing = new Set(perms.keys());
  fileList = fileList.filter(([oldName]) => {
    if (existing.has(oldName)) return true;
    console.log(`${oldName} does not exist, skipping`);
    return false;
  });
  if (fileList.length === 0) {
    return { plan: emptyPlan(), check: noUnwritable(), indexCaughtUp };
  }

  if (await refuseReadOnlySources(fileList, perms)) {
    return undefined;
  }

  const plan = await planRenames(fileList, existing);
  return {
    plan,
    check: await checkUnwritableBacklinks(plan, existing),
    indexCaughtUp,
  };
}

/** Waits for the index queue to drain, for at most `indexCatchUpTimeoutMs`. */
function awaitIndexCatchUp(): Promise<boolean> {
  return race([
    mq.awaitEmptyQueue("indexQueue").then(() => true),
    sleep(indexCatchUpTimeoutMs).then(() => false),
  ]);
}

type RenameResult = {
  /**
   * `sourceHash` is the sha256 of the page text the rename copied, which lets
   * another editor with the old page open find the version it shares with
   * the new one.
   */
  renamed: { from: string; to: string; sourceHash?: string }[];
  failures: { path: string; error: string }[];
  linksUpdated: number;
  pagesUpdated: number;
};

/** Linking pages a rename updates at once: enough to hide read/write latency
 * without flooding the space with concurrent writes. */
const renameLinkConcurrency = 8;

/** Runs `fn` over `items`, at most `limit` at a time. */
async function runConcurrently<T>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      await fn(items[index]);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
}

/** Moves each file and rewrites each linking page once, collecting failures. */
async function executeRenamePlan(
  plan: RenamePlan,
  /** Linking pages to leave alone, because the rename can't write them. */
  skip: Set<string>,
): Promise<RenameResult> {
  const { renames, relationsByPage } = plan;
  const result: RenameResult = {
    renamed: [],
    failures: [],
    linksUpdated: 0,
    pagesUpdated: 0,
  };
  const linkingPages = [...relationsByPage.keys()].filter(
    (page) => !renames.has(`${page}.md`) && !skip.has(page),
  );
  const total = renames.size + linkingPages.length;
  const showProgress = renames.size > 1;
  let done = 0;
  const step = async () => {
    done++;
    if (showProgress) {
      await showRenameProgress(Math.round((done / total) * 100));
    }
  };

  for (const [oldPath, newPath] of renames) {
    if (isPagePath(oldPath) && isPagePath(newPath)) {
      pagesLeaving.add(pageNameOf(oldPath));
      pagesArriving.add(pageNameOf(newPath));
    }
  }
  try {
    for (const [oldPath, newPath] of renames) {
      let sourceHash: string | undefined;
      try {
        if (isPagePath(oldPath) && isPagePath(newPath)) {
          const oldName = pageNameOf(oldPath);
          const newName = pageNameOf(newPath);
          const original = await space.readPage(oldName);
          sourceHash = await hashSHA256(original);
          const text = await rewrittenText(
            plan,
            oldName,
            newName,
            result,
            original,
          );
          await space.writePage(newName, text);
        } else {
          await space.writeDocument(newPath, await space.readDocument(oldPath));
        }
      } catch (e: any) {
        result.failures.push({ path: oldPath, error: e.message });
        await step();
        continue;
      }
      try {
        await deleteRenamedFrom(oldPath, newPath);
        result.renamed.push({ from: oldPath, to: newPath, sourceHash });
      } catch (e: any) {
        result.failures.push({
          path: oldPath,
          error: `copied to ${newPath}, but the original could not be removed: ${e.message}`,
        });
      }
      await step();
    }

    // Links to a file that couldn't move keep pointing where it still is
    const failed = new Set(result.failures.map(({ path }) => path));
    const linkPlan: RenamePlan =
      failed.size === 0
        ? plan
        : {
            ...plan,
            renames: new Map(
              [...renames].filter(([oldPath]) => !failed.has(oldPath)),
            ),
          };
    await runConcurrently(linkingPages, renameLinkConcurrency, async (page) => {
      try {
        const original = await space.readPage(page);
        const text = await rewrittenText(
          linkPlan,
          page,
          page,
          result,
          original,
        );
        // Nothing changed (every splice was a no-op): don't churn the file's
        // mtime with a byte-identical write.
        if (text !== original) {
          await space.writePage(page, text);
        }
      } catch (e: any) {
        result.failures.push({
          path: `${page}.md`,
          error: `links not updated: ${e.message}`,
        });
      }
      await step();
    });
  } finally {
    pagesLeaving.clear();
    pagesArriving.clear();
    if (showProgress) {
      await showRenameProgress(undefined);
    }
  }
  return result;
}

/** The indicator is cosmetic: a host without it must not fail a rename. */
async function showRenameProgress(percentage: number | undefined) {
  try {
    if (percentage === undefined) {
      await editor.hideProgress("rename");
    } else {
      await editor.showProgress("rename", percentage);
    }
  } catch (e: any) {
    console.warn("Could not show rename progress", e.message);
  }
}

/**
 * `page`'s text with every planned relation in it spliced, as it should read
 * under its final name `finalName`.
 */
async function rewrittenText(
  plan: RenamePlan,
  page: string,
  finalName: string,
  result: RenameResult,
  text?: string,
): Promise<string> {
  text ??= await space.readPage(page);
  const relations = plan.relationsByPage.get(page) ?? [];
  const splices: Splice[] = [];
  for (const rel of relations) {
    // A link that reached the page through one of its aliases still does
    if (rel.toAlias !== undefined) continue;
    const target = renamedTarget(plan.renames, rel.to);
    // Wiki links are absolute, so only a renamed target changes them; a
    // relative Markdown link also changes when the page holding it moves.
    if (target === undefined && isWikiLinkAt(text, rel.range)) continue;
    const oldTargetPath = plan.renames.has(`${rel.to}.md`)
      ? `${rel.to}.md`
      : rel.to;
    splices.push({
      range: rel.range,
      apply: (text) =>
        spliceReference({
          text,
          range: rel.range,
          oldName: rel.to,
          newName: target ?? rel.to,
          newWikiName:
            target === undefined
              ? undefined
              : plan.wikiNames.get(oldTargetPath),
          pageToEdit: finalName,
        }),
    });
  }
  if (splices.length === 0) {
    return text;
  }
  const regions = yamlRegions(await markdown.parseMarkdown(text));
  const applied = applySplices(text, splices, regions);
  if (applied.changed > 0) {
    result.linksUpdated += applied.changed;
    result.pagesUpdated++;
  }
  return applied.text;
}

/** Removes the file a rename copied from, unless it is the copy itself. */
async function deleteRenamedFrom(oldPath: string, newPath: string) {
  // A server-side re-case can fail (a Windows sharing violation, a symlinked
  // folder), leaving the file under its old name — where deleting that name
  // would destroy the only copy. Only check for case-only renames: the check
  // itself is a full uncached `GET /.fs` plus an event storm.
  const existsExact =
    oldPath.toLowerCase() === newPath.toLowerCase()
      ? await existsWithExactCasing(newPath)
      : false;
  if (!shouldDeleteOldPath(oldPath, newPath, existsExact)) {
    return;
  }
  if (existsExact) {
    // A re-cased file still answers to its old casing on a case-insensitive
    // file system, so deleting it by page or document name (which first
    // looks it up) would register the old casing as a new file and index it
    // again, a page no later listing removes. Deleting the path drops it from
    // the client's file list and index without that lookup; the server
    // ignores a delete addressed to a stale casing.
    await space.deleteFile(oldPath);
    return;
  }
  if (isPagePath(oldPath)) {
    await space.deletePage(pageNameOf(oldPath));
  } else {
    await space.deleteDocument(oldPath);
  }
}

/** One notification for the batch, plus one listing whatever failed. */
async function reportRenames(
  plan: RenamePlan,
  result: RenameResult,
  /** Appended to the success message, e.g. which old names were kept. */
  outcome: string,
) {
  const display = (path: string) =>
    isPagePath(path) ? pageNameOf(path) : path;
  if (result.renamed.length === 1 && plan.renames.size === 1) {
    const [{ from, to }] = result.renamed;
    let message = `Renamed ${display(from)} to ${display(to)}`;
    if (result.linksUpdated > 0) {
      message = `${message}, updated ${result.linksUpdated} backlinks`;
    }
    await editor.flashNotification(`${message}${outcome}`, "info");
  } else if (result.renamed.length > 0) {
    let message = `Moved ${result.renamed.length} files`;
    if (result.linksUpdated > 0) {
      message = `${message}, updated ${result.linksUpdated} links in ${result.pagesUpdated} pages`;
    }
    await editor.flashNotification(`${message}${outcome}`, "info");
  }
  if (result.failures.length > 0) {
    const shown = result.failures
      .slice(0, 5)
      .map(({ path, error }) => `${display(path)}: ${error}`);
    if (result.failures.length > shown.length) {
      shown.push(`and ${result.failures.length - shown.length} more`);
    }
    console.error("Rename failures", result.failures);
    await editor.flashNotification(
      `Could not rename ${result.failures.length} files. ${shown.join("; ")}`,
      "error",
    );
  }
}

/**
 * Whether `path` exists under exactly this casing. `getFileMeta` can't answer
 * that — on a case-insensitive filesystem it resolves a differently-cased file
 * happily — but the file list reports real on-disk names.
 */
async function existsWithExactCasing(path: string): Promise<boolean> {
  if (isPagePath(path)) {
    const name = pageNameOf(path);
    return (await space.listPages()).some((page) => page.name === name);
  }
  return (await space.listDocuments()).some((doc) => doc.name === path);
}

/** Every page and document whose path starts with `prefix`, renamed to start
 * with `newPrefix` instead. */
async function filesUnderPrefix(
  prefix: string,
  newPrefix: string,
): Promise<[string, string][]> {
  const paths = [
    ...(await space.listPages()).map((page) => `${page.name}.md`),
    ...(await space.listDocuments()).map((doc) => doc.name),
  ];
  return paths
    .filter((path) => path.startsWith(prefix))
    .map((path) => [path, newPrefix + path.slice(prefix.length)]);
}

/** The confirmation asked once before a batch, naming what moves where. */
function batchSummary(summary: string, fileList: [string, string][]): string {
  const pages = fileList.filter(([path]) => isPagePath(path)).length;
  const documents = fileList.length - pages;
  const counts = [
    pages > 0 ? `${pages} ${pages === 1 ? "page" : "pages"}` : "",
    documents > 0
      ? `${documents} ${documents === 1 ? "document" : "documents"}`
      : "",
  ]
    .filter(Boolean)
    .join(" and ");
  return `${summary} This moves ${counts || "no files"} and updates links to them.`;
}

/**
 * Renames pages based on a prefix string.
 * @param cmdDef Optional command arguments
 * @param cmdDef.oldPrefix The prefix to rename from. If not provided the
 *   user will be prompted to enter a prefix.
 * @param cmdDef.newPrefix The prefix with which to replace the `oldPrefix`
 *   value. If not provided the user will be prompted to enter a new prefix.
 * @param cmdDef.disableConfirmation If false, the user will be prompted
 *   to confirm the rename action; Otherwise no confirmation dialog will
 *   be shown before renaming. Defaults to false. It never skips the
 *   question about linking pages that can't be updated.
 * @param cmdDef.onUnwritableBacklinks What to do about linking pages that
 *   can't be rewritten; defaults to "ignore".
 * @returns True if the rename succeeded; otherwise, false.
 */
export async function renamePrefixCommand(cmdDef: any) {
  const oldPrefix =
    cmdDef.oldPrefix ?? (await editor.prompt("Prefix to rename:", ""));
  if (oldPrefix === undefined) {
    return false;
  }
  // Note, we do *not* trim the old or new prefix input as the user may
  // actually want to add or remove white space. They can also input an empty
  // string for the new prefix to remove the old prefix.
  if (oldPrefix === "") {
    void editor.flashNotification("Must provide a non-empty prefix.", "error");
    return false;
  }
  const newPrefix =
    cmdDef.newPrefix ?? (await editor.prompt("New prefix:", oldPrefix));
  if (newPrefix === undefined) {
    return false;
  }

  const fileList = await filesUnderPrefix(oldPrefix, newPrefix);
  return await batchRenameFiles(fileList, {
    onUnwritableBacklinks: cmdDef.onUnwritableBacklinks,
    confirmSummary:
      cmdDef.disableConfirmation === true
        ? undefined
        : batchSummary(
            `Rename prefix "${oldPrefix}" to "${newPrefix}"?`,
            fileList,
          ),
  });
}

/**
 * Moves a folder, and the page of the same name when there is one, as one
 * batch after a single confirmation.
 * @param cmdDef.oldName The folder to move.
 * @param cmdDef.newName Where to move it.
 * @param cmdDef.withPage Whether the page named like the folder moves too.
 * @param cmdDef.onUnwritableBacklinks What to do about linking pages that
 *   can't be rewritten; defaults to "ignore".
 * @returns True if every file was moved; otherwise, false.
 */
export async function renameFolderCommand(cmdDef: {
  oldName: string;
  newName: string;
  withPage?: boolean;
  onUnwritableBacklinks?: UnwritableBacklinksMode;
}) {
  const { oldName, newName } = cmdDef;
  const fileList = await filesUnderPrefix(`${oldName}/`, `${newName}/`);
  if (cmdDef.withPage) {
    fileList.unshift([`${oldName}.md`, `${newName}.md`]);
  }
  const moved = await batchRenameFiles(fileList, {
    onUnwritableBacklinks: cmdDef.onUnwritableBacklinks,
    confirmSummary: batchSummary(
      `Move "${oldName}" to "${newName}"?`,
      fileList,
    ),
  });
  if (moved) await moveFolders(oldName, newName);
  return moved;
}

/**
 * Moving a folder's files leaves its folders behind, empty ones included:
 * recreates them under the new name, then removes the old ones. A no-op
 * where the space keeps no folders of its own.
 */
async function moveFolders(oldName: string, newName: string): Promise<void> {
  const folders = ((await space.listFolders()) ?? [])
    .filter((folder) => folder === oldName || folder.startsWith(`${oldName}/`))
    .sort((a, b) => a.split("/").length - b.split("/").length);
  for (const folder of folders) {
    await space.createFolder(newName + folder.slice(oldName.length));
  }
  for (const folder of folders.reverse()) {
    try {
      await space.deleteFolder(folder);
    } catch (e) {
      // Something that didn't move is still in it; leave it be
      console.warn("Kept folder after move", folder, e);
    }
  }
}

export async function extractToPageCommand() {
  const selection = await editor.getSelection();
  let text = await editor.getText();
  text = text.slice(selection.from, selection.to);

  const match = text.match("#{1,6}\\s+([^\n]*)");

  let newName;
  if (match) {
    newName = match[1];
  } else {
    newName = "new page";
  }
  newName = await editor.prompt(`New page title:`, newName);
  if (newName === undefined) {
    return false;
  }
  newName = newName.trim();
  if (newName === "") {
    void editor.flashNotification(
      "Must provide a non-empty page title.",
      "error",
    );
  }

  try {
    // This throws an error if the page does not exist, which we expect to be the case
    await space.getPageMeta(newName);
    throw new Error(
      `Page ${newName} already exists, cannot rename to existing page.`,
    );
  } catch (e: any) {
    if (e.message === notFoundError.message) {
      // Expected not found error, so we can continue
    } else {
      await editor.flashNotification(e.message, "error");
      throw e;
    }
  }
  await editor.replaceRange(selection.from, selection.to, `[[${newName}]]`);
  console.log("Writing new page to space");
  await space.writePage(newName, text);
  console.log("Navigating to new page");
  await editor.navigate(newName);
}

/** The link text a rename writes for `name`, with `vanishingName` on its way out. */
async function wikiLinkTextFor(
  name: string,
  vanishingName?: string,
): Promise<string> {
  const path = parseToRef(name)?.path;
  if (!path) {
    return name;
  }
  const writeFormat = await linkWriteFormat();

  const lookups = await space.lookupPaths([path]);
  const index = new BasenameIndex();
  index.rebuild([...(lookups[path]?.candidates ?? []), path]);

  const vanishingPath = vanishingName
    ? parseToRef(vanishingName)?.path
    : undefined;
  if (vanishingPath) {
    index.delete(vanishingPath);
  }

  return writtenLinkText(path, writeFormat, index);
}

/**
 * Updates backlinks across all pages
 * @param oldName Full path to old page/file
 * @param newName Full path to new page/file
 * @returns The number of references updated
 */
export async function updateBacklinks(
  oldName: string,
  newName: string,
  wikiNameOverride?: string,
  wikiLinksOnly = false,
): Promise<number> {
  const backRelations = await getTextualBackRelations(oldName);
  const newWikiName =
    wikiNameOverride ?? (await wikiLinkTextFor(newName, oldName));
  let updatedReferences = 0;

  // Group by page to edit entire page at once
  const byPage = backRelations.reduce(
    (group: Record<string, RelationObject[]>, rec) => {
      const { page } = rec;
      group[page] = group[page] ?? [];
      group[page].push(rec);
      return group;
    },
    {},
  );

  console.log("All pages containing backlinks", backRelations);
  for (const [pageToEdit, recsInPage] of Object.entries(byPage)) {
    if (pageToEdit === oldName) {
      continue;
    }

    const original = await space.readPage(pageToEdit);
    if (!original) {
      // Page likely does not exist, but at least we can skip it
      continue;
    }
    let text = original;

    const splices: Splice[] = [];
    for (const rec of recsInPage) {
      const range = rec.range;
      if (!range) continue;
      if (wikiLinksOnly && !isWikiLinkAt(text, range)) {
        continue;
      }
      splices.push({
        range,
        apply: (text) =>
          spliceReference({
            text,
            range,
            oldName,
            newName,
            newWikiName,
            pageToEdit,
          }),
      });
    }
    if (splices.length > 0) {
      const regions = yamlRegions(await markdown.parseMarkdown(text));
      const applied = applySplices(text, splices, regions);
      text = applied.text;
      updatedReferences += applied.changed;
    }
    // Nothing changed (every splice was a no-op): don't churn the file's
    // mtime with a byte-identical write.
    if (text !== original) {
      await space.writePage(pageToEdit, text);
    }
  }

  return updatedReferences;
}
