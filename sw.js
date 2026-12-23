/* VoiceFirstPlanner service worker
 * 10 Dec 2026 (App Room, Google Play ready v1): when the app can't be opened because there is no signal, show
 * /offline.html instead of the browser's error page.
 * 23 Dec 2026 (App Room, W7 "opening with no signal", Dave 3 Nov): the app itself opens with no signal. This worker now
 * also keeps a copy of the app's own files (the page, and the scripts, styles and fonts it loads), refreshed every time
 * they load with signal. The planner itself is kept on the device by the page (IndexedDB), not here.
 *
 * What it does NOT do (on purpose):
 *  - It never keeps members' data, Supabase, /api/ calls, Stripe, or anything sent with POST. Those requests go
 *    straight to the network exactly as without it (the fetch handler returns without respondWith()).
 *  - With signal, every file is fetched from the network as normal (same HTTP caching as before); the kept copy is
 *    used only when that fetch fails. So an update reaches members exactly as before.
 *  - The kept page is the app's own index.html, which holds no member data.
 */
const VERSION = 'vfp-offline-2';          // offline.html (as v1)
const SHELL = 'vfp-shell-1';              // the app's own files, kept for opening with no signal (W7)
const OFFLINE_URL = '/offline.html';
const APP_URL = '/';                      // the app page, kept under one key whatever its address carries (?…)
const APP_PATHS = ['/', '/index.html'];
// Files the page loads from other sites, kept so it can open with no signal. Only these hosts; only GET.
const KEEP_HOSTS = ['cdn.jsdelivr.net', 'fonts.googleapis.com', 'fonts.gstatic.com'];
// The app's own static files (same site), kept when the page loads them.
const KEEP_SAME = (p) => p === '/manifest.json' || /^\/icon[\w.-]*\.(png|svg)$/.test(p) || p.startsWith('/assets/');

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const off = await caches.open(VERSION);
    await off.add(new Request(OFFLINE_URL, { cache: 'reload' }));
    // The app page too, so the very next opening with no signal works. If this fails, the next opening with signal keeps it.
    try {
      const res = await fetch(new Request(APP_URL, { cache: 'reload' }));
      if (res && res.ok && res.type === 'basic') await (await caches.open(SHELL)).put(APP_URL, res);
    } catch (e) {}
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => (k.startsWith('vfp-offline-') && k !== VERSION) || (k.startsWith('vfp-shell-') && k !== SHELL))
      .map((k) => caches.delete(k)));
    // Navigation preload: the page request starts while the worker wakes, so opening the app is not slowed.
    if (self.registration.navigationPreload) { try { await self.registration.navigationPreload.enable(); } catch (e) {} }
    await self.clients.claim();
  })());
});

async function keep(cacheName, key, res) {
  try { await (await caches.open(cacheName)).put(key, res); } catch (e) { /* storage full or refused: nothing kept, nothing broken */ }
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;                                   // saving, sign-in, checkout: untouched
  const url = new URL(req.url);

  if (req.mode === 'navigate') {
    if (url.origin !== self.location.origin) return;
    if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/.well-known/')) return;   // downloads and server routes
    const isApp = APP_PATHS.includes(url.pathname);
    event.respondWith((async () => {
      try {
        const preloaded = await event.preloadResponse;
        const res = preloaded || await fetch(req);
        if (isApp && res && res.ok && res.type === 'basic') event.waitUntil(keep(SHELL, APP_URL, res.clone()));
        return res;
      } catch (err) {
        if (isApp) {
          const app = await (await caches.open(SHELL)).match(APP_URL);
          if (app) return app;                                         // W7: the app opens with no signal
        }
        const offline = await (await caches.open(VERSION)).match(OFFLINE_URL);
        return offline || Response.error();
      }
    })());
    return;
  }

  // The page's scripts, styles, fonts and icons: from the network as normal; the kept copy only when that fails.
  const same = url.origin === self.location.origin;
  if (!(same ? KEEP_SAME(url.pathname) : KEEP_HOSTS.includes(url.hostname))) return;   // everything else: untouched
  event.respondWith((async () => {
    try {
      const res = await fetch(req);
      // ok (same site, or CORS) or opaque (a <script>/<link> from another site): kept as it came.
      if (res && (res.ok || res.type === 'opaque')) event.waitUntil(keep(SHELL, req, res.clone()));
      return res;
    } catch (err) {
      const kept = await (await caches.open(SHELL)).match(req);
      if (kept) return kept;
      throw err;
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
