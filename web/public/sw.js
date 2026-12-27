const CACHE_NAME = 'cw-static-v3'
const OLD_CACHE_NAMES = ['cw-public-shell-v1', 'cw-static-v2']

self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (event) => {
  event.waitUntil(Promise.all([...OLD_CACHE_NAMES.map(name => caches.delete(name)), self.clients.claim()]))
})

self.addEventListener('fetch', (event) => {
  const request = event.request
  const url = new URL(request.url)
  if (request.method !== 'GET' || url.origin !== self.location.origin || url.search ||
      !/^\/assets\/[\w.-]+-[\w-]{8,}\.(?:js|css|woff2)$/.test(url.pathname)) return
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME)
    const reused = await cache.match(request)
    if (reused) return reused
    const response = await fetch(request)
    if (response.ok && /(?:^|,)\s*immutable\s*(?:,|$)/i.test(response.headers.get('cache-control') || '')) {
      await cache.put(request, response.clone()).catch(() => {})
      const keys = await cache.keys()
      await Promise.all(keys.slice(0, Math.max(0, keys.length - 100)).map(key => cache.delete(key)))
    }
    return response
  })())
})
