// Traffic Control — Offline-first. No policy restrictions; we own the app.
const CACHE = 'traffic-v1';

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE).then((cache) => {
      return cache.addAll(['/', '/index.html']).catch(() => {});
    })
  );
  self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))));
  self.clients.claim();
});

self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (u.origin !== self.location.origin) {
    if (u.hostname.includes('arcgisonline.com') || u.hostname.includes('openstreetmap') || u.hostname.includes('tile')) {
      e.respondWith(
        caches.open(CACHE).then((cache) =>
          cache.match(e.request).then((cached) => cached || fetch(e.request).then((r) => {
            if (r.ok) cache.put(e.request, r.clone());
            return r;
          }).catch(() => new Response('', { status: 503 })))
        )
      );
      return;
    }
  }
  if (u.pathname === '/' || u.pathname === '/index.html') {
    e.respondWith(
      fetch(e.request).then((r) => {
        const clone = r.clone();
        caches.open(CACHE).then((cache) => cache.put(e.request, clone));
        return r;
      }).catch(() => caches.match('/index.html').then((c) => c || caches.match('/')))
    );
    return;
  }
});
