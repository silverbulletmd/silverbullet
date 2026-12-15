import {
  Alert,
  Button,
  CheckboxField,
  Field,
  Input,
  Loading,
} from "@silverbulletmd/silverbullet/ui";
import { useEffect, useState } from "preact/hooks";
import { adminApi, formatApiError } from "../api.ts";
import { SaveConfirmation, useNotification } from "../notifications.tsx";

const limits = {
  limit: "Failures per account",
  time: "Account cooldown (seconds)",
  ipLimit: "Failures per IP address",
  ipTime: "IP cooldown (seconds)",
  pairLimit: "Failures per account and IP",
  pairTime: "First delay for this pair (seconds)",
  maxTime: "Maximum cooldown (seconds)",
  maxConcurrent: "Concurrent password checks",
};
const rules = [
  ["Per account", "limit", "time"],
  ["Per IP address", "ipLimit", "ipTime"],
  ["Per account and IP", "pairLimit", "pairTime"],
] as const;
type Limit = keyof typeof limits;
type Values = Record<Limit, number> & {
  enabled: boolean;
  trustedProxies: string[];
};
type Status = {
  values: Values;
  managed: Partial<Record<keyof Values, string>>;
  possibleTunnel?: string;
};

export function LoginProtection({
  onUnauthorized,
}: {
  onUnauthorized: () => void;
}) {
  const [status, setStatus] = useState<Status>();
  const [draft, setDraft] = useState<Partial<Record<Limit, string>>>({});
  const [enabled, setEnabled] = useState(true);
  const [cloudflare, setCloudflare] = useState(false);
  const [proxies, setProxies] = useState("");
  const [resetting, setResetting] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const notify = useNotification("login-protection");

  async function request(update?: {
    changes?: Partial<Values>;
    confirmProxies?: boolean;
    reset?: boolean;
  }) {
    setBusy(true);
    setError("");
    notify("");
    try {
      const result: Status = await adminApi(
        update ? "PUT" : "GET",
        "login-protection",
        update,
      );
      setResetting(false);
      setStatus(result);
      setDraft({});
      setEnabled(result.values.enabled);
      setCloudflare(result.values.trustedProxies.includes("cloudflare"));
      setProxies(
        result.values.trustedProxies
          .filter((ip) => ip !== "cloudflare")
          .join(", "),
      );
      setConfirmed(false);
      if (update)
        notify(
          update.reset
            ? "Login protection defaults restored. Environment settings still apply."
            : "Login protection saved.",
        );
    } catch (e: any) {
      if (e.unauthorized) onUnauthorized();
      else setError(formatApiError(e));
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    void request();
  }, []);
  if (!status)
    return error ? <Alert variant="error">{error}</Alert> : <Loading />;
  const { values, managed, possibleTunnel } = status;
  const changes: Partial<Values> = {};
  if (enabled !== values.enabled) changes.enabled = enabled;
  for (const key of Object.keys(draft) as Limit[]) {
    const n = Number(draft[key]);
    if (n !== values[key]) changes[key] = n;
  }
  const ips = Array.from(
    new Set(
      proxies
        .split(",")
        .map((ip) => ip.trim())
        .filter(Boolean),
    ),
  );
  const selected = cloudflare ? ["cloudflare", ...ips] : ips;
  if (
    selected.length !== values.trustedProxies.length ||
    selected.some((ip) => !values.trustedProxies.includes(ip))
  )
    changes.trustedProxies = selected;
  const needsConfirmation = selected.some(
    (ip) => !values.trustedProxies.includes(ip),
  );
  function editProxies(text: string) {
    setProxies(text);
    setConfirmed(false);
  }
  function hint(key: keyof Values) {
    return managed[key] ? (
      <>
        Managed by environment variable <code>{managed[key]}</code>
      </>
    ) : undefined;
  }
  function number(key: Limit, inTable = false) {
    const input = (
      <Input
        type="number"
        inputMode="numeric"
        aria-label={inTable ? limits[key] : undefined}
        aria-describedby={
          inTable && managed[key] ? `managed-${key}` : undefined
        }
        min={1}
        max={4294967295}
        step={1}
        required
        value={draft[key] ?? values[key]}
        disabled={busy || !!managed[key]}
        onInput={(e) => setDraft({ ...draft, [key]: e.currentTarget.value })}
      />
    );
    if (!inTable)
      return (
        <Field label={limits[key]} hint={hint(key)}>
          {input}
        </Field>
      );
    return <td>{input}</td>;
  }
  return (
    <form
      class="sb-login-protection"
      onSubmit={(e) => {
        e.preventDefault();
        if (!resetting && !busy && (!needsConfirmation || confirmed))
          void request({ changes, confirmProxies: confirmed });
      }}
    >
      <h2>Login protection</h2>
      <CheckboxField
        label="Enable login protection"
        hint={hint("enabled")}
        checked={enabled}
        disabled={busy || !!managed.enabled}
        onChange={(e) => setEnabled(e.currentTarget.checked)}
      />
      {enabled ? (
        <>
          <p>
            Limits apply to all password sign-ins. Sync and active sessions are
            unaffected.
          </p>
          <table class="sb-user-table" aria-label="Login protection rules">
            <thead>
              <tr>
                <th scope="col">Protection</th>
                <th scope="col">Failed attempts</th>
                <th scope="col">Initial cooldown (s)</th>
              </tr>
            </thead>
            <tbody>
              {rules.map(([label, count, time]) => (
                <tr key={count}>
                  <th scope="row">{label}</th>
                  {number(count, true)}
                  {number(time, true)}
                </tr>
              ))}
            </tbody>
          </table>
          {rules
            .flatMap(([, count, time]) => [count, time])
            .map(
              (key) =>
                managed[key] && (
                  <div class="sb-help-text" id={`managed-${key}`} key={key}>
                    {limits[key]} · {hint(key)}
                  </div>
                ),
            )}
        </>
      ) : (
        <Alert variant="warning">
          Failed sign-ins will no longer trigger cooldowns. The limit on
          concurrent checks still applies.
        </Alert>
      )}
      <details>
        <summary>Advanced settings</summary>
        <p class="sb-help-text">
          Each further failure doubles the delay up to the maximum. If several
          rules apply, the longest delay wins.
        </p>
        <div class="sb-login-advanced">
          {number("maxTime")}
          {number("maxConcurrent")}
        </div>
        <p class="sb-help-text">
          More concurrent checks use more memory. When all slots are busy, new
          sign-ins must wait.
        </p>
      </details>
      <details open={!!possibleTunnel}>
        <summary>Trusted proxies</summary>
        {possibleTunnel && (
          <Alert variant="info">
            <div>
              <strong>Possible Cloudflare Tunnel</strong>
            </div>
            Visitors may share the same IP limit. Verify that{" "}
            <code>{possibleTunnel}</code> is your tunnel connector before
            trusting it.
            {!managed.trustedProxies && !ips.includes(possibleTunnel) && (
              <Button
                class="sb-review-proxy"
                disabled={busy}
                onClick={() => editProxies([...ips, possibleTunnel].join(", "))}
              >
                Add {possibleTunnel} for review
              </Button>
            )}
          </Alert>
        )}
        <CheckboxField
          label="Trust Cloudflare Proxy"
          hint="Use visitor IPs from Cloudflare’s published networks. For Cloudflare Tunnel, enter the connector’s IP address below instead."
          checked={cloudflare}
          disabled={busy || !!managed.trustedProxies}
          onChange={(e) => {
            setCloudflare(e.currentTarget.checked);
            setConfirmed(false);
          }}
        />
        <Field
          label="Proxy IP addresses"
          hint={
            hint("trustedProxies") ??
            "Enter any other trusted proxies as exact IPv4 or IPv6 addresses, separated by commas."
          }
        >
          <Input
            value={proxies}
            disabled={busy || !!managed.trustedProxies}
            onInput={(e) => editProxies(e.currentTarget.value)}
          />
        </Field>
        {needsConfirmation && (
          <CheckboxField
            label={
              cloudflare || ips.some((ip) => ip.toLowerCase() === "cloudflare")
                ? "I confirm that these proxies supply the visitor IP. Cloudflare’s shared addresses do not verify my domain."
                : "I control these proxies and confirm they set or append the real client IP in X-Forwarded-For."
            }
            checked={confirmed}
            disabled={busy}
            onChange={(e) => setConfirmed(e.currentTarget.checked)}
          />
        )}
      </details>
      {needsConfirmation && (
        <p class="sb-help-text sb-proxy-reminder">
          Confirm your changes under Trusted proxies before saving.
        </p>
      )}
      {error && <Alert variant="error">{error}</Alert>}
      <SaveConfirmation scope="login-protection" />
      {resetting ? (
        <div role="group" aria-label="Restore login protection defaults">
          <Alert variant="warning">
            Restore default limits and remove manually trusted proxies? Unsaved
            edits will be discarded. Environment settings stay in effect.
          </Alert>
          <div class="row">
            <Button
              variant="danger"
              disabled={busy}
              onClick={() => void request({ reset: true })}
            >
              Confirm restore
            </Button>
            <Button disabled={busy} onClick={() => setResetting(false)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <div class="row">
          <Button
            type="submit"
            variant="primary"
            disabled={
              busy ||
              !Object.keys(changes).length ||
              (needsConfirmation && !confirmed)
            }
          >
            Save changes
          </Button>
          <Button
            disabled={busy}
            onClick={() => {
              notify("");
              setResetting(true);
            }}
          >
            Restore defaults
          </Button>
        </div>
      )}
    </form>
  );
}
