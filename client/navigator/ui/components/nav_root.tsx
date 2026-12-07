import { maximumDocumentSize } from "@silverbulletmd/silverbullet/constants";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "preact/hooks";
import {
  clampDockSize,
  MIN_DOCK_SIZE,
} from "../../../../plug-api/ui/dock_size.ts";
import { iconElement } from "../../../../plug-api/ui/icons/registry.ts";
import { ResizeHandle } from "../../../../plug-api/ui/resize_handle.tsx";
import { rowActionItems } from "../../../../plug-api/ui/row_actions.tsx";
import { openRowMenu, RowMenu } from "../../../../plug-api/ui/row_menu.tsx";
import { revealInClosest } from "../../../../plug-api/ui/scroll.ts";
import { SegmentedControl } from "../../../../plug-api/ui/segmented_control.tsx";
import {
  allFolderPaths,
  nodeObject,
} from "../../../../plug-api/ui/tree_model.ts";
import type { RowSummary } from "../../../../plug-api/ui/tree_types.ts";
import { TreeView } from "../../../../plug-api/ui/tree_view.tsx";
import type { Client } from "../../../client.ts";
import { CloseIcon } from "../../../components/chrome_icons.tsx";
import { shouldFocusModalFilter } from "../../../lib/mobile.ts";
import { resize } from "../../navigator.ts";
import { inferColumns } from "../../table_model.ts";
import { createCommands } from "../commands.ts";
import { engineFor } from "../engine.ts";
import { fileDragData } from "../file_drag_export.ts";
import {
  collectDroppedFiles,
  uploadFiles,
  uploadPathExists,
} from "../file_drop_upload.ts";
import { useDerived } from "../hooks/use_derived.ts";
import { useLoading } from "../hooks/use_loading.ts";
import { usePanelEvents } from "../hooks/use_panel_events.ts";
import { useSourceQuery } from "../hooks/use_source_query.ts";
import { handleKeyDown } from "../keyboard.ts";
import {
  nativeBody,
  setFocusTarget,
  useNativeBadges,
} from "../native_views.ts";
import type { ActiveView, PanelSetters, SharedRefs } from "../panel.ts";
import { resolvePrefix } from "../prefix.ts";
import { markSlotReady, type NavActivation } from "../slots.ts";
import { ContentNode, useRenderedValue } from "./content_view.tsx";
import { CreateRow } from "./create_row.tsx";
import { DockMenu } from "./dock_menu.tsx";
import { ListView, listOptionId } from "./list_view.tsx";
import { LoadingIndicator } from "./loading_indicator.tsx";
import { RowSummaryText } from "./row_summary.tsx";
import { TableView } from "./table_view.tsx";
import { ViewActionsMenu } from "./view_actions_menu.tsx";

/**
 * The panel itself: the input state a view is browsed with, wired to the
 * pieces that act on it -- `usePanelEvents` (everything outside its own
 * keystrokes drives), `useDerived` (everything shown), `createCommands`
 * (everything done) and `handleKeyDown` (the one keyboard pipeline).
 */
