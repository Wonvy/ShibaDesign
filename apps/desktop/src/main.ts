import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  nativeTheme,
  screen,
  session,
  shell,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
} from 'electron';
import {
  DESKTOP_CHANNELS as CHANNELS,
  DESKTOP_STRING_KEYS,
  type DesktopClipboardImage,
  type DesktopCloseMode,
  type DesktopCloseRequest,
  type DesktopDocumentFontsResult,
  type DesktopDocumentState,
  type DesktopExternalFontRequest,
  type DesktopExternalFontResult,
  type DesktopFile,
  type DesktopLogEntry,
  type DesktopMenuCommand,
  type DesktopStrings,
  type DesktopUpdateState,
  type DesktopUpdateStatus,
  type DesktopUnsavedChoice,
  type DesktopWindowState,
} from '../../web/src/desktop/bridge';
import { APP_URL, isAppUrl } from './assets';
import {
  MAX_CLIPBOARD_IMAGE_BYTES,
  parseFileUrlPath,
  parseWindowsFileNameW,
  readClipboardImageWithRetry,
} from './clipboard-image';
import { FileTokens, LINK_TOKEN_LIMIT } from './file-tokens';
import {
  FONT_BRIDGE_FILE,
  startFontBridge,
  type ExternalDocumentFontsReply,
  type ExternalFontApplyPayload,
  type ExternalFontApplyReply,
  type FontBridgeServer,
} from './font-bridge';
import { AppLogger, isLogLevel } from './logger';
import { applyMenu } from './menu';
import {
  filesFromArgv,
  isFontFile,
  isLinkable,
  isOpenable,
  isWritable,
  LINKABLE_EXTENSIONS,
  OPENABLE_EXTENSIONS,
  saveFiltersFor,
} from './open-files';
import { registerAppScheme, serveApp } from './serve';
import { ensureThumbnailHandler, notifyArguments } from './thumbnail-handler';
import { windowsUninstaller } from './update-policy';
import { Updates } from './updates';
import { MIN_SIZE, parseWindowState, restoreWindow } from './window-bounds';
import { cascade, MAX_WINDOWS, nextWindowId, openTarget, parseWindowList, windowUrl } from './windows';

/**
 * 桌面版的主进程。界面就是 apps/web 构建出来的那一份，原样放在一个窗口里，通过 app:// 协议加载（serve.ts）。
 * 主进程只补浏览器给不了的几样：
 * - 打开、保存文档：系统交给我们打开的文件（双击 .shiba、拖到图标上、命令行），以及用系统的对话框选的文件，
 *   都发一个令牌给界面，界面按令牌读、写（file-tokens.ts）。这样关窗口时选"保存"能直接弹存储对话框
 *   （浏览器的保存框要在用户点的那一下里才能弹）、标题栏和系统的"最近使用"知道是哪个文件。
 *   导出图片、PDF 这些还是用 Chromium 自带的文件系统访问接口，和在 Chrome 里一样
 * - 关窗口、退出之前，有没保存的修改时问一下
 * - 窗口标题、记住窗口位置、macOS 的系统菜单（menu.ts）
 * - 多窗口（#214）：每个窗口一份文档、一份草稿（按窗口的编号分开，见 windows.ts），"新建窗口"开一个空的；
 *   退出时开着的窗口下次照样开，平时关掉一个（还有别的开着）时它的草稿扔掉
 * - 只开一个实例：再启动一次（比如又双击了一个文件）时把文件交给已经开着的那个
 * - 自动更新（updates.ts）：查到新版本、下载好了告诉界面，用户点"重启"时走一遍关窗口（问保存）再装
 * - Windows 资源管理器里 .shiba 文件显示封面的缩略图：启动后登记缩略图处理程序（thumbnail-handler.ts）
 *
 * 界面跑在沙箱里，没有 Node；它发来的每条消息都先检查是不是哪个文档窗口里我们自己的页面发的、参数对不对。
 */

const APP_NAME = 'ShibaDesign';
const here = path.dirname(fileURLToPath(import.meta.url));
/** 开发时（没打包、带 --dev）界面从开发服务器加载，改了界面的代码马上能看到 */
const dev = !app.isPackaged && process.argv.includes('--dev');
const devUrl = dev ? (process.env.SHIBA_DESKTOP_URL ?? 'http://localhost:5178/') : null;
const devOrigin = devUrl ? new URL(devUrl).origin : null;
/** 界面文件所在的文件夹：打包以后在安装包的 resources/web，没打包时直接用 apps/web/dist */
const webRoot = app.isPackaged ? path.join(process.resourcesPath, 'web') : path.resolve(here, '../../web/dist');

/** 界面的页面可以用的浏览器权限；别的一律不给 */
const ALLOWED_PERMISSIONS = new Set<string>([
  'clipboard-read',
  'clipboard-sanitized-write',
  'fileSystem',
  'fullscreen',
  'window-management',
  'persistent-storage',
  // 录音（声音面板）：只给麦克风，下面另外挡掉摄像头
  'media',
  // 本机字体（Local Font Access）：字体菜单里列出系统装的字体，打开的文件里写着它们时直接用
  'local-fonts',
]);

/** 关窗口时等界面把草稿写完，最多等多久（毫秒）。文档很大时写一次草稿要一两秒 */
const CLOSE_TIMEOUT = 5000;

/** 关窗口走到哪一步了：idle 没在关；asking 正在问要不要保存；waiting 等界面存好或者把草稿写完；allowed 可以真的关了 */
type CloseStep = 'idle' | 'asking' | 'waiting' | 'allowed';

