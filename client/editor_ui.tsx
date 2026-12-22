import { toggleTouchMode } from "./codemirror/editing/touch_mode.ts";
import { runScopeHandlers } from "@codemirror/view";
import { getNameFromPath } from "@silverbulletmd/silverbullet/lib/ref";
import type {
  FilterBoxOptions,
  FilterOption,
  NotificationAction,
  NotificationType,
} from "@silverbulletmd/silverbullet/type/client";
import { notificationDismissTimeouts } from "@silverbulletmd/silverbullet/type/client";
import { h, render as preactRender } from "preact";
import { useEffect, useMemo, useReducer, useState } from "preact/hooks";
import { isMacLike, keyboardHint } from "../plug-api/lib/shortcut.ts";
import type {
  ChooseOptions,
  ChooseVersionOptions,
  PickManyOptions,
} from "../plug-api/syscalls/editor.ts";
import { BOTTOM_DOCK_MAX_HEIGHT } from "../plug-api/ui/dock_size.ts";
import {
  type ConfiguredActionButton,
  visibleActionButtons,
} from "./action_buttons.ts";
import type { DeviceCode } from "./auth/device_flow.ts";
import { CaptureController } from "./capture/CaptureController.tsx";
import type { Client } from "./client.ts";
import { closeSearchPanelLazy } from "./codemirror/search_loader.ts";
import { AnchoredMenu } from "./components/anchored_menu.tsx";
import {
  Confirm,
  DeviceCodeModal,
  Prompt,
} from "./components/basic_modals.tsx";
import { ChooseModal } from "./components/choose.tsx";
import { ChooseVersionModal } from "./components/choose_version.tsx";
import { FilterList } from "./components/filter.tsx";
import { iconComponent } from "./components/icon_component.tsx";
import { IconPickerModal } from "./components/icon_picker_modal.tsx";
import { KeyboardBar } from "./components/keyboard_bar.tsx";
import { Panel } from "./components/panel.tsx";
import { PickManyModal } from "./components/pick_many.tsx";
import {
  editorProfileMenuItems,
  ProfileAvatar,
  profileMenuHeader,
  profileMenuLabel,
} from "./components/profile_button.tsx";
import { TopBar } from "./components/top_bar.tsx";
import { installKeyboardViewport } from "./lib/keyboard_viewport.ts";
import { markupButtons, markupSurfaces } from "./lib/markup_buttons.ts";
import { toggleMobileDock } from "./navigator/navigator.ts";
import { resolveMeta } from "./navigator/registry.ts";
import { LazyRevisionPreviewModal } from "./navigator/ui/components/lazy_revision_preview.tsx";
import { NavigatorDock, NavigatorModal } from "./navigator/ui/panels.tsx";
import {
  useNavigatorDockTarget,
  useNavigatorSlot,
} from "./navigator/ui/slots.ts";
import { loadProfile, type ProfileState } from "./profile.ts";
import reducer from "./reducer.ts";
import {
  type Action,
  type AppViewState,
  initialViewState,
} from "./types/ui.ts";

export class MainUI {
  viewState: AppViewState = initialViewState;

