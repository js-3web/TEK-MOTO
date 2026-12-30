// sw.js — "service worker": mały program, który przeglądarka uruchamia w tle.
// Zapisuje pliki aplikacji w pamięci telefonu, więc TEK-MOTO otwiera się także
// bez internetu (planowanie wymaga sieci, ale zapisane trasy i eksport GPX działają).
// Mapy i API NIE są tu zapisywane — regulamin kafelków OSM zabrania pobierania map "na zapas".
// Po każdej zmianie plików aplikacji podbij numer wersji poniżej.

const CACHE = 'tekmoto-v0.12.1';
const FILES = [
  './', 'index.html', 'css/app.css', 'css/fonts.css', 'manifest.webmanifest',
  'js/app.js', 'js/geo.js', 'js/gpx.js', 'js/gmaps.js', 'js/services.js', 'js/store.js', 'js/time.js', 'js/surface.js', 'js/scenery.js', 'js/wiki.js', 'js/stages.js', 'js/share.js', 'js/nav.js', 'js/navlogic.js', 'js/navmap.js', 'js/library.js',
  'vendor/qr/qrcode.mjs', 'vendor/qr/jsqr.mjs',
  'vendor/leaflet/leaflet.js', 'vendor/leaflet/leaflet.css',
  'vendor/leaflet/images/layers.png', 'vendor/leaflet/images/layers-2x.png',
  'vendor/leaflet/images/marker-icon.png', 'vendor/leaflet/images/marker-icon-2x.png', 'vendor/leaflet/images/marker-shadow.png',
  'vendor/fonts/barlow-condensed-latin-500-normal.woff2', 'vendor/fonts/barlow-condensed-latin-600-normal.woff2', 'vendor/fonts/barlow-condensed-latin-700-normal.woff2', 'vendor/fonts/barlow-condensed-latin-ext-500-normal.woff2', 'vendor/fonts/barlow-condensed-latin-ext-600-normal.woff2', 'vendor/fonts/barlow-condensed-latin-ext-700-normal.woff2', 'vendor/fonts/barlow-latin-400-normal.woff2', 'vendor/fonts/barlow-latin-500-normal.woff2', 'vendor/fonts/barlow-latin-600-normal.woff2', 'vendor/fonts/barlow-latin-ext-400-normal.woff2', 'vendor/fonts/barlow-latin-ext-500-normal.woff2', 'vendor/fonts/barlow-latin-ext-600-normal.woff2',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png'
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
// Pliki aplikacji: najpierw sieć (świeża wersja), a bez sieci — kopia z pamięci.
// Wszystko z innych domen (mapy, API) idzie zwykłą drogą.
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  e.respondWith(
    // 'no-cache' = zapytaj serwer, czy plik się zmienił. Bez tego przeglądarka mogłaby przez
    // 10 minut podawać starą kopię i wymieszać pliki z dwóch wersji aplikacji.
    fetch(url.href, { cache: 'no-cache' }).then(res => {
      if (!res.ok) return res;
      const copy = res.clone();
      caches.open(CACHE).then(c => c.put(e.request, copy));
      return res;
    }).catch(() => caches.match(e.request).then(r => r || caches.match('index.html')))
  );
});
