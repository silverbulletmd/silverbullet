import type { Client } from "./client.ts";
import type { ClientSystem } from "./client_system.ts";
import { createCommandKeyBindings } from "./codemirror/editor_state.ts";
import type { Config } from "./config.ts";
import { registerEditorCommands } from "./editor_commands.ts";
import { setRevisionsAvailable } from "./navigator/builtins.ts";
import { registerNavigatorCommands } from "./navigator/commands.ts";
import { restoreDocks, setViewDefaults } from "./navigator/navigator.ts";
import { clearScriptViews, setLuaEnvSource } from "./navigator/registry.ts";
import {
  mergeLegacyDocks,
  normalizeViewDefaults,
  type ViewDefaultsTable,
} from "./navigator/view_defaults.ts";
import { hiddenPageNames } from "./navigator/views/pages.ts";
import { followRenames } from "./navigator/views/space_tree_order.ts";
import { SlashCommandHook } from "./plugos/hooks/slash_command.ts";
import { clientCodeWidgetSyscalls } from "./plugos/syscalls/client_code_widget.ts";
import { editorSyscalls } from "./plugos/syscalls/editor.ts";
import { markdownUiSyscalls } from "./plugos/syscalls/markdown.ts";
import { navigatorSyscalls } from "./plugos/syscalls/navigator.ts";
import { oauthSyscalls } from "./plugos/syscalls/oauth.ts";
import {
  clientPageVarsDeps,
  pageVarsSyscalls,
} from "./plugos/syscalls/page_vars.ts";
import { syncSyscalls } from "./plugos/syscalls/sync.ts";
import { themeSyscalls } from "./plugos/syscalls/theme.ts";
import { listQuarantined } from "./space_lua/quarantine.ts";
import {
  querySlashCommand,
  registerWorkbenchCommands,
} from "./workbench/commands.tsx";

function resolveViewDefaults(config: Config): ViewDefaultsTable {
  return mergeLegacyDocks(
    normalizeViewDefaults(config.get("view.defaults", {})),
    config.get("view.docks", {}),
    config.get("navigator.docks", {}),
  );
}

/** What `ClientSystem.refreshAfterIndex` redoes in the editor. */
export async function refreshEditorAfterIndex(client: Client): Promise<void> {
  await restoreDocks().catch((e) =>
    console.error("Could not restore docked views:", e),
  );
  // Prewarmed widget results hold values (and closures) from the previous
  // Lua environment; drop them so widgets render in the new one.
  client.widgetCache.clearPrewarm();
  client.rebuildEditorState({ rerenderWidgets: true });
}

/**
 * Adds the editor's commands, views, syscalls and hooks to `system`, the parts
 * of a client a headless one goes without.
 */
export function registerUiParts(system: ClientSystem, client: Client): void {
  const { commandHook, eventHook, readOnlyMode } = system;

  registerEditorCommands(client, commandHook);
  registerWorkbenchCommands(client, commandHook);
  const gitAvailable =
    !!client.bootConfig.revisions && client.bootConfig.revisions !== "disabled";
  const revisionsAvailable = !readOnlyMode && gitAvailable;
  setRevisionsAvailable(revisionsAvailable, gitAvailable);
  registerNavigatorCommands(commandHook, revisionsAvailable, gitAvailable);
  setViewDefaults(resolveViewDefaults(client.config));
  commandHook.on({
    commandsUpdated: (commandMap) => {
      client.ui?.viewDispatch({
        type: "update-commands",
        commands: commandMap,
      });
      client.editorView.dispatch({
        effects: client.commandKeyHandlerCompartment?.reconfigure(
          createCommandKeyBindings(client),
        ),
      });
    },
  });

  system.slashCommandHook = new SlashCommandHook(client);
  system.slashCommandHook.addBuiltin(querySlashCommand(client));

  eventHook.addLocalListener("editor:init", () => restoreDocks());

  // Renamed pages, documents and folders keep their place in the space tree
  eventHook.addLocalListener(
    "file:renamed",
    (renames: { from: string; to: string }[]) =>
      followRenames(renames).catch(console.error),
  );

  let lastNotifiedQuarantineRefs: string | null = null;
  const notifyQuarantined = () => {
    const disabled = listQuarantined();
    if (disabled.length === 0) {
      lastNotifiedQuarantineRefs = null;
      return;
    }
    const notifiedKey = disabled.slice().sort().join(",");
    if (notifiedKey === lastNotifiedQuarantineRefs) return;
    lastNotifiedQuarantineRefs = notifiedKey;
    client.ui.flashNotification(
      `${disabled.length} Lua script${
        disabled.length === 1 ? "" : "s"
      } disabled: ${disabled.join(", ")}`,
      "warning",
      {
        timeout: 0,
        actions: [
          {
            name: "Re-enable",
            run: () => void system.reEnableScripts(disabled),
          },
        ],
      },
    );
  };

  system.ui = {
    get notifier() {
      return client.ui;
    },
    syscalls: () => {
      setLuaEnvSource(() => system.spaceLuaEnv.env);
      return [
        editorSyscalls(client),
        pageVarsSyscalls(system.pageScopes, clientPageVarsDeps(client)),
        markdownUiSyscalls(client),
        clientCodeWidgetSyscalls(client),
        syncSyscalls(client),
        themeSyscalls(client),
        oauthSyscalls(client),
        navigatorSyscalls(),
      ];
    },
    hiddenPages: () =>
      hiddenPageNames(
        client.pageListSource === "index",
        client.ui?.viewState.allPages ?? [],
      ),
    scriptsLoading: () => clearScriptViews(),
    scriptsLoaded: () => {
      notifyQuarantined();
      setViewDefaults(resolveViewDefaults(client.config));
      client.maybeDispatchWidgetsReady();
      void client.contentManager
        .upgradeDocumentEditorIfAvailable()
        .catch(console.error);
    },
    refreshAfterIndex: () => refreshEditorAfterIndex(client),
  };
}
