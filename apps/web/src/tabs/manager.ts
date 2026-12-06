import wasmUrl from 'canvaskit-wasm/bin/canvaskit.wasm?url';
import { AssetStore, DocStore } from '@shiba/core';
import { createEditor, type Editor } from '@shiba/editor';
import { loadCanvasKit, type CanvasKit } from '@shiba/renderer';
import { attachFontSources, type FontSources } from '../font-sources';
import { reportLinks } from '../links/actions';
import { attachLinkMonitor } from '../links/monitor';
import { DEFAULT_FONTS, registerDocumentFonts, registerFonts } from '../fonts';
import { desktopBridge } from '../desktop/bridge';
import { isDesktopHandle } from '../desktop/handle';
import {
  createStarterDocument,
  fileHandleOf,
  fileStateOf,
  initFileRecord,
  isTabUntouched,
  onFileStateChange as onFileStateChangeProxy,
  registerTabOpener,
  saveDocument,
  setActiveFileEditor,
  supportsRecentFiles,
  trackChanges,
} from '../files';
import { i18n } from '../i18n';
import { displayName } from '../names';
import { loadOverrides } from '../shortcuts';
import {
  createDraftSession,
  flushAllDrafts,
  forgetAllDrafts,
  loadTabsMeta,
  saveTabsMeta,
  type Draft,
  type DraftSession,
} from '../storage/draft';
import { loadRecentFiles } from '../storage/recent';
import { currentTheme, subscribeTheme } from '../theme';
import { toast } from '../ui/toast';
import { createImageDecoder } from '../workers/image-decoder';
import { createRetouchSolvers } from '../workers/retouch-solver';
import { MAX_TABS, nextActiveAfterClose, nextTabId, reorderTabs, shouldReuseTab } from './state';

export interface TabInfo {
  id: number;
  name: string | null;
  dirty: boolean;
  untouched: boolean;
}

export interface TabSession {
  readonly id: number;
  readonly editor: Editor;
  readonly fontSources: FontSources;
  readonly draft: DraftSession;
  dispose(): void;
}

export interface TabsSnapshot {
  tabs: readonly TabInfo[];
  activeId: number;
  active: TabSession;
}

function sameTabList(a: readonly TabInfo[], b: readonly TabInfo[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (x.id !== y.id || x.name !== y.name || x.dirty !== y.dirty || x.untouched !== y.untouched) return false;
  }
  return true;
}

/**
 * 管理当前窗口内的多个文档标签页。
 * 所有标签共用同一份 CanvasKit WASM 和画布容器，各自持有独立的 Editor（含 DocStore、撤销栈、AssetStore、选区、视口）和草稿槽。
 */
export class TabsManager {
  private readonly ck: CanvasKit;
  private sessions: TabSession[] = [];
  private activeId: number;
  private snapshot: TabsSnapshot;
  private readonly listeners = new Set<() => void>();
  private readonly sessionCreatedListeners = new Set<(session: TabSession) => void>();
  private readonly offFileState: () => void;
  private disposed = false;

