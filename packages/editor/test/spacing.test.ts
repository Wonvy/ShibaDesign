import { beforeAll, describe, expect, it } from 'vitest';
import { applyToPoint, multiply, rotation, translation, worldTransform, type PathNode } from '@shiba/core';
import type { CanvasKit } from '@shiba/renderer';
import { hitSpacingHandle, selectionSpacing } from '../src';
import { canvasKit, pointer, scene, type Scene } from './helpers';

let ck: CanvasKit;
beforeAll(async () => {
  ck = await canvasKit();
});

const xs = (s: Scene) => s.rects.map((id) => s.store.get(id)!.transform[4]);
const ys = (s: Scene) => s.rects.map((id) => s.store.get(id)!.transform[5]);

describe('按固定间距分布', () => {
  it('没有基准时最左边的不动，空隙都等于给的间距；一步撤销', () => {
    const s = scene(ck, [
      [500, 100, 80, 80],
      [100, 100, 100, 100],
      [300, 150, 50, 50],
    ]);
    s.editor.select([...s.rects]);
    s.editor.commands.run('arrange.distributeGap', { axis: 'x', gap: 24 });
    // 最左边的（第二个，x = 100）不动：100 + 100 + 24 = 224，224 + 50 + 24 = 298
    expect(xs(s)).toEqual([298, 100, 224]);
    expect(ys(s)).toEqual([100, 100, 150]);
    s.editor.commands.run('edit.undo');
    expect(xs(s)).toEqual([500, 100, 300]);
  });

  it('设了对齐基准时它不动；两个对象也能分布；纵向', () => {
    const s = scene(ck, [
      [100, 100, 100, 100],
      [100, 400, 100, 50],
    ]);
    s.editor.select([...s.rects]);
    s.editor.setKeyObject(s.rects[1]!);
    s.editor.commands.run('arrange.distributeGap', { axis: 'y', gap: 10 });
    expect(ys(s)).toEqual([290, 400]);
    s.editor.select([s.rects[0]!]);
    expect(s.editor.commands.canRun('arrange.distributeGap', { axis: 'y', gap: 10 })).toBe(false);
  });
});

describe('对齐锚点', () => {
  /** 正方形转成路径，把右下角的锚点往右挪 50，再框选右边的两个锚点 */
  function skewed() {
    const s = scene(ck, [[100, 100, 100, 100]]);
    s.editor.select([s.rects[0]!]);
    s.editor.commands.run('path.flatten');
    s.editor.setTool('direct');
    const tool = s.editor.tools.get('direct')!;
    tool.onPointerDown!(pointer({ x: 200, y: 200 }), s.editor);
    tool.onPointerMove!(pointer({ x: 220, y: 200 }), s.editor);
    tool.onPointerMove!(pointer({ x: 250, y: 200 }), s.editor);
    tool.onPointerUp!(pointer({ x: 250, y: 200 }, { down: false }), s.editor);
    tool.onPointerDown!(pointer({ x: 190, y: 50 }), s.editor);
    tool.onPointerMove!(pointer({ x: 270, y: 260 }), s.editor);
    tool.onPointerUp!(pointer({ x: 270, y: 260 }, { down: false }), s.editor);
    return s;
  }

  /** 路径的锚点换到世界坐标 */
  const worldAnchors = (s: Scene) => {
    const node = s.store.get(s.rects[0]!) as PathNode;
    const m = worldTransform(s.store, node.id);
    return node.subpaths[0]!.anchors.map((a) => applyToPoint(m, a.x, a.y).map((v) => Math.round(v * 1000) / 1000));
  };

  it('选中两个以上锚点时对齐按钮对齐的是锚点，不是整个对象', () => {
    const s = skewed();
    expect(s.editor.commands.canRun('anchor.align', 'left')).toBe(true);
    s.editor.commands.run('arrange.align', 'left');
    // 右边两个锚点对齐到它们的左边（x = 200），又是正方形了；左边的两个没动
    expect(worldAnchors(s)).toEqual([
      [100, 100],
      [200, 100],
      [200, 200],
      [100, 200],
    ]);
    expect(s.editor.geometry.worldBounds(s.store.get(s.rects[0]!)!)).toEqual({ x: 100, y: 100, w: 100, h: 100 });
  });

  it('转过角度的路径按世界坐标对齐', () => {
    const s = skewed();
    // 绕路径中心转 90°：世界坐标里右边两个锚点变成下边两个
    const node = s.store.get(s.rects[0]!)!;
    const turn = multiply(translation(175, 150), multiply(rotation(Math.PI / 2), translation(-175, -150)));
    s.store.transact('rotate', (tx) => tx.update(node.id, { transform: multiply(turn, node.transform) }));
    const before = worldAnchors(s);
    s.editor.commands.run('anchor.align', 'top');
    const after = worldAnchors(s);
    // 选中的两个锚点（第 2、3 个）对齐到它们之中靠上的那个，横坐标不变；另外两个不动
    expect(after[1]![1]).toBeCloseTo(Math.min(before[1]![1]!, before[2]![1]!));
    expect(after[2]![1]).toBeCloseTo(Math.min(before[1]![1]!, before[2]![1]!));
    expect(after[1]![0]).toBeCloseTo(before[1]![0]!);
    expect(after[2]![0]).toBeCloseTo(before[2]![0]!);
    expect(after[0]).toEqual(before[0]);
    expect(after[3]).toEqual(before[3]);
  });

  it('只选了一个锚点时还是对齐整个对象', () => {
    const s = scene(ck, [[100, 100, 100, 100]]);
    s.editor.select([s.rects[0]!]);
    s.editor.commands.run('path.flatten');
    s.editor.setTool('direct');
    const tool = s.editor.tools.get('direct')!;
    tool.onPointerDown!(pointer({ x: 200, y: 200 }), s.editor);
    tool.onPointerUp!(pointer({ x: 200, y: 200 }, { down: false }), s.editor);
    expect(s.editor.commands.canRun('anchor.align', 'left')).toBe(false);
    s.editor.commands.run('arrange.align', 'left');
    // 对齐到画板左边
    expect(s.editor.geometry.worldBounds(s.store.get(s.rects[0]!)!).x).toBe(0);
  });
});

