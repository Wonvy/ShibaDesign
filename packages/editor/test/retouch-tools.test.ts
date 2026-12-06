import { beforeAll, describe, expect, it } from 'vitest';
import type { ImageFill, NodeId } from '@shiba/core';
import type { CanvasKit } from '@shiba/renderer';
import {
  applySelectionToMatteAsync,
  contentAwareFillSelectionAsync,
  copyFragment,
  createLocalAdjustmentFromSelectionAsync,
  extractSelectionToLayerAsync,
  pasteFragment,
  type Editor,
} from '../src';
import { canvasKit, pointer, scene } from './helpers';

let ck: CanvasKit;

beforeAll(async () => {
  ck = await canvasKit();
});

/** 造一张带左右两半不同颜色 + 中间一块暗瑕疵的 80×80 PNG 测试图 */
function sampleScenePng(): Uint8Array {
  const w = 80;
  const h = 80;
  const rgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const at = (y * w + x) * 4;
      // 左半边明亮暖灰 (210, 200, 190)，右半边鲜蓝 (40, 110, 220)
      if (x < 40) {
        rgba[at] = 210;
        rgba[at + 1] = 200;
        rgba[at + 2] = 190;
      } else {
        rgba[at] = 40;
        rgba[at + 1] = 110;
        rgba[at + 2] = 220;
      }
      rgba[at + 3] = 255;
    }
  }
  // 在左半边放一块深色小瑕疵 (14..26, 34..46)
  for (let y = 34; y < 46; y++) {
    for (let x = 14; x < 26; x++) {
      const at = (y * w + x) * 4;
      rgba[at] = 20;
      rgba[at + 1] = 20;
      rgba[at + 2] = 20;
    }
  }
  const img = ck.MakeImage(
    {
      width: w,
      height: h,
      alphaType: ck.AlphaType.Unpremul,
      colorType: ck.ColorType.RGBA_8888,
      colorSpace: ck.ColorSpace.SRGB,
    },
    rgba,
    w * 4,
  )!;
  const bytes = img.encodeToBytes()!.slice();
  img.delete();
  return bytes;
}

function fillOf(editor: Editor, id: NodeId): ImageFill {
  const node = editor.store.get(id)!;
  if (!('fill' in node) || node.fill?.type !== 'image') throw new Error('不是图片填充');
  return node.fill;
}

function readAssetPixel(editor: Editor, assetId: string, x: number, y: number): [number, number, number, number] {
  const img = editor.images.get(assetId)!;
  const px = img.readPixels(x, y, {
    width: 1,
    height: 1,
    colorType: ck.ColorType.RGBA_8888,
    alphaType: ck.AlphaType.Unpremul,
    colorSpace: ck.ColorSpace.SRGB,
  }) as Uint8Array;
  return [px[0]!, px[1]!, px[2]!, px[3]!];
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 300 && !check(); i++) await new Promise((r) => setTimeout(r, 2));
  expect(check()).toBe(true);
}

/**
 * 画板 (0, 0) 上放一个 (100, 100) 起 80×80 的矩形（1:1 映射 80×80 图片像素）：
 * 世界坐标 (100 + px, 100 + py) 精确对应图片像素 (px, py)
 */
async function imageScene() {
  const s = scene(ck);
  const { editor } = s;
  const rect = s.rects[0]!;
  editor.store.transact('resize', (tx) => tx.update(rect, { size: [80, 80] }));
  editor.store.sealHistory();
  const photo = (await editor.importImage(sampleScenePng(), { mime: 'image/png' }))!;
  editor.select([rect]);
  editor.commands.run('image.setFill', { assetId: photo.id, fit: 'stretch' });
  return { ...s, editor, rect, photo };
}

