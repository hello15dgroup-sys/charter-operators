const CACHE_NAME = '15d-occ-shell-v1';
const APP_SHELL = ['/', '/index.html', '/manifest.webmanifest', '/pwa-192.svg', '/pwa-512.svg', '/pwa-maskable.svg'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL)));
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((key) => key.startsWith('15d-occ-') && key !== CACHE_NAME).map((key) => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  // Never cache API responses, authenticated records, documents, or mission data.
  if (/^\/(api|v1|sessions|missions|authority|empty-legs)(\/|$)/.test(url.pathname)) return;
  if (request.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const response = await fetch(request);
        if (response.ok) {
          const cache = await caches.open(CACHE_NAME);
          await cache.put('/index.html', response.clone());
        }
        return response;
      } catch {
        return (await caches.match('/index.html')) || (await caches.match('/')) || Response.error();
      }
    })());
    return;
  }
  if (url.pathname.startsWith('/assets/') || /\.(?:js|css|svg|png|webp|woff2?)$/i.test(url.pathname)) {
    event.respondWith((async () => {
      const cached = await caches.match(request);
      if (cached) return cached;
      const response = await fetch(request);
      if (response.ok && response.type === 'basic') (await caches.open(CACHE_NAME)).put(request, response.clone());
      return response;
    })());
  }
});

self.addEventListener('push', (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = { body: event.data ? event.data.text() : '' };
  }
  const missionId = String(payload.mission_id || payload.missionId || 'Mission');
  const heartbeatId = String(payload.heartbeat_id || payload.heartbeatId || '');
  const tail = String(payload.tail_number || payload.tailNumber || '');
  const route = String(payload.route || '');
  const minutes = Number.isFinite(Number(payload.minutes_remaining)) ? Number(payload.minutes_remaining) : null;
  const body = String(payload.body || (tail
    ? `Aircraft ${tail} requires an availability confirmation for mission ${missionId}.`
    : `Mission ${missionId} requires an operator availability response.`));
  const url = String(payload.url || (heartbeatId
    ? `/?mission_id=${encodeURIComponent(missionId)}&heartbeat_id=${encodeURIComponent(heartbeatId)}`
    : '/'));

  event.waitUntil((async () => {
    await self.registration.showNotification('15D Wings™ Mission Alert', {
      body: [body, route, minutes === null ? '' : `${minutes} minutes remaining.`].filter(Boolean).join(' · '),
      tag: heartbeatId || `15d-mission-${missionId}`,
      renotify: true,
      requireInteraction: true,
      vibrate: [250, 100, 250, 100, 500],
      data: { url, mission_id: missionId, heartbeat_id: heartbeatId },
      actions: [{ action: 'open', title: 'Open mission' }],
    });
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of windows) {
      client.postMessage({ type: 'OMAEP_PUSH_RECEIVED', payload: { heartbeat_id: heartbeatId, mission_id: missionId } });
    }
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = new URL(event.notification.data?.url || '/', self.location.origin).toString();
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of windows) {
      if ('focus' in client) {
        await client.focus();
        if ('navigate' in client) await client.navigate(targetUrl);
        return;
      }
    }
    await self.clients.openWindow(targetUrl);
  })());
});
