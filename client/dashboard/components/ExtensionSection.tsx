import { Alert, Button } from "@silverbulletmd/silverbullet/ui";
import { useEffect, useState } from "preact/hooks";
import type { SpaceSectionExtension } from "../extensions.ts";
import { SaveConfirmation, useNotification } from "../notifications.tsx";
import type { FieldError } from "../types.ts";
import { useSlot } from "../use_slot.ts";

/**
 * A section an extension adds to an existing space's settings: its slot in
 * a form of its own, saved by its own Save (which calls only `slot.save`).
 * Its field errors go to the slot's `render`.
 */
export function ExtensionSection({
  ext,
  spaceId,
  visible,
  onDirty,
  onSaved,
  onUnauthorized,
}: {
  ext: SpaceSectionExtension;
  spaceId: string;
  visible: boolean;
  onDirty(id: string, dirty: boolean): void;
  onSaved(id: string): void;
  onUnauthorized(): void;
}) {
  const slot = useSlot(ext.slot, spaceId, onUnauthorized);
  const notify = useNotification("space");
  const [errors, setErrors] = useState<FieldError[]>([]);
  const [saving, setSaving] = useState(false);
  useEffect(() => onDirty(ext.id, slot.dirty), [ext.id, slot.dirty]);
  const { state } = slot;
  return (
    <div hidden={!visible} data-section={ext.id}>
      <SaveConfirmation scope="space" />
      {slot.loadError && <Alert variant="error">{slot.loadError}</Alert>}
      {state && (
        <form
          onSubmit={async (event) => {
            event.preventDefault();
            if (saving) return;
            notify("");
            setErrors([]);
            setSaving(true);
            try {
              await slot.save(spaceId);
              notify("Space settings saved.");
              onSaved(spaceId);
            } catch (cause) {
              if ((cause as any)?.unauthorized) onUnauthorized();
              else
                setErrors(
                  Array.isArray(cause)
                    ? cause
                    : [{ field: "", message: "Request failed" }],
                );
            } finally {
              setSaving(false);
            }
          }}
        >
          <fieldset class="sb-settings-fields" disabled={saving}>
            <ext.slot.render
              value={state.value}
              onChange={slot.setValue}
              errors={errors}
            />
          </fieldset>
          <div class="row">
            <Button
              type="submit"
              variant="primary"
              disabled={saving || !slot.dirty}
            >
              {saving ? "Saving…" : "Save changes"}
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}
