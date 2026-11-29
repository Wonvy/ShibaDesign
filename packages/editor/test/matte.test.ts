import { beforeAll, describe, expect, it } from 'vitest';
import type { ImageFill, NodeId } from '@shiba/core';
import type { CanvasKit } from '@shiba/renderer';
import { matteBrushTarget, type Editor } from '../src';
import { canvasKit, pointer, scene } from './helpers';

let ck: CanvasKit;

beforeAll(async () => {
  ck = await canvasKit();
});

/** size × size 的 PNG，整张一个颜色（透明度 alpha） */
function solidPng(size: number, alpha = 1): Uint8Array {
  const surface = ck.MakeSurface(size, size)!;
  surface.getCanvas().clear(ck.Color4f(1, 1, 1, alpha));
  const image = surface.makeImageSnapshot();
  const bytes = image.encodeToBytes()!.slice();
  image.delete();
  surface.delete();
  return bytes;
}

function fillOf(editor: Editor, id: NodeId): ImageFill {
  const node = editor.store.get(id)!;
  if (!('fill' in node) || node.fill?.type !== 'image') throw new Error('不是图片填充');
  return node.fill;
}

/** 蒙版资源在 (x, y) 处的透明度 */
function matteAlpha(editor: Editor, id: NodeId, x: number, y: number): number {
  const image = editor.images.get(fillOf(editor, id).matte!.assetId)!;
  const pixels = image.readPixels(x, y, {
    width: 1,
    height: 1,
    colorType: ck.ColorType.RGBA_8888,
    alphaType: ck.AlphaType.Unpremul,
    colorSpace: ck.ColorSpace.SRGB,
  }) as Uint8Array;
  return pixels[3]!;
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 1));
  expect(check()).toBe(true);
}

/** 画板里 (100, 100) 起 100 × 100 的矩形填一张 20 × 20 的图，配一张全不透明的 20 × 20 蒙版 */
async function imageWithMatte() {
  const s = scene(ck);
  const { editor } = s;
  const rect = s.rects[0]!;
  const photo = (await editor.importImage(solidPng(20), { mime: 'image/png' }))!;
  const mask = (await editor.importImage(solidPng(20), { mime: 'image/png' }))!;
  editor.select([rect]);
  editor.commands.run('image.setFill', { assetId: photo.id, fit: 'stretch' });
  editor.commands.run('image.matte', { matte: { assetId: mask.id } });
  return { ...s, editor, rect, mask };
}

