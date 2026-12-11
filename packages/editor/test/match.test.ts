import { beforeAll, describe, expect, it } from 'vitest';
import { createNode, rgba, rotation, solid, translation, type NodeId, type RectNode, type TextNode } from '@shiba/core';
import type { CanvasKit } from '@shiba/renderer';
import { matchReference, previewAnchorOrigin, previewMatchSize, previewStepBlend, previewSwapPosition } from '../src';
import { canvasKit, scene, type Scene } from './helpers';

let ck: CanvasKit;
beforeAll(async () => {
  ck = await canvasKit();
});

const boxes = [
  [100, 100, 100, 100],
  [300, 150, 50, 40],
  [500, 250, 80, 80],
] as const;

const size = (s: Scene, id: NodeId) => s.store.get(id)!.size;
const at = (s: Scene, id: NodeId) => [s.store.get(id)!.transform[4], s.store.get(id)!.transform[5]];

describe('统一宽度、高度、大小', () => {
  it('以第一个选中的为准，别的改成一样宽，左上角不动，高度不变', () => {
    const s = scene(ck, boxes);
    const [a, b, c] = s.rects as [NodeId, NodeId, NodeId];
    s.editor.select([b, a, c]);
    expect(matchReference(s.editor)).toBe(b);
    s.editor.commands.run('arrange.matchSize', 'width');
    expect(size(s, a)).toEqual([50, 100]);
    expect(size(s, b)).toEqual([50, 40]);
    expect(size(s, c)).toEqual([50, 80]);
    expect(at(s, a)).toEqual([100, 100]);
    expect(at(s, c)).toEqual([500, 250]);
  });

  it('统一高度、统一大小；一步撤销', () => {
    const s = scene(ck, boxes);
    const [a, b, c] = s.rects as [NodeId, NodeId, NodeId];
    s.editor.select([b, a, c]);
    s.editor.commands.run('arrange.matchSize', 'height');
    expect([size(s, a), size(s, c)]).toEqual([
      [100, 40],
      [80, 40],
    ]);
    s.store.undo();
    expect(size(s, a)).toEqual([100, 100]);
    s.editor.commands.run('arrange.matchSize', 'both');
    expect([size(s, a), size(s, b), size(s, c)]).toEqual([
      [50, 40],
      [50, 40],
      [50, 40],
    ]);
  });

  it('设了对齐基准时以它为准', () => {
    const s = scene(ck, boxes);
    const [a, b, c] = s.rects as [NodeId, NodeId, NodeId];
    s.editor.select([a, b, c]);
    s.editor.setKeyObject(c);
    s.editor.commands.run('arrange.matchSize', 'both');
    expect([size(s, a), size(s, b), size(s, c)]).toEqual([
      [80, 80],
      [80, 80],
      [80, 80],
    ]);
  });

  it('锁住的不改；不到两个能改的时候用不了', () => {
    const s = scene(ck, boxes);
    const [a, b, c] = s.rects as [NodeId, NodeId, NodeId];
    s.store.transact('lock', (tx) => tx.update(c, { locked: true }));
    s.editor.select([a]);
    expect(s.editor.commands.canRun('arrange.matchSize', 'width')).toBe(false);
    s.editor.select([b, c]);
    expect(s.editor.commands.canRun('arrange.matchSize', 'width')).toBe(false);
    s.editor.select([b, a, c]);
    s.editor.commands.run('arrange.matchSize', 'width');
    expect(size(s, a)).toEqual([50, 100]);
    expect(size(s, c)).toEqual([80, 80]);
  });
});

