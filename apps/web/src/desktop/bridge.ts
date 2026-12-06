/**
 * 桌面版（apps/desktop，Electron）和界面之间的约定。界面在浏览器里和在桌面版里是同一份代码：
 * 桌面版的预加载脚本往 window 上放一个 shibaDesktop，有它就是在桌面版里，多接几样系统的东西
 * （双击文件打开、关窗口前问要不要保存、窗口标题、macOS 的系统菜单、自动更新），别的照旧。
 *
 * 这个文件只有类型和取这个对象的函数，不引用界面别的代码：apps/desktop 的预加载脚本和主进程按类型引用它，
 * 两边对不上时类型检查会报错。
 */

/**
 * 桌面版里的一个文件：系统交给我们打开的（双击 .shiba、拖到图标上），或者用户在系统的打开、存储对话框里选的。
 * 网页拿不到路径，只有主进程发的令牌，按它读、写
 */
export interface DesktopFile {
  token: string;
  /** 文件名（不带路径） */
  name: string;
}

/** 当前文档的状态，主进程拿来写窗口标题、决定关窗口前要不要问 */
export interface DesktopDocumentState {
  /** 显示用的文件名；还没保存过时是"未命名"的译文 */
  name: string;
  dirty: boolean;
  /** 当前文件是系统交给我们打开的那种时，它的令牌（macOS 标题栏上显示文件的图标） */
  token: string | null;
}

/**
 * 主进程要显示的文字（macOS 的系统菜单、关窗口前的询问）。主进程不带语言包：
 * 界面按当前语言译好了交过去，换语言、导入了语言包以后再交一次
 */
export interface DesktopStrings {
  about: string;
  services: string;
  hide: string;
  hideOthers: string;
  showAll: string;
  quit: string;
  edit: string;
  undo: string;
  redo: string;
  cut: string;
  copy: string;
  paste: string;
  selectAll: string;
  window: string;
  newWindow: string;
  minimize: string;
  zoom: string;
  fullScreen: string;
  bringAllToFront: string;
  checkForUpdates: string;
  /** 关窗口前的询问，已经带上了当前的文件名（文件名变了界面会再交一次） */
  closeMessage: string;
  closeDetail: string;
  save: string;
  dontSave: string;
  cancel: string;
}

export const DESKTOP_STRING_KEYS = [
  'about',
  'services',
  'hide',
  'hideOthers',
  'showAll',
  'quit',
  'edit',
  'undo',
  'redo',
  'cut',
  'copy',
  'paste',
  'selectAll',
  'window',
  'newWindow',
  'minimize',
  'zoom',
  'fullScreen',
  'bringAllToFront',
  'checkForUpdates',
  'closeMessage',
  'closeDetail',
  'save',
  'dontSave',
  'cancel',
] as const satisfies readonly (keyof DesktopStrings)[];

/** 主进程让界面做的事（系统菜单里点的） */
export type DesktopMenuCommand = 'about';

/**
 * 自动更新的状态（主进程的 updates.ts 发过来，界面的 desktop/updates.ts 显示）。manual 是用户自己点了"检查更新"：
 * 自动检查时只在有新版本时提示，"已经是最新的""没连上"这些不打扰
 */
export type DesktopUpdateStatus = { manual: boolean } & (
  | { state: 'checking' }
  | { state: 'none'; version: string }
  /**
   * 有新版本。mode 是 install 的话已经在后台下载了；download 的话要用户点"下载"去浏览器里下。
   * notes 是发布说明的头几行（纯文字，主进程从 Release 的说明里取，去掉了标签），没有时省略
   */
  | { state: 'available'; version: string; mode: 'install' | 'download'; notes?: string }
  | { state: 'downloading'; version: string; percent: number }
  /** 下载好了，重启就装上（不重启的话下次退出时装） */
  | { state: 'ready'; version: string; notes?: string }
  /** 出错了。during 是 download 时是下载到一半出的错（自动的也要说一声），省略是查的时候（没联网这类，自动的不打扰） */
  | { state: 'error'; during?: 'download' }
  /** 这一份不检查更新（开发版） */
  | { state: 'unsupported' }
);

export interface DesktopUpdateState {
  /** 自动检查打开了没有 */
  autoCheck: boolean;
  /** 这一份能不能检查更新（开发版不能） */
  supported: boolean;
  /** 最近一次值得提示的状态（有新版本、下载好了），界面刷新以后补上提示；没有时是 null */
  pending: DesktopUpdateStatus | null;
  /** 也接收测试版（预发布的 Release） */
  prerelease: boolean;
}

/** 关窗口：save 是用户选了"保存"，存好了再关；discard 是不用存（没有修改，或者选了"不保存"），把草稿写完就关 */
export type DesktopCloseMode = 'save' | 'discard';

/** 关闭单个有未保存修改的标签页时，系统询问框返回的选项 */
export type DesktopUnsavedChoice = 'save' | 'discard' | 'cancel';