describe('去背景的蒙版', () => {
  it('设置、隐藏、去掉蒙版都是一步撤销', async () => {
    const { editor, rect, mask } = await imageWithMatte();
    expect(fillOf(editor, rect).matte).toEqual({ assetId: mask.id });
    editor.commands.run('image.matte', { ids: [rect], matte: { assetId: mask.id, hidden: true } });
    expect(fillOf(editor, rect).matte?.hidden).toBe(true);
    editor.commands.run('image.matte', { matte: null });
    expect(fillOf(editor, rect).matte).toBeUndefined();
    editor.store.undo();
    expect(fillOf(editor, rect).matte?.hidden).toBe(true);
    editor.store.undo();
    expect(fillOf(editor, rect).matte).toEqual({ assetId: mask.id });
    // 资源库里没有的蒙版不能设
    expect(editor.commands.canRun('image.matte', { matte: { assetId: 'nope' } })).toBe(false);
  });

  it('画笔擦掉蒙版：一笔存成一张新的 PNG，一步撤销', async () => {
    const { editor, rect, mask } = await imageWithMatte();
    editor.setTool('matte-brush');
    editor.setMatteBrush({ size: 20, mode: 'erase' });
    expect(matteBrushTarget(editor)?.node.id).toBe(rect);
    const tool = editor.tool;
    // 横着从 (110, 150) 擦到 (190, 150)：蒙版是 20 像素盖住 100 个单位，笔刷半径 10 个单位 = 2 个蒙版像素
    tool.onPointerDown!(pointer({ x: 110, y: 150 }), editor);
    tool.onPointerMove!(pointer({ x: 150, y: 150 }), editor);
    tool.onPointerMove!(pointer({ x: 190, y: 150 }), editor);
    tool.onPointerUp!(pointer({ x: 190, y: 150 }, { down: false }), editor);
    await until(() => fillOf(editor, rect).matte!.assetId !== mask.id);
    expect(matteAlpha(editor, rect, 10, 10)).toBe(0);
    expect(matteAlpha(editor, rect, 4, 10)).toBe(0);
    expect(matteAlpha(editor, rect, 10, 2)).toBe(255);
    expect(matteAlpha(editor, rect, 10, 18)).toBe(255);
    editor.store.undo();
    expect(fillOf(editor, rect).matte!.assetId).toBe(mask.id);
  });

  it('按住 Alt 换成补回；X 切换模式，[ ] 改大小，Esc 回到选择工具', async () => {
    const { editor, rect, mask } = await imageWithMatte();
    editor.setTool('matte-brush');
    editor.setMatteBrush({ size: 20, mode: 'erase' });
    const tool = editor.tool;
    tool.onPointerDown!(pointer({ x: 150, y: 150 }), editor);
    tool.onPointerUp!(pointer({ x: 150, y: 150 }, { down: false }), editor);
    await until(() => fillOf(editor, rect).matte!.assetId !== mask.id);
    const erased = fillOf(editor, rect).matte!.assetId;
    expect(matteAlpha(editor, rect, 10, 10)).toBe(0);
    tool.onPointerDown!(pointer({ x: 150, y: 150 }, { alt: true }), editor);
    tool.onPointerUp!(pointer({ x: 150, y: 150 }, { down: false, alt: true }), editor);
    await until(() => fillOf(editor, rect).matte!.assetId !== erased);
    expect(matteAlpha(editor, rect, 10, 10)).toBe(255);

    const key = (k: string) => tool.onKeyDown!(new KeyboardEventLike(k) as unknown as KeyboardEvent, editor);
    expect(key('x')).toBe(true);
    expect(editor.getState().matteBrush.mode).toBe('restore');
    key(']');
    expect(editor.getState().matteBrush.size).toBe(23);
    key('[');
    key('[');
    expect(editor.getState().matteBrush.size).toBeLessThan(20);
    editor.setMatteBrush({ size: 10000 });
    expect(editor.getState().matteBrush.size).toBe(500);
    expect(key('Escape')).toBe(true);
    expect(editor.getState().tool).toBe('select');
  });

  it('整笔都在图片外面时不存、不多一步撤销', async () => {
    const { editor, rect, mask } = await imageWithMatte();
    editor.setTool('matte-brush');
    editor.setMatteBrush({ size: 20, mode: 'erase' });
    const tool = editor.tool;
    tool.onPointerDown!(pointer({ x: 400, y: 400 }), editor);
    tool.onPointerMove!(pointer({ x: 450, y: 420 }), editor);
    tool.onPointerUp!(pointer({ x: 450, y: 420 }, { down: false }), editor);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fillOf(editor, rect).matte!.assetId).toBe(mask.id);
    expect(editor.store.undoLabel).toBe('image matte');
  });

  it('蒙版隐藏着时画笔不画；选了好几张时画在下笔处的那一张上', async () => {
    const { editor, rect, mask } = await imageWithMatte();
    editor.commands.run('image.matte', { matte: { assetId: mask.id, hidden: true } });
    expect(matteBrushTarget(editor)).toBeNull();
    editor.commands.run('image.matte', { matte: { assetId: mask.id } });
    // 再来一张在 (300, 100) 的
    const other = editor.store.transact('copy', (tx) => {
      const node = editor.store.get(rect)!;
      return tx.create({
        ...node,
        id: 'other',
        index: editor.store.indexOnTop(node.parent!),
        transform: [1, 0, 0, 1, 300, 100],
      });
    }).id;
    editor.select([rect, other]);
    expect(matteBrushTarget(editor)).toBeNull();
    expect(matteBrushTarget(editor, { x: 150, y: 150 })?.node.id).toBe(rect);
    expect(matteBrushTarget(editor, { x: 350, y: 150 })?.node.id).toBe(other);
    expect(matteBrushTarget(editor, { x: 250, y: 150 })).toBeNull();
    editor.setTool('matte-brush');
    editor.setMatteBrush({ size: 20, mode: 'erase' });
    const tool = editor.tool;
    tool.onPointerDown!(pointer({ x: 350, y: 150 }), editor);
    tool.onPointerUp!(pointer({ x: 350, y: 150 }, { down: false }), editor);
    await until(() => fillOf(editor, other).matte!.assetId !== mask.id);
    expect(matteAlpha(editor, other, 10, 10)).toBe(0);
    expect(fillOf(editor, rect).matte!.assetId).toBe(mask.id);
  });

  it('不透明度：一笔最多擦掉这么多，来回涂也不越叠越多；硬度 1 时边缘是硬的', async () => {
    const { editor, rect } = await imageWithMatte();
    editor.setTool('matte-brush');
    editor.setMatteBrush({ size: 20, mode: 'erase', opacity: 0.5, hardness: 1 });
    const tool = editor.tool;
    const before = fillOf(editor, rect).matte!.assetId;
    tool.onPointerDown!(pointer({ x: 130, y: 150 }), editor);
    for (const x of [170, 130, 170, 130]) tool.onPointerMove!(pointer({ x, y: 150 }), editor);
    tool.onPointerUp!(pointer({ x: 130, y: 150 }, { down: false }), editor);
    await until(() => fillOf(editor, rect).matte!.assetId !== before);
    // 擦掉一半
    expect(Math.abs(matteAlpha(editor, rect, 10, 10) - 128)).toBeLessThanOrEqual(2);
    // 硬边：笔刷半径 2 个蒙版像素，离中线 3 个像素的不动
    expect(matteAlpha(editor, rect, 10, 13)).toBe(255);
  });

  it('智能画笔：只擦和下笔处颜色相近的像素', async () => {
    // 左半边红、右半边蓝的图
    const surface = ck.MakeSurface(20, 20)!;
    const canvas = surface.getCanvas();
    canvas.clear(ck.Color(220, 40, 40, 1));
    const paint = new ck.Paint();
    paint.setColor(ck.Color(40, 60, 200, 1));
    canvas.drawRect(ck.LTRBRect(10, 0, 20, 20), paint);
    paint.delete();
    const snapshot = surface.makeImageSnapshot();
    const bytes = snapshot.encodeToBytes()!.slice();
    snapshot.delete();
    surface.delete();
    const { editor, rect } = await imageWithMatte();
    const photo = (await editor.importImage(bytes, { mime: 'image/png' }))!;
    editor.store.transact('photo', (tx) => tx.update(rect, { fill: { ...fillOf(editor, rect), assetId: photo.id } }));
    editor.setTool('matte-brush');
    editor.setMatteBrush({ size: 60, mode: 'erase', smart: true, hardness: 1, opacity: 1 });
    const tool = editor.tool;
    const before = fillOf(editor, rect).matte!.assetId;
    // 在蓝的那边下笔，笔刷（半径 6 个蒙版像素）盖过红蓝的分界
    tool.onPointerDown!(pointer({ x: 160, y: 150 }), editor);
    tool.onPointerUp!(pointer({ x: 160, y: 150 }, { down: false }), editor);
    await until(() => fillOf(editor, rect).matte!.assetId !== before);
    expect(matteAlpha(editor, rect, 12, 10)).toBe(0);
    expect(matteAlpha(editor, rect, 8, 10)).toBe(255);
  });

  it('撤销以后再画：撤销掉的那一笔的蒙版没人用了，从资源库里去掉', async () => {
    const { editor, rect, mask } = await imageWithMatte();
    editor.setTool('matte-brush');
    editor.setMatteBrush({ size: 20, mode: 'erase' });
    const tool = editor.tool;
    tool.onPointerDown!(pointer({ x: 150, y: 150 }), editor);
    tool.onPointerUp!(pointer({ x: 150, y: 150 }, { down: false }), editor);
    await until(() => fillOf(editor, rect).matte!.assetId !== mask.id);
    const first = fillOf(editor, rect).matte!.assetId;
    editor.store.undo();
    // 还能重做：留着
    expect(editor.assets.has(first)).toBe(true);
    tool.onPointerDown!(pointer({ x: 120, y: 120 }), editor);
    tool.onPointerUp!(pointer({ x: 120, y: 120 }, { down: false }), editor);
    await until(() => fillOf(editor, rect).matte!.assetId !== mask.id);
    // 新画了一笔，重做没了：第一笔的蒙版没人用了
    await until(() => !editor.assets.has(first));
    expect(editor.assets.has(mask.id)).toBe(true);
    expect(editor.assets.has(fillOf(editor, rect).matte!.assetId)).toBe(true);
  });
});

/** 测试里没有 DOM 的 KeyboardEvent，工具只看 key 和修饰键 */
class KeyboardEventLike {
  metaKey = false;
  ctrlKey = false;
  constructor(readonly key: string) {}
}
