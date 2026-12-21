import { Badge, Checkbox } from "@silverbulletmd/silverbullet/ui";
import {
  changeMemberAccess,
  changeMemberEntry,
  effectiveEntry,
} from "../member_entry.ts";
import type { MemberEntry, MemberRole, SpaceAccess } from "../types.ts";

/** One grantee in the grid. */
export type AccessGridRow = {
  id: string;
  label: string;
  note?: string;
  badge?: string;
  /**
   * An admin: without an entry the row has full access, so giving up access
   * stores `{ role: "none" }` instead of removing the entry.
   */
  implicitFull?: boolean;
};

const PERMISSIONS: {
  role: MemberRole;
  label: string;
  requiresWrite: boolean;
}[] = [
  { role: "read", label: "Read", requiresWrite: false },
  { role: "write", label: "Write", requiresWrite: true },
];

/** Read, Write, Runtime API and Listed checkboxes per row; edits arrive as entries. */
export function AccessGrid({
  heading,
  rows,
  members,
  frozen,
  runtimeAvailable,
  onChange,
}: {
  /** The first column's title, e.g. "User". */
  heading: string;
  rows: AccessGridRow[];
  members: Record<string, MemberEntry>;
  frozen: boolean;
  runtimeAvailable: boolean;
  onChange: (id: string, entry: MemberEntry | undefined) => void;
}) {
  return (
    <div class="sb-access-grid-scroll">
      <table class="sb-access-grid" aria-label={`${heading} permissions`}>
        <thead>
          <tr>
            <th scope="col">{heading}</th>
            {PERMISSIONS.map(({ role, label }) => (
              <th scope="col" key={role}>
                {label}
              </th>
            ))}
            <th scope="col">Runtime API</th>
            <th scope="col" title="Show the space in this grantee's space list">
              Listed
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map(
            ({ id, label: name, note, badge, implicitFull = false }) => {
              const member = effectiveEntry(members[id], implicitFull);
              const setRole = (role: SpaceAccess) =>
                onChange(
                  id,
                  changeMemberAccess(members[id], role, implicitFull),
                );
              const change = (entry: Partial<MemberEntry>) =>
                onChange(
                  id,
                  changeMemberEntry(members[id], entry, implicitFull),
                );
              const level = PERMISSIONS.findIndex(
                ({ role }) => role === member?.role,
              );
              return (
                <tr key={id}>
                  <th scope="row">
                    {name} {badge && <Badge>{badge}</Badge>}
                    {note && <span class="sb-help-text">{note}</span>}
                    {implicitFull && !members[id] && (
                      <span class="sb-help-text">Full access by default</span>
                    )}
                  </th>
                  {PERMISSIONS.map(({ role, label, requiresWrite }, index) => (
                    <td key={role}>
                      <Checkbox
                        aria-label={`${name}: ${label}`}
                        checked={level >= index}
                        disabled={frozen && requiresWrite}
                        onChange={(event) =>
                          setRole(
                            event.currentTarget.checked
                              ? role
                              : (PERMISSIONS[index - 1]?.role ?? "none"),
                          )
                        }
                      />
                    </td>
                  ))}
                  <td>
                    <Checkbox
                      aria-label={`${name}: Runtime API`}
                      checked={
                        !frozen && level >= 1 && (member?.runtimeApi ?? true)
                      }
                      disabled={frozen || level < 1 || !runtimeAvailable}
                      onChange={(event) =>
                        change({ runtimeApi: event.currentTarget.checked })
                      }
                    />
                  </td>
                  <td>
                    {/* Only hides the space from lists, so a frozen space can
                      still be unlisted; rows without an entry have nothing
                      to unlist. */}
                    <Checkbox
                      aria-label={`${name}: Listed`}
                      checked={level >= 0 && (member?.listed ?? true)}
                      disabled={level < 0}
                      onChange={(event) =>
                        change({ listed: event.currentTarget.checked })
                      }
                    />
                  </td>
                </tr>
              );
            },
          )}
        </tbody>
      </table>
    </div>
  );
}
