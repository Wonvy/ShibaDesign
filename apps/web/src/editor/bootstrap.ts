import wasmUrl from 'canvaskit-wasm/bin/canvaskit.wasm?url';
import { AssetStore, DocStore } from '@shiba/core';
import { createEditor, type Editor } from '@shiba/editor';
import { loadCanvasKit } from '@shiba/renderer';
import { createStarterDocument, supportsRecentFiles, trackChanges } from '../files';
import { loadRecentFiles } from '../storage/recent';
import { attachFontSources } from '../font-sources';
import { DEFAULT_FONTS, registerDocumentFonts, registerFonts } from '../fonts';
import { i18n } from '../i18n';
import { displayName } from '../names';
import { loadOverrides } from '../shortcuts';
import { enableDraftAutosave, loadDraft } from '../storage/draft';
import { currentTheme, subscribeTheme } from '../theme';
import { createImageDecoder } from '../workers/image-decoder';
import { createRetouchSolvers } from '../workers/retouch-solver';

/** 建好的编辑器和收拾它的办法 */
export interface AppInstance {
  editor: Editor;
  /** 停掉自动保存和各种监听，释放编辑器 */
  dispose(): void;
}

/** 加载渲染引擎、恢复上次的草稿，并创建编辑器 */
export async function createApp(): Promise<AppInstance> {
  const [ck, draft] = await Promise.all([loadCanvasKit(wasmUrl), loadDraft()]);
  const assets = new AssetStore();
  if (draft) assets.replaceAll(draft.assets);
  const store = DocStore.fromJSON(draft?.document ?? createStarterDocument());
  const editor = createEditor({ ck, store, assets, theme: currentTheme().canvas, defaultFonts: DEFAULT_FONTS });
  registerFonts(editor.fonts);
  // 文档里自带的字体（打开 PDF 时带来的内嵌字体）从资源库里取
  registerDocumentFonts(editor.fonts, assets);
  // 本机装的字体、文档里带的字体文件（见 font-sources.ts）
  const fontSources = attachFontSources(editor);
  // 大图的代理图在 Worker 里解码，不卡界面
  editor.images.decoder = createImageDecoder();
  // 修补工具的泊松融合和内容识别填充共用一个懒加载 Worker，不卡界面
  const retouchSolvers = createRetouchSolvers();
  editor.poissonSolver = retouchSolvers.poisson;
  editor.inpaintSolver = retouchSolvers.inpaint;
  // 用户在快捷键表里改过的快捷键
  editor.keymap.setOverrides(loadOverrides());

  // 内核不产生给人看的文字，节点的默认名由界面层按当前语言生成
  editor.labelOf = (node) => displayName(node, i18n.t.bind(i18n), store);
  const rerender = (): void => editor.requestRender();
  i18n.on('languageChanged', rerender);
  const offTheme = subscribeTheme(() => editor.setTheme(currentTheme().canvas));
  const stopDraft = enableDraftAutosave(store, assets);
  const offChanges = trackChanges(store);
  // 文件菜单的"打开最近"：只在能拿到文件句柄的浏览器里有
  if (supportsRecentFiles()) void loadRecentFiles();

  return {
    editor,
    dispose() {
      fontSources.dispose();
      stopDraft();
      offChanges();
      offTheme();
      i18n.off('languageChanged', rerender);
      editor.dispose();
    },
  };
}
