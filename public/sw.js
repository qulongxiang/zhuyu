// 【模块：Service Worker】PWA 离线外壳。网络优先、离线回退缓存；
// /api/* 永不缓存，避免验证码与业务数据被旧响应污染。版本升级时通知页面刷新。
// 页面资源带版本号（?v=23），离线回退用 ignoreSearch 匹配无版本号的外壳缓存，
// 避免网络抖动时只回 HTML、样式与脚本 404，导致页面永久停在启动态。
const CACHE = 'plan-timer-v28';
const SHELL = ['/', '/index.html', '/styles.css', '/app.js', '/manifest.webmanifest', '/icon-192.png', '/icon-512.png'];
const VERSIONED = ['/styles.css?v=28', '/app.js?v=28'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => Promise.allSettled(
        [...SHELL, ...VERSIONED].map((url) => cache.add(url).catch(() => {}))
      ))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then(async (keys) => {
      const old = keys.filter((k) => k !== CACHE);
      await Promise.all(old.map((k) => caches.delete(k)));
      await self.clients.claim();
      // 只在版本升级（存在旧缓存）时通知页面刷新；首次安装不触发 reload，
      // 避免手机端首次打开链接被额外刷新一次，与冷启动叠加后卡在启动态。
      if (old.length) {
        const clients = await self.clients.matchAll({ type: 'window' });
        for (const c of clients) c.postMessage({ type: 'SW_UPDATED', version: CACHE });
      }
    })
  );
});

// 网络优先：在线时永远拿服务器最新文件，离线才回退缓存。
// 这样界面代码更新后刷新即可生效，不会被旧缓存卡住。
async function networkFirst(request) {
  const cache = await caches.open(CACHE);
  try {
    const response = await fetch(request);
    if (response && response.ok) cache.put(request, response.clone()).catch(() => {});
    return response;
  } catch {
    // 先精确到版本号，再忽略查询参数（外壳缓存的是 /app.js，页面请求 /app.js?v=20）
    const cached = await cache.match(request)
      || await cache.match(request, { ignoreSearch: true });
    if (cached) return cached;
    if (request.mode === 'navigate') {
      const shell = await cache.match('/index.html', { ignoreSearch: true });
      if (shell) return shell;
    }
    return new Response('离线且无可用缓存，请检查网络或代理后重试', {
      status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' }
    });
  }
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.pathname.startsWith('/api/')) return; // API 永不缓存
  event.respondWith(networkFirst(event.request));
});
