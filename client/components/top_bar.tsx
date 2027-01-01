import type { Notification } from "@silverbulletmd/silverbullet/type/client";
import { Icon, Input } from "@silverbulletmd/silverbullet/ui";
import type { ComponentChildren, FunctionalComponent } from "preact";
import { createPortal } from "preact/compat";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";

export type ActionButton = {
  icon: FunctionalComponent<any>;
  description: string;
  class?: string;
  callback: (el?: HTMLElement) => void;
  href?: string;
  mobile?: boolean;
  dropdown?: boolean;
  pressed?: boolean;
  hasPopup?: boolean;
  expanded?: boolean;
};

export type MobileDockButton = {
  label: string;
  expanded: boolean;
  onClick: () => void;
};

function DockButton({
  side,
  dock,
}: {
  side: "left" | "right";
  dock?: MobileDockButton;
}) {
  if (!dock) return null;
  return (
    <button
      type="button"
      className={`sb-mobile-dock-button sb-mobile-dock-${side}`}
      aria-label={`${dock.expanded ? "Close" : "Open"} ${dock.label}`}
      aria-expanded={dock.expanded}
      onClick={dock.onClick}
    >
      <Icon name="panel-left" size={20} />
    </button>
  );
}

function pageNameClass(
  isLoading: boolean,
  unsavedChanges: boolean,
  cssClass?: string,
): string {
  const state = isLoading
    ? "sb-loading"
    : unsavedChanges
      ? "sb-unsaved"
      : "sb-saved";
  return cssClass ? `${state} sb-decorated-object ${cssClass}` : state;
}

function useEditorPaneMetrics() {
  // Layout effect, not effect: this runs before paint, so the overlay never
  // renders at the fallback position and then jumps.
  useLayoutEffect(() => {
    const root = document.documentElement;
    const editor = document.querySelector("#sb-editor");
    if (!editor) return;

    const publish = () => {
      const { left, width } = editor.getBoundingClientRect();
      // A zero box means the pane has not been laid out yet; the observer
      // fires again once it has, and the CSS fallbacks hold until then.
      if (width === 0) return;
      root.style.setProperty("--sb-editor-pane-left", `${left}px`);
      root.style.setProperty("--sb-editor-pane-width", `${width}px`);
    };
    publish();

    const observer = new ResizeObserver(publish);
    observer.observe(editor);

    return () => {
      observer.disconnect();
      root.style.removeProperty("--sb-editor-pane-left");
      root.style.removeProperty("--sb-editor-pane-width");
    };
  }, []);
}

function NotificationPanel({
  notifications,
  onDismiss,
}: {
  notifications: Notification[];
  onDismiss: (id: number) => void;
}) {
  if (notifications.length === 0) return null;
  return createPortal(
    <NotificationList notifications={notifications} onDismiss={onDismiss} />,
    document.body,
  );
}

function NotificationList({
  notifications,
  onDismiss,
}: {
  notifications: Notification[];
  onDismiss: (id: number) => void;
}) {
  useEditorPaneMetrics();
  return (
    <div
      className="sb-notifications"
      role="status"
      aria-live="polite"
      aria-label="Notifications"
    >
      {notifications.map((notification) => (
        <div
          key={notification.id}
          className={`sb-notification-${notification.type}`}
        >
          <span className="sb-notification-message">
            {notification.message}
          </span>
          {notification.actions && notification.actions.length > 0 && (
            <span className="sb-notification-actions">
              {notification.actions.map((action, i) => (
                <button
                  key={i}
                  className="sb-button"
                  onClick={(e) => {
                    e.stopPropagation();
                    action.run();
                  }}
                >
                  {action.name}
                </button>
              ))}
            </span>
          )}
          {notification.persistent && (
            <button
              type="button"
              className="sb-notification-dismiss"
              aria-label="Dismiss notification"
              onClick={(e) => {
                e.stopPropagation();
                onDismiss(notification.id);
              }}
            >
              &times;
            </button>
          )}
        </div>
      ))}
    </div>
  );
}