/**
 * 一个文档窗口（#214 起可以开好几个）：每个窗口自己的界面、草稿（按编号分开）、文档的状态、关窗口走到哪一步、
 * 还没交给它的文件，和它弹出去的窗口（演讲者视图、拖出去的面板）
 */
interface Slot {
  /** 窗口的编号：界面按它分开存草稿（见 windows.ts） */
  id: number;
  window: BrowserWindow;
  /** 界面取过待打开的文件了，之后再来的直接发过去 */
  ready: boolean;
  /** 还没交给界面的文件（路径）：界面还没加载好的时候攒着 */
  pending: string[];
  documentState: DesktopDocumentState | null;
  closeStep: CloseStep;
  closeTimer: NodeJS.Timeout | null;
  /** 它弹出去的窗口：它关了跟着关（内容是它写进去的，留着也是空的） */
  children: Set<BrowserWindow>;
}

/** 文档窗口，按 webContents 的 id */
const slots = new Map<number, Slot>();
/** 最近在前面的文档窗口（菜单的命令、系统交来的文件发给它） */
let lastFocused: Slot | null = null;
let strings: DesktopStrings | null = null;
let tokens = new FileTokens();
/** 链接的图片的令牌（和打开的文件分开记，见 pickLinkedImages） */
let linkTokens = new FileTokens(LINK_TOKEN_LIMIT);
/** 外部字体管理器传入的字体文件的只读令牌（仅当前会话有效，不落盘） */
const fontTokens = new FileTokens(64);
let fontBridge: FontBridgeServer | null = null;
const EXTERNAL_FONT_TIMEOUT = 8000;
const MAX_EXTERNAL_FONT_BYTES = 64 * 1024 * 1024;
const pendingFontApplies = new Map<string, (result: ExternalFontApplyReply) => void>();
const pendingDocFontQueries = new Map<string, (result: ExternalDocumentFontsReply) => void>();
let updates: Updates | null = null;
/** 正在退出（⌘Q、装更新）：窗口一个个关，关完了退出；这时不改 windows.json，下次照样开这几个窗口 */
let quitting = false;
/** 这次退出是为了装更新：窗口都关好以后装上新版本、重新打开 */
let installAfterClose = false;
/** 启动时还没建窗口之前系统交来的文件：交给第一个窗口 */
let startupFiles: string[] = [];

// ───────────── 存在用户数据目录里的几个小文件 ─────────────

function dataFile(name: string): string {
  return path.join(app.getPath('userData'), name);
}

function readJson(name: string): unknown {
  try {
    return JSON.parse(readFileSync(dataFile(name), 'utf8'));
  } catch {
    // 第一次打开还没有、被改坏了：当作没有
    return null;
  }
}

function writeJson(name: string, value: unknown): void {
  try {
    writeFileSync(dataFile(name), JSON.stringify(value));
  } catch (error) {
    console.warn(`[shiba] ${name} 没存上`, error);
  }
}

/** 启动后过一会儿再登记缩略图处理程序：不和开窗口、加载界面抢 */
const THUMBNAIL_HANDLER_DELAY = 5000;

/**
 * Windows 资源管理器里 .shiba 文件显示封面的缩略图：把缩略图处理程序登记到当前用户名下（thumbnail-handler.ts）。
 * 只在安装程序装的那一份里做（旁边有卸载程序）：免安装的压缩包没登记 .shiba，卸载时也没人去删登记
 */
function registerThumbnailHandler(): void {
  if (process.platform !== 'win32' || !app.isPackaged || !existsSync(windowsUninstaller(process.execPath))) return;
  const local = process.env.LOCALAPPDATA;
  if (!local) return;
  const system32 = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
  // 写全路径：不按 PATH 找，免得跑到别人放的同名程序
  const run = (file: string, args: readonly string[]): Promise<string> =>
    new Promise((resolve, reject) => {
      execFile(file, args, { windowsHide: true, timeout: 20_000 }, (error, stdout) =>
        error ? reject(error) : resolve(stdout),
      );
    });
  ensureThumbnailHandler({
    source: path.join(process.resourcesPath, 'thumbnail', 'ShibaThumbnail.dll'),
    folder: path.join(local, APP_NAME, 'thumbnail'),
    reg: (args) => run(path.join(system32, 'reg.exe'), args),
    notify: async (dll) => {
      await run(path.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), notifyArguments(dll));
    },
  }).then(
    (result) => {
      if (result === 'registered') console.info('[shiba] 登记了 .shiba 的缩略图处理程序');
    },
    (error: unknown) => console.warn('[shiba] .shiba 的缩略图处理程序没登记上', error),
  );
}

const TOKENS_FILE = 'opened-files.json';
const LINKS_FILE = 'linked-images.json';
const WINDOW_FILE = 'window-state.json';
/** 开着的文档窗口的编号（退出时开着的那几个，下次打开时照样开） */
const WINDOWS_FILE = 'windows.json';

let appLogger: AppLogger | null = null;
function getLogger(): AppLogger {
  appLogger ??= new AppLogger(path.join(app.getPath('userData'), 'logs'));
  return appLogger;
}

/** 根 tsconfig 含 DOM 库，全局 Clipboard 会遮蔽 Electron 的 clipboard 类型，这里显式声明用到的主进程方法 */
interface ElectronClipboardApi {
  availableFormats(): string[];
  readBuffer(format: string): Buffer;
  readImage(): { isEmpty(): boolean; toPNG(): Buffer };
}
const electronClipboard = clipboard as unknown as ElectronClipboardApi;

