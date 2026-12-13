import {
  isLibraryPage,
  libraryPageLua,
} from "@silverbulletmd/silverbullet/lib/library_pages";
import { isMetaTag } from "@silverbulletmd/silverbullet/lib/tags";
import type { Client } from "../../client.ts";
import { parseExpressionString } from "../../space_lua/parse.ts";
import { stdLibPrefix } from "../../spaces/constants.ts";
import { pinnedTags } from "./pins.ts";
import { buildTagList, type TagListSections } from "./tag_list.ts";

/**
 * The count of the `page` entry: content pages only, as the entry's list
 * shows them (its query reads the content scope). Library pages are not counted.
 */
async function contentPageCount(client: Client): Promise<number> {
  // The library filter runs in the Lua query, so library page names are never
  // sent back; the JS filter below is a guard on what comes back
  const names = await client.queryLuaObjects<string>("page", {
    objectVariable: "o",
    where: parseExpressionString(`not (${libraryPageLua("o")})`),
    select: parseExpressionString("o.name"),
  });
  return names.filter((n) => typeof n === "string" && !isLibraryPage(n)).length;
}

/**
 * The Data tab's tag list: tags used outside the standard library (as on
 * the Query tab), `meta/*` tags wherever they're used, every defined tag
 * including library ones, and their counts.
 */
export async function loadTagSections(
  client: Client,
): Promise<TagListSections | null> {
  // Before the index and scripts are in, the list would look empty rather than loading
  if (!client.fullIndexCompleted || !client.clientSystem.scriptsLoaded) {
    return null;
  }
  const rows = await client.queryLuaObjects<{
    tag?: string;
    name?: unknown;
    page?: string;
    parent?: string;
  }>("tag", {});
  // The "tag" collection also holds any object tagged #tag (a paragraph, an
  // item), which has no tag name of its own
  const records = rows.filter(
    (r): r is typeof r & { name: string } =>
      r.tag === "tag" && typeof r.name === "string",
  );
  const definitions = client.config.get<Record<string, any>>(["tags"], {});
  // Std's meta tags (meta/library, meta/theme, meta/template/...) are the
  // space's own building blocks, so they stay listed
  const used = records.filter(
    (t) => isMetaTag(t.name) || !t.page?.startsWith(stdLibPrefix),
  );
  const names = new Set([
    ...used.map((r) => r.name),
    ...Object.keys(definitions),
  ]);
  const counts: Record<string, number> = {};
  await Promise.all(
    [...names].map(async (name) => {
      counts[name] =
        name === "page"
          ? await contentPageCount(client)
          : await client.objectIndex.countTag(name);
    }),
  );
  return buildTagList({
    records: used,
    definitions,
    counts,
    pinned: pinnedTags(client.config),
  });
}
