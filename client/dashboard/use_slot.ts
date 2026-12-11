import { useEffect, useState } from "preact/hooks";
import { formatApiError } from "./api.ts";
import type { SlotData } from "./extensions.ts";

/** A slot's value on a space's or user's screen, as edited and as last saved. */
export type Slot<T> = {
  /** Unset until the slot loads. */
  state?: { value: T; saved: T };
  dirty: boolean;
  loadError?: string;
  setValue(value: T): void;
  /**
   * Saves `value` (by default the edited one) for the space or user `id`,
   * making it the edited and saved value. A value `save` resolves to
   * replaces both the edited and the saved value, so fields the server
   * derives refresh. Rejects as the slot's `save` does.
   */
  save(id: string, value?: T): Promise<unknown>;
};

/**
 * Loads `slot` for the space or user `id` (undefined for a new one) and holds its
 * value. A load rejected as `unauthorized` signs the admin out.
 */
export function useSlot<T>(
  slot: SlotData<T> | undefined,
  id: string | undefined,
  onUnauthorized: () => void,
): Slot<T> {
  const [state, setState] = useState<{ value: T; saved: T }>();
  const [loadError, setLoadError] = useState<string>();
  useEffect(() => {
    if (!slot) return;
    let active = true;
    slot
      .load(id)
      .then((value) => {
        if (active) setState({ value, saved: value });
      })
      .catch((e: any) => {
        if (!active) return;
        if (e.unauthorized) onUnauthorized();
        else setLoadError(formatApiError(e));
      });
    return () => {
      active = false;
    };
  }, [slot, id]);
  return {
    state,
    dirty: !!slot && !!state && !slot.equals(state.value, state.saved),
    loadError,
    setValue: (value) =>
      setState((previous) => previous && { ...previous, value }),
    save(targetId, value = state?.value) {
      if (!slot || !state || value === undefined) return Promise.resolve();
      const saving = slot.save(targetId, value);
      // Applied before any caller's `await` resumes; `saving` itself is
      // returned so a rejection reaches the caller as directly as `save`'s.
      saving.then(
        (result) =>
          setState(
            result === undefined
              ? { value, saved: value }
              : { value: result, saved: result },
          ),
        () => {},
      );
      return saving;
    },
  };
}