  private constructor(ck: CanvasKit, initial: TabSession[], activeId: number) {
    this.ck = ck;
    this.sessions = initial;
    this.activeId = activeId;
    const active = this.findSession(activeId) ?? this.sessions[0]!;
    this.activeId = active.id;
    setActiveFileEditor(active.editor);
    this.snapshot = this.buildSnapshot(active);

    this.offFileState = (() => {
      // 文件名、未保存标记变动时同步标签栏并保存标签清单
      let timer = 0;
      const onChange = (): void => {
        if (this.disposed) return;
        this.refreshSnapshot();
        clearTimeout(timer);
        timer = window.setTimeout(() => this.persistMeta(), 50);
      };
      // 由 files.ts 的监听器统一触发
      const off = subscribeFiles(onChange);
      return () => {
        clearTimeout(timer);
        off();
      };
    })();

    registerTabOpener({
      focusIfOpen: async (handle) => {
        for (const session of this.sessions) {
          const existing = fileHandleOf(session.editor);
          if (!existing) continue;
          if (isDesktopHandle(existing) && isDesktopHandle(handle)) {
            if (existing.desktopToken === handle.desktopToken) {
              this.activate(session.id);
              return true;
            }
            continue;
          }
          if (existing === handle || (await existing.isSameEntry?.(handle))) {
            this.activate(session.id);
            return true;
          }
        }
        return false;
      },
      acquireTarget: (current) => {
        const currentSession = this.sessions.find((s) => s.editor === current) ?? this.active;
        const info = this.infoOf(currentSession);
        if (shouldReuseTab(info)) {
          return { editor: currentSession.editor, cancel: () => undefined };
        }
        if (this.sessions.length >= MAX_TABS) {
          toast(i18n.t('tab.maxTabs', { max: MAX_TABS }), 'warning');
          return { editor: currentSession.editor, cancel: () => undefined };
        }
        const previousId = this.activeId;
        const created = this.createAndAppendSession(null, null);
        this.activate(created.id);
        return {
          editor: created.editor,
          cancel: () => {
            if (this.sessions.some((s) => s.id === created.id)) {
              void this.closeTab(created.id, { force: true, fallbackId: previousId });
            }
          },
        };
      },
    });

    this.persistMeta();
  }

  static async create(): Promise<TabsManager> {
    const saved = loadTabsMeta();
    const initialList = saved?.tabs ?? [{ id: 1, name: null }];
    const [ck, drafts] = await Promise.all([
      loadCanvasKit(wasmUrl),
      Promise.all(initialList.map((meta) => createDraftSession(meta.id).load())),
    ]);
    // 共享已加载好的 CanvasKit 实例化各个初始标签页
    const manager = new TabsManager(
      ck,
      initialList.map((meta, index) =>
        buildSession(ck, meta.id, createDraftSession(meta.id), drafts[index] ?? null, meta.name),
      ),
      saved?.activeId ?? initialList[0]!.id,
    );
    // 给初始标签也补上多标签命令
    for (const session of manager.sessions) manager.registerTabCommands(session);
    if (supportsRecentFiles()) void loadRecentFiles();
    return manager;
  }

  private findSession(id: number): TabSession | undefined {
    return this.sessions.find((s) => s.id === id);
  }

  get active(): TabSession {
    return this.findSession(this.activeId) ?? this.sessions[0]!;
  }

  get allSessions(): readonly TabSession[] {
    return this.sessions;
  }

  getSnapshot = (): TabsSnapshot => {
    return this.snapshot;
  };

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** 当已有或新创建的标签需要外部（如桌面端桥接）注册命令时订阅 */
  onSessionCreated(listener: (session: TabSession) => void): () => void {
    this.sessionCreatedListeners.add(listener);
    for (const session of this.sessions) listener(session);
    return () => this.sessionCreatedListeners.delete(listener);
  }

  private infoOf(session: TabSession): TabInfo {
    const st = fileStateOf(session.editor);
    return {
      id: session.id,
      name: st.name,
      dirty: st.dirty,
      untouched: isTabUntouched(session.editor),
    };
  }

  private buildSnapshot(active: TabSession): TabsSnapshot {
    return {
      tabs: this.sessions.map((s) => this.infoOf(s)),
      activeId: active.id,
      active,
    };
  }

  private refreshSnapshot(): void {
    const active = this.active;
    const nextTabs = this.sessions.map((s) => this.infoOf(s));
    if (
      this.snapshot.active === active &&
      this.snapshot.activeId === active.id &&
      sameTabList(this.snapshot.tabs, nextTabs)
    ) {
      return;
    }
    this.snapshot = { tabs: nextTabs, activeId: active.id, active };
    for (const listener of [...this.listeners]) listener();
  }

