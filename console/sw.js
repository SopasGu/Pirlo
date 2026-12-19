// Pirlo's service worker does one thing: show the alerts the controller sends and open the request
// when one is tapped. It caches nothing, so the console always loads the controller's current code.
// The alert never decides anything; the owner decides on the request card, in the console.
self.addEventListener("install", () => self.skipWaiting())
self.addEventListener("activate", event => event.waitUntil(self.clients.claim()))

self.addEventListener("push", event => {
  let alert = {}
  try {
    alert = event.data ? event.data.json() : {}
  } catch {}
  const url = typeof alert.url === "string" && alert.url.startsWith("/console/") ? alert.url : "/console/"
  event.waitUntil(self.registration.showNotification(String(alert.title || "Pirlo").slice(0, 80), {
    body: String(alert.body || "A request is waiting for you.").slice(0, 200),
    tag: String(alert.tag || "pirlo").slice(0, 64), data: { url }, icon: "assets/icon-192.png", renotify: true,
  }))
})

self.addEventListener("notificationclick", event => {
  event.notification.close()
  const url = new URL(event.notification.data?.url || "/console/", self.location.origin).href
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true })
    const open = windows.find(w => w.url.startsWith(self.location.origin + "/console/"))
    if (open) {
      await open.focus()
      try {
        return await open.navigate(url)
      } catch {}
    }
    return self.clients.openWindow(url)
  })())
})
