import type { Client } from "../client.ts";
import type { ClientCore } from "../client_core.ts";
import {
  buildResolveTransclusion,
  buildTranslateUrls,
} from "../codemirror/widgets/widget_util.ts";
import {
  bakeMarkdown,
  createRenderContext,
  evalDirectiveText,
  type PortableMarkdownResult,
  type RenderContext,
  type RenderHost,
  registerDispose,
} from "./compose.ts";
import type { Tracker } from "../space_lua/dependencies.ts";
import type { TaskRefs } from "./inline.ts";
import type { MarkdownRenderOptions } from "./markdown_render.ts";

export type SandboxOptions = {
  /** Height-cache key; defaults to one derived from the sandbox's HTML */
  sandboxKey?: string;
  onSandboxMessage?: (message: any, iframe: HTMLIFrameElement) => void;
};

/** A render host without the DOM: it renders text and mounts nothing. */
function coreRenderHost(client: ClientCore): RenderHost {
  const resolveTransclusion = buildResolveTransclusion(client);
  return {
    space: client.space,
    sle: client.clientSystem.spaceLuaEnv,
    pageScopes: client.clientSystem.pageScopes,
    syntaxExtensions: client.config.get("syntaxExtensions", {}),
    allPages: [],
    renderOptions: {
      shortWikiLinks: client.config.get("shortWikiLinks", true),
      translateUrls: buildTranslateUrls(client),
      resolveTransclusion,
    },
    resolveTransclusion,
    viewMarkdown: async (view) => {
      const { viewRowsMarkdown } = await import(
        "../navigator/rows_markdown.ts"
      );
      return viewRowsMarkdown(view, client.clientSystem.spaceLuaEnv.env);
    },
  };
}

export function renderHostForClient(
  client: Client,
  opts: SandboxOptions = {},
): RenderHost {
  return {
    ...coreRenderHost(client),
    allPages: client.ui.viewState.allPages,
    createSandbox: (widget) => {
      const host = document.createElement("div");
      const html = typeof widget.html === "string" ? widget.html : "";
      const script = typeof widget.script === "string" ? widget.script : "";
      // Lets a widget re-run tell an unchanged sandbox from a changed one
      host.dataset.sandboxContent = contentHash(`${html}\0${script}`);
      const key = opts.sandboxKey ?? `nested:${html.slice(0, 80)}`;
      const cachedHeight = client.widgetCache.getCachedWidgetHeight(key);
      const reserved = `${cachedHeight > 0 ? cachedHeight : 150}px`;
      // Hold the height until the lazily imported iframe is attached, so
      // measurements don't see an empty host and shrink the page
      host.style.height = reserved;
      let disposed = false;
      let disposeIFrame: (() => void) | undefined;
      registerDispose(host, () => {
        disposed = true;
        disposeIFrame?.();
      });
      // Imported on first use: the sandbox module preloads iframes on load
      void import("../sandbox/widget_sandbox_iframe.ts").then(
        ({ createWidgetSandboxIFrame }) => {
          // Re-renders often discard a host before the import resolves
          if (disposed) return;
          const sandbox = createWidgetSandboxIFrame(
            client,
            key,
            {
              html,
              script,
            },
            (message) => opts.onSandboxMessage?.(message, iframe),
          );
          const iframe = sandbox.iframe;
          disposeIFrame = sandbox.dispose;
          iframe.style.height = reserved;
          iframe.style.display = "block";
          host.append(iframe);
          host.style.height = "";
        },
      );
      return host;
    },
    mountView: (el, view, pageName) => {
      let unmount: (() => void) | undefined;
      let disposed = false;
      // Imported on first use: the navigator UI pulls in the whole editor
      void import("../navigator/ui/components/inline_view.tsx").then(
        ({ mountInlineView }) => {
          if (!disposed) unmount = mountInlineView(el, client, view, pageName);
        },
      );
      return () => {
        disposed = true;
        unmount?.();
      };
    },
  };
}

/** The context `${…}` widgets render, copy and bake in. */
export function liveContextForClient(
  client: Client,
  opts: {
    // The page Copy/Bake text is computed for; defaults to the open page
    page?: { name: string };
    sourcePage?: string;
    // "page" when the rendered text is `sourcePage`'s source
    taskRefs?: TaskRefs;
    track?: Tracker;
  } & SandboxOptions = {},
): RenderContext {
  return createRenderContext(renderHostForClient(client, opts), {
    hostPage: opts.page ??
      client.currentPageMeta() ?? { name: client.currentName() },
    sourcePage: opts.sourcePage ?? opts.page?.name ?? client.currentName(),
    taskRefs: opts.taskRefs,
    track: opts.track,
  });
}

/** Evaluates a `${…}` expression as the page renders it. */
export async function evaluateExpression(
  client: Client,
  expr: string,
  page?: { name: string },
): Promise<{ value: unknown; ctx: RenderContext }> {
  const ctx = liveContextForClient(client, { page });
  return { value: await evalDirectiveText(expr, ctx), ctx };
}

/** Bake text of a `${…}` expression (Bake into page, Baked Sections: Update). */
export async function expressionToPortableMarkdown(
  client: Client,
  expr: string,
  page?: { name: string },
): Promise<PortableMarkdownResult> {
  const { value, ctx } = await evaluateExpression(client, expr, page);
  return bakeMarkdown(value, ctx);
}

export function staticContextForClient(
  client: ClientCore,
  renderOptions: MarkdownRenderOptions,
  // Syscall contract: the caller passes the page's text, so "page" unless
  // told otherwise
  taskRefs: TaskRefs,
  hostPageName = client.currentName(),
): RenderContext {
  const host: RenderHost = {
    ...coreRenderHost(client),
    renderOptions,
  };
  return createRenderContext(host, {
    hostPage: { name: hostPageName },
    taskRefs,
  });
}

// FNV-1a: cheap and stable, only compared for equality
function contentHash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}
