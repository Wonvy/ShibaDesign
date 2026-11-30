import { desktopBridge } from './desktop/bridge';
import { i18n } from './i18n';
import { flushDraft } from './storage/draft';
import { busyToast } from './ui/toast';

/**
 * 断网也能用：生产构建里注册 public/sw.js（Service Worker），用过的文件存在浏览器里，
 * 打开过一次以后断网也能打开。开发服务器里不注册（会和热更新打架）。浏览器不支持、注册失败时什么都不做。
 * 桌面版里也不注册：文件本来就在安装包里，新版本是换安装包，不是刷新。
 *
 * 有新版本时提示刷新：构建时生成一张全部文件的清单（asset-manifest.json，见 vite.config.ts），
 * 网页打开一阵以后、切回来时、每隔半小时取一次（不走缓存），自己这个脚本的文件不在清单里了，就是服务器上换了新版本。
 * 清单有一百多 KB：打开网页时正在下渲染引擎，第一次检查推迟一会儿，不和它抢网速；刚查过的不重复查
 */
const MANIFEST = 'asset-manifest.json';
const CHECK_INTERVAL = 30 * 60 * 1000;
/** 打开网页以后多久第一次检查 */
export const FIRST_CHECK_DELAY = 20 * 1000;
/** 两次检查至少隔多久（切到别的标签页再切回来时不用马上又查一次） */
const MIN_CHECK_GAP = 60 * 1000;

export function registerOffline(): void {
  if (!import.meta.env.PROD || typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  if (desktopBridge()) return;
  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register(`${import.meta.env.BASE_URL}sw.js`)
      .catch((error: unknown) => console.warn('[shiba] 离线缓存没开起来', error));
    watchForUpdates();
  });
}

/**
 * 清单说明服务器上已经是新版本了吗：running 是正在跑的脚本相对网站根目录的路径。
 * 清单读不懂、没有文件时当作不知道（false），不乱提示
 */
export function isOutdated(manifest: unknown, running: string): boolean {
  if (!manifest || typeof manifest !== 'object') return false;
  const files = (manifest as { files?: unknown }).files;
  if (!Array.isArray(files) || files.length === 0) return false;
  return !files.includes(running);
}

function watchForUpdates(): void {
  const base = new URL(import.meta.env.BASE_URL, location.href);
  const self = new URL(import.meta.url);
  if (self.origin !== base.origin || !self.pathname.startsWith(base.pathname)) return;
  const running = decodeURIComponent(self.pathname.slice(base.pathname.length));
  let notified = false;
  let lastCheck = -Infinity;
  // 第一次检查之前切回来（在后台打开的标签页切到前面）也不查：网页还在加载
  let started = false;
  const check = async (): Promise<void> => {
    if (notified || !navigator.onLine || Date.now() - lastCheck < MIN_CHECK_GAP) return;
    lastCheck = Date.now();
    try {
      const response = await fetch(new URL(MANIFEST, base), { cache: 'no-store' });
      if (!response.ok) return;
      if (!isOutdated(await response.json(), running)) return;
      notified = true;
      const notice = busyToast(
        i18n.t('app.updateReady'),
        {
          label: i18n.t('app.reload'),
          run: () => {
            notice.close();
            // 先把最后几下改动存进草稿，刷新以后接着做
            void flushDraft().finally(() => location.reload());
          },
        },
        i18n.t('app.dismiss'),
      );
    } catch {
      // 断网、清单不在（比如部署时没带上）：不提示
    }
  };
  setTimeout(() => {
    started = true;
    void check();
  }, FIRST_CHECK_DELAY);
  setInterval(() => void check(), CHECK_INTERVAL);
  document.addEventListener('visibilitychange', () => {
    if (started && document.visibilityState === 'visible') void check();
  });
}
