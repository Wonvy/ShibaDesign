import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { app } from 'electron';
import { autoUpdater, type UpdateInfo } from 'electron-updater';
import type { DesktopUpdateState, DesktopUpdateStatus } from '../../web/src/desktop/bridge';
import {
  CHECK_INTERVAL,
  FIRST_CHECK_DELAY,
  isVersion,
  manualDownloadUrl,
  parseUpdateSettings,
  releaseNotesText,
  updateMode,
  windowsUninstaller,
  type UpdateMode,
  type UpdateSettings,
} from './update-policy';

/**
 * 自动更新：从 GitHub Releases 查有没有新版本（electron-updater 读 Release 上的 latest*.yml）。
 * 能自己装的（Windows 用安装程序装的、Linux 的 AppImage 和 deb）在后台下载，下好了告诉界面"重启就是新版本"，
 * 用户不重启的话下次退出时装上；装不了的（macOS 没有正式签名、Windows 的免安装版）只告诉界面有新版本，
 * 用户点"下载"时在浏览器里打开对应的安装包。哪种情况用哪种做法见 update-policy.ts。
 *
 * 打开应用 15 秒后查一次，之后每 6 个小时查一次；用户可以在"关于"里关掉自动检查，帮助菜单里随时手动查。
 * 查的时候只连 GitHub，不带任何关于用户的信息。
 *
 * #214 补上的：用户可以跳过某个版本（自动检查查到它时不提示、不下载，手动检查照样说）；"关于"里可以打开
 * "也接收测试版"（allowPrerelease）；提示里带着发布说明的头几行；下载到一半出错时自动的也说一声。
 * 下载不再交给 electron-updater 自己开始（autoDownload），查到以后先看是不是跳过的版本，再由这里开始下
 */

const SETTINGS_FILE = 'settings.json';

export interface UpdateHost {
  send(status: DesktopUpdateStatus): void;
  openExternal(url: string): void;
}

/** 安静的日志：平时只记警告和错误（没联网时的报错也只是一行） */
const logger = {
  info: (): void => undefined,
  debug: (): void => undefined,
  warn: (message: unknown): void => console.warn('[shiba:update]', message),
  error: (message: unknown): void => console.warn('[shiba:update]', message),
};

function readPackageType(): string | null {
  try {
    return readFileSync(path.join(process.resourcesPath, 'package-type'), 'utf8').trim() || null;
  } catch {
    return null;
  }
}

export class Updates {
  readonly mode: UpdateMode;
  private settings: UpdateSettings;
  private readonly settingsFile: string;
  private latest: UpdateInfo | null = null;
  /** 值得补给刷新后的界面的状态：有新版本、下载好了 */
  private pending: DesktopUpdateStatus | null = null;
  /** 这一轮是用户手动点的：结果都要告诉用户，下载完、出错为止 */
  private manual = false;
  private timers: NodeJS.Timeout[] = [];
  private readonly testFeed: string | null;
  /** 正在下载（出错时按"下载到一半"报） */
  private downloading = false;

  constructor(private readonly host: UpdateHost) {
    const env = process.env;
    this.testFeed = !app.isPackaged && env.SHIBA_UPDATE_FEED ? env.SHIBA_UPDATE_FEED : null;
    const testMode = env.SHIBA_UPDATE_MODE;
    this.mode = updateMode({
      platform: process.platform,
      packaged: app.isPackaged,
      testFeed: this.testFeed !== null,
      testMode: testMode === 'install' || testMode === 'download' ? testMode : null,
      disabled: !!env.SHIBA_NO_UPDATES,
      windowsInstalled: process.platform === 'win32' && existsSync(windowsUninstaller(process.execPath)),
      appImage: !!env.APPIMAGE,
      packageType: process.platform === 'linux' ? readPackageType() : null,
    });
    this.settingsFile = path.join(app.getPath('userData'), SETTINGS_FILE);
    this.settings = parseUpdateSettings(this.readSettings());
    if (this.mode !== 'off') this.setup();
  }

  private readSettings(): unknown {
    try {
      return JSON.parse(readFileSync(this.settingsFile, 'utf8'));
    } catch {
      return null;
    }
  }

