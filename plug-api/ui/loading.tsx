import type { ComponentChildren, JSX } from "preact";
import { useEffect, useState } from "preact/hooks";

const LOADING_SHOW_AFTER_MS = 300;

export type LoadingProps = {
  as?: "p" | "div";
  class?: string;
  role?: JSX.AriaRole;
  children?: ComponentChildren;
};

/**
 * A loading placeholder that stays blank for a moment. Most views load in a
 * few milliseconds, and drawing "Loading…" for one frame before the content
 * reads as a flash.
 */
export function Loading({
  as: Tag = "p",
  class: className,
  role,
  children = "Loading…",
}: LoadingProps) {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setVisible(true), LOADING_SHOW_AFTER_MS);
    return () => clearTimeout(timer);
  }, []);
  return (
    <Tag class={className} role={role} aria-busy="true">
      {visible ? children : null}
    </Tag>
  );
}
