import {
  Alert,
  Button,
  CheckboxField,
  Field,
  Input,
  Select,
  Loading,
} from "@silverbulletmd/silverbullet/ui";
import { Fragment } from "preact";
import { useEffect, useState } from "preact/hooks";
import {
  type McpGrant,
  type McpGrantAccess,
  apiErrorText,
  listAllGrants,
  listGrantableSpaces,
  listMyGrants,
  revokeGrant,
  revokeMyGrant,
  updateMyGrant,
} from "../api.ts";
import {
  type GrantEditState,
  attributionPreview,
  grantEditChange,
  grantEditState,
} from "../mcp.ts";

function when(value: string | null): string {
  return value === null ? "Never" : new Date(value).toLocaleString();
}

function origin(grant: McpGrant): string {
  return grant.clientKind === "cimd" && grant.verifiedHost
    ? `verified by ${grant.verifiedHost}`
    : `self-registered → ${grant.redirectHost ?? "unknown host"}`;
}

function accessText(access: McpGrantAccess): string {
  return access === "write" ? "" : " (read only)";
}

function GrantEditor({
  grant,
  onSaved,
  onCancel,
  onUnauthorized,
}: {
  grant: McpGrant;
  onSaved: () => void;
  onCancel: () => void;
  onUnauthorized: () => void;
}) {
  const [state, setState] = useState<GrantEditState | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    listGrantableSpaces().then(
      (offered) => setState(grantEditState(grant, offered)),
      (cause) => {
        const text = apiErrorText(cause, onUnauthorized);
        if (text !== null) setError(text);
      },
    );
  }, [grant.id]);

  function changeSpace(
    index: number,
    change: Partial<GrantEditState["spaces"][number]>,
  ) {
    if (!state) return;
    const spaces = state.spaces.map((space, i) =>
      i === index ? { ...space, ...change } : space,
    );
    setState({ ...state, spaces });
  }

  async function save() {
    if (!state) return;
    setSaving(true);
    try {
      await updateMyGrant(grant.id, grantEditChange(state));
      onSaved();
    } catch (cause) {
      const text = apiErrorText(cause, onUnauthorized);
      if (text !== null) setError(text);
    } finally {
      setSaving(false);
    }
  }

  return (
    <form
      class="sb-grant-editor"
      aria-label={`Edit ${grant.clientName}`}
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      {error && <Alert variant="error">{error}</Alert>}
      {state === null && !error && <Loading />}
      {state && (
        <>
          <fieldset>
            <legend>Spaces it can use</legend>
            {state.spaces.length === 0 && (
              <p>You cannot open any space on this server.</p>
            )}
            {state.spaces.map((space, index) => (
              <div class="sb-grant-editor-space" key={space.id}>
                <CheckboxField
                  label={space.name}
                  checked={space.chosen}
                  onChange={(event) =>
                    changeSpace(index, { chosen: event.currentTarget.checked })
                  }
                />
                <Select
                  aria-label={`Access to ${space.name}`}
                  value={space.access}
                  disabled={!space.chosen}
                  onChange={(event) =>
                    changeSpace(index, {
                      access: event.currentTarget.value as McpGrantAccess,
                    })
                  }
                >
                  {space.writable && (
                    <option value="write">Read and write</option>
                  )}
                  <option value="read">Read only</option>
                </Select>
              </div>
            ))}
          </fieldset>
          <fieldset>
            <legend>How changes are shown</legend>
            <CheckboxField
              label="Mark changes made by this app"
              checked={state.show}
              onChange={(event) =>
                setState({ ...state, show: event.currentTarget.checked })
              }
            />
            <Field label="Shown as">
              <Input
                value={state.label}
                maxLength={40}
                autocomplete="off"
                disabled={!state.show}
                onInput={(event) =>
                  setState({ ...state, label: event.currentTarget.value })
                }
              />
            </Field>
            <p class="sb-help-text">
              Changes will show as{" "}
              <strong>
                {attributionPreview(grant.person, state.show, state.label)}
              </strong>
            </p>
          </fieldset>
          <div class="row">
            <Button type="submit" variant="primary" disabled={saving}>
              Save
            </Button>
            <Button type="button" disabled={saving} onClick={onCancel}>
              Cancel
            </Button>
          </div>
        </>
      )}
    </form>
  );
}

export function ConnectedApps({
  mode,
  onUnauthorized,
}: {
  mode: "user" | "admin";
  onUnauthorized: () => void;
}) {
  const [grants, setGrants] = useState<McpGrant[] | null>(null);
  const [error, setError] = useState("");
  const [pending, setPending] = useState("");
  const [editing, setEditing] = useState("");

  async function load() {
    try {
      setGrants(await (mode === "admin" ? listAllGrants() : listMyGrants()));
      setError("");
    } catch (cause) {
      const text = apiErrorText(cause, onUnauthorized);
      if (text !== null) setError(text);
    }
  }

  useEffect(() => {
    void load();
  }, [mode]);

  async function revoke(grant: McpGrant) {
    if (
      !window.confirm(
        `Revoke ${grant.clientName}? It will lose access until it is connected again.`,
      )
    ) {
      return;
    }
    setPending(grant.id);
    try {
      await (mode === "admin"
        ? revokeGrant(grant.id)
        : revokeMyGrant(grant.id));
      await load();
    } catch (cause) {
      const text = apiErrorText(cause, onUnauthorized);
      if (text !== null) setError(text);
    } finally {
      setPending("");
    }
  }

  return (
    <div>
      {error && <Alert variant="error">{error}</Alert>}
      {grants === null && !error && <Loading />}
      {grants?.length === 0 && <p>No apps are connected.</p>}
      {grants && grants.length > 0 && (
        <div style={{ overflowX: "auto" }}>
          <table class="sb-user-table">
            <thead>
              <tr>
                <th>App</th>
                {mode === "admin" && <th>User</th>}
                <th>Spaces</th>
                <th>Last used</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {grants.map((grant) => (
                <Fragment key={grant.id}>
                  <tr>
                    <td>
                      {grant.clientName}
                      <div class="sb-help-text">{origin(grant)}</div>
                      {grant.attribution.show && (
                        <div class="sb-help-text">
                          Changes show as {grant.attribution.label}
                        </div>
                      )}
                    </td>
                    {mode === "admin" && <td>{grant.username}</td>}
                    <td>
                      {grant.spaces
                        .map((space) => space.name + accessText(space.access))
                        .join(", ")}
                    </td>
                    <td>{when(grant.lastUsedAt)}</td>
                    <td>
                      {mode === "user" && (
                        <Button
                          disabled={!!pending || editing === grant.id}
                          onClick={() => setEditing(grant.id)}
                        >
                          Edit
                        </Button>
                      )}
                      <Button
                        disabled={!!pending}
                        onClick={() => void revoke(grant)}
                      >
                        Revoke
                      </Button>
                    </td>
                  </tr>
                  {editing === grant.id && (
                    <tr>
                      <td
                        class="sb-row-form-cell"
                        colSpan={mode === "admin" ? 5 : 4}
                      >
                        <GrantEditor
                          grant={grant}
                          onUnauthorized={onUnauthorized}
                          onCancel={() => setEditing("")}
                          onSaved={() => {
                            setEditing("");
                            void load();
                          }}
                        />
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
