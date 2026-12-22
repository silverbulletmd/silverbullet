import type {
  DashboardExtensions,
  SettingsSectionExtension,
} from "../extensions.ts";
import { AdvancedSettings } from "./AdvancedSettings.tsx";
import { ApisView } from "./ApisView.tsx";
import { AuthenticationView } from "./AuthenticationView.tsx";
import { SearchSettings } from "./SearchSettings.tsx";
import { ServerSettingsView } from "./ServerSettingsView.tsx";

const CORE_SECTIONS: SettingsSectionExtension[] = [
  { key: "server", label: "Server", render: ServerSettingsView },
  {
    key: "authentication",
    label: "Authentication",
    render: AuthenticationView,
  },
  { key: "search", label: "Search", render: SearchSettings },
  { key: "apis", label: "APIs", render: ApisView },
  { key: "advanced", label: "Advanced", render: AdvancedSettings },
];

/** Every Settings section, core first, in sidebar order. */
export function settingsSections(
  extensions: DashboardExtensions,
): SettingsSectionExtension[] {
  return [...CORE_SECTIONS, ...(extensions.settingsSections ?? [])];
}
