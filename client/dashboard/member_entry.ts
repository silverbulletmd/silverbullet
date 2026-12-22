import type { MemberEntry, SpaceAccess } from "./types.ts";

/** What an admin without an entry on a space has. */
const FULL_ACCESS: MemberEntry = { role: "write", runtimeApi: true };

/**
 * The access an entry stands for. `defaultFull` is for admins: without an
 * entry they have full access, and a `none` entry only gives that up, so it
 * stands for nothing — the same as no entry for anyone else.
 */
export function effectiveEntry(
  member: MemberEntry | undefined,
  defaultFull: boolean,
): MemberEntry | undefined {
  if (member === undefined) return defaultFull ? FULL_ACCESS : undefined;
  return member.role === "none" ? undefined : member;
}

/** The entry to store for `entry` (`undefined` stores none). */
function stored(
  entry: MemberEntry | undefined,
  defaultFull: boolean,
): MemberEntry | undefined {
  if (!defaultFull) return entry;
  if (entry === undefined) return { role: "none" };
  return isFullAccess(entry) ? undefined : entry;
}

function isFullAccess(entry: MemberEntry): boolean {
  const { role, runtimeApi, listed, ...extra } = entry;
  return (
    role === "write" &&
    runtimeApi !== false &&
    listed !== false &&
    Object.keys(extra).length === 0
  );
}

/** `member` after its access is set to `access`; `undefined` removes it. */
export function changeMemberAccess(
  member: MemberEntry | undefined,
  access: SpaceAccess,
  defaultFull = false,
): MemberEntry | undefined {
  if (access === "none") return stored(undefined, defaultFull);
  const current = effectiveEntry(member, defaultFull);
  return stored(
    {
      ...member,
      ...current,
      role: access,
      runtimeApi:
        access === "write" &&
        (current?.runtimeApi ??
          (current === undefined || current.role === "write")),
    },
    defaultFull,
  );
}

/** `member` with `change` applied; a member without access is left as is. */
export function changeMemberEntry(
  member: MemberEntry | undefined,
  change: Partial<MemberEntry>,
  defaultFull = false,
): MemberEntry | undefined {
  const current = effectiveEntry(member, defaultFull);
  if (current === undefined) return member;
  return stored({ ...current, ...change }, defaultFull);
}
