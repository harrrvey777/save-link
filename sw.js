/*
 * Saved Post Vault service worker.
 * All paths are relative so the app works under a GitHub Pages project
 * subpath (https://<user>.github.io/<repo>/) as well as at a domain root.
 * Only the app shell is cached — user data lives in localStorage and is
 * never touched here.
 */
var CACHE_NAME = 'saved-post-vault-v14';
var APP_SHELL = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './lib/core.js',
  './manifest.webmanifest',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png'
];

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then(function (cache) {
        return cache.addAll(APP_SHELL);
      })
      .then(function () {
        return self.skipWaiting();
      })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches
      .keys()
      .then(function (names) {
        return Promise.all(
          names.map(function (name) {
            return name === CACHE_NAME ? null : caches.delete(name);
          })
        );
      })
      .then(function () {
        return self.clients.claim();
      })
  );
});

self.addEventListener('fetch', function (event) {
  var request = event.request;
  if (request.method !== 'GET') return;
  var url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  event.respondWith(
    caches.match(request, { ignoreSearch: true }).then(function (cached) {
      var network = fetch(request)
        .then(function (response) {
          if (response && response.ok) {
            var copy = response.clone();
            caches.open(CACHE_NAME).then(function (cache) {
              cache.put(request, copy);
            });
          }
          return response;
        })
        .catch(function () {
          // Offline: fall back to the cached app shell for navigations.
          if (request.mode === 'navigate') {
            return caches.match('./index.html');
          }
          return cached;
        });
      // Cache-first for instant loads, refreshed in the background.
      return cached || network;
    })
  );
});
