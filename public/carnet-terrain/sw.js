const CACHE_NAME = 'cr-terrain-v18';
// Délai maximal d'attente du réseau avant d'utiliser la copie hors ligne (zones à faible connexion)
const NETWORK_TIMEOUT_MS = 4000;
const ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './icon-192.png',
  './icon-512.png',
  './favicon-64.png',
  './apple-touch-icon.png',
  './logo-header.png',
  './alert-center.css',
  './alert-center.js'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS.map((url) => new Request(url, { cache: 'reload' })))).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

// Pages, scripts et styles : le réseau d'abord (les volontaires reçoivent la dernière version dès qu'ils
// ont du réseau), avec repli sur la copie en cache sans connexion ou si le réseau est trop lent.
function networkFirst(request) {
  return new Promise((resolve) => {
    let settled = false;
    // Pour une page, la copie de index.html est la plus récente : on la prend en premier.
    const fallback = () => (request.mode === 'navigate'
      ? caches.match('./index.html', { ignoreSearch: true }).then((cached) => cached || caches.match(request, { ignoreSearch: true }))
      : caches.match(request, { ignoreSearch: true }));
    const timer = setTimeout(() => {
      fallback().then((cached) => {
        if (cached && !settled) { settled = true; resolve(cached); }
      });
    }, NETWORK_TIMEOUT_MS);
    fetch(request)
      .then((response) => {
        if (response && response.status === 200) {
          const clone = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, clone));
        }
        if (!settled) { settled = true; clearTimeout(timer); resolve(response); }
      })
      .catch(() => {
        clearTimeout(timer);
        if (settled) return;
        fallback().then((cached) => {
          settled = true;
          resolve(cached || Response.error());
        });
      });
  });
}

// Images et autres fichiers : copie en cache immédiate, mise à jour en arrière-plan.
function staleWhileRevalidate(request) {
  return caches.match(request).then((cached) => {
    const fetchPromise = fetch(request)
      .then((response) => {
        if (response && response.status === 200) {
          const clone = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, clone));
        }
        return response;
      })
      .catch(() => cached);
    return cached || fetchPromise;
  });
}

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  if (new URL(event.request.url).origin !== self.location.origin) return;
  const dest = event.request.destination;
  const critical = event.request.mode === 'navigate' || dest === 'document' || dest === 'script' || dest === 'style' || dest === 'manifest';
  event.respondWith(critical ? networkFirst(event.request) : staleWhileRevalidate(event.request));
});

self.addEventListener('push', (event) => {
  let payload = {};
  try { payload = event.data ? event.data.json() : {}; } catch (_) {}
  const title = payload.title || 'Nouvelle alerte urgence';
  const options = {
    body: payload.body || 'Un nouveau signalement est disponible.',
    icon: './icon-192.png',
    badge: './icon-192.png',
    data: payload.data || {},
    tag: payload.tag || 'carnet-terrain-alert',
    requireInteraction: true,
    actions: [
      { action: 'open', title: 'Ouvrir' },
      { action: 'ack', title: 'Accuser reception' }
    ],
    vibrate: [300, 150, 300, 150, 800]
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((items) => {
      const reportId = event.notification.data && event.notification.data.id;
      if (event.action === 'ack' && items.length) {
        return items[0].focus().then(() => {
          items[0].postMessage({ type: 'ACK_ALERT', id: reportId });
        });
      }
      const target = event.action === 'ack' && reportId
        ? './index.html?ack=' + encodeURIComponent(reportId)
        : './index.html';
      return clients.openWindow(target);
    })
  );
});
