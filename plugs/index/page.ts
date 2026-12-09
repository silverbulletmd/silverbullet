import { getNameFromPath } from "@silverbulletmd/silverbullet/lib/ref";
import type { ParseTree } from "@silverbulletmd/silverbullet/lib/tree";
import { index, lua } from "@silverbulletmd/silverbullet/syscalls";
import type {
  ObjectValue,
  PageMeta,
} from "@silverbulletmd/silverbullet/type/index";
import {
  aliasEntriesOf,
  isInvalidAliasesValue,
  normalizeAliases,
} from "../../plug-api/lib/aliases.ts";
import { pageAliasObjects } from "./alias_index.ts";
import { isValidAnchorName } from "./anchor.ts";
import type { FrontMatter } from "./frontmatter.ts";
import { scheduleAliasInvalidation } from "./invalidate.ts";
import type { AspiringPageObject } from "./relation.ts";
import { updateITags } from "./tags.ts";

export async function indexPage(
  pageMeta: PageMeta,
  frontmatter: FrontMatter,
  _tree: ParseTree,
) {
  // Push them all into the page object
  // Note the order here, making sure that the actual page meta data overrules
  // any attempt to manually set built-in attributes like 'name' or 'lastModified'
  // pageMeta appears at the beginning and the end due to the ordering behavior of ojects in JS (making builtin attributes appear first)
  const combinedPageMeta: PageMeta = {
    ...pageMeta,
    ...frontmatter,
    ...pageMeta,
  };

  combinedPageMeta.tags = [...new Set([...(frontmatter.tags || [])])];

  combinedPageMeta.tag = "page";

  if (combinedPageMeta.aliases !== undefined) {
    if (isInvalidAliasesValue(combinedPageMeta.aliases)) {
      console.warn(
        "Aliases must be an array",
        combinedPageMeta.aliases,
        "falling back to empty array",
      );
    }
    combinedPageMeta.aliases = normalizeAliases(combinedPageMeta.aliases);
  }

  updateITags(combinedPageMeta, frontmatter);

  // The aliases this page answers to as a link target (none for meta pages).
  const aliasEntries = aliasEntriesOf(combinedPageMeta);

  // Make sure this page and its aliases are no (longer) in the aspiring pages
  // list
  // TODO: This can possibly done more optimally
  const aliasNames: Record<string, boolean> = {};
  for (const entry of aliasEntries) {
    aliasNames[getNameFromPath(entry.alias)] = true;
  }
  const aspiringPages = await index.queryLuaObjects<AspiringPageObject>(
    "aspiring-page",
    {
      objectVariable: "_",
      where: await lua.parseExpression(
        `_.name == pageRef or aliasNames[_.name]`,
      ),
    },
    { pageRef: pageMeta.name, aliasNames },
  );
  // A link these aliases now satisfy still records the alias as its target,
  // so its page needs re-indexing; with the aspiring record deleted below,
  // nothing else would find it. The rest of the alias change (links that now
  // resolve or stop resolving through these aliases) is worked out from the
  // linking pages' own records once indexing settles.
  scheduleAliasInvalidation(
    pageMeta.name,
    aliasEntries,
    aspiringPages.filter((a) => a.name !== pageMeta.name).map((a) => a.page),
  );
  await Promise.all(
    aspiringPages.map((aspiringPage) => {
      console.log("Deleting aspiring page", aspiringPage);
      return index.deleteObject(
        aspiringPage.page,
        "aspiring-page",
        aspiringPage.ref,
      );
    }),
  );

  // Page-level $anchor: when a page declares `$ref: <name>` in
  // frontmatter, emit a parallel anchor record so [[$name]] resolves
  // to this page. The page object's own ref (= page name) is left
  // untouched so existing page lookups keep working.
  const results: ObjectValue<any>[] = [combinedPageMeta];
  const frontmatterAnchor = (frontmatter as any).$ref;
  if (
    typeof frontmatterAnchor === "string" &&
    isValidAnchorName(frontmatterAnchor)
  ) {
    results.push({
      tag: "anchor",
      ref: frontmatterAnchor,
      page: pageMeta.name,
      hostTag: "page",
      pageLastModified: pageMeta.lastModified,
    });
  }

  results.push(...pageAliasObjects(pageMeta.name, aliasEntries));

  return results;
}

export async function loadPageObject(pageName?: string): Promise<PageMeta> {
  if (!pageName) {
    return {
      ref: "",
      name: "",
      tags: ["page"],
      lastModified: "",
      created: "",
    } as PageMeta;
  }
  return (
    (await index.getObjectByRef<PageMeta>(pageName, "page", pageName)) ||
    ({
      ref: pageName,
      name: pageName,
      tags: ["page"],
      lastModified: "",
      created: "",
    } as PageMeta)
  );
}
