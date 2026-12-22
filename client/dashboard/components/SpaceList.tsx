import {
  Alert,
  Badge,
  ButtonLink,
  Input,
  overviewPollMs,
  SearchBadge,
  Icon,
  usePolledLoad,
  Loading,
} from "@silverbulletmd/silverbullet/ui";
import { useEffect, useState } from "preact/hooks";
import { api, formatApiError, getSearchOverview } from "../api.ts";
import { bindingLabel, spaceEntryUrl } from "../bindings.ts";
import { SaveConfirmation } from "../notifications.tsx";
import { dashboardUrl } from "../routes.ts";
import type { VisibleSpace } from "../types.ts";

export function SpaceList({
  admin,
  onUnauthorized,
}: {
  admin: boolean;
  onUnauthorized: () => void;
}) {
  const [spaces, setSpaces] = useState<VisibleSpace[]>([]);
  const [encryptedLogin, setEncryptedLogin] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState("");
  const [target, setTarget] = useState(-1);
  // Admins see which spaces' search indexes build or failed.
  const search = usePolledLoad(getSearchOverview, {
    enabled: admin,
    pollMs: overviewPollMs,
    // The list works without badges.
    onError: () => {},
  });
  const matching = spaces.filter((space) =>
    `${space.name} ${bindingLabel(space.binding)} ${space.description ?? ""}`
      .toLocaleLowerCase()
      .includes(filter.trim().toLocaleLowerCase()),
  );
  // Only admins receive unlisted spaces, to manage them; they sit in a
  // collapsed group so the main list stays the spaces people work in.
  const filtered = matching.filter((space) => space.listed);
  const unlisted = matching.filter((space) => !space.listed);

  const rowHref = (space: VisibleSpace) =>
    space.canOpen === false
      ? dashboardUrl(`/${encodeURIComponent(space.id)}`)
      : spaceEntryUrl(space.binding, encryptedLogin);

  const row = (space: VisibleSpace) => (
    <>
      <a class="sb-space-link sb-management-row-target" href={rowHref(space)}>
        <span class="sb-management-row-main">
          {space.name}
          {space.canOpen === false && <Badge>Manage only</Badge>}
          {admin && (
            <SearchBadge
              indexes={search.data?.spaces[space.id]?.indexes ?? []}
            />
          )}
        </span>
        <span class="sb-management-row-detail">
          {bindingLabel(space.binding)}
        </span>
        {space.description && (
          <span class="sb-management-row-description">{space.description}</span>
        )}
      </a>
      {admin && (
        <ButtonLink
          variant="icon"
          class="sb-space-edit"
          href={dashboardUrl(`/${encodeURIComponent(space.id)}`)}
          aria-label={`Settings for ${space.name}`}
          title={`Settings for ${space.name}`}
        >
          <Icon name="sliders-vertical" size={16} />
        </ButtonLink>
      )}
    </>
  );

  const handleKey = (event: KeyboardEvent) => {
    if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey)
      return;
    if (event.key === "Escape") {
      event.preventDefault();
      setFilter("");
      setTarget(-1);
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const next =
        filtered.length === 0
          ? -1
          : event.key === "ArrowDown"
            ? Math.min(target + 1, filtered.length - 1)
            : target < 0
              ? filtered.length - 1
              : Math.max(target - 1, 0);
      setTarget(next);
      if ((event.currentTarget as HTMLElement).tagName === "LI") {
        document
          .getElementById(`space-row-${next}`)
          ?.querySelector<HTMLAnchorElement>(".sb-space-link")
          ?.focus();
      }
    } else if (
      event.key === "Enter" &&
      filtered[target] &&
      !(event.target as HTMLElement).closest(".sb-space-edit")
    ) {
      event.preventDefault();
      location.assign(rowHref(filtered[target]));
    }
  };

  useEffect(() => {
    document
      .getElementById(`space-row-${target}`)
      ?.scrollIntoView({ block: "nearest" });
  }, [target]);

  useEffect(() => {
    const encrypt = !!localStorage.getItem("enableEncryption");
    const central = encrypt
      ? fetch("/.auth/central/public").then(
          async (response) =>
            response.ok && !!(await response.json()).configured,
        )
      : Promise.resolve(false);
    Promise.all([api("GET", "api/spaces"), central])
      .then(([spaces, configured]: [VisibleSpace[], boolean]) => {
        setEncryptedLogin(configured);
        setSpaces(spaces);
        setLoaded(true);
      })
      .catch((error: any) => {
        if (error.unauthorized) onUnauthorized();
        else {
          setError(formatApiError(error));
          setLoaded(true);
        }
      });
  }, []);

  return (
    <div>
      <header class="sb-management-heading">
        <h1>Spaces</h1>
        {admin && (
          <a class="sb-button sb-button-primary" href={dashboardUrl("/new")}>
            New space
          </a>
        )}
      </header>
      <SaveConfirmation scope="space" />
      <Input
        class="sb-management-filter"
        aria-label="Filter spaces"
        aria-controls="spaces-list"
        placeholder="Filter spaces…"
        value={filter}
        onInput={(event) => {
          setFilter(event.currentTarget.value);
          setTarget(0);
        }}
        onKeyDown={handleKey}
      />
      {error && <Alert variant="error">{error}</Alert>}
      {!loaded && <Loading />}
      {loaded && spaces.length === 0 && (
        <p>
          {admin
            ? "No spaces yet — create your first space."
            : // Unlisted spaces are left out, so this may not mean "no access".
              "No spaces in your list yet."}
        </p>
      )}
      {loaded && spaces.length > 0 && matching.length === 0 && (
        <p>No matching spaces.</p>
      )}
      <ul id="spaces-list" class="sb-space-list sb-management-list">
        {filtered.map((space, index) => (
          <li
            key={space.id}
            id={`space-row-${index}`}
            class="sb-management-row"
            onFocus={() => setTarget(index)}
            onKeyDown={handleKey}
            data-target={target === index ? "true" : undefined}
          >
            {row(space)}
          </li>
        ))}
      </ul>
      {unlisted.length > 0 && (
        // A filter opens the group, so matches in it don't stay hidden.
        <details class="sb-space-list-unlisted" open={filter.trim() !== ""}>
          <summary>Unlisted ({unlisted.length})</summary>
          <ul class="sb-space-list sb-management-list">
            {unlisted.map((space) => (
              <li key={space.id} class="sb-management-row">
                {row(space)}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
