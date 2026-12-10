import { type ComponentType, createContext } from "preact";
import { useContext } from "preact/hooks";

export type ExtensionViewProps = {
  params: Record<string, string>;
  onUnauthorized: () => void;
};

/**
 * A sidebar section an extension adds. `routes` are paths under the
 * dashboard, e.g. `groups`, `groups/new`, `groups/:groupId`; the first one is
 * the sidebar link. `order` places it among the core sections (spaces 10,
 * users 20, profile 30, settings 40, status 50).
 */
export type DashboardNavExtension = {
  id: string;
  label: string;
  order: number;
  admin: boolean;
  routes: { pattern: string; view: ComponentType<ExtensionViewProps> }[];
};

export type SettingsSectionExtension = {
  key: string;
  label: string;
  render: ComponentType<{ onUnauthorized: () => void }>;
};

/**
 * Extra access settings on a space's Access section, saved with it. The form
 * holds the value: `load` reads it (`spaceId` is undefined for a new space),
 * `save` writes it after the space itself is saved, and `equals` decides
 * whether it is unsaved. Rejections with `unauthorized` sign the admin out.
 */
export type SpaceFormSlot<T> = {
  load(spaceId: string | undefined): Promise<T>;
  save(spaceId: string, value: T): Promise<void>;
  equals(a: T, b: T): boolean;
  render: ComponentType<{
    value: T;
    onChange(value: T): void;
    frozen: boolean;
    runtimeAvailable: boolean;
  }>;
};

/**
 * `slot` as the extension point stores it. Sound because the form only ever
 * hands a slot values that slot produced.
 */
export function spaceFormSlot<T>(
  slot: SpaceFormSlot<T>,
): SpaceFormSlot<unknown> {
  return slot as SpaceFormSlot<unknown>;
}

export type DashboardExtensions = {
  navItems?: DashboardNavExtension[];
  settingsSections?: SettingsSectionExtension[];
  spaceAccessSlot?: SpaceFormSlot<unknown>;
};

export const DashboardExtensionsContext = createContext<DashboardExtensions>(
  {},
);

export function useDashboardExtensions(): DashboardExtensions {
  return useContext(DashboardExtensionsContext);
}
