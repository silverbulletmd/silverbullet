export async function unregisterServiceWorkers() {
  if (navigator.serviceWorker) {
    const registrations = await navigator.serviceWorker.getRegistrations();
    for (const registration of registrations) {
      await registration.unregister();
      console.log("Service worker unregistered");
    }
  } else {
    console.error("No service worker found to unregister");
  }
}

/**
 * Ask the controlling worker to drop its caches, then unregister every worker.
 * Boot waits on this, so it never takes longer than `timeoutMs`: a worker that
 * doesn't confirm in time is unregistered without the flush.
 */
export function flushCachesAndUnregisterServiceWorker(timeoutMs = 3000) {
  console.log("Going to flush the caches and unregister the service worker");
  return new Promise<void>((resolve) => {
    if (!navigator.serviceWorker?.controller) {
      console.log("No service worker active");
      return resolve();
    }
    let done = false;
    const unregisterAll = async () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        for (const registration of await navigator.serviceWorker.getRegistrations()) {
          await registration.unregister();
          console.log("Service worker unregistered");
        }
      } catch (e) {
        console.error("Could not unregister service worker", e);
      }
      resolve();
    };
    const timer = setTimeout(() => {
      console.warn("Service worker did not confirm the cache flush in time");
      void unregisterAll();
    }, timeoutMs);

    navigator.serviceWorker.addEventListener("message", (event) => {
      if (event.data.type === "cacheFlushed") {
        console.log("Cache flushed");
        void unregisterAll();
      }
    });

    void navigator.serviceWorker.ready.then((registration) => {
      console.log("Sending request to flush cache");
      registration.active?.postMessage({ type: "flush-cache" });
    });
  });
}

/**
 * Resolve once the newest service worker controls this page, so a single
 * plain reload loads the new client bundle. A reload before that is served by
 * the old worker from its old cache, while the new worker installs behind it.
 * Resolves anyway after `timeoutMs`, or right away without a service worker.
 */
export async function newServiceWorkerReady(timeoutMs = 30000) {
  const registration = await navigator.serviceWorker?.getRegistration();
  if (!registration) return;
  const controllerChanged = new Promise<void>((resolve) =>
    navigator.serviceWorker.addEventListener(
      "controllerchange",
      () => resolve(),
      { once: true },
    ),
  );
  try {
    await registration.update();
  } catch (e) {
    console.warn("Could not check for a new service worker", e);
  }
  // update() resolves once a new worker has started installing, if any.
  // Without one, the active worker already serves the newest bundle.
  if (registration.installing || registration.waiting) {
    registration.waiting?.postMessage({ type: "skip-waiting" });
    await Promise.race([
      controllerChanged,
      new Promise((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
  }
}
