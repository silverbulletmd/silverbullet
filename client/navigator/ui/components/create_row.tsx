import type { Ref } from "preact";
import { Icon } from "../../../../plug-api/ui/icon.tsx";

/**
 * The create row: the typed phrase, with the same right-aligned "Create"
 * chip an aspiring row carries -- the chip is the sole signifier that this
 * row creates rather than opens, so the phrase itself is drawn plain, the
 * same as any other row's primary. Its icon is the view's `createIcon`,
 * resolved once for the view rather than per object: what it would be an
 * icon *of* is whatever is being typed, and asking per keystroke would be a
 * round trip per keystroke.
 */
export function CreateRow({
  phrase,
  icon,
  hasIcon,
  selected,
  pinned,
  folder,
  optionId,
  elRef,
  onClick,
}: {
  phrase: string;
  icon?: Element;
  hasIcon: boolean;
  selected: boolean;
  pinned?: boolean;
  /** Creating makes a folder rather than a page. */
  folder?: boolean;
  /** Set when the row is an option of an ARIA listbox: its DOM id. */
  optionId?: string;
  elRef?: Ref<HTMLDivElement>;
  onClick: () => void;
}) {
  return (
    <div
      ref={elRef}
      className={
        "sb-nav-row sb-nav-create" +
        (pinned ? " sb-nav-create-pinned" : "") +
        (selected ? " sb-nav-selected" : "")
      }
      id={optionId}
      role={optionId ? "option" : undefined}
      aria-selected={optionId ? selected : undefined}
      onClick={onClick}
    >
      {(hasIcon || icon) &&
        (icon ? (
          <Icon node={icon} class="sb-nav-icon" />
        ) : (
          <span className="sb-nav-icon" />
        ))}
      <span className="sb-nav-primary">{phrase}</span>
      {/* The same right-aligned hint an aspiring row carries, so the two ways
          to make a page read alike. */}
      <span className="sb-nav-chip sb-nav-chip-hint">
        {folder ? "Create folder" : "Create"}
      </span>
    </div>
  );
}
