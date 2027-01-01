import {
  Alert,
  Button,
  CheckboxField,
  Field,
  Input,
  Loading,
} from "@silverbulletmd/silverbullet/ui";
import { useEffect, useState } from "preact/hooks";
import { adminApi, apiErrorText, getServerInfo } from "../api.ts";
import { useDashboardExtensions } from "../extensions.ts";
import { SaveConfirmation, useNotification } from "../notifications.tsx";
import { dashboardUrl } from "../routes.ts";
import {
  mcpUnavailableReason,
  runtimeApiUnavailableReason,
} from "../runtime_availability.ts";
import { McpSetup } from "./McpSection.tsx";

type ApiSettings = {
  runtimeApi: boolean;
  runtimeIdleTimeout: number;
  mcp: boolean;
};

export function ApisView({ onUnauthorized }: { onUnauthorized: () => void }) {
  const [saved, setSaved] = useState<ApiSettings | null>(null);
  const [runtimeApi, setRuntimeApi] = useState(false);
  const [idleTimeout, setIdleTimeout] = useState("");
  const [mcp, setMcp] = useState(false);
  const [runtimeReason, setRuntimeReason] = useState<string | null>(null);
  const [mcpReason, setMcpReason] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const notify = useNotification("apis");
  const notifyMcp = useNotification("mcp");
  const extensionSections = useDashboardExtensions().apisSections ?? [];

  function fail(cause: unknown) {
    const text = apiErrorText(cause, onUnauthorized);
    if (text !== null) setError(text);
  }

  function show(config: ApiSettings) {
    setSaved(config);
    setRuntimeApi(config.runtimeApi);
    setIdleTimeout(String(config.runtimeIdleTimeout));
    setMcp(config.mcp);
  }

  useEffect(() => {
    void getServerInfo()
      .then((info) => {
        setRuntimeReason(runtimeApiUnavailableReason(info.runtimeApi));
        setMcpReason(mcpUnavailableReason(info.mcp));
      })
      .catch(fail);
    void adminApi("GET", "server-config").then(show).catch(fail);
  }, []);

  async function saveRuntime() {
    if (!saved) return;
    setSaving(true);
    setError("");
    notify("");
    try {
      show(
        await adminApi("PUT", "server-config", {
          runtimeApi,
          runtimeIdleTimeout: Number(idleTimeout),
          mcp: saved.mcp,
        }),
      );
      notify("Runtime API settings saved.");
    } catch (cause) {
      fail(cause);
    } finally {
      setSaving(false);
    }
  }

  async function toggleMcp(nextMcp: boolean) {
    if (!saved) return;
    const prev = mcp;
    setMcp(nextMcp);
    setSaving(true);
    setError("");
    notifyMcp("");
    try {
      const updated = await adminApi("PUT", "server-config", {
        runtimeApi: saved.runtimeApi,
        runtimeIdleTimeout: saved.runtimeIdleTimeout,
        mcp: nextMcp,
      });
      setSaved(updated);
      setMcp(updated.mcp);
      notifyMcp(updated.mcp ? "MCP enabled." : "MCP disabled.");
    } catch (cause) {
      setMcp(prev);
      fail(cause);
    } finally {
      setSaving(false);
    }
  }

  const runtimeOff = !runtimeApi || runtimeReason !== null;
  return (
    <div>
      {error && <Alert variant="error">{error}</Alert>}
      {!saved && !error && <Loading>Loading settings…</Loading>}
      {saved && (
        <>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void saveRuntime();
            }}
          >
            <SaveConfirmation scope="apis" />
            <h2>Runtime API</h2>
            <CheckboxField
              label="Enable runtime API"
              checked={runtimeApi}
              disabled={runtimeReason !== null}
              onChange={(event) => setRuntimeApi(event.currentTarget.checked)}
            />
            {runtimeReason && <p class="sb-help-text">{runtimeReason}</p>}
            <Field
              label="Stop idle runtimes after (minutes)"
              hint="A runtime with no requests for this long is stopped and keeps its index; the next request starts it again. 0 keeps runtimes running."
            >
              <Input
                id="runtime-idle-timeout"
                type="number"
                min={0}
                max={7 * 24 * 60}
                step={1}
                required
                value={idleTimeout}
                disabled={runtimeReason !== null}
                onInput={(event) => setIdleTimeout(event.currentTarget.value)}
              />
            </Field>
            <div class="row">
              <Button
                type="submit"
                variant="primary"
                disabled={saving || runtimeReason !== null}
              >
                Save
              </Button>
            </div>
          </form>
          <section class="sb-api-section">
            <h2>MCP</h2>
            <SaveConfirmation scope="mcp" />
            <CheckboxField
              label="Enable MCP"
              checked={mcp}
              disabled={saving || mcpReason !== null}
              onChange={(event) => void toggleMcp(event.currentTarget.checked)}
            />
            {mcpReason && <p class="sb-help-text">{mcpReason}</p>}
            {mcp && runtimeOff && (
              <Alert variant="warning">
                The runtime API is off, so the <code>lua</code> and{" "}
                <code>screenshot</code> tools are unavailable.
              </Alert>
            )}
            {saved.mcp && <McpSetup />}
          </section>
        </>
      )}
      {extensionSections.map(({ key, render: Section }) => (
        <section key={key} class="sb-api-section">
          <Section onUnauthorized={onUnauthorized} />
        </section>
      ))}
      <p class="sb-help-text sb-api-section">
        Running runtimes are under{" "}
        <a href={dashboardUrl("/status?section=runtimes")}>Status → Runtimes</a>
        , connected apps under{" "}
        <a href={dashboardUrl("/status?section=apps")}>
          Status → Connected apps
        </a>
        .
      </p>
    </div>
  );
}
