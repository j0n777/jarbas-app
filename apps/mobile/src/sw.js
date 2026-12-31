// Service worker: the app shell only (never /api), plus push. The version and the file list are filled by vite.config.ts.
const VERSION = '__VERSION__';
const SHELL = __SHELL__;
const CACHE = 'jarbas-shell-' + VERSION;
// Fixed words per kind: a push carries the kind and nothing else.
const PUSH = {
  card: { body: 'Um pedido espera você', tab: 'cards' },
  done: { body: 'O Jarbas terminou', tab: 'chat' },
  test: { body: 'Aviso de teste', tab: 'now' },
};

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('jarbas-shell-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  if (req.mode === 'navigate') {
    // the network first, so an update shows; the shell when the PC is asleep
    e.respondWith(fetch(req).catch(() => caches.match('/', { cacheName: CACHE })));
    return;
  }
  if (!SHELL.includes(url.pathname)) return;
  e.respondWith(caches.match(url.pathname, { cacheName: CACHE }).then((hit) => hit || fetch(req)));
});

self.addEventListener('push', (e) => {
  let kind;
  try {
    kind = e.data.json().kind;
  } catch {
    kind = undefined;
  }
  // iOS drops the subscription of a push that shows nothing
  const p = Object.hasOwn(PUSH, kind) ? PUSH[kind] : { body: 'Abra o app', tab: 'now' };
  e.waitUntil(self.registration.showNotification('Jarbas', { body: p.body, tag: 'jarbas-' + p.tab, renotify: true, icon: '/icons/icon-192.png', data: { tab: p.tab } }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const tab = e.notification.data && e.notification.data.tab;
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      const open = list[0];
      if (!open) return self.clients.openWindow('/?tab=' + tab);
      open.postMessage({ tab });
      return open.focus();
    }),
  );
});