function SyncProgressIndicator({
  percentage,
  type,
  withLabel,
}: {
  percentage?: number;
  type?: string;
  withLabel?: boolean;
}) {
  if (percentage === undefined) return null;
  const color =
    type === "sync"
      ? "var(--progress-sync-color)"
      : "var(--progress-index-color)";
  // "sync" → "Syncing", "rename" → "Renaming": a trailing "e" drops before "ing"
  const label = type
    ? `${type[0].toUpperCase()}${type.slice(1).replace(/e$/, "")}ing`
    : "";
  const value = Math.max(0, Math.min(100, Math.round(percentage)));
  return (
    <div className="sb-sync-progress">
      <div
        className="progress-wrapper"
        role="progressbar"
        aria-label={label ? `${label} progress` : "Progress"}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={value}
        title={`${type} progress: ${percentage}%`}
      >
        {withLabel && (
          <span className="progress-label" aria-hidden="true">
            {label}
          </span>
        )}
        <div className="progress-bar" aria-hidden="true">
          <div
            className="progress-ring"
            style={`background: conic-gradient(${color} ${percentage}%, var(--progress-background-color) 0);`}
          />
          <div className="progress-hole">{percentage}%</div>
        </div>
      </div>
    </div>
  );
}

function ActionButtons({
  buttons,
  mobileMenuStyle,
}: {
  buttons: ActionButton[];
  mobileMenuStyle?: string;
}) {
  return (
    <div className={`sb-actions ${mobileMenuStyle ?? ""}`}>
      {buttons.map((actionButton) => {
        const btn = (
          <button
            type="button"
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              actionButton.callback(e.currentTarget as HTMLElement);
            }}
            onBlur={() => {
              if (mobileMenuStyle === "hamburger") {
                document
                  .querySelector("#sb-top .sb-actions.hamburger")
                  ?.classList.remove("open");
              }
            }}
            title={actionButton.description}
            aria-label={actionButton.description}
            aria-pressed={actionButton.pressed}
            className={actionButton.class}
            aria-haspopup={actionButton.hasPopup ? "menu" : undefined}
            aria-expanded={
              actionButton.hasPopup ? !!actionButton.expanded : undefined
            }
          >
            <actionButton.icon size={18} />
          </button>
        );
        return actionButton.href ? (
          <a href={actionButton.href} key={actionButton.href}>
            {btn}
          </a>
        ) : (
          btn
        );
      })}
    </div>
  );
}

function PageNameEditor({
  pageName,
  readOnly,
  onRename,
  onExpandedChange,
}: {
  pageName?: string;
  readOnly: boolean;
  onRename: (newName?: string) => Promise<void>;
  onExpandedChange: (expanded: boolean) => void;
}) {
  const [name, setName] = useState(pageName ?? "");
  const [focused, setFocused] = useState(false);
  // Once the actions are hidden the field widens and stops overflowing, so
  // this latches until blur rather than tracking overflow, to avoid flicker.
  const expanded = useRef(false);
  const expandIfOverflowing = (input: HTMLInputElement) => {
    if (!expanded.current && input.scrollWidth > input.clientWidth) {
      expanded.current = true;
      onExpandedChange(true);
    }
  };
  // Guards against the blur that fires when a successful rename refocuses the
  // editor, which would otherwise trigger a second (same-name) commit.
  const committing = useRef(false);
  useEffect(() => setName(pageName ?? ""), [pageName]);

  const commit = (newName: string) => {
    if (committing.current) {
      return;
    }
    if (newName !== pageName) {
      committing.current = true;
      Promise.resolve(onRename(newName))
        .catch(() => setName(pageName ?? ""))
        .finally(() => {
          committing.current = false;
        });
    } else {
      void onRename();
    }
  };

  // An <input> can't color parts of its text, so while it isn't focused a
  // copy on top shows the folder and the last segment apart
  const slash = name.lastIndexOf("/");
  return (
    <span
      class={focused ? "sb-page-name sb-page-name-focused" : "sb-page-name"}
    >
      <Input
        class="sb-page-name-editor"
        aria-label="Page name"
        value={name}
        readOnly={readOnly}
        onInput={(e) => {
          setName(e.currentTarget.value);
          expandIfOverflowing(e.currentTarget);
        }}
        onConfirm={(value) => commit(value)}
        onFocus={(e) => {
          setFocused(true);
          expandIfOverflowing(e.currentTarget);
        }}
        onBlur={(e) => {
          setFocused(false);
          if (expanded.current) {
            expanded.current = false;
            onExpandedChange(false);
          }
          commit(e.currentTarget.value);
        }}
      />
      {!focused && (
        <span class="sb-page-name-display" aria-hidden="true">
          {slash >= 0 && (
            <span class="sb-page-name-folder">
              <bdi>{name.slice(0, slash + 1)}</bdi>
            </span>
          )}
          <span class="sb-page-name-leaf">{name.slice(slash + 1)}</span>
        </span>
      )}
    </span>
  );
}

