import { Badge, Checkbox } from "@silverbulletmd/silverbullet/ui";
import { changeMemberAccess } from "../runtime_permissions.ts";
import type { MemberEntry, MemberRole, SpaceAccess } from "../types.ts";

/** One grantee in the grid. A `locked` row always has full access. */
export type AccessGridRow = {
  id: string;
  label: string;
  note?: string;
  badge?: string;
  locked?: boolean;
};

const PERMISSIONS: {
  role: MemberRole;
  label: string;
  requiresWrite: boolean;
}[] = [
  { role: "read", label: "Read", requiresWrite: false },
  { role: "write", label: "Write", requiresWrite: true },
];

/** Read, Write and Runtime API checkboxes per row; edits arrive as entries. */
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
  const setRole = (id: string, role: SpaceAccess) =>
    onChange(id, changeMemberAccess(members[id], role));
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
          </tr>
        </thead>
        <tbody>
          {rows.map(({ id, label: name, note, badge, locked = false }) => {
            const member = members[id];
            const level = locked
              ? PERMISSIONS.length - 1
              : PERMISSIONS.findIndex(({ role }) => role === member?.role);
            return (
              <tr key={id}>
                <th scope="row">
                  {name} {badge && <Badge>{badge}</Badge>}
                  {note && <span class="sb-help-text">{note}</span>}
                </th>
                {PERMISSIONS.map(({ role, label, requiresWrite }, index) => (
                  <td key={role}>
                    <Checkbox
                      aria-label={`${name}: ${label}`}
                      checked={level >= index}
                      disabled={locked || (frozen && requiresWrite)}
                      onChange={(event) =>
                        setRole(
                          id,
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
                      !frozen &&
                      level >= 1 &&
                      (locked || (member?.runtimeApi ?? true))
                    }
                    disabled={
                      locked || frozen || level < 1 || !runtimeAvailable
                    }
                    onChange={(event) =>
                      onChange(id, {
                        ...member!,
                        runtimeApi: event.currentTarget.checked,
                      })
                    }
                  />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
