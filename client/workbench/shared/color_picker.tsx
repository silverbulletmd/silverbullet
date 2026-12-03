import { useEffect, useRef } from "preact/hooks";

/**
 * A color input that shows colors while they are picked and hands over the
 * last one when the picker closes. The native `change` event is listened to
 * directly: preact/compat turns an `onChange` prop on an input into `input`.
 */
export function ColorPicker(props: {
  label: string;
  disabled: boolean;
  value: string;
  onInput: (value: string) => void;
  onDone: (value: string) => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(props.onDone);
  done.current = props.onDone;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const changed = () => done.current(el.value);
    el.addEventListener("change", changed);
    return () => el.removeEventListener("change", changed);
  }, []);
  return (
    <input
      ref={ref}
      type="color"
      aria-label={props.label}
      disabled={props.disabled}
      value={props.value}
      onInput={(e) => props.onInput(e.currentTarget.value)}
    />
  );
}
