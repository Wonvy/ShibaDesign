import type { CanvasKit } from 'canvaskit-wasm';
import { AssetStore, DocStore, artboards, slides, type Asset, type DocumentData, type NodeId } from '@shiba/core';
import { createEditor, relayoutAll } from '@shiba/editor';
import type { Bitmap } from '@shiba/renderer';
import { DEFAULT_FONTS, registerFonts } from '../fonts';
import { currentTheme } from '../theme';

/**
 * 文档的"封面"：第一页幻灯片，没有幻灯片时是第一张画板。
 * 一张画板都没有、东西都直接画在画布上时是整个页面（画的时候按画出来的范围裁，见 COVER_OPTIONS）；
 * 以前这种文件存出来没有缩略图，"打开最近"和资源管理器里都只能显示图标。页面上什么也看不见时是 null
 */
export function coverOf(store: DocStore): NodeId | null {
  const board = slides(store)[0]?.id ?? artboards(store)[0]?.id;
  if (board) return board;
  return store.children(store.root.id).some((node) => node.visible) ? store.root.id : null;
}

/** 画封面用的选项：封面是整个页面时按画出来的范围（连同描边、阴影）裁；画板总是按自己的大小，不受影响 */
export const COVER_OPTIONS = { useDrawnBounds: true } as const;

/** 把位图编码成 PNG */
export async function bitmapToPng(bitmap: Bitmap): Promise<Blob | null> {
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  canvas.getContext('2d')?.putImageData(new ImageData(bitmap.data, bitmap.width, bitmap.height), 0, 0);
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
}

/**
 * 给一份没有打开的文档画封面的缩略图（模板的预览用）：临时建一个不挂载的编辑器，等字体加载完再画，画完就扔掉。
 * 字体文件浏览器已经缓存过，第二次很快
 */
export async function documentThumbnail(
  ck: CanvasKit,
  document: DocumentData,
  assets: readonly Asset[],
  maxSize: number,
): Promise<Blob | null> {
  const store = DocStore.fromJSON(document);
  const assetStore = new AssetStore();
  assetStore.replaceAll([...assets]);
  const editor = createEditor({
    ck,
    store,
    assets: assetStore,
    theme: currentTheme().canvas,
    defaultFonts: DEFAULT_FONTS,
  });
  try {
    registerFonts(editor.fonts);
    const cover = coverOf(store);
    if (!cover) return null;
    await editor.fontsReady(cover);
    // 模板里自动布局的位置是估的，按加载好的字体排一次再画
    relayoutAll(editor);
    const bitmap = editor.renderThumbnail(cover, maxSize, maxSize, COVER_OPTIONS);
    return bitmap ? await bitmapToPng(bitmap) : null;
  } finally {
    editor.dispose();
  }
}