describe('交换位置', () => {
  it('两个对象的中心对调，大小不变；一步撤销', () => {
    const s = scene(ck, boxes);
    const [a, b] = s.rects as [NodeId, NodeId];
    s.editor.select([a, b]);
    s.editor.commands.run('arrange.swapPosition');
    // a 的中心原来在 (150, 150)，b 的在 (325, 170)
    expect(at(s, a)).toEqual([275, 120]);
    expect(at(s, b)).toEqual([125, 130]);
    expect(size(s, a)).toEqual([100, 100]);
    s.store.undo();
    expect(at(s, a)).toEqual([100, 100]);
    expect(at(s, b)).toEqual([300, 150]);
  });

  it('只能是两个', () => {
    const s = scene(ck, boxes);
    s.editor.select([...s.rects]);
    expect(s.editor.commands.canRun('arrange.swapPosition')).toBe(false);
    s.editor.select([s.rects[0]!]);
    expect(s.editor.commands.canRun('arrange.swapPosition')).toBe(false);
  });

  it('分属不同裁剪画框的两张图片交换位置：同步互换父级归属，不会被原画框裁掉', () => {
    const s = scene(ck, []);
    const { frameA, frameB, imgA, imgB } = s.store.transact('setup', (tx) => {
      const fA = tx.create(
        createNode('frame', {
          parent: s.board,
          index: s.store.indexOnTop(s.board),
          seq: 1,
          transform: translation(50, 50),
          size: [120, 120],
          fill: null,
          stroke: null,
          cornerRadius: 0,
          clip: true,
        }),
      );
      const fB = tx.create(
        createNode('frame', {
          parent: s.board,
          index: s.store.indexOnTop(s.board),
          seq: 2,
          transform: translation(300, 80),
          size: [120, 120],
          fill: null,
          stroke: null,
          cornerRadius: 0,
          clip: true,
        }),
      );
      const iA = tx.create(
        createNode('rect', {
          parent: fA.id,
          index: 'a0',
          seq: 1,
          transform: translation(10, 10),
          size: [100, 100],
          fill: { type: 'image', assetId: 'photo-a', fit: 'cover' },
          stroke: null,
          cornerRadius: 0,
        }),
      );
      const iB = tx.create(
        createNode('rect', {
          parent: fB.id,
          index: 'a0',
          seq: 2,
          transform: translation(10, 10),
          size: [100, 100],
          fill: { type: 'image', assetId: 'photo-b', fit: 'cover' },
          stroke: null,
          cornerRadius: 0,
        }),
      );
      return { frameA: fA.id, frameB: fB.id, imgA: iA.id, imgB: iB.id };
    });

    s.editor.select([imgA, imgB]);
    s.editor.commands.run('arrange.swapPosition');

    // 父级互换且本地坐标仍在目标画框内部（10, 10），不会被裁剪消失
    const afterA = s.store.get(imgA)!;
    const afterB = s.store.get(imgB)!;
    expect(afterA.parent).toBe(frameB);
    expect(afterB.parent).toBe(frameA);
    expect([afterA.transform[4], afterA.transform[5]]).toEqual([10, 10]);
    expect([afterB.transform[4], afterB.transform[5]]).toEqual([10, 10]);

    // 一步撤销恢复原父级和位置
    s.store.undo();
    expect(s.store.get(imgA)!.parent).toBe(frameA);
    expect(s.store.get(imgB)!.parent).toBe(frameB);
  });

  it('默认不开启 swapSize；开启后同时互换位置与大小，支持跨容器和一步撤销', () => {
    const s = scene(ck, boxes);
    const [a, b] = s.rects as [NodeId, NodeId];
    // 默认关闭
    expect(s.editor.view.swapSize).toBe(false);

    // 通过 view.toggle 打开“同时交换大小”
    s.editor.commands.run('view.toggle', 'swapSize');
    expect(s.editor.view.swapSize).toBe(true);

    s.editor.select([a, b]);
    s.editor.commands.run('arrange.swapPosition');
    // a 原 [100, 100, 100, 100]，b 原 [300, 150, 50, 40]：互换后严丝合缝落入对方原外框
    expect(at(s, a)).toEqual([300, 150]);
    expect(size(s, a)).toEqual([50, 40]);
    expect(at(s, b)).toEqual([100, 100]);
    expect(size(s, b)).toEqual([100, 100]);

    // 一步撤销同时还原位置与大小
    s.store.undo();
    expect(at(s, a)).toEqual([100, 100]);
    expect(size(s, a)).toEqual([100, 100]);
    expect(at(s, b)).toEqual([300, 150]);
    expect(size(s, b)).toEqual([50, 40]);

    // 跨不同尺寸画框交换位置并同时交换大小
    const { frameA, frameB, itemA, itemB } = s.store.transact('cross', (tx) => {
      const fA = tx.create(
        createNode('frame', {
          parent: s.board,
          index: s.store.indexOnTop(s.board),
          seq: 10,
          transform: translation(50, 50),
          size: [140, 140],
          fill: null,
          stroke: null,
          cornerRadius: 0,
          clip: true,
        }),
      );
      const fB = tx.create(
        createNode('frame', {
          parent: s.board,
          index: s.store.indexOnTop(s.board),
          seq: 11,
          transform: translation(400, 80),
          size: [240, 120],
          fill: null,
          stroke: null,
          cornerRadius: 0,
          clip: true,
        }),
      );
      const iA = tx.create(
        createNode('rect', {
          parent: fA.id,
          index: 'a0',
          seq: 12,
          transform: translation(10, 10),
          size: [120, 120],
          fill: null,
          stroke: null,
          cornerRadius: 0,
        }),
      );
      const iB = tx.create(
        createNode('rect', {
          parent: fB.id,
          index: 'a0',
          seq: 13,
          transform: translation(20, 10),
          size: [200, 100],
          fill: null,
          stroke: null,
          cornerRadius: 0,
        }),
      );
      return { frameA: fA.id, frameB: fB.id, itemA: iA.id, itemB: iB.id };
    });
    s.editor.select([itemA, itemB]);
    s.editor.commands.run('arrange.swapPosition', { origin: 'tl' });
    expect(s.store.get(itemA)!.parent).toBe(frameB);
    expect(s.store.get(itemB)!.parent).toBe(frameA);
    expect(size(s, itemA)).toEqual([200, 100]);
    expect(size(s, itemB)).toEqual([120, 120]);
    expect([s.store.get(itemA)!.transform[4], s.store.get(itemA)!.transform[5]]).toEqual([20, 10]);
    expect([s.store.get(itemB)!.transform[4], s.store.get(itemB)!.transform[5]]).toEqual([10, 10]);

    s.store.undo();
    expect(s.store.get(itemA)!.parent).toBe(frameA);
    expect(size(s, itemA)).toEqual([120, 120]);
    expect(size(s, itemB)).toEqual([200, 100]);
  });
});

