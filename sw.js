/* Keeps the app openable with no signal, and shows the Worker's notifications. */
const CACHE = 'apex-shell-v1';
const PAGE_KEY = './__page';

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) if (name !== CACHE) await caches.delete(name);
    await self.clients.claim();
  })());
});

/* The page tells us its own file name, so any name works on GitHub Pages. */
self.addEventListener('message', (event) => {
  const page = event.data?.page;
  if (!page) return;
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await cache.put(PAGE_KEY, new Response(page));
    for (const url of [page, './manifest.webmanifest', './apple-touch-icon.png']) {
      try { await cache.add(url); } catch { /* a missing extra file is fine */ }
    }
  })());
});

/* Own files only: newest from the network, the saved copy when there is none. */
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      const res = await fetch(event.request);
      if (res.ok) await cache.put(url.pathname, res.clone());
      return res;
    } catch (err) {
      const saved = await cache.match(url.pathname, { ignoreSearch: true });
      if (saved) return saved;
      throw err;
    }
  })());
});

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data.json(); } catch { /* shown with the defaults */ }
  event.waitUntil(self.registration.showNotification(data.title || 'Apex Telemetry', {
    body: data.body || '',
    tag: data.tag,
    icon: './apple-touch-icon.png',
    data: { url: data.url }
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const session = new URL(event.notification.data?.url || './', self.registration.scope).searchParams.get('session');
  event.waitUntil((async () => {
    const [open] = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (open) {
      await open.focus();
      if (session) open.postMessage({ session });
      return;
    }
    const saved = await (await caches.open(CACHE)).match(PAGE_KEY);
    const page = saved ? await saved.text() : './';
    await self.clients.openWindow(session ? `${page}?session=${encodeURIComponent(session)}` : page);
  })());
});
