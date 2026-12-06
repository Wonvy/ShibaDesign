import { currentDesktopToken, fileState, onFileStateChange, openDesktopFile, saveDocument } from '../files';
import { i18n, subscribeLocales } from '../i18n';
import { openOverlay } from '../menus/overlays';
import type { TabsManager } from '../tabs/manager';
import { busyToast, toast } from '../ui/toast';
import { desktopBridge, type DesktopCloseRequest, type DesktopFile } from './bridge';
import { applyExternalFont, collectDocumentFonts } from './external-font';
import { desktopStrings, type Translate } from './strings';
import { createUpdateNotices } from './updates';

/**
 * 在桌面版里（apps/desktop）多接的几样，在浏览器里什么都不做：
 * - 系统交过来的文件（双击 .shiba、拖到图标上）在这个窗口里打开（自动复用空白标签或新开标签）
 * - 当前激活文件名、窗口内是否有任意标签未保存告诉主进程，它写窗口标题、关窗口前拿来决定要不要问
 * - 关窗口：主进程问过用户以后来通知，这里依次保存有修改的标签（或者只把所有标签草稿写完）再回话；还有别的窗口开着时把草稿扔掉
 * - 文件菜单的"新建窗口"（命令 file.newWindow，多窗口，#214）
 * - macOS 系统菜单和询问框的文字按当前语言译好交过去，换语言、导入语言包、文件名变了以后再交一次
 * - 自动更新的提示（desktop/updates.ts），帮助菜单的"检查更新…"（命令 help.checkForUpdates）
 */

export function installDesktop(tabs: TabsManager): () => void {
  const bridge = desktopBridge();
  if (!bridge) return () => undefined;
  // 标题栏和顶栏/标签栏合成一条：空白处能拖动窗口（styles.css）
  document.documentElement.dataset.desktop = bridge.platform;
  const t: Translate = (key, options) => i18n.t(key, options ?? {});

  const report = (): void => {
    const { name } = fileState();
    const shown = name ?? t('file.untitled');
    bridge.setStrings(desktopStrings(t, shown));
    bridge.setDocumentState({
      name: shown,
      dirty: tabs.hasAnyDirty(),
      token: currentDesktopToken(),
    });
  };
  report();
  const offState = onFileStateChange(report);
  const offTabs = tabs.subscribe(report);
  i18n.on('languageChanged', report);
  // 导入、移除语言包：语言没换，文字变了
  const offLocales = subscribeLocales(report);

  // 一次只打开一个：后一个等前一个打开完
  let queue: Promise<void> = Promise.resolve();
  const open = (file: DesktopFile): void => {
    queue = queue
      .then(() => openDesktopFile(tabs.active.editor, file, false))
      .catch((error: unknown) => console.error(error));
  };
  const offOpen = bridge.onOpenFile(open);
  // 启动时交过来的文件（双击文件启动的）。一次只能开一份文档，交来好几个时开最后一个
  void bridge.takePendingFiles().then((files) => {
    const last = files[files.length - 1];
    if (last) open(last);
  });

  const close = async ({ mode, forget }: DesktopCloseRequest): Promise<void> => {
    if (mode === 'save') {
      for (const tab of tabs.dirtyTabs()) {
        tabs.activate(tab.id);
        await saveDocument(tab.editor);
        // 没存成（在存储对话框里取消了、写不进去）：不关，修改还在
        if (tabs.dirtyTabs().some((d) => d.id === tab.id)) return bridge.cancelClose();
      }
    }
    if (forget) {
      // 别的窗口还开着：这个窗口的所有标签草稿不用留
      await tabs.forgetAll().catch((error: unknown) => console.warn(error));
    } else {
      // 最后几下改动可能还没写进草稿：全部写完再关，下次打开接着做
      await tabs.flushAll().catch((error: unknown) => console.warn(error));
    }
    bridge.confirmClose();
  };
  const offClose = bridge.onCloseRequest((request) => void close(request));

  const offMenu = bridge.onMenuCommand((command) => {
    if (command === 'about') openOverlay('about');
  });

  const showUpdate = createUpdateNotices(bridge, t, { toast, busy: busyToast });
  const offUpdates = bridge.onUpdateStatus(showUpdate);
  // 界面加载以前就查到的（有新版本、下载好了）：补上提示
  void bridge.getUpdateState().then((state) => {
    if (state.pending) showUpdate(state.pending);
  });

  const offSessions = tabs.onSessionCreated((session) => {
    session.editor.commands
      .register({ id: 'help.checkForUpdates', run: () => bridge.checkForUpdates() })
      .register({ id: 'file.newWindow', run: () => bridge.newWindow() });
  });

  const offExternalFont = bridge.onApplyExternalFont((request) => {
    void applyExternalFont(tabs.active.editor, request)
      .then((result) => bridge.replyApplyExternalFont(result))
      .catch(() => bridge.replyApplyExternalFont({ requestId: request.requestId, ok: false, code: 'error' }));
  });

  const offDocFonts = bridge.onDocumentFontsRequest((request) => {
    const shown = fileState().name ?? t('file.untitled');
    bridge.replyDocumentFonts(collectDocumentFonts(tabs.active.editor, shown, request.requestId));
  });

  return () => {
    offDocFonts();
    offExternalFont();
    offSessions();
    offUpdates();
    offState();
    offTabs();
    i18n.off('languageChanged', report);
    offLocales();
    offOpen();
    offClose();
    offMenu();
  };
}