export function NavRoot({
  slot,
  client,
  activation,
  mode,
}: {
  slot: string;
  client: Client;
  activation: NavActivation;
  /** The flex mode for a dock; the modal sizes to its own content. */
  mode?: number | string;
}) {
  const engine = engineFor(slot);
  const { pending, visible: loading } = useLoading(engine.loading);
  const [view, setView] = useState<ActiveView | undefined>(undefined);
  const [bootError, setBootError] = useState<string | undefined>(undefined);
  const [phrase, setPhrase] = useState("");
  const [segmentIndex, setSegmentIndex] = useState(0);
  const [dropdownValue, setDropdownValue] = useState<unknown>(undefined);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [selectedPath, setSelectedPath] = useState<string | undefined>(
    undefined,
  );

  const inputRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const createRef = useRef<HTMLDivElement>(null);
  const interaction = useRef<"typing" | "navigating">("typing");
  // Kept current every render so the handlers registered once per slot can
  // read the latest view and phrase without re-registering.
  const viewRef = useRef<ActiveView | undefined>(undefined);
  viewRef.current = view;
  const phraseRef = useRef("");
  phraseRef.current = phrase;
  const returnTo = useRef<string | undefined>(undefined);
  const segmentDirty = useRef(false);
  const dropdownDirty = useRef(false);
  const expandedDirty = useRef(false);
  const lastQueried = useRef<string | undefined>(undefined);
  const displayed = useRef<string | undefined>(undefined);
  const handledToken = useRef<number | undefined>(undefined);
  const readySignaledToken = useRef<number | undefined>(undefined);

  const refs: SharedRefs = {
    view: viewRef,
    phrase: phraseRef,
    input: inputRef,
    interaction,
    returnTo,
    segmentDirty,
    dropdownDirty,
    expandedDirty,
    lastQueried,
    displayed,
    handledToken,
    readySignaledToken,
  };
  const set: PanelSetters = {
    setView,
    setBootError,
    setPhrase,
    setSegmentIndex,
    setDropdownValue,
    setSelectedIndex,
    setSelectedPath,
    setExpanded,
  };

  const renderSummary = useCallback(
    (summary: RowSummary) => (
      <RowSummaryText client={client} summary={summary} />
    ),
    [client],
  );
  const publish = useCallback(() => {
    const state = engine.activeState();
    if (state) setView({ name: state.meta.name, ...state });
  }, []);

  const { currentName, readOnly, mobile, refresh } = usePanelEvents({
    slot,
    client,
    engine,
    activation,
    refs,
    set,
    publish,
  });

  const hasContent = view?.meta.hasContent === true;
  const NativeBody = view ? nativeBody(view.name) : undefined;
  const badges = useNativeBadges(view?.name ?? "");
  const focusTarget = useCallback(
    (el: HTMLElement) => setFocusTarget(slot, el),
    [slot],
  );
  const contentValue = hasContent ? view?.contentValue : undefined;

  const { content, current } = useRenderedValue(
    client,
    contentValue,
    client.currentName(),
  );
  useLayoutEffect(() => {
    const token = handledToken.current;
    if (
      token === undefined ||
      token === readySignaledToken.current ||
      (view === undefined && bootError === undefined && !loading)
    ) {
      return;
    }
    // A content view is ready once its current value is on screen
    if (!loading && contentValue !== undefined && !current) return;
    readySignaledToken.current = token;
    markSlotReady(slot, token);
  }, [view, bootError, current, loading]);

  const tableColumns = useMemo(
    () =>
      view?.meta.mode === "table"
        ? (view.meta.columns ?? inferColumns(view.rows))
        : [],
    [view?.meta, view?.rows],
  );
  const derived = useDerived({
    engine,
    view,
    bootError,
    phrase,
    segmentIndex,
    dropdownValue,
    selectedIndex,
    selectedPath,
    expanded,
    readOnly,
  });

  // A phrase edit, a segment switch or a dropdown pick is a deliberate change
  // of what's on screen, so the list goes back to the top -- unlike a
  // refresh, which must leave scroll alone.
  useEffect(() => {
    bodyRef.current?.scrollTo({ top: 0 });
  }, [phrase, segmentIndex, dropdownValue]);

  useSourceQuery({
    engine,
    view,
    sourceMode: derived.sourceMode,
    phrase,
    segments: derived.segments,
    segmentIndex,
    dropdownValue,
    refs,
    set,
    publish,
  });

  // The create row isn't part of ListView, so nothing else reveals it, and in
  // list mode (unlike tree mode) it isn't sticky either -- with enough
  // matches, End would select it off-screen.
  useEffect(() => {
    if (derived.createSelected) {
      revealInClosest(createRef.current, ".sb-nav-body");
    }
  }, [derived.createSelected]);

  const cmd = createCommands({
    slot,
    view,
    engine,
    mobile,
    phrase,
    segmentIndex,
    derived,
    refs,
    set,
    refresh: () => refresh.current(),
  });

  const {
    segments,
    dropdownIndex,
    rankPhrase,
    trimmedPhrase,
    listItems,
    activeIndex,
    createIndex,
    createSelected,
    canCreate,
    canDrag,
    canReorder,
    error,
    fatalError,
    segmentUnavailable,
    dropdownUnavailable,
    isTreeMode,
    treeFiltering,
    treeDisplay,
    activeTreeNode,
    truncated,
  } = derived;

  const isDock = slot !== "modal";
  const placeholder =
    segments?.[segmentIndex]?.placeholder ?? view?.meta.placeholder ?? "Filter";
  const noFilter = !!view?.meta.noFilter;
  // The filter input is an ARIA combobox for the list the body renders below;
  // `listShown` has to match that render chain.
  const listId = `sb-nav-list-${slot}`;
  const isListView =
    !!view &&
    !hasContent &&
    !NativeBody &&
    !(isTreeMode && treeDisplay) &&
    view.meta.mode !== "table";
  const listShown =
    isListView &&
    !fatalError &&
    !(view.notice && !error) &&
    listItems.length > 0;
  const helpText = segments?.[segmentIndex]?.helpText ?? view?.meta.helpText;

  // With segments, the dropdown shares their row; without, it gets its own.
  const dropdown = view?.meta.dropdown && (
    <select
      className="sb-select sb-nav-dropdown"
      aria-label={view.meta.dropdown.placeholder ?? "Filter"}
      // Options are addressed by index: an option's value need not be a
      // string, and the DOM attribute would flatten it into one.
      value={dropdownIndex >= 0 ? String(dropdownIndex) : ""}
      onChange={(e) => {
        const picked = e.currentTarget.value;
        cmd.pickDropdown(picked === "" ? -1 : Number(picked));
      }}
      // A dismissed select (Escape, click-away, re-picking the same
      // option) never fires onChange, so `pickDropdown`'s focus handback
      // never runs -- and Tab interception lives on the input, so focus
      // stranded here would let Tab walk out of the panel.
      onBlur={() => inputRef.current?.focus()}
    >
      {/* The built-in "All": no filtering. allLabel names it explicitly;
            absent that, it's always "All". */}
      <option value="">{view.meta.dropdown.allLabel ?? "All"}</option>
      {(view.dropdownOptions ?? []).map((o, i) => (
        <option key={i} value={String(i)}>
          {o.label}
        </option>
      ))}
    </select>
  );
  const spaceTree = view?.name === "std.spaceTree";
  const folderPaths = useMemo(
    () =>
      spaceTree && treeDisplay
        ? allFolderPaths(treeDisplay.tree)
        : new Set<string>(),
    [spaceTree, treeDisplay?.tree],
  );
  const openFolders = [...folderPaths].filter((path) =>
    treeDisplay?.effectiveExpanded.has(path),
  ).length;

  // A drawer has no draggable edge, so it needs no room reserved beside its
  // scrollbar either -- the class that reserves it goes with the handle.
  const showResizer = isDock && !mobile;

  return (
    <div
      className={
        `sb-nav-root sb-nav-root-${slot}` +
        (hasContent ? " sb-nav-root-content" : "") +
        (view?.meta.tallRows ? " sb-nav-root-tall" : "") +
        (NativeBody ? " sb-nav-root-native" : "") +
        (showResizer ? " sb-nav-resizable" : "")
      }
      data-slot={slot}
      aria-busy={pending}
      style={mode === undefined ? undefined : { flex: mode }}
      onKeyDownCapture={(event) => {
        if (
          event.key === "Escape" &&
          (event.target as HTMLElement).closest(".sb-table-scroll")
        ) {
          event.preventDefault();
          event.stopPropagation();
          void cmd.close();
        }
      }}
      onMouseDownCapture={(e) => {
        const target = e.target as HTMLElement;
        if (
          target.closest(
            "input, select, [draggable='true'], .sb-table-scroll, .sb-nav-native",
          )
        )
          return;
        if (
          target === bodyRef.current &&
          (e.offsetX >= target.clientWidth || e.offsetY >= target.clientHeight)
        ) {
          return;
        }
        e.preventDefault();
      }}
    >
      <div className={`sb-nav-header${noFilter ? " sb-nav-no-filter" : ""}`}>
        <div className="sb-nav-header-row">
          {view && (
            <label className="sb-nav-title">
              {view.meta.label ?? view.meta.title}
            </label>
          )}
          {/* A native view's segments are tabs that swap its whole body, so
              they sit with the title rather than under a filter */}
          {NativeBody && segments && (
            <SegmentedControl
              items={segments.map((s) => ({
                label: s.label,
                badge: badges[s.label],
              }))}
              activeIndex={segmentIndex}
              onPick={cmd.pickSegment}
              ariaLabel="Tabs"
            />
          )}
          <input
            ref={inputRef}
            className="sb-nav-input"
            type="text"
            autofocus={slot === "modal" && shouldFocusModalFilter()}
            autocapitalize="off"
            autocorrect="off"
            spellcheck={false}
            placeholder={noFilter ? undefined : placeholder}
            // A filterless view's input only holds focus for the panel's
            // keys; it takes no typing, so it needs no on-screen keyboard
            inputMode={noFilter ? "none" : undefined}
            aria-label={
              noFilter ? (view?.meta.label ?? view?.meta.title) : undefined
            }
            role={isListView ? "combobox" : undefined}
            aria-autocomplete={isListView ? "list" : undefined}
            aria-expanded={isListView ? listShown : undefined}
            aria-controls={listShown ? listId : undefined}
            aria-activedescendant={
              listShown ? listOptionId(listId, activeIndex) : undefined
            }
            value={phrase}
            onInput={(e) => {
              // Whatever slipped past the keydown swallow (paste, IME) would
              // invisibly filter the rows of a filterless view.
              if (noFilter) {
                e.currentTarget.value = "";
                return;
              }
              interaction.current = "typing";
              const value = e.currentTarget.value;
              const routed = resolvePrefix(view?.meta, phrase, value);
              if (routed) {
                e.currentTarget.value = routed.rest;
                setPhrase(routed.rest);
                setSelectedIndex(0);
                setSelectedPath(undefined);
                if (routed.kind === "view") {
                  cmd.routeToView(routed.view, routed.rest, view?.name);
                } else {
                  cmd.pickSegment(routed.index);
                }
                return;
              }
              setPhrase(value);
              setSelectedIndex(0);
              setSelectedPath(undefined);
            }}
            onKeyDown={(e) =>
              handleKeyDown(e, {
                view,
                phrase,
                segmentIndex,
                interaction,
                derived,
                cmd,
                set,
                openRowMenu: () => {
                  const row =
                    bodyRef.current?.querySelector(".sb-nav-selected");
                  return !!row && openRowMenu(row);
                },
              })
            }
          />
          {loading && <LoadingIndicator />}
          {/* The same ⋯ menu page-docked views and `${…}` widgets have; only
              for Copy here, so a row view's header stays filter, dock and × */}
          <ViewActionsMenu
            client={client}
            copy={hasContent && !fatalError ? content?.copy : undefined}
          />
          {view && (
            <DockMenu
              name={view.name}
              current={slot}
              supported={view.meta.supportedDocks ?? [slot]}
            />
          )}
          <button
            type="button"
            className="sb-nav-close"
            title="Close"
            aria-label="Close"
            onClick={() => void cmd.close()}
          >
            <CloseIcon />
          </button>
        </div>
        {segments && !NativeBody && (
          <div
            className={
              spaceTree || dropdown
                ? "sb-nav-segment-row sb-nav-segment-row-actions"
                : "sb-nav-segment-row"
            }
          >
            <SegmentedControl
              items={segments.map((s, i) => ({
                label: s.label,
                icon: view?.segmentIcons?.[i],
                // Say the prefix explicitly because it is not otherwise displayed.
                tooltip: s.prefix ? `${s.label} (${s.prefix})` : undefined,
              }))}
              activeIndex={segmentIndex}
              onPick={cmd.pickSegment}
              ariaLabel="Segments"
            />
            {dropdown}
            {spaceTree && view && (
              <div className="sb-nav-tree-actions">
                <RowMenu
                  label="Space tree actions"
                  tabIndex={0}
                  items={[
                    // The folder actions that also work on the top of the
                    // space, run on the tree's root
                    ...rowActionItems({
                      actions: view.meta.actions ?? [],
                      icons: view.actionIcons,
                      mask: view.rowState?.byPath?.get("")?.actions,
                      readOnly,
                      root: true,
                      onRun: (index) =>
                        void engine.action(view.name, index, {
                          name: "",
                          isFolder: true,
                        }),
                    }),
                    {
                      label: "Collapse all folders",
                      icon: iconElement("square-minus"),
                      disabled: treeFiltering || openFolders === 0,
                      run: cmd.collapseAllFolders,
                    },
                    {
                      label: "Expand all folders",
                      icon: iconElement("square-plus"),
                      disabled:
                        treeFiltering || openFolders === folderPaths.size,
                      run: cmd.expandAllFolders,
                    },
                  ]}
                />
              </div>
            )}
          </div>
        )}
        {!segments && dropdown}
      </div>
      {helpText && <div className="sb-nav-help">{helpText}</div>}
      <div className="sb-nav-body" ref={bodyRef}>
        {error && !fatalError && (
          <div className="sb-nav-error sb-nav-error-inline">{error}</div>
        )}
        {segmentUnavailable && (
          <div className="sb-nav-notice">
            This segment is unavailable right now
          </div>
        )}
        {dropdownUnavailable && (
          <div className="sb-nav-notice">
            This selection is unavailable right now
          </div>
        )}
        {view?.notice && !error ? (
          <div className="sb-nav-empty-state" role="status">
            <b>{view.notice.title}</b>
            {view.notice.detail}
          </div>
        ) : fatalError ? (
          <div className="sb-nav-error">{error}</div>
        ) : NativeBody && view ? (
          <div className="sb-nav-native">
            <NativeBody
              client={client}
              view={view.name}
              slot={slot}
              page={currentName}
              segmentIndex={segmentIndex}
              focusTarget={focusTarget}
            />
          </div>
        ) : hasContent ? (
          content?.error !== undefined ? (
            <div className="sb-nav-error sb-nav-error-inline">
              {content.error}
            </div>
          ) : content?.node ? (
            <ContentNode
              client={client}
              node={content.node}
              cssClasses={content.cssClasses}
              events={content.events}
            />
          ) : content === undefined && contentValue != null ? (
            <div className="sb-nav-content" />
          ) : null
        ) : view && isTreeMode && treeDisplay ? (
          <TreeView
            renderSummary={renderSummary}
            tree={treeDisplay.tree}
            expanded={treeDisplay.effectiveExpanded}
            selectedPath={activeTreeNode?.path}
            currentPath={
              view.name === "std.spaceTree" ? currentName : undefined
            }
            phrase={treeFiltering ? rankPhrase : undefined}
            showEmpty={!canCreate}
            separator={view.meta.hierarchy.separator}
            canDrag={canDrag}
            fileDragData={
              view.name === "std.spaceTree" &&
              (globalThis.matchMedia?.("(pointer: fine)").matches ?? false)
                ? (node) =>
                    node.row
                      ? fileDragData(
                          node.row.obj as {
                            name: string;
                            tag?: string;
                            contentType?: string;
                            isAspiring?: boolean;
                          },
                        )
                      : null
                : undefined
            }
            actions={view.meta.actions}
            actionIcons={view.actionIcons}
            rowState={view.rowState}
            hasIcon={!!view.meta.hasRowIcon}
            readOnly={readOnly}
            scrollContainerSelector=".sb-nav-body"
            onToggle={cmd.toggleExpanded}
            onSelect={
              view.meta.hasSelect !== false ? cmd.onTreeRowClick : undefined
            }
            onMove={(from, to) => void cmd.moveNode(from, to)}
            onReorder={
              canReorder
                ? (from, anchor, position) =>
                    void cmd.reorderNode(from, anchor, position)
                : undefined
            }
            onExternalFiles={
              view.meta.uploadFiles && !readOnly && !treeFiltering
                ? (transfer, folder) => {
                    void (async () => {
                      try {
                        const files = await collectDroppedFiles(transfer);
                        await uploadFiles(files, folder, {
                          prompt: (message, initial) =>
                            client.ui.prompt(message, initial),
                          exists: (path) =>
                            uploadPathExists(
                              (name) =>
                                client.space.spacePrimitives.getFileMeta(name),
                              path,
                            ),
                          writePage: (name, content) =>
                            client.space.writePage(name, content),
                          writeDocument: (name, content) =>
                            client.space.writeDocument(name, content),
                          notify: (message, type) =>
                            client.ui.flashNotification(message, type),
                          refresh: () => refresh.current(),
                          maxSizeBytes:
                            client.config.get(
                              "maximumDocumentSize",
                              maximumDocumentSize,
                            ) *
                            1024 *
                            1024,
                        });
                      } catch (error) {
                        client.ui.flashNotification(
                          `Upload failed: ${String(error)}`,
                          "error",
                        );
                      }
                    })();
                  }
                : undefined
            }
            onAction={(node, index) =>
              void cmd.runAction(index, nodeObject(node))
            }
          />
        ) : view?.meta.mode === "table" ? (
          <TableView
            key={view.name}
            rows={listItems.map((entry) => entry?.row)}
            columns={tableColumns}
            client={client}
            actions={view.meta.actions}
            actionIcons={view.actionIcons}
            rowState={view.rowState}
            readOnly={readOnly}
            actionsDisabled={pending}
            selectedIndex={activeIndex}
            onSelect={
              view.meta.hasSelect
                ? (index) => void cmd.selectRow(index)
                : undefined
            }
            onAction={(index, action) => {
              const row = listItems[index]?.row;
              return row ? cmd.runAction(action, row.obj) : undefined;
            }}
            createRow={
              createIndex < 0
                ? undefined
                : (selected) => (
                    <CreateRow
                      phrase={trimmedPhrase}
                      icon={view.createIcon}
                      hasIcon={!!view.meta.hasRowIcon}
                      selected={selected}
                      elRef={selected ? createRef : undefined}
                      onClick={() => void cmd.runCreate()}
                    />
                  )
            }
          />
        ) : view ? (
          <ListView
            client={client}
            listId={listId}
            rows={listItems}
            selectedIndex={activeIndex}
            showEmpty={!canCreate}
            emptyText={view.meta.emptyText}
            actions={view.meta.actions}
            actionIcons={view.actionIcons}
            rowState={view.rowState}
            hasIcon={!!view.meta.hasRowIcon}
            readOnly={readOnly}
            phrase={trimmedPhrase ? rankPhrase : undefined}
            createRow={
              createIndex < 0
                ? undefined
                : (selected, optionId) => (
                    <CreateRow
                      phrase={trimmedPhrase}
                      icon={view.createIcon}
                      hasIcon={!!view.meta.hasRowIcon}
                      selected={selected}
                      optionId={optionId}
                      elRef={selected ? createRef : undefined}
                      onClick={() => void cmd.runCreate()}
                    />
                  )
            }
            onSelect={
              view.meta.hasSelect !== false
                ? (i) => void cmd.selectRow(i)
                : undefined
            }
            onAction={(i, index) => {
              const row = listItems[i]?.row;
              if (row) void cmd.runAction(index, row.obj);
            }}
          />
        ) : null}
        {truncated > 0 && !fatalError && (
          <div className="sb-nav-row sb-nav-more">
            {truncated} more {truncated === 1 ? "match" : "matches"} — keep
            typing
          </div>
        )}
        {/* A tree pins its create row below the whole tree: there is no
            "second row" in a hierarchy, and splicing one between a folder and
            its children would read as a child of it. A list splices it in at
            index 1 instead -- see `createIndex`. */}
        {canCreate && isTreeMode && !fatalError && (
          <CreateRow
            phrase={trimmedPhrase}
            icon={view?.createIcon}
            hasIcon={!!view?.meta.hasRowIcon}
            selected={createSelected}
            pinned
            folder={
              !!view?.meta.createsFolders &&
              trimmedPhrase.endsWith(view.meta.hierarchy.separator)
            }
            elRef={createRef}
            onClick={() => void cmd.runCreate()}
          />
        )}
      </div>
      {/* A drawer is the full width of the screen: there is no edge to drag,
          and the handle would only sit over the first column of every row. */}
      {showResizer && (
        <ResizeHandle
          className={`sb-resizer-${slot}`}
          axis={slot === "bhs" ? "y" : "x"}
          direction={slot === "lhs" ? 1 : -1}
          size={(handle) => {
            const rect = handle.parentElement?.getBoundingClientRect();
            return (
              (slot === "bhs" ? rect?.height : rect?.width) ?? MIN_DOCK_SIZE
            );
          }}
          onResize={(px, commit) => {
            const size = clampDockSize(slot, px);
            void resize(
              slot === "bhs"
                ? { slot, height: size, commit }
                : { slot, width: size, commit },
            );
          }}
        />
      )}
    </div>
  );
}