/** 读剪贴板里附带的本地文件路径（Windows FileNameW / macOS public.file-url / Linux text/uri-list） */
function readClipboardFilePath(): string | null {
  try {
    if (process.platform === 'win32') {
      const buf = electronClipboard.readBuffer('FileNameW');
      const parsed = parseWindowsFileNameW(buf);
      if (parsed) return parsed;
    }
    for (const fmt of ['public.file-url', 'text/uri-list']) {
      const buf = electronClipboard.readBuffer(fmt);
      const parsed = parseFileUrlPath(buf);
      if (parsed) return parsed;
    }
  } catch {
    // 某些平台/格式读不出：忽略
  }
  return null;
}

async function readDesktopClipboardImage(): Promise<DesktopClipboardImage | null> {
  const logger = getLogger();
  return readClipboardImageWithRetry({
    availableFormats: () => {
      try {
        return electronClipboard.availableFormats();
      } catch {
        return [];
      }
    },
    readNativePng: () => {
      try {
        const img = electronClipboard.readImage();
        if (img.isEmpty()) return null;
        const png = img.toPNG();
        return png.byteLength > 0 ? new Uint8Array(png.buffer, png.byteOffset, png.byteLength) : null;
      } catch (error) {
        logger.warn('clipboard', 'clipboard.readImage threw', error);
        return null;
      }
    },
    readClipboardFilePath,
    readFileBytes: async (filePath) => {
      try {
        const info = await stat(filePath);
        if (!info.isFile() || info.size <= 0 || info.size > MAX_CLIPBOARD_IMAGE_BYTES) return null;
        const buf = await readFile(filePath);
        return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      } catch (error) {
        logger.warn('clipboard', 'read clipboard filePath failed', { filePath, error: String(error) });
        return null;
      }
    },
    log: (level, message, detail) => {
      if (level === 'warn') logger.warn('clipboard', message, detail);
      else logger.info('clipboard', message, detail);
    },
  });
}

function rememberWindows(): void {
  if (quitting) return;
  writeJson(
    WINDOWS_FILE,
    [...slots.values()].map((slot) => slot.id),
  );
}

// ───────────── 打开和保存的文件 ─────────────

/** 文件对话框里的类型。名字是格式的名字，不用翻译 */
const OPEN_FILTERS = [{ name: 'ShibaDesign / PDF / AI / PPTX / PSD / SVG', extensions: OPENABLE_EXTENSIONS.map(bare) }];

function bare(extension: string): string {
  return extension.replace(/^\./, '');
}

/** 给一个路径发令牌，交给界面的就是这个（界面拿不到路径） */
function describe(file: string): DesktopFile {
  const token = tokens.issue(file);
  writeJson(TOKENS_FILE, tokens.toJSON());
  return { token, name: path.basename(file) };
}

/** 系统自己的"最近使用的文稿"（macOS 程序坞图标的菜单、Windows 的跳转列表） */
function rememberInSystem(file: string): void {
  app.addRecentDocument(file);
}

async function pickOpenFile(window: BrowserWindow): Promise<DesktopFile | null> {
  const { canceled, filePaths } = await dialog.showOpenDialog(window, {
    properties: ['openFile'],
    filters: OPEN_FILTERS,
  });
  const file = filePaths[0];
  if (canceled || !file || !isOpenable(file)) return null;
  rememberInSystem(file);
  return describe(file);
}

/** 链接的图片的文件类型。名字是格式的名字，不用翻译 */
const LINK_FILTERS = [{ name: 'PNG / JPEG / WebP / GIF / BMP / AVIF', extensions: LINKABLE_EXTENSIONS.map(bare) }];
/** 一次最多链接这么多张 */
const MAX_LINKED_PICK = 50;

/**
 * "置入链接的图片"、重新链接：用户在系统的对话框里选图片，给每张发一个链接用的令牌（记在 linked-images.json），
 * 界面按令牌读原图（serve.ts 的 /.link/）。界面拿不到路径；只有用户选过的图片才有令牌
 */
async function pickLinkedImages(window: BrowserWindow, multiple: boolean): Promise<DesktopFile[]> {
  const { canceled, filePaths } = await dialog.showOpenDialog(window, {
    properties: multiple ? ['openFile', 'multiSelections'] : ['openFile'],
    filters: LINK_FILTERS,
  });
  if (canceled) return [];
  const files = filePaths.filter(isLinkable).slice(0, multiple ? MAX_LINKED_PICK : 1);
  const picked = files.map((file) => ({ token: linkTokens.issue(file), name: path.basename(file) }));
  if (picked.length > 0) writeJson(LINKS_FILE, linkTokens.toJSON());
  return picked;
}

async function pickSaveFile(window: BrowserWindow, suggested: unknown): Promise<DesktopFile | null> {
  // 界面给的建议文件名只当文件名用：去掉路径、截短
  const name = typeof suggested === 'string' ? path.basename(suggested).slice(0, 200) : '';
  const filters = saveFiltersFor(name).map((f) => ({ name: f.name, extensions: [...f.extensions] }));
  const { canceled, filePath } = await dialog.showSaveDialog(window, {
    ...(name ? { defaultPath: name } : {}),
    filters,
  });
  if (canceled || !filePath) return null;
  // 有的系统（Linux）不替用户补扩展名，按当前默认格式补齐
  const fallbackExt = `.${filters[0]!.extensions[0]!}`;
  return describe(isWritable(filePath) ? filePath : `${filePath}${fallbackExt}`);
}

/** 现在在前面的文档窗口（没有聚焦的窗口时是最近在前面的那个） */
function currentSlot(): Slot | null {
  const focused = BrowserWindow.getFocusedWindow();
  for (const slot of slots.values()) if (slot.window === focused) return slot;
  if (lastFocused && slots.has(lastFocused.window.webContents.id)) return lastFocused;
  return [...slots.values()].at(-1) ?? null;
}

