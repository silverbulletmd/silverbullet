import type { ComponentChildren } from "preact";
import { useEffect, useId, useRef, useState } from "preact/hooks";
import { Input } from "@silverbulletmd/silverbullet/ui";

/**
 * A folder text input that completes folder names (an ARIA combobox with a
 * listbox popup), plus a status line. Used for a space's folder (dashboard
 * space form and setup wizard, over `fs/dirs`) and for a mounted folder
 * (over `spaces/{id}/folders`). Both endpoints speak one protocol: `?path=`
 * answers `{ status, writable?, suggestions }`, where the suggestions are the
 * subfolders of the typed path's parent whose names start with its last
 * segment, or of the path itself when it ends in `/`. Picking a suggestion
 * fills `folder/`, which then lists that folder's own subfolders.
 *
 * The lookup is a prop, so this owns no `fetch` of its own and either bundle
 * (`dashboard.tsx`, `setup.tsx`) can use it.
 */

export type FolderStatus = {
  status: "exists" | "missing" | "notADirectory";
  /** Only `fs/dirs` reports it. */
  writable?: boolean;
  suggestions: string[];
};

/** Answers for one path; `null` when the lookup failed (no suggestions). */
export type FolderLookup = (path: string) => Promise<FolderStatus | null>;

/** A lookup over `GET <apiBase>/fs/dirs`. */
export function fsDirsLookup(apiBase: string): FolderLookup {
  return async (path) => {
    try {
      const r = await fetch(
        `${apiBase}/fs/dirs?path=${encodeURIComponent(path)}`,
        { headers: { Accept: "application/json" } },
      );
      if (!r.ok) return null;
      return (await r.json()) as FolderStatus;
    } catch {
      return null;
    }
  };
}

/** The status line for a space's own folder, created when missing. */
export function spaceFolderStatus(
  status: FolderStatus,
  /** About an existing folder's contents, e.g. that it already has notes. */
  notice?: string,
): ComponentChildren {
  if (status.status === "exists") {
    const state = status.writable ? (
      <span class="sb-dashboard-ok">✓ directory exists</span>
    ) : (
      <span class="sb-dashboard-error">not writable</span>
    );
    return notice ? (
      <>
        {state}
        <div>{notice}</div>
      </>
    ) : (
      state
    );
  }
  if (status.status === "missing") return <span>will be created</span>;
  return <span class="sb-dashboard-error">not a directory</span>;
}

/** `spaces/notes//` → `spaces/notes`, as a space's folder is saved; `/` stays. */
export const trimFolderSlashes = (folder: string) =>
  folder.replace(/(.)\/+$/, "$1");

/** How long typing pauses before a lookup. */
const LOOKUP_DELAY_MS = 200;

export function FolderInput({
  id,
  value,
  onChange,
  lookup,
  describeStatus,
  placeholder,
  ariaLabel,
  ariaInvalid,
  ariaDescribedBy,
}: {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  /** Change its identity to look up again (e.g. another source space). */
  lookup: FolderLookup;
  /** The status line for a non-empty value; nothing when it returns null. */
  describeStatus: (status: FolderStatus) => ComponentChildren;
  placeholder?: string;
  ariaLabel?: string;
  ariaInvalid?: boolean;
  ariaDescribedBy?: string;
}) {
  const listId = useId();
  const statusId = useId();
  const [answer, setAnswer] = useState<FolderStatus | null>(null);
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [active, setActive] = useState(-1);
  const request = useRef(0);

  useEffect(() => {
    const ticket = ++request.current;
    const t = setTimeout(async () => {
      const next = await lookup(value);
      if (ticket === request.current) {
        setAnswer(next);
        setActive(-1);
      }
    }, LOOKUP_DELAY_MS);
    return () => clearTimeout(t);
  }, [value, lookup]);

  const options = answer?.suggestions ?? [];
  const open = focused && !dismissed && options.length > 0;
  const status = value && answer ? describeStatus(answer) : null;

  function pick(folder: string) {
    setDismissed(false);
    setActive(-1);
    onChange(`${folder}/`);
  }

  function onKeyDown(e: KeyboardEvent) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (options.length === 0) return;
      e.preventDefault();
      const step = e.key === "ArrowDown" ? 1 : -1;
      setDismissed(false);
      setActive((i) =>
        !open
          ? step > 0
            ? 0
            : options.length - 1
          : (i + step + options.length) % options.length,
      );
    } else if (e.key === "Enter" && open && active >= 0) {
      // Only a highlighted option takes Enter; otherwise it submits the form.
      e.preventDefault();
      pick(options[active]);
    } else if (e.key === "Escape" && open) {
      e.preventDefault();
      setDismissed(true);
      setActive(-1);
    }
  }

  const describedBy =
    [ariaDescribedBy, status ? statusId : undefined]
      .filter(Boolean)
      .join(" ") || undefined;

  return (
    <div class="sb-folder-input">
      <Input
        id={id}
        value={value}
        placeholder={placeholder}
        role="combobox"
        aria-label={ariaLabel}
        aria-invalid={ariaInvalid}
        aria-describedby={describedBy}
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={listId}
        aria-activedescendant={
          open && active >= 0 ? `${listId}-${active}` : undefined
        }
        autoComplete="off"
        onFocus={() => setFocused(true)}
        onBlur={() => {
          setFocused(false);
          setDismissed(false);
          setActive(-1);
        }}
        onKeyDown={onKeyDown}
        onInput={(e) => {
          setDismissed(false);
          onChange(e.currentTarget.value);
        }}
      />
      <ul
        id={listId}
        role="listbox"
        class="sb-folder-options"
        aria-label="Folders"
        hidden={!open}
      >
        {open &&
          options.map((folder, i) => (
            <li
              key={folder}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === active}
              class={i === active ? "sb-folder-option-active" : undefined}
              // Keep focus in the input, so the list stays open on a pick.
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pick(folder)}
            >
              {folder}/
            </li>
          ))}
      </ul>
      {status && (
        <div id={statusId} class="sb-folder-status">
          {status}
        </div>
      )}
    </div>
  );
}
