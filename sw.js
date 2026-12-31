// Inventory V3.1.2 — service worker simples.
// HTML network-first com prazo curto: rede lenta cai para a cópia guardada
// em vez de prender a navegação (inclusive a volta do login Google);
// cache é só reserva para abrir a casca sem rede. Dados do inventário
// NÃO ficam offline: sem rede, a consulta ao servidor falha e a tela avisa.
const CACHE = 'inventory-v3-1-2b';
const NAV_TIMEOUT_MS = 3000;
const SHELL = ['./', './index.html', './manifest.webmanifest', './icon-192.svg', './icon-512.svg'];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE)
      .then(cache => Promise.all(SHELL.map(url =>
        fetch(url, { cache: 'reload' }).then(res => { if (res.ok) return cache.put(url, res); }).catch(() => {})
      )))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // Nunca interceptar Supabase, CDN ou qualquer origem externa.
  if (url.origin !== self.location.origin) return;
  const isHTML = req.mode === 'navigate' || url.pathname.endsWith('.html') || url.pathname.endsWith('/');
  if (isHTML) {
    event.respondWith((async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), NAV_TIMEOUT_MS);
      try {
        const res = await fetch(req, { cache: 'no-cache', signal: controller.signal });
        clearTimeout(timer);
        const copy = res.clone();
        caches.open(CACHE).then(cache => cache.put('./index.html', copy)).catch(() => {});
        return res;
      } catch (e) {
        clearTimeout(timer);
        const cached = await caches.match('./index.html');
        if (cached) return cached;
        // Sem cópia guardada, esperar a rede é melhor que tela de erro.
        return fetch(req, { cache: 'no-cache' });
      }
    })());
    return;
  }
  event.respondWith(
    fetch(req)
      .then(res => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then(cache => cache.put(req, copy)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(req))
  );
});
