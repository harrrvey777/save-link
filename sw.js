/*
 * Saved Post Vault service worker.
 * All paths are relative so the app works under a GitHub Pages project
 * subpath (https://<user>.github.io/<repo>/) as well as at a domain root.
 * The app shell and post images are cached; user data lives in
 * localStorage and is never touched here.
 *
 * Images: cache-first in a dedicated runtime cache so repeat opens
 * show card/detail photos instantly instead of re-downloading large
 * Meta CDN originals. Images normally arrive via the backend Worker's
 * /img proxy (CORS-enabled, so responses are readable and cache
 * storage is charged at real size, not opaque padding); direct CDN
 * fallbacks are cached too. The cache is capped and trimmed oldest
 * first, and it survives app-shell version bumps.
 */
var CACHE_NAME = 'saved-post-vault-v20';
var IMAGE_CACHE_NAME = 'saved-post-vault-images-v1';
var IMAGE_CACHE_MAX_ENTRIES = 300;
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
            return name === CACHE_NAME || name === IMAGE_CACHE_NAME
              ? null
              : caches.delete(name);
          })
        );
      })
      .then(function () {
        return self.clients.claim();
      })
  );
});

function isImageRequest(request, url) {
  if (request.destination === 'image') return true;
  // Download fetches of proxied/stored images (destination is empty
  // for fetch()). /img?id= is the permanent KV copy, /img?u= the proxy.
  if (
    url.pathname === '/img' &&
    (url.searchParams.has('u') || url.searchParams.has('id'))
  ) {
    return true;
  }
  var host = url.hostname.toLowerCase();
  return (
    host === 'cdninstagram.com' ||
    host.endsWith('.cdninstagram.com') ||
    host === 'fbcdn.net' ||
    host.endsWith('.fbcdn.net')
  );
}

function trimImageCache(cache) {
  return cache.keys().then(function (keys) {
    var excess = keys.length - IMAGE_CACHE_MAX_ENTRIES;
    if (excess <= 0) return null;
    // keys() is insertion-ordered: drop the oldest entries first.
    return Promise.all(
      keys.slice(0, excess).map(function (key) {
        return cache.delete(key);
      })
    );
  });
}

function handleImageRequest(event) {
  var request = event.request;
  event.respondWith(
    caches.open(IMAGE_CACHE_NAME).then(function (cache) {
      return cache.match(request).then(function (cached) {
        if (cached) return cached;
        return fetch(request).then(function (response) {
          // Cache readable successes and opaque fallbacks (status 0);
          // never cache errors, so a transient failure can retry.
          if (response && (response.ok || response.type === 'opaque')) {
            var copy = response.clone();
            event.waitUntil(
              cache
                .put(request, copy)
                .then(function () {
                  return trimImageCache(cache);
                })
                .catch(function () {
                  // Quota exceeded: drop the oldest half and retry once.
                  return cache
                    .keys()
                    .then(function (keys) {
                      return Promise.all(
                        keys
                          .slice(0, Math.ceil(keys.length / 2))
                          .map(function (key) {
                            return cache.delete(key);
                          })
                      );
                    })
                    .then(function () {
                      return cache.put(request, response.clone());
                    })
                    .catch(function () {});
                })
            );
          }
          return response;
        });
      });
    })
  );
}

self.addEventListener('fetch', function (event) {
  var request = event.request;
  if (request.method !== 'GET') return;
  var url = new URL(request.url);

  if (isImageRequest(request, url)) {
    handleImageRequest(event);
    return;
  }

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