  constructor(private client: Client) {
    // Safari treats Cmd-O as its own "Open File..." shortcut and wins before
    // any bubble-phase listener -- including CodeMirror's own keymap and the
    // bubble-phase fallback right below -- ever sees the keydown. Caught here
    // at capture phase, ahead of that default, and only prevented when a
    // handler actually claims it (an unbound Cmd-O still opens Safari's
    // dialog, same as before). `stopPropagation` keeps the bubble-phase
    // listeners from also matching the same chord and running it twice.
    globalThis.addEventListener(
      "keydown",
      (ev) => {
        if (
          ev.target instanceof Element &&
          ev.target.closest(".sb-anchored-menu")
        )
          return;
        const cmd = isMacLike ? ev.metaKey : ev.ctrlKey;
        if (!cmd || ev.altKey || ev.shiftKey || ev.key.toLowerCase() !== "o") {
          return;
        }
        if (runScopeHandlers(client.editorView, ev, "editor")) {
          ev.preventDefault();
          ev.stopPropagation();
        }
      },
      { capture: true },
    );

    // Make keyboard shortcuts work even when the editor is in read only mode or not focused
    globalThis.addEventListener("keydown", (ev) => {
      // Handled already, say by a widget's dropdown picking with Enter. Its
      // target may have left the DOM since (the pick re-rendered it), so the
      // checks below can't tell it came from inside the editor
      if (ev.defaultPrevented) return;
      if (!client.editorView.hasFocus) {
        const target = ev.target as HTMLElement;
        if (target.className === "cm-textfield" && ev.key === "Escape") {
          console.log("Closing search panel");
          closeSearchPanelLazy(client.editorView);
          return;
        } else if (
          target.className === "cm-textfield" ||
          target.closest(".cm-content") ||
          target.closest(".cm-vim-panel")
        ) {
          return;
        } else if (
          target.closest('input, textarea, select, [contenteditable="true"]')
        ) {
          // Let native fields handle typing, navigation, and editing shortcuts while
          // forwarding command shortcuts such as Cmd-K.
          const cmd = ev.metaKey || ev.ctrlKey;
          const key = ev.key.toLowerCase();
          const fieldHandlesNatively =
            !cmd ||
            ["a", "c", "v", "x", "z", "y"].includes(key) ||
            [
              "arrowleft",
              "arrowright",
              "arrowup",
              "arrowdown",
              "home",
              "end",
              "backspace",
              "delete",
            ].includes(key);
          if (fieldHandlesNatively) {
            return;
          }
        }
        if (client.isReadOnlyMode() && scrollReadOnlyPage(client, ev)) {
          ev.preventDefault();
          return;
        }
        if (runScopeHandlers(client.editorView, ev, "editor")) {
          ev.preventDefault();
        }
      }
    });

    globalThis.addEventListener("touchstart", (ev) => {
      if (ev.touches.length === 2) {
        ev.stopPropagation();
        ev.preventDefault();
        void client.startPageNavigate("page");
      }
      if (ev.touches.length === 3) {
        ev.stopPropagation();
        ev.preventDefault();
        void client.startCommandPalette();
      }
    });
  }

  private progressMap = new Map<
    "index" | "sync" | "rename",
    {
      percentage: number;
      timeout: ReturnType<typeof setTimeout>;
    }
  >();

  viewDispatch: (action: Action) => void = () => {};

  flashNotification(
    message: string,
    type: NotificationType = "info",
    options?: {
      timeout?: number;
      actions?: NotificationAction[];
    },
  ): number {
    const id = Math.floor(Math.random() * 1000000);
    const dismiss = () => {
      this.viewDispatch({ type: "dismiss-notification", id });
    };
    const persistent = options?.timeout === 0;
    const actions = options?.actions?.map((action) => ({
      name: action.name,
      run: () => {
        action.run();
        dismiss();
      },
    }));
    this.viewDispatch({
      type: "show-notification",
      notification: {
        id,
        type,
        message,
        date: new Date(),
        actions,
        persistent,
      },
    });
    if (!persistent) {
      const timeout = options?.timeout ?? notificationDismissTimeouts[type];
      setTimeout(dismiss, timeout);
    }
    return id;
  }

  dismissNotification(id: number) {
    this.viewDispatch({ type: "dismiss-notification", id });
  }

  private dispatchProgressState() {
    if (this.progressMap.size === 0) {
      this.viewDispatch({ type: "set-progress" });
      return;
    }

    // A fixed precedence keeps the indicator from flipping between types
    // when several streams are firing.
    const progressType = (["rename", "sync", "index"] as const).find((type) =>
      this.progressMap.has(type),
    )!;
    const entry = this.progressMap.get(progressType);
    if (entry) {
      this.viewDispatch({
        type: "set-progress",
        progressPercentage: entry.percentage,
        progressType,
      });
    }
  }

  private removeProgressType(progressType: "index" | "sync" | "rename") {
    const entry = this.progressMap.get(progressType);
    if (entry) {
      clearTimeout(entry.timeout);
      this.progressMap.delete(progressType);
    }
  }

