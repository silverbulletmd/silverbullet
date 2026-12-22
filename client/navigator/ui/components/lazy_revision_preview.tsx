import type { ComponentType } from "preact";
import { useEffect, useState } from "preact/hooks";
import { useRevisionPreview } from "../../views/revision_preview.ts";

let cachedModal: ComponentType | undefined;
let modalPromise: Promise<ComponentType> | undefined;

function loadModal(): Promise<ComponentType> {
  if (cachedModal) return Promise.resolve(cachedModal);
  modalPromise ??= import("./revision_preview.tsx")
    .then((mod) => {
      cachedModal = mod.RevisionPreviewModal;
      return cachedModal;
    })
    .catch((err) => {
      modalPromise = undefined;
      throw err;
    });
  return modalPromise;
}

/** Defers loading `revision_preview.tsx` until a revision preview is opened. */
export function LazyRevisionPreviewModal() {
  const preview = useRevisionPreview();
  const [Modal, setModal] = useState<ComponentType | undefined>(
    () => cachedModal,
  );

  useEffect(() => {
    if (!preview || Modal) return;
    let active = true;
    void loadModal()
      .then((loaded) => {
        if (active) setModal(() => loaded);
      })
      .catch(console.error);
    return () => {
      active = false;
    };
  }, [preview, Modal]);

  if (!preview || !Modal) return null;
  return <Modal />;
}
