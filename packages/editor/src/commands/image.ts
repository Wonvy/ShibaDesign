import {
  MAX_LOCAL_ADJUSTMENTS,
  applyImageLook,
  createId,
  createNode,
  imageLookOf,
  keysBetween,
  matteSize,
  matteToRgba,
  nextSeq,
  rectCenter,
  refineMatte,
  translation,
  type ImageFill,
  type ImageFit,
  type ImageLink,
  type ImageLocalAdjustment,
  type ImageLook,
  type ImageMatte,
  type NodeId,
  type Point,
  type Rect,
  type SceneNode,
} from '@shiba/core';
import type { Editor } from '../editor';
import { localOrigin } from '../ops';
import {
  commitRetouchSurface,
  createRetouchSurface,
  imageTargetOf,
  readComposedPixels,
  sharedRetouchCollector,
} from '../tools/image-retouch';
import type { Command } from './command';

/** 放进画板的图片最多占画板的这个比例，再大就等比缩小 */
const MAX_COVERAGE = 0.8;

/**
 * 把资源库里的一张图片放到画布上。
 * 图片不是单独的节点类型：放上去的是一个用这张图片作填充的矩形，之后可以改圆角、换成别的形状作蒙版。
 */
export const placeImage: Command<{ assetId: string; at?: Point; link?: ImageLink }> = {
  id: 'image.place',
  enabled: (editor, args) => editor.assets.has(args.assetId),
  run(editor, { assetId, at, link }) {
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
      fill: { type: 'image', assetId, fit: 'cover', ...(link ? { link } : {}) },
      stroke: null,
      cornerRadius: 0,
    });
    store.transact('place image', (tx) => tx.create(node));
    store.sealHistory();
    editor.setTool('select');
    editor.select([node.id]);
  },
};

/** 把选中形状（或指定的 ids）的填充换成一张图片 */
export const setImageFill: Command<{ assetId: string; ids?: readonly NodeId[]; fit?: ImageFit; link?: ImageLink }> = {
  id: 'image.setFill',
  enabled: (editor, args) => editor.assets.has(args.assetId) && targets(editor, args.ids).some(canHoldImage),
  run(editor, { assetId, ids, fit, link }) {
    if (ids) {
      const nodes = targets(editor, ids).filter(canHoldImage);
      if (nodes.length === 0) return;
      editor.store.transact('image fill', (tx) => {
        for (const node of nodes) {
          const current = 'fill' in node && node.fill?.type === 'image' ? node.fill.fit : 'cover';
          tx.update(node.id, { fill: { type: 'image', assetId, fit: fit ?? current, ...(link ? { link } : {}) } });
        }
      });
      editor.store.sealHistory();
      editor.setTool('select');
      editor.select(nodes.map((n) => n.id));
      return;
    }
    editor.updateSelection('image fill', (node) => {
      if (!canHoldImage(node)) return null;
      const current = 'fill' in node && node.fill?.type === 'image' ? node.fill.fit : 'cover';
      return { fill: { type: 'image', assetId, fit: fit ?? current, ...(link ? { link } : {}) } };
    });
    editor.store.sealHistory();
  },
};

/** 文档里链接到某个原图的图片（编号相同） */
function linkedTo(editor: Editor, linkId: string): { id: NodeId; fill: ImageFill }[] {
  const out: { id: NodeId; fill: ImageFill }[] = [];
  for (const node of editor.store.all()) {
    const fill = imageFillOf(node);
    if (fill?.link?.id === linkId) out.push({ id: node.id, fill });
  }
  return out;
}

/**
 * 链接的原图改过了，换成新的那张：链接到它的图片都换（一步撤销），调色、滤镜、在形状里的位置都留着。
 * 新图要先放进资源库（assetId），hash 是原图新内容的指纹
 */
