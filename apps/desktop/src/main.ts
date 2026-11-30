import { readFileSync, writeFileSync } from 'node:fs';
import { rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  app,
  BrowserWindow,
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
  type DesktopCloseMode,
  type DesktopDocumentState,
  type DesktopFile,
  type DesktopMenuCommand,
  type DesktopStrings,
  type DesktopUpdateState,
  type DesktopUpdateStatus,
} from '../../web/src/desktop/bridge';
import { APP_URL, isAppUrl } from './assets';
import { FileTokens } from './file-tokens';
import { applyMenu } from './menu';
import { filesFromArgv, isOpenable, isWritable, OPENABLE_EXTENSIONS, WRITABLE_EXTENSIONS } from './open-files';
import { registerAppScheme, serveApp } from './serve';
import { Updates } from './updates';
import { MIN_SIZE, parseWindowState, restoreWindow } from './window-bounds';

/**
 * 桌面版的主进程。界面就是 apps/web 构建出来的那一份，原样放在一个窗口里，通过 app:// 协议加载（serve.ts）。
 * 主进程只补浏览器给不了的几样：
 * - 打开、保存文档：系统交给我们打开的文件（双击 .shiba、拖到图标上、命令行），以及用系统的对话框选的文件，
 *   都发一个令牌给界面，界面按令牌读、写（file-tokens.ts）。这样关窗口时选"保存"能直接弹存储对话框
 *   （浏览器的保存框要在用户点的那一下里才能弹）、标题栏和系统的"最近使用"知道是哪个文件。
 *   导出图片、PDF 这些还是用 Chromium 自带的文件系统访问接口，和在 Chrome 里一样
 * - 关窗口、退出之前，有没保存的修改时问一下
 * - 窗口标题、记住窗口位置、macOS 的系统菜单（menu.ts）
 * - 只开一个实例：再启动一次（比如又双击了一个文件）时把文件交给已经开着的那个
 * - 自动更新（updates.ts）：查到新版本、下载好了告诉界面，用户点"重启"时走一遍关窗口（问保存）再装
 *
 * 界面跑在沙箱里，没有 Node；它发来的每条消息都先检查是不是主窗口里我们自己的页面发的、参数对不对。
 * 现在只有一个窗口、一次一份文档，和网页版一样（多窗口见 backlog）。
 */

const APP_NAME = 'ShibaDesign';
const here = path.dirname(fileURLToPath(import.meta.url));
/** 开发时（没打包、带 --dev）界面从开发服务器加载，改了界面的代码马上能看到 */
const dev = !app.isPackaged && process.argv.includes('--dev');
const devUrl = dev ? (process.env.SHIBA_DESKTOP_URL ?? 'http://localhost:5173/') : null;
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

let mainWindow: BrowserWindow | null = null;
/** 还没交给界面的文件（路径）：界面还没加载好的时候攒着 */
let pendingFiles: string[] = [];
/** 界面取过待打开的文件了，之后再来的直接发过去 */
let rendererReady = false;
let strings: DesktopStrings | null = null;
let documentState: DesktopDocumentState | null = null;
let closeStep: CloseStep = 'idle';
let closeTimer: NodeJS.Timeout | null = null;
let tokens = new FileTokens();
let updates: Updates | null = null;
/** 这次关窗口是为了装更新：关好以后装上新版本、重新打开 */
let installAfterClose = false;

// ───────────── 存在用户数据目录里的两个小文件 ─────────────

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

const TOKENS_FILE = 'opened-files.json';
const WINDOW_FILE = 'window-state.json';

// ───────────── 打开和保存的文件 ─────────────

/** 文件对话框里的类型。名字是格式的名字，不用翻译 */
const OPEN_FILTERS = [{ name: 'ShibaDesign / PDF / PPTX / PSD / SVG', extensions: OPENABLE_EXTENSIONS.map(bare) }];
const SAVE_FILTERS = [{ name: APP_NAME, extensions: WRITABLE_EXTENSIONS.map(bare) }];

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

async function pickSaveFile(window: BrowserWindow, suggested: unknown): Promise<DesktopFile | null> {
  // 界面给的建议文件名只当文件名用：去掉路径、截短
  const name = typeof suggested === 'string' ? path.basename(suggested).slice(0, 200) : '';
  const { canceled, filePath } = await dialog.showSaveDialog(window, {
    ...(name ? { defaultPath: name } : {}),
    filters: SAVE_FILTERS,
  });
  if (canceled || !filePath) return null;
  // 有的系统（Linux）不替用户补扩展名
  return describe(isWritable(filePath) ? filePath : `${filePath}${WRITABLE_EXTENSIONS[0]}`);
}

