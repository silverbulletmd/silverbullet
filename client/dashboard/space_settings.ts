import type { SpaceInfo } from "./types.ts";

export const SPACE_SECTIONS = {
  general: "General",
  access: "Access",
  mounts: "Mounts",
  revisions: "Revisions",
  search: "Search",
  advanced: "Advanced",
} as const;

export type SpaceSection = keyof typeof SPACE_SECTIONS;

const SECTION_FIELDS = {
  general: ["name", "binding", "folder", "indexPage", "description"],
  access: ["access", "members", "readOnly"],
  mounts: ["mounts"],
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

/** Section ids whose saving changes server-derived `SpaceInfo` fields (`bindingWarning`, `mountClashes`). */
const DERIVED_STATE_SECTIONS: readonly SpaceSection[] = ["general", "mounts"];

/** Whether a saved `patch` touched a section that invalidates derived state. */
export function invalidatesDerivedState(patch: Partial<SpaceInfo>): boolean {
  return DERIVED_STATE_SECTIONS.some((section) =>
    SECTION_FIELDS[section].some((key) => key in patch),
  );
}
