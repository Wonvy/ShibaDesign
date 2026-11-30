import path from 'node:path';

/**
 * 自动更新的几条规则：这一份能不能自己装更新、手动下载时给哪个地址、设置怎么读。
 * 真正去 GitHub 查、下载、安装的是 electron-updater（updates.ts）；这个文件不依赖 Electron，在 Node 里单测。
 */

export const REPOSITORY = 'Wonvy/ShibaDesign';
export const RELEASES_URL = `https://github.com/${REPOSITORY}/releases`;

/** 打开应用以后多久第一次检查（不和打开时加载渲染引擎抢网速） */
export const FIRST_CHECK_DELAY = 15_000;
/** 之后每隔多久检查一次（应用一直开着的时候） */
export const CHECK_INTERVAL = 6 * 60 * 60 * 1000;

/**
 * - install：在后台下载，下好了提示"重启就是新版本"，不重启的话下次退出时装上
 * - download：只提示有新版本，点"下载"打开浏览器下载安装包（自己装不了的：macOS 没有正式签名，系统不让替换；
 *   Windows 的免安装版没有安装程序可以换）
 * - off：不检查（没打包的开发版、用环境变量关掉了）
 */
export type UpdateMode = 'install' | 'download' | 'off';

export interface UpdateEnvironment {
  platform: NodeJS.Platform;
  /** 打包好的应用（开发时用 electron . 跑的不算） */
  packaged: boolean;
  /** 测试用的更新地址（冒烟测试里起一个本地的服务器），只在没打包时认 */
  testFeed: boolean;
  /** 测试时指定一种做法，只在用测试地址时认 */
  testMode: UpdateMode | null;
  /** 环境变量 SHIBA_NO_UPDATES 设了：不检查（发布流程里启动打好的包时用，免得去连 GitHub） */
  disabled: boolean;
  /** Windows：程序旁边有卸载程序，是安装程序装的（不是免安装的压缩包） */
  windowsInstalled: boolean;
  /** Linux：从 AppImage 启动的（环境变量 APPIMAGE） */
  appImage: boolean;
  /** Linux：安装包写在 resources/package-type 里的格式（deb 装的是 "deb"），没有时是 null */
  packageType: string | null;
}

export function updateMode(env: UpdateEnvironment): UpdateMode {
  if (env.disabled) return 'off';
  if (!env.packaged) return env.testFeed ? (env.testMode ?? 'download') : 'off';
  switch (env.platform) {
    case 'win32':
      return env.windowsInstalled ? 'install' : 'download';
    case 'linux':
      return env.appImage || env.packageType === 'deb' ? 'install' : 'download';
    default:
      return 'download';
  }
}

/** Windows 上安装程序放在程序旁边的卸载程序（electron-builder 的 NSIS 模板里的 UNINSTALL_FILENAME） */
export function windowsUninstaller(executable: string, productName = 'ShibaDesign'): string {
  return path.win32.join(path.win32.dirname(executable), `Uninstall ${productName}.exe`);
}

function safeName(name: string): boolean {
  return /^[\w.-]+$/.test(name) && !name.startsWith('.');
}

/**
 * 自己装不了更新时，"下载"按钮打开的地址：这个系统、这种芯片的安装包，找不到时是这个版本的发布页。
 * files 是更新信息（latest*.yml）里列的文件；Windows 的免安装压缩包不在里面，按我们的命名规则拼（electron-builder.yml 的 artifactName）
 */
export function manualDownloadUrl(
  version: string,
  files: readonly { url: string }[],
  platform: NodeJS.Platform,
  arch: string,
): string {
  const tag = `v${version}`;
  const page = `${RELEASES_URL}/tag/${encodeURIComponent(tag)}`;
  if (!/^\d+\.\d+\.\d+([-+][\w.-]+)?$/.test(version)) return RELEASES_URL;
  const names = files.map((file) => path.posix.basename(file.url)).filter(safeName);
  let wanted: string | undefined;
  if (platform === 'darwin') {
    wanted =
      names.find((name) => name === `ShibaDesign-mac-${arch}.dmg`) ??
      names.find((name) => name.endsWith('.dmg') && name.includes(arch)) ??
      // Apple 芯片的 Mac 也能跑 Intel 的版本（Rosetta），反过来不行
      (arch === 'arm64' ? names.find((name) => name.endsWith('.dmg')) : undefined);
  } else if (platform === 'win32') {
    wanted = arch === 'x64' ? 'ShibaDesign-win-x64.zip' : undefined;
  }
  return wanted ? `${RELEASES_URL}/download/${encodeURIComponent(tag)}/${wanted}` : page;
}

export interface UpdateSettings {
  /** 打开应用时、开着的时候每隔几个小时自动检查 */
  autoCheck: boolean;
  /** 也接收测试版（GitHub 上标成预发布的 Release） */
  prerelease: boolean;
  /** 用户说跳过的版本：自动检查查到它时不提示、不下载；省略是没有 */
  skipVersion?: string;
}

export const DEFAULT_UPDATE_SETTINGS: UpdateSettings = { autoCheck: true, prerelease: false };

/** 像版本号的字（1.2.3、1.2.3-beta.1） */
export function isVersion(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 64 && /^\d+\.\d+\.\d+([-+][\w.-]+)?$/.test(value);
}

/** 存在用户数据目录的设置，按不可信输入读：读不懂的用默认值 */
export function parseUpdateSettings(data: unknown): UpdateSettings {
  if (!data || typeof data !== 'object') return { ...DEFAULT_UPDATE_SETTINGS };
  const { autoCheck, prerelease, skipVersion } = data as Record<string, unknown>;
  return {
    autoCheck: typeof autoCheck === 'boolean' ? autoCheck : DEFAULT_UPDATE_SETTINGS.autoCheck,
    prerelease: typeof prerelease === 'boolean' ? prerelease : DEFAULT_UPDATE_SETTINGS.prerelease,
    ...(isVersion(skipVersion) ? { skipVersion } : {}),
  };
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/**
 * 发布说明（electron-updater 给的 releaseNotes：GitHub 上是 HTML，也可能是几个版本的列表）→ 提示里显示的几行纯文字：
 * 去掉标签、换回实体、去掉空行和 Markdown 的标题符号，取头 3 行，最多 240 个字。没有说明时 null。
 * 内容来自网上，只当纯文字显示（界面不当 HTML 解析）
 */
export function releaseNotesText(notes: unknown): string | null {
  let raw = '';
  if (typeof notes === 'string') raw = notes;
  else if (Array.isArray(notes)) {
    const first = notes[0] as { note?: unknown } | undefined;
    raw = typeof first?.note === 'string' ? first.note : '';
  }
  if (!raw) return null;
  const text = raw
    .slice(0, 100_000)
    .replace(/<\s*(br|\/p|\/li|\/h\d|\/div)\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&(#\d+|#x[0-9a-f]+|\w+);/gi, (whole, body: string) => {
      if (body[0] === '#') {
        const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
      }
      return ENTITIES[body.toLowerCase()] ?? whole;
    });
  const lines = text
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/^\s*(#+|[-*•])\s*/, '')
        .replace(/\s+/g, ' ')
        .trim(),
    )
    .filter((line) => line.length > 0)
    .slice(0, 3);
  if (lines.length === 0) return null;
  const joined = lines.join('\n');
  return joined.length > 240 ? `${joined.slice(0, 239)}…` : joined;
}
