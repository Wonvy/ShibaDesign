/**
 * 桌面版（apps/desktop，Electron）和界面之间的约定。界面在浏览器里和在桌面版里是同一份代码：
 * 桌面版的预加载脚本往 window 上放一个 shibaDesktop，有它就是在桌面版里，多接几样系统的东西
 * （双击文件打开、关窗口前问要不要保存、窗口标题、macOS 的系统菜单），别的照旧。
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
  minimize: string;
  zoom: string;
  fullScreen: string;
  bringAllToFront: string;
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
  'minimize',
  'zoom',
  'fullScreen',
  'bringAllToFront',
  'closeMessage',
  'closeDetail',
  'save',
  'dontSave',
  'cancel',
] as const satisfies readonly (keyof DesktopStrings)[];

/** 主进程让界面做的事（系统菜单里点的） */
export type DesktopMenuCommand = 'about';

/** 关窗口：save 是用户选了"保存"，存好了再关；discard 是不用存（没有修改，或者选了"不保存"），把草稿写完就关 */
export type DesktopCloseMode = 'save' | 'discard';

export interface DesktopBridge {
  readonly platform: 'darwin' | 'win32' | 'linux';
  /** 启动时系统要我们打开的文件（双击文件启动的）。取一次就清掉；之后再来的走 onOpenFile */
  takePendingFiles(): Promise<DesktopFile[]>;
  /** 应用开着的时候系统又要我们打开文件。返回取消监听的函数 */
  onOpenFile(listener: (file: DesktopFile) => void): () => void;
  /** 弹系统的"打开"对话框，选一个能打开的文件；取消了是 null */
  pickOpenFile(): Promise<DesktopFile | null>;
  /** 弹系统的"存储"对话框，选 .shiba 文件存到哪；取消了是 null。文件到第一次写的时候才有 */
  pickSaveFile(suggestedName: string): Promise<DesktopFile | null>;
  /** 把内容写进令牌对应的文件（只有 .shiba 文件能写）。写不了时拒绝 */
  writeFile(token: string, bytes: Uint8Array): Promise<void>;
  setDocumentState(state: DesktopDocumentState): void;
  setStrings(strings: DesktopStrings): void;
  /** 用户要关窗口（或者退出），主进程问过以后来通知。处理完调 confirmClose，不关了调 cancelClose */
  onCloseRequest(listener: (mode: DesktopCloseMode) => void): () => void;
  confirmClose(): void;
  cancelClose(): void;
  onMenuCommand(listener: (command: DesktopMenuCommand) => void): () => void;
}

/** 两边通信用的频道名 */
export const DESKTOP_CHANNELS = {
  takePendingFiles: 'desktop:take-pending-files',
  openFile: 'desktop:open-file',
  pickOpenFile: 'desktop:pick-open-file',
  pickSaveFile: 'desktop:pick-save-file',
  writeFile: 'desktop:write-file',
  setDocumentState: 'desktop:set-document-state',
  setStrings: 'desktop:set-strings',
  closeRequest: 'desktop:close-request',
  confirmClose: 'desktop:confirm-close',
  cancelClose: 'desktop:cancel-close',
  menuCommand: 'desktop:menu-command',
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

/** 在桌面版里时是那个对象，在浏览器里是 null */
export function desktopBridge(): DesktopBridge | null {
  if (typeof window === 'undefined') return null;
  return (window as unknown as { shibaDesktop?: DesktopBridge }).shibaDesktop ?? null;
}