describe('魔棒工具与像素选区命令', () => {
  it('单击选中连通色块，Shift 加选、Alt 减选，反选/羽化/扩缩/转蒙版/提取新图层全部无损', async () => {
    const { editor, rect } = await imageScene();
    editor.setTool('magic-wand');
    editor.setMagicWand({ tolerance: 15, contiguous: true, antiAlias: false });

    // 点击右侧蓝色区域 (px=60, py=40) → 应只选右半边 x=40..79
    editor.tool.onPointerDown!(pointer({ x: 160, y: 140 }), editor);
    expect(editor.pixelSelection.current?.bounds).toEqual({ x: 40, y: 0, width: 40, height: 80 });

    // Shift + 单击深色瑕疵 (px=20, py=40) → 加选进来
    editor.tool.onPointerDown!(pointer({ x: 120, y: 140 }, { shift: true }), editor);
    expect(editor.pixelSelection.containsPixel(rect, 20, 40)).toBe(true);
    expect(editor.pixelSelection.containsPixel(rect, 60, 40)).toBe(true);
    expect(editor.pixelSelection.containsPixel(rect, 5, 5)).toBe(false);

    // Alt + 单击深色瑕疵 → 减选掉
    editor.tool.onPointerDown!(pointer({ x: 120, y: 140 }, { alt: true }), editor);
    expect(editor.pixelSelection.containsPixel(rect, 20, 40)).toBe(false);
    expect(editor.pixelSelection.containsPixel(rect, 60, 40)).toBe(true);

    // 反选 → 左半边变选中，右半边未选中
    editor.commands.run('image.selection.invert');
    expect(editor.pixelSelection.containsPixel(rect, 5, 5)).toBe(true);
    expect(editor.pixelSelection.containsPixel(rect, 60, 40)).toBe(false);

    // 提取选区为独立新图层（类似 Ctrl+J）：原图层不动，新图层带无损蒙版
    const beforeCount = [...editor.store.all()].length;
    const extractedId = await extractSelectionToLayerAsync(editor);
    expect(extractedId).not.toBeNull();
    expect([...editor.store.all()].length).toBe(beforeCount + 1);
    expect(fillOf(editor, rect).matte).toBeUndefined();
    const extractedFill = fillOf(editor, extractedId!);
    expect(extractedFill.assetId).toBe(fillOf(editor, rect).assetId);
    expect(extractedFill.matte).toBeDefined();
    expect(readAssetPixel(editor, extractedFill.matte!.assetId, 5, 5)[3]).toBe(255);
    expect(readAssetPixel(editor, extractedFill.matte!.assetId, 60, 40)[3]).toBe(0);

    // 一步撤销删掉提取出来的图层
    editor.store.undo();
    expect(editor.store.has(extractedId!)).toBe(false);

    // 再选中右半边，擦除选区生成无损蒙版
    editor.select([rect]);
    editor.tool.onPointerDown!(pointer({ x: 160, y: 140 }), editor);
    expect(await applySelectionToMatteAsync(editor, 'erase')).toBe(true);
    const matteId = fillOf(editor, rect).matte!.assetId;
    expect(readAssetPixel(editor, matteId, 5, 5)[3]).toBe(255);
    expect(readAssetPixel(editor, matteId, 60, 40)[3]).toBe(0);
    // 像素选区自动清空
    expect(editor.pixelSelection.current).toBeNull();
  });
});

describe('快速选择工具', () => {
  it('画笔涂抹在同色区域快速扩张并在边界刹停，支持 Alt 减选和快捷键调大小', async () => {
    const { editor, rect } = await imageScene();
    editor.setTool('quick-select');
    editor.setQuickSelect({ size: 10, sensitivity: 30, autoEnhance: false });

    const tool = editor.tool;
    // 在蓝色右侧轻点一下 (px=60, py=40) → 应自动扩张覆盖蓝色区域，但在 x=40 边界停住
    tool.onPointerDown!(pointer({ x: 160, y: 140 }), editor);
    tool.onPointerUp!(pointer({ x: 160, y: 140 }, { down: false }), editor);
    expect(editor.pixelSelection.containsPixel(rect, 75, 10)).toBe(true);
    expect(editor.pixelSelection.containsPixel(rect, 5, 10)).toBe(false);

    // Alt 减选涂抹右侧 → 整块蓝色选区被干净扣掉
    tool.onPointerDown!(pointer({ x: 160, y: 140 }, { alt: true }), editor);
    tool.onPointerUp!(pointer({ x: 160, y: 140 }, { down: false, alt: true }), editor);
    expect(editor.pixelSelection.current).toBeNull();

    // [ ] 改大小，X 切换模式
    const oldSize = editor.getState().quickSelect.size;
    expect(tool.onKeyDown!({ key: ']', metaKey: false, ctrlKey: false } as KeyboardEvent, editor)).toBe(true);
    expect(editor.getState().quickSelect.size).toBeGreaterThan(oldSize);
    expect(tool.onKeyDown!({ key: 'x', metaKey: false, ctrlKey: false } as KeyboardEvent, editor)).toBe(true);
    expect(editor.getState().quickSelect.mode).toBe('subtract');
  });
});

