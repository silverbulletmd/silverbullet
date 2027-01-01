import {
  encodePageURI,
  type Path,
  parseToRef,
  type Ref,
} from "@silverbulletmd/silverbullet/lib/ref";
import { fileName } from "@silverbulletmd/silverbullet/lib/resolve";
import {
  BasenameIndex,
  type PathLookup,
  resolvePath,
} from "@silverbulletmd/silverbullet/lib/resolve_path";
import type {
  DocumentMeta,
  FileMeta,
  PageMeta,
} from "@silverbulletmd/silverbullet/type/index";
import type {
  FileRevisions,
  GitConflictAction,
  GitConflicts,
  GitSyncSnapshot,
  RecentChanges,
  SpaceActivity,
  SpaceLog,
} from "@silverbulletmd/silverbullet/type/revisions";
import type { ClientCore } from "../../client_core.ts";
import { lintPages, type SpaceLintDiagnostic } from "../../space_lint.ts";
import { spaceLintDeps } from "../../space_lint_deps.ts";
import { fileChangedEvent } from "../../space_lua/dependencies.ts";
import { fsEndpoint } from "../../spaces/constants.ts";
import { ServerError, serverJson } from "../../spaces/server_api.ts";
import type { SysCallMapping } from "../system.ts";

/**
 * A file path under `/.revisions/`. The server's own endpoints there start
 * with `_` (`_feed`, `_conflicts/…`), so a file whose path does too has that
 * `_` escaped to reach its history instead.
 */
function historyPath(path: string): string {
  return encodePageURI(path).replace(/^_/, "%5F");
}

function revisionsUrl(client: ClientCore, suffix: string): string {
  return `${client.httpSpacePrimitives.url.slice(0, -fsEndpoint.length)}/.revisions/${suffix}`;
}

/** The result of `space.mergeText` (the server's `/.merge`) */
type MergeTextResult = {
  status: "clean" | "conflicted";
  text: string;
};

export type NextNumberedPageNameOptions = {
  pad?: number;
  start?: number;
};

function optionInt(
  options: NextNumberedPageNameOptions,
  key: keyof NextNumberedPageNameOptions,
  min: number,
  fallback: number,
): number {
  const v = options[key];
  if (v === undefined || v === null) return fallback;
  if (typeof v !== "number" || !Number.isInteger(v) || v < min) {
    throw new Error(`Option ${key} must be an integer >= ${min}`);
  }
  return v;
}

/**
 * Computes `prefix` + (highest existing numeric suffix + 1, or `start`). Not
 * atomic with page creation: callers creating the page must handle a
 * collision.
 */
export function nextNumberedPageName(
  existingNames: Iterable<string>,
  prefix: string,
  options: NextNumberedPageNameOptions = {},
): string {
  if (typeof prefix !== "string") {
    throw new Error("Prefix must be a string");
  }
  const start = optionInt(options, "start", 0, 1);
  const pad = optionInt(options, "pad", 0, 0);
  let maxNum = start - 1;
  for (const name of existingNames) {
    if (name.length > prefix.length && name.startsWith(prefix)) {
      const rest = name.slice(prefix.length);
      if (/^\d+$/.test(rest)) {
        const n = Number.parseInt(rest, 10);
        if (Number.isSafeInteger(n) && n > maxNum) {
          maxNum = n;
        }
      }
    }
  }
  return `${prefix}${String(maxNum + 1).padStart(pad, "0")}`;
}

/** A diff from the revisions API, as text. */
async function fetchRevisionsDiff(
  client: ClientCore,
  suffix: string,
  what: string,
): Promise<string> {
  const resp = await client.httpSpacePrimitives.authenticatedFetch(
    revisionsUrl(client, suffix),
    { method: "GET" },
  );
  if (!resp.ok) {
    throw Object.assign(new Error(`Could not load ${what}: ${resp.status}`), {
      status: resp.status,
    });
  }
  return resp.text();
}