describe('选区的间距拖柄', () => {
  const row = [
    [100, 100, 100, 100],
    [300, 120, 50, 50],
    [450, 100, 80, 80],
  ] as const;

  it('等间距排成一排时出拖柄，拖它一起改间距，最前面的不动；一步撤销', () => {
    const s = scene(ck, row);
    s.editor.select([...s.rects]);
    const spacing = selectionSpacing(s.editor);
    expect(spacing?.axis).toBe('x');
    expect(spacing?.gap).toBe(100);
    expect(spacing?.gaps.map((g) => g.center)).toEqual([
      { x: 250, y: 145 },
      { x: 400, y: 145 },
    ]);
    expect(hitSpacingHandle(s.editor, 252, 140)).not.toBeNull();
    expect(hitSpacingHandle(s.editor, 250, 190)).toBeNull();

    const select = s.editor.tool;
    select.onPointerDown!(pointer({ x: 250, y: 145 }), s.editor);
    select.onPointerMove!(pointer({ x: 260, y: 145 }), s.editor);
    select.onPointerMove!(pointer({ x: 270.4, y: 160 }), s.editor);
    select.onPointerUp!(pointer({ x: 270.4, y: 160 }, { down: false }), s.editor);
    // 间距 100 → 120（取整），只在横向挪
    expect(xs(s)).toEqual([100, 320, 490]);
    expect(ys(s)).toEqual([100, 120, 100]);
    expect(selectionSpacing(s.editor)?.gap).toBe(120);
    s.editor.commands.run('edit.undo');
    expect(xs(s)).toEqual([100, 300, 450]);
  });

  it('间距拖不到 0 以下；按 Esc 取消回到拖之前', () => {
    const s = scene(ck, row);
    s.editor.select([...s.rects]);
    const select = s.editor.tool;
    select.onPointerDown!(pointer({ x: 250, y: 145 }), s.editor);
    select.onPointerMove!(pointer({ x: 50, y: 145 }), s.editor);
    expect(xs(s)).toEqual([100, 200, 250]);
    select.onCancel!(s.editor);
    expect(xs(s)).toEqual([100, 300, 450]);
  });

  it('空隙不相等、有锁住的、只选了一个时没有拖柄；竖着排的也认', () => {
    const uneven = scene(ck, [
      [100, 100, 100, 100],
      [300, 100, 50, 50],
      [500, 100, 80, 80],
    ]);
    uneven.editor.select([...uneven.rects]);
    expect(selectionSpacing(uneven.editor)).toBeNull();

    const s = scene(ck, row);
    s.store.transact('lock', (tx) => tx.update(s.rects[1]!, { locked: true }));
    s.editor.select([...s.rects]);
    expect(selectionSpacing(s.editor)).toBeNull();
    s.editor.select([s.rects[0]!]);
    expect(selectionSpacing(s.editor)).toBeNull();

    const column = scene(ck, [
      [100, 50, 100, 100],
      [100, 170, 100, 40],
    ]);
    column.editor.select([...column.rects]);
    expect(selectionSpacing(column.editor)).toMatchObject({ axis: 'y', gap: 20 });
  });
});
