import type { Editor } from '@shiba/editor';
import { currentDesktopToken, fileState, onFileStateChange, openDesktopFile, saveDocument } from '../files';
import { i18n, subscribeLocales } from '../i18n';
import { openOverlay } from '../menus/overlays';
import { flushDraft, forgetDraft } from '../storage/draft';
import { busyToast, toast } from '../ui/toast';
import { desktopBridge, type DesktopCloseRequest, type DesktopFile } from './bridge';
import { desktopStrings, type Translate } from './strings';
import { createUpdateNotices } from './updates';

/**
 * 在桌面版里（apps/desktop）多接的几样，在浏览器里什么都不做：
 * - 系统交过来的文件（双击 .shiba、拖到图标上）在这个窗口里打开
 * - 文件名、有没有没保存的修改告诉主进程，它写窗口标题、关窗口前拿来决定要不要问
 * - 关窗口：主进程问过用户以后来通知，这里保存（或者只把草稿写完）再回话；还有别的窗口开着时把这个窗口的草稿扔掉
 * - 文件菜单的"新建窗口"（命令 file.newWindow，多窗口，#214）
 * - macOS 系统菜单和询问框的文字按当前语言译好交过去，换语言、导入语言包、文件名变了以后再交一次
 * - 自动更新的提示（desktop/updates.ts），帮助菜单的"检查更新…"（命令 help.checkForUpdates）
 */

export function installDesktop(editor: Editor): () => void {
  const bridge = desktopBridge();
  if (!bridge) return () => undefined;
  // macOS 的标题栏和顶栏合成了一条：顶栏给红绿灯让位置、空白处能拖动窗口（styles.css）
  document.documentElement.dataset.desktop = bridge.platform;
  const t: Translate = (key, options) => i18n.t(key, options ?? {});

  const report = (): void => {
    const { name, dirty } = fileState();
    const shown = name ?? t('file.untitled');
    bridge.setStrings(desktopStrings(t, shown));
    bridge.setDocumentState({ name: shown, dirty, token: currentDesktopToken() });
  };
  report();
  const offState = onFileStateChange(report);
  i18n.on('languageChanged', report);
  // 导入、移除语言包：语言没换，文字变了
  const offLocales = subscribeLocales(report);

  // 一次只打开一个：后一个等前一个打开完（中间可能在问要不要丢掉修改）
  let queue: Promise<void> = Promise.resolve();
  const open = (file: DesktopFile): void => {
    queue = queue.then(() => openDesktopFile(editor, file)).catch((error: unknown) => console.error(error));
  };
  const offOpen = bridge.onOpenFile(open);
  // 启动时交过来的文件（双击文件启动的）。一次只能开一份文档，交来好几个时开最后一个
  void bridge.takePendingFiles().then((files) => {
    const last = files[files.length - 1];
    if (last) open(last);
  });

  const close = async ({ mode, forget }: DesktopCloseRequest): Promise<void> => {
    if (mode === 'save') {
      await saveDocument(editor);
      // 没存成（在存储对话框里取消了、写不进去）：不关，修改还在
      if (fileState().dirty) return bridge.cancelClose();
    }
    if (forget) {
      // 别的窗口还开着：这个窗口的草稿不用留（存过了，或者用户说不保存）
      await forgetDraft().catch((error: unknown) => console.warn(error));
    } else {
      // 最后几下改动可能还没写进草稿：写完再关，下次打开接着做
      await flushDraft().catch((error: unknown) => console.warn(error));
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
  editor.commands.register({ id: 'help.checkForUpdates', run: () => bridge.checkForUpdates() });
  editor.commands.register({ id: 'file.newWindow', run: () => bridge.newWindow() });

  return () => {
    offUpdates();
    offState();
    i18n.off('languageChanged', report);
    offLocales();
    offOpen();
    offClose();
    offMenu();
  };
}