  showProgress(
    progressType: "sync" | "index" | "rename",
    progressPercentage?: number,
  ) {
    this.removeProgressType(progressType);

    if (progressPercentage !== undefined) {
      const timeout = setTimeout(() => {
        this.removeProgressType(progressType);
        this.dispatchProgressState();
      }, 5000);
      this.progressMap.set(progressType, {
        percentage: progressPercentage,
        timeout,
      });
    }

    this.dispatchProgressState();
  }

  filterBox(
    label: string,
    options: FilterOption[],
    helpText = "",
    placeHolder = "",
    opts: FilterBoxOptions = {},
  ): Promise<FilterOption | undefined> {
    return new Promise((resolve) => {
      this.viewDispatch({
        type: "show-filterbox",
        label,
        options,
        placeHolder,
        helpText,
        allowNew: opts.allowNew,
        newHint: opts.newHint,
        onSelect: (option: any) => {
          this.viewDispatch({ type: "hide-filterbox" });
          this.client.focus();
          resolve(option);
        },
      });
    });
  }

  pickIcon(
    opts: { initial?: string; title?: string } = {},
  ): Promise<string | null | undefined> {
    return new Promise((resolve) => {
      this.viewDispatch({
        type: "show-iconpicker",
        title: opts.title,
        initial: opts.initial,
        onPick: (name) => {
          this.viewDispatch({ type: "hide-iconpicker" });
          this.client.focus();
          resolve(name);
        },
      });
    });
  }

  prompt(
    message: string,
    defaultValue = "",
    options?: { password?: boolean },
  ): Promise<string | undefined> {
    return new Promise((resolve) => {
      this.viewDispatch({
        type: "show-prompt",
        message,
        defaultValue,
        password: options?.password,
        callback: (value: string | undefined) => {
          this.viewDispatch({ type: "hide-prompt" });
          this.client.focus();
          resolve(value);
        },
      });
    });
  }

  private lastDeviceCodeId = 0;

  /**
   * Shows a device code until the returned close is called. Closing only
   * hides this code, not one another sign-in showed since.
   */
  showDeviceCode(code: DeviceCode, onCancel: () => void): () => void {
    const id = ++this.lastDeviceCodeId;
    this.viewDispatch({ type: "show-device-code", id, code, onCancel });
    return () => {
      this.viewDispatch({ type: "hide-device-code", id });
      this.client.focus();
    };
  }

  private lastChooseVersionId = 0;

  /** Resolves with the clicked choice's id, or undefined when canceled. */
  chooseVersion(options: ChooseVersionOptions): Promise<string | undefined> {
    return new Promise((resolve) => {
      const id = ++this.lastChooseVersionId;
      this.viewDispatch({
        type: "show-choose-version",
        id,
        options,
        callback: (choice) => {
          this.viewDispatch({ type: "hide-choose-version", id });
          this.client.focus();
          resolve(choice);
        },
      });
    });
  }

  private lastChooseId = 0;

  /** Resolves with the clicked choice's id, or undefined when dismissed. */
  choose(options: ChooseOptions): Promise<string | undefined> {
    return new Promise((resolve) => {
      const id = ++this.lastChooseId;
      this.viewDispatch({
        type: "show-choose",
        id,
        options,
        callback: (choice) => {
          this.viewDispatch({ type: "hide-choose", id });
          this.client.focus();
          resolve(choice);
        },
      });
    });
  }

  private lastPickManyId = 0;

  /** Resolves with the ticked items' ids, or undefined when canceled. */
  pickMany(options: PickManyOptions): Promise<string[] | undefined> {
    return new Promise((resolve) => {
      const id = ++this.lastPickManyId;
      this.viewDispatch({
        type: "show-pick-many",
        id,
        options,
        callback: (ids) => {
          this.viewDispatch({ type: "hide-pick-many", id });
          this.client.focus();
          resolve(ids);
        },
      });
    });
  }

