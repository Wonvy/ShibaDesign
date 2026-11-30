import type { DesktopBridge, DesktopUpdateStatus } from './bridge';

/**
 * 桌面版的更新提示：主进程查到新版本、下载好了，在底部弹一条提示（主进程那边见 apps/desktop/src/updates.ts）。
 * - 能自己装的：下载好了提示"重启后就能用"，带"重启"按钮（重启前和关窗口一样，有没保存的修改先问）；
 *   不点的话下次退出时装上
 * - 装不了的（macOS）：提示有新版本，带"下载"按钮，在浏览器里下载安装包
 * - 用户自己点了"检查更新"的，"已经是最新""没连上"也说一声；自动检查时这些不打扰
 * 同一个版本的"有新版本"只提示一次（应用开着时每 6 个小时查一次）。
 * #214：提示下面带着发布说明的头几行；"有新版本""下载好了"多一个"跳过这个版本"；后台下载的进度自动检查时也显示
 * （下好了就换成"重启"那一条）；下载到一半出错时自动的也说一声。
 *
 * 显示提示的函数从外面传进来（ui/toast 里的那两个），单测里换成假的。
 */

type Translate = (key: string, options?: Record<string, unknown>) => string;

interface Notice {
  update(message: string): void;
  close(): void;
}

export interface NoticeUi {
  toast(message: string, kind?: 'info' | 'error' | 'warning'): void;
  busy(
    message: string,
    action?: { label: string; run(): void },
    closeLabel?: string,
    extra?: { secondary?: { label: string; run(): void }; detail?: string },
  ): Notice;
}

export function createUpdateNotices(
  bridge: Pick<DesktopBridge, 'openUpdateDownload' | 'installUpdate' | 'skipUpdate'>,
  t: Translate,
  ui: NoticeUi,
): (status: DesktopUpdateStatus) => void {
  /** 正在显示的那一条（检查中、下载中、有新版本、下载好了），新的状态来了换掉它 */
  let current: Notice | null = null;
  /** 已经提示过"有新版本"的版本，自动检查再查到时不再弹 */
  const announced = new Set<string>();
  let readyShown: string | null = null;

  const replace = (next: Notice | null): void => {
    current?.close();
    current = next;
  };
  /** "跳过这个版本"：记下来，提示关掉 */
  const skip = (version: string) => ({
    label: t('desktop.updateSkip'),
    run: () => {
      bridge.skipUpdate(version);
      current = null;
    },
  });

  return (status) => {
    switch (status.state) {
      case 'checking':
        replace(ui.busy(t('desktop.updateChecking')));
        return;
      case 'none':
        replace(null);
        if (status.manual) ui.toast(t('desktop.updateNone', { version: status.version }));
        return;
      case 'unsupported':
        replace(null);
        if (status.manual) ui.toast(t('desktop.updateUnsupported'), 'warning');
        return;
      case 'error':
        replace(null);
        if (status.during === 'download') ui.toast(t('desktop.updateDownloadFailed'), 'error');
        else if (status.manual) ui.toast(t('desktop.updateFailed'), 'error');
        return;
      case 'available':
        if (status.mode === 'install') {
          // 在后台下载：显示进度（自动检查的也显示，下好了换成"重启"那一条）
          replace(
            ui.busy(t('desktop.updateDownloading', { version: status.version }), undefined, undefined, {
              ...(status.notes ? { detail: status.notes } : {}),
            }),
          );
          return;
        }
        if (announced.has(status.version) && !status.manual) return;
        announced.add(status.version);
        replace(
          ui.busy(
            t('desktop.updateAvailable', { version: status.version }),
            {
              label: t('desktop.updateDownload'),
              run: () => {
                bridge.openUpdateDownload();
                replace(null);
              },
            },
            t('app.dismiss'),
            { secondary: skip(status.version), ...(status.notes ? { detail: status.notes } : {}) },
          ),
        );
        return;
      case 'downloading':
        current?.update(t('desktop.updateDownloadingPercent', { version: status.version, percent: status.percent }));
        return;
      case 'ready':
        if (readyShown === status.version && !status.manual) return;
        readyShown = status.version;
        replace(
          ui.busy(
            t('desktop.updateReady', { version: status.version }),
            {
              label: t('desktop.updateRestart'),
              run: () => {
                replace(null);
                bridge.installUpdate();
              },
            },
            t('app.dismiss'),
            { secondary: skip(status.version), ...(status.notes ? { detail: status.notes } : {}) },
          ),
        );
        return;
    }
  };
}
