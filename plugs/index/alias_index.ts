import type { AliasIndex } from "@silverbulletmd/silverbullet/lib/resolve_path";
import { index } from "@silverbulletmd/silverbullet/syscalls";
import type { ObjectValue } from "@silverbulletmd/silverbullet/type/index";
import {
  type AliasEntry,
  aliasIndexOf,
  aliasRecordOf,
  type PageAliasRecord,
} from "../../plug-api/lib/aliases.ts";

/**
 * One alias a page answers to as a link target, emitted by the page indexer
 * for every entry of `aliasEntriesOf` (so never for meta pages).
 */
export type PageAliasObject = ObjectValue<
  { tag: "page-alias" } & PageAliasRecord
>;

/** The `page-alias` objects of `pageName`, one per alias entry. */
export function pageAliasObjects(
  pageName: string,
  entries: AliasEntry[],
): PageAliasObject[] {
  return entries.map((entry, i) => ({
    tag: "page-alias",
    ref: `${pageName}@${i}`,
    ...aliasRecordOf(entry),
  }));
}

/**
 * Every page alias in the space, for resolving links in plugs, minus the
 * aliases of the `exclude`d pages, plus `extra`. A page being indexed has had
 * its own `page-alias` objects cleared already, so the indexer excludes it and
 * passes its current entries as `extra`: a page linking to its own alias then
 * resolves the same way other pages' links to it do.
 */
export async function loadAliasIndex(
  options: { exclude?: Iterable<string>; extra?: AliasEntry[] } = {},
): Promise<AliasIndex> {
  return aliasIndexOf(
    await index.queryLuaObjects<PageAliasObject>("page-alias", {}),
    options,
  );
}