  private persistMeta(): void {
    if (this.disposed) return;
    saveTabsMeta({
      activeId: this.activeId,
      tabs: this.sessions.map((s) => ({ id: s.id, name: fileStateOf(s.editor).name })),
    });
  }

  private registerTabCommands(session: TabSession): void {
    session.editor.commands
      .register({ id: 'file.newTab', run: () => void this.newBlankTab() })
      .register({ id: 'file.closeTab', run: () => void this.closeTab(this.activeId) });
    for (const listener of [...this.sessionCreatedListeners]) listener(session);
  }

  private createAndAppendSession(draft: Draft | null, name: string | null): TabSession {
    const id = nextTabId(this.sessions.map((s) => s.id));
    const draftSession = createDraftSession(id);
    const session = buildSession(this.ck, id, draftSession, draft, name);
    this.sessions = [...this.sessions, session];
    this.registerTabCommands(session);
    return session;
  }

  activate(id: number): void {
    if (this.disposed) return;
    const next = this.findSession(id);
    if (!next) return;
    if (this.activeId !== id) {
      const current = this.findSession(this.activeId);
      // 切走前把正在输入的文本框落进文档，避免残留半截编辑态
      current?.editor.setTool('select');
      this.activeId = id;
      next.editor.keymap.setOverrides(loadOverrides());
      setActiveFileEditor(next.editor);
      if (import.meta.env.DEV) (window as unknown as { shiba: Editor }).shiba = next.editor;
    }
    this.refreshSnapshot();
    this.persistMeta();
  }

  newBlankTab(): TabSession | null {
    if (this.disposed) return null;
    if (this.sessions.length >= MAX_TABS) {
      toast(i18n.t('tab.maxTabs', { max: MAX_TABS }), 'warning');
      return null;
    }
    const created = this.createAndAppendSession(null, null);
    this.activate(created.id);
    return created;
  }

  cycleTab(delta: 1 | -1): void {
    if (this.sessions.length <= 1) return;
    const index = this.sessions.findIndex((s) => s.id === this.activeId);
    if (index < 0) return;
    const next = this.sessions[(index + delta + this.sessions.length) % this.sessions.length]!;
    this.activate(next.id);
  }

  activateByIndex(index: number): void {
    if (this.sessions.length === 0) return;
    const clamped = Math.max(0, Math.min(index, this.sessions.length - 1));
    this.activate(this.sessions[clamped]!.id);
  }

  moveTab(fromId: number, toId: number): void {
    const next = reorderTabs(this.sessions, fromId, toId);
    if (next.every((s, i) => s === this.sessions[i])) return;
    this.sessions = next;
    this.refreshSnapshot();
    this.persistMeta();
  }

  async closeTab(id: number, options: { force?: boolean; fallbackId?: number } = {}): Promise<boolean> {
    if (this.disposed) return false;
    const closing = this.findSession(id);
    if (!closing) return false;
    const st = fileStateOf(closing.editor);
    if (!options.force && st.dirty) {
      const shown = st.name ?? i18n.t('file.untitled');
      const bridge = desktopBridge();
      if (bridge) {
        const choice = await bridge.askUnsaved(i18n.t('desktop.closeMessage', { name: shown }));
        if (choice === 'cancel') return false;
        if (choice === 'save') {
          this.activate(closing.id);
          await saveDocument(closing.editor);
          if (fileStateOf(closing.editor).dirty) return false;
        }
      } else {
        if (!window.confirm(i18n.t('tab.closeConfirm', { name: shown }))) return false;
      }
    }

    if (this.sessions.length <= 1) {
      // 最后一个标签被关掉时，用一个新的空白标签顶替，保证界面始终有可编辑的画布
      const fresh = this.createAndAppendSession(null, null);
      this.sessions = this.sessions.filter((s) => s.id !== closing.id);
      this.activeId = fresh.id;
      setActiveFileEditor(fresh.editor);
      if (import.meta.env.DEV) (window as unknown as { shiba: Editor }).shiba = fresh.editor;
      closing.dispose();
      await closing.draft.forget().catch((error: unknown) => console.warn(error));
      this.refreshSnapshot();
      this.persistMeta();
      return true;
    }

    const fallback =
      options.fallbackId !== undefined &&
      options.fallbackId !== closing.id &&
      this.sessions.some((s) => s.id === options.fallbackId)
        ? options.fallbackId
        : nextActiveAfterClose(this.sessions, this.activeId, closing.id);
    this.sessions = this.sessions.filter((s) => s.id !== closing.id);
    if (fallback !== null) {
      const next = this.findSession(fallback) ?? this.sessions[0]!;
      this.activeId = next.id;
      setActiveFileEditor(next.editor);
      if (import.meta.env.DEV) (window as unknown as { shiba: Editor }).shiba = next.editor;
    }
    closing.dispose();
    await closing.draft.forget().catch((error: unknown) => console.warn(error));
    this.refreshSnapshot();
    this.persistMeta();
    return true;
  }