export function TopBar({
  pageName,
  unsavedChanges,
  isOnline,
  isLoading,
  notifications,
  onRename,
  onDismissNotification,
  actionButtons,
  progressPercentage,
  progressType,
  progressWithLabel,
  lhs,
  rhs,
  pageNamePrefix,
  pageIcon,
  cssClass,
  mobileMenuStyle,
  readOnly,
  leftDock,
  rightDock,
}: {
  pageName?: string;
  unsavedChanges: boolean;
  isOnline: boolean;
  isLoading: boolean;
  notifications: Notification[];
  progressPercentage?: number;
  progressType?: string;
  progressWithLabel?: boolean;
  onRename: (newName?: string) => Promise<void>;
  onDismissNotification: (id: number) => void;
  actionButtons: ActionButton[];
  lhs?: ComponentChildren;
  rhs?: ComponentChildren;
  pageNamePrefix?: string;
  pageIcon?: string;
  cssClass?: string;
  mobileMenuStyle?: string;
  readOnly: boolean;
  leftDock?: MobileDockButton;
  rightDock?: MobileDockButton;
}) {
  const [nameExpanded, setNameExpanded] = useState(false);
  return (
    <div id="sb-top" className={isOnline ? undefined : "sb-sync-error"}>
      <DockButton side="left" dock={leftDock} />
      {lhs}
      <div className="main">
        <div className="inner">
          <div
            className={
              nameExpanded ? "wrapper sb-page-name-expanded" : "wrapper"
            }
          >
            <div className="sb-page-prefix">
              <Icon name={pageIcon} class="sb-page-decoration-icon" />
              {pageNamePrefix}
            </div>
            <span
              id="sb-current-page"
              className={pageNameClass(isLoading, unsavedChanges, cssClass)}
            >
              <PageNameEditor
                pageName={pageName}
                readOnly={readOnly}
                onRename={onRename}
                onExpandedChange={setNameExpanded}
              />
            </span>
            <NotificationPanel
              notifications={notifications}
              onDismiss={onDismissNotification}
            />
            <SyncProgressIndicator
              percentage={progressPercentage}
              type={progressType}
              withLabel={progressWithLabel}
            />
            {mobileMenuStyle ? (
              <>
                <ActionButtons
                  buttons={actionButtons.filter((b) => b.dropdown === false)}
                />
                <ActionButtons
                  buttons={actionButtons.filter((b) => b.dropdown !== false)}
                  mobileMenuStyle={mobileMenuStyle}
                />
              </>
            ) : (
              <ActionButtons buttons={actionButtons} />
            )}
          </div>
        </div>
      </div>
      {rhs}
      <DockButton side="right" dock={rightDock} />
    </div>
  );
}
