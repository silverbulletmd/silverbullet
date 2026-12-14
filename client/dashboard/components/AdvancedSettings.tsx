import {
  Alert,
  Button,
  Field,
  Input,
  Loading,
} from "@silverbulletmd/silverbullet/ui";
import { useEffect, useState } from "preact/hooks";
import {
  apiErrorText,
  getProxyAllowHosts,
  setProxyAllowHosts,
} from "../api.ts";
import { useDashboardExtensions } from "../extensions.ts";
import { SaveConfirmation, useNotification } from "../notifications.tsx";
import { allowHostProblem } from "../proxy_hosts.ts";

const SECURITY_DOC =
  "https://silverbullet.md/Administration/Server/Security#capability-endpoints";

/**
 * Settings → Advanced. "Allowed internal hosts": the HTTP proxy
 * (`/.proxy`, `net.proxyFetch`) refuses loopback, LAN and cloud-metadata
 * addresses; hosts listed here are exempt. Extensions add groups below
 * (`advancedSettings`).
 */
export function AdvancedSettings({
  onUnauthorized,
}: {
  onUnauthorized: () => void;
}) {
  const [hosts, setHosts] = useState<string[] | null>(null);
  const [draft, setDraft] = useState("");
  const [problem, setProblem] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const notify = useNotification("advanced");
  const extensionGroups = useDashboardExtensions().advancedSettings ?? [];

  function fail(cause: unknown) {
    const text = apiErrorText(cause, onUnauthorized);
    if (text !== null) setError(text);
  }

  useEffect(() => {
    void getProxyAllowHosts().then(setHosts).catch(fail);
  }, []);

  /** Every change saves at once; the list shows what the server kept. */
  async function save(
    next: string[],
    done: (saved: string[]) => string,
  ): Promise<boolean> {
    setSaving(true);
    setError("");
    notify("");
    try {
      const saved = await setProxyAllowHosts(next);
      setHosts(saved);
      notify(done(saved));
      return true;
    } catch (cause) {
      fail(cause);
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function add(list: string[]) {
    const found = allowHostProblem(draft, list);
    if (found) {
      setProblem(found);
      return;
    }
    const host = draft.trim();
    // The server may normalize it: 10.0.0.7/24 is saved as 10.0.0.0/24
    const added = (saved: string[]) =>
      `Added ${saved.find((h) => !list.includes(h)) ?? host}.`;
    if (await save([...list, host], added)) setDraft("");
  }
  return (
    <div>
      {error && <Alert variant="error">{error}</Alert>}
      {!hosts && !error && <Loading>Loading settings…</Loading>}
      {hosts && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void add(hosts);
          }}
        >
          <SaveConfirmation scope="advanced" />
          <h2>Allowed internal hosts</h2>
          <p class="sb-help-text">
            The HTTP proxy refuses addresses on this server's own network
            (localhost, your LAN, cloud metadata). Hosts listed here may be
            reached anyway, over plain http.{" "}
            <a href={SECURITY_DOC} target="_blank" rel="noopener">
              Security
            </a>
          </p>
          {hosts.length > 0 && (
            <table class="sb-user-table" aria-label="Allowed internal hosts">
              <thead>
                <tr>
                  <th>Host</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {hosts.map((host) => (
                  <tr key={host}>
                    <td>
                      <code>{host}</code>
                    </td>
                    <td>
                      <Button
                        type="button"
                        aria-label={`Remove ${host}`}
                        disabled={saving}
                        onClick={() =>
                          void save(
                            hosts.filter((h) => h !== host),
                            () => `Removed ${host}.`,
                          )
                        }
                      >
                        Remove
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <Field
            label="Add a host"
            hint="A host name or IP address, optionally with a port: nas.local, 192.168.1.20:11434. Or a range of addresses: 192.168.1.0/24. localhost and 127.0.0.1 need a port: localhost:11434"
            error={problem || undefined}
          >
            <Input
              id="allow-host"
              value={draft}
              onInput={(event) => {
                setDraft(event.currentTarget.value);
                setProblem("");
              }}
            />
          </Field>
          <Button type="submit" disabled={saving}>
            Add
          </Button>
        </form>
      )}
      {extensionGroups.map(({ key, render: Group }) => (
        <section key={key}>
          <Group onUnauthorized={onUnauthorized} />
        </section>
      ))}
    </div>
  );
}