function focusSlot(slot: Slot | null): void {
  if (!slot) return;
  const { window } = slot;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

/**
 * 系统交来的文件（双击、拖到图标上、再启动一次带着路径）：前面的窗口没有没保存的修改就在它里面打开，
 * 有的话开一个新窗口（windows.ts 的 openTarget）
 */
function openFiles(files: readonly string[]): void {
  for (const file of files) {
    if (!isOpenable(file)) continue;
    rememberInSystem(file);
    if (!app.isReady() || slots.size === 0) {
      startupFiles.push(file);
      continue;
    }
    const slot = currentSlot();
    if (slot && openTarget(slot.documentState ? { dirty: slot.documentState.dirty } : null) === 'focused') {
      if (slot.ready) slot.window.webContents.send(CHANNELS.openFile, describe(file));
      else slot.pending.push(file);
      focusSlot(slot);
    } else {
      focusSlot(createWindow(nextWindowId(openIds()), [file]));
    }
  }
}

function openIds(): number[] {
  return [...slots.values()].map((slot) => slot.id);
}

// ───────────── 界面发来的消息 ─────────────

/** 是哪个文档窗口里我们自己的页面（最外层那一帧）发的；不是的话 null */
function slotOf(event: IpcMainEvent | IpcMainInvokeEvent): Slot | null {
  const slot = slots.get(event.sender.id);
  const frame = event.senderFrame;
  if (!slot || slot.window.isDestroyed() || frame === null || frame.parent !== null) return null;
  return isAppUrl(frame.url, devOrigin) ? slot : null;
}

function parseStrings(value: unknown): DesktopStrings | null {
  if (!value || typeof value !== 'object') return null;
  const out: Record<string, string> = {};
  for (const key of DESKTOP_STRING_KEYS) {
    const text = (value as Record<string, unknown>)[key];
    if (typeof text !== 'string' || text.length === 0 || text.length > 400) return null;
    out[key] = text;
  }
  return out as unknown as DesktopStrings;
}

function parseDocumentState(value: unknown): DesktopDocumentState | null {
  if (!value || typeof value !== 'object') return null;
  const { name, dirty, token } = value as Record<string, unknown>;
  if (typeof name !== 'string' || name.length > 400 || typeof dirty !== 'boolean') return null;
  if (token !== null && typeof token !== 'string') return null;
  return { name, dirty, token };
}

function applyDocumentState(slot: Slot): void {
  if (!slot.documentState || slot.window.isDestroyed()) return;
  const { name, dirty, token } = slot.documentState;
  const mac = process.platform === 'darwin';
  // macOS 用关闭按钮里的小圆点表示有没保存的修改，别的系统写在标题前面
  slot.window.setTitle(`${dirty && !mac ? '● ' : ''}${name || APP_NAME} — ${APP_NAME}`);
  if (mac) {
    slot.window.setDocumentEdited(dirty);
    slot.window.setRepresentedFilename((token && tokens.pathOf(token, null)) || '');
  }
}

function windowStateOf(window: BrowserWindow): DesktopWindowState {
  return { maximized: window.isMaximized(), fullScreen: window.isFullScreen() };
}

function sendWindowState(slot: Slot): void {
  if (!slot.window.isDestroyed()) slot.window.webContents.send(CHANNELS.windowState, windowStateOf(slot.window));
}

/** 写回文件：先写到旁边的临时文件再改名，写到一半断电、崩溃时原文件还是好的；旁边建不了文件时直接写 */
async function writeBack(file: string, bytes: Uint8Array): Promise<void> {
  const temp = `${file}.${process.pid}.tmp`;
  try {
    await writeFile(temp, bytes);
    await rename(temp, file);
  } catch {
    await unlink(temp).catch(() => undefined);
    await writeFile(file, bytes);
  }
}

function registerIpc(): void {
  ipcMain.handle(CHANNELS.takePendingFiles, (event): DesktopFile[] => {
    const slot = slotOf(event);
    if (!slot) return [];
    slot.ready = true;
    // 界面能接消息了，开始按时检查更新（只开始一次）
    updates?.start();
    const files = slot.pending.map(describe);
    slot.pending = [];
    return files;
  });

  ipcMain.handle(CHANNELS.pickOpenFile, (event): Promise<DesktopFile | null> | null => {
    const slot = slotOf(event);
    return slot ? pickOpenFile(slot.window) : null;
  });

  ipcMain.handle(CHANNELS.pickLinkedImages, (event, multiple: unknown): Promise<DesktopFile[]> | DesktopFile[] => {
    const slot = slotOf(event);
    return slot ? pickLinkedImages(slot.window, multiple === true) : [];
  });

  ipcMain.handle(CHANNELS.pickSaveFile, (event, suggested: unknown): Promise<DesktopFile | null> | null => {
    const slot = slotOf(event);
    return slot ? pickSaveFile(slot.window, suggested) : null;
  });

  ipcMain.handle(CHANNELS.writeFile, async (event, token: unknown, bytes: unknown): Promise<void> => {
    if (!slotOf(event)) throw new Error('forbidden');
    const file = typeof token === 'string' ? tokens.pathOf(token) : null;
    // 只有发过令牌且属于可保存文档格式（.shiba / .ai / .pdf / .svg / .psd / .pptx）的文件能写
    if (!file || !isWritable(file) || !(bytes instanceof Uint8Array)) throw new Error('forbidden');
    await writeBack(file, bytes);
    writeJson(TOKENS_FILE, tokens.toJSON());
    rememberInSystem(file);
  });

  ipcMain.on(CHANNELS.setStrings, (event, value: unknown) => {
    if (!slotOf(event)) return;
    const parsed = parseStrings(value);
    if (!parsed) return;
    strings = parsed;
    applyMenu(strings, menuActions, dev);
  });

  ipcMain.on(CHANNELS.setDocumentState, (event, value: unknown) => {
    const slot = slotOf(event);
    if (!slot) return;
    const parsed = parseDocumentState(value);
    if (!parsed) return;
    slot.documentState = parsed;
    applyDocumentState(slot);
  });

  ipcMain.on(CHANNELS.confirmClose, (event) => {
    const slot = slotOf(event);
    if (slot?.closeStep === 'waiting') finishClose(slot);
  });

  ipcMain.on(CHANNELS.cancelClose, (event) => {
    const slot = slotOf(event);
    if (slot?.closeStep === 'waiting') cancelClose(slot);
  });

  ipcMain.on(CHANNELS.newWindow, (event) => {
    if (slotOf(event)) newWindow();
  });

  ipcMain.on(CHANNELS.windowMinimize, (event) => {
    slotOf(event)?.window.minimize();
  });
  ipcMain.on(CHANNELS.windowToggleMaximize, (event) => {
    const slot = slotOf(event);
    if (!slot) return;
    if (slot.window.isMaximized()) slot.window.unmaximize();
    else slot.window.maximize();
  });
  ipcMain.on(CHANNELS.windowClose, (event) => {
    slotOf(event)?.window.close();
  });
  ipcMain.handle(CHANNELS.getWindowState, (event): DesktopWindowState => {
    const slot = slotOf(event);
    return slot ? windowStateOf(slot.window) : { maximized: false, fullScreen: false };
  });
  ipcMain.handle(CHANNELS.askUnsaved, async (event, message: unknown): Promise<DesktopUnsavedChoice> => {
    const slot = slotOf(event);
    if (!slot || typeof message !== 'string' || message.length === 0 || message.length > 400 || !strings) {
      return 'discard';
    }
    const { response } = await dialog.showMessageBox(slot.window, {
      type: 'question',
      message,
      detail: strings.closeDetail,
      buttons: [strings.save, strings.dontSave, strings.cancel],
      defaultId: 0,
      cancelId: 2,
      noLink: true,
    });
    return response === 0 ? 'save' : response === 1 ? 'discard' : 'cancel';
  });

  ipcMain.handle(CHANNELS.getUpdateState, (event): DesktopUpdateState => {
    const off: DesktopUpdateState = { autoCheck: false, supported: false, pending: null, prerelease: false };
    return slotOf(event) && updates ? updates.state() : off;
  });
  ipcMain.on(CHANNELS.setAutoCheckUpdates, (event, on: unknown) => {
    if (slotOf(event) && typeof on === 'boolean') updates?.setAutoCheck(on);
  });
  ipcMain.on(CHANNELS.checkForUpdates, (event) => {
    if (slotOf(event)) updates?.check(true);
  });
  ipcMain.on(CHANNELS.openUpdateDownload, (event) => {
    if (slotOf(event)) updates?.openDownload();
  });
  ipcMain.on(CHANNELS.skipUpdate, (event, version: unknown) => {
    if (slotOf(event) && typeof version === 'string') updates?.skip(version);
  });
  ipcMain.on(CHANNELS.setPrereleaseUpdates, (event, on: unknown) => {
    if (slotOf(event) && typeof on === 'boolean') updates?.setPrerelease(on);
  });
  ipcMain.on(CHANNELS.installUpdate, (event) => {
    if (!slotOf(event) || !updates?.readyToInstall || quitting) return;
    // 和退出一样：每个窗口问过保存、写完草稿再关，都关好了装上新版本
    installAfterClose = true;
    app.quit();
  });

  ipcMain.on(CHANNELS.applyExternalFontResult, (event, value: unknown) => {
    if (!slotOf(event) || !value || typeof value !== 'object') return;
    const { requestId, ok, code, appliedFamily } = value as Partial<DesktopExternalFontResult>;
    if (typeof requestId !== 'string') return;
    const resolve = pendingFontApplies.get(requestId);
    if (!resolve) return;
    pendingFontApplies.delete(requestId);
    resolve({
      ok: ok === true,
      code:
        code === 'applied' ||
        code === 'no_selection' ||
        code === 'font_not_found' ||
        code === 'invalid_font' ||
        code === 'error'
          ? code
          : 'error',
      ...(typeof appliedFamily === 'string' && appliedFamily ? { appliedFamily } : {}),
    });
  });

  ipcMain.on(CHANNELS.documentFontsResult, (event, value: unknown) => {
    if (!slotOf(event) || !value || typeof value !== 'object') return;
    const { requestId, documentName, fonts } = value as Partial<DesktopDocumentFontsResult>;
    if (typeof requestId !== 'string') return;
    const resolve = pendingDocFontQueries.get(requestId);
    if (!resolve) return;
    pendingDocFontQueries.delete(requestId);
    const safeFonts = Array.isArray(fonts)
      ? fonts
          .filter((f): f is { family: string; styles: string[] } => !!f && typeof f.family === 'string')
          .map((f) => ({
            family: f.family,
            styles: Array.isArray(f.styles) ? f.styles.filter((s): s is string => typeof s === 'string') : [],
          }))
      : [];
    resolve({
      ok: true,
      documentName: typeof documentName === 'string' ? documentName : '',
      fonts: safeFonts,
    });
  });

  ipcMain.on(CHANNELS.writeLog, (event, value: unknown) => {
    if (!slotOf(event) || !value || typeof value !== 'object') return;
    const { level, scope, message, detail } = value as Partial<DesktopLogEntry>;
    if (!isLogLevel(level) || typeof scope !== 'string' || typeof message !== 'string') return;
    getLogger().write({
      level,
      scope,
      message,
      ...(typeof detail === 'string' ? { detail } : {}),
      source: 'renderer',
    });
  });

  ipcMain.handle(CHANNELS.openLogsFolder, async (event) => {
    if (!slotOf(event)) return;
    const logger = getLogger();
    logger.info('app', 'open logs folder requested');
    await shell.openPath(logger.dir);
  });

  ipcMain.handle(CHANNELS.readClipboardImage, async (event) => {
    if (!slotOf(event)) return null;
    return readDesktopClipboardImage();
  });
}

async function applyExternalFontToFrontWindow(payload: ExternalFontApplyPayload): Promise<ExternalFontApplyReply> {
  const slot = currentSlot();
  if (!slot || !slot.ready || slot.window.isDestroyed()) return { ok: false, code: 'no_window' };
  let fileToken: string | undefined;
  let fileName: string | undefined;
  if (payload.filePath && isFontFile(payload.filePath)) {
    try {
      const info = await stat(payload.filePath);
      if (info.isFile() && info.size > 0 && info.size <= MAX_EXTERNAL_FONT_BYTES) {
        fileToken = fontTokens.issue(payload.filePath);
        fileName = path.basename(payload.filePath);
      }
    } catch {
      // 文件读不到：仍按字体名尝试匹配本机/内置字体
    }
  }
  const requestId = randomUUID();
  const request: DesktopExternalFontRequest = {
    requestId,
    familyEn: payload.familyEn,
    ...(payload.familyZh ? { familyZh: payload.familyZh } : {}),
    ...(payload.postscriptName ? { postscriptName: payload.postscriptName } : {}),
    ...(payload.displayName ? { displayName: payload.displayName } : {}),
    ...(payload.subfamily ? { subfamily: payload.subfamily } : {}),
    ...(payload.weight !== undefined ? { weight: payload.weight } : {}),
    ...(payload.italic !== undefined ? { italic: payload.italic } : {}),
    ...(fileToken ? { fileToken, fileName } : {}),
  };
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (pendingFontApplies.delete(requestId)) resolve({ ok: false, code: 'timeout' });
    }, EXTERNAL_FONT_TIMEOUT);
    pendingFontApplies.set(requestId, (result) => {
      clearTimeout(timer);
      resolve(result);
    });
    slot.window.webContents.send(CHANNELS.applyExternalFont, request);
  });
}

