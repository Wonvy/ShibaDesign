import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { slides } from '@shiba/core';
import { playableSlides, type Editor } from '@shiba/editor';
import { DockHost } from './dock/DockHost';
import { pickAndPlaceImages } from './files';
import { FileMenu } from './components/FileMenu';
import { TitleBar } from './components/TitleBar';
import { installClipboard } from './clipboard';
import { installDesktop } from './desktop/install';
import { GuideDialog } from './components/GuideDialog';
import { persistViewOptions } from './storage/view';
import { CommandPalette } from './menus/CommandPalette';
import { ContextMenuHost } from './menus/ContextMenuHost';
import { AnchorRadiusDialogHost } from './components/AnchorRadiusDialog';
import { CornerPopover } from './components/CornerPopover';
import { ArrangeArtboardsDialogHost } from './components/ArrangeArtboardsDialog';
import { OffsetPathDialogHost } from './components/OffsetPathDialog';
import { AboutDialog } from './menus/AboutDialog';
import { SettingsDialog } from './menus/SettingsDialog';
import { DocumentFontsDialog } from './components/DocumentFontsDialog';
import { usePencilTolerancePersistence } from './components/PencilOptions';
import { installMenus } from './menus/install';
import { closeContextMenu, useOverlay } from './menus/overlays';
import { ShortcutSheet } from './menus/ShortcutSheet';
import { EditorProvider, useEditor } from './editor/context';
import { Presenter } from './present/Presenter';
import { AnimationPreviewHost } from './present/AnimationPreview';
import { TabsProvider, useTabs, useTabsSnapshot } from './tabs/context';
import { createTabsManager, type TabsManager } from './tabs/manager';
import { Toasts, toast } from './ui/toast';
import { takeBrokenDraft } from './storage/draft';
import { PasswordDialogHost } from './components/PasswordDialog';
import { desktopBridge } from './desktop/bridge';
import { WindowControls } from './components/WindowControls';

function Workspace(): ReactNode {
  const editor = useEditor();
  const tabs = useTabs();
  const { activeId } = useTabsSnapshot();
  /** 正在演示时是起始页的序号，否则为 null */
  const [presenting, setPresenting] = useState<number | null>(null);

  const play = useCallback(() => {
    // 从当前这一页开始播；正在编辑文字的话先结束编辑，让文字落进文档
    editor.setTool('select');
    // 播放器只放能玩的那几页（看得见、没隐藏的）：从当前这一页（它隐藏了的话是它后面的第一页）开始
    const all = slides(editor.store);
    const active = all.findIndex((s) => s.id === editor.getState().activeArtboardId);
    const playable = playableSlides(editor);
    const index = playable.findIndex((s) => all.indexOf(s) >= active);
    setPresenting(Math.max(0, index));
  }, [editor]);
  const stop = useCallback(() => setPresenting(null), []);

  useEffect(() => installClipboard(editor), [editor]);
  useEffect(() => installMenus(editor), [editor]);
  // 桌面版里接上系统交来的文件、窗口标题、关窗口前的保存（整个窗口只接一次）；在浏览器里什么都不做
  useEffect(() => installDesktop(tabs), [tabs]);
  useEffect(() => persistViewOptions(editor), [editor]);
  usePencilTolerancePersistence(editor);
  const overlay = useOverlay();

  // 切换标签时收起演示画面和已打开的右键菜单
  useEffect(() => {
    setPresenting(null);
    closeContextMenu();
  }, [activeId]);

  // 演示的两个命令在界面层注册（要打开演示界面），快捷键 ⌘↵、⇧⌘↵ 在快捷键表里
  useEffect(() => {
    editor.commands.register({ id: 'present.play', run: play }).register({
      id: 'present.playFromStart',
      enabled: (e) => playableSlides(e).length > 0,
      run: () => {
        editor.setTool('select');
        setPresenting(0);
      },
    });
  }, [editor, play]);

  // 放图片（⇧⌘K）：要打开选文件的对话框，在界面层注册
  useEffect(() => {
    editor.commands.register({ id: 'image.pick', run: (e) => void pickAndPlaceImages(e) });
  }, [editor]);

  return (
    <div className="app">
      <TitleBar onPlay={play} />
      <DockHost />
      <FileMenu />
      <Toasts />
      <PasswordDialogHost />
      <ContextMenuHost />
      <ArrangeArtboardsDialogHost />
      <OffsetPathDialogHost />
      <AnchorRadiusDialogHost />
      <CornerPopover />
      <GuideDialog />
      {overlay === 'palette' && <CommandPalette />}
      {overlay === 'shortcuts' && <ShortcutSheet />}
      {overlay === 'about' && <AboutDialog />}
      {overlay === 'settings' && <SettingsDialog />}
      {overlay === 'fonts' && <DocumentFontsDialog />}
      <AnimationPreviewHost />
      {presenting !== null && <Presenter startSlide={presenting} onClose={stop} />}
    </div>
  );
}

function ActiveEditorShell(): ReactNode {
  const { active } = useTabsSnapshot();
  return (
    <EditorProvider value={active.editor}>
      <Workspace />
    </EditorProvider>
  );
}

export function App(): ReactNode {
  const { t } = useTranslation();
  const [tabs, setTabs] = useState<TabsManager | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    let created: TabsManager | null = null;
    setError(null);
    createTabsManager()
      .then((manager) => {
        if (cancelled) {
          manager.dispose();
          return;
        }
        created = manager;
        setTabs(manager);
        // 打开网页到编辑器能用花了多久（性能面板、量首屏时看这个标记）
        try {
          performance.mark('shiba:ready');
        } catch {
          // 很旧的浏览器没有 performance.mark
        }
        // 开发时在控制台里用：只给真的在用的那个（严格模式下先建的那个会被扔掉）
        if (import.meta.env.DEV) (window as unknown as { shiba: Editor }).shiba = manager.active.editor;
        // 上次的草稿读不出来：已经另存了一份，告诉用户（不然看起来就是东西没了）
        const broken = takeBrokenDraft();
        if (broken) toast(t('app.draftBroken', { path: broken }), 'warning');
      })
      .catch((reason: unknown) => {
        console.error(reason);
        if (!cancelled) setError(reason instanceof Error ? reason.message : String(reason));
      });
    return () => {
      cancelled = true;
      created?.dispose();
      setTabs(null);
    };
  }, [attempt]);

  const splashTitlebar =
    desktopBridge()?.platform === 'win32' ? (
      <div className="splash-titlebar">
        <WindowControls />
      </div>
    ) : null;

  if (error) {
    return (
      <div className="splash">
        {splashTitlebar}
        <strong>{t('app.loadFailed')}</strong>
        <code>{error}</code>
        <button type="button" className="text-btn" onClick={() => setAttempt((n) => n + 1)}>
          {t('app.retry')}
        </button>
      </div>
    );
  }
  if (!tabs)
    return (
      <div className="splash">
        {splashTitlebar}
        {t('app.loading')}
      </div>
    );

  return (
    <TabsProvider value={tabs}>
      <ActiveEditorShell />
    </TabsProvider>
  );
}
