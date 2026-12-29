// Shows notifications. It deliberately caches nothing, so the page never shows old weather.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(clients.claim()));
self.addEventListener('push', e => {
  let m = {};
  try { m = e.data.json(); } catch {}
  e.waitUntil(registration.showNotification(m.title || 'SHELTER IN PLACE', {
    body: m.body || 'Open the app for details.', tag: m.tag || 'alert', renotify: true, requireInteraction: true,
    icon: 'icons/icon-192.png', vibrate: [600, 200, 600, 200, 600, 200, 600]
  }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(clients.matchAll({ type: 'window' }).then(open => open[0] ? open[0].focus() : clients.openWindow('./')));
});