function queryDocumentFontsFromFrontWindow(): Promise<ExternalDocumentFontsReply> {
  const slot = currentSlot();
  if (!slot || !slot.ready || slot.window.isDestroyed()) {
    return Promise.resolve({ ok: false, documentName: '', fonts: [] });
  }
  const requestId = randomUUID();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (pendingDocFontQueries.delete(requestId)) resolve({ ok: false, documentName: '', fonts: [] });
    }, EXTERNAL_FONT_TIMEOUT);
    pendingDocFontQueries.set(requestId, (result) => {
      clearTimeout(timer);
      resolve(result);
    });
    slot.window.webContents.send(CHANNELS.documentFontsRequest, { requestId });
  });
}

/** 把更新的状态告诉界面：发给前面的那个窗口（界面还没加载好时不发，有新版本、下载好了这两种界面加载好以后会自己来取） */
function sendUpdateStatus(status: DesktopUpdateStatus): void {
  const slot = currentSlot();
  if (slot?.ready && !slot.window.isDestroyed()) slot.window.webContents.send(CHANNELS.updateStatus, status);
}

function checkForUpdatesFromMenu(): void {
  focusSlot(currentSlot());
  updates?.check(true);
}

function sendMenuCommand(command: DesktopMenuCommand): void {
  const slot = currentSlot();
  focusSlot(slot);
  slot?.window.webContents.send(CHANNELS.menuCommand, command);
}

