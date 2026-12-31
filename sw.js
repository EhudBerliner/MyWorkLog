// MyWorkLog Service Worker v4.5.8
// Strategy: Cache-First for app shell, Network-First for external fonts/CDN
const APP_VERSION = '4.5.8';
const CACHE_SHELL = `mwl-shell-${APP_VERSION}`;
const CACHE_DATA  = `mwl-data-${APP_VERSION}`;

// App shell — cached on install, served immediately offline
const SHELL_ASSETS = [
  './',
  './index.html',
  './app.js',
  './i18n.js',
  './manifest.json',
];

// ── Install: pre-cache app shell (wait for safe activation) ───
self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(CACHE_SHELL)
      .then(c => Promise.allSettled(
        SHELL_ASSETS.map(u => c.add(u).catch(() => {}))
      ))
  );
});


// ── Activate: delete old caches (controllerchange handles reload once) ──
self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(ks => Promise.all(
        ks.filter(k => k.startsWith('mwl-') && k !== CACHE_SHELL && k !== CACHE_DATA)
          .map(k => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

// ── Fetch: routing strategy ────────────────────────────────────
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);

  // Skip non-GET
  if (e.request.method !== 'GET') return;

  // GAS endpoint & non-font Google API calls — Network only
  if (url.hostname.includes('script.google.com') ||
      url.hostname.includes('script.googleusercontent.com') ||
      (url.hostname.includes('googleapis.com') && !url.hostname.includes('fonts.googleapis.com'))) {
    return; // let browser handle normally
  }

  // Same-origin app assets — Cache first, fallback to network
  // EXCEPT version.json — always network so update check is accurate
if (url.origin === self.location.origin) {
    if (url.pathname.endsWith('version.json')) {
      // Network-Only קשיח. אם הרשת מנותקת, נכשיל את הבקשה בשקט כדי לא לשקר ל-UI 
      e.respondWith(
        fetch(e.request, { cache: 'no-store' }).catch(() => {
          return new Response(null, { status: 503, statusText: 'Offline' });
        })
      );
      return;
    }
    e.respondWith(cacheFirstStrategy(e.request));
    return;
  }
  // External fonts / CDN — Network first, cache fallback
  if (url.hostname.includes('fonts.g') || url.hostname.includes('cdnjs')) {
    e.respondWith(networkFirstStrategy(e.request, CACHE_DATA));
  }
});

async function cacheFirstStrategy(req) {
  const shell = await caches.open(CACHE_SHELL);
  const cached = await shell.match(req, { ignoreSearch: true });
  if (cached) return cached;
  try {
    const res = await fetch(req);
    if (res && res.status === 200) {
      const cache = await caches.open(CACHE_SHELL);
      cache.put(req, res.clone());
    }
    return res;
  } catch (_) {
    // Offline fallback: return index.html for navigation requests
    if (req.mode === 'navigate') {
      return caches.match('./index.html') || new Response('Offline', { status: 503 });
    }
    return new Response('Offline', { status: 503 });
  }
}

async function networkFirstStrategy(req, cacheName) {
  try {
    const res = await fetch(req);
    if (res && res.status === 200) {
      const cache = await caches.open(cacheName);
      cache.put(req, res.clone());
    }
    return res;
  } catch (_) {
    return caches.match(req) || new Response('Offline', { status: 503 });
  }
}

// ── Messages from app ─────────────────────────────────────────
self.addEventListener('message', e => {
  if (e.data?.type === 'SKIP_WAITING') self.skipWaiting();
});