export const updateImageLink: Command<{ linkId: string; assetId: string; hash: string }> = {
  id: 'image.updateLink',
  enabled: (editor, args) => editor.assets.has(args.assetId) && linkedTo(editor, args.linkId).length > 0,
  run(editor, { linkId, assetId, hash }) {
    const targets = linkedTo(editor, linkId);
    editor.store.transact('update link', (tx) => {
      for (const { id, fill } of targets) {
        tx.update(id, { fill: { ...fill, assetId, link: { ...fill.link!, hash } } });
      }
    });
    editor.store.sealHistory();
  },
};

/** 重新链接：链接到某个原图的图片都换成另一个文件（新的链接和图片） */
export const relinkImage: Command<{ linkId: string; link: ImageLink; assetId: string }> = {
  id: 'image.relink',
  enabled: (editor, args) => editor.assets.has(args.assetId) && linkedTo(editor, args.linkId).length > 0,
  run(editor, { linkId, link, assetId }) {
    const targets = linkedTo(editor, linkId);
    editor.store.transact('relink image', (tx) => {
      for (const { id, fill } of targets) tx.update(id, { fill: { ...fill, assetId, link } });
    });
    editor.store.sealHistory();
  },
};

/**
 * 嵌入：去掉链接，图片就是文档里存的那张（以后原图怎么改都不管了）。给了 linkId 时是链接到它的所有图片，
 * 不给时是选中的图片
 */
