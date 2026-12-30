import { inListedReadOnlyFolder } from "./spaces/read_only_folders.ts";
import { isolateHistory } from "@codemirror/commands";
import { type ChangeSet, StateEffect, Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { notFoundError } from "@silverbulletmd/silverbullet/constants";
import { throttle } from "@silverbulletmd/silverbullet/lib/async";
import { hashSHA256 } from "@silverbulletmd/silverbullet/lib/crypto";
import {
  encodePageURI,
  encodeRef,
  getNameFromPath,
  getOffsetFromHeader,
  getOffsetFromLineColumn,
  isMarkdownPath,
  type Path,
  type Ref,
} from "@silverbulletmd/silverbullet/lib/ref";
import {
  type AliasIndex,
  NO_ALIASES,
  resolveAlias,
} from "@silverbulletmd/silverbullet/lib/resolve_path";
import type {
  PageCreatingContent,
  PageCreatingEvent,
} from "@silverbulletmd/silverbullet/type/event";
import type {
  DocumentMeta,
  FileMeta,
  PageMeta,
} from "@silverbulletmd/silverbullet/type/index";
import { aliasIndexOf, type PageAliasRecord } from "../plug-api/lib/aliases.ts";
import type { Client } from "./client.ts";
import { diffAndPrepareChanges } from "./codemirror/cm_util.ts";
import {
  buildEditorExtensions,
  buildMarkdownLanguageExtension,
  createEditorState,
  createInactiveEditorState,
  type EditorMode,
  externalUpdate,
  forceParseVisibleRegion,
  inactiveEditor,
} from "./codemirror/editor_state.ts";
import { externalSource } from "./codemirror/external_presence.ts";
import {
  type ConflictHunk,
  findConflictHunks,
} from "./codemirror/syntax/conflict_markers.ts";
import { settleWidgetHeights } from "./codemirror/widgets/height_probe.ts";
import {
  type ActiveDocumentEditor,
  IFrameDocumentEditor,
} from "./document_editor.ts";
import {
  type DocumentEditorResolution,
  getLuaDocumentEditors,
  resolveDocumentEditor,
} from "./document_editor_resolver.ts";
import { LuaDocumentEditor } from "./lua_document_editor.ts";
import { computeExternalChanges } from "./external_merge.ts";
import {
  aliasIndex,
  parsePageMetaLastModified,
  whichPagePicker,
} from "./lib/page_meta.ts";
import { recordMark } from "./lib/perf.ts";
import { parseMarkdown } from "./markdown_parser/parser.ts";
import { browserMediaCapabilities, type MediaCapabilities } from "./media.ts";
import { MediaDocumentViewer } from "./media_document_viewer.ts";
import type { LocationState } from "./navigator.ts";
import { RemoteMoves, type RemoteRename } from "./remote_moves.ts";
import { fsEndpoint } from "./spaces/constants.ts";
import { PermissionDeniedError } from "./spaces/http_space_primitives.ts";
import {
  TextDocumentEditor,
  TextDocumentOpenError,
} from "./text_document_editor.ts";

const frontMatterRegex = /^---\n(([^\n]|\n)*?)---\n/;

/** The conflict hunk the selection head sits in, if any. */
function selectionHunk(state: {
  doc: Text;
  selection: { main: { head: number } };
}): ConflictHunk | undefined {
  const head = state.selection.main.head;
  return findConflictHunks(state.doc).find(
    (h) => head >= h.from && head <= h.to,
  );
}

const autoSaveInterval = 1000;
// The longest a change waits to be saved while typing keeps postponing the
// save: past this, others see nothing of a steady stream of typing until it
// stops, and the window for both sides to edit the same text keeps growing.
const maxAutoSaveDelay = 3000;
// Merging saves the server answered with "retry" (the page kept changing
// under its own merge attempts) before the save is reported as failed
const maxReconcileAttempts = 3;

/** Recent on-disk versions kept to find a rename's merge base among. */
const maxRecentDiskTexts = 20;

/**
 * How long an editor whose open page was deleted elsewhere waits for the
 * rename announcement that may follow the deletion.
 */
const renameGraceMs = 3000;

/**
 * Manages content lifecycle: loading, saving, reloading, and editor mode switching
 * for both markdown pages and non-markdown documents.
 */
export class ContentManager {
  documentEditor: ActiveDocumentEditor | null = null;
  private documentEditorResolution?: DocumentEditorResolution;
  hostEditorMode: EditorMode | null = { kind: "page", pageName: "" };
  private inactiveDocumentReadOnly = false;
  saveTimeout?: ReturnType<typeof setTimeout>;
  // When the oldest change still waiting for the scheduled save was made
  private saveDeferredSince?: number;
  /** The last save failed and waits on its retry timer. */
  private saveFailed = false;
  private scrollRestoreCleanup?: () => void;
  // Counts loadPage calls, so one that waited can tell a later one took over
  private pageLoads = 0;
  // Last content known to be on disk (base for 3-way external merges)
  private diskText = "";
  private get lastKnownDiskText(): string {
    return this.diskText;
  }
  private set lastKnownDiskText(text: string) {
    this.diskText = text;
    if (this.recentDiskTexts.at(-1) !== text) {
      this.recentDiskTexts.push(text);
      if (this.recentDiskTexts.length > maxRecentDiskTexts) {
        this.recentDiskTexts.shift();
      }
    }
  }
  // The open page's recent on-disk versions, newest last: when someone else
  // renames it, the one their copy was made from is the merge base.
  private recentDiskTexts: string[] = [];
  // A page removed elsewhere while open: its buffer is no longer saved, so
  // the next edit can't silently bring it back.
  private heldPath?: string;
  /** Renames and deletions other clients announced, for the open page. */
  private readonly remoteMoves = new RemoteMoves();
  private goneNoticeId?: number;
  // lastModified backing lastKnownDiskText, used to reject an apply whose
  // fetched content is older than what's already applied (out-of-order
  // resolution of overlapping reloads for the same page)
  private lastKnownDiskModified?: number;
  // An external update computeExternalChanges withheld because it collided
  // with unsaved local edits. The base above deliberately stays put while
  // this is set: the buffer still descends from it, not from the withheld
  // revision.
  private pendingExternal?: {
    text: string;
    modified: number | undefined;
    source: string;
  };
  // Resolves once the in-flight write has updated the base above
  private pendingWrite?: Promise<void>;
  debouncedUpdateEvent = throttle(() => {
    this.client.eventHook
      .dispatchEvent("editor:updated")
      .catch((e) => console.error("Error dispatching editor:updated event", e));
  }, 1000);

  constructor(
    private client: Client,
    private mediaCapabilities: MediaCapabilities = browserMediaCapabilities,
  ) {}

  reconfigureLanguage(): void {
    if (
      this.hostEditorMode?.kind === "page" &&
      this.client.markdownLanguageCompartment
    ) {
      this.client.editorView.dispatch({
        effects: this.client.markdownLanguageCompartment.reconfigure(
          buildMarkdownLanguageExtension(this.client),
        ),
      });
    }
  }

  /** Rebuild the editor's extensions from the current configuration */
  /**
   * `readOnly` defaults to the open page's permission in the view state, which
   * a dispatch only updates on the next render: pass a permission just
   * dispatched explicitly.
   */
  rebuildEditorState(
    readOnly = this.client.currentPageMeta()?.perm === "ro",
  ): void {
    const editorView = this.client.editorView;
    // Boot creates the editor only after the theme is applied, and the UI's
    // first effects can run before that; the editor starts from the current
    // options anyway
    if (!editorView) return;
    const mode = this.hostEditorMode;
    if (mode && !editorView.state.facet(inactiveEditor)) {
      // Reconfigure in place: a new state would drop the parse tree, the
      // measured line heights and undo history, so the page loses its live
      // preview past the first screen and jumps while scrolling. Widgets keep
      // their elements; they render again in them, so their heights hold.
      editorView.dispatch({
        effects: StateEffect.reconfigure.of(
          buildEditorExtensions(this.client, mode, readOnly),
        ),
      });
      return;
    }
    const previousSelection = editorView.state.selection;
    const previousScrollTop = editorView.scrollDOM.scrollTop;
    const previousScrollLeft = editorView.scrollDOM.scrollLeft;

    let cursorWasVisible = false;
    try {
      const block = editorView.lineBlockAt(previousSelection.main.head);
      const scrollBottom =
        previousScrollTop + editorView.scrollDOM.clientHeight;
      cursorWasVisible =
        block.bottom > previousScrollTop && block.top < scrollBottom;
    } catch {
      // The view may not have layout yet during initial loading.
    }

    const text = editorView.state.sliceDoc();
    editorView.setState(
      this.hostEditorMode
        ? createEditorState(
            this.client,
            this.hostEditorMode,
            text,
            readOnly,
            previousSelection,
          )
        : createInactiveEditorState(
            this.client,
            editorView.state,
            this.inactiveDocumentReadOnly,
          ),
    );
    editorView.scrollDOM.scrollTop = previousScrollTop;
    editorView.scrollDOM.scrollLeft = previousScrollLeft;

    if (this.hostEditorMode?.kind === "page" && cursorWasVisible) {
      editorView.dispatch({
        effects: EditorView.scrollIntoView(previousSelection.main.head),
      });
    }
  }

  // Save the current page or document
  save(immediate = false): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.saveTimeout) {
        clearTimeout(this.saveTimeout);
      }
      const now = Date.now();
      this.saveDeferredSince ??= now;
      const delay = immediate
        ? 0
        : Math.max(
            0,
            Math.min(
              autoSaveInterval,
              this.saveDeferredSince + maxAutoSaveDelay - now,
            ),
          );
      this.saveTimeout = setTimeout(async () => {
        this.saveDeferredSince = undefined;
        if (
          (!this.client.ui.viewState.unsavedChanges &&
            !(
              this.documentEditor instanceof TextDocumentEditor &&
              this.documentEditor.hasUnsavedChanges
            )) ||
          this.client.isReadOnlyMode()
        ) {
          return resolve();
        }

        if (this.isDocumentEditor()) {
          console.log(
            "Requesting save for document",
            this.client.currentPath(),
          );
          void this.client.dispatchAppEvent(
            "editor:documentSaving",
            this.client.currentPath(),
          );

          try {
            const editor = this.documentEditor;
            for (;;) {
              await editor.requestSave();
              if (
                this.documentEditor !== editor ||
                !(editor instanceof TextDocumentEditor) ||
                !editor.hasUnsavedChanges ||
                this.client.editorView.state.readOnly ||
                this.client.isReadOnlyMode()
              ) {
                return resolve();
              }
            }
          } catch (error) {
            return reject(error);
          }
        } else {
          if (this.client.editorView.composing) {
            this.saveTimeout = setTimeout(
              this.save.bind(this),
              autoSaveInterval,
            );
            return resolve();
          }

          // Captured before the await below: clearTimeout can't cancel a
          // callback that already suspended, so without pinning these a
          // save resuming after a navigation would write this buffer under
          // the *next* page's name.
          const path = this.client.currentPath();
          if (path === this.heldPath) {
            // Removed elsewhere: writing would quietly bring it back.
            return resolve();
          }
          const pageName = getNameFromPath(path);

          const divergentBase = this.settlePendingExternal();
          if (divergentBase !== undefined) {
            await this.client
              .declareDivergentBase(path, divergentBase)
              .catch((e) =>
                console.error("Could not declare divergent base", e),
              );
            if (this.client.currentPath() !== path) {
              console.log("Page changed while saving, dropping write", path);
              return resolve();
            }
          }

          console.log("Saving page", path);
          void this.client.dispatchAppEvent("editor:pageSaving", pageName);
          const write = this.writePageText(path, pageName);
          // Separate from the promise save() returns: waiters need the base
          // updated, not the events and meta fetch that follow it.
          const baseUpdated = write.then(
            ({ meta, text, mergedText }) => {
              const modified = parsePageMetaLastModified(meta.lastModified);
              this.adoptOwnWriteAsBase(text, modified);
              if (
                mergedText !== undefined &&
                this.client.currentPath() === path
              ) {
                // Edits saved by others since our base came back merged
                // into what we wrote: fold them into the buffer exactly
                // like any other external change to the text we wrote.
                this.applyExternalPatches(
                  mergedText,
                  modified,
                  this.client.recentOriginLabel(path),
                );
              }
            },
            () => {}, // errors are reported by the .catch() below
          );
          this.pendingWrite = baseUpdated;
          void baseUpdated.then(() => {
            if (this.pendingWrite === baseUpdated) {
              this.pendingWrite = undefined;
            }
          });
          write
            .then(async ({ meta, text, mergedText }) => {
              this.saveFailed = false;
              const writtenText = mergedText ?? text;
              if (
                this.client.currentPath() === path &&
                this.client.editorView.state.sliceDoc(0) === writtenText
              ) {
                this.client.ui.viewDispatch({ type: "page-saved" });
              }
              await this.client.dispatchAppEvent(
                "editor:pageSaved",
                this.client.currentName(),
                meta,
              );

              resolve();

              const enrichedMeta = await this.client.objectIndex.getObjectByRef(
                this.client.currentName(),
                "page",
                this.client.currentName(),
              );
              if (enrichedMeta) {
                this.client.ui.viewDispatch({
                  type: "update-current-page-meta",
                  meta: enrichedMeta,
                });

                if (!this.client.editorView.composing) {
                  // Trigger editor re-render to update Lua widgets
                  // with the new metadata
                  this.client.editorView.dispatch({});
                }
              }
            })
            .catch((e) => {
              if (e instanceof PermissionDeniedError) {
                this.client.ui.flashNotification(
                  "You have read-only access to this space",
                  "error",
                );
                reject(e);
                return;
              }
              this.client.ui.flashNotification(
                "Could not save page, retrying again in 10 seconds",
                "error",
              );
              this.saveFailed = true;
              this.saveTimeout = setTimeout(this.save.bind(this), 10000);
              reject(e);
            });
        }
      }, delay);
    });
  }

  /**
   * Retries a failed save now rather than when its retry timer fires: the
   * connection is back, so edits made offline need not wait for it.
   */
  retryFailedSave(): Promise<void> {
    if (!this.saveFailed) return Promise.resolve();
    return this.save(true).catch(() => {});
  }

  /**
   * Writes the buffer's text for `pageName`. With a service worker, its sync
   * engine reconciles the write with the server, so a plain write to the
   * local replica is all it takes. Without one the write goes straight to the
   * server, where a plain write would silently overwrite whatever someone
   * else saved since we last saw the page; so it is merged there instead,
   * against the text the buffer descends from. `mergedText` is set when that
   * merge brought in changes the buffer doesn't have yet.
   */
  private async writePageText(
    path: Path,
    pageName: string,
  ): Promise<{ meta: PageMeta; text: string; mergedText?: string }> {
    let text = this.client.editorView.state.sliceDoc(0);
    if (this.client.canDeferExternalUpdate() || !isMarkdownPath(path)) {
      return { meta: await this.client.space.writePage(pageName, text), text };
    }
    // A save still in flight moves the base this one must be merged against,
    // and may fold others' edits into the buffer: the text is read after it,
    // or the merge would take those edits for deletions.
    if (this.pendingWrite) {
      await this.pendingWrite;
      if (this.client.currentPath() === path) {
        text = this.client.editorView.state.sliceDoc(0);
      }
    }
    for (let attempt = 0; attempt < maxReconcileAttempts; attempt++) {
      const result = await this.client.space.reconcilePage(
        pageName,
        this.lastKnownDiskText,
        text,
      );
      if (result === null) {
        return {
          meta: await this.client.space.writePage(pageName, text),
          text,
        };
      }
      if (result.status !== "retry") {
        return {
          meta: result.meta,
          text,
          mergedText: result.text === text ? undefined : result.text,
        };
      }
    }
    throw new Error(`${pageName} kept changing while saving`);
  }

  /**
   * Saves the current buffer without clobbering an edit made to the page on
   * disk since it was loaded or last saved: that edit is first pulled in
   * through the same three-way merge as any other external change, so an
   * unmodified buffer simply adopts it and local edits are merged (or, when
   * they collide, saved against the shared base for the sync engine to
   * reconcile).
   */
  async saveOverDiskChanges(): Promise<void> {
    if (!this.isDocumentEditor() && isMarkdownPath(this.client.currentPath())) {
      // A debounced save firing during the read below would write the stale
      // buffer over the very edit being pulled in; save(true) reschedules it.
      clearTimeout(this.saveTimeout);
      try {
        await this.reloadPageContent();
      } catch (e: any) {
        if (e.message !== notFoundError.message) {
          console.error("Could not check the page on disk before saving", e);
        }
      }
    }
    await this.save(true);
  }

  /**
   * Records the text we just wrote as the new base, unless a newer state was
   * adopted while this write was in flight: dragging the base backwards would
   * make the next merge apply that newer change a second time.
   */
  private adoptOwnWriteAsBase(text: string, modified: number | undefined) {
    if (
      modified !== undefined &&
      this.lastKnownDiskModified !== undefined &&
      modified < this.lastKnownDiskModified
    ) {
      return;
    }
    this.lastKnownDiskText = text;
    this.lastKnownDiskModified = modified;
  }

  /**
   * The open page was deleted by another client. Stops saving it at once,
   * then gives the rename announcement that may follow a moment to arrive:
   * a rename is followed, a deletion leaves the text in place with an offer
   * to restore the page.
   */
  async onOpenPageRemoved(path: Path): Promise<void> {
    if (
      this.isDocumentEditor() ||
      !isMarkdownPath(path) ||
      this.client.currentPath() !== path ||
      this.heldPath === path
    ) {
      return;
    }
    this.holdPage(path);
    const rename = await this.remoteMoves.waitForRename(path, renameGraceMs);
    if (this.client.currentPath() !== path || this.heldPath !== path) {
      return;
    }
    if (rename) {
      await this.followRename(path, rename);
    } else {
      this.offerRestore(path);
    }
  }

  /**
   * Another client announced it renamed `from`. Hands it to the removal
   * already waiting for it, follows it at once when `from` is the open page,
   * and otherwise keeps it for the removal that may still come.
   */
  remoteRenamed(from: Path, rename: RemoteRename): void {
    if (this.remoteMoves.noteRename(from, rename)) return;
    if (from !== this.client.currentPath()) return;
    this.remoteMoves.take(from);
    this.followRename(from, rename).catch(console.error);
  }

  /** Another client deleted `path`: remembers who, for the notice. */
  remoteDeleted(path: string, label: string): void {
    this.remoteMoves.noteDeletion(path, label);
  }

  /**
   * Another client renamed the open page: moves there, carrying over what
   * this buffer has that the copy they made lacks.
   */
  private async followRename(from: Path, rename: RemoteRename): Promise<void> {
    if (this.isDocumentEditor() || this.client.currentPath() !== from) {
      return;
    }
    this.holdPage(from);
    const toName = getNameFromPath(rename.to as Path);
    if (this.client.canDeferExternalUpdate()) {
      // Pull the new page into the local replica first: writing it there
      // before the worker knows it would make the two sides look like
      // independently created files.
      await this.client.clientSystem
        .localSyscall("sync.performFileSync", [rename.to])
        .catch((e) => console.warn("Could not sync renamed page", e));
    }
    let renamedText: string;
    try {
      renamedText = (await this.client.space.readPage(toName)).text;
    } catch (e: any) {
      console.warn("Could not read renamed page", rename.to, e.message);
      if (this.client.currentPath() === from) this.offerRestore(from);
      return;
    }
    if (this.client.currentPath() !== from) return;
    const view = this.client.editorView;
    const buffer = view.state.sliceDoc(0);
    const { anchor, head } = view.state.selection.main;
    const hadFocus = view.hasFocus;
    const merged = await this.carryOver(buffer, renamedText, rename);

    await this.client.navigate({ path: rename.to as Path }, true);
    if (this.client.currentPath() !== rename.to) return;
    if (merged.text !== renamedText) {
      // An ordinary edit, so it is saved (and merged by the sync engine or
      // the server) like any other.
      this.setEditorText(merged.text);
    }
    // Wherever they were typing, they carry on: not at the top of the page.
    const length = this.client.editorView.state.doc.length;
    this.client.editorView.dispatch({
      selection: {
        anchor: Math.min(merged.mapPos(anchor), length),
        head: Math.min(merged.mapPos(head), length),
      },
      scrollIntoView: true,
    });
    if (hadFocus) this.client.editorView.focus();
    this.client.ui.flashNotification(
      `${rename.label} renamed this page to ${toName}`,
    );
  }

  /**
   * `buffer` moved onto `renamedText`. With the version the renamer copied
   * from known, a three-way merge keeps both their changes to the text
   * (rewritten links) and ours. Without it nothing safe can be inferred
   * about what they changed, so ours is kept whole.
   */
  private async carryOver(
    buffer: string,
    renamedText: string,
    rename: RemoteRename,
  ): Promise<{ text: string; mapPos: (pos: number) => number }> {
    const unchanged = { text: buffer, mapPos: (pos: number) => pos };
    if (buffer === renamedText) return unchanged;
    let base: string | undefined;
    if (rename.sourceHash) {
      for (const text of [...this.recentDiskTexts].reverse()) {
        if ((await hashSHA256(text)) === rename.sourceHash) {
          base = text;
          break;
        }
      }
    }
    if (base === undefined) return unchanged;
    const { changes } = computeExternalChanges(base, renamedText, buffer, {
      canDefer: false,
    });
    return {
      text: changes.apply(Text.of(buffer.split("\n"))).toString(),
      mapPos: (pos) => changes.mapPos(pos, 1),
    };
  }

  private offerRestore(path: Path) {
    const label = this.remoteMoves.deleterLabel(path) ?? "Someone else";
    this.dismissGoneNotice();
    this.goneNoticeId = this.client.ui.flashNotification(
      `${label} deleted this page. Your text stays here but is no longer saved.`,
      "info",
      {
        timeout: 0,
        actions: [
          {
            name: "Restore page",
            run: () => {
              this.restorePage(path).catch((e) => {
                console.error("Could not restore page", e);
                this.client.ui.flashNotification(
                  `Could not restore page: ${e.message}`,
                  "error",
                );
              });
            },
          },
        ],
      },
    );
  }

  /** Recreates a page deleted elsewhere from what the editor holds. */
  private async restorePage(path: Path): Promise<void> {
    if (this.client.currentPath() !== path) return;
    this.releaseHeldPage();
    const text = this.client.editorView.state.sliceDoc(0);
    const meta = await this.client.space.writePage(getNameFromPath(path), text);
    this.adoptOwnWriteAsBase(
      text,
      parsePageMetaLastModified(meta.lastModified),
    );
    if (this.client.editorView.state.sliceDoc(0) === text) {
      this.client.ui.viewDispatch({ type: "page-saved" });
    } else {
      void this.save();
    }
    this.client.ui.flashNotification("Page restored");
  }

  private holdPage(path: Path) {
    this.heldPath = path;
    clearTimeout(this.saveTimeout);
  }

  private releaseHeldPage() {
    this.heldPath = undefined;
    this.dismissGoneNotice();
  }

  private dismissGoneNotice() {
    if (this.goneNoticeId !== undefined) {
      this.client.ui.dismissNotification(this.goneNoticeId);
      this.goneNoticeId = undefined;
    }
  }

  async reloadEditor() {
    if (!this.client.systemReady) return;

    console.debug("Reloading editor");
    clearTimeout(this.saveTimeout);

    try {
      if (isMarkdownPath(this.client.currentPath())) {
        await this.loadPage({ path: this.client.currentPath() }, false);
      } else {
        await this.loadDocumentEditor({ path: this.client.currentPath() });
      }
    } catch {
      console.log(this.client.currentPath());
      console.error("There was an error during reload");
    }
  }

  async upgradeDocumentEditorIfAvailable(): Promise<void> {
    if (
      !(this.documentEditor instanceof TextDocumentEditor) ||
      this.client.ui.viewState.unsavedChanges ||
      this.documentEditor.hasUnsavedChanges
    ) {
      return;
    }
    const meta = this.client.ui.viewState.current?.meta as
      | DocumentMeta
      | undefined;
    if (!meta || typeof meta.extension !== "string") {
      return;
    }
    const luaEditors = getLuaDocumentEditors(this.client.config);
    if (luaEditors.size === 0) {
      return;
    }
    const resolution = resolveDocumentEditor(
      meta,
      this.client.clientSystem.documentEditorHook.documentEditors,
      this.mediaCapabilities,
      luaEditors,
    );
    if (resolution.kind === "lua") {
      await this.reloadEditor();
    }
  }

  /**
   * Cleanly leave the current page/document before navigating to a new one:
   * unwatches the file, saves pending changes, and waits for index processing.
   * Returns { previousPath, loadingDifferentPath }.
   */
  private async leaveCurrentPage(newPath: string) {
    const previousPath = this.client.ui.viewState.current?.path;
    const loadingDifferentPath = previousPath ? previousPath !== newPath : true;
    // Skip pre-reload save when reloading the same path on an editor that merges external reloads
    const skipReloadSave =
      !loadingDifferentPath &&
      Boolean(this.documentEditor?.handlesExternalReload);

    if (previousPath && !skipReloadSave) {
      await this.save(true);
      // Wait briefly for saved-page indexing so widgets see fresh data. Skip
      // initial indexing and cap the wait to keep navigation responsive.
      if (await this.client.objectIndex.hasFullIndexCompleted()) {
        await Promise.race([
          this.client.objectIndex.awaitIndexQueueDrain(),
          new Promise<void>((resolve) => setTimeout(resolve, 2000)),
        ]);
      }
    }

    if (loadingDifferentPath) {
      // Drop session prewarmed widget results: iframe widgets key prewarms
      // by bodyText alone, so without this the next page would reuse the
      // previous page's query results.
      this.client.widgetCache.clearPrewarm();
    }

    return { previousPath, loadingDifferentPath };
  }

  async loadDocumentEditor(locationState: LocationState) {
    const path = locationState.path;
    if (isMarkdownPath(path)) throw Error("This is a markdown path");

    const { previousPath, loadingDifferentPath } =
      await this.leaveCurrentPage(path);

    let meta = await this.client.space.getDocumentMeta(path, "cheap");
    const resolution = resolveDocumentEditor(
      meta,
      this.client.clientSystem.documentEditorHook.documentEditors,
      this.mediaCapabilities,
      getLuaDocumentEditors(this.client.config),
    );
    if (resolution.kind === "external") {
      this.openDocumentExternally(path, resolution.reason);
    }
    let data: Uint8Array | undefined;
    if (resolution.needsBytes) {
      const doc = await this.client.space.readDocument(path);
      data = doc.data;
      meta = doc.meta;
    }
    const active = this.documentEditorResolution;
    const sameImplementation =
      active?.kind === resolution.kind &&
      (resolution.kind !== "media" ||
        (active.kind === "media" &&
          active.mediaType === resolution.mediaType)) &&
      (resolution.kind !== "plug" ||
        (active.kind === "plug" &&
          active.name === resolution.name &&
          active.callback === resolution.callback)) &&
      (resolution.kind !== "lua" ||
        (active.kind === "lua" &&
          active.name === resolution.name &&
          active.open === resolution.open));
    try {
      if (this.documentEditor && sameImplementation) {
        await this.documentEditor.openFile(data, meta, locationState.details);
        if (resolution.kind !== "text") {
          const readOnly = meta.perm === "ro";
          if (this.inactiveDocumentReadOnly !== readOnly) {
            this.inactiveDocumentReadOnly = readOnly;
            this.client.rebuildEditorState();
          }
        }
      } else {
        await this.switchToDocumentEditor(
          resolution,
          data,
          meta,
          locationState.details,
        );
      }
    } catch (error) {
      if (error instanceof TextDocumentOpenError) {
        this.openDocumentExternally(path, error.reason);
      }
      throw error;
    }
    this.documentEditorResolution = resolution;

    if (previousPath) this.client.space.unwatchFile(previousPath);
    this.client.space.watchFile(path);

    this.client.ui.viewDispatch({
      type: "document-editor-loaded",
      meta,
      path: path,
    });

    this.client.eventHook
      .dispatchEvent(
        loadingDifferentPath
          ? "editor:documentLoaded"
          : "editor:documentReloaded",
        path,
        previousPath,
      )
      .catch(console.error);
  }

  private openDocumentExternally(
    path: Path,
    reason: Extract<DocumentEditorResolution, { kind: "external" }>["reason"],
  ): never {
    const message =
      reason === "too-large"
        ? "This document exceeds the 5 MiB text limit. Opening externally."
        : reason === "unsupported-media"
          ? "This media type cannot be viewed here. Opening externally."
          : "This document cannot be edited as UTF-8 text. Opening externally.";
    this.client.ui.flashNotification(message);
    this.client.openUrl(
      `${document.baseURI.replace(/\/*$/, "") + fsEndpoint}/${encodePageURI(path)}`,
    );
    throw new Error("Opened externally");
  }

  /**
   * A missing page name that is another page's alias (an old URL, a bookmark,
   * `editor.navigate` from Lua) opens that page instead of a new empty one.
   * Returns true when it took the load over; nothing is created then.
   *
   * The follow-up navigation is not awaited: this runs inside the navigator's
   * current navigation, which a nested `navigate` waits for.
   */
  /**
   * Leaves `path` without opening it: back to `previousPath`, or the index
   * page on a fresh load (or when `previousPath` is `path` itself), replacing
   * `path`'s history entry.
   */
  private stayWhereWeWere(path: Path, previousPath: Path | undefined): void {
    const back =
      previousPath && previousPath !== path
        ? this.client.open({ path: previousPath }, true)
        : this.client.navigate(this.client.getIndexRef(), true);
    back.catch(console.error);
  }

  private async redirectThroughAlias(
    locationState: LocationState,
    previousPath: Path | undefined,
  ): Promise<boolean> {
    const resolution = resolveAlias(
      locationState.path,
      previousPath ?? locationState.path,
      await this.aliasesForRedirect(),
    );
    if (!resolution.exists) {
      return false;
    }
    let target = resolution.path;
    if (resolution.ambiguous && resolution.candidates) {
      const picker = whichPagePicker(
        getNameFromPath(locationState.path),
        resolution.candidates,
      );
      const selected = (await this.client.ui.filterBox(
        picker.label,
        picker.options,
        picker.helpText,
      )) as (typeof picker.options)[number] | undefined;
      if (!selected) {
        // When the current page is this missing path (a reload of its unsaved
        // mock page), reopening it would show the picker again
        this.stayWhereWeWere(locationState.path, previousPath);
        return true;
      }
      target = selected.path;
    }
    const ref: Ref = { path: target };
    if (locationState.details) {
      ref.details = locationState.details;
    }
    this.client.navigate(ref, true).catch(console.error);
    return true;
  }

  /**
   * The editor's alias map, or, while the page list is still empty, the
   * aliases stored in the index. On a fresh load the first page opens before
   * the page list is filled, and that first page is exactly the bookmark or
   * shared link the redirect exists for.
   */
  private async aliasesForRedirect(): Promise<AliasIndex> {
    const allPages = this.client.ui.viewState.allPages ?? [];
    if (allPages.length > 0) {
      return aliasIndex(allPages);
    }
    try {
      return aliasIndexOf(
        await this.client.queryLuaObjects<PageAliasRecord>("page-alias", {}),
      );
    } catch (e) {
      console.warn("Could not read page aliases from the index", e);
      return NO_ALIASES;
    }
  }

  async loadPage(
    locationState: LocationState,
    navigateWithinPage: boolean = true,
  ) {
    const path = locationState.path;
    if (!isMarkdownPath(path)) throw Error("This is not a markdown path");
    const load = ++this.pageLoads;

    const { previousPath, loadingDifferentPath } =
      await this.leaveCurrentPage(path);
    const pageName = getNameFromPath(path);

    let doc;
    let markerIndex = -1;
    try {
      doc = await this.client.space.readPage(pageName);
    } catch (e: any) {
      if (e.message !== notFoundError.message) {
        throw e;
      }

      if (await this.redirectThroughAlias(locationState, previousPath)) {
        return;
      }

      console.log(`Page doesn't exist, creating new page: ${pageName}`);

      // Mock up the page. We won't yet safe it, because the user may not even
      // want to create that page
      doc = {
        text: "",
        meta: {
          ref: pageName,
          tags: ["page"],
          name: pageName,
          lastModified: "",
          created: "",
          perm: "rw",
        } as PageMeta,
      };

      const results = (await this.client.dispatchAppEvent(
        "editor:pageCreating",
        {
          name: pageName,
        } as PageCreatingEvent,
      )) as PageCreatingContent[];

      if (
        results.length === 0 &&
        // A read-only space lists itself as read-only too; it gets the
        // "Page not found" page below instead
        !this.client.bootConfig.readOnly &&
        this.client.bootConfig.folders &&
        (await inListedReadOnlyFolder(this.client.space.spacePrimitives, path))
      ) {
        // A folder this user may only read: no page can be created here
        this.client.ui.flashNotification(
          "You can only read this folder, so new pages can't be created here",
          "error",
        );
        this.stayWhereWeWere(path, previousPath);
        return;
      }

      if (results.length === 1) {
        doc.text = results[0].text;
        doc.meta.perm = results[0].perm;
        const cursorMarker = "|^|";
        const idx = doc.text.indexOf(cursorMarker);
        if (idx !== -1) {
          markerIndex = idx;
          doc.text =
            doc.text.slice(0, idx) + doc.text.slice(idx + cursorMarker.length);
        }
      } else if (results.length === 0 && this.client.bootConfig.readOnly) {
        doc.text = `# Page not found\n\nThis page does not exist in this space.\n\n[[${encodeRef(this.client.getIndexRef())}|Go to home]]`;
        doc.meta.perm = "ro";
      } else if (results.length > 1) {
        console.error(
          "Multiple responses for editor:pageCreating event, this is not supported",
        );
      }
    }

    this.switchToPageEditor();
    this.hostEditorMode = { kind: "page", pageName };

    // Record last-opened time best-effort and non-blocking: this is a write
    // to the shared index store, and awaiting it would stall navigation
    // behind an in-progress reindex for no user-visible benefit.
    void this.client.pageMetaAugmenter
      .setAugmentation(pageName, { lastOpened: Date.now() })
      .catch((e) =>
        console.warn("Could not record lastOpened for", pageName, e),
      );

    this.client.ui.viewDispatch({
      type: "page-loaded",
      meta: doc.meta,
      path: path,
    });

    await this.refreshCurrentPageMeta(pageName, doc.meta);

    if (loadingDifferentPath) {
      this.recentDiskTexts = [];
      this.releaseHeldPage();
    }
    if (loadingDifferentPath || doc.meta.perm === "ro") {
      // Fresh state, nothing to diff against yet: doc.text *is* the new base.
      this.pendingExternal = undefined;
      this.lastKnownDiskText = doc.text;
      this.lastKnownDiskModified = parsePageMetaLastModified(
        doc.meta.lastModified,
      );
      const editorState = await settleWidgetHeights(
        this.client,
        createEditorState(
          this.client,
          this.hostEditorMode,
          doc.text,
          doc.meta.perm === "ro",
        ),
      );
      if (load !== this.pageLoads) return;
      // A native selection left in an unfocused (e.g. read-only) editor, say
      // by a click, would be collapsed by the browser when the old content is
      // replaced and then read back, moving the cursor to the end of the page.
      const domSelection = document.getSelection?.();
      const { editorView } = this.client;
      if (
        domSelection?.anchorNode &&
        !editorView.hasFocus &&
        editorView.contentDOM.contains(domSelection.anchorNode)
      ) {
        domSelection.removeAllRanges();
      }
      editorView.setState(editorState);
      recordMark("sb:page-content");
    } else {
      // Same-page reload: applyExternalPatches diffs against the base from
      // the *previous* load (this.lastKnownDiskText, untouched above) and
      // updates it to doc.text itself.
      this.applyExternalPatches(
        doc.text,
        parsePageMetaLastModified(doc.meta.lastModified),
      );
    }

    if (previousPath) this.client.space.unwatchFile(previousPath);
    this.client.space.watchFile(path);

    if (navigateWithinPage) {
      try {
        this.navigateWithinPage(locationState);
      } catch {}
    }

    forceParseVisibleRegion(this.client.editorView, locationState.scrollTop);
    // Note: these events are dispatched asynchronously deliberately (not waiting for results)
    this.client.eventHook
      .dispatchEvent(
        loadingDifferentPath ? "editor:pageLoaded" : "editor:pageReloaded",
        pageName,
        previousPath ? getNameFromPath(previousPath) : undefined,
      )
      .catch(console.error);

    // If a cursor marker was found for a newly-created page, place the
    // cursor there now (after navigateWithinPage so it doesn't get
    // overwritten by default positioning).
    if (markerIndex !== -1) {
      try {
        const pos = Math.max(
          0,
          Math.min(markerIndex, this.client.editorView.state.doc.length),
        );
        this.client.editorView.dispatch({
          selection: { anchor: pos },
          effects: [EditorView.scrollIntoView(pos, { y: "center" })],
        });
        this.client.editorView.focus();
      } catch (e) {
        console.error("Failed to set cursor at cursor marker:", e);
      }
    }
  }

  isDocumentEditor(): this is { documentEditor: ActiveDocumentEditor } & this {
    return this.documentEditor !== null;
  }

  switchToPageEditor() {
    this.hostEditorMode = { kind: "page", pageName: this.client.currentName() };
    this.inactiveDocumentReadOnly = false;
    if (!this.documentEditor) return;

    void Promise.resolve(this.documentEditor.destroy()).catch(console.error);
    this.documentEditor = null;
    this.documentEditorResolution = undefined;

    document.getElementById("sb-editor")!.classList.remove("hide-cm");
  }

  async switchToDocumentEditor(
    resolution: Extract<
      DocumentEditorResolution,
      { kind: "text" | "plug" | "lua" | "media" }
    >,
    data: Uint8Array | undefined,
    meta: DocumentMeta,
    details: Ref["details"],
  ) {
    const parent = document.getElementById("sb-editor")!;
    const saveDocument = async (path: string, content: Uint8Array) => {
      try {
        const savedMeta = await this.client.space.writeDocument(path, content);
        this.client.ui.viewDispatch({
          type: "document-editor-saved",
        });

        await this.client.dispatchAppEvent(
          "editor:documentSaved",
          path,
          savedMeta,
        );
      } catch {
        this.client.ui.flashNotification(
          "Could not save document, retrying again in 10 seconds",
          "error",
        );
        this.saveTimeout = setTimeout(this.save.bind(this), 10000);
      }
    };
    const nextEditor =
      resolution.kind === "text"
        ? new TextDocumentEditor(parent, this.client)
        : resolution.kind === "media"
          ? new MediaDocumentViewer(parent, this.client, this.mediaCapabilities)
          : resolution.kind === "lua"
            ? new LuaDocumentEditor(parent, this.client, saveDocument, () => {
                this.client.ui.viewDispatch({
                  type: "document-editor-changed",
                });
                this.client
                  .save()
                  .catch((e) => console.error("Couldn't save: ", e));
              })
            : new IFrameDocumentEditor(parent, this.client, (path, content) => {
                void saveDocument(path, content);
              });

    if (
      nextEditor instanceof IFrameDocumentEditor &&
      resolution.kind === "plug"
    ) {
      await nextEditor.init(resolution);
    } else if (
      nextEditor instanceof LuaDocumentEditor &&
      resolution.kind === "lua"
    ) {
      await nextEditor.init(resolution);
    }
    if (nextEditor instanceof TextDocumentEditor) {
      const install = await nextEditor.prepareFile(data, meta, details);
      await this.documentEditor?.destroy();
      install();
    } else if (nextEditor instanceof MediaDocumentViewer) {
      await this.documentEditor?.destroy();
      await nextEditor.openFile(data, meta, details);
    } else {
      try {
        await nextEditor.openFile(data, meta, details);
      } catch (error) {
        await nextEditor.destroy();
        throw error;
      }
      if (this.documentEditor) {
        void Promise.resolve(this.documentEditor.destroy()).catch(
          console.error,
        );
      }
    }
    this.documentEditor = nextEditor;
    if (resolution.kind !== "text") {
      parent.classList.add("hide-cm");
      this.hostEditorMode = null;
      this.inactiveDocumentReadOnly = meta.perm === "ro";
      this.client.rebuildEditorState();
      this.client.editorView.contentDOM.blur();
    }
  }

  setEditorText(newText: string, shouldIsolateHistory = false) {
    const currentText = this.client.editorView.state.sliceDoc();
    const allChanges = diffAndPrepareChanges(currentText, newText);
    this.client.editorView.dispatch({
      changes: allChanges,
      annotations: shouldIsolateHistory ? isolateHistory.of("full") : undefined,
    });
  }

  // Applies an external (storage-side) content change as a minimal,
  // cursor-preserving transaction: a 3-way merge against the last known
  // on-disk text so unsaved local edits survive. The transaction is marked
  // externalUpdate (skips the save-on-change handler) and isolated in undo
  // history, so a single undo reverts exactly this external change.
  // Returns whether a change was actually dispatched, so callers can skip
  // follow-up work (meta refresh, notifications) for a dropped/no-op apply.
  private applyExternalPatches(
    newText: string,
    modified: number | undefined,
    source = "external",
  ): boolean {
    // A withheld update is newer than the base, so it -- not the base -- is
    // the high-water mark while one is outstanding.
    const seenModified =
      this.pendingExternal?.modified ?? this.lastKnownDiskModified;
    if (
      modified !== undefined &&
      seenModified !== undefined &&
      modified < seenModified
    ) {
      // Two reloads for this page were in flight and this older one resolved
      // last (e.g. a direct reloadEditor racing an SSE-triggered
      // reloadPageContent). Applying it would revert already-applied,
      // newer content.
      console.log(
        "Dropping stale external patch, older than already-applied content",
        { source, modified, seenModified },
      );
      return false;
    }
    const currentText = this.client.editorView.state.sliceDoc();
    const { changes, deferred } = computeExternalChanges(
      this.lastKnownDiskText,
      newText,
      currentText,
      { canDefer: this.client.canDeferExternalUpdate() },
    );
    if (deferred) {
      this.pendingExternal = { text: newText, modified, source };
      return false;
    }
    this.pendingExternal = undefined;
    this.lastKnownDiskText = newText;
    this.lastKnownDiskModified = modified;
    if (changes.empty) {
      return false;
    }
    this.dispatchExternal(changes, source);
    return true;
  }

  private dispatchExternal(changes: ChangeSet, source: string) {
    const view = this.client.editorView;
    const hadCursorInHunk = selectionHunk(view.state);
    view.dispatch({
      changes,
      annotations: [
        isolateHistory.of("full"),
        externalUpdate.of(true),
        externalSource.of(source),
      ],
    });
    if (!hadCursorInHunk) {
      const hunk = selectionHunk(view.state);
      if (hunk) {
        // The widget-vs-source check treats both hunk bounds as inclusive,
        // so the cursor must land strictly past the hunk (or before it when
        // the hunk runs to the end of the document).
        const docLen = view.state.doc.length;
        const anchor =
          hunk.to + 1 <= docLen ? hunk.to + 1 : Math.max(hunk.from - 1, 0);
        view.dispatch({
          selection: { anchor },
          scrollIntoView: true,
        });
      }
    }
  }

  /**
   * Re-attempts an external update withheld earlier, right before the buffer
   * is written. The retry is what resolves the common case: by save time the
   * local edit has often moved off the contested line, and the update then
   * merges in cleanly instead of costing a round trip through the server.
   *
   * Returns the revision the buffer still descends from when the collision
   * persists, for SyncEngine.declareDivergentBase to reconcile the write
   * against.
   */
  private settlePendingExternal(): string | undefined {
    const pending = this.pendingExternal;
    if (!pending) {
      return undefined;
    }
    // Cleared either way: after the write the base moves to what was written,
    // which leaves this text with no common ancestor to be merged against.
    this.pendingExternal = undefined;
    const base = this.lastKnownDiskText;
    const { changes, deferred } = computeExternalChanges(
      base,
      pending.text,
      this.client.editorView.state.sliceDoc(),
      { canDefer: this.client.canDeferExternalUpdate() },
    );
    if (deferred) {
      return base;
    }
    this.lastKnownDiskText = pending.text;
    this.lastKnownDiskModified = pending.modified;
    if (!changes.empty) {
      this.dispatchExternal(changes, pending.source);
    }
    return undefined;
  }

  /**
   * `path`'s permission changed on the server (the user's role in its space,
   * or in a space it's mounted from): if it's the open page, the editor
   * switches between read-only and editable in place.
   */
  applyPermission(path: string, perm: FileMeta["perm"]): void {
    const current = this.client.ui.viewState.current;
    if (current?.path !== path || !current.meta || current.meta.perm === perm) {
      return;
    }
    this.client.ui.viewDispatch({
      type: "update-current-page-meta",
      meta: { ...current.meta, perm },
    });
    this.rebuildEditorState(perm === "ro");
  }

  async reloadPageContent(source = "external"): Promise<void> {
    const path = this.client.currentPath();
    if (!isMarkdownPath(path)) {
      return this.reloadEditor();
    }
    const doc = await this.client.space.readPage(getNameFromPath(path));
    if (this.pendingWrite) {
      await this.pendingWrite;
    }
    // The user may have navigated to a different page while this fetch was
    // in flight. Applying now would diff/merge page-A content against
    // whatever page is currently open -- bail out rather than corrupt it.
    if (this.client.currentPath() !== path) {
      return;
    }
    const pageName = getNameFromPath(path);
    const applied = this.applyExternalPatches(
      doc.text,
      parsePageMetaLastModified(doc.meta.lastModified),
      source,
    );
    if (!applied) {
      return;
    }

    await this.refreshCurrentPageMeta(pageName, doc.meta);

    // Note: dispatched asynchronously deliberately (not waiting for
    // results), matching the full-reload path in loadPage.
    this.client.eventHook
      .dispatchEvent("editor:pageReloaded", pageName, pageName)
      .catch(console.error);
  }

  async refreshCurrentPageMeta(
    pageName: string,
    fallbackMeta: PageMeta,
  ): Promise<void> {
    if (!(await this.client.objectIndex.hasFullIndexCompleted())) {
      return;
    }
    try {
      const enrichedMeta =
        (await this.client.objectIndex.getObjectByRef(
          pageName,
          "page",
          pageName,
        )) ?? fallbackMeta;

      const body = document.body;
      body.removeAttribute("class");

      if (enrichedMeta.pageDecoration?.cssClasses) {
        body.className = enrichedMeta.pageDecoration.cssClasses
          .join(" ")
          .replaceAll(/[^a-zA-Z0-9-_ ]/g, "");
      }

      this.client.ui.viewDispatch({
        type: "update-current-page-meta",
        meta: enrichedMeta,
      });

      // Trigger editor re-render to update Lua widgets with the new metadata
      this.client.editorView.dispatch({});
    } catch (e: any) {
      console.log(
        `There was an error trying to fetch enriched metadata: ${e.message}`,
      );
    }
  }

  private navigateWithinPage(pageState: LocationState) {
    if (!isMarkdownPath(pageState.path)) return;

    // We can't use getOffsetFromRef here, because it is asyncronous.
    let pos: number | undefined;

    if (pageState.details?.type === "header") {
      const pageText = this.client.editorView.state.sliceDoc();

      pos = getOffsetFromHeader(
        parseMarkdown(pageText),
        pageState.details.header,
      );

      if (pos === -1) {
        this.client.ui.flashNotification(
          `Could not find header "${pageState.details.header}"`,
          "error",
        );

        pos = undefined;
      }
    } else if (pageState.details?.type === "position") {
      pos = Math.max(
        0,
        Math.min(
          pageState.details.pos,
          this.client.editorView.state.doc.length,
        ),
      );
    } else if (pageState.details?.type === "linecolumn") {
      const pageText = this.client.editorView.state.sliceDoc();

      pos = getOffsetFromLineColumn(
        pageText,
        pageState.details.line,
        pageState.details.column,
      );
    }

    if (pos !== undefined) {
      this.client.editorView.dispatch({
        selection: { anchor: pos },
        effects: EditorView.scrollIntoView(pos, {
          y: "start",
          yMargin: 5,
        }),
      });

      return;
    }

    let adjustedPosition = false;

    // A remembered scrollTop of 0 must still be applied: setState() keeps the
    // previous page's scroll offset, and the selection restore below skips
    // the scroll-to-top fallback.
    if (pageState.scrollTop !== undefined) {
      if (pageState.scrollTop > 0) {
        this.restoreScrollPosition(pageState.scrollTop);
      } else {
        this.scrollRestoreCleanup?.();
        this.client.editorView.scrollDOM.scrollTop = 0;
      }
      adjustedPosition = true;
    }

    if (pageState.selection?.anchor) {
      this.client.editorView.dispatch({
        selection: pageState.selection,
      });
      adjustedPosition = true;
    }

    if (!adjustedPosition && this.scrollRestoreCleanup) {
      this.scrollRestoreCleanup();
      this.scrollRestoreCleanup = undefined;
    }
    if (!adjustedPosition) {
      const pageText = this.client.editorView.state.sliceDoc();

      let initialCursorPos = 0;
      const match = frontMatterRegex.exec(pageText);
      if (match) {
        initialCursorPos = match[0].length;
      }
      this.client.editorView.scrollDOM.scrollTop = 0;
      this.client.editorView.dispatch({
        selection: { anchor: initialCursorPos },
        scrollIntoView: true,
      });
    }
  }

  /**
   * Restores scroll position after page navigation, accounting for async widget
   * rendering that may change the page layout. Uses a MutationObserver to
   * re-apply the scroll position whenever the DOM changes (e.g. widgets finish
   * rendering), with a timeout to stop after the layout has stabilized.
   */
  private restoreScrollPosition(scrollTop: number) {
    if (this.scrollRestoreCleanup) {
      this.scrollRestoreCleanup();
    }

    const scrollDOM = this.client.editorView.scrollDOM;
    const contentDOM = this.client.editorView.contentDOM;
    let settled = false;

    const applyScroll = () => {
      if (settled) return;
      // Skip no-op writes so the observers below don't fight CodeMirror's
      // own scroll-anchoring on widget-unrelated mutations.
      if (scrollDOM.scrollTop !== scrollTop) {
        scrollDOM.scrollTop = scrollTop;
      }
    };

    // Hide the editor until CodeMirror has done its first measure pass: a
    // sync set after setState gets clamped to 0 because scrollHeight isn't
    // established yet, and without hiding the browser paints once at 0.
    scrollDOM.style.visibility = "hidden";
    applyScroll();
    requestAnimationFrame(() => {
      applyScroll();
      scrollDOM.style.visibility = "";
    });

    const observer = new MutationObserver(() => {
      applyScroll();
    });

    observer.observe(scrollDOM, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["style", "class"],
    });

    let resizeObserver: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(() => {
        applyScroll();
      });
      resizeObserver.observe(contentDOM);
    }

    // Stop restoring as soon as the user takes over. We listen for input
    // gestures rather than "scroll", because our own scrollTop writes also
    // fire (asynchronous) scroll events that can't be told apart from the
    // user's. pointerdown covers scrollbar drags, keydown keyboard scrolling.
    const userGestures = ["wheel", "touchmove", "keydown", "pointerdown"];
    const onUserGesture = () => {
      cleanup();
    };
    for (const type of userGestures) {
      scrollDOM.addEventListener(type, onUserGesture, { passive: true });
    }

    const timeout = setTimeout(() => {
      cleanup();
    }, 2000);

    const cleanup = () => {
      if (settled) return;
      settled = true;
      scrollDOM.style.visibility = "";
      observer.disconnect();
      resizeObserver?.disconnect();
      clearTimeout(timeout);
      for (const type of userGestures) {
        scrollDOM.removeEventListener(type, onUserGesture);
      }
      if (this.scrollRestoreCleanup === cleanup) {
        this.scrollRestoreCleanup = undefined;
      }
    };

    this.scrollRestoreCleanup = cleanup;
  }
}
