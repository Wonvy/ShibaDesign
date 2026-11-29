/**
 * 断网也能用：生产构建里注册 public/sw.js（Service Worker），用过的文件存在浏览器里，
 * 打开过一次以后断网也能打开。开发服务器里不注册（会和热更新打架）。浏览器不支持、注册失败时什么都不做
 */
export function registerOffline(): void {
  if (!import.meta.env.PROD || typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register(`${import.meta.env.BASE_URL}sw.js`)
      .catch((error: unknown) => console.warn('[shiba] 离线缓存没开起来', error));
  });
}
