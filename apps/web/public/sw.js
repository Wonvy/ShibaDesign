/**
 * 离线用的 Service Worker（只在生产构建里注册，见 src/offline.ts）：用过的同源文件存进 Cache Storage，
 * 断网时网页、脚本、字体、pdf.js 的附带资源都从这里取，打开过一次以后断网也能打开、能去背景。
 *
 * - 网页（导航请求）先上网取，取到了顺手存一份；断网时用存的那份，有新版本时联网就会拿到
 * - 别的文件（构建出来的文件名带内容哈希，不会变）先用存的，没有再上网取并存下
 * - 去背景的模型（/models/）不经过这里：Worker 自己存在 Cache Storage 里（约 44 MB，不存两份）
 * - 跨源的请求、不是 GET 的请求不管
 * 响应原样存，跨源隔离的两个响应头也在里面，断网打开时页面照样是跨源隔离的（去背景照样多线程）
 */

const CACHE = 'shiba-app-v1';

/**
 * 按地址找存的响应，不看 Vary：静态服务器常给响应加上"Vary: Origin"，而脚本模块（import）请求带着 Origin、
 * 普通请求不带，按 Vary 比的话存下来的那份对不上，断网时脚本模块就载不进来。同源的静态文件按地址认就够了
 */
const MATCH = { ignoreVary: true };

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      // 以后改了缓存的名字时把旧的删掉
      for (const name of await caches.keys()) {
        if (name.startsWith('shiba-app-') && name !== CACHE) await caches.delete(name);
      }
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.includes('/models/')) return;
  if (request.mode === 'navigate') {
    event.respondWith(networkFirst(request));
    return;
  }
  event.respondWith(cacheFirst(request));
});

async function networkFirst(request) {
  const cache = await caches.open(CACHE);
  try {
    const response = await fetch(request);
    if (response.ok) await cache.put(request, response.clone());
    return response;
  } catch (error) {
    // 断网：用存的那份网页（地址带查询参数时也认）
    const cached =
      (await cache.match(request, MATCH)) ?? (await cache.match(new URL('./', self.location.href).href, MATCH));
    if (cached) return cached;
    throw error;
  }
}

async function cacheFirst(request) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(request, MATCH);
  if (cached) return cached;
  const response = await fetch(request);
  if (response.ok && response.type === 'basic') await cache.put(request, response.clone());
  return response;
}
