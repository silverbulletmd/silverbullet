import type { ObjectValue } from "@silverbulletmd/silverbullet/type/index";
import type { ClientCore } from "../../client_core.ts";

import {
  type ObjectIndex,
  ObjectValidationError,
} from "../../data/object_index.ts";
import { explainQuery } from "../../data/index_engine/query_explain.ts";
import { tagChangedEvent } from "../../space_lua/dependencies.ts";
import type {
  LuaCollectionQuery,
  LuaQueryCollection,
} from "../../space_lua/query_collection.ts";
import {
  BUSY_LIMIT_DEFAULT_MS,
  makeLuaBudget,
} from "../../space_lua/budget.ts";
import {
  jsToLuaValue,
  LuaEnv,
  LuaStackFrame,
  type LuaTable,
  type LuaValue,
  luaValueToJS,
} from "../../space_lua/runtime.ts";
import type { SysCallMapping } from "../system.ts";
import { describeSchemas, tagSchema } from "./schema_introspection.ts";

export function indexSyscalls(
  objectIndex: ObjectIndex,
  client: ClientCore,
): SysCallMapping {
  return {
    "index.tag": {
      dependsOn: (tag: string) => [tagChangedEvent(tag)],
      callback: (_ctx, tagName: string): LuaQueryCollection => {
        return objectIndex.objectsWithTag(tagName);
      },
      description: "Returns objects carrying a tag as a query collection.",
      signatures: ["index.tag(tagName)"],
    },
    // Alias for tag
    "index.objects": {
      dependsOn: (tag: string) => [tagChangedEvent(tag)],
      callback: (_ctx, tagName: string): LuaQueryCollection => {
        return objectIndex.objectsWithTag(tagName);
      },
      description: "Returns objects carrying a tag as a query collection.",
      signatures: ["index.objects(tagName)"],
    },
    "index.pages": {
      dependsOn: () => [tagChangedEvent("page")],
      callback: (_ctx, tagName?: string): LuaQueryCollection => {
        return objectIndex.rootTaggedObjects("page", tagName);
      },
      description:
        "Returns all pages, optionally filtered by a user tag, as a query collection.",
      signatures: ["index.pages(tagName?)"],
    },
    "index.subPages": {
      dependsOn: () => [tagChangedEvent("page")],
      callback: (_ctx, pageName: string): LuaQueryCollection => {
        return objectIndex.subPages(pageName);
      },
      description:
        "Returns pages nested below a page name as a query collection.",
      signatures: ["index.subPages(pageName)"],
    },
    "index.documents": {
      dependsOn: () => [tagChangedEvent("document")],
      callback: (): LuaQueryCollection => {
        return objectIndex.objectsWithTag("document");
      },
      description: "Returns all indexed documents as a query collection.",
    },
    "index.links": {
      dependsOn: () => [tagChangedEvent("link")],
      callback: (): LuaQueryCollection => {
        return objectIndex.objectsWithTag("link");
      },
      description:
        "Deprecated: returns all indexed links, a view over relations, as a query collection. Use index.relations instead.",
    },
    "index.relations": {
      dependsOn: () => [tagChangedEvent("relation")],
      callback: (_ctx, kind?: string): LuaQueryCollection => {
        return objectIndex.relations(kind);
      },
      description:
        "Returns all indexed relations, optionally filtered by kind, as a query collection.",
      signatures: ["index.relations(kind?)"],
    },
    "index.contentPages": {
      dependsOn: () => [tagChangedEvent("page")],
      callback: (_ctx, tagName?: string): LuaQueryCollection => {
        return objectIndex.contentPages(tagName);
      },
      description:
        "Returns non-Library pages, optionally filtered by a user tag, as a query collection.",
      signatures: ["index.contentPages(tagName?)"],
    },
    "index.libraryPages": {
      dependsOn: () => [tagChangedEvent("page")],
      callback: (_ctx, tagName?: string): LuaQueryCollection => {
        return objectIndex.libraryPages(tagName);
      },
      description:
        "Returns Library pages (everything under Library/), optionally filtered by a user tag, as a query collection.",
      signatures: ["index.libraryPages(tagName?)"],
    },
    "index.metaPages": {
      dependsOn: () => [tagChangedEvent("page")],
      callback: (_ctx, tagName?: string): LuaQueryCollection => {
        return objectIndex.libraryPages(tagName);
      },
      description: "Deprecated alias of index.libraryPages",
      signatures: ["index.metaPages(tagName?)"],
    },
    "index.tasks": {
      dependsOn: () => [tagChangedEvent("task")],
      callback: (_ctx, tagName?: string): LuaQueryCollection => {
        return objectIndex.rootTaggedObjects("task", tagName);
      },
      description:
        "Returns all tasks, optionally filtered by a user tag, as a query collection.",
      signatures: ["index.tasks(tagName?)"],
    },
    "index.headers": {
      dependsOn: () => [tagChangedEvent("header")],
      callback: (_ctx, tagName?: string): LuaQueryCollection => {
        return objectIndex.rootTaggedObjects("header", tagName);
      },
      description:
        "Returns all headers, optionally filtered by a user tag, as a query collection.",
      signatures: ["index.headers(tagName?)"],
    },
    "index.items": {
      dependsOn: () => [tagChangedEvent("item")],
      callback: (_ctx, tagName?: string): LuaQueryCollection => {
        return objectIndex.rootTaggedObjects("item", tagName);
      },
      description:
        "Returns all list items, optionally filtered by a user tag, as a query collection.",
      signatures: ["index.items(tagName?)"],
    },
    "index.paragraphs": {
      dependsOn: () => [tagChangedEvent("paragraph")],
      callback: (_ctx, tagName?: string): LuaQueryCollection => {
        return objectIndex.rootTaggedObjects("paragraph", tagName);
      },
      description:
        "Returns indexed paragraphs, optionally filtered by a user tag, as a query collection.",
      signatures: ["index.paragraphs(tagName?)"],
    },
    "index.tables": {
      dependsOn: () => [tagChangedEvent("table")],
      callback: (_ctx, tagName?: string): LuaQueryCollection => {
        return objectIndex.rootTaggedObjects("table", tagName);
      },
      description:
        "Returns indexed table rows, optionally filtered by a user tag, as a query collection.",
      signatures: ["index.tables(tagName?)"],
    },
    "index.data": {
      dependsOn: (tagName?: string) =>
        tagName ? [tagChangedEvent(tagName)] : ["index"],
      callback: (_ctx, tagName?: string): LuaQueryCollection => {
        return objectIndex.dataObjects(tagName);
      },
      description:
        "Returns objects from fenced data blocks (```data and ```#name), optionally filtered by a tag, as a query collection.",
      signatures: ["index.data(tagName?)"],
    },
    "index.tags": {
      dependsOn: () => ["index"],
      callback: (): LuaQueryCollection => {
        return objectIndex.tagRecords();
      },
      description: "Returns all indexed tag objects as a query collection.",
    },
    "index.describeSchema": {
      // Reads config, not the index: config only changes on a script reload,
      // which renders every widget again anyway
      callback: (): Record<string, unknown> => {
        return describeSchemas(client.config.get(["tags"], {}));
      },
      description:
        "Returns raw JSON Schemas for every configured tag that declares one.",
    },
    "index.tagSchema": {
      // Config, like index.describeSchema: no dependency
      callback: (_ctx, tagName: string): unknown | null => {
        return tagSchema(client.config.get(["tags"], {}), tagName);
      },
      description:
        "Returns the raw JSON Schema for a tag, or nil when none is declared.",
      signatures: ["index.tagSchema(tagName)"],
    },
    "index.explainQuery": {
      // Config, like index.tagSchema: no dependency
      callback: async (
        _ctx,
        text: string,
        bindings?: Record<string, unknown>,
      ): Promise<LuaValue> => {
        // As `evalQueryText` (workbench/query/query_source.ts) evaluates queries
        const env = client.clientSystem.spaceLuaEnv.env;
        const tl = new LuaEnv();
        tl.setLocal("_GLOBAL", env);
        const budget = makeLuaBudget({ busyLimitMs: BUSY_LIMIT_DEFAULT_MS });
        const sf = new LuaStackFrame(tl, null, undefined, undefined, {
          closeStack: undefined,
          budget,
        });
        try {
          const explanation = await explainQuery(text, {
            engine: objectIndex.engine(),
            env,
            sf,
            config: client.config,
            bindings:
              bindings &&
              Object.fromEntries(
                Object.entries(bindings).map(([k, v]) => [k, jsToLuaValue(v)]),
              ),
          });
          return jsToLuaValue(explanation);
        } finally {
          budget.finished = true;
        }
      },
      description:
        "Explains how a `query[[...]]` would be planned, without running it: which parts the index engine runs (`engine_part`) and which run in Space Lua (`lua_part`), with a reason in `notes` for each part kept in Lua. `bindings` gives values for names the query refers to. Besides `index.<name>(...)` sources, it evaluates `limit`/`offset` and comparison values that don't depend on the object (as in `where t.due < today()`), as a run does, so those functions are called. For a source other than `index.<name>(...)` (such as `tags.task`), `kind` is `unknown`: write the source as an index call to see its plan. A query can still fall back to Lua at run time when the data holds values the engine can't compare.",
      signatures: ["index.explainQuery(queryText, bindings?)"],
    },
    "index.isAvailable": {
      callback: (): Promise<boolean> => objectIndex.isIndexAvailable(),
      description: `Whether a full indexing pass has ever completed for this space. False on a fresh client, and for as long as the first index takes on a large one: every object query answers with whatever has been indexed so far, which is nothing to begin with. Code that must work in that window reads the space directly instead.`,
      returns: [
        { type: "boolean", description: "Whether the index can be trusted." },
      ],
    },
    "index.aspiringPages": {
      dependsOn: () => ["index"],
      callback: (): LuaQueryCollection => {
        return objectIndex.aspiringPages();
      },
      description:
        "Returns linked but not yet created pages as a query collection.",
    },
    "index.ambiguousLinks": {
      dependsOn: () => ["index"],
      callback: (): LuaQueryCollection => {
        return objectIndex.ambiguousLinks();
      },
      description:
        "Returns links whose page name matches more than one page as a query collection.",
    },
    "index.aggregates": {
      dependsOn: () => ["index"],
      callback: (): LuaQueryCollection => {
        return objectIndex.aggregates();
      },
      description: "Returns stored aggregate records as a query collection.",
    },
    "index.ensureFullIndex": {
      callback: () => {
        return objectIndex.ensureFullIndex(client.space);
      },
      description:
        "Ensures the complete object index is available and current.",
    },
    "index.awaitPendingChanges": {
      callback: async (): Promise<void> => {
        // Pull remote changes into the local copy first (a no-op without a
        // service worker), then list files once nothing else is in flight so
        // every change is queued, then wait for the queue to drain
        await client.clientSystem.localSyscall("sync.performSpaceSync", []);
        await client.eventedSpacePrimitives.fetchFileListWhenIdle();
        await client.mq.awaitEmptyQueue("indexQueue");
        // Another window on the same space may have indexed the change, which
        // this client would not show until its memoized scans expire (KV) or
        // that window's change message arrives (Wasm)
        await objectIndex.catchUpWithOtherWindows();
      },
      description:
        "Detects files changed outside this client, such as through the HTTP API, and waits until they are indexed.",
    },
    "index.reindexSpace": {
      callback: () => {
        return objectIndex.reindexSpace(client.space);
      },
      description: "Rebuilds the object index for the entire space.",
    },
    "index.indexObjects": {
      callback: (_ctx, page: string, objects: ObjectValue[]): Promise<void> => {
        return objectIndex.indexObjects(page, objects);
      },
      description: "Indexes a collection of objects for a page.",
      signatures: ["index.indexObjects(page, objects)"],
    },
    "index.validateObjects": {
      callback: async (
        _ctx,
        page: string,
        objects: ObjectValue[],
      ): Promise<{ error: string; object: ObjectValue } | null> => {
        try {
          await objectIndex.validateObjects(page, objects);
          return null;
        } catch (e: any) {
          if (e instanceof ObjectValidationError) {
            return {
              error: e.message,
              object: e.object,
            };
          } else {
            throw e;
          }
        }
      },
      description:
        "Validates objects for a page and returns the first validation error, if any.",
      signatures: ["index.validateObjects(page, objects)"],
    },
    "index.previewProcessedObjects": {
      callback: (
        _ctx,
        page: string,
        objects: ObjectValue[],
      ): Promise<{ tag: string; object: ObjectValue }[]> => {
        return objectIndex.previewProcessedObjects(page, objects);
      },
      description:
        "Runs the indexing pipeline without writing and returns processed tag/object pairs.",
      signatures: ["index.previewProcessedObjects(page, objects)"],
    },
    "index.getObjectByRef": {
      dependsOn: (_page: string, tag: string) => [tagChangedEvent(tag)],
      callback: (
        _ctx,
        page: string,
        tag: string,
        ref: string,
      ): Promise<ObjectValue | undefined> => {
        return objectIndex.getObjectByRef(page, tag, ref);
      },
      description:
        "Returns an indexed object identified by page, tag, and reference.",
      signatures: ["index.getObjectByRef(page, tag, ref)"],
    },
    "index.queryLuaObjects": {
      dependsOn: (tag: string) => [tagChangedEvent(tag)],
      callback: async (
        _ctx,
        tag: string,
        query: LuaCollectionQuery,
        scopedVariables?: Record<string, any>,
      ): Promise<ObjectValue[]> => {
        const env = client.clientSystem.spaceLuaEnv.env;
        const results = await objectIndex.queryLuaObjects(
          env,
          tag,
          query,
          scopedVariables,
        );
        if (!query.select) return results;
        // Selected rows can be Lua tables, which don't cross to a plug
        const sf = LuaStackFrame.createWithGlobalEnv(env);
        return results.map((row) => luaValueToJS(row, sf));
      },
      description:
        "Executes a structured Lua collection query against indexed objects.",
      signatures: ["index.queryLuaObjects(tag, query, scopedVariables?)"],
    },

    "index.clearFileIndex": {
      callback: (_ctx, path: string): Promise<void> =>
        objectIndex.clearFileIndex(path),
      description:
        "Drops every indexed object belonging to a file, so a re-index replaces them rather than merging on top.",
      signatures: ["index.clearFileIndex(path)"],
    },
    "index.deleteObject": {
      callback: (
        _ctx,
        page: string,
        tag: string,
        ref: string,
      ): Promise<void> => {
        return objectIndex.deleteObject(page, tag, ref);
      },
      description:
        "Removes an object from the index without changing its page. It comes back the next time the page is indexed. To delete an object from its page, use object.delete.",
      signatures: ["index.deleteObject(page, tag, ref)"],
    },
    "lua:index.defineTag": {
      callback: (_ctx, tagDef: LuaTable) => {
        // Using 'lua:' prefix to _not_ convert tagDef to a JS version (but keep original LuaTable)
        if (!tagDef.has("name")) {
          throw new Error("A tag name is required");
        }
        const currentTag = client.config.get(
          ["tags", tagDef.get("name")],
          null,
        );
        if (!currentTag) {
          client.config.set(["tags", tagDef.get("name")], {
            name: tagDef.get("name"),
          });
        }
        client.config.set(
          ["tags", tagDef.get("name"), "metatable"],
          tagDef.get("metatable"),
        );
      },
      description: "Defines or updates a tag and its Lua metatable.",
      signatures: ["index.defineTag(tagDefinition)"],
    },
  };
}
