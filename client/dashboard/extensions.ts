import { type ComponentType, createContext } from "preact";
import { useContext } from "preact/hooks";
import type { SpaceSection } from "./space_settings.ts";
import type { FieldError } from "./types.ts";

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
 * A group an extension adds to Settings → Advanced, below the core
 * settings. It loads and saves its own settings.
 */
export type AdvancedSettingsExtension = {
  key: string;
  render: ComponentType<{ onUnauthorized: () => void }>;
};

/**
 * Settings an extension keeps for a space or a user, held by the screen that
 * edits it. `load` reads the value for the space or user with id `id`
 * (undefined while creating one), `save` writes it (once it exists), and
 * `equals` decides whether it is unsaved. When `save` resolves to a value,
 * the screen takes it as both the edited and the saved value, so fields the
 * server derives refresh. Rejections with `unauthorized` sign the admin out.
 *
 * A space's slots sit on its Access section (`spaceAccessSlot`) or in a
 * section of their own (`spaceSections`); a user's on Create user and on its
 * Account & access section (`userAccessSlot`).
 */
export type SlotData<T> = {
  load(id: string | undefined): Promise<T>;
  save(id: string, value: T): Promise<T | void>;
  equals(a: T, b: T): boolean;
};

/**
 * Extra access settings on a space's Access section, saved with it. `frozen`
 * is set while the space is read-only.
 */
export type SpaceFormSlot<T> = SlotData<T> & {
  render: ComponentType<{
    value: T;
    onChange(value: T): void;
    frozen: boolean;
    runtimeAvailable: boolean;
  }>;
};

/**
 * The settings of a section an extension adds. A rejected `save` that is an
 * array of field errors is handed to `render` as `errors` (empty otherwise).
 */
export type SpaceSectionSlot<T> = SlotData<T> & {
  render: ComponentType<{
    value: T;
    onChange(value: T): void;
    errors: FieldError[];
  }>;
};

/**
 * A whole section (tab) an extension adds to an existing space's settings,
 * placed before the core section `before`. It is saved on its own: its Save
 * calls only `slot.save`. Not shown while creating a space.
 */
export type SpaceSectionExtension = {
  id: string;
  label: string;
  before: SpaceSection;
  slot: SpaceSectionSlot<unknown>;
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

/**
 * Extra access settings for a user. Create user saves them once the user is
 * created; on Account & access, as that section's other settings do, each
 * change saves at once.
 */
export type UserFormSlot<T> = SlotData<T> & {
  render: ComponentType<{ value: T; onChange(value: T): void }>;
};

/** `slot` as `userAccessSlot` stores it; sound as `spaceFormSlot` is. */
export function userFormSlot<T>(slot: UserFormSlot<T>): UserFormSlot<unknown> {
  return slot as UserFormSlot<unknown>;
}

/** `slot` as `SpaceSectionExtension` stores it; sound as `spaceFormSlot` is. */
export function spaceSectionSlot<T>(
  slot: SpaceSectionSlot<T>,
): SpaceSectionSlot<unknown> {
  return slot as SpaceSectionSlot<unknown>;
}

export type DashboardExtensions = {
  navItems?: DashboardNavExtension[];
  settingsSections?: SettingsSectionExtension[];
  advancedSettings?: AdvancedSettingsExtension[];
  apisSections?: AdvancedSettingsExtension[];
  accountSections?: SettingsSectionExtension[];
  spaceAccessSlot?: SpaceFormSlot<unknown>;
  spaceSections?: SpaceSectionExtension[];
  userAccessSlot?: UserFormSlot<unknown>;
};

export const DashboardExtensionsContext = createContext<DashboardExtensions>(
  {},
);

export function useDashboardExtensions(): DashboardExtensions {
  return useContext(DashboardExtensionsContext);
}
