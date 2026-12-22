import { Button } from "@silverbulletmd/silverbullet/ui";
import { useEffect, useRef, useState } from "preact/hooks";
import type { ChooseOptions } from "../../plug-api/syscalls/editor.ts";
import type { Client } from "../client.ts";
import {
  MarkdownText,
  renderRowMarkdown,
} from "../navigator/ui/components/row_markdown.tsx";
import { AlwaysShownModal } from "./basic_modals.tsx";

/**
 * The editor.choose dialog: a title, an optional Markdown message and one
 * button per choice, in order. The default choice (or, without one, the last
 * button) has focus, so Enter picks it.
 */
export function ChooseModal({
  options,
  client,
  callback,
}: {
  options: ChooseOptions;
  client: Client;
  callback: (choice: string | undefined) => void;
}) {
  const { message, choices } = options;
  const hasDefault = choices.some((c) => c.default);
  const focusIndex = hasDefault
    ? choices.findIndex((c) => c.default)
    : choices.length - 1;
  const focusRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    setTimeout(() => focusRef.current?.focus());
  }, []);

  // Rendered like navigator rows: no transclusion, no Lua. Links show full
  // page paths whatever `shortWikiLinks` says: a dialog naming pages must say
  // which ones, folder included.
  const [rendered, setRendered] = useState<HTMLElement>();
  useEffect(() => {
    if (!message) return;
    let live = true;
    void renderRowMarkdown(client, message, undefined, {
      shortWikiLinks: false,
    }).then((node) => {
      if (live) setRendered(node);
    });
    return () => {
      live = false;
    };
  }, [client, message]);

  // Following a link leaves the dialog: dismiss it before the widget handler
  // (attachWidgetEventHandlers) navigates.
  const messageRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = messageRef.current;
    if (!el) return;
    const onClick = (e: MouseEvent) => {
      if (e.target instanceof Element && e.target.closest("a[data-ref]")) {
        callback(undefined);
      }
    };
    el.addEventListener("click", onClick, true);
    return () => el.removeEventListener("click", onClick, true);
  }, [callback]);

  return (
    <AlwaysShownModal onCancel={() => callback(undefined)}>
      <div className="sb-prompt sb-choose">
        <label>{options.title}</label>
        {message && (
          <div className="sb-choose-message" ref={messageRef}>
            {rendered ? (
              <MarkdownText
                client={client}
                node={rendered}
                className="sb-choose-markdown"
              />
            ) : (
              message
            )}
          </div>
        )}
        <div className="sb-prompt-buttons">
          {choices.map((choice, i) => (
            <Button
              key={choice.id}
              buttonRef={i === focusIndex ? focusRef : undefined}
              autofocus={i === focusIndex}
              variant={
                choice.destructive
                  ? "danger"
                  : choice.default
                    ? "primary"
                    : "default"
              }
              shortcut={choice.default ? "⏎" : undefined}
              onClick={(e) => {
                e.stopPropagation();
                e.preventDefault();
                callback(choice.id);
              }}
            >
              {choice.label}
            </Button>
          ))}
        </div>
      </div>
    </AlwaysShownModal>
  );
}
