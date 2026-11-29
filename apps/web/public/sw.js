/**
 * 离线用的 Service Worker（只在生产构建里注册，见 src/offline.ts）：用过的同源文件存进 Cache Storage，
 * 断网时网页、脚本、字体、pdf.js 的附带资源都从这里取，打开过一次以后断网也能打开、能去背景。
 *
 * - 网页（导航请求）先上网取，取到了顺手存一份；断网时用存的那份，有新版本时联网就会拿到
 * - 别的文件（构建出来的文件名带内容哈希，不会变）先用存的，没有再上网取并存下
 * - 去背景的模型（/models/）不经过这里：Worker 自己存在 Cache Storage 里（约 44 MB，不存两份）
 * - 跨源的请求、不是 GET 的请求不管
 * 响应原样存，跨源隔离的两个响应头也在里面，断网打开时页面照样是跨源隔离的（去背景照样多线程）
 *
 * 文件名带哈希，每发一个新版本就多一批文件。联网打开网页时顺手取一次构建清单（asset-manifest.json，构建时生成），
 * 存着的文件里不在这一版、也不在上一版清单里的删掉。留着上一版：还开着的旧网页按需加载的脚本断网时还取得到。
 * 整理推迟几秒再做：打开网页时正在下渲染引擎，清单有一百多 KB，不和它抢网速
 */

const CACHE = 'shiba-app-v1';

/**
 * 按地址找存的响应，不看 Vary：静态服务器常给响应加上"Vary: Origin"，而脚本模块（import）请求带着 Origin、
 * 普通请求不带，按 Vary 比的话存下来的那份对不上，断网时脚本模块就载不进来。同源的静态文件按地址认就够了
 */
const MATCH = { ignoreVary: true };

const MANIFEST = 'asset-manifest.json';
/** 网页打开以后多久再整理存着的文件 */
const PRUNE_DELAY = 10 * 1000;
/** 记着最近两版的清单（{ current, previous }），存在同一个 Cache 里的这个地址下 */
const VERSIONS = '__shiba-versions';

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
    event.respondWith(networkFirst(request, event));
    return;
  }
  // 清单每次都上网取（网页靠它看有没有新版本），不存
  if (url.pathname.endsWith(`/${MANIFEST}`)) return;
  event.respondWith(cacheFirst(request));
});

async function networkFirst(request, event) {
  const cache = await caches.open(CACHE);
  try {
    const response = await fetch(request);
    if (response.ok) {
      await cache.put(request, response.clone());
      // 网页取到了，说明联网：过一会儿整理一下存着的文件（不耽误网页显示，也不和打开网页时的下载抢网速）
      event.waitUntil(
        new Promise((resolve) => setTimeout(resolve, PRUNE_DELAY)).then(() => prune(cache)).catch(() => {}),
      );
    }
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

/** 地址相对 Service Worker 所在目录的路径（和清单里的写法一样）；不在这个目录下时是 null */
function relative(url) {
  const scope = new URL('./', self.location.href);
  const target = new URL(url);
  if (target.origin !== scope.origin || !target.pathname.startsWith(scope.pathname)) return null;
  return decodeURIComponent(target.pathname.slice(scope.pathname.length));
}

/** 按最新的构建清单删掉新旧两版都不用的文件 */
async function prune(cache) {
  const response = await fetch(new URL(MANIFEST, self.location.href), { cache: 'no-store' });
  if (!response.ok) return;
  const manifest = await response.json();
  if (!manifest || !Array.isArray(manifest.files)) return;
  const files = manifest.files.filter((f) => typeof f === 'string');
  const record = await cache.match(new URL(VERSIONS, self.location.href).href);
  const versions = record ? await record.json().catch(() => null) : null;
  let current = Array.isArray(versions?.current) ? versions.current : [];
  let previous = Array.isArray(versions?.previous) ? versions.previous : [];
  // 来了新的一版：原来的"这一版"变成"上一版"
  if (current.join('\n') !== [...files].sort().join('\n')) {
    previous = current;
    current = [...files].sort();
  }
  const keep = new Set([...current, ...previous]);
  for (const request of await cache.keys()) {
    const path = relative(request.url);
    if (path === null || path === VERSIONS) continue;
    // 网页本身（目录、index.html，可能带查询参数）一直留着，断网时靠它打开
    if (path === '' || path === 'index.html') continue;
    if (!keep.has(path)) await cache.delete(request);
  }
  await cache.put(
    new URL(VERSIONS, self.location.href).href,
    new Response(JSON.stringify({ current, previous }), { headers: { 'Content-Type': 'application/json' } }),
  );
}
