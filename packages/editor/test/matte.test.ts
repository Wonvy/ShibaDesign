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

  it('蒙版隐藏着、或者选了好几个时画笔不画', async () => {
    const { editor, rect, mask } = await imageWithMatte();
    editor.commands.run('image.matte', { matte: { assetId: mask.id, hidden: true } });
    expect(matteBrushTarget(editor)).toBeNull();
    editor.commands.run('image.matte', { matte: { assetId: mask.id } });
    editor.select([rect, editor.store.root.id]);
    expect(matteBrushTarget(editor)).toBeNull();
  });
});

/** 测试里没有 DOM 的 KeyboardEvent，工具只看 key 和修饰键 */
class KeyboardEventLike {
  metaKey = false;
  ctrlKey = false;
  constructor(readonly key: string) {}
}