function newWindow(): void {
  if (slots.size >= MAX_WINDOWS) return;
  const id = nextWindowId(openIds());
  focusSlot(createWindow(id));
}

/** 系统菜单里点了要主进程做的事 */
const menuActions = {
  send: (command: DesktopMenuCommand): void => sendMenuCommand(command),
  checkForUpdates: (): void => checkForUpdatesFromMenu(),
  newWindow: (): void => newWindow(),
};

// ───────────── 关窗口 ─────────────

function resetClose(slot: Slot): void {
  if (slot.closeTimer) clearTimeout(slot.closeTimer);
  slot.closeTimer = null;
  slot.closeStep = 'idle';
}

/** 用户在询问框、存储框里取消了：这个窗口不关；正在退出的话退出也不做了 */
function cancelClose(slot: Slot): void {
  resetClose(slot);
  if (quitting) {
    quitting = false;
    installAfterClose = false;
    rememberWindows();
  }
}

function finishClose(slot: Slot): void {
  if (slot.closeTimer) clearTimeout(slot.closeTimer);
  slot.closeTimer = null;
  slot.closeStep = 'allowed';
  if (quitting && installAfterClose && updates && slots.size === 1) {
    installAfterClose = false;
    // 最后一个窗口：启动安装程序、退出应用（退出时窗口照常关，记下位置），装好以后打开新版本
    updates.quitAndInstall();
    // 安装程序没起来（比如下载的文件被删了）：窗口还在，下次关窗口照常问
    setTimeout(() => {
      if (!slot.window.isDestroyed()) {
        resetClose(slot);
        quitting = false;
      }
    }, 10_000);
    return;
  }
  slot.window.close();
  // 退出时 Electron 一次只关一个窗口，前一个被我们拦下来问过了：关好以后接着退出，轮到下一个
  if (quitting) setImmediate(() => app.quit());
}

