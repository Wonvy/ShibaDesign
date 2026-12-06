import { beforeAll, describe, expect, it } from 'vitest';
import type { CanvasKit } from '@shiba/renderer';
import { previewAlign, previewDistribute } from '../src';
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
const y = (s: Scene, i: number) => s.store.get(s.rects[i]!)!.transform[5];
const w = (s: Scene, i: number) => s.store.get(s.rects[i]!)!.size[0];
const h = (s: Scene, i: number) => s.store.get(s.rects[i]!)!.size[1];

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

describe('参照对象、Shift 整体偏移、Ctrl 延伸对齐与坐标可视化预览', () => {
  const boxes = [
    [100, 100, 100, 60],
    [300, 200, 80, 40],
    [500, 300, 60, 80],
  ] as const;

  it('先选 / 后选 / 画板 / 参考线四种参照与居中对齐', () => {
    const s = scene(ck, boxes);
    const [a, b, c] = s.rects;
    // 选择顺序：b 先选，c 后选
    s.editor.select([b!, a!, c!]);
    s.editor.setView({ alignReference: 'first' });
    s.editor.commands.run('arrange.align', { mode: 'left' });
    expect([x(s, 0), x(s, 1), x(s, 2)]).toEqual([300, 300, 300]);

    // 切到后选（c，右边在 360）
    s.editor.setView({ alignReference: 'last' });
    s.editor.commands.run('arrange.align', { mode: 'right' });
    expect([x(s, 0), x(s, 1), x(s, 2)]).toEqual([260, 280, 300]);

    // 切到画板并同时水平垂直居中（画板 1000×600，中心 (500, 300)）
    s.editor.setView({ alignReference: 'container' });
    s.editor.commands.run('arrange.align', { mode: 'center' });
    expect([x(s, 0), y(s, 0)]).toEqual([450, 270]);
    expect([x(s, 1), y(s, 1)]).toEqual([460, 280]);

    // 参考线模式：在 x=220 加一条参考线，单选对象向最近参考线左对齐
    s.store.transact('guide', (tx) => tx.update(s.board, { guides: [{ id: 'g1', axis: 'x', offset: 220 }] }));
    s.editor.setView({ alignReference: 'guide' });
    s.editor.select([a!]);
    s.editor.commands.run('arrange.align', { mode: 'left' });
    expect(x(s, 0)).toBe(220);
  });

  it('Shift 整体偏移模式保持多选之间的相对位置', () => {
    const s = scene(ck, [
      [100, 100, 100, 50],
      [250, 150, 50, 50],
    ]);
    s.editor.select([...s.rects]);
    // 选区外框 [100, 100, 200, 100]，画板宽 1000，Shift+左对齐整体贴到画板左边 x=0
    s.editor.commands.run('arrange.align', { mode: 'left', shift: true });
    expect([x(s, 0), x(s, 1)]).toEqual([0, 150]);
    expect([y(s, 0), y(s, 1)]).toEqual([100, 150]);

    // Shift+居中：整个选区作为一个整体落到画板中心 (500, 300)
    s.editor.commands.run('arrange.align', { mode: 'center', shift: true });
    // 选区宽 200 高 100 → 左上角到 (400, 250)，第二个相对偏移 (+150, +50)
    expect([x(s, 0), y(s, 0)]).toEqual([400, 250]);
    expect([x(s, 1), y(s, 1)]).toEqual([550, 300]);
  });

  it('Ctrl 延伸对齐模式：对边不动，目标边拉伸到参照边', () => {
    const s = scene(ck, [
      [100, 100, 100, 60], // 右边 200，底边 160
      [400, 200, 80, 50], // 右边 480，底边 250
    ]);
    s.editor.select([...s.rects]);
    // 选区右边在 480：第一个矩形右延伸，左边 100 不动，宽拉成 380
    s.editor.commands.run('arrange.align', { mode: 'right', stretch: true });
    expect([x(s, 0), w(s, 0)]).toEqual([100, 380]);
    expect([x(s, 1), w(s, 1)]).toEqual([400, 80]);

    // 选区顶边在 100：第二个矩形上延伸，底边 250 不动，顶边拉到 100、高拉成 150
    s.editor.commands.run('arrange.align', { mode: 'top', stretch: true });
    expect([y(s, 1), h(s, 1)]).toEqual([100, 150]);
    expect(y(s, 1) + h(s, 1)).toBe(250);
  });

  it('previewAlign 与 previewDistribute 生成坐标参考线与虚线目标框', () => {
    const s = scene(ck, boxes);
    s.editor.select([...s.rects]);
    const leftPreview = previewAlign(s.editor, { mode: 'left' })!;
    expect(leftPreview.tone).toBe('align');
    expect(leftPreview.lines).toHaveLength(1);
    expect(leftPreview.lines[0]).toMatchObject({ axis: 'x', value: 100, axisLabel: 'X' });
    expect(leftPreview.ghostBoxes).toHaveLength(2);

    const centerPreview = previewAlign(s.editor, { mode: 'center', reference: 'container' })!;
    expect(centerPreview.centerLabel).toMatchObject({ x: 500, y: 300 });
    expect(centerPreview.lines).toHaveLength(2);

    const stretchPreview = previewAlign(s.editor, { mode: 'right', stretch: true })!;
    expect(stretchPreview.tone).toBe('stretch');
    expect(stretchPreview.ghostBoxes[0]!.w).toBe(460);

    const distPreview = previewDistribute(s.editor, 'hspacing')!;
    expect(distPreview.lines).toHaveLength(2);
    expect(distPreview.ghostBoxes.length).toBeGreaterThan(0);
  });
});
