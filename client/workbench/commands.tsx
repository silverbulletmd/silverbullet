import { useEffect, useState } from "preact/hooks";
import type { Client } from "../client.ts";
import { showView, toggleView } from "../navigator/navigator.ts";
import {
  type NativeViewProps,
  registerNativeView,
} from "../navigator/ui/native_views.ts";
import {
  EDIT_QUERY_COMMAND,
  WORKBENCH_TABS,
  WORKBENCH_VIEW,
} from "../navigator/views/workbench.ts";
import type { CommandHook } from "../plugos/hooks/command.ts";
import type { SlashCommand } from "../types/command.ts";
import { LIBRARY_COMMANDS } from "./libraries/libraries_commands.ts";
import type { WorkbenchRuntime } from "./workbench_runtime.tsx";
import { ensureWorkbenchStyles } from "./workbench_styles.ts";
import { openWorkbench, type WorkbenchTarget } from "./workbench_target.ts";

const runtimePromises = new WeakMap<Client, Promise<WorkbenchRuntime>>();
const resolvedRuntimes = new WeakMap<Client, WorkbenchRuntime>();

function loadWorkbenchRuntime(client: Client): Promise<WorkbenchRuntime> {
  let promise = runtimePromises.get(client);
  if (!promise) {
    promise = Promise.all([
      import("./workbench_runtime.tsx"),
      ensureWorkbenchStyles(),
    ]).then(([{ createWorkbenchRuntime }]) => {
      const runtime = createWorkbenchRuntime(client);
      resolvedRuntimes.set(client, runtime);
      return runtime;
    });
    runtimePromises.set(client, promise);
  }
  return promise;
}

function LazyWorkbenchView(props: NativeViewProps) {
  const [runtime, setRuntime] = useState<WorkbenchRuntime | undefined>(() =>
    resolvedRuntimes.get(props.client),
  );
  useEffect(() => {
    let active = true;
    void loadWorkbenchRuntime(props.client).then((loaded) => {
      if (active) setRuntime(loaded);
    });
    return () => {
      active = false;
    };
  }, [props.client]);

  if (!runtime) {
    return <div className="sb-wb-tabs" />;
  }
  const WorkbenchView = runtime.WorkbenchView;
  return (
    <WorkbenchView
      {...props}
      session={runtime.session}
      builder={runtime.builder}
      maintenance={runtime.maintenance}
      configuration={runtime.configuration}
      data={runtime.data}
      schemas={runtime.schemas}
    />
  );
}

export function registerWorkbenchCommands(
  client: Client,
  hook: CommandHook,
): void {
  registerNativeView(WORKBENCH_VIEW, LazyWorkbenchView);
  hook.registerCommand({
    name: "Workbench: Toggle",
    key: "Ctrl-Alt-j",
    mac: "Cmd-Alt-j",
    run: async () => {
      if ((await toggleView(WORKBENCH_VIEW)) === "closed") {
        client.focus();
        return;
      }
      // The panel took focus; `false` stops the palette handing it back to the editor
      return false;
    },
  });
  // One per tab: opens the Workbench on it, or switches an open one to it,
  // never closing it (that is what Toggle is for)
  for (const tab of WORKBENCH_TABS) {
    hook.registerCommand({
      name: `Workbench: ${tab}`,
      menu: {
        location: "workbench",
        group: "1_tabs",
        order: WORKBENCH_TABS.indexOf(tab),
        label: tab,
      },
      run: async () => {
        await showView(WORKBENCH_VIEW, { segment: tab });
        return false;
      },
    });
  }
  // The Code tab's sections under the names of the tabs they replace, and the
  // Data tab's Schema view
  const targets: [string, WorkbenchTarget][] = [
    ["Workbench: Scripts", { tab: "Code", section: "lua" }],
    ["Workbench: Styles", { tab: "Code", section: "style" }],
    ["Workbench: Schema", { tab: "Data", view: "schema" }],
  ];
  for (const [name, target] of targets) {
    hook.registerCommand({
      name,
      run: async () => {
        await openWorkbench(target);
        return false;
      },
    });
  }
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
    run: async () => {
      const runtime = await loadWorkbenchRuntime(client);
      runtime.openConfiguration("configuration");
      await showView(WORKBENCH_VIEW, { segment: "Configuration" });
      return false;
    },
  });
  hook.registerCommand({
    name: "Configuration: Keyboard Shortcuts",
    requireMode: "rw",
    menu: {
      location: "edit",
      group: "8_preferences",
      label: "Keyboard Shortcuts…",
    },
    run: async () => {
      const runtime = await loadWorkbenchRuntime(client);
      runtime.openConfiguration("keyBindings");
      await showView(WORKBENCH_VIEW, { segment: "Configuration" });
      return false;
    },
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
      const runtime = await loadWorkbenchRuntime(client);
      await runtime.saveLayout();
    },
  });
  for (const { name, focus, requireMode, menu, menuMac } of LIBRARY_COMMANDS) {
    hook.registerCommand({
      name,
      requireMode,
      menu,
      menuMac,
      run: async () => {
        await openWorkbench({ tab: "Libraries", focus });
        // The panel took focus; `false` stops the palette handing it back to the editor
        return false;
      },
    });
  }
  // Called by the Shared Pages view of the Share Collections library; opens nothing
  hook.registerCommand({
    name: "Library: Update",
    hide: true,
    requireMode: "rw",
    run: async (args?: unknown[]) => {
      const runtime = await loadWorkbenchRuntime(client);
      await runtime.runLibraryUpdate(args);
      return false;
    },
  });
  // The ⋯ menu of a query widget passes the query; the palette leaves it to the cursor
  hook.registerCommand({
    name: EDIT_QUERY_COMMAND,
    run: async (args?: unknown[]) => {
      const runtime = await loadWorkbenchRuntime(client);
      await runtime.openQuery(
        args?.[0] as { from: number; to: number; expr: string } | undefined,
      );
      return false;
    },
  });
}

/**
 * `/Query…`: opens the Workbench on the Query tab with the query editor
 * showing, bound to where it was typed. The hook has already removed the
 * typed text when this runs.
 */
export function querySlashCommand(client: Client): SlashCommand {
  return {
    name: "Query…",
    description: "Build a query in the Workbench and insert it here",
    icon: "search",
    aliases: ["query", "database"],
    group: "Insert",
    priority: 40,
    exceptContexts: ["FencedCode", "FrontMatter", "LuaDirective"],
    run: async () => {
      const head = client.editorView.state.selection.main.head;
      const runtime = await loadWorkbenchRuntime(client);
      await runtime.showQueryEditor(head, head);
      return { options: [] };
    },
  };
}
