import {
  applyImageLook,
  createNode,
  imageLookOf,
  nextSeq,
  rectCenter,
  translation,
  type ImageFill,
  type ImageFit,
  type ImageLook,
  type ImageMatte,
  type NodeId,
  type Point,
  type Rect,
  type SceneNode,
} from '@shiba/core';
import type { Editor } from '../editor';
import { localOrigin } from '../ops';
import type { Command } from './command';

/** 放进画板的图片最多占画板的这个比例，再大就等比缩小 */
const MAX_COVERAGE = 0.8;

/**
 * 把资源库里的一张图片放到画布上。
 * 图片不是单独的节点类型：放上去的是一个用这张图片作填充的矩形，之后可以改圆角、换成别的形状作蒙版。
 */
export const placeImage: Command<{ assetId: string; at?: Point }> = {
  id: 'image.place',
  enabled: (editor, args) => editor.assets.has(args.assetId),
  run(editor, { assetId, at }) {
    const meta = editor.assets.meta(assetId);
    if (!meta) return;
    const { store } = editor;

    const center = at ?? defaultCenter(editor);
    const container = editor.containerAt(center);
    let width = meta.width;
    let height = meta.height;
    if (container.type === 'artboard') {
      const limit = Math.min(
        (container.size[0] * MAX_COVERAGE) / width,
        (container.size[1] * MAX_COVERAGE) / height,
        1,
      );
      width *= limit;
      height *= limit;
    }
    const rect: Rect = { x: center.x - width / 2, y: center.y - height / 2, w: width, h: height };
    const origin = localOrigin(store, container.id, rect);

    const node = createNode('rect', {
      parent: container.id,
      index: store.indexOnTop(container.id),
      seq: nextSeq(store, 'rect'),
      ...(meta.name ? { name: stripExtension(meta.name) } : {}),
      transform: translation(origin.x, origin.y),
      size: [width, height],
      fill: { type: 'image', assetId, fit: 'cover' },
      stroke: null,
      cornerRadius: 0,
    });
    store.transact('place image', (tx) => tx.create(node));
    store.sealHistory();
    editor.setTool('select');
    editor.select([node.id]);
  },
};

/** 把选中形状的填充换成一张图片 */
export const setImageFill: Command<{ assetId: string; fit?: ImageFit }> = {
  id: 'image.setFill',
  enabled: (editor, args) => editor.assets.has(args.assetId) && editor.selectedNodes().some(canHoldImage),
  run(editor, { assetId, fit }) {
    editor.updateSelection('image fill', (node) => {
      if (!canHoldImage(node)) return null;
      const current = 'fill' in node && node.fill?.type === 'image' ? node.fill.fit : 'cover';
      return { fill: { type: 'image', assetId, fit: fit ?? current } };
    });
    editor.store.sealHistory();
  },
};

/**
 * 复制调整、粘贴调整：把一张图片的调色、曲线、锐化模糊、滤镜搬到别的图片上，图片本身和它在形状里的缩放、
 * 位置不动（"复制属性"会连图片一起换）。和复制属性一样只记在编辑器里，不碰系统剪贴板。
 * `ids` 省略时是选中的对象；浮动的图片调整面板钉住了一张图时传它
 */
const copiedLooks = new WeakMap<Editor, ImageLook>();

function imageFillOf(node: SceneNode | null | undefined): ImageFill | null {
  return node && 'fill' in node && node.fill?.type === 'image' ? node.fill : null;
}

function targets(editor: Editor, ids: readonly NodeId[] | undefined): SceneNode[] {
  return ids ? ids.flatMap((id) => editor.store.get(id) ?? []) : editor.selectedNodes();
}

export const copyImageAdjustments: Command<{ ids?: readonly NodeId[] } | undefined> = {
  id: 'image.copyAdjustments',
  enabled: (editor, args) => targets(editor, args?.ids).some((n) => imageFillOf(n) !== null),
  run(editor, args) {
    const fill = targets(editor, args?.ids)
      .map(imageFillOf)
      .find((f) => f !== null);
    if (fill) copiedLooks.set(editor, imageLookOf(fill));
  },
};

export const pasteImageAdjustments: Command<{ ids?: readonly NodeId[] } | undefined> = {
  id: 'image.pasteAdjustments',
  enabled: (editor, args) => copiedLooks.has(editor) && targets(editor, args?.ids).some((n) => imageFillOf(n) !== null),
  run(editor, args) {
    const look = copiedLooks.get(editor);
    if (!look) return;
    const nodes = targets(editor, args?.ids);
    editor.store.transact('paste adjustments', (tx) => {
      for (const node of nodes) {
        const fill = imageFillOf(node);
        if (fill) tx.update(node.id, { fill: applyImageLook(fill, look) });
      }
    });
    editor.store.sealHistory();
  },
};

/**
 * 设置或去掉去背景的蒙版：去背景算好以后、隐藏或显示蒙版、去掉蒙版都走它，一次是一步撤销。
 * 蒙版图片要先放进资源库。`ids` 省略时是选中的对象
 */
export const setImageMatte: Command<{ ids?: readonly NodeId[]; matte: ImageMatte | null }> = {
  id: 'image.matte',
  enabled: (editor, args) =>
    targets(editor, args?.ids).some((n) => imageFillOf(n) !== null) &&
    (!args?.matte || editor.assets.has(args.matte.assetId)),
  run(editor, { ids, matte }) {
    const nodes = targets(editor, ids);
    editor.store.transact(matte ? 'image matte' : 'remove matte', (tx) => {
      for (const node of nodes) {
        const fill = imageFillOf(node);
        if (!fill) continue;
        if (matte) tx.update(node.id, { fill: { ...fill, matte } });
        else if (fill.matte) {
          const { matte: _gone, ...rest } = fill;
          tx.update(node.id, { fill: rest });
        }
      }
    });
    editor.store.sealHistory();
  },
};

/** 有没有复制过调整（界面上决定"粘贴调整"能不能点） */
export function hasCopiedImageAdjustments(editor: Editor): boolean {
  return copiedLooks.has(editor);
}

/** 形状类节点和画框才能用图片作填充；画板和文本目前只支持纯色 */
function canHoldImage(node: { type: string }): boolean {
  return ['rect', 'ellipse', 'polygon', 'path', 'boolean', 'frame'].includes(node.type);
}

/** 没指定位置时：放在当前画板的中央；没有画板就放在视口中央 */
function defaultCenter(editor: Editor): Point {
  const board = editor.activeArtboard;
  if (board) return rectCenter(editor.geometry.worldBounds(board));
  return editor.screenToWorld(editor.viewport.width / 2, editor.viewport.height / 2);
}

function stripExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  return (dot > 0 ? name.slice(0, dot) : name).slice(0, 80);
}
