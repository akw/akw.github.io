/* Service worker: web-push display + a small app-shell cache so the app (and proof screen) opens on a weak signal.
   Firestore data itself is cached by the Firestore SDK's offline persistence. */
const CACHE = 'pickup-shell-v1';
// The page is always revalidated with the server (GitHub Pages lets browsers reuse it for 10 minutes otherwise),
// so a new deploy shows up on the next open. Assets have content hashes, so they can be cached forever.

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // never touch Firebase/Google traffic
  if (req.mode === 'navigate') {
    // Network first for the page, fall back to the cached shell when offline.
    event.respondWith(
      fetch(req, { cache: 'no-cache' })
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy));
          return res;
        })
        .catch(() => caches.match(req).then((r) => r || caches.match(self.registration.scope))),
    );
    return;
  }
  if (url.pathname.includes('/assets/') || /\.(svg|png|webmanifest)$/.test(url.pathname)) {
    // Hashed build assets never change: cache first.
    event.respondWith(
      caches.match(req).then(
        (hit) =>
          hit ||
          fetch(req).then((res) => {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(req, copy));
            return res;
          }),
      ),
    );
  }
});

// FCM delivers data-only messages ({ data: { title, body, url } }) — we display them ourselves.
self.addEventListener('push', (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = { data: { title: 'Madison Winter Indoor Ultimate Pickup', body: event.data ? event.data.text() : '' } };
  }
  const d = payload.data || payload.notification || {};
  event.waitUntil(
    self.registration.showNotification(d.title || 'Madison Winter Indoor Ultimate Pickup', {
      body: d.body || '',
      icon: 'icon-192.png',
      badge: 'icon-192.png',
      data: { url: d.url || '#/' },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || '#/', self.registration.scope).href;
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((wins) => {
      const w = wins.find((c) => c.url.startsWith(self.registration.scope));
      return w ? w.focus().then(() => w.navigate(target)) : self.clients.openWindow(target);
    }),
  );
});
