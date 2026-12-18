const CACHE_NAME = 'expense-dashboard-v11';
const SHELL_FILES = [
  './index.html',
  './styles.css',
  './app.js',
  './data-adapter.js',
  './firebase-config.js',
  './seed-data.js',
  './budget.js',
  './scan.js',
  './prices.js',
  './statement.js',
  './voice.js',
  './mobile.html',
  './mobile.webmanifest',
  './manifest.json',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    // cache:'reload' skips the browser's HTTP cache, so a new version never
    // gets stored with an old copy of a script.
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_FILES.map((u) => new Request(u, { cache: 'reload' }))))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(
      keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))
    ))
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return; // let Firebase/CDN requests pass through to the network untouched

  // Everything is network-first: the page and its scripts must come from the
  // same version, or a new button can appear with no code behind it. The
  // cache is only used when offline.
  // no-cache still uses the browser's copy, but checks with the server first
  // (a cheap "not modified" when nothing changed). Navigations can't take
  // options, and the browser already checks pages.
  const req = event.request.mode === 'navigate' ? event.request : new Request(event.request.url, { cache: 'no-cache' });
  event.respondWith(
    fetch(req).then((resp) => {
      if (resp.ok) {
        const copy = resp.clone();
        caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
      }
      return resp;
    }).catch(() => caches.match(event.request))
  );
});