export const embedImage: Command<{ linkId?: string } | undefined> = {
  id: 'image.embed',
  enabled: (editor, args) =>
    args?.linkId
      ? linkedTo(editor, args.linkId).length > 0
      : editor.selectedNodes().some((node) => imageFillOf(node)?.link !== undefined),
  run(editor, args) {
    const targets = args?.linkId
      ? linkedTo(editor, args.linkId)
      : editor.selectedNodes().flatMap((node) => {
          const fill = imageFillOf(node);
          return fill?.link ? [{ id: node.id, fill }] : [];
        });
    editor.store.transact('embed image', (tx) => {
      for (const { id, fill } of targets) {
        const { link: _link, ...rest } = fill;
        tx.update(id, { fill: rest });
      }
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

// ───────────── 无损修补层（隐藏对比 / 清除恢复原图） ─────────────

/** 切换修补层的显示/隐藏（用于随时对比原图），一步撤销 */
export const toggleImageRetouch: Command<{ ids?: readonly NodeId[] } | undefined> = {
  id: 'image.retouch.toggle',
  enabled: (editor, args) => targets(editor, args?.ids).some((n) => imageFillOf(n)?.retouch !== undefined),
  run(editor, args) {
    const nodes = targets(editor, args?.ids);
    const first = nodes.map(imageFillOf).find((f) => f?.retouch !== undefined);
    if (!first?.retouch) return;
    const hide = !first.retouch.hidden;
    editor.store.transact(hide ? 'hide retouch' : 'show retouch', (tx) => {
      for (const node of nodes) {
        const fill = imageFillOf(node);
        if (!fill?.retouch) continue;
        const { hidden: _h, ...rest } = fill.retouch;
        tx.update(node.id, { fill: { ...fill, retouch: hide ? { ...rest, hidden: true } : rest } });
      }
    });
    editor.store.sealHistory();
  },
};

/** 清除修补层（一键恢复原图，不伤原图资源），一步撤销 */
export const clearImageRetouch: Command<{ ids?: readonly NodeId[] } | undefined> = {
  id: 'image.retouch.clear',
  enabled: (editor, args) => targets(editor, args?.ids).some((n) => imageFillOf(n)?.retouch !== undefined),
  run(editor, args) {
    const nodes = targets(editor, args?.ids);
    editor.store.transact('clear retouch', (tx) => {
      for (const node of nodes) {
        const fill = imageFillOf(node);
        if (!fill?.retouch) continue;
        const { retouch: _gone, ...rest } = fill;
        tx.update(node.id, { fill: rest });
      }
    });
    editor.store.sealHistory();
  },
};

// ───────────── 像素选区操作（取消、反选、羽化、扩缩、细化、转无损蒙版、提取新图层） ─────────────

/** 把单通道灰度数组双线性缩放到目标宽高 */
function resizeAlpha(src: Uint8Array, sw: number, sh: number, dw: number, dh: number): Uint8Array {
  if (sw === dw && sh === dh) return new Uint8Array(src);
  const out = new Uint8Array(dw * dh);
  const fx = sw / dw;
  const fy = sh / dh;
  for (let y = 0; y < dh; y++) {
    const sy = Math.min(sh - 1, Math.max(0, (y + 0.5) * fy - 0.5));
    const y0 = Math.floor(sy);
    const y1 = Math.min(sh - 1, y0 + 1);
    const ty = sy - y0;
    for (let x = 0; x < dw; x++) {
      const sx = Math.min(sw - 1, Math.max(0, (x + 0.5) * fx - 0.5));
      const x0 = Math.floor(sx);
      const x1 = Math.min(sw - 1, x0 + 1);
      const tx = sx - x0;
      const top = src[y0 * sw + x0]! * (1 - tx) + src[y0 * sw + x1]! * tx;
      const bottom = src[y1 * sw + x0]! * (1 - tx) + src[y1 * sw + x1]! * tx;
      out[y * dw + x] = Math.round(top * (1 - ty) + bottom * ty);
    }
  }
  return out;
}

/** 读出节点当前未隐藏的蒙版透明度通道（缩放到指定 mw × mh）；没有蒙版时返回 null */
function readExistingMatteAlpha(editor: Editor, fill: ImageFill, mw: number, mh: number): Uint8Array | null {
  if (!fill.matte || fill.matte.hidden) return null;
  const matteImg = editor.images.get(fill.matte.assetId);
  if (!matteImg) return null;
  const { ck } = editor;
  const surface = ck.MakeSurface(mw, mh);
  if (!surface) return null;
  const canvas = surface.getCanvas();
  canvas.clear(ck.TRANSPARENT);
  const paint = new ck.Paint();
  const shader = matteImg.makeShaderOptions(
    ck.TileMode.Clamp,
    ck.TileMode.Clamp,
    ck.FilterMode.Linear,
    ck.MipmapMode.None,
    [mw / Math.max(1, matteImg.width()), 0, 0, 0, mh / Math.max(1, matteImg.height()), 0, 0, 0, 1],
  );
  paint.setShader(shader);
  canvas.drawRect(ck.LTRBRect(0, 0, mw, mh), paint);
  paint.delete();
  shader.delete();
  const snap = surface.makeImageSnapshot();
  const pixels = snap.readPixels(0, 0, {
    width: mw,
    height: mh,
    colorType: ck.ColorType.RGBA_8888,
    alphaType: ck.AlphaType.Unpremul,
    colorSpace: ck.ColorSpace.SRGB,
  });
  snap.delete();
  surface.delete();
  if (!pixels) return null;
  const alpha = new Uint8Array(mw * mh);
  for (let i = 0; i < alpha.length; i++) alpha[i] = pixels[i * 4 + 3]!;
  return alpha;
}

/** 把单通道蒙版透明度编成 PNG 并放进资源库 */
async function storeMatteAlpha(
  editor: Editor,
  alpha: Uint8Array,
  width: number,
  height: number,
): Promise<string | null> {
  const { ck } = editor;
  const rgba = matteToRgba(alpha);
  const img = ck.MakeImage(
    {
      width,
      height,
      alphaType: ck.AlphaType.Unpremul,
      colorType: ck.ColorType.RGBA_8888,
      colorSpace: ck.ColorSpace.SRGB,
    },
    rgba,
    width * 4,
  );
  if (!img) return null;
  const bytes = img.encodeToBytes();
  img.delete();
  if (!bytes) return null;
  const meta = await editor.assets.add(bytes.slice(), { mime: 'image/png', width, height });
  return meta.id;
}

/**
 * 把当前像素选区应用到图片的去背景无损蒙版（ImageFill.matte）：
 * - mode = 'keep'：只保留选区内容，选区外变透明；
 * - mode = 'erase'：把选区内容擦除变透明，选区外保留。
 * 若图片已有未隐藏的蒙版，会与原蒙版相乘叠加；原图始终不动，可随时隐藏/移除恢复。一步撤销。
 */
export async function applySelectionToMatteAsync(editor: Editor, mode: 'keep' | 'erase'): Promise<boolean> {
  const sel = editor.pixelSelection.current;
  if (!sel) return false;
  const node = editor.store.get(sel.nodeId);
  const fill = imageFillOf(node);
  if (!node || !fill) return false;
  const image = editor.images.get(fill.assetId);
  if (!image) return false;

  const { width: mw, height: mh } = matteSize(image.width(), image.height());
  const resized = resizeAlpha(sel.mask, sel.width, sel.height, mw, mh);
  const existing = readExistingMatteAlpha(editor, fill, mw, mh);
  const nextAlpha = new Uint8Array(mw * mh);
  for (let i = 0; i < nextAlpha.length; i++) {
    const selVal = mode === 'keep' ? resized[i]! : 255 - resized[i]!;
    nextAlpha[i] = existing ? Math.round((existing[i]! * selVal) / 255) : selVal;
  }

  const assetId = await storeMatteAlpha(editor, nextAlpha, mw, mh);
  if (!assetId) return false;
  const latestNode = editor.store.get(sel.nodeId);
  const latestFill = imageFillOf(latestNode);
  if (!latestNode || !latestFill) return false;

  const keep = mode === 'keep';
  editor.store.transact(keep ? 'keep selection' : 'erase selection', (tx) => {
    tx.update(sel.nodeId, { fill: { ...latestFill, matte: { assetId } } });
  });
  editor.store.sealHistory();
  editor.pixelSelection.clear();
  return true;
}

/**
 * 按当前像素选区提取成一个新的独立图片图层（类似 PS 的"通过拷贝的图层" Ctrl+J）：
 * 原节点完全不动，新节点叠在原节点正上方，共用同一张原图（及修补层、调色）并挂上选区对应的无损蒙版。一步撤销。
 */
export async function extractSelectionToLayerAsync(editor: Editor): Promise<NodeId | null> {
  const sel = editor.pixelSelection.current;
  if (!sel) return null;
  const node = editor.store.get(sel.nodeId);
  const fill = imageFillOf(node);
  if (!node || !fill || !node.parent) return null;
  const image = editor.images.get(fill.assetId);
  if (!image) return null;

  const { width: mw, height: mh } = matteSize(image.width(), image.height());
  const resized = resizeAlpha(sel.mask, sel.width, sel.height, mw, mh);
  const existing = readExistingMatteAlpha(editor, fill, mw, mh);
  const nextAlpha = new Uint8Array(mw * mh);
  for (let i = 0; i < nextAlpha.length; i++) {
    nextAlpha[i] = existing ? Math.round((existing[i]! * resized[i]!) / 255) : resized[i]!;
  }

  const assetId = await storeMatteAlpha(editor, nextAlpha, mw, mh);
  if (!assetId) return null;
  const latest = editor.store.get(sel.nodeId);
  const latestFill = imageFillOf(latest);
  if (!latest || !latestFill || !latest.parent) return null;

  const siblings = editor.store.children(latest.parent);
  const pos = siblings.findIndex((s) => s.id === latest.id);
  const afterKey = pos >= 0 && pos + 1 < siblings.length ? siblings[pos + 1]!.index : null;
  const index = keysBetween(latest.index, afterKey, 1)[0]!;
  const copyId = createId();
  const copy = {
    ...latest,
    id: copyId,
    lineageId: createId(),
    seq: nextSeq(editor.store, latest.type),
    index,
    fill: { ...latestFill, matte: { assetId } },
  } as SceneNode;
  // 组件实例里的成员副本标记不带到新独立图层上
  delete (copy as { source?: unknown }).source;
  delete (copy as { overrides?: unknown }).overrides;

  editor.store.transact('extract selection', (tx) => tx.create(copy));
  editor.store.sealHistory();
  editor.pixelSelection.clear();
  editor.select([copyId]);
  return copyId;
}

export const clearPixelSelection: Command<undefined> = {
  id: 'image.selection.clear',
  enabled: (editor) => editor.pixelSelection.current !== null,
  run(editor) {
    editor.pixelSelection.clear();
  },
};

export const invertPixelSelection: Command<undefined> = {
  id: 'image.selection.invert',
  enabled: (editor) => editor.pixelSelection.current !== null,
  run(editor) {
    editor.pixelSelection.invert();
  },
};

export const featherPixelSelection: Command<{ radius: number }> = {
  id: 'image.selection.feather',
  enabled: (editor, args) => editor.pixelSelection.current !== null && (args?.radius ?? 0) > 0,
  run(editor, args) {
    editor.pixelSelection.feather(args.radius);
  },
};

export const expandPixelSelection: Command<{ delta: number }> = {
  id: 'image.selection.expand',
  enabled: (editor, args) => editor.pixelSelection.current !== null && Math.abs(args?.delta ?? 0) >= 1,
  run(editor, args) {
    editor.pixelSelection.expand(args.delta);
  },
};

/** 按原图颜色用引导滤波细化当前像素选区边缘（复用 core.refineMatte） */
export const refinePixelSelection: Command<undefined> = {
  id: 'image.selection.refine',
  enabled: (editor) => editor.pixelSelection.current !== null,
  run(editor) {
    const sel = editor.pixelSelection.current;
    if (!sel) return;
    const target = imageTargetOf(editor, editor.store.get(sel.nodeId));
    if (!target || target.workWidth !== sel.width || target.workHeight !== sel.height) return;
    const rgba = readComposedPixels(editor, target);
    if (!rgba) return;
    const refined = refineMatte(sel.mask, rgba, sel.width, sel.height);
    editor.pixelSelection.set(sel.nodeId, sel.width, sel.height, refined);
  },
};

export const applySelectionToMatte: Command<{ mode: 'keep' | 'erase' }> = {
  id: 'image.selection.toMatte',
  enabled: (editor) => editor.pixelSelection.current !== null,
  run(editor, args) {
    void applySelectionToMatteAsync(editor, args?.mode ?? 'keep');
  },
};

export const extractSelectionToLayer: Command<undefined> = {
  id: 'image.selection.extract',
  enabled: (editor) => editor.pixelSelection.current !== null,
  run(editor) {
    void extractSelectionToLayerAsync(editor);
  },
};

/** 切换快速蒙版红膜预览（Q 键）：有像素选区或正在编辑局部调整时，用半透明宝石红清晰展示羽化边界 */
export const toggleQuickMask: Command<undefined> = {
  id: 'image.selection.quickMask',
  enabled: (editor) => {
    const state = editor.getState();
    return state.quickMask || editor.pixelSelection.current !== null || state.activeLocalAdjustmentId !== null;
  },
  run(editor) {
    editor.setQuickMask(!editor.getState().quickMask);
  },
};

/**
 * 内容识别填充（Content-Aware Fill）：自动采样当前像素选区周围的健康背景纹理，
 * 经多尺度 PatchMatch + 泊松无缝融合生成补丁，写入无损修补层（ImageFill.retouch）。一步撤销，原图不动。
 */
export async function contentAwareFillSelectionAsync(editor: Editor): Promise<boolean> {
  if (editor.getState().patchBusy) return false;
  const sel = editor.pixelSelection.current;
  if (!sel) return false;
  const target = imageTargetOf(editor, editor.store.get(sel.nodeId));
  if (!target) return false;
  const mask = editor.pixelSelection.maskFor(target.node.id, target.workWidth, target.workHeight);
  if (!mask) return false;
  const composed = readComposedPixels(editor, target);
  if (!composed) return false;

  const { workWidth: w, workHeight: h } = target;
  editor.setPatchBusy(true);
  try {
    const result = await editor.solveInpaint(composed, mask, w, h);
    if (!result) return false;
    const latestTarget = imageTargetOf(editor, editor.store.get(sel.nodeId));
    if (!latestTarget || latestTarget.workWidth !== w || latestTarget.workHeight !== h) return false;
    const surface = createRetouchSurface(editor, latestTarget);
    if (!surface) return false;
    try {
      const { ck } = editor;
      const patchImg = ck.MakeImage(
        {
          width: result.bounds.width,
          height: result.bounds.height,
          alphaType: ck.AlphaType.Unpremul,
          colorType: ck.ColorType.RGBA_8888,
          colorSpace: ck.ColorSpace.SRGB,
        },
        result.rgba,
        result.bounds.width * 4,
      );
      if (!patchImg) return false;
      surface.getCanvas().drawImage(patchImg, result.bounds.x, result.bounds.y, null);
      patchImg.delete();
      const assetId = await commitRetouchSurface(
        editor,
        sel.nodeId,
        surface,
        w,
        h,
        'content aware fill',
        sharedRetouchCollector,
      );
      if (!assetId) return false;
      editor.pixelSelection.clear();
      return true;
    } finally {
      surface.delete();
    }
  } finally {
    editor.setPatchBusy(false);
    editor.requestRender();
  }
}

export const contentAwareFillSelection: Command<undefined> = {
  id: 'image.selection.contentAwareFill',
  enabled: (editor) => editor.pixelSelection.current !== null && !editor.getState().patchBusy,
  run(editor) {
    void contentAwareFillSelectionAsync(editor);
  },
};

/**
 * 把当前羽化像素选区固化为一条无损局部调整（ImageLocalAdjustment），并自动切入该局部调整的编辑状态。
 * 之后调曲线、调色、HSL、高光阴影、滤镜、局部模糊都只作用于这片羽化区域，随时隐藏对比、反选或删除。一步撤销。
 */
export async function createLocalAdjustmentFromSelectionAsync(editor: Editor, name?: string): Promise<string | null> {
  const sel = editor.pixelSelection.current;
  if (!sel) return null;
  const node = editor.store.get(sel.nodeId);
  const fill = imageFillOf(node);
  if (!node || !fill) return null;
  const image = editor.images.get(fill.assetId);
  if (!image) return null;
  if ((fill.localAdjustments?.length ?? 0) >= MAX_LOCAL_ADJUSTMENTS) {
    editor.notice('localAdjustLimit');
    return null;
  }

  const { width: mw, height: mh } = matteSize(image.width(), image.height());
  const resized = resizeAlpha(sel.mask, sel.width, sel.height, mw, mh);
  const maskAssetId = await storeMatteAlpha(editor, resized, mw, mh);
  if (!maskAssetId) return null;

  const latestNode = editor.store.get(sel.nodeId);
  const latestFill = imageFillOf(latestNode);
  if (!latestNode || !latestFill) return null;
  const existing = latestFill.localAdjustments ?? [];
  if (existing.length >= MAX_LOCAL_ADJUSTMENTS) {
    editor.notice('localAdjustLimit');
    return null;
  }

  const item: ImageLocalAdjustment = {
    id: createId(),
    ...(name ? { name } : {}),
    maskAssetId,
  };
  editor.store.transact('add local adjustment', (tx) => {
    tx.update(sel.nodeId, { fill: { ...latestFill, localAdjustments: [...existing, item] } });
  });
  editor.store.sealHistory();
  if (!(editor.selection.length === 1 && editor.selection[0] === sel.nodeId)) editor.select([sel.nodeId]);
  editor.setActiveLocalAdjustment(item.id);
  editor.pixelSelection.clear();
  return item.id;
}

export const createLocalAdjustmentFromSelection: Command<{ name?: string } | undefined> = {
  id: 'image.selection.toLocalAdjustment',
  enabled: (editor) => {
    const sel = editor.pixelSelection.current;
    if (!sel) return false;
    const fill = imageFillOf(editor.store.get(sel.nodeId));
    return fill !== null && (fill.localAdjustments?.length ?? 0) < MAX_LOCAL_ADJUSTMENTS;
  },
  run(editor, args) {
    void createLocalAdjustmentFromSelectionAsync(editor, args?.name);
  },
};

// ───────────── 无损局部调整管理（隐藏对比 / 反选蒙版 / 删除恢复） ─────────────

export const toggleLocalAdjustment: Command<{ ids?: readonly NodeId[]; id: string }> = {
  id: 'image.localAdjustment.toggle',
  enabled: (editor, args) =>
    Boolean(args?.id) &&
    targets(editor, args?.ids).some((n) => imageFillOf(n)?.localAdjustments?.some((it) => it.id === args.id)),
  run(editor, { ids, id }) {
    const nodes = targets(editor, ids);
    const first = nodes.map(imageFillOf).find((f) => f?.localAdjustments?.some((it) => it.id === id));
    const current = first?.localAdjustments?.find((it) => it.id === id);
    if (!current) return;
    const hide = !current.hidden;
    editor.store.transact(hide ? 'hide local adjustment' : 'show local adjustment', (tx) => {
      for (const node of nodes) {
        const fill = imageFillOf(node);
        if (!fill?.localAdjustments) continue;
        const nextList = fill.localAdjustments.map((it) => {
          if (it.id !== id) return it;
          const { hidden: _h, ...rest } = it;
          return hide ? { ...rest, hidden: true } : rest;
        });
        tx.update(node.id, { fill: { ...fill, localAdjustments: nextList } });
      }
    });
    editor.store.sealHistory();
  },
};

export const invertLocalAdjustment: Command<{ ids?: readonly NodeId[]; id: string }> = {
  id: 'image.localAdjustment.invert',
  enabled: (editor, args) =>
    Boolean(args?.id) &&
    targets(editor, args?.ids).some((n) => imageFillOf(n)?.localAdjustments?.some((it) => it.id === args.id)),
  run(editor, { ids, id }) {
    const nodes = targets(editor, ids);
    editor.store.transact('invert local adjustment', (tx) => {
      for (const node of nodes) {
        const fill = imageFillOf(node);
        if (!fill?.localAdjustments) continue;
        const nextList = fill.localAdjustments.map((it) => {
          if (it.id !== id) return it;
          const { invert: _inv, ...rest } = it;
          return it.invert ? rest : { ...rest, invert: true };
        });
        tx.update(node.id, { fill: { ...fill, localAdjustments: nextList } });
      }
    });
    editor.store.sealHistory();
  },
};

export const removeLocalAdjustment: Command<{ ids?: readonly NodeId[]; id: string }> = {
  id: 'image.localAdjustment.remove',
  enabled: (editor, args) =>
    Boolean(args?.id) &&
    targets(editor, args?.ids).some((n) => imageFillOf(n)?.localAdjustments?.some((it) => it.id === args.id)),
  run(editor, { ids, id }) {
    const nodes = targets(editor, ids);
    editor.store.transact('remove local adjustment', (tx) => {
      for (const node of nodes) {
        const fill = imageFillOf(node);
        if (!fill?.localAdjustments) continue;
        const nextList = fill.localAdjustments.filter((it) => it.id !== id);
        if (nextList.length === 0) {
          const { localAdjustments: _gone, ...rest } = fill;
          tx.update(node.id, { fill: rest });
        } else {
          tx.update(node.id, { fill: { ...fill, localAdjustments: nextList } });
        }
      }
    });
    editor.store.sealHistory();
  },
};

/** 形状类节点和画框才能用图片作填充；画板和文本目前只支持纯色 */
export function canHoldImage(node: { type: string }): boolean {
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