/** 窗口当前的显示状态（Windows 自绘标题栏切换"最大化 / 还原"按钮、全屏时隐藏标题栏按钮） */
export interface DesktopWindowState {
  maximized: boolean;
  fullScreen: boolean;
}

/**
 * 关窗口的请求。forget：这个窗口关了以后还有别的窗口开着（不是在退出），它的草稿不用留，存好（或者不保存）以后扔掉，
 * 窗口的编号空出来给下一个新窗口；false 时和以前一样把草稿写完，下次打开接着做
 */
export interface DesktopCloseRequest {
  mode: DesktopCloseMode;
  forget: boolean;
}

/** 外部字体管理器（如 ShibaFont）请求给当前选中文本应用字体 */
export interface DesktopExternalFontRequest {
  requestId: string;
  familyEn: string;
  familyZh?: string;
  postscriptName?: string;
  displayName?: string;
  subfamily?: string;
  weight?: number;
  italic?: boolean;
  /** 主进程为本地字体文件发的只读令牌，通过 desktopFontUrl(token) 读取 */
  fileToken?: string;
  fileName?: string;
}

export type DesktopExternalFontCode = 'applied' | 'no_selection' | 'font_not_found' | 'invalid_font' | 'error';

export interface DesktopExternalFontResult {
  requestId: string;
  ok: boolean;
  code: DesktopExternalFontCode;
  appliedFamily?: string;
}

/** 外部字体管理器请求读取当前文档使用的字体列表 */
export interface DesktopDocumentFontsRequest {
  requestId: string;
}

export interface DesktopDocumentFontUsage {
  family: string;
  styles: string[];
}

export interface DesktopDocumentFontsResult {
  requestId: string;
  documentName: string;
  fonts: DesktopDocumentFontUsage[];
}

export type DesktopLogLevel = 'info' | 'warn' | 'error';

export interface DesktopLogEntry {
  level: DesktopLogLevel;
  scope: string;
  message: string;
  detail?: string;
}

/** 主进程从系统剪贴板直接读出的图片字节（用于绕过 Chromium paste 事件首次拿到空文件的问题） */
export interface DesktopClipboardImage {
  bytes: Uint8Array;
  mime: string;
  name: string;
  source: 'nativeImage' | 'filePath';
  attempts: number;
}

export interface DesktopBridge {
  readonly platform: 'darwin' | 'win32' | 'linux';
  /** 启动时系统要我们打开的文件（双击文件启动的）。取一次就清掉；之后再来的走 onOpenFile */
  takePendingFiles(): Promise<DesktopFile[]>;
  /** 应用开着的时候系统又要我们打开文件。返回取消监听的函数 */
  onOpenFile(listener: (file: DesktopFile) => void): () => void;
  /** 弹系统的"打开"对话框，选一个能打开的文件；取消了是 null */
  pickOpenFile(): Promise<DesktopFile | null>;
  /**
   * 弹系统的"打开"对话框选要链接的图片（"置入链接的图片"、重新链接）。给的是链接用的令牌，
   * 界面按令牌从 desktopLinkUrl 读原图；取消了是空数组。multiple 为 false 时最多一个
   */
  pickLinkedImages(multiple: boolean): Promise<DesktopFile[]>;
  /** 弹系统的"存储"对话框，选文档存到哪（支持 .shiba 及兼容格式 .ai / .pdf / .svg / .psd / .pptx）；取消了是 null */
  pickSaveFile(suggestedName: string): Promise<DesktopFile | null>;
  /** 把内容写进令牌对应的文件（仅限可保存的文档格式）。写不了时拒绝 */
  writeFile(token: string, bytes: Uint8Array): Promise<void>;
  setDocumentState(state: DesktopDocumentState): void;
  setStrings(strings: DesktopStrings): void;
  /** 用户要关窗口（或者退出），主进程问过以后来通知。处理完调 confirmClose，不关了调 cancelClose */
  onCloseRequest(listener: (request: DesktopCloseRequest) => void): () => void;
  confirmClose(): void;
  cancelClose(): void;
  onMenuCommand(listener: (command: DesktopMenuCommand) => void): () => void;
  getUpdateState(): Promise<DesktopUpdateState>;
  setAutoCheckUpdates(on: boolean): void;
  /** 马上检查一次（帮助菜单的"检查更新…"），结果从 onUpdateStatus 来 */
  checkForUpdates(): void;
  onUpdateStatus(listener: (status: DesktopUpdateStatus) => void): () => void;
  /** 在浏览器里打开新版本的下载地址（自己装不了更新的那几种） */
  openUpdateDownload(): void;
  /** 重启并装上下载好的新版本：和关窗口一样，有没保存的修改时先问 */
  installUpdate(): void;
  /** 跳过这个版本：自动检查再查到它时不提示、不下载（手动检查照样说），有更新的版本时照常提示 */
  skipUpdate(version: string): void;
  /** 也接收测试版的更新 */
  setPrereleaseUpdates(on: boolean): void;
  /** 开一个新的空窗口（多窗口，#214） */
  newWindow(): void;
  minimizeWindow(): void;
  toggleMaximizeWindow(): void;
  closeWindow(): void;
  getWindowState(): Promise<DesktopWindowState>;
  onWindowState(listener: (state: DesktopWindowState) => void): () => void;
  /** 关闭有未保存修改的标签页时，弹系统的保存询问框 */
  askUnsaved(message: string): Promise<DesktopUnsavedChoice>;
  /** 外部字体管理器请求应用字体 */
  onApplyExternalFont(listener: (request: DesktopExternalFontRequest) => void): () => void;
  replyApplyExternalFont(result: DesktopExternalFontResult): void;
  /** 外部字体管理器请求当前文档使用的字体 */
  onDocumentFontsRequest(listener: (request: DesktopDocumentFontsRequest) => void): () => void;
  replyDocumentFonts(result: DesktopDocumentFontsResult): void;
  /** 写一条渲染进程日志到桌面版日志文件（app.log） */
  writeLog(entry: DesktopLogEntry): void;
  /** 用系统文件管理器打开日志目录 */
  openLogsFolder(): Promise<void>;
  /** 通过主进程原生剪贴板 API 读取图片（带延迟渲染重试与本地图片文件兜底） */
  readClipboardImage(): Promise<DesktopClipboardImage | null>;
}

