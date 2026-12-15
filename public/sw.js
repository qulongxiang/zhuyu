// 【模块：Service Worker】PWA 离线外壳。网络优先、离线回退缓存；
// /api/* 永不缓存，避免验证码与业务数据被旧响应污染。版本升级时通知页面刷新。
const CACHE = 'plan-timer-v13';
const SHELL = ['/', '/index.html', '/styles.css', '/app.js', '/manifest.webmanifest', '/icon-192.png', '/icon-512.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
      .then(async () => {
        // 通知所有页面有新版本，让前端自动刷新一次以加载最新代码
        const clients = await self.clients.matchAll({ type: 'window' });
        for (const c of clients) c.postMessage({ type: 'SW_UPDATED' });
      })
  );
});

// 网络优先：在线时永远拿服务器最新文件，离线才回退缓存。
// 这样界面代码更新后刷新即可生效，不会被旧缓存卡住。
async function networkFirst(request) {
  const cache = await caches.open(CACHE);
  try {
    const response = await fetch(request);
    if (response && response.ok) cache.put(request, response.clone());
    return response;
  } catch {
    const cached = await cache.match(request);
    if (cached) return cached;
    if (request.mode === 'navigate') {
      const shell = await cache.match('/index.html');
      if (shell) return shell;
    }
    throw new Error('offline');
  }
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.pathname.startsWith('/api/')) return; // API 永不缓存
  event.respondWith(networkFirst(event.request));
});
