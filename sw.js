// Deliberately minimal — this app's whole point is fast capture, so we
// just cache the app shell (not data) so it opens instantly even on a
// weak connection, and don't do anything clever with background sync.
// Notes captured while offline stay queued in localStorage (see app.js)
// until the next successful Drive sync, handled in JS, not here.

const CACHE_NAME = 'wingman-shell-v1';
const SHELL_FILES = ['/', '/index.html', '/style.css', '/app.js', '/manifest.json'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(cache => cache.addAll(SHELL_FILES))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  // Network-first for everything — this is a sync-dependent app, stale
  // cached JS/CSS would be actively harmful. Cache is just a fallback
  // for the app shell when there's genuinely no connection.
  event.respondWith(
    fetch(event.request).catch(() => caches.match(event.request))
  );
});
