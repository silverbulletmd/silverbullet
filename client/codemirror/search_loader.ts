import type { EditorView } from "@codemirror/view";

let searchModule: typeof import("@codemirror/search") | null = null;
let searchPromise: Promise<typeof import("@codemirror/search")> | null = null;

function loadSearchModule(): Promise<typeof import("@codemirror/search")> {
  if (searchModule) return Promise.resolve(searchModule);
  searchPromise ??= import("@codemirror/search")
    .then((mod) => {
      searchModule = mod;
      return mod;
    })
    .catch((err) => {
      searchPromise = null;
      throw err;
    });
  return searchPromise;
}

/** Lazily loads `@codemirror/search` and opens the native CodeMirror search panel. */
export async function openSearchPanelLazy(view: EditorView): Promise<boolean> {
  const mod = await loadSearchModule();
  return mod.openSearchPanel(view);
}

/** Closes the native CodeMirror search panel, loading `@codemirror/search` only if needed. */
export function closeSearchPanelLazy(view: EditorView): boolean {
  if (!searchModule) {
    void loadSearchModule().then((mod) => mod.closeSearchPanel(view));
    return false;
  }
  return searchModule.closeSearchPanel(view);
}