describe('交换文本', () => {
  function addText(s: Scene, text: string, x: number, extra: Partial<TextNode> = {}): NodeId {
    return s.store.transact('text', (tx) =>
      tx.create(
        createNode('text', {
          parent: s.board,
          index: s.store.indexOnTop(s.board),
          seq: 1,
          transform: translation(x, 300),
          size: [0, 0],
          text,
          style: {
            fontFamily: { latin: 'Inter', cjk: 'Noto Sans SC' },
            fontSize: 20,
            fontWeight: 400,
            lineHeight: 1.2,
            letterSpacing: 0,
          },
          align: 'left',
          sizing: 'auto',
          fill: solid(rgba(0, 0, 0)),
          ...extra,
        }),
      ),
    ).id;
  }

  it('字和字的样式对调，文本框自己的位置、颜色、默认样式不动；保真外观去掉', () => {
    const s = scene(ck, []);
    const a = addText(s, '标题', 100, {
      fill: solid(rgba(1, 0, 0)),
      spans: [{ start: 0, end: 1, style: { fontWeight: 700 } }],
    } as Partial<TextNode>);
    const b = addText(s, 'Body text', 400, {
      appearance: { basis: 'x' } as unknown as TextNode['appearance'],
    });
    s.editor.select([a, b]);
    expect(s.editor.commands.canRun('arrange.swapText')).toBe(true);
    s.editor.commands.run('arrange.swapText');
    const na = s.store.get(a) as TextNode;
    const nb = s.store.get(b) as TextNode;
    expect(na.text).toBe('Body text');
    expect(nb.text).toBe('标题');
    expect(na.spans).toBeUndefined();
    expect(nb.spans).toEqual([{ start: 0, end: 1, style: { fontWeight: 700 } }]);
    expect('appearance' in nb).toBe(false);
    expect('appearance' in na).toBe(false);
    // 文本框自己的东西不动
    expect(na.fill).toEqual(solid(rgba(1, 0, 0)));
    expect(na.transform[4]).toBe(100);
    expect(nb.transform[4]).toBe(400);
    s.store.undo();
    expect((s.store.get(a) as TextNode).text).toBe('标题');
  });

  it('不是两个文本时用不了', () => {
    const s = scene(ck, boxes);
    const t = addText(s, 'x', 0);
    s.editor.select([s.rects[0]!, t]);
    expect(s.editor.commands.canRun('arrange.swapText')).toBe(false);
  });
});