function focusWindow(): void {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function openFiles(files: readonly string[]): void {
  for (const file of files) {
    if (!isOpenable(file)) continue;
    rememberInSystem(file);
    if (mainWindow && rendererReady) mainWindow.webContents.send(CHANNELS.openFile, describe(file));
    else pendingFiles.push(file);
  }
  if (files.length > 0) focusWindow();
}

// ───────────── 界面发来的消息 ─────────────

/** 是不是主窗口里我们自己的页面（最外层那一帧）发的 */
function fromApp(event: IpcMainEvent | IpcMainInvokeEvent): boolean {
  const frame = event.senderFrame;
  return (
    mainWindow !== null &&
    event.sender === mainWindow.webContents &&
    frame !== null &&
    frame.parent === null &&
    isAppUrl(frame.url, devOrigin)
  );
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

function applyDocumentState(): void {
  if (!mainWindow || !documentState) return;
  const { name, dirty, token } = documentState;
  const mac = process.platform === 'darwin';
  // macOS 用关闭按钮里的小圆点表示有没保存的修改，别的系统写在标题前面
  mainWindow.setTitle(`${dirty && !mac ? '● ' : ''}${name || APP_NAME} — ${APP_NAME}`);
  if (mac) {
    mainWindow.setDocumentEdited(dirty);
    mainWindow.setRepresentedFilename((token && tokens.pathOf(token, null)) || '');
  }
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
    if (!fromApp(event)) return [];
    rendererReady = true;
    // 界面能接消息了，开始按时检查更新
    updates?.start();
    const files = pendingFiles.map(describe);
    pendingFiles = [];
    return files;
  });

  ipcMain.handle(CHANNELS.pickOpenFile, (event): Promise<DesktopFile | null> | null =>
    fromApp(event) && mainWindow ? pickOpenFile(mainWindow) : null,
  );

  ipcMain.handle(CHANNELS.pickSaveFile, (event, suggested: unknown): Promise<DesktopFile | null> | null =>
    fromApp(event) && mainWindow ? pickSaveFile(mainWindow, suggested) : null,
  );

  ipcMain.handle(CHANNELS.writeFile, async (event, token: unknown, bytes: unknown): Promise<void> => {
    if (!fromApp(event)) throw new Error('forbidden');
    const file = typeof token === 'string' ? tokens.pathOf(token) : null;
    // 只有发过令牌的 .shiba 文件能写
    if (!file || !isWritable(file) || !(bytes instanceof Uint8Array)) throw new Error('forbidden');
    await writeBack(file, bytes);
    writeJson(TOKENS_FILE, tokens.toJSON());
    rememberInSystem(file);
  });

  ipcMain.on(CHANNELS.setStrings, (event, value: unknown) => {
    if (!fromApp(event)) return;
    const parsed = parseStrings(value);
    if (!parsed) return;
    strings = parsed;
    applyMenu(strings, menuActions, dev);
  });

  ipcMain.on(CHANNELS.setDocumentState, (event, value: unknown) => {
    if (!fromApp(event)) return;
    const parsed = parseDocumentState(value);
    if (!parsed) return;
    documentState = parsed;
    applyDocumentState();
  });

  ipcMain.on(CHANNELS.confirmClose, (event) => {
    if (fromApp(event) && closeStep === 'waiting') finishClose();
  });

  ipcMain.on(CHANNELS.cancelClose, (event) => {
    if (fromApp(event) && closeStep === 'waiting') resetClose();
  });

  ipcMain.handle(CHANNELS.getUpdateState, (event): DesktopUpdateState => {
    const off: DesktopUpdateState = { autoCheck: false, supported: false, pending: null, prerelease: false };
    return fromApp(event) && updates ? updates.state() : off;
  });
  ipcMain.on(CHANNELS.setAutoCheckUpdates, (event, on: unknown) => {
    if (fromApp(event) && typeof on === 'boolean') updates?.setAutoCheck(on);
  });
  ipcMain.on(CHANNELS.checkForUpdates, (event) => {
    if (fromApp(event)) updates?.check(true);
  });
  ipcMain.on(CHANNELS.openUpdateDownload, (event) => {
    if (fromApp(event)) updates?.openDownload();
  });
  ipcMain.on(CHANNELS.skipUpdate, (event, version: unknown) => {
    if (fromApp(event) && typeof version === 'string') updates?.skip(version);
  });
  ipcMain.on(CHANNELS.setPrereleaseUpdates, (event, on: unknown) => {
    if (fromApp(event) && typeof on === 'boolean') updates?.setPrerelease(on);
  });
  ipcMain.on(CHANNELS.installUpdate, (event) => {
    if (!fromApp(event) || !mainWindow || !updates?.readyToInstall || closeStep !== 'idle') return;
    installAfterClose = true;
    void requestClose(mainWindow);
  });
}

/** 把更新的状态告诉界面；界面还没加载好时不发（有新版本、下载好了这两种界面加载好以后会自己来取） */
function sendUpdateStatus(status: DesktopUpdateStatus): void {
  if (mainWindow && rendererReady && !mainWindow.isDestroyed())
    mainWindow.webContents.send(CHANNELS.updateStatus, status);
}

function checkForUpdatesFromMenu(): void {
  focusWindow();
  updates?.check(true);
}

function sendMenuCommand(command: DesktopMenuCommand): void {
  focusWindow();
  mainWindow?.webContents.send(CHANNELS.menuCommand, command);
}

/** 系统菜单里点了要主进程做的事 */
const menuActions = {
  send: (command: DesktopMenuCommand): void => sendMenuCommand(command),
  checkForUpdates: (): void => checkForUpdatesFromMenu(),
};

