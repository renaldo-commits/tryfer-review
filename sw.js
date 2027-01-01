// Tryfer Review offline shell. Bump VERSION on every release (one version = one set of files).
const VERSION = 'tr-v37';
// one cache per install scope, so the test copy (/next/) and the live app never delete each other's files
const SCOPE = self.registration.scope, CACHE = VERSION + '|' + SCOPE;
const mine = (k) => k.endsWith('|' + SCOPE) || (!k.includes('|') && !SCOPE.includes('/next/'));
const SHELL = ['./', 'index.html', 'app.css', 'app.js', 'neat.js', 'filing.js', 'config.js', 'manifest.webmanifest',
  'vendor/pdf.min.mjs', 'vendor/pdf.worker.min.mjs', 'vendor/pdf-lib.esm.min.js',
  'fonts/barlow-latin-500-normal.woff2', 'fonts/barlow-latin-600-normal.woff2',
  'fonts/barlow-condensed-latin-500-normal.woff2', 'fonts/barlow-condensed-latin-600-normal.woff2', 'fonts/barlow-condensed-latin-700-normal.woff2',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/maskable-512.png'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE && mine(k)).map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (e.request.method === 'POST' && u.href.split('?')[0] === new URL('marked', self.registration.scope).href) { // XPPen Notes > Share > Flat PDF > Review
    if (/^https?:/.test(e.request.referrer) && new URL(e.request.referrer).origin !== location.origin) { e.respondWith(Response.redirect('./', 303)); return; } // another web page, not the pad's share list
    e.respondWith((async () => {
      const c = await caches.open('tr-marked|keep'); let n = 0;
      for (const f of (await e.request.formData()).getAll('pdf').slice(0, 5)) if (f.size) await c.put(`marked-${Date.now()}-${n++}`, new Response(f, { headers: { 'x-name': encodeURIComponent(f.name) } }));
      return Response.redirect('./?marked=1', 303);
    })());
    return;
  }
  if (e.request.method !== 'GET' || u.origin !== location.origin || u.pathname.endsWith('/__devtoken')) return; // Drive and Google sign-in go straight to the network
  // network first (a new version shows at once, all files from one version), the saved copy when there is no wifi
  e.respondWith((async () => {
    const c = await caches.open(CACHE);
    try {
      const r = await fetch(e.request, { cache: 'no-cache' }); // fails at once when the wifi is gone
      if (r.ok && (SHELL.some((f) => u.pathname.endsWith('/' + f.replace('./', ''))) || u.pathname.includes('/vendor/'))) c.put(e.request, r.clone());
      return r;
    } catch {
      const hit = await c.match(e.request, { ignoreSearch: true });
      if (hit) return hit;
      return fetch(e.request);
    }
  })());
});