describe('九宫格参考点、统一旋转/圆角与预览', () => {
  it('九宫格参考点控制统一尺寸时的固定锚点，并支持 Shift 锁定宽高比和后选基准', () => {
    const s = scene(ck, [
      [100, 100, 100, 50],
      [300, 200, 200, 80],
    ]);
    const [a, b] = s.rects as [NodeId, NodeId];
    // 设为“后选”基准：以 b (200×80) 为准，给 a 统一宽度，固定右下角 br (200, 150)
    s.editor.setView({ alignReference: 'last' });
    s.editor.select([a, b]);
    expect(matchReference(s.editor)).toBe(b);
    s.editor.commands.run('arrange.matchSize', { axis: 'width', origin: 'br' });
    expect(size(s, a)).toEqual([200, 50]);
    expect(at(s, a)).toEqual([0, 100]); // 右边保持在 200，底边保持在 150

    // 撤销后带 keepAspect=true，固定中心 mc (150, 125)，宽 100→200，高 50→100
    s.store.undo();
    s.editor.commands.run('arrange.matchSize', { axis: 'width', origin: 'mc', keepAspect: true });
    expect(size(s, a)).toEqual([200, 100]);
    expect(at(s, a)).toEqual([50, 75]);
  });

  it('九宫格参考点控制交换位置时对齐的锚点', () => {
    const s = scene(ck, [
      [100, 100, 100, 60], // 右下角 (200, 160)
      [300, 200, 40, 20], // 右下角 (340, 220)
    ]);
    const [a, b] = s.rects as [NodeId, NodeId];
    s.editor.select([a, b]);

    // 按左上角交换：两个左上角直接互换
    s.editor.commands.run('arrange.swapPosition', { origin: 'tl' });
    expect(at(s, a)).toEqual([300, 200]);
    expect(at(s, b)).toEqual([100, 100]);

    // 撤销后按右下角交换：a 的右下角到 (340, 220)，b 的右下角到 (200, 160)
    s.store.undo();
    s.editor.commands.run('arrange.swapPosition', { origin: 'br' });
    expect(at(s, a)).toEqual([240, 160]);
    expect(at(s, b)).toEqual([160, 140]);
  });

  it('统一旋转：其他对象绕九宫格锚点转到与基准相同角度', () => {
    const s = scene(ck, [
      [100, 100, 100, 50],
      [300, 200, 80, 40],
    ]);
    const [a, b] = s.rects as [NodeId, NodeId];
    const rad = Math.PI / 6; // 30°
    s.store.transact('rot', (tx) => {
      const m = rotation(rad);
      tx.update(a, { transform: [m[0], m[1], m[2], m[3], 100, 100] });
    });
    s.editor.select([a, b]);
    const beforeCenter = s.editor.geometry.worldBounds(s.store.get(b)!);
    s.editor.commands.run('arrange.matchRotation', { origin: 'mc' });
    const nb = s.store.get(b)!;
    expect(Math.atan2(nb.transform[1], nb.transform[0])).toBeCloseTo(rad, 5);
    const afterCenter = s.editor.geometry.worldBounds(nb);
    // 绕中心旋转后外框中心不变
    expect(afterCenter.x + afterCenter.w / 2).toBeCloseTo(beforeCenter.x + beforeCenter.w / 2, 4);
    expect(afterCenter.y + afterCenter.h / 2).toBeCloseTo(beforeCenter.y + beforeCenter.h / 2, 4);
  });

  it('统一圆角：支持直接统一与 Shift 等比换算', () => {
    const s = scene(ck, [
      [100, 100, 100, 100],
      [300, 100, 200, 200],
    ]);
    const [a, b] = s.rects as [NodeId, NodeId];
    s.store.transact('corner', (tx) => tx.update(a, { cornerRadius: 10 }));
    s.editor.select([a, b]);

    s.editor.commands.run('arrange.matchCornerRadius', { proportional: false });
    expect((s.store.get(b) as RectNode).cornerRadius).toBe(10);

    s.store.undo();
    // b 边长是 a 的 2 倍，按比例缩放圆角变为 20
    s.editor.commands.run('arrange.matchCornerRadius', { proportional: true });
    expect((s.store.get(b) as RectNode).cornerRadius).toBe(20);
  });

  it('九宫格锚点、统一尺寸与交换位置预览返回正确的坐标可视化数据', () => {
    const s = scene(ck, [
      [100, 100, 100, 60],
      [300, 200, 40, 20],
    ]);
    const [a, b] = s.rects as [NodeId, NodeId];
    s.editor.select([a, b]);

    const anchorPreview = previewAnchorOrigin(s.editor, 'br')!;
    expect(anchorPreview.tone).toBe('adjust');
    expect(anchorPreview.anchorPoints).toEqual([
      { x: 200, y: 160 },
      { x: 340, y: 220 },
    ]);

    const matchPreview = previewMatchSize(s.editor, { axis: 'width', origin: 'mc' })!;
    expect(matchPreview.ghostBoxes).toHaveLength(1);
    expect(matchPreview.ghostBoxes[0]!.w).toBe(100);

    const swapPreview = previewSwapPosition(s.editor, 'tl')!;
    expect(swapPreview.swapLine).toEqual({ a: { x: 100, y: 100 }, b: { x: 300, y: 200 } });
    expect(swapPreview.ghostBoxes).toHaveLength(2);
    expect(swapPreview.ghostBoxes).toEqual([
      { x: 300, y: 200, w: 100, h: 60 },
      { x: 100, y: 100, w: 40, h: 20 },
    ]);

    const swapWithSizePreview = previewSwapPosition(s.editor, 'tl', true)!;
    expect(swapWithSizePreview.ghostBoxes).toEqual([
      { x: 300, y: 200, w: 40, h: 20 },
      { x: 100, y: 100, w: 100, h: 60 },
    ]);
  });
});