/**
 * 用户点了关闭（或者退出应用）。有没保存的修改时先问：保存、不保存、取消。
 * - 保存：让界面去存（没存过的文件会弹保存框），存好了它回话，再关；用户在保存框里取消了就不关
 * - 不保存、本来就没有修改：让界面把还没写完的草稿写完再关（修改留在本地草稿里，下次打开还在）；
 *   界面 CLOSE_TIMEOUT 这么久没回话（卡住了）也关
 * 还有别的窗口开着、不是在退出时，关掉的这个窗口的草稿扔掉（forget），它的编号空出来给下一个新窗口。
 * 界面还没加载好、已经崩了的时候直接关
 */
async function requestClose(slot: Slot): Promise<void> {
  const { window } = slot;
  if (!slot.ready || window.webContents.isCrashed()) return finishClose(slot);
  let mode: DesktopCloseMode = 'discard';
  if (slot.documentState?.dirty && strings) {
    slot.closeStep = 'asking';
    const { response } = await dialog.showMessageBox(window, {
      type: 'question',
      message: strings.closeMessage,
      detail: strings.closeDetail,
      buttons: [strings.save, strings.dontSave, strings.cancel],
      defaultId: 0,
      cancelId: 2,
      noLink: true,
    });
    if (window.isDestroyed()) return;
    if (response === 2) return cancelClose(slot);
    mode = response === 0 ? 'save' : 'discard';
  }
  slot.closeStep = 'waiting';
  const forget = !quitting && slots.size > 1;
  const request: DesktopCloseRequest = { mode, forget };
  window.webContents.send(CHANNELS.closeRequest, request);
  if (mode === 'discard') slot.closeTimer = setTimeout(() => finishClose(slot), CLOSE_TIMEOUT);
}

// ───────────── 窗口 ─────────────

/** 建一个文档窗口。id 是它的编号，files 是建好以后交给它打开的文件 */
function createWindow(id: number, files: readonly string[] = []): Slot {
  const displays = screen.getAllDisplays().map((display) => display.workArea);
  const saved = restoreWindow(parseWindowState(readJson(WINDOW_FILE)), displays);
  let bounds = saved.bounds;
  let maximized = saved.maximized;
  // 已经有窗口开着：比前面的那个错开一点
  const front = currentSlot();
  if (front && !front.window.isDestroyed()) {
    const area = screen.getDisplayMatching(front.window.getBounds()).workArea;
    bounds = cascade(front.window.getNormalBounds(), area);
    maximized = false;
  }
  const window = new BrowserWindow({
    ...bounds,
    minWidth: MIN_SIZE.width,
    minHeight: MIN_SIZE.height,
    show: false,
    title: APP_NAME,
    // macOS：标题栏和界面的顶栏合成一条（#214）。红绿灯放进顶栏左边（36 像素高标题标签栏竖着居中），
    // Windows：隐藏系统默认标题栏，由界面顶栏右侧自绘最小化、最大化/还原、关闭按钮，保留原生边框和贴靠分屏；
    // 标题栏空白处能拖动窗口（界面的 styles.css 按 html 上的 data-desktop 做）；文件名、有没保存的修改标签页上写着
    ...(process.platform === 'darwin'
      ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 14, y: 11 } }
      : process.platform === 'win32'
        ? { titleBarStyle: 'hidden' as const }
        : {}),
    // 界面出来之前的底色，跟着系统的亮暗，免得闪一下白
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1e1e1e' : '#f3f3f3',
    webPreferences: {
      preload: path.join(here, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  const slot: Slot = {
    id,
    window,
    ready: false,
    pending: [...files],
    documentState: null,
    closeStep: 'idle',
    closeTimer: null,
    children: new Set(),
  };
  const contentsId = window.webContents.id;
  slots.set(contentsId, slot);
  rememberWindows();
  if (maximized) window.maximize();
  window.once('ready-to-show', () => window.show());
  window.on('focus', () => {
    lastFocused = slot;
  });
  window.on('maximize', () => sendWindowState(slot));
  window.on('unmaximize', () => sendWindowState(slot));
  window.on('enter-full-screen', () => sendWindowState(slot));
  window.on('leave-full-screen', () => sendWindowState(slot));

  // 标题由我们按文档的状态写（applyDocumentState），不跟着网页的 <title>
  window.on('page-title-updated', (event) => event.preventDefault());

  window.on('close', (event) => {
    if (slot.closeStep === 'allowed') {
      writeJson(WINDOW_FILE, { ...window.getNormalBounds(), maximized: window.isMaximized() });
      return;
    }
    event.preventDefault();
    if (slot.closeStep === 'idle') void requestClose(slot);
  });
  window.on('closed', () => {
    slots.delete(contentsId);
    if (lastFocused === slot) lastFocused = null;
    resetClose(slot);
    // 关的是最后一个窗口（应用跟着退出）：记着的窗口不改，下次照样开它、接着它的草稿
    if (slots.size > 0) rememberWindows();
    for (const child of slot.children) if (!child.isDestroyed()) child.destroy();
  });

  // 它弹出去的窗口（演讲者视图、拖出去的面板）记下来，它关了跟着关
  window.webContents.on('did-create-window', (child) => {
    slot.children.add(child);
    child.on('closed', () => slot.children.delete(child));
  });
  // 页面重新加载（开发时刷新、崩了以后重开）：界面要重新来取待打开的文件、重新报状态
  window.webContents.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) slot.ready = false;
  });
  window.webContents.on('render-process-gone', (_event, details) => {
    getLogger().error('window', 'render-process-gone', {
      windowId: id,
      reason: details.reason,
      exitCode: details.exitCode,
    });
    slot.ready = false;
    resetClose(slot);
  });
  if (dev) {
    window.webContents.on('before-input-event', (_event, input) => {
      if (input.type === 'keyDown' && input.key === 'F12') window.webContents.toggleDevTools();
    });
  }

  void window.loadURL(windowUrl(devUrl ?? APP_URL, id));
  return slot;
}

