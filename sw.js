const CACHE = 'fiszki-v3';
const FILES = [
  'https://cdn.jsdelivr.net/npm/jquery@3.7.1/dist/jquery.min.js',
  './', './index.html', './styles.css', './app.js', './manifest.json',
  'https://cdn.jsdelivr.net/npm/jszip@3.10.1/dist/jszip.min.js',
  'https://cdn.jsdelivr.net/npm/sql.js@1.12.0/dist/sql-wasm.js',
  'https://cdn.jsdelivr.net/npm/sql.js@1.12.0/dist/sql-wasm.wasm',
  'https://cdn.jsdelivr.net/npm/ts-fsrs@4.7.1/+esm',
  'https://cdn.jsdelivr.net/npm/mathjax@3.2.2/es5/tex-svg.js'
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k.startsWith('fiszki-') && k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const request = e.request, url = new URL(request.url);
  const own = url.href.startsWith(self.registration.scope);
  if (own && url.pathname.includes('/talie/')) return; // talie zawsze z sieci
  if (request.method !== 'GET' || (!own && url.hostname !== 'cdn.jsdelivr.net')) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(request, { ignoreSearch: own, ignoreVary: true });
    if (hit) return hit;
    try {
      const response = await fetch(request);
      if (response.ok) await cache.put(request, response.clone());
      return response;
    } catch (error) {
      if (request.mode === 'navigate') return cache.match('./index.html');
      throw error;
    }
  })());
});
