import type { DashboardExtensions } from "./extensions.ts";
import type { SpaceInfo } from "./types.ts";

export const SPACE_SECTIONS = {
  general: "General",
  access: "Access",
  revisions: "Revisions",
  search: "Search",
  advanced: "Advanced",
} as const;

export type SpaceSection = keyof typeof SPACE_SECTIONS;
/**
 * A section of a space's settings: a core one, or the id of one an extension
 * adds.
 */
// `string & {}` keeps the core keys' autocompletion.
export type SpaceSectionId = SpaceSection | (string & {});

const SECTION_FIELDS = {
  general: ["name", "binding", "folder", "indexPage", "description"],
  access: ["access", "members", "readOnly"],
  revisions: ["revisions", "revisionsCommit"],
  search: ["semanticSearch"],
  advanced: ["shell"],
} as const;

export function settingsPayload(
  values: Partial<SpaceInfo>,
  section: SpaceSection,
): Partial<SpaceInfo> {
  return Object.fromEntries(
    SECTION_FIELDS[section].map((key) => [key, values[key]]),
  );
}

/** Section ids whose saving changes server-derived `SpaceInfo` fields (`bindingWarning`). */
const DERIVED_STATE_SECTIONS: readonly SpaceSection[] = ["general"];

/** Whether a saved `patch` touched a section that invalidates derived state. */
export function invalidatesDerivedState(patch: Partial<SpaceInfo>): boolean {
  return DERIVED_STATE_SECTIONS.some((section) =>
    SECTION_FIELDS[section].some((key) => key in patch),
  );
}

/** Whether `id` names one of the core sections. */
export function isCoreSection(id: string): id is SpaceSection {
  return Object.hasOwn(SPACE_SECTIONS, id);
}

/**
 * A space's settings sections in order: the core ones, each preceded by the
 * extension sections placed before it.
 */
export function spaceSectionItems(
  extensions: DashboardExtensions,
): { id: string; label: string }[] {
  const added = extensions.spaceSections ?? [];
  return (Object.keys(SPACE_SECTIONS) as SpaceSection[]).flatMap((key) => [
    ...added
      .filter((section) => section.before === key)
      .map(({ id, label }) => ({ id, label })),
    { id: key, label: SPACE_SECTIONS[key] },
  ]);
}

/** Whether `id` names a core section or one an extension adds. */
export function isKnownSection(
  id: string,
  extensions: DashboardExtensions,
): boolean {
  return (
    isCoreSection(id) ||
    (extensions.spaceSections ?? []).some((section) => section.id === id)
  );
}