/** 两边通信用的频道名 */
export const DESKTOP_CHANNELS = {
  takePendingFiles: 'desktop:take-pending-files',
  openFile: 'desktop:open-file',
  pickOpenFile: 'desktop:pick-open-file',
  pickSaveFile: 'desktop:pick-save-file',
  pickLinkedImages: 'desktop:pick-linked-images',
  writeFile: 'desktop:write-file',
  setDocumentState: 'desktop:set-document-state',
  setStrings: 'desktop:set-strings',
  closeRequest: 'desktop:close-request',
  confirmClose: 'desktop:confirm-close',
  cancelClose: 'desktop:cancel-close',
  menuCommand: 'desktop:menu-command',
  getUpdateState: 'desktop:get-update-state',
  setAutoCheckUpdates: 'desktop:set-auto-check-updates',
  checkForUpdates: 'desktop:check-for-updates',
  updateStatus: 'desktop:update-status',
  openUpdateDownload: 'desktop:open-update-download',
  installUpdate: 'desktop:install-update',
  newWindow: 'desktop:new-window',
  skipUpdate: 'desktop:skip-update',
  setPrereleaseUpdates: 'desktop:set-prerelease-updates',
  windowMinimize: 'desktop:window-minimize',
  windowToggleMaximize: 'desktop:window-toggle-maximize',
  windowClose: 'desktop:window-close',
  getWindowState: 'desktop:get-window-state',
  windowState: 'desktop:window-state',
  askUnsaved: 'desktop:ask-unsaved',
  applyExternalFont: 'desktop:apply-external-font',
  applyExternalFontResult: 'desktop:apply-external-font-result',
  documentFontsRequest: 'desktop:document-fonts-request',
  documentFontsResult: 'desktop:document-fonts-result',
  writeLog: 'desktop:write-log',
  openLogsFolder: 'desktop:open-logs-folder',
  readClipboardImage: 'desktop:read-clipboard-image',
} as const;

/**
 * 桌面版里界面的网址是 app://shiba/…（见 apps/desktop/src/assets.ts）。文件按令牌从
 * app://shiba/.file/<令牌> 读：主进程边读边发，几百兆的文件也不用整个在进程之间拷一遍。
 * 开发时界面是从开发服务器来的（另一个来源），所以这里写全了的网址，主进程那边给开发服务器放行
 */
export const DESKTOP_ORIGIN = 'app://shiba';
export const DESKTOP_FILE_ROUTE = '/.file/';

export function desktopFileUrl(token: string): string {
  return `${DESKTOP_ORIGIN}${DESKTOP_FILE_ROUTE}${encodeURIComponent(token)}`;
}

/** 链接的图片的原图按令牌从 app://shiba/.link/<令牌> 读（令牌和打开的文件分开发，只发给用户选过的图片） */
export const DESKTOP_LINK_ROUTE = '/.link/';
export function desktopLinkUrl(token: string): string {
  return `${DESKTOP_ORIGIN}${DESKTOP_LINK_ROUTE}${encodeURIComponent(token)}`;
}

/** 外部字体管理器传入的字体文件按只读令牌从 app://shiba/.font/<令牌> 读 */
export const DESKTOP_FONT_ROUTE = '/.font/';
export function desktopFontUrl(token: string): string {
  return `${DESKTOP_ORIGIN}${DESKTOP_FONT_ROUTE}${encodeURIComponent(token)}`;
}

/** 在桌面版里时是那个对象，在浏览器里是 null */
export function desktopBridge(): DesktopBridge | null {
  if (typeof window === 'undefined') return null;
  return (window as unknown as { shibaDesktop?: DesktopBridge }).shibaDesktop ?? null;
}
