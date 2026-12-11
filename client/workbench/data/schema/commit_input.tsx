import { useEffect, useState } from "preact/hooks";

/**
 * A text field that hands its value over when it is left or Enter is
 * pressed, since each hand-over saves; Escape puts the value back. Text that
 * `isInvalid` refuses is marked (`aria-invalid`) while typed and put back
 * instead of handed over.
 */
export function CommitInput({
  className,
  label,
  placeholder,
  value,
  disabled,
  isInvalid,
  onCommit,
}: {
  className: string;
  label: string;
  placeholder?: string;
  value: string;
  disabled: boolean;
  isInvalid?: (text: string) => boolean;
  onCommit: (value: string) => void;
}) {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  return (
    <input
      className={className}
      aria-label={label}
      aria-invalid={isInvalid?.(text) ? "true" : undefined}
      placeholder={placeholder}
      value={text}
      disabled={disabled}
      onInput={(e) => setText(e.currentTarget.value)}
      onBlur={(e) => {
        // The element's own value: an input in this same tick hasn't rendered yet
        const current = e.currentTarget.value;
        if (current === value) return;
        if (isInvalid?.(current)) setText(value);
        else onCommit(current);
      }}
      onKeyDown={(e) => {
        if (e.isComposing) return;
        if (e.key === "Enter") {
          e.preventDefault();
          e.currentTarget.blur();
        } else if (e.key === "Escape") {
          e.preventDefault();
          setText(value);
          // Left once it's back, so the blur hands nothing over
          const el = e.currentTarget;
          requestAnimationFrame(() => el.blur());
        }
      }}
    />
  );
}
