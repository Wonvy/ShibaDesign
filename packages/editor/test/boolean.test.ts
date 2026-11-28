import { beforeAll, describe, expect, it } from 'vitest';
import { rgba, solid, type NodeId, type PathNode } from '@shiba/core';
import type { CanvasKit } from '@shiba/renderer';
import { canvasKit, pointer, scene, type Scene } from './helpers';

let ck: CanvasKit;
beforeAll(async () => {
  ck = await canvasKit();
});

const BLUE = solid(rgba(0, 0, 1));
const GREEN = solid(rgba(0, 1, 0));

/** 用选择工具在某处单击 */
function click(s: Scene, at: { x: number; y: number }) {
  s.editor.tool.onPointerDown!(pointer(at), s.editor);
  s.editor.tool.onPointerUp!(pointer(at, { down: false }), s.editor);
}

/** 双击：先是单击，再是双击事件（clicks 是之前单击几次） */
function doubleClick(s: Scene, at: { x: number; y: number }, clicks = 2) {
  for (let i = 0; i < clicks; i++) click(s, at);
  s.editor.tool.onDoubleClick!(pointer(at), s.editor);
}

/** 编组里在这一点上的那一块 */
function pieceAt(s: Scene, group: NodeId, x: number, y: number): PathNode[] {
  return s.store
    .children(group)
    .filter((c): c is PathNode => c.type === 'path')
    .filter((c) => s.editor.geometry.hitTest(x, y, [c.id], 0) !== null);
}

describe('分割', () => {
  it('两个重叠的方块切成三块，重叠的那块是上面的颜色；换成一个编组，一步撤销', () => {
    const s = scene(ck, [
      [100, 100, 100, 100],
      [150, 150, 100, 100],
    ]);
    s.store.transact('blue', (tx) => tx.update(s.rects[1]!, { fill: BLUE }));
    s.editor.select([...s.rects]);
    expect(s.editor.commands.canRun('boolean.divide')).toBe(true);
    s.editor.commands.run('boolean.divide');

    const group = s.editor.selection[0]!;
    expect(s.store.get(group)?.type).toBe('group');
    expect(s.store.children(group)).toHaveLength(3);
    expect(s.rects.some((id) => s.store.has(id))).toBe(false);
    expect(pieceAt(s, group, 125, 125).map((p) => p.fill)).toEqual([solid(rgba(1, 0, 0))]);
    expect(pieceAt(s, group, 175, 175).map((p) => p.fill)).toEqual([BLUE]);
    expect(pieceAt(s, group, 225, 225).map((p) => p.fill)).toEqual([BLUE]);
    // 整体还是原来的范围
    expect(s.editor.geometry.worldBounds(s.store.get(group)!)).toEqual({ x: 100, y: 100, w: 150, h: 150 });

    s.editor.commands.run('edit.undo');
    expect(s.rects.every((id) => s.store.has(id))).toBe(true);
    expect(s.store.has(group)).toBe(false);
  });

  it('不连着的部分各是一块；描边跟着来源形状', () => {
    const s = scene(ck, [
      [100, 100, 300, 100],
      [200, 50, 100, 200],
    ]);
    const stroke = { color: rgba(0, 0, 0), width: 2, align: 'center' as const };
    s.store.transact('style', (tx) => tx.update(s.rects[1]!, { fill: GREEN, stroke: { ...stroke } as never }));
    s.editor.select([...s.rects]);
    s.editor.commands.run('boolean.divide');
    const group = s.editor.selection[0]!;
    const pieces = s.store.children(group) as PathNode[];
    expect(pieces).toHaveLength(5);
    expect(pieces.filter((p) => p.stroke !== null)).toHaveLength(3);
  });

  it('只选一个形状时不能分割、修边', () => {
    const s = scene(ck, [[100, 100, 100, 100]]);
    s.editor.select([s.rects[0]!]);
    expect(s.editor.commands.canRun('boolean.divide')).toBe(false);
    expect(s.editor.commands.canRun('boolean.trim')).toBe(false);
  });
});

describe('修边', () => {
  it('每个去掉被上面盖住的部分，去掉描边；全被盖住的没有', () => {
    const s = scene(ck, [
      [120, 120, 20, 20],
      [100, 100, 100, 100],
      [150, 100, 100, 100],
    ]);
    s.store.transact('style', (tx) => {
      tx.update(s.rects[1]!, { fill: BLUE });
      tx.update(s.rects[2]!, { fill: GREEN, opacity: 0.5 });
    });
    s.editor.select([...s.rects]);
    s.editor.commands.run('boolean.trim');
    const group = s.editor.selection[0]!;
    const pieces = s.store.children(group) as PathNode[];
    expect(pieces.map((p) => p.fill)).toEqual([BLUE, GREEN]);
    expect(pieces.every((p) => p.stroke === null)).toBe(true);
    expect(pieces[1]!.opacity).toBe(0.5);
    expect(pieceAt(s, group, 125, 150).map((p) => p.fill)).toEqual([BLUE]);
    expect(pieceAt(s, group, 175, 150).map((p) => p.fill)).toEqual([GREEN]);
  });
});

describe('进入布尔组', () => {
  /** 大方块减去右下角的小方块 */
  function subtracted() {
    const s = scene(ck, [
      [100, 100, 200, 200],
      [250, 250, 100, 100],
    ]);
    s.editor.select([...s.rects]);
    s.editor.commands.run('boolean.create', 'subtract');
    return { s, group: s.editor.selection[0]! };
  }

  it('双击选中鼠标下面的运算对象；进入后单击被减掉的地方也能选中上面那个，拖它结果跟着变', () => {
    const { s, group } = subtracted();
    expect(s.store.get(group)?.type).toBe('boolean');
    // 单击选中整个布尔组
    click(s, { x: 150, y: 150 });
    expect(s.editor.selection).toEqual([group]);
    doubleClick(s, { x: 150, y: 150 });
    expect(s.editor.selection).toEqual([s.rects[0]]);

    // (270, 270) 被减掉了，布尔组的结果点不中，但已经进入了它
    click(s, { x: 270, y: 270 });
    expect(s.editor.selection).toEqual([s.rects[1]]);
    // (320, 320) 在小方块伸出去的地方：也是它
    click(s, { x: 320, y: 320 });
    expect(s.editor.selection).toEqual([s.rects[1]]);

    const outline = () => s.editor.geometry.outlineOf(s.store.get(group)!);
    expect(outline().contains(270, 270)).toBe(false);
    const select = s.editor.tool;
    select.onPointerDown!(pointer({ x: 270, y: 270 }), s.editor);
    select.onPointerMove!(pointer({ x: 260, y: 260 }), s.editor);
    select.onPointerMove!(pointer({ x: 140, y: 140 }), s.editor);
    select.onPointerUp!(pointer({ x: 140, y: 140 }, { down: false }), s.editor);
    // 小方块挪到 (120, 120)：减掉的地方跟着挪，原来减掉的地方露出来
    expect(outline().contains(270, 270)).toBe(true);
    expect(outline().contains(150, 150)).toBe(false);
    // 还在布尔组里
    expect(s.store.get(s.rects[1]!)?.parent).toBe(group);
  });

  it('在布尔组外面的空白处双击：退出来，选中布尔组', () => {
    const { s, group } = subtracted();
    doubleClick(s, { x: 150, y: 150 });
    expect(s.editor.selection).toEqual([s.rects[0]]);
    // 和"在组里双击空白处"的测试一样：第一下点在空白处（选区被清掉），紧接着双击
    doubleClick(s, { x: 600, y: 500 }, 1);
    expect(s.editor.selection).toEqual([group]);
  });
});