  confirm(
    message: string,
    options?: { destructive?: boolean },
  ): Promise<boolean> {
    return new Promise((resolve) => {
      this.viewDispatch({
        type: "show-confirm",
        message,
        destructive: options?.destructive,
        callback: (value: boolean) => {
          this.viewDispatch({ type: "hide-confirm" });
          this.client.focus();
          resolve(value);
        },
      });
    });
  }

  ViewComponent() {
    const [viewState, dispatch] = useReducer(reducer, initialViewState);
    this.viewState = viewState;
    this.viewDispatch = dispatch;

    const client = this.client;

    // Loaded once on mount, not polled or re-fetched on navigation
    const [profile, setProfile] = useState<ProfileState>({
      status: "unavailable",
    });
    useEffect(() => {
      // `/.dashboard/*` only exists on account-managed servers; asking for it
      // anywhere else is a guaranteed 404 on every boot.
      if (!client.bootConfig.accountManaged) return;
      void loadProfile().then(setProfile);
    }, []);

    const [menuTrigger, setMenuTrigger] = useState<HTMLElement | undefined>(
      undefined,
    );

    const navSlots = {
      lhs: useNavigatorSlot("lhs"),
      rhs: useNavigatorSlot("rhs"),
      bhs: useNavigatorSlot("bhs"),
      modal: useNavigatorSlot("modal"),
    };
    const leftDockTarget = useNavigatorDockTarget("lhs");
    const rightDockTarget = useNavigatorDockTarget("rhs");
    const mobileDockButton = (slot: "lhs" | "rhs", name?: string) => {
      if (!name) return undefined;
      const meta = resolveMeta(name);
      if (!meta) return undefined;
      return {
        label: meta.title ?? meta.label ?? name,
        expanded: !!navSlots[slot],
        onClick: () => void toggleMobileDock(slot, name),
      };
    };

    useEffect(() => {
      if (viewState.current) {
        document.title =
          (this.client.currentPageMeta()?.pageDecoration?.prefix ?? "") +
          getNameFromPath(viewState.current.path);
      }
    }, [viewState.current]);

    useEffect(() => {
      installKeyboardViewport();
    }, []);

    useEffect(() => {
      void this.client.rebuildEditorState();
      void this.client.dispatchAppEvent("editor:modeswitch");
    }, [viewState.uiOptions.vimMode]);

    useEffect(() => {
      document.documentElement.dataset.markdownSyntaxRendering = viewState
        .uiOptions.markdownSyntaxRendering
        ? "on"
        : "off";
    }, [viewState.uiOptions.markdownSyntaxRendering]);

    // A navigator dock reserves top-bar space the same way a plug's own
    // sidebar panel does, falling back to that panel's mode when no dock is
    // open so nothing changes for a plug that has one.
    const sidebarSpacer = (slot: "lhs" | "rhs") => {
      const mode = navSlots[slot]?.mode ?? viewState.panels[slot].mode;
      if (!mode) {
        return false;
      }
      // The navigator's spacer deliberately doesn't carry the classic "panel"
      // class: space styles that target `#sb-top .panel` (a common hack to
      // neutralize the classic spacer) would otherwise break the title
      // alignment this spacer exists for.
      return (
        <div
          className={navSlots[slot] ? "sb-nav-spacer" : "panel"}
          style={{ flex: mode }}
        />
      );
    };
    const navDockSignature = (["lhs", "rhs"] as const)
      .map((slot) => `${slot}:${navSlots[slot]?.mode ?? ""}`)
      .join(",");

    useEffect(() => {
      // Need to dispatch a resize event so that the top_bar can pick it up
      globalThis.dispatchEvent(new Event("resize"));
    }, [viewState.panels, navDockSignature]);

    const actionButtons = client.config.get<ConfiguredActionButton[]>(
      "actionButtons",
      [],
    );
    // A fresh component identity would remount the avatar on every
    // top-bar render, and the top bar re-renders on sync progress.
    const profileAvatarComponent = useMemo(
      () => ProfileAvatar(profile),
      [profile],
    );

    // Only one modal may occupy the slot; close the plug panel before the
    // navigator takes its backdrop and focus.
    const plugModalMode = viewState.panels.modal.mode;
    useEffect(() => {
      if (navSlots.modal && plugModalMode !== undefined) {
        dispatch({ type: "hide-panel", id: "modal" });
      }
    }, [navSlots.modal, plugModalMode]);
    const modalVisible = plugModalMode !== undefined && !navSlots.modal;
    const modalInset = plugModalMode;

    const bhsVisible = viewState.panels.bhs.mode !== undefined;
    const plugBhsMode = viewState.panels.bhs.mode;
    useEffect(() => {
      if (navSlots.bhs && plugBhsMode !== undefined) {
        dispatch({ type: "hide-panel", id: "bhs" });
      }
    }, [navSlots.bhs, plugBhsMode]);

    return (
      <>
        {viewState.showFilterBox && (
          <FilterList
            label={viewState.filterBoxLabel}
            placeholder={viewState.filterBoxPlaceHolder}
            options={viewState.filterBoxOptions}
            allowNew={viewState.filterBoxAllowNew ?? false}
            newHint={viewState.filterBoxNewHint}
            helpText={viewState.filterBoxHelpText}
            onSelect={viewState.filterBoxOnSelect}
          />
        )}
        {viewState.iconPicker && (
          <IconPickerModal
            title={viewState.iconPicker.title}
            initial={viewState.iconPicker.initial}
            onPick={viewState.iconPicker.onPick}
          />
        )}
        {viewState.showPrompt && (
          <Prompt
            message={viewState.promptMessage!}
            defaultValue={viewState.promptDefaultValue}
            password={viewState.promptPassword}
            callback={(value) => {
              dispatch({ type: "hide-prompt" });
              viewState.promptCallback!(value);
            }}
          />
        )}
        {viewState.deviceCode && (
          <DeviceCodeModal
            code={viewState.deviceCode.code}
            onCancel={viewState.deviceCode.onCancel}
          />
        )}
        {viewState.chooseVersion && (
          <ChooseVersionModal
            key={viewState.chooseVersion.id}
            options={viewState.chooseVersion.options}
            callback={viewState.chooseVersion.callback}
          />
        )}
        {viewState.choose && (
          <ChooseModal
            key={viewState.choose.id}
            options={viewState.choose.options}
            client={this.client}
            callback={viewState.choose.callback}
          />
        )}
        {viewState.pickMany && (
          <PickManyModal
            key={viewState.pickMany.id}
            options={viewState.pickMany.options}
            callback={viewState.pickMany.callback}
          />
        )}
        {viewState.showConfirm && (
          <Confirm
            message={viewState.confirmMessage!}
            destructive={viewState.confirmDestructive}
            callback={(value) => {
              dispatch({ type: "hide-confirm" });
              viewState.confirmCallback!(value);
            }}
          />
        )}
        <TopBar
          pageName={
            !viewState.current ? "" : getNameFromPath(viewState.current.path)
          }
          notifications={viewState.notifications}
          onDismissNotification={(id) => {
            dispatch({ type: "dismiss-notification", id });
          }}
          isOnline={viewState.isOnline}
          unsavedChanges={viewState.unsavedChanges}
          isLoading={viewState.isLoading}
          progressPercentage={viewState.progressPercentage}
          progressType={viewState.progressType}
          progressWithLabel={
            !client.fullIndexCompleted || client.objectIndex.rebuildInProgress
          }
          onRename={async (newName) => {
            if (client.contentManager.isDocumentEditor()) {
              if (!newName) return;

              console.log("Now renaming document to...", newName);
              await client.clientSystem.system.invokeFunction(
                "index.renameDocumentCommand",
                [{ document: newName, onUnwritableBacklinks: "ask" }],
              );
            } else {
              if (!newName) {
                client.editorView.dispatch({
                  selection: { anchor: 0 },
                });
                client.focus();
                return;
              }
              console.log("Now renaming page to...", newName);
              await client.clientSystem.system.invokeFunction(
                "index.renamePageCommand",
                [{ page: newName, onUnwritableBacklinks: "ask" }],
              );
              client.focus();
            }
          }}
          actionButtons={[
            ...(viewState.isMobile &&
            !client.isReadOnlyMode() &&
            !viewState.uiOptions.forcedROMode &&
            client.contentManager.hostEditorMode
              ? [
                  {
                    icon: iconComponent(
                      viewState.uiOptions.browseMode
                        ? "keyboard-off"
                        : "keyboard",
                    ),
                    description: "Browse without keyboard",
                    pressed: viewState.uiOptions.browseMode,
                    class: viewState.uiOptions.browseMode
                      ? "sb-enabled"
                      : undefined,
                    dropdown: false,
                    callback: () => toggleTouchMode(client),
                  },
                ]
              : []),
            ...(viewState.isMobile &&
            client.config
              .get<string>("mobileMenuStyle", "hamburger")
              .includes("hamburger")
              ? [
                  {
                    icon: iconComponent("ellipsis-vertical"),
                    description: "Open Menu",
                    class: "expander",
                    callback: () => {
                      document
                        .querySelector("#sb-top .sb-actions.hamburger")
                        ?.classList.toggle("open");
                    },
                  },
                ]
              : []),
            ...visibleActionButtons(actionButtons, {
              isMobile: viewState.isMobile,
              isStandalone: viewState.isStandalone,
              accountManaged: !!client.bootConfig.accountManaged,
              readOnly: !!client.bootConfig.readOnly,
            })
              // Until the profile request settles we do not know who the
              // visitor is, and offering "Log in" to someone who is signed in
              // is worse than offering nothing.
              .filter(
                (button) =>
                  button.icon !== "profile" || profile.status !== "unavailable",
              )
              .map((button) => {
                const isProfileButton = button.icon === "profile";
                let description = button.description || "";
                if (button.command) {
                  const cmd = viewState.commands.get(button.command);
                  if (cmd) {
                    const hint = keyboardHint(cmd);
                    if (hint) {
                      description = description
                        ? `${description} (${hint})`
                        : hint;
                    }
                  }
                }

                return {
                  icon: isProfileButton
                    ? profileAvatarComponent
                    : iconComponent(button.icon),
                  description,
                  dropdown: button.dropdown,
                  hasPopup: isProfileButton ? true : undefined,
                  expanded: isProfileButton
                    ? menuTrigger !== undefined
                    : undefined,
                  callback: isProfileButton
                    ? (el?: HTMLElement) => {
                        const items = editorProfileMenuItems(profile, client);
                        if (viewState.isMobile || !el) {
                          void client.ui
                            .filterBox(
                              profileMenuLabel(profile),
                              items.map((i) => ({ name: i.name })),
                            )
                            .then((selected) => {
                              items
                                .find((i) => i.name === selected?.name)
                                ?.run();
                            });
                          return;
                        }
                        setMenuTrigger((current) =>
                          current === el ? undefined : el,
                        );
                      }
                    : button.command
                      ? () => this.client.runCommandByName(button.command!)
                      : button.run ||
                        (() => {
                          this.flashNotification(
                            "actionButton did not specify a command or run() callback",
                            "error",
                          );
                        }),
                  href: "",
                };
              }),
          ]}
          rhs={sidebarSpacer("rhs")}
          lhs={sidebarSpacer("lhs")}
          leftDock={mobileDockButton("lhs", leftDockTarget)}
          rightDock={mobileDockButton("rhs", rightDockTarget)}
          pageNamePrefix={
            client.currentPageMeta()?.pageDecoration?.prefix ?? ""
          }
          pageIcon={client.currentPageMeta()?.pageDecoration?.icon}
          cssClass={(client.currentPageMeta()?.pageDecoration?.cssClasses ?? [])
            .join(" ")
            .replaceAll(/[^a-zA-Z0-9-_ ]/g, "")}
          mobileMenuStyle={
            viewState.isMobile
              ? client.config.get<string>("mobileMenuStyle", "hamburger")
              : undefined
          }
          readOnly={
            viewState.uiOptions.forcedROMode || client.bootConfig.readOnly
          }
        />
        {menuTrigger && (
          <AnchoredMenu
            trigger={menuTrigger}
            header={profileMenuHeader(profile)}
            items={editorProfileMenuItems(profile, client)}
            onClose={() => setMenuTrigger(undefined)}
          />
        )}
        <div id="sb-main">
          <NavigatorDock slot="lhs" state={navSlots.lhs} client={client} />
          {viewState.panels.lhs.mode !== undefined && (
            <Panel config={viewState.panels.lhs} editor={client} slot="lhs" />
          )}
          <div id="sb-editor" />
          {viewState.panels.rhs.mode !== undefined && (
            <Panel config={viewState.panels.rhs} editor={client} slot="rhs" />
          )}
          <NavigatorDock slot="rhs" state={navSlots.rhs} client={client} />
        </div>
        <NavigatorModal state={navSlots.modal} client={client} />
        <LazyRevisionPreviewModal />
        <CaptureController
          client={client}
          initialId={globalThis.sbRuntime.captureId}
        />
        {modalVisible && (
          <div className="sb-modal-backdrop">
            <div
              className="sb-modal"
              style={{
                inset:
                  typeof modalInset === "number"
                    ? `${modalInset}px`
                    : modalInset,
              }}
            >
              <Panel
                config={viewState.panels.modal}
                editor={client}
                slot="modal"
              />
            </div>
          </div>
        )}
        {navSlots.bhs ? (
          <div
            className="sb-bhs"
            style={{
              flex: navSlots.bhs.mode,
              maxHeight: BOTTOM_DOCK_MAX_HEIGHT,
            }}
          >
            <NavigatorDock slot="bhs" state={navSlots.bhs} client={client} />
          </div>
        ) : bhsVisible ? (
          <div className="sb-bhs">
            <Panel config={viewState.panels.bhs} editor={client} slot="bhs" />
          </div>
        ) : null}
        {markupSurfaces(client).mobile && (
          <KeyboardBar
            client={client}
            buttons={markupButtons(client, "mobile")}
          />
        )}
      </>
    );
  }

