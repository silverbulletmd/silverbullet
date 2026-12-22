import { notFoundError } from "@silverbulletmd/silverbullet/constants";
import {
  editor,
  index,
  space,
  sync,
} from "@silverbulletmd/silverbullet/syscalls";

let lastProgress = -1;
let lastProgressAt = 0;

const syncDisabledMessage =
  "Sync is disabled because the service worker is off";

async function requireSyncEnabled(): Promise<boolean> {
  if (await sync.isEnabled()) {
    return true;
  }
  await editor.flashNotification(syncDisabledMessage, "error");
  return false;
}

export async function syncSpaceCommand() {
  if (!(await requireSyncEnabled())) {
    return;
  }
  await editor.flashNotification("Syncing space...");
  await sync.performSpaceSync();
  await editor.flashNotification("Done.");
}

export async function syncFileCommand() {
  if (!(await requireSyncEnabled())) {
    return;
  }
  await editor.flashNotification("Syncing file...");
  await sync.performFileSync(await editor.getCurrentPath());
  await editor.flashNotification("Done.");
}

export async function spaceSyncComplete(message: { operations: number }) {
  // The ring reports a cycle that is running, so the cycle's own end is what
  // retires it. updateSyncStatus hides at >= 99%, but it only hears about
  // files that actually moved: a first sync whose last live percentage was 75
  // would otherwise leave "75%" on screen for the watchdog's five seconds,
  // claiming a sync that has already finished.
  await editor.hideProgress("sync");
  if (message.operations > 0) {
    await space.listFiles();
  }

  void index.ensureFullIndex();
}

export async function fileSyncComplete(message: {
  path: string;
  operations: number;
}) {
  if (message.operations > 0) {
    // Re-read the specific file's metadata to trigger file:changed event
    try {
      await space.getFileMeta(message.path);
    } catch (e: any) {
      // The sync deleted it: the next listing reports that, not this.
      if (e.message !== notFoundError.message) throw e;
    }
  }
}

export async function updateSyncStatus(event: {
  status: {
    filesProcessed: number;
    totalFiles: number;
  };
}) {
  const percentage = Math.round(
    (event.status.filesProcessed / event.status.totalFiles) * 100,
  );
  // Only the first sync after a load is worth a progress ring. Later periodic
  // syncs pick up a change or two, and their "percentage" is just where those
  // files sit in the scan order.
  if (percentage >= 99 || (await sync.hasInitialSyncCompleted())) {
    await editor.hideProgress("sync");
    lastProgressAt = 0;
  } else {
    const now = Date.now();
    if (lastProgress !== percentage || now - lastProgressAt >= 1000) {
      lastProgress = percentage;
      lastProgressAt = now;
      await editor.showProgress("sync", percentage);
    }
  }
}
