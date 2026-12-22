let workbenchStylesPromise: Promise<void> | undefined;

/** Loads `.client/workbench.css` once, on demand, before rendering the Workbench UI. */
export function ensureWorkbenchStyles(): Promise<void> {
  if (typeof document === "undefined") {
    return Promise.resolve();
  }
  const existing = document.querySelector<HTMLLinkElement>(
    'link[data-sb-workbench-styles="1"]',
  );
  if (existing) {
    return workbenchStylesPromise ?? Promise.resolve();
  }
  workbenchStylesPromise = new Promise<void>((resolve) => {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = ".client/workbench.css";
    link.dataset.sbWorkbenchStyles = "1";
    const done = () => resolve();
    link.addEventListener("load", done, { once: true });
    link.addEventListener("error", done, { once: true });
    document.head.append(link);
  });
  return workbenchStylesPromise;
}
