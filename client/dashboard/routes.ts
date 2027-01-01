import { settingsSections } from "./components/settings_sections.tsx";
import type { DashboardExtensions } from "./extensions.ts";
import { isKnownSection, type SpaceSectionId } from "./space_settings.ts";
export const DASHBOARD_BASE = new URL(document.baseURI).pathname.replace(
  /\/+$/,
  "",
);

export const STATUS_SECTIONS = {
  runtimes: "Runtimes",
  apps: "Connected apps",
  search: "Search",
  sync: "Sync",
} as const;
export type StatusSection = keyof typeof STATUS_SECTIONS;

export type DashboardRoute =
  | { screen: "login"; next?: string }
  | { screen: "spaces" }
  | { screen: "space-new" }
  | { screen: "space"; id: string; section?: SpaceSectionId }
  | { screen: "space-git"; id: string }
  | { screen: "users" }
  | { screen: "user-new" }
  | { screen: "user"; username: string }
  | { screen: "profile"; section: string }
  | { screen: "settings"; section: string }
  | { screen: "status"; section: StatusSection }
  | {
      screen: "extension";
      navId: string;
      routeIndex: number;
      params: Record<string, string>;
    }
  | { screen: "not-found" };

export function dashboardUrl(path: string): string {
  return `${DASHBOARD_BASE}${path.startsWith("/") ? path : `/${path}`}`;
}

function decoded(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  try {
    return decodeURIComponent(value);
  } catch {
    return undefined;
  }
}

/** The `?section=` of the current address, if it names one of `sections`. */
function pickSection<S extends string>(
  sections: Record<S, string>,
): S | undefined {
  const section = new URLSearchParams(location.search).get("section");
  return section !== null && Object.hasOwn(sections, section)
    ? (section as S)
    : undefined;
}

/** `segments` bound to `pattern`'s `:name` parts, or null when they differ. */
function matchPattern(
  pattern: string,
  segments: string[],
): Record<string, string> | null {
  const parts = pattern.split("/").filter(Boolean);
  if (parts.length !== segments.length) return null;
  const params: Record<string, string> = {};
  for (const [i, part] of parts.entries()) {
    if (part.startsWith(":")) {
      const value = decoded(segments[i]);
      if (value === undefined) return null;
      params[part.slice(1)] = value;
    } else if (part !== segments[i]) {
      return null;
    }
  }
  return params;
}

/** The extension route `segments` name, preferring literal parts over params. */
function matchExtension(
  extensions: DashboardExtensions,
  segments: string[],
): DashboardRoute | undefined {
  let best: Extract<DashboardRoute, { screen: "extension" }> | undefined;
  for (const item of extensions.navItems ?? []) {
    for (const [routeIndex, route] of item.routes.entries()) {
      const params = matchPattern(route.pattern, segments);
      if (!params) continue;
      if (
        !best ||
        Object.keys(params).length < Object.keys(best.params).length
      ) {
        best = { screen: "extension", navId: item.id, routeIndex, params };
      }
    }
  }
  return best;
}

type NavEntry = {
  id: string;
  label: string;
  path: string;
  order: number;
  admin: boolean;
};

const CORE_NAV: NavEntry[] = [
  { id: "spaces", label: "Spaces", path: "/", order: 10, admin: false },
  { id: "users", label: "Users", path: "/users", order: 20, admin: true },
  {
    id: "profile",
    label: "Account",
    path: "/profile",
    order: 30,
    admin: false,
  },
  {
    id: "settings",
    label: "Settings",
    path: "/settings",
    order: 40,
    admin: true,
  },
  { id: "status", label: "Status", path: "/status", order: 50, admin: true },
];