async function fetchRevisionsJson(
  client: ClientCore,
  suffix: string,
  body?: unknown,
): Promise<any> {
  // Public visitors have revisions hidden in boot config; probing would trigger login.
  if (
    !client.bootConfig.revisions ||
    client.bootConfig.revisions === "disabled"
  ) {
    throw Object.assign(
      new Error("Revisions are not available for this space"),
      { status: 404 },
    );
  }
  const resp = await client.httpSpacePrimitives.authenticatedFetch(
    revisionsUrl(client, suffix),
    {
      method: body === undefined ? "GET" : "POST",
      headers: {
        Accept: "application/json",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
  );
  if (resp.status === 404) {
    throw Object.assign(
      new Error("Revisions are not available for this space"),
      { status: resp.status },
    );
  }
  if (!resp.ok) {
    throw Object.assign(new Error(`Revisions request failed: ${resp.status}`), {
      status: resp.status,
    });
  }
  return resp.json();
}

/**
 * The index resolution syscalls answer from. The client's own index is only
 * trustworthy once the file list has loaded; before that, ask the space
 * directly rather than reporting everything as missing.
 */
async function resolutionIndex(client: ClientCore): Promise<BasenameIndex> {
  if (client.clientSystem.knownFilesLoaded) {
    return client.clientSystem.allKnownFiles;
  }
  const listing = new BasenameIndex();
  listing.rebuild(
    (await client.space.spacePrimitives.fetchFileList()).map((f) => f.name),
  );
  return listing;
}

export function spaceReadSyscalls(client: ClientCore): SysCallMapping {
  return {
    "space.getGitSyncStatus": {
      callback: (): Promise<GitSyncSnapshot> =>
        fetchRevisionsJson(client, "_sync"),
      description: "Reads Git sync status and its last successful check.",
    },
    "space.getGitConflictVersion": {
      callback: async (
        _ctx,
        id: string,
        generation: string,
        side: "local" | "remote",
      ): Promise<Uint8Array> => {
        if (side !== "local" && side !== "remote")
          throw new Error("Unknown conflict side");
        const response = await client.httpSpacePrimitives.authenticatedFetch(
          revisionsUrl(
            client,
            `_conflicts/${encodeURIComponent(id)}/${side}?generation=${encodeURIComponent(generation)}`,
          ),
          { method: "GET" },
        );
        if (!response.ok)
          throw Object.assign(
            new Error("Could not read this conflict version"),
            { status: response.status },
          );
        return new Uint8Array(await response.arrayBuffer());
      },
      description: "Downloads one original side of an unresolved Git conflict.",
      signatures: ["space.getGitConflictVersion(id, generation, side)"],
    },
    "space.getGitConflicts": {
      callback: (): Promise<GitConflicts> =>
        fetchRevisionsJson(client, "_conflicts"),
      description:
        "Lists unresolved Git conflicts with saved content versions.",
    },
    "space.lint": {
      callback: (
        _ctx,
        pages?: string | string[],
      ): Promise<SpaceLintDiagnostic[]> =>
        lintPages(
          spaceLintDeps(client),
          typeof pages === "string" ? [pages] : pages,
        ),
      description:
        "Lints pages the way the editor does — frontmatter and data block YAML, `space-lua` syntax, object validation against tag schemas, anchors — and also renders each `${...}` directive and Lua code widget, reporting those that fail. Without an argument, lints every page.",
      signatures: ["space.lint()", "space.lint(page)", "space.lint(pages)"],
      parameters: [
        {
          name: "pages",
          description:
            "A page name or a list of page names. Omit to lint all pages.",
          optional: true,
        },
      ],
      returns: [
        {
          type: "table",
          description:
            "A list of `{page, line, column, severity, message, source}`, ordered by page then position. `line` and `column` are 1-based. `severity` is `error`, `warning`, `info` or `hint`. `source` names what reported it: the linter's own name (`yaml`, `lua`, `objects` and `anchors` for the built-in ones) or else its `editor:lint` listener, `widget` (a failing directive or code widget), or `page` (the page could not be read). `hint` diagnostics, such as the X-Ray lens, are left out.",
        },
      ],
      examples: [
        { code: 'space.lint("Projects/Launch")' },
        {
          code: 'for _, d in ipairs(space.lint()) do\n  print(d.page .. ":" .. d.line .. ": " .. d.message)\nend',
        },
      ],
    },
    "space.listPages": {
      dependsOn: () => ["index"],
      callback: (): Promise<PageMeta[]> => client.space.fetchPageList(),
      description: "Lists all pages in the space.",
    },
    "space.readPage": {
      dependsOn: (name: string) => [fileChangedEvent(`${name}.md`)],
      callback: async (_ctx, name: string): Promise<string> =>
        (await client.space.readPage(name)).text,
      description: "Reads a page and returns its Markdown text.",
      signatures: ["space.readPage(name)"],
    },
    "space.readPageWithMeta": {
      dependsOn: (name: string) => [fileChangedEvent(`${name}.md`)],
      callback: (
        _ctx,
        name: string,
      ): Promise<{ text: string; meta: PageMeta }> =>
        client.space.readPage(name),
      description:
        "Reads a page and returns both its Markdown text and metadata.",
      signatures: ["space.readPageWithMeta(name)"],
    },
    "space.readRef": {
      dependsOn: (ref: string | Ref) => {
        const path = typeof ref === "string" ? parseToRef(ref)?.path : ref.path;
        return path ? [fileChangedEvent(path)] : ["index"];
      },
      callback: async (_ctx, ref: string | Ref): Promise<string> => {
        if (typeof ref === "string") {
          ref = parseToRef(ref)!;
          if (!ref) {
            throw new Error(`Invalid ref: ${ref}`);
          }
        }
        return (await client.space.readRef(ref)).text;
      },
      description:
        "Reads the text addressed by a page, header, or position reference.",
      signatures: ["space.readRef(ref)"],
    },
    "space.pageExists": {
      dependsOn: (name: string) => [fileChangedEvent(`${name}.md`)],
      callback: (_ctx, name: string): boolean =>
        resolvePath(`${name}.md`, "", client.clientSystem.allKnownFiles).exists,
      description: "Checks whether a page exists in the space.",
      signatures: ["space.pageExists(name)"],
    },
    "space.nextNumberedPageName": {
      dependsOn: () => ["index"],
      callback: async (
        _ctx,
        prefix: string,
        options?: NextNumberedPageNameOptions,
      ): Promise<string> => {
        const pages = await client.space.fetchPageList();
        return nextNumberedPageName(
          pages.map((p) => p.name),
          prefix,
          options ?? {},
        );
      },
      description:
        "Suggests the next numbered page name with the given prefix (highest existing numeric suffix + 1, or `start`, default 1). Pass `{ pad = N }` to zero-pad the number to at least N digits. The name is computed from the current page list and is not reserved: if you create a page with it, handle a collision (e.g. re-check `space.pageExists` before writing).",
      parameters: [
        {
          name: "prefix",
          type: "string",
          description: 'Page-name prefix, e.g. `"ADR/ADR-"`.',
        },
        {
          name: "options",
          type: "table",
          description:
            "Optional `{ pad?: number, start?: number }`: non-negative integers (defaults: no padding, start at 1). Other values raise an error.",
          optional: true,
        },
      ],
      returns: [
        {
          type: "string",
          description: "Suggested page name; not reserved.",
        },
      ],
      examples: [
        { code: 'space.nextNumberedPageName("ADR/ADR-", { pad = 4 })' },
      ],
    },
    "space.getPageMeta": {
      dependsOn: (name: string) => [fileChangedEvent(`${name}.md`)],
      callback: (_ctx, name: string): Promise<PageMeta> =>
        client.space.getPageMeta(name),
      description: "Returns metadata for a page.",
      signatures: ["space.getPageMeta(name)"],
    },
    "space.listPlugs": {
      callback: (): Promise<FileMeta[]> => client.space.listPlugs(),
      description: "Lists all plug files in the space.",
    },
    "space.listDocuments": {
      dependsOn: () => ["index"],
      callback: async (): Promise<DocumentMeta[]> =>
        await client.space.fetchDocumentList(),
      description: "Lists all non-page documents in the space.",
    },
    "space.readDocument": {
      dependsOn: (name: string) => [fileChangedEvent(name)],
      callback: async (_ctx, name: string): Promise<Uint8Array> =>
        (await client.space.readDocument(name)).data,
      description: "Reads a document as binary data.",
      signatures: ["space.readDocument(name)"],
    },
    "space.getDocumentMeta": {
      dependsOn: (name: string) => [fileChangedEvent(name)],
      callback: async (
        _ctx,
        name: string,
        mode?: "cheap",
      ): Promise<DocumentMeta> =>
        await client.space.getDocumentMeta(name, mode),
      description: "Returns metadata for a document.",
      signatures: ["space.getDocumentMeta(name, mode?)"],
    },
    // DEPRECATED, please use document versions instead, left here for backwards compatibility
    "space.listAttachments": {
      dependsOn: () => ["index"],
      callback: async (): Promise<DocumentMeta[]> =>
        await client.space.fetchDocumentList(),
      description: "Deprecated alias for space.listDocuments.",
      deprecated: "Use space.listDocuments instead.",
    },
    "space.readAttachment": {
      dependsOn: (name: string) => [fileChangedEvent(name)],
      callback: async (_ctx, name: string): Promise<Uint8Array> =>
        (await client.space.readDocument(name)).data,
      description: "Deprecated alias for space.readDocument.",
      deprecated: "Use space.readDocument instead.",
      signatures: ["space.readAttachment(name)"],
    },
    "space.getAttachmentMeta": {
      dependsOn: (name: string) => [fileChangedEvent(name)],
      callback: async (_ctx, name: string): Promise<DocumentMeta> =>
        await client.space.getDocumentMeta(name),
      description: "Deprecated alias for space.getDocumentMeta.",
      deprecated: "Use space.getDocumentMeta instead.",
      signatures: ["space.getAttachmentMeta(name)"],
    },
    "space.listFiles": {
      dependsOn: () => ["index"],
      callback: (): Promise<FileMeta[]> =>
        client.space.spacePrimitives.fetchFileList(),
      description: "Lists every file in the space.",
    },
    "space.listFolders": {
      dependsOn: () => ["index", "folder:changed"],
      callback: async (): Promise<string[] | null> => {
        // The local store in a synced space always keeps folders, so whether
        // the space does is the server's say
        if (!client.bootConfig.folders) {
          return null;
        }
        return (
          (await client.space.spacePrimitives.fetchListing()).folders ?? null
        );
      },
      description:
        "Lists every folder in the space, empty ones included, or null when the server doesn't keep folders of their own.",
    },
    "space.createFolder": {
      callback: (_ctx, path: string) =>
        client.space.spacePrimitives.createFolder(path),
      description:
        "Creates a folder, and any missing parent folders. Needs a server that keeps folders.",
      signatures: ["space.createFolder(path)"],
    },
    "space.deleteFolder": {
      callback: (_ctx, path: string, opts?: { recursive?: boolean }) =>
        client.space.spacePrimitives.deleteFolder(path, opts),
      description:
        "Deletes a folder: only an empty one, unless `recursive` is set, which deletes everything in it too.",
      signatures: [
        "space.deleteFolder(path)",
        "space.deleteFolder(path, { recursive = true })",
      ],
    },
    "space.getFileMeta": {
      dependsOn: (name: string) => [fileChangedEvent(name)],
      callback: (_ctx, name: string): Promise<FileMeta> =>
        client.space.spacePrimitives.getFileMeta(name),
      description: "Returns metadata for an arbitrary space file.",
      signatures: ["space.getFileMeta(name)"],
    },
    "space.readFile": {
      dependsOn: (name: string) => [fileChangedEvent(name)],
      callback: async (_ctx, name: string): Promise<Uint8Array> =>
        (await client.space.spacePrimitives.readFile(name)).data,
      description: "Reads an arbitrary space file as binary data.",
      signatures: ["space.readFile(name)"],
    },
    "space.readFileWithMeta": {
      dependsOn: (name: string) => [fileChangedEvent(name)],
      callback: async (
        _ctx,
        name: string,
      ): Promise<{ data: Uint8Array; meta: FileMeta }> =>
        await client.space.spacePrimitives.readFile(name),
      description: "Reads an arbitrary space file together with its metadata.",
      signatures: ["space.readFileWithMeta(name)"],
    },
    "space.collidingBasenames": {
      callback: async (): Promise<Record<string, Path[]>> =>
        (await resolutionIndex(client)).collidingBuckets(),
      description:
        "Returns every basename carried by more than one file, with the files carrying it.",
      signatures: ["space.collidingBasenames()"],
    },
    "space.lookupPaths": {
      callback: async (
        _ctx,
        paths: string[],
      ): Promise<Record<string, PathLookup>> => {
        const index = await resolutionIndex(client);

        const result: Record<string, PathLookup> = {};
        for (const path of paths) {
          result[path] = {
            exact: index.has(path),
            candidates: index.candidates(fileName(path)),
          };
        }
        return result;
      },
      description:
        "Looks up, for each path, whether it exists exactly and which files share its basename.",
      signatures: ["space.lookupPaths(paths)"],
    },
    "space.fileExists": {
      dependsOn: (name: string) => [fileChangedEvent(name)],
      callback: async (_ctx, name: string): Promise<boolean> => {
        // If a full sync has successfully completed (so we know what files exist)
        // and we have a snapshot, let's use the snapshot
        if (
          client.fullSyncCompleted &&
          !client.eventedSpacePrimitives.isSnapshotEmpty()
        ) {
          return !!client.eventedSpacePrimitives.getSnapshot()[name];
        }
        try {
          await client.space.spacePrimitives.getFileMeta(name);
          return true;
        } catch {
          // Assumption: any error means the file does not exist
          return false;
        }
      },
      description: "Checks whether an arbitrary file exists in the space.",
      signatures: ["space.fileExists(name)"],
    },
    "space.listRevisions": {
      callback: (_ctx, path: string, before?: string): Promise<FileRevisions> =>
        fetchRevisionsJson(
          client,
          `${historyPath(path)}${before ? `?before=${before}` : ""}`,
        ),
      description: "Lists the revision history of a file.",
      signatures: ["space.listRevisions(path, before?)"],
    },
    "space.getRevision": {
      callback: async (
        _ctx,
        path: string,
        rev: string,
        parent?: boolean,
      ): Promise<string> => {
        const resp = await client.httpSpacePrimitives.authenticatedFetch(
          revisionsUrl(
            client,
            `${historyPath(path)}?rev=${rev}${parent ? "&parent=1" : ""}`,
          ),
          { method: "GET" },
        );
        if (!resp.ok) {
          throw Object.assign(
            new Error(`Could not load revision: ${resp.status}`),
            { status: resp.status },
          );
        }
        return resp.text();
      },
      description:
        "Reads the text of a file as it was at a given revision, or at that revision's parent.",
      signatures: ["space.getRevision(path, rev, parent?)"],
    },
    "space.getRevisionDiff": {
      callback: (_ctx, path: string, rev?: string): Promise<string> =>
        fetchRevisionsDiff(
          client,
          `${historyPath(path)}?${rev ? `rev=${rev}&` : ""}format=diff`,
          "revision diff",
        ),
      description:
        "Reads a unified diff of a revision's own change (vs its parent), or of the uncommitted change when no revision is given.",
      signatures: ["space.getRevisionDiff(path, rev?)"],
    },
    "space.getSpaceLog": {
      callback: (_ctx, before?: string, q?: string): Promise<SpaceLog> => {
        const params: string[] = [];
        if (before) params.push(`before=${encodeURIComponent(before)}`);
        if (q) params.push(`q=${encodeURIComponent(q)}`);
        return fetchRevisionsJson(
          client,
          params.length ? `?${params.join("&")}` : "",
        );
      },
      description:
        "Lists the space-wide commit log. Each commit's `files` — and the `uncommitted` list — are tables of `{path, status}`, where `status` is `added`, `modified`, `deleted` or `renamed`. When `more` is true, pass the result's `cursor` as `before` to load older commits. On a space that mounts folders of others, the log includes their commits to those folders, each labeled with its `space`.",
      signatures: ["space.getSpaceLog(before?, q?)"],
    },
    "space.getRecentChanges": {
      callback: (_ctx, cursor?: string): Promise<RecentChanges> =>
        fetchRevisionsJson(
          client,
          `_feed${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`,
        ),
      description:
        "Lists recent page changes, newest first, with bursts of edits to one page folded into one entry. Pass the previous result's `cursor` to load older ones.",
      signatures: ["space.getRecentChanges(cursor?)"],
    },
    "space.getRangeDiff": {
      callback: (
        _ctx,
        path: string,
        from: string,
        to: string,
        renamedFrom?: string,
      ): Promise<string> => {
        const query = `rev=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}${
          renamedFrom ? `&renamedFrom=${encodeURIComponent(renamedFrom)}` : ""
        }`;
        return fetchRevisionsDiff(
          client,
          `${historyPath(path)}?${query}`,
          "range diff",
        );
      },
      description:
        "Reads a unified diff of a file between two revisions (from is the older one). Pass `renamedFrom`, the file's path before a rename within that range, to see only its content change.",
      signatures: ["space.getRangeDiff(path, from, to, renamedFrom?)"],
    },
    "space.getActivity": {
      callback: (
        _ctx,
        since?: number,
        filesSince?: number,
        top?: number,
      ): Promise<SpaceActivity> => {
        const params: string[] = [];
        if (since !== undefined) params.push(`since=${since}`);
        if (filesSince !== undefined) params.push(`filesSince=${filesSince}`);
        if (top !== undefined) params.push(`top=${top}`);
        return fetchRevisionsJson(
          client,
          `_activity${params.length ? `?${params.join("&")}` : ""}`,
        );
      },
      description:
        "Summarizes revision activity: the timestamps of commits since a point in time, and the most frequently changed files. Arguments are unix seconds. Omitted ones use the server defaults.",
      signatures: ["space.getActivity(since?, filesSince?, top?)"],
    },
    "space.mergeText": {
      callback: async (
        _ctx,
        base: string,
        local: string,
        remote: string,
      ): Promise<MergeTextResult | null> => {
        try {
          return await serverJson<MergeTextResult>(client, ".merge", {
            body: { base, local, remote },
          });
        } catch (e) {
          // An input already has conflict markers (409) or is too large (413)
          if (
            e instanceof ServerError &&
            (e.status === 409 || e.status === 413)
          ) {
            return null;
          }
          throw e;
        }
      },
      description:
        "Three-way merges `local` and `remote` against their common `base` on the server, without writing anything. Overlapping changes are kept as conflict markers. Returns nil when the texts can't be merged (one already contains conflict markers, or is too large).",
      parameters: [
        {
          name: "base",
          type: "string",
          description: "Common ancestor of both versions.",
        },
        { name: "local", type: "string", description: "Local version." },
        { name: "remote", type: "string", description: "Remote version." },
      ],
      returns: [
        {
          description:
            'Table with `status` ("clean" or "conflicted") and the merged `text`, or nil when not mergeable.',
        },
      ],
      examples: [
        {
          code: 'local merged = space.mergeText("a\\nb\\n", "A\\nb\\n", "a\\nB\\n")\nif merged then\n  print(merged.status, merged.text)\nend',
        },
      ],
    },
  };
}

export function spaceWriteSyscalls(editor: ClientCore): SysCallMapping {
  return {
    "space.syncGitNow": {
      callback: () => fetchRevisionsJson(editor, "_sync", {}),
      description: "Requests sync on the existing Git connection.",
    },
    "space.resolveGitConflict": {
      callback: (
        _ctx,
        id: string,
        generation: string,
        contentRevision: string,
        action: GitConflictAction,
      ): Promise<GitConflicts> =>
        fetchRevisionsJson(editor, `_conflicts/${encodeURIComponent(id)}`, {
          generation,
          contentRevision,
          action,
        }),
      description:
        "Resolves a Git conflict if the merge and saved content still match.",
      signatures: [
        "space.resolveGitConflict(id, generation, contentRevision, action)",
      ],
    },
    "space.writePage": {
      callback: (_ctx, name: string, text: string): Promise<PageMeta> =>
        editor.space.writePage(name, text),
      description: "Writes Markdown text to a page and returns its metadata.",
      signatures: ["space.writePage(name, text)"],
    },
    "space.deletePage": {
      callback: async (_ctx, name: string) => {
        console.log("Deleting page");
        await editor.space.deletePage(name);
      },
      description: "Deletes a page from the space.",
      signatures: ["space.deletePage(name)"],
    },
    "space.writeDocument": {
      callback: (_ctx, name: string, data: Uint8Array): Promise<DocumentMeta> =>
        editor.space.writeDocument(name, data),
      description: "Writes binary document data and returns its metadata.",
      signatures: ["space.writeDocument(name, data)"],
    },
    "space.deleteDocument": {
      callback: async (_ctx, name: string) => {
        await editor.space.deleteDocument(name);
      },
      description: "Deletes a document from the space.",
      signatures: ["space.deleteDocument(name)"],
    },
    "space.writeFile": {
      callback: (_ctx, name: string, data: Uint8Array): Promise<FileMeta> =>
        editor.space.spacePrimitives.writeFile(name, data),
      description: "Writes an arbitrary binary file and returns its metadata.",
      signatures: ["space.writeFile(name, data)"],
    },
    "space.deleteFile": {
      callback: (_ctx, name: string) =>
        editor.space.spacePrimitives.deleteFile(name),
      description: "Deletes an arbitrary file from the space.",
      signatures: ["space.deleteFile(name)"],
    },
    "space.createRevisionSnapshot": {
      callback: async (): Promise<boolean> => {
        const resp = await editor.httpSpacePrimitives.authenticatedFetch(
          revisionsUrl(editor, ""),
          { method: "POST", headers: { Accept: "application/json" } },
        );
        if (resp.status === 404) {
          throw new Error("Revisions are not available for this space");
        }
        if (resp.status === 409) {
          throw new Error("Revisions are not managed for this space");
        }
        if (!resp.ok) {
          throw new Error(`Snapshot request failed: ${resp.status}`);
        }
        return (await resp.json()).committed === true;
      },
      description:
        "Commits everything outstanding as a revision now, rather than waiting for the automatic commit. False if there was nothing to commit.",
      signatures: ["space.createRevisionSnapshot()"],
    },
  };
}
