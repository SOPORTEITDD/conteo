// Guarda la app en el celular para que abra aunque no haya internet.
// Al publicar una versiÃ³n nueva, cambie el nÃºmero de VERSION.
const VERSION = 'conteo-v1.10';
const ARCHIVOS = ['./', 'index.html', 'app.js', 'estilo.css', 'manifest.webmanifest', 'icono-192.png', 'icono-512.png'];
// 'no-cache' = siempre preguntar al servidor si hay versiÃ³n nueva (no usar la copia del navegador)
const fresco = (url) => new Request(url, { cache: 'no-cache', credentials: 'same-origin' });

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(ARCHIVOS.map(fresco))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

// Archivos de la app: primero la red (para recibir actualizaciones), si no hay red, la copia guardada.
// Las llamadas al servidor (script.google.com) no pasan por aquÃ­.
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  e.respondWith(
    fetch(fresco(e.request.url)).then((r) => {
      const copia = r.clone();
      caches.open(VERSION).then((c) => c.put(e.request, copia));
      return r;
    }).catch(() => caches.match(e.request, { ignoreSearch: true }).then((r) => r || caches.match('index.html')))
  );
});