describe('递进过渡（类似 Illustrator 混合）', () => {
  it('按首尾对象等步递进尺寸、旋转、圆角、不透明度与纯色填充，且按九宫格固定锚点并支持一步撤销', () => {
    const s = scene(ck, [
      [100, 200, 40, 40],
      [220, 200, 40, 40],
      [340, 200, 40, 40],
      [460, 200, 40, 40],
      [580, 200, 40, 40],
    ]);
    const [n0, n1, n2, n3, n4] = s.rects as [NodeId, NodeId, NodeId, NodeId, NodeId];
    const rot80 = (80 * Math.PI) / 180;
    s.store.transact('setup', (tx) => {
      tx.update(n0, { fill: solid(rgba(1, 0, 0)), cornerRadius: 0, opacity: 0.2 });
      const m = rotation(rot80);
      tx.update(n4, {
        size: [200, 120],
        transform: [m[0], m[1], m[2], m[3], 580, 200],
        fill: solid(rgba(0, 0, 1)),
        cornerRadius: 20,
        opacity: 1,
      });
    });

    // 乱序选中也能按空间从左到右自动排序，绕中心锚点递进
    s.editor.select([n2, n4, n0, n3, n1]);
    expect(s.editor.commands.canRun('arrange.stepBlend')).toBe(true);
    const preview = previewStepBlend(s.editor, { origin: 'mc' })!;
    expect(preview.ghostBoxes).toHaveLength(5);
    expect(preview.anchorPoints).toHaveLength(2);

    const beforeCenter2 = s.editor.geometry.worldBounds(s.store.get(n2)!);
    s.editor.commands.run('arrange.stepBlend', { origin: 'mc' });

    // 尺寸等分：40 → 80 → 120 → 160 → 200；高度 40 → 60 → 80 → 100 → 120
    expect([size(s, n0), size(s, n1), size(s, n2), size(s, n3), size(s, n4)]).toEqual([
      [40, 40],
      [80, 60],
      [120, 80],
      [160, 100],
      [200, 120],
    ]);
    // 旋转角度等分：0° → 20° → 40° → 60° → 80°
    const deg = (id: NodeId) => {
      const m = s.store.get(id)!.transform;
      return (Math.atan2(m[1], m[0]) * 180) / Math.PI;
    };
    expect(deg(n0)).toBeCloseTo(0, 4);
    expect(deg(n1)).toBeCloseTo(20, 4);
    expect(deg(n2)).toBeCloseTo(40, 4);
    expect(deg(n3)).toBeCloseTo(60, 4);
    expect(deg(n4)).toBeCloseTo(80, 4);

    // 中心锚点保持不动
    const afterCenter2 = s.editor.geometry.worldBounds(s.store.get(n2)!);
    expect(afterCenter2.x + afterCenter2.w / 2).toBeCloseTo(beforeCenter2.x + beforeCenter2.w / 2, 3);
    expect(afterCenter2.y + afterCenter2.h / 2).toBeCloseTo(beforeCenter2.y + beforeCenter2.h / 2, 3);

    // 圆角、不透明度、纯色填充等分插值
    const mid = s.store.get(n2) as RectNode;
    expect(mid.cornerRadius).toBeCloseTo(10, 4);
    expect(mid.opacity).toBeCloseTo(0.6, 4);
    expect(mid.fill).toEqual(solid(rgba(0.5, 0, 0.5)));

    // 一步撤销全部恢复
    s.store.undo();
    expect(size(s, n2)).toEqual([40, 40]);
    expect(deg(n2)).toBeCloseTo(0, 4);
  });

  it('5 个完全相同的图形点递进过渡时自动生成 0.5×→1.5× 从小到大阶梯；Shift 同时过渡位置；少于 3 个不可用', () => {
    const s = scene(ck, [
      [100, 100, 100, 100],
      [200, 300, 100, 100],
      [300, 150, 100, 100],
      [400, 260, 100, 100],
      [500, 100, 100, 100],
    ]);
    // 只有 2 个不可用
    s.editor.select([s.rects[0]!, s.rects[1]!]);
    expect(s.editor.commands.canRun('arrange.stepBlend')).toBe(false);

    // 5 个完全相同图形：按 0.5× → 1.5× 从小到大阶梯，且 Shift 同步沿首尾连线摆平位置
    s.editor.select([...s.rects]);
    s.editor.commands.run('arrange.stepBlend', { origin: 'mc', includePosition: true });
    expect(s.rects.map((id) => size(s, id)[0])).toEqual([50, 75, 100, 125, 150]);
    // 中间对象中心 Y 均落在 y=150（首尾中心 Y 都是 150）
    for (const id of s.rects) {
      const b = s.editor.geometry.worldBounds(s.store.get(id)!);
      expect(b.y + b.h / 2).toBeCloseTo(150, 3);
    }
  });
});
