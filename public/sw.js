self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', () => self.clients.claim());
self.addEventListener('fetch', () => {});

// Web Push from the server: { title, body, session }. One notification per
// session (tag) — a newer reply replaces the older one.
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data.json(); } catch {}
  e.waitUntil(self.registration.showNotification(d.title || 'AgentRemote', {
    body: d.body || '',
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    tag: d.session || 'agentremote',
    renotify: true,
    data: { session: d.session },
  }));
});

// Tap → focus an open app window and switch to the session, or open a new one.
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const session = e.notification.data?.session;
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const win = wins[0];
    if (win) {
      await win.focus();
      if (session) win.postMessage({ type: 'open-session', session });
      return;
    }
    await self.clients.openWindow(session ? `/?session=${encodeURIComponent(session)}` : '/');
  })());
});
