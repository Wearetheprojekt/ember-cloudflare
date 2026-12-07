// Service worker for ProjektChat push notifications: shows each push with The Projekt's icon and
// monochrome status-bar badge, updates the app badge count, and opens the message's room on click.

const NOTIFICATION_ICON = "/logos/app-icon-192.png?v=2"
const NOTIFICATION_BADGE = "/logos/notification-badge.png?v=1"

self.addEventListener("install", () => {
  self.skipWaiting()
})

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim())
})

self.addEventListener("push", async (event) => {
  const data = await event.data.json()
  event.waitUntil(Promise.all([ showNotification(data), updateBadgeCount(data.options) ]))
})

async function showNotification({ title, options }) {
  return self.registration.showNotification(title, {
    ...options,
    icon: NOTIFICATION_ICON,
    badge: NOTIFICATION_BADGE,
  })
}

async function updateBadgeCount({ data: { badge } }) {
  return self.navigator.setAppBadge?.(badge || 0)
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close()

  const url = new URL(event.notification.data.path, self.location.origin).href
  event.waitUntil(openURL(url))
})

async function openURL(url) {
  const clients = await self.clients.matchAll({ type: "window" })
  const focused = clients.find((client) => client.focused)

  if (focused) {
    await focused.navigate(url)
  } else {
    await self.clients.openWindow(url)
  }
}
