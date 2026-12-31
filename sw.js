// LarrysPiVideoOSC: guarda la app en el dispositivo para poder abrirla sin internet.
// Al subir una versión nueva basta con subir los archivos: la app los actualiza sola la
// siguiente vez que haya internet. Si añades o quitas archivos, cambia VERSION y la lista FILES.

const VERSION = '1.12.4';
const CACHE = `larryspi-videoosc-${VERSION}`;
const FILES = [
  './',
  './index.html',
  './remote.html',
  './manifest.webmanifest',
  './css/app.css',
  './js/main.js',
  './js/i18n.js',
  './js/native.js',
  './js/timecode.js',
  './js/tcmath.js',
  './js/ltc.js',
  './js/game.js',
  './js/config.js',
  './js/save.js',
  './js/notes.js',
  './js/filters.js',
  './js/version.js',
  './js/edition.js',
  './js/session.js',
  './js/remote.js',
  './js/qr.js',
  './js/cloud.js',
  './js/util.js',
  './js/store.js',
  './js/osc.js',
  './js/media.js',
  './js/overlay.js',
  './js/storage.js',
  './js/recorder.js',
  './js/review.js',
  './js/render.js',
  './js/exporters.js',
  './js/xlsx.js',
  './js/thumbs.js',
  './js/update.js',
  './js/drivers.js',
  './js/webm-fix.js',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/logo.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await cache.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith('larryspi-videoosc-') && key !== CACHE) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

// Solo los archivos de la app; nada del puente ni de otros sitios
function isAppRequest(url) {
  return url.origin === self.location.origin
    && !url.pathname.includes('/__bridge/')
    && !url.pathname.endsWith('/ca.crt');
}

// Primero la copia guardada (funciona sin internet) y, si hay red, se actualiza por detrás
self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (!isAppRequest(url)) return;
  const isPage = req.mode === 'navigate';
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const key = isPage ? './index.html' : req;
    const cached = await cache.match(key, { ignoreSearch: true });
    const fresh = fetch(isPage ? url.href : req, { cache: 'no-cache' })
      .then(async (res) => {
        if (res && res.ok && res.type === 'basic') await cache.put(key, res.clone());
        return res;
      })
      .catch(() => null);
    if (cached) {
      event.waitUntil(fresh);
      return cached;
    }
    const res = await fresh;
    return res || new Response('Sin conexión y sin copia guardada de este archivo.', {
      status: 503,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  })());
});
