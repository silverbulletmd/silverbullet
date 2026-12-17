import { editor } from "@silverbulletmd/silverbullet/syscalls";
import { isMacLike } from "../../../plug-api/lib/shortcut.ts";
import type { Client } from "../../client.ts";
import {
  CONFIG_PATH,
  readConfigPage,
  saveManagedChanges,
} from "../../config_management/config_page.ts";
import { showView } from "../../navigator/navigator.ts";
import { setNativeBadge } from "../../navigator/ui/native_views.ts";
import { WORKBENCH_VIEW } from "../../navigator/views/workbench.ts";
import type { CommandHook } from "../../plugos/hooks/command.ts";
import { unlessLazyLoad } from "../../space_lua.ts";
import { ConfigurationModel, type Section } from "./configuration_model.ts";
import type { Commands } from "./keys.ts";
import { saveCurrentLayout } from "./layout.ts";

/** The Configuration tab's model, reading from and saving to this client. */
export function configurationModel(client: Client): ConfigurationModel {
  return new ConfigurationModel({
    load: async () => {
      const commands: Commands = {};
      const all = client.clientSystem.commandHook.buildAllCommands();
      for (const [name, { key, mac, hide }] of all) {
        commands[name] = { name, key, mac, hide };
      }
      const [configText] = await Promise.all([
        readConfigPage(),
        client.refreshWriteAccess(),
      ]);
      return {
        schemas: client.config.schemas,
        values: client.config.values,
        categories: client.config.categories,
        commands,
        configText,
        isMac: isMacLike,
        access: client.writeAccess(CONFIG_PATH),
      };
    },
    save: saveManagedChanges,
    subscribeReload: (changed) =>
      client.clientSystem.spaceLuaEnv.onLoad(unlessLazyLoad(changed)),
    onDirty: (dirty) =>
      setNativeBadge(WORKBENCH_VIEW, "Configuration", dirty ? "•" : undefined),
  });
}

export function registerConfigurationCommands(
  hook: CommandHook,
  model: ConfigurationModel,
): void {
  const open = (section: Section) => async () => {
    model.showSection(section);
    await showView(WORKBENCH_VIEW, { segment: "Configuration" });
    return false;
  };
  hook.registerCommand({
    name: "Configuration: Open",
    key: "Ctrl-,",
    mac: "Cmd-,",
    requireMode: "rw",
    menuMac: {
      location: "app",
      group: "2_prefs",
      order: 1,
      label: "Settings…",
    },
    menu: {
      location: "file",
      group: "2_prefs",
      order: 1,
      label: "Settings…",
    },
    run: open("configuration"),
  });
  hook.registerCommand({
    name: "Configuration: Keyboard Shortcuts",
    requireMode: "rw",
    menu: {
      location: "edit",
      group: "8_preferences",
      label: "Keyboard Shortcuts…",
    },
    run: open("keyBindings"),
  });
  hook.registerCommand({
    name: "Navigate: Save Layout as Default",
    requireMode: "rw",
    menu: {
      location: "view",
      group: "7_layout",
      label: "Save Layout as Default",
    },
    run: async () => {
      let result: Awaited<ReturnType<typeof saveCurrentLayout>>;
      try {
        result = await saveCurrentLayout(model);
      } catch (e: any) {
        await editor.flashNotification(
          `Couldn't save the layout: ${e?.message ?? e}`,
          "error",
        );
        return;
      }
      if (result === "narrow") {
        await editor.flashNotification(
          "Widen the window to capture a layout",
          "error",
        );
      } else {
        await editor.flashNotification(
          "Saved this layout as the space's default",
        );
      }
    },
  });
}