describe('仿制图章工具（无损修补层）', () => {
  it('未取样先提示，Alt 取样后涂抹生成无损修补层，受像素选区约束，支持隐藏对比/一键恢复原图/撤销', async () => {
    const { editor, rect, photo } = await imageScene();
    editor.setTool('clone-stamp');
    editor.setCloneStamp({ size: 20, hardness: 1, opacity: 1, aligned: true });
    const tool = editor.tool;

    // 未取样就点：弹出提示，不创建修补层
    tool.onPointerDown!(pointer({ x: 120, y: 140 }), editor);
    expect(editor.getState().notice?.id).toBe('cloneStampNeedSource');
    expect(fillOf(editor, rect).retouch).toBeUndefined();

    // Alt + 单击右侧蓝色区域 (px=60, py=40) 取样
    tool.onPointerDown!(pointer({ x: 160, y: 140 }, { alt: true }), editor);
    expect(editor.getState().notice?.id).toBe('cloneStampSampled');

    // 先建一个像素选区只允许修补 y < 40 的上半部分，验证仿制图章严格尊重选区
    const halfMask = new Uint8Array(80 * 80);
    for (let y = 0; y < 40; y++) for (let x = 0; x < 80; x++) halfMask[y * 80 + x] = 255;
    editor.pixelSelection.set(rect, 80, 80, halfMask);

    // 在左侧 (px=20, py=40) 按下涂抹：上半圆 (py=35) 应印上蓝色，下半圆 (py=45) 因在选区外保持透明
    tool.onPointerDown!(pointer({ x: 120, y: 140 }), editor);
    tool.onPointerMove!(pointer({ x: 124, y: 140 }), editor);
    tool.onPointerUp!(pointer({ x: 124, y: 140 }, { down: false }), editor);
    await until(() => fillOf(editor, rect).retouch !== undefined);

    const retouchId = fillOf(editor, rect).retouch!.assetId;
    // 原图 assetId 纹丝不动
    expect(fillOf(editor, rect).assetId).toBe(photo.id);
    const upper = readAssetPixel(editor, retouchId, 20, 36);
    const lower = readAssetPixel(editor, retouchId, 20, 44);
    expect(upper[2]).toBeGreaterThan(200); // 蓝色印进来了
    expect(upper[3]).toBe(255);
    expect(lower[3]).toBe(0); // 选区外没有被改动

    // 隐藏对比原图 & 一键清除恢复原图，均可撤销
    editor.commands.run('image.retouch.toggle');
    expect(fillOf(editor, rect).retouch?.hidden).toBe(true);
    editor.commands.run('image.retouch.clear');
    expect(fillOf(editor, rect).retouch).toBeUndefined();
    editor.store.undo();
    expect(fillOf(editor, rect).retouch?.assetId).toBe(retouchId);
    editor.store.undo();
    expect(fillOf(editor, rect).retouch?.hidden).toBeUndefined();
    editor.store.undo();
    expect(fillOf(editor, rect).retouch).toBeUndefined();
  });

  it('跨文档复制粘贴时无损修补层完整带走', async () => {
    const { editor, rect } = await imageScene();
    editor.setTool('clone-stamp');
    editor.setCloneStamp({ size: 16, hardness: 1, opacity: 1 });
    editor.tool.onPointerDown!(pointer({ x: 160, y: 140 }, { alt: true }), editor);
    editor.tool.onPointerDown!(pointer({ x: 120, y: 140 }), editor);
    editor.tool.onPointerUp!(pointer({ x: 120, y: 140 }, { down: false }), editor);
    await until(() => fillOf(editor, rect).retouch !== undefined);
    const originalRetouchId = fillOf(editor, rect).retouch!.assetId;

    const fragment = copyFragment(editor, [rect])!;
    const target = scene(ck).editor;
    const res = await pasteFragment(target, fragment);
    expect(res.missingAssets).toBe(0);
    const pastedFill = fillOf(target, res.ids[0]!);
    expect(pastedFill.retouch?.assetId).toBe(originalRetouchId);
    expect(target.assets.has(originalRetouchId)).toBe(true);
  });
});