/** The sidebar: core and extension sections a viewer may open, in order. */
export function dashboardNav(
  extensions: DashboardExtensions,
  admin: boolean,
): { id: string; label: string; href: string }[] {
  const added: NavEntry[] = (extensions.navItems ?? []).map((item) => ({
    ...item,
    path: `/${item.routes[0]?.pattern ?? item.id}`,
  }));
  return [...CORE_NAV, ...added]
    .filter((entry) => admin || !entry.admin)
    .sort((a, b) => a.order - b.order)
    .map(({ id, label, path }) => ({ id, label, href: dashboardUrl(path) }));
}

export function parseDashboardRoute(
  extensions: DashboardExtensions,
): DashboardRoute {
  const pathname = location.pathname.replace(/\/+$/, "");
  const relative = pathname.startsWith(DASHBOARD_BASE)
    ? pathname.slice(DASHBOARD_BASE.length)
    : pathname;
  const segments = relative.split("/").filter(Boolean);
  if (segments.length === 0) return { screen: "spaces" };
  // The server serves `/index.html` as a deep link to the base route; without
  // this it would fall through to the space-id catch-all below.
  if (segments.length === 1 && segments[0] === "index.html") {
    return { screen: "spaces" };
  }
  if (segments[0] === "login" && segments.length === 1) {
    const next = safeDashboardDestination(
      new URLSearchParams(location.search).get("next"),
    );
    return { screen: "login", next };
  }
  if (segments[0] === "new" && segments.length === 1) {
    return { screen: "space-new" };
  }
  if (segments[0] === "settings" && segments.length === 1) {
    const requested = new URLSearchParams(location.search).get("section");
    const match = settingsSections(extensions).find((s) => s.key === requested);
    return { screen: "settings", section: match?.key ?? "server" };
  }
  if (segments[0] === "status" && segments.length === 1) {
    return {
      screen: "status",
      section: pickSection(STATUS_SECTIONS) ?? "runtimes",
    };
  }
  if (segments[0] === "profile" && segments.length === 1) {
    const requested = new URLSearchParams(location.search).get("section");
    const keys = [
      "profile",
      "apps",
      ...(extensions.accountSections ?? []).map((s) => s.key),
    ];
    const section =
      requested && keys.includes(requested) ? requested : "profile";
    return { screen: "profile", section };
  }
  if (segments[0] === "users") {
    if (segments.length === 1) return { screen: "users" };
    if (segments.length === 2 && segments[1] === "new") {
      return { screen: "user-new" };
    }
    const username = decoded(segments[1]);
    if (segments.length === 2 && username) return { screen: "user", username };
  }
  const extension = matchExtension(extensions, segments);
  if (extension) return extension;
  if (segments.length === 2 && segments[1] === "git") {
    const id = decoded(segments[0]);
    if (id) return { screen: "space-git", id };
  }
  // A bare single segment is a space id. Checked last so "new", "users" and
  // "login" above win, mirroring matchit's static-over-param precedence.
  if (segments.length === 1) {
    const id = decoded(segments[0]);
    if (id) {
      const requested = new URLSearchParams(location.search).get("section");
      const section =
        requested !== null && isKnownSection(requested, extensions)
          ? requested
          : undefined;
      return section
        ? { screen: "space", id, section }
        : { screen: "space", id };
    }
  }
  return { screen: "not-found" };
}

export function safeDashboardDestination(
  value: string | null,
): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value, location.origin);
    if (url.origin !== location.origin) return undefined;
    // Signing in on the way to connecting an MCP app returns to its consent page.
    if (url.pathname === "/.auth/mcp/authorize") {
      return `${url.pathname}${url.search}`;
    }
    if (!url.pathname.startsWith(`${DASHBOARD_BASE}/`)) return undefined;
    if (url.pathname === dashboardUrl("/login")) return undefined;
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return undefined;
  }
}

export function loginUrl(
  next = `${location.pathname}${location.search}`,
): string {
  const destination = safeDashboardDestination(next);
  const query = destination ? `?next=${encodeURIComponent(destination)}` : "";
  return `${dashboardUrl("/login")}${query}`;
}