  private setup(): void {
    autoUpdater.logger = logger;
    autoUpdater.allowPrerelease = this.settings.prerelease;
    // 查到以后先看是不是跳过的版本，再自己开始下载（见 update-available）
    autoUpdater.autoDownload = false;
    // 测试时下载的是假的安装程序，退出时不能真的去装
    autoUpdater.autoInstallOnAppQuit = this.mode === 'install' && !this.testFeed;
    if (this.testFeed) {
      // 冒烟测试（scripts/smoke.mjs）：从本地的假服务器取更新信息，不连 GitHub
      const config = path.join(app.getPath('userData'), 'test-app-update.yml');
      writeFileSync(
        config,
        `provider: generic\nurl: ${JSON.stringify(this.testFeed)}\nupdaterCacheDirName: shibadesign-updater-test\n`,
      );
      autoUpdater.forceDevUpdateConfig = true;
      autoUpdater.updateConfigPath = config;
      autoUpdater.disableDifferentialDownload = true;
    }

    autoUpdater.on('checking-for-update', () => {
      if (this.manual) this.host.send({ manual: true, state: 'checking' });
    });
    autoUpdater.on('update-not-available', () => {
      this.host.send({ manual: this.manual, state: 'none', version: app.getVersion() });
      this.manual = false;
    });
    autoUpdater.on('update-available', (info: UpdateInfo) => {
      this.latest = info;
      // 跳过的版本：自动检查时当作没有新版本（不提示、不下载）
      if (!this.manual && info.version === this.settings.skipVersion) {
        this.host.send({ manual: false, state: 'none', version: app.getVersion() });
        return;
      }
      const mode = this.mode === 'install' ? 'install' : 'download';
      const notes = releaseNotesText(info.releaseNotes);
      const status: DesktopUpdateStatus = {
        manual: this.manual,
        state: 'available',
        version: info.version,
        mode,
        ...(notes ? { notes } : {}),
      };
      if (mode === 'download') {
        this.pending = status;
        this.manual = false;
      } else {
        this.downloading = true;
        autoUpdater.downloadUpdate().catch(() => {
          // 错误由 'error' 事件报
        });
      }
      this.host.send(status);
    });
    autoUpdater.on('download-progress', (progress: { percent: number }) => {
      if (!this.latest) return;
      this.host.send({
        manual: this.manual,
        state: 'downloading',
        version: this.latest.version,
        percent: Math.floor(progress.percent),
      });
    });
    autoUpdater.on('update-downloaded', (info: UpdateInfo) => {
      this.downloading = false;
      const notes = releaseNotesText(info.releaseNotes);
      this.pending = { manual: false, state: 'ready', version: info.version, ...(notes ? { notes } : {}) };
      this.host.send({ ...this.pending, manual: this.manual });
      this.manual = false;
    });
    autoUpdater.on('error', () => {
      // 没联网、GitHub 暂时连不上：自动检查时不打扰，手动点的才提示；下载到一半出的错都说一声
      const during = this.downloading ? ({ during: 'download' } as const) : {};
      this.downloading = false;
      this.host.send({ manual: this.manual, state: 'error', ...during });
      this.manual = false;
    });
  }

  /** 开始按时检查（界面加载好以后调一次） */
  start(): void {
    if (this.mode === 'off' || this.testFeed || this.timers.length > 0) return;
    this.timers.push(setTimeout(() => this.check(false), FIRST_CHECK_DELAY));
    this.timers.push(setInterval(() => this.check(false), CHECK_INTERVAL));
  }

  check(manual: boolean): void {
    if (this.mode === 'off') {
      if (manual) this.host.send({ manual: true, state: 'unsupported' });
      return;
    }
    if (!manual && !this.settings.autoCheck) return;
    // 已经下载好了：不用再查，再提示一次
    if (this.pending?.state === 'ready') {
      if (manual) this.host.send({ ...this.pending, manual: true });
      return;
    }
    this.manual = this.manual || manual;
    autoUpdater.checkForUpdates().then(
      (result) => {
        // 更新器自己觉得这一份不该更新（比如 AppImage 没从 AppImage 启动）：手动点的告诉用户
        if (result === null && this.manual) {
          this.host.send({ manual: true, state: 'unsupported' });
          this.manual = false;
        }
      },
      () => {
        // 错误已经由 'error' 事件报过了
      },
    );
  }

  state(): DesktopUpdateState {
    return {
      autoCheck: this.settings.autoCheck,
      supported: this.mode !== 'off',
      pending: this.pending,
      prerelease: this.settings.prerelease,
    };
  }

  private saveSettings(): void {
    try {
      writeFileSync(this.settingsFile, JSON.stringify(this.settings));
    } catch (error) {
      console.warn('[shiba] 设置没存上', error);
    }
  }

  setAutoCheck(on: boolean): void {
    this.settings = { ...this.settings, autoCheck: on };
    this.saveSettings();
  }

  /** 也接收测试版：下一次检查起生效 */
  setPrerelease(on: boolean): void {
    this.settings = { ...this.settings, prerelease: on };
    if (this.mode !== 'off') autoUpdater.allowPrerelease = on;
    this.saveSettings();
  }

  /**
   * 跳过这个版本：记下来，以后自动检查查到它时不提示、不下载。已经下载好了的，这次退出时也不装
   * （下次启动查到它是跳过的，不再下载）
   */
  skip(version: string): void {
    if (!isVersion(version)) return;
    this.settings = { ...this.settings, skipVersion: version };
    this.saveSettings();
    if (this.pending && 'version' in this.pending && this.pending.version === version) {
      if (this.pending.state === 'ready' && this.mode === 'install') autoUpdater.autoInstallOnAppQuit = false;
      this.pending = null;
    }
  }

  /** 自己装不了的：在浏览器里打开这个系统、这种芯片的安装包 */
  openDownload(): void {
    if (!this.latest) return;
    this.host.openExternal(manualDownloadUrl(this.latest.version, this.latest.files, process.platform, process.arch));
  }

  /** 下载好了，可以装 */
  get readyToInstall(): boolean {
    return this.mode === 'install' && this.pending?.state === 'ready';
  }

  /**
   * 装上下载好的新版本并重新打开。不弹安装程序的界面（静默安装），装完自己打开新版本。
   * 调之前要先把窗口关好（没保存的修改问过了、草稿写完了），见 main.ts 的关窗口
   */
  quitAndInstall(): void {
    for (const timer of this.timers) clearTimeout(timer);
    autoUpdater.quitAndInstall(true, true);
  }
}