describe('修补工具（套索 + 泊松无缝融合）', () => {
  it('手画套索圈住瑕疵并拖到干净亮灰处松手：无缝融合去除瑕疵，原图不动，一步撤销', async () => {
    const { editor, rect, photo } = await imageScene();
    editor.setTool('patch');
    editor.setPatchTool({ mode: 'source', blend: 'normal', diffusion: 4 });
    const tool = editor.tool;

    // 1. 套索框住深色瑕疵 (px 12..28, py 32..48)
    tool.onPointerDown!(pointer({ x: 112, y: 132 }), editor);
    tool.onPointerMove!(pointer({ x: 128, y: 132 }), editor);
    tool.onPointerMove!(pointer({ x: 128, y: 148 }), editor);
    tool.onPointerMove!(pointer({ x: 112, y: 148 }), editor);
    tool.onPointerUp!(pointer({ x: 112, y: 148 }, { down: false }), editor);
    expect(editor.pixelSelection.containsPixel(rect, 20, 40)).toBe(true);

    // 2. 在选区内按下并拖往上方干净亮灰处 (dy = -24，即采样 py 8..24)
    tool.onPointerDown!(pointer({ x: 120, y: 140 }), editor);
    tool.onPointerMove!(pointer({ x: 120, y: 116 }), editor);
    tool.onPointerUp!(pointer({ x: 120, y: 116 }, { down: false }), editor);
    await until(() => fillOf(editor, rect).retouch !== undefined && !editor.getState().patchBusy);

    const retouchId = fillOf(editor, rect).retouch!.assetId;
    expect(fillOf(editor, rect).assetId).toBe(photo.id);
    // 原本 (20, 40) 是 (20, 20, 20) 黑色瑕疵，现在修补层在该处应无缝融入周围的暖灰 (210, 200, 190)
    const repaired = readAssetPixel(editor, retouchId, 20, 40);
    expect(repaired[3]).toBe(255);
    expect(Math.abs(repaired[0] - 210)).toBeLessThanOrEqual(8);
    expect(Math.abs(repaired[1] - 200)).toBeLessThanOrEqual(8);
    expect(Math.abs(repaired[2] - 190)).toBeLessThanOrEqual(8);

    // 一步撤销彻底去掉修补层，回到原图
    editor.store.undo();
    expect(fillOf(editor, rect).retouch).toBeUndefined();
  });

  it('目标（destination）模式把选中纹理贴到新位置并同步平移选区', async () => {
    const { editor, rect } = await imageScene();
    editor.setTool('patch');
    editor.setPatchTool({ mode: 'destination', blend: 'normal', diffusion: 4 });
    const tool = editor.tool;

    // 直接选好一块能完全盖住瑕疵的干净亮灰区域 (px 12..28, py 6..22)
    const mask = new Uint8Array(80 * 80);
    for (let y = 6; y < 22; y++) for (let x = 12; x < 28; x++) mask[y * 80 + x] = 255;
    editor.pixelSelection.set(rect, 80, 80, mask);

    // 向下拖动 26px 完全盖住深色瑕疵 (14..26, 34..46)，四周边界都落在亮灰背景上
    tool.onPointerDown!(pointer({ x: 120, y: 114 }), editor);
    tool.onPointerMove!(pointer({ x: 120, y: 140 }), editor);
    tool.onPointerUp!(pointer({ x: 120, y: 140 }, { down: false }), editor);
    await until(() => fillOf(editor, rect).retouch !== undefined && !editor.getState().patchBusy);

    // 选区应同步跟着移动到 y = 32..47
    expect(editor.pixelSelection.current?.bounds.y).toBe(32);
    const patched = readAssetPixel(editor, fillOf(editor, rect).retouch!.assetId, 20, 40);
    expect(patched[3]).toBe(255);
    expect(patched[0]).toBeGreaterThan(195);
  });
});