/**
 * 每个页面（主窗口、弹出的窗口）都加上的限制：
 * - 不许跳到别的网址去（文件拖到界面外面、点了外面的链接）：界面是单页的，只有它自己
 * - 新窗口：空白的（演讲者视图、拖出去的面板，界面自己往里写内容）可以开；http(s) 链接交给系统的浏览器；别的不开
 * - 不许嵌 <webview>
 */
function guardWebContents(): void {
  app.on('web-contents-created', (_event, contents) => {
    contents.on('will-navigate', (event, url) => {
      if (!isAppUrl(url, devOrigin)) event.preventDefault();
    });
    contents.on('will-attach-webview', (event) => event.preventDefault());
    contents.setWindowOpenHandler(({ url }) => {
      if (url === '' || url === 'about:blank') {
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            autoHideMenuBar: true,
            backgroundColor: '#000000',
            webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
          },
        };
      }
      try {
        const { protocol } = new URL(url);
        if (protocol === 'https:' || protocol === 'http:') void shell.openExternal(url);
      } catch {
        // 写得不对的网址：不开
      }
      return { action: 'deny' };
    });
  });
}

/** 浏览器权限：只有我们自己的页面能要，而且只给用得到的那几样 */
function guardPermissions(): void {
  const ours = (origin: string | undefined): boolean => !!origin && isAppUrl(origin, devOrigin);
  session.defaultSession.setPermissionRequestHandler((_contents, permission, callback, details) => {
    const video = 'mediaTypes' in details && (details.mediaTypes ?? []).includes('video');
    callback(ours(details.requestingUrl) && ALLOWED_PERMISSIONS.has(permission) && !video);
  });
  session.defaultSession.setPermissionCheckHandler((_contents, permission, origin, details) => {
    return ours(origin) && ALLOWED_PERMISSIONS.has(permission) && details.mediaType !== 'video';
  });
}

// ───────────── 启动 ─────────────

function main(): void {
  app.setName(APP_NAME);
  // 只开一个实例：已经开着的话，把这次要打开的文件交给它（它那边收到 second-instance），自己退出
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
  registerAppScheme(dev);
  startupFiles = filesFromArgv(process.argv, process.cwd());

  // macOS：双击文件、拖到图标上。应用还没就绪时也会来，先攒着
  app.on('open-file', (event, file) => {
    event.preventDefault();
    openFiles([file]);
  });
  app.on('second-instance', (_event, argv, cwd) => {
    const files = filesFromArgv(argv, cwd);
    if (files.length > 0) openFiles(files);
    else focusSlot(currentSlot());
  });
  // 退出：开着哪几个窗口记下来（下次打开时照样开、各自接着做），之后一个个关窗口时不再改它
  app.on('before-quit', () => {
    if (quitting) return;
    rememberWindows();
    quitting = true;
  });
  // 窗口都关了就退出（macOS 上也这样：没有窗口的应用留着没用）
  app.on('window-all-closed', () => app.quit());
  app.on('will-quit', () => {
    void fontBridge?.close();
    fontBridge = null;
  });

  guardWebContents();
  registerIpc();

  void app.whenReady().then(() => {
    const logger = getLogger();
    logger.info('app', 'desktop ready', {
      version: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
      electron: process.versions.electron,
      packaged: app.isPackaged,
    });
    process.on('uncaughtException', (error) => logger.error('main', 'uncaughtException', error));
    process.on('unhandledRejection', (reason) => logger.error('main', 'unhandledRejection', String(reason)));
    tokens = FileTokens.fromJSON(readJson(TOKENS_FILE));
    linkTokens = FileTokens.fromJSON(readJson(LINKS_FILE), LINK_TOKEN_LIMIT, undefined, isLinkable);
    serveApp(webRoot, tokens, linkTokens, fontTokens, devOrigin);
    guardPermissions();
    void startFontBridge({
      infoFile: dataFile(FONT_BRIDGE_FILE),
      applyFont: applyExternalFontToFrontWindow,
      getDocumentFonts: queryDocumentFontsFromFrontWindow,
    })
      .then((bridge) => {
        fontBridge = bridge;
      })
      .catch((error: unknown) => console.warn('[shiba] 字体桥接服务没开起来', error));
    try {
      updates = new Updates({ send: sendUpdateStatus, openExternal: (url) => void shell.openExternal(url) });
    } catch (error) {
      // 自动更新起不来不能耽误开窗口：这次就不查了（"关于"里的开关跟着不可用）
      console.warn('[shiba] 自动更新没开起来', error);
    }
    applyMenu(strings, menuActions, dev);
    // 上次退出时开着的窗口照样开；命令行、系统交来的文件给第一个
    const files = startupFiles;
    startupFiles = [];
    parseWindowList(readJson(WINDOWS_FILE)).forEach((id, i) => createWindow(id, i === 0 ? files : []));
    setTimeout(registerThumbnailHandler, THUMBNAIL_HANDLER_DELAY);
    app.on('activate', () => {
      if (slots.size === 0) createWindow(nextWindowId([]));
      else focusSlot(currentSlot());
    });
  });
}

main();
