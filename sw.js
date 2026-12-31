/* 逐笔雷达 · Service Worker
 * 作用：让应用外壳（页面、脚本、样式、图标）可以离线打开。
 * 行情数据由页面直接请求 Binance，属于跨域请求，这里不拦截、不缓存，保证数据始终是实时的。
 * 发布新版本时修改 CACHE 名称，旧缓存会在激活时自动清理。
 */
const CACHE = 'radar-pwa-20270101a';
const SHELL = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './signals.js',
  './tech.js',
  './whales.js',
  './hyperliquid.js',
  './report.js',
  './js/engine.js',
  './js/multi-exchange-engine.js',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' }))))   // 绕过 HTTP 缓存，拿到服务器上的最新文件
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;   // Binance / TraderSpy：直接放行
  event.respondWith(networkFirst(req));
});

// 有网时总是取最新文件并更新缓存；断网时使用缓存
async function networkFirst(req) {
  const cache = await caches.open(CACHE);
  const key = new URL(req.url);
  key.search = '';                                    // 忽略 ?v= 版本参数
  try {
    const res = await fetch(req, { cache: 'no-cache' });   // 每次向服务器确认，避免 Pages 的 HTTP 缓存返回旧文件
    if (res.ok) cache.put(key.href, res.clone());
    return res;
  } catch (err) {
    const hit = await cache.match(key.href);
    if (hit) return hit;
    if (req.mode === 'navigate') {
      const shell = await cache.match(new URL('./index.html', self.registration.scope).href);
      if (shell) return shell;
    }
    throw err;
  }
}