// ───────────── 关窗口 ─────────────

function resetClose(): void {
  if (closeTimer) clearTimeout(closeTimer);
  closeTimer = null;
  closeStep = 'idle';
  installAfterClose = false;
}

function finishClose(): void {
  if (closeTimer) clearTimeout(closeTimer);
  closeTimer = null;
  closeStep = 'allowed';
  if (installAfterClose && updates) {
    installAfterClose = false;
    // 启动安装程序、退出应用（退出时窗口照常关，记下位置），装好以后打开新版本
    updates.quitAndInstall();
    // 安装程序没起来（比如下载的文件被删了）：窗口还在，下次关窗口照常问
    setTimeout(() => {
      if (mainWindow && !mainWindow.isDestroyed()) resetClose();
    }, 10_000);
    return;
  }
  mainWindow?.close();
}

/**
 * 用户点了关闭（或者退出应用）。有没保存的修改时先问：保存、不保存、取消。
 * - 保存：让界面去存（没存过的文件会弹保存框），存好了它回话，再关；用户在保存框里取消了就不关
 * - 不保存、本来就没有修改：让界面把还没写完的草稿写完再关（修改留在本地草稿里，下次打开还在）；
 *   界面 CLOSE_TIMEOUT 这么久没回话（卡住了）也关
 * 界面还没加载好、已经崩了的时候直接关
 */
async function requestClose(window: BrowserWindow): Promise<void> {
  if (!rendererReady || window.webContents.isCrashed()) return finishClose();
  let mode: DesktopCloseMode = 'discard';
  if (documentState?.dirty && strings) {
    closeStep = 'asking';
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
    if (response === 2) return resetClose();
    mode = response === 0 ? 'save' : 'discard';
  }
  closeStep = 'waiting';
  window.webContents.send(CHANNELS.closeRequest, mode);
  if (mode === 'discard') closeTimer = setTimeout(finishClose, CLOSE_TIMEOUT);
}

// ───────────── 窗口 ─────────────

function createWindow(): BrowserWindow {
  const displays = screen.getAllDisplays().map((display) => display.workArea);
  const { bounds, maximized } = restoreWindow(parseWindowState(readJson(WINDOW_FILE)), displays);
  const window = new BrowserWindow({
    ...bounds,
    minWidth: MIN_SIZE.width,
    minHeight: MIN_SIZE.height,
    show: false,
    title: APP_NAME,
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
  if (maximized) window.maximize();
  window.once('ready-to-show', () => window.show());

  // 标题由我们按文档的状态写（applyDocumentState），不跟着网页的 <title>
  window.on('page-title-updated', (event) => event.preventDefault());

  window.on('close', (event) => {
    if (closeStep === 'allowed') {
      writeJson(WINDOW_FILE, { ...window.getNormalBounds(), maximized: window.isMaximized() });
      return;
    }
    event.preventDefault();
    if (closeStep === 'idle') void requestClose(window);
  });
  window.on('closed', () => {
    mainWindow = null;
    rendererReady = false;
    resetClose();
    // 主窗口弹出去的窗口（演讲者视图、拖出去的面板）跟着关：它们的内容是主窗口写进去的，留着也是空的
    for (const other of BrowserWindow.getAllWindows()) other.destroy();
  });

  // 页面重新加载（开发时刷新、崩了以后重开）：界面要重新来取待打开的文件、重新报状态
  window.webContents.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) rendererReady = false;
  });
  window.webContents.on('render-process-gone', () => {
    rendererReady = false;
    resetClose();
  });
  if (dev) {
    window.webContents.on('before-input-event', (_event, input) => {
      if (input.type === 'keyDown' && input.key === 'F12') window.webContents.toggleDevTools();
    });
  }

  void window.loadURL(devUrl ?? APP_URL);
  return window;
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
  pendingFiles = filesFromArgv(process.argv, process.cwd());

  // macOS：双击文件、拖到图标上。应用还没就绪时也会来，先攒着
  app.on('open-file', (event, file) => {
    event.preventDefault();
    openFiles([file]);
  });
  app.on('second-instance', (_event, argv, cwd) => {
    openFiles(filesFromArgv(argv, cwd));
    focusWindow();
  });
  // 关了窗口就退出（只有一个窗口，macOS 上也这样）
  app.on('window-all-closed', () => app.quit());

  guardWebContents();
  registerIpc();

  void app.whenReady().then(() => {
    tokens = FileTokens.fromJSON(readJson(TOKENS_FILE));
    serveApp(webRoot, tokens, devOrigin);
    guardPermissions();
    try {
      updates = new Updates({ send: sendUpdateStatus, openExternal: (url) => void shell.openExternal(url) });
    } catch (error) {
      // 自动更新起不来不能耽误开窗口：这次就不查了（"关于"里的开关跟着不可用）
      console.warn('[shiba] 自动更新没开起来', error);
    }
    applyMenu(strings, menuActions, dev);
    mainWindow = createWindow();
    app.on('activate', () => {
      if (!mainWindow) mainWindow = createWindow();
      else focusWindow();
    });
  });
}

main();
