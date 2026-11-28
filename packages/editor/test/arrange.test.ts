import { beforeAll, describe, expect, it } from 'vitest';
import type { CanvasKit } from '@shiba/renderer';
import { canvasKit, pointer, scene, type Scene } from './helpers';

let ck: CanvasKit;
beforeAll(async () => {
  ck = await canvasKit();
});

/** 用选择工具在某处单击（按下、原地松开） */
function click(s: Scene, at: { x: number; y: number }, options: { alt?: boolean; shift?: boolean } = {}) {
  const tool = s.editor.tool;
  tool.onPointerDown!(pointer(at, options), s.editor);
  tool.onPointerUp!(pointer(at, { ...options, down: false }), s.editor);
}

const x = (s: Scene, i: number) => s.store.get(s.rects[i]!)!.transform[4];

describe('对齐基准', () => {
  const boxes = [
    [100, 100, 100, 100],
    [300, 150, 50, 50],
    [500, 250, 80, 80],
  ] as const;

  it('⌥ 单击多选里的一个设为对齐基准，对齐时它不动、别的向它对齐；再 ⌥ 单击取消', () => {
    const s = scene(ck, boxes);
    s.editor.select([...s.rects]);
    click(s, { x: 325, y: 175 }, { alt: true });
    expect(s.editor.keyObject).toBe(s.rects[1]);
    // 选区没有收拢成一个
    expect(s.editor.selection).toHaveLength(3);

    s.editor.commands.run('arrange.align', 'left');
    expect([x(s, 0), x(s, 1), x(s, 2)]).toEqual([300, 300, 300]);
    s.editor.commands.run('arrange.align', 'right');
    // 基准的右边是 350
    expect([x(s, 0), x(s, 1), x(s, 2)]).toEqual([250, 300, 270]);

    click(s, { x: 325, y: 175 }, { alt: true });
    expect(s.editor.keyObject).toBeNull();
    s.editor.commands.run('arrange.align', 'left');
    // 没有基准：对齐到选区的左边（250）
    expect([x(s, 0), x(s, 1), x(s, 2)]).toEqual([250, 250, 250]);
  });

  it('换了选区、只剩一个、或者删掉了基准，基准自动去掉', () => {
    const s = scene(ck, boxes);
    s.editor.select([...s.rects]);
    s.editor.setKeyObject(s.rects[2]!);
    expect(s.editor.keyObject).toBe(s.rects[2]);
    // 不在选区里的设不上
    s.editor.select([s.rects[0]!, s.rects[1]!]);
    expect(s.editor.keyObject).toBeNull();
    s.editor.setKeyObject(s.rects[2]!);
    expect(s.editor.keyObject).toBeNull();

    s.editor.setKeyObject(s.rects[1]!);
    expect(s.editor.keyObject).toBe(s.rects[1]);
    s.store.transact('delete', (tx) => tx.remove(s.rects[1]!));
    expect(s.editor.keyObject).toBeNull();
  });

  it('右键点中多选里的一个：菜单知道点中的是谁，命令设为基准，再执行一次取消', () => {
    const s = scene(ck, boxes);
    s.editor.select([...s.rects]);
    const info = s.editor.contextAt(540, 290);
    expect(info.target).toMatchObject({ kind: 'object', hit: s.rects[2] });
    s.editor.commands.run('arrange.keyObject', s.rects[2]!);
    expect(s.editor.keyObject).toBe(s.rects[2]);
    s.editor.commands.run('arrange.keyObject', s.rects[2]!);
    expect(s.editor.keyObject).toBeNull();
    expect(s.editor.commands.canRun('arrange.keyObject', null)).toBe(false);
  });
});

describe('按视觉边界对齐', () => {
  it('打开后按画出来的范围对齐：描边粗细不同的两个形状，看得见的左边对齐', () => {
    const s = scene(ck, [
      [100, 100, 100, 100],
      [300, 300, 100, 100],
    ]);
    // 第二个的描边 20 宽（居中，往外伸 10）
    s.store.transact('stroke', (tx) =>
      tx.update(s.rects[1]!, { stroke: { color: { r: 0, g: 0, b: 0, a: 1 }, width: 20 } }),
    );
    s.editor.select([...s.rects]);
    s.editor.commands.run('arrange.align', 'left');
    // 几何外框对齐：两个都在 100
    expect([x(s, 0), x(s, 1)]).toEqual([100, 100]);
    s.editor.setView({ alignVisual: true });
    s.editor.commands.run('arrange.align', 'left');
    // 看得见的左边：第一个没有描边，在 100；第二个的描边往外伸 10，要挪到 110
    const visible = (i: number) => s.editor.geometry.drawnBounds(s.store.get(s.rects[i]!)!).x + x(s, i);
    expect(visible(0)).toBeCloseTo(visible(1), 6);
  });
});