describe('污点修复画笔与内容识别填充', () => {
  it('污点修复画笔涂抹深色瑕疵后自动按周围纹理无缝消除，原图不动，支持一步撤销', async () => {
    const { editor, rect, photo } = await imageScene();
    editor.setTool('spot-healing');
    editor.setSpotHealing({ size: 22, hardness: 0.9 });
    const tool = editor.tool;

    // 直接在瑕疵中心 (px=20, py=40) 涂抹一下
    tool.onPointerDown!(pointer({ x: 120, y: 140 }), editor);
    tool.onPointerMove!(pointer({ x: 122, y: 140 }), editor);
    tool.onPointerUp!(pointer({ x: 122, y: 140 }, { down: false }), editor);
    await until(() => fillOf(editor, rect).retouch !== undefined && !editor.getState().patchBusy);

    const retouchId = fillOf(editor, rect).retouch!.assetId;
    expect(fillOf(editor, rect).assetId).toBe(photo.id);
    const healed = readAssetPixel(editor, retouchId, 20, 40);
    expect(healed[3]).toBe(255);
    expect(Math.abs(healed[0] - 210)).toBeLessThanOrEqual(12);
    expect(Math.abs(healed[1] - 200)).toBeLessThanOrEqual(12);
    expect(Math.abs(healed[2] - 190)).toBeLessThanOrEqual(12);

    // [ ] 改大小
    const prevSize = editor.getState().spotHealing.size;
    expect(tool.onKeyDown!({ key: ']', metaKey: false, ctrlKey: false } as KeyboardEvent, editor)).toBe(true);
    expect(editor.getState().spotHealing.size).toBeGreaterThan(prevSize);

    // 一步撤销彻底恢复原图
    editor.store.undo();
    expect(fillOf(editor, rect).retouch).toBeUndefined();
  });

  it('魔棒选中深色瑕疵后调用内容识别填充命令自动消除并清空选区', async () => {
    const { editor, rect, photo } = await imageScene();
    editor.setTool('magic-wand');
    editor.setMagicWand({ tolerance: 15, contiguous: true, antiAlias: false });
    editor.tool.onPointerDown!(pointer({ x: 120, y: 140 }), editor);
    expect(editor.pixelSelection.containsPixel(rect, 20, 40)).toBe(true);

    expect(await contentAwareFillSelectionAsync(editor)).toBe(true);
    expect(editor.pixelSelection.current).toBeNull();
    const fill = fillOf(editor, rect);
    expect(fill.assetId).toBe(photo.id);
    expect(fill.retouch).toBeDefined();
    const repaired = readAssetPixel(editor, fill.retouch!.assetId, 20, 40);
    expect(repaired[3]).toBe(255);
    expect(repaired[0]).toBeGreaterThan(190);
    expect(repaired[1]).toBeGreaterThan(180);

    editor.store.undo();
    expect(fillOf(editor, rect).retouch).toBeUndefined();
  });
});

describe('马赛克与局部模糊打码画笔', () => {
  it('马赛克模式按全局方块网格打码并尊重像素选区；模糊模式平滑锐利边界，均写入无损修补层', async () => {
    const { editor, rect, photo } = await imageScene();
    editor.setTool('mosaic-brush');
    editor.setMosaicBrush({ mode: 'mosaic', size: 24, blockSize: 8, hardness: 1, opacity: 1 });
    const tool = editor.tool;

    // 设一个只允许上半部分 (y < 40) 的选区
    const halfMask = new Uint8Array(80 * 80);
    for (let y = 0; y < 40; y++) for (let x = 0; x < 80; x++) halfMask[y * 80 + x] = 255;
    editor.pixelSelection.set(rect, 80, 80, halfMask);

    // 跨过左右分界线 (x=40, y=36) 涂抹马赛克
    tool.onPointerDown!(pointer({ x: 140, y: 136 }), editor);
    tool.onPointerMove!(pointer({ x: 142, y: 136 }), editor);
    tool.onPointerUp!(pointer({ x: 142, y: 136 }, { down: false }), editor);
    await until(() => fillOf(editor, rect).retouch !== undefined);

    const mosaicId = fillOf(editor, rect).retouch!.assetId;
    expect(fillOf(editor, rect).assetId).toBe(photo.id);
    // 选区内同一 8×8 网格块内（如 x=32..39, y=32..39）两像素颜色应一致且完全不透明
    const a = readAssetPixel(editor, mosaicId, 34, 34);
    const b = readAssetPixel(editor, mosaicId, 37, 37);
    expect(a[3]).toBe(255);
    expect(a).toEqual(b);
    // 选区外 (y=44) 保持透明未改
    expect(readAssetPixel(editor, mosaicId, 40, 44)[3]).toBe(0);

    // 撤销后切到局部模糊模式，去掉选区在交界线 (x=40, y=20) 涂抹
    editor.store.undo();
    editor.pixelSelection.clear();
    editor.setMosaicBrush({ mode: 'blur', size: 20, blurRadius: 6, hardness: 1, opacity: 1 });
    tool.onPointerDown!(pointer({ x: 140, y: 120 }), editor);
    tool.onPointerUp!(pointer({ x: 140, y: 120 }, { down: false }), editor);
    await until(() => fillOf(editor, rect).retouch !== undefined);

    const blurId = fillOf(editor, rect).retouch!.assetId;
    // 原本 x=39 是暖灰 R=210、x=40 是蓝 R=40；模糊后交界处像素 R 应落在两者中间
    const blurredEdge = readAssetPixel(editor, blurId, 40, 20);
    expect(blurredEdge[3]).toBe(255);
    expect(blurredEdge[0]).toBeGreaterThan(80);
    expect(blurredEdge[0]).toBeLessThan(180);
  });
});

