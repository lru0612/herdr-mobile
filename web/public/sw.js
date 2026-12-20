// Service worker: push notifications only. No offline cache, so a new build is
// picked up on the next load.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

// The scope this worker was registered under (/ or /herdr-mobile/): every URL
// below is built from it, so the page works at either prefix.
const abs = (p) => new URL(p, self.registration.scope).href;

self.addEventListener("push", (e) => {
  let data = {};
  try {
    data = e.data ? e.data.json() : {};
  } catch {}
  const title = data.title || "Herdr";
  e.waitUntil(
    self.registration.showNotification(title, {
      body: data.body || "",
      tag: data.tag || undefined,
      renotify: Boolean(data.tag),
      icon: abs("apple-touch-icon.png"),
      badge: abs("apple-touch-icon.png"),
      data: { url: data.url || abs("") },
    }),
  );
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  // Only the hash is a route. Keep the app's prefix even on a shared host.
  const url = abs(new URL(e.notification.data?.url || "", self.registration.scope).hash);
  e.waitUntil(
    (async () => {
      const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const c of all) {
        if (c.url.startsWith(self.registration.scope)) {
          await c.focus();
          c.postMessage({ type: "open", url });
          return;
        }
      }
      await self.clients.openWindow(url);
    })(),
  );
});
