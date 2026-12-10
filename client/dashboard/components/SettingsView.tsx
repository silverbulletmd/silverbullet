import type { ComponentChild } from "preact";
import { useDashboardExtensions } from "../extensions.ts";
import { SectionedPage } from "./SectionedPage.tsx";
import { settingsSections } from "./settings_sections.tsx";

export function SettingsView({
  section,
  onUnauthorized,
}: {
  section: string;
  onUnauthorized: () => void;
}) {
  const sections = settingsSections(useDashboardExtensions());
  const labels: Record<string, string> = {};
  const panels: Record<string, () => ComponentChild> = {};
  for (const { key, label, render: Render } of sections) {
    labels[key] = label;
    panels[key] = () => <Render onUnauthorized={onUnauthorized} />;
  }
  return (
    <SectionedPage
      title="Settings"
      path="/settings"
      labels={labels}
      section={section}
      panels={panels}
    />
  );
}