describe('羽化选区转无损局部调整、局部直方图与快速蒙版', () => {
  it('魔棒+羽化后转为局部调整，局部直方图仅统计蒙版区域，支持反选/隐藏/删除与跨文档粘贴', async () => {
    const { editor, rect } = await imageScene();
    editor.setTool('magic-wand');
    editor.setMagicWand({ tolerance: 15, contiguous: true, antiAlias: false });

    // 选中右侧蓝色半边 (x=40..79) 并羽化 2px
    editor.tool.onPointerDown!(pointer({ x: 160, y: 140 }), editor);
    editor.commands.run('image.selection.feather', { radius: 2 });

    // 开启快速蒙版红膜 (Q)
    expect(editor.commands.canRun('image.selection.quickMask')).toBe(true);
    editor.commands.run('image.selection.quickMask');
    expect(editor.getState().quickMask).toBe(true);

    // 转为无损局部调整：自动切入编辑态并清空临时选区，红膜保留给该局部调整预览
    const localId = await createLocalAdjustmentFromSelectionAsync(editor, '天空');
    expect(localId).not.toBeNull();
    expect(editor.pixelSelection.current).toBeNull();
    expect(editor.getState().activeLocalAdjustmentId).toBe(localId);
    expect(editor.getState().quickMask).toBe(true);
    expect(fillOf(editor, rect).localAdjustments).toHaveLength(1);

    // 整图直方图应同时包含左侧暖灰 (R=210) 和右侧蓝色 (R=40)，而局部直方图按蒙版权重由右侧蓝色绝对主导
    const fill = fillOf(editor, rect);
    const fullHist = editor.imageHistogram(fill)!;
    const localHist = editor.imageHistogram(fill, localId)!;
    expect(fullHist.red[210]!).toBeGreaterThan(500);
    expect(fullHist.red[40]!).toBeGreaterThan(500);
    expect(localHist.red[40]!).toBeGreaterThan(localHist.red[210]! * 20);

    // 反选局部蒙版后，局部直方图立刻切换为左侧暖灰绝对主导
    editor.commands.run('image.localAdjustment.invert', { id: localId! });
    const invertedFill = fillOf(editor, rect);
    expect(invertedFill.localAdjustments![0]!.invert).toBe(true);
    const invertedHist = editor.imageHistogram(invertedFill, localId)!;
    expect(invertedHist.red[210]!).toBeGreaterThan(invertedHist.red[40]! * 20);

    // 跨文档复制粘贴：localAdjustments 及其蒙版资产完整带走
    const fragment = copyFragment(editor, [rect])!;
    const other = scene(ck).editor;
    const pasted = await pasteFragment(other, fragment);
    expect(pasted.missingAssets).toBe(0);
    const pastedLocal = fillOf(other, pasted.ids[0]!).localAdjustments;
    expect(pastedLocal).toHaveLength(1);
    expect(other.assets.has(pastedLocal![0]!.maskAssetId)).toBe(true);

    // 隐藏、删除、撤销全部工作正常
    editor.commands.run('image.localAdjustment.toggle', { id: localId! });
    expect(fillOf(editor, rect).localAdjustments![0]!.hidden).toBe(true);
    editor.commands.run('image.localAdjustment.remove', { id: localId! });
    expect(fillOf(editor, rect).localAdjustments).toBeUndefined();
    expect(editor.getState().activeLocalAdjustmentId).toBeNull();
    expect(editor.getState().quickMask).toBe(false);

    editor.store.undo();
    expect(fillOf(editor, rect).localAdjustments).toHaveLength(1);
  });
});