  render(container: Element) {
    container.innerHTML = "";
    preactRender(h(this.ViewComponent.bind(this), {}), container);
  }
}

/**
 * Read-only pages behave like a website: navigation keys scroll the page
 * rather than move an (invisible) editor cursor. Returns whether the key was
 * handled.
 */
function scrollReadOnlyPage(client: Client, ev: KeyboardEvent): boolean {
  if (ev.metaKey || ev.ctrlKey || ev.altKey) return false;
  if (ev.shiftKey && ev.key !== " ") return false;
  // Space activates a focused button or link, as on any website
  if (
    ev.key === " " &&
    ev.target instanceof Element &&
    ev.target.closest("button, a, summary, [role='button'], [tabindex]")
  ) {
    return false;
  }
  const scroller = client.editorView.scrollDOM;
  const page = scroller.clientHeight * 0.9;
  const line = 40;
  switch (ev.key) {
    case "ArrowDown":
      scroller.scrollBy({ top: line, behavior: "smooth" });
      return true;
    case "ArrowUp":
      scroller.scrollBy({ top: -line, behavior: "smooth" });
      return true;
    case "PageDown":
      scroller.scrollBy({ top: page, behavior: "smooth" });
      return true;
    case "PageUp":
      scroller.scrollBy({ top: -page, behavior: "smooth" });
      return true;
    case " ":
      scroller.scrollBy({
        top: ev.shiftKey ? -page : page,
        behavior: "smooth",
      });
      return true;
    case "Home":
      scroller.scrollTo({ top: 0, behavior: "smooth" });
      return true;
    case "End":
      scroller.scrollTo({ top: scroller.scrollHeight, behavior: "smooth" });
      return true;
    case "ArrowLeft":
    case "ArrowRight":
      // Nothing to scroll sideways, but don't move the cursor either
      return true;
    default:
      return false;
  }
}
