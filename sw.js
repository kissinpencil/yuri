/* 알림 전용 서비스 워커 — 파일 저장(캐시)은 하지 않음 */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (_) { d = { body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || '메시지', {
    body: d.body || '',
    icon: 'icon-192.png',
    badge: 'icon-192.png',
    tag: d.tag || ('room-' + (d.room || '')),
    data: { room: d.room || '' }
  }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const room = (e.notification.data && e.notification.data.room) || '';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((cs) => {
    if (cs.length) {
      cs[0].postMessage({ open: room });
      return cs[0].focus();
    }
    return self.clients.openWindow('./' + (room ? '?room=' + encodeURIComponent(room) : ''));
  }));
});
