import { editor } from "@silverbulletmd/silverbullet/syscalls";
import type { Client } from "../client.ts";
import { lintPages } from "../space_lint.ts";
import { spaceLintDeps } from "../space_lint_deps.ts";
import { LuaEnv } from "../space_lua/runtime.ts";
import { configurationModel } from "./configuration/configuration_commands.ts";
import type { Section } from "./configuration/configuration_model.ts";
import { saveCurrentLayout } from "./configuration/layout.ts";
import { consoleLog } from "./console/console_log.ts";
import { ConsoleSession } from "./console/console_session.ts";
import { dataModel, schemaDrafts } from "./data/data_commands.ts";
import { updateByName } from "./libraries/libraries_backend.ts";
import { runLibraryUpdate } from "./libraries/libraries_commands.ts";
import { DeepCheck } from "./maintenance/deep_check.ts";
import {
  MaintenanceMonitor,
  maintenanceWatch,
} from "./maintenance/maintenance_sources.ts";
import { QueryBuilder } from "./query/query_builder.ts";
import {
  openQuery,
  type QuerySpan,
  showQueryEditor,
} from "./query/query_open.ts";
import { WorkbenchView } from "./workbench.tsx";

export type WorkbenchRuntime = {
  WorkbenchView: typeof WorkbenchView;
  session: ConsoleSession;
  builder: QueryBuilder;
  maintenance: MaintenanceMonitor;
  configuration: ReturnType<typeof configurationModel>;
  data: ReturnType<typeof dataModel>;
  schemas: ReturnType<typeof schemaDrafts>;
  openConfiguration: (section: Section) => void;
  saveLayout: () => Promise<void>;
  runLibraryUpdate: (args?: unknown[]) => Promise<void>;
  openQuery: (span?: QuerySpan) => Promise<void>;
  showQueryEditor: (from: number, to: number) => Promise<void>;
};

export function createWorkbenchRuntime(client: Client): WorkbenchRuntime {
  const session = new ConsoleSession({
    spaceEnv: () => client.clientSystem.spaceLuaEnv.env,
    currentPage: () => client.currentName(),
    pageContext: async (page) => {
      const scope = await client.clientSystem.pageScopes.get(page);
      if (scope?.firstError) throw new Error(scope.firstError);
      return {
        env:
          scope?.env ??
          new LuaEnv(client.clientSystem.spaceLuaEnv.env, { boundary: true }),
        meta: {
          ...(await client.objectIndex.getObjectByRef(page, "page", page)),
          name: page,
        },
      };
    },
    log: consoleLog,
    ui: () => client.ui,
  });
  const builder = new QueryBuilder();
  const maintenance = new MaintenanceMonitor(
    maintenanceWatch(client),
    new DeepCheck((opts) => lintPages(spaceLintDeps(client), undefined, opts)),
  );
  const configuration = configurationModel(client);
  const data = dataModel(client, builder);
  const schemas = schemaDrafts(client);

  return {
    WorkbenchView,
    session,
    builder,
    maintenance,
    configuration,
    data,
    schemas,
    openConfiguration: (section) => configuration.showSection(section),
    saveLayout: async () => {
      let result: Awaited<ReturnType<typeof saveCurrentLayout>>;
      try {
        result = await saveCurrentLayout(configuration);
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
    runLibraryUpdate: (args) =>
      runLibraryUpdate(args, updateByName, (message, type) =>
        client.ui.flashNotification(message, type),
      ),
    openQuery: (span) => openQuery(client, builder, span),
    showQueryEditor: (from, to) =>
      showQueryEditor(client, builder, {
        page: client.currentName(),
        from,
        to,
      }),
  };
}
