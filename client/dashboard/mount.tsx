import { render } from "preact";
import { App } from "./components/App.tsx";
import {
  type DashboardExtensions,
  DashboardExtensionsContext,
} from "./extensions.ts";
import { NotificationProvider } from "./notifications.tsx";

export function mountDashboard(extensions?: DashboardExtensions): void {
  render(
    <DashboardExtensionsContext.Provider value={extensions ?? {}}>
      <NotificationProvider>
        <App />
      </NotificationProvider>
    </DashboardExtensionsContext.Provider>,
    document.getElementById("root")!,
  );
}
