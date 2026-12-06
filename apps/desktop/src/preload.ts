import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import {
  DESKTOP_CHANNELS as CHANNELS,
  type DesktopBridge,
  type DesktopClipboardImage,
  type DesktopCloseRequest,
  type DesktopDocumentFontsRequest,
  type DesktopDocumentFontsResult,
  type DesktopExternalFontRequest,
  type DesktopExternalFontResult,
  type DesktopFile,
  type DesktopLogEntry,
  type DesktopMenuCommand,
  type DesktopUpdateState,
  type DesktopUpdateStatus,
  type DesktopUnsavedChoice,
  type DesktopWindowState,
} from '../../web/src/desktop/bridge';

/**
 * 预加载脚本：在界面的脚本之前跑，往 window 上放 shibaDesktop（约定见 apps/web/src/desktop/bridge.ts）。
 * 界面跑在沙箱里，碰不到 Node 和 Electron，只能调这里给的几个函数；每个函数只转发一条固定的消息，
 * 主进程那边再检查一遍是谁发的、参数对不对（main.ts）。
 *
 * 沙箱里的预加载脚本只能是一个 CommonJS 文件，除了 electron 不能引用别的模块：构建时打成一个文件（scripts/build.mjs）。
 */

function listen<T>(channel: string): (listener: (value: T) => void) => () => void {
  return (listener) => {
    const handler = (_event: IpcRendererEvent, value: T): void => listener(value);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  };
}

const bridge: DesktopBridge = {
  platform: process.platform as DesktopBridge['platform'],
  takePendingFiles: () => ipcRenderer.invoke(CHANNELS.takePendingFiles) as Promise<DesktopFile[]>,
  onOpenFile: listen<DesktopFile>(CHANNELS.openFile),
  pickOpenFile: () => ipcRenderer.invoke(CHANNELS.pickOpenFile) as Promise<DesktopFile | null>,
  pickSaveFile: (name) => ipcRenderer.invoke(CHANNELS.pickSaveFile, name) as Promise<DesktopFile | null>,
  pickLinkedImages: (multiple) => ipcRenderer.invoke(CHANNELS.pickLinkedImages, multiple) as Promise<DesktopFile[]>,
  writeFile: (token, bytes) => ipcRenderer.invoke(CHANNELS.writeFile, token, bytes) as Promise<void>,
  setDocumentState: (state) => ipcRenderer.send(CHANNELS.setDocumentState, state),
  setStrings: (strings) => ipcRenderer.send(CHANNELS.setStrings, strings),
  onCloseRequest: listen<DesktopCloseRequest>(CHANNELS.closeRequest),
  confirmClose: () => ipcRenderer.send(CHANNELS.confirmClose),
  cancelClose: () => ipcRenderer.send(CHANNELS.cancelClose),
  onMenuCommand: listen<DesktopMenuCommand>(CHANNELS.menuCommand),
  getUpdateState: () => ipcRenderer.invoke(CHANNELS.getUpdateState) as Promise<DesktopUpdateState>,
  setAutoCheckUpdates: (on) => ipcRenderer.send(CHANNELS.setAutoCheckUpdates, on),
  checkForUpdates: () => ipcRenderer.send(CHANNELS.checkForUpdates),
  onUpdateStatus: listen<DesktopUpdateStatus>(CHANNELS.updateStatus),
  openUpdateDownload: () => ipcRenderer.send(CHANNELS.openUpdateDownload),
  installUpdate: () => ipcRenderer.send(CHANNELS.installUpdate),
  skipUpdate: (version) => ipcRenderer.send(CHANNELS.skipUpdate, version),
  setPrereleaseUpdates: (on) => ipcRenderer.send(CHANNELS.setPrereleaseUpdates, on),
  newWindow: () => ipcRenderer.send(CHANNELS.newWindow),
  minimizeWindow: () => ipcRenderer.send(CHANNELS.windowMinimize),
  toggleMaximizeWindow: () => ipcRenderer.send(CHANNELS.windowToggleMaximize),
  closeWindow: () => ipcRenderer.send(CHANNELS.windowClose),
  getWindowState: () => ipcRenderer.invoke(CHANNELS.getWindowState) as Promise<DesktopWindowState>,
  onWindowState: listen<DesktopWindowState>(CHANNELS.windowState),
  askUnsaved: (message) => ipcRenderer.invoke(CHANNELS.askUnsaved, message) as Promise<DesktopUnsavedChoice>,
  onApplyExternalFont: listen<DesktopExternalFontRequest>(CHANNELS.applyExternalFont),
  replyApplyExternalFont: (result: DesktopExternalFontResult) =>
    ipcRenderer.send(CHANNELS.applyExternalFontResult, result),
  onDocumentFontsRequest: listen<DesktopDocumentFontsRequest>(CHANNELS.documentFontsRequest),
  replyDocumentFonts: (result: DesktopDocumentFontsResult) => ipcRenderer.send(CHANNELS.documentFontsResult, result),
  writeLog: (entry: DesktopLogEntry) => ipcRenderer.send(CHANNELS.writeLog, entry),
  openLogsFolder: () => ipcRenderer.invoke(CHANNELS.openLogsFolder) as Promise<void>,
  readClipboardImage: () => ipcRenderer.invoke(CHANNELS.readClipboardImage) as Promise<DesktopClipboardImage | null>,
};

// 只给主窗口的界面：演讲者视图这类弹出的空白窗口（about:blank）不需要
if (location.protocol !== 'about:') contextBridge.exposeInMainWorld('shibaDesktop', bridge);
