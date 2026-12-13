/* VoiceFirstPlanner service worker — 10 Dec 2026 (App Room, Google Play ready v1)
 *
 * One job only: when the app can't be opened because there is no signal, show /offline.html
 * instead of the browser's error page.
 *
 * What it does NOT do (on purpose):
 *  - It never caches the app, members' data, /api/ calls, Supabase, Stripe or anything else.
 *    The only thing it keeps is offline.html (one self-contained file).
 *  - It only answers page openings (navigations). Every other request — saving, loading,
 *    sign-in, checkout, voice — goes straight to the network exactly as it does without it,
 *    because the fetch handler returns without calling respondWith() for them.
 *  - Online, a page opening is fetched from the network as normal (same HTTP caching as
 *    before); the offline page is used only when that fetch fails.
 */
const VERSION = 'vfp-offline-1';
const OFFLINE_URL = '/offline.html';

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(VERSION)
      .then((cache) => cache.add(new Request(OFFLINE_URL, { cache: 'reload' })))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k.startsWith('vfp-offline-') && k !== VERSION).map((k) => caches.delete(k)));
    // Navigation preload: the page request starts while the worker wakes, so opening the app is not slowed.
    if (self.registration.navigationPreload) { try { await self.registration.navigationPreload.enable(); } catch (e) {} }
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.mode !== 'navigate' || req.method !== 'GET') return;   // not a page opening: the worker stays out of it
  const path = new URL(req.url).pathname;
  if (path.startsWith('/api/') || path.startsWith('/.well-known/')) return;   // downloads and server routes: untouched
  event.respondWith((async () => {
    try {
      const preloaded = await event.preloadResponse;
      if (preloaded) return preloaded;
      return await fetch(req);
    } catch (err) {
      const cache = await caches.open(VERSION);
      const offline = await cache.match(OFFLINE_URL);
      return offline || Response.error();
    }
  })());
});

// 10 Dec 2026 (App Room): a tap on a reminder notification shown through this worker (Chrome on Android and the
// Google Play app) brings the open app to the front, or opens it if it isn't open.
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) { if (new URL(w.url).origin === self.location.origin && 'focus' in w) return w.focus(); }
    if (self.clients.openWindow) return self.clients.openWindow('/');
  })());
});