  hasAnyDirty(): boolean {
    return this.sessions.some((s) => fileStateOf(s.editor).dirty);
  }

  dirtyTabs(): TabSession[] {
    return this.sessions.filter((s) => fileStateOf(s.editor).dirty);
  }

  async flushAll(): Promise<void> {
    await flushAllDrafts();
  }

  async forgetAll(): Promise<void> {
    await forgetAllDrafts(this.sessions.map((s) => s.id));
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    registerTabOpener(null);
    this.offFileState();
    setActiveFileEditor(null);
    for (const session of this.sessions) session.dispose();
    this.sessions = [];
    this.listeners.clear();
    this.sessionCreatedListeners.clear();
  }
}

/** 从 files.ts 订阅任意文件状态变动（抽成局部辅助便于清晰管理） */
function subscribeFiles(listener: () => void): () => void {
  return onFileStateChangeProxy(listener);
}

function buildSession(
  ck: CanvasKit,
  id: number,
  draftSession: DraftSession,
  draft: Draft | null,
  persistedName: string | null,
): TabSession {
  const assets = new AssetStore();
  if (draft) assets.replaceAll(draft.assets);
  const store = DocStore.fromJSON(draft?.document ?? createStarterDocument());
  const editor = createEditor({ ck, store, assets, theme: currentTheme().canvas, defaultFonts: DEFAULT_FONTS });
  registerFonts(editor.fonts);
  registerDocumentFonts(editor.fonts, assets);
  const fontSources = attachFontSources(editor);
  // 链接的图片：打开文档、切回窗口时看原图改过没有（见 links/monitor.ts）
  const links = attachLinkMonitor(editor, (report) => reportLinks(editor, report));
  editor.images.decoder = createImageDecoder();
  const retouchSolvers = createRetouchSolvers();
  editor.poissonSolver = retouchSolvers.poisson;
  editor.inpaintSolver = retouchSolvers.inpaint;
  editor.keymap.setOverrides(loadOverrides());
  editor.labelOf = (node) => displayName(node, i18n.t.bind(i18n), store);

  initFileRecord(editor, {
    name: persistedName,
    dirty: false,
    untouched: !draft && persistedName === null,
  });

  const rerender = (): void => editor.requestRender();
  i18n.on('languageChanged', rerender);
  const offTheme = subscribeTheme(() => editor.setTheme(currentTheme().canvas));
  const stopDraft = draftSession.startAutosave(store, assets);
  const offChanges = trackChanges(store, editor);

  return {
    id,
    editor,
    fontSources,
    draft: draftSession,
    dispose() {
      fontSources.dispose();
      links.dispose();
      stopDraft();
      offChanges();
      offTheme();
      i18n.off('languageChanged', rerender);
      editor.dispose();
    },
  };
}

export async function createTabsManager(): Promise<TabsManager> {
  return TabsManager.create();
}
