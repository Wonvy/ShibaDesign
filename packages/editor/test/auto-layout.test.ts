import { beforeAll, describe, expect, it } from 'vitest';
import {
  createNode,
  instanceNodes,
  isAutoLayout,
  rgba,
  solid,
  translation,
  worldTransform,
  type AutoLayout,
  type FrameNode,
  type GroupNode,
  type NodeId,
  type SceneNode,
} from '@shiba/core';
import type { CanvasKit } from '@shiba/renderer';
import { hitLayoutHandle, layoutAfterDrag, layoutHandles, layoutOrder } from '../src';
import { layoutInsertion } from '../src/auto-layout';
import { addInterFont, canvasKit, pointer, scene, type Scene } from './helpers';

let ck: CanvasKit;
beforeAll(async () => {
  ck = await canvasKit();
});

const pos = (s: Scene, id: NodeId) => {
  const n = s.store.get(id) as SceneNode;
  return [n.transform[4], n.transform[5]];
};
const frameOf = (s: Scene, id: NodeId) => s.store.get(id) as FrameNode;
const worldTransformOf = (s: Scene, id: NodeId) => worldTransform(s.store, id);

/** 三个高低不一的矩形横着排，⇧A 包成自动布局画框 */
function wrapped() {
  const s = scene(ck, [
    [300, 100, 40, 40],
    [100, 100, 60, 30],
    [200, 110, 50, 20],
  ]);
  s.editor.select([...s.rects]);
  s.editor.commands.run('frame.autoLayout');
  return { ...s, frame: s.editor.selection[0]! };
}

function setLayout(s: Scene, frame: NodeId, patch: Partial<AutoLayout>) {
  const f = frameOf(s, frame);
  s.store.transact('layout', (tx) => tx.update(frame, { layout: { ...f.layout!, ...patch } }));
  s.store.sealHistory();
}

describe('加自动布局', () => {
  it('⇧A 把选中的对象包进画框：按位置排先后，间距取平均空隙，画框包住内容；一步撤销', () => {
    const s = wrapped();
    const frame = frameOf(s, s.frame);
    expect(frame.layout).toMatchObject({ direction: 'horizontal', gap: 45, padding: [0, 0, 0, 0] });
    expect(frame.layout!.sizing).toEqual({ h: 'hug', v: 'hug' });
    // 层序按从左到右：第二个（x=100）、第三个（x=200）、第一个（x=300）
    expect(s.store.children(s.frame).map((n) => n.id)).toEqual([s.rects[1], s.rects[2], s.rects[0]]);
    // 排好以后：靠上对齐，一个接一个，间距 45（原来的两个空隙 40 和 50 的平均）
    expect(pos(s, s.rects[1]!)).toEqual([0, 0]);
    expect(pos(s, s.rects[2]!)).toEqual([105, 0]);
    expect(pos(s, s.rects[0]!)).toEqual([200, 0]);
    expect(frame.size).toEqual([240, 40]);
    s.store.undo();
    expect(s.store.get(s.frame)).toBeUndefined();
    expect(pos(s, s.rects[0]!)).toEqual([300, 100]);
  });

  it('改间距、方向、对齐时里面的东西重新排；去掉自动布局后东西留在原处', () => {
    const s = wrapped();
    setLayout(s, s.frame, { gap: 10, align: 'end' });
    expect(pos(s, s.rects[2]!)).toEqual([70, 20]);
    expect(frameOf(s, s.frame).size).toEqual([170, 40]);
    setLayout(s, s.frame, { direction: 'vertical', align: 'start' });
    expect(pos(s, s.rects[2]!)).toEqual([0, 40]);
    expect(frameOf(s, s.frame).size).toEqual([60, 110]);
    s.editor.select([s.frame]);
    s.editor.commands.run('frame.removeAutoLayout');
    expect(frameOf(s, s.frame).layout).toBeUndefined();
    expect(pos(s, s.rects[2]!)).toEqual([0, 40]);
  });

  it('子对象变大，后面的往后挪，包住内容的画框跟着变大', () => {
    const s = wrapped();
    s.store.transact('grow', (tx) => tx.update(s.rects[1]!, { size: [100, 30] }));
    expect(pos(s, s.rects[2]!)).toEqual([145, 0]);
    expect(frameOf(s, s.frame).size[0]).toBe(280);
  });

  it('填满：占满固定大小的画框剩下的空间；用户自己拖它的大小就变回固定', () => {
    const s = wrapped();
    const f = frameOf(s, s.frame);
    s.store.transact('fixed', (tx) => {
      tx.update(s.frame, { size: [400, 60], layout: { ...f.layout!, sizing: { h: 'fixed', v: 'fixed' } } });
      tx.update(s.rects[2]!, { layoutSizing: { h: 'fill', v: 'fill' } });
    });
    // 可用 400 - 60 - 40 - 两个间距 90 = 210
    expect((s.store.get(s.rects[2]!) as SceneNode).size).toEqual([210, 60]);
    expect(pos(s, s.rects[0]!)).toEqual([360, 0]);
    s.store.transact('user resize', (tx) => tx.update(s.rects[2]!, { size: [100, 60] }));
    expect(s.store.get(s.rects[2]!)?.layoutSizing).toEqual({ h: 'fixed', v: 'fill' });
    expect((s.store.get(s.rects[2]!) as SceneNode).size[0]).toBe(100);
  });

  it('用户拖包住内容的画框，它就变成固定大小', () => {
    const s = wrapped();
    s.store.transact('user resize', (tx) => tx.update(s.frame, { size: [500, 40] }));
    expect(frameOf(s, s.frame).layout!.sizing).toEqual({ h: 'fixed', v: 'hug' });
    expect(frameOf(s, s.frame).size).toEqual([500, 40]);
  });

  it('不参与自动布局的子对象不动，也不占位置', () => {
    const s = wrapped();
    s.store.transact('ignore', (tx) => tx.update(s.rects[2]!, { layoutIgnore: true, transform: translation(5, 80) }));
    expect(pos(s, s.rects[2]!)).toEqual([5, 80]);
    expect(pos(s, s.rects[0]!)).toEqual([105, 0]);
  });

  it('嵌套：里层包住内容的画框变大，外层跟着重新排', () => {
    const s = wrapped();
    const outer = s.store.transact('outer', (tx) => {
      const node = tx.create(
        createNode('frame', {
          parent: s.board,
          index: 'z0',
          seq: 9,
          transform: translation(0, 300),
          size: [10, 10],
          fill: null,
          stroke: null,
          cornerRadius: 0,
          clip: false,
          layout: {
            direction: 'vertical',
            gap: 5,
            padding: [10, 10, 10, 10],
            justify: 'start',
            align: 'start',
            sizing: { h: 'hug', v: 'hug' },
          },
        }),
      );
      tx.update(s.frame, { parent: node.id, index: 'a0' });
      return node.id;
    });
    expect(frameOf(s, outer).size).toEqual([260, 60]);
    s.store.transact('grow', (tx) => tx.update(s.rects[0]!, { size: [40, 100] }));
    expect(frameOf(s, s.frame).size).toEqual([240, 100]);
    expect(frameOf(s, outer).size).toEqual([260, 120]);
  });
});

describe('在自动布局里拖动', () => {
  it('拖子对象越过旁边的：拖动中旁边的实时让出位置，松手后排进空位；一步撤销', () => {
    const s = wrapped();
    const select = s.editor.tools.get('select')!;
    s.editor.select([s.rects[1]!]);
    // 第一个（0..60）的中心是世界坐标 (130, 115)，往右拖过第二个的中心（230）
    select.onPointerDown!(pointer({ x: 130, y: 115 }), s.editor);
    select.onPointerMove!(pointer({ x: 140, y: 115 }), s.editor);
    // 刚开始拖：空位在它原来的位置，别的不动
    expect(s.editor.layoutDrag).toMatchObject({ target: s.frame, position: 0, sizes: [[60, 30]] });
    expect(pos(s, s.rects[2]!)).toEqual([105, 0]);
    select.onPointerMove!(pointer({ x: 240, y: 115 }, { mod: true }), s.editor);
    // 拖的跟着鼠标走；第二个已经让到最前面，空位挪到它后面，第三个不动，画框大小不变
    expect(pos(s, s.rects[1]!)).toEqual([110, 0]);
    expect(s.editor.layoutDrag).toMatchObject({ target: s.frame, position: 1 });
    expect(pos(s, s.rects[2]!)).toEqual([0, 0]);
    expect(pos(s, s.rects[0]!)).toEqual([200, 0]);
    expect(frameOf(s, s.frame).size).toEqual([240, 40]);
    select.onPointerUp!(pointer({ x: 240, y: 115 }, { mod: true, down: false }), s.editor);
    expect(s.editor.layoutDrag).toBeNull();
    expect(s.store.children(s.frame).map((n) => n.id)).toEqual([s.rects[2], s.rects[1], s.rects[0]]);
    expect(pos(s, s.rects[2]!)).toEqual([0, 0]);
    expect(pos(s, s.rects[1]!)).toEqual([95, 0]);
    s.store.undo();
    expect(s.store.children(s.frame).map((n) => n.id)).toEqual([s.rects[1], s.rects[2], s.rects[0]]);
    expect(pos(s, s.rects[1]!)).toEqual([0, 0]);
  });

  it('从外面拖进来：按位置插进两个之间；拖出去：空位收起来', () => {
    const s = wrapped();
    const extra = s.store.transact('extra', (tx) =>
      tx.create(
        createNode('rect', {
          parent: s.board,
          index: 'z9',
          seq: 9,
          transform: translation(100, 400),
          size: [20, 20],
          cornerRadius: 0,
          fill: solid(rgba(0, 1, 0)),
          stroke: null,
        }),
      ),
    ).id;
    s.store.sealHistory();
    const select = s.editor.tools.get('select')!;
    s.editor.select([extra]);
    // 拖到第一个和第二个之间（画框在 100,100；第一个 0..60，第二个 105..155）
    select.onPointerDown!(pointer({ x: 110, y: 410 }), s.editor);
    select.onPointerMove!(pointer({ x: 150, y: 300 }), s.editor);
    expect(s.editor.layoutDrag).toMatchObject({ target: null });
    select.onPointerMove!(pointer({ x: 190, y: 115 }, { mod: true }), s.editor);
    // 拖动中画框里就让出了 20 宽的空位：第二个往后挪了 20 + 45，包住内容的画框跟着变宽
    expect(s.editor.layoutDrag).toMatchObject({ target: s.frame, position: 1, sizes: [[20, 20]] });
    expect(pos(s, s.rects[2]!)).toEqual([170, 0]);
    expect(frameOf(s, s.frame).size[0]).toBe(305);
    select.onPointerUp!(pointer({ x: 190, y: 115 }, { mod: true, down: false }), s.editor);
    expect(s.store.get(extra)?.parent).toBe(s.frame);
    expect(s.store.children(s.frame).map((n) => n.id)).toEqual([s.rects[1], extra, s.rects[2], s.rects[0]]);
    expect(pos(s, extra)).toEqual([105, 0]);
    expect(pos(s, s.rects[2]!)).toEqual([170, 0]);

    // 再拖出去：拖出画框时空位就收起来了
    select.onPointerDown!(pointer({ x: 210, y: 110 }), s.editor);
    select.onPointerMove!(pointer({ x: 210, y: 300 }), s.editor);
    select.onPointerMove!(pointer({ x: 210, y: 450 }, { mod: true }), s.editor);
    expect(pos(s, s.rects[2]!)).toEqual([105, 0]);
    select.onPointerUp!(pointer({ x: 210, y: 450 }, { mod: true, down: false }), s.editor);
    expect(s.store.get(extra)?.parent).toBe(s.board);
    expect(pos(s, s.rects[2]!)).toEqual([105, 0]);
  });
});

describe('好几个一起拖', () => {
  it('选中第一个和第三个拖到最后：拖动中留两个挨着的空位，松手后按原来的先后挨着排在最后；一步撤销', () => {
    const s = wrapped();
    // 现在的顺序：rects[1]（0..60）、rects[2]（105..155）、rects[0]（200..240），画框在 (100, 100)
    const [b, c, a] = [s.rects[1]!, s.rects[2]!, s.rects[0]!];
    const select = s.editor.tools.get('select')!;
    s.editor.select([b, a]);
    // 按在 rects[1] 上（已经选中）开始拖：两个空位先留在最前面，rects[2] 被挤到后面（中线在世界 315）。
    // 一起往右拖 100：整体（世界 200..440）的中心 320 越过它，空位换到它后面
    select.onPointerDown!(pointer({ x: 130, y: 115 }), s.editor);
    select.onPointerMove!(pointer({ x: 180, y: 115 }), s.editor);
    expect(s.editor.layoutDrag).toMatchObject({ position: 0 });
    expect(pos(s, c)).toEqual([190, 0]);
    select.onPointerMove!(pointer({ x: 230, y: 115 }, { mod: true }), s.editor);
    expect(s.editor.layoutDrag).toMatchObject({
      target: s.frame,
      position: 1,
      sizes: [
        [60, 30],
        [40, 40],
      ],
    });
    // 剩下的 rects[2] 挪到最前面，后面留出两个空位
    expect(pos(s, c)).toEqual([0, 0]);
    select.onPointerUp!(pointer({ x: 230, y: 115 }, { mod: true, down: false }), s.editor);
    expect(layoutOrder(s.store, s.frame).map((n) => n.id)).toEqual([c, b, a]);
    expect(pos(s, c)).toEqual([0, 0]);
    expect(pos(s, b)).toEqual([95, 0]);
    expect(pos(s, a)).toEqual([200, 0]);
    s.store.undo();
    expect(layoutOrder(s.store, s.frame).map((n) => n.id)).toEqual([b, c, a]);
  });

  it('从外面一起拖进来：按从左到右的先后挨着插在一个位置', () => {
    const s = wrapped();
    const extras = [0, 1].map(
      (i) =>
        s.store.transact('extra', (tx) =>
          tx.create(
            createNode('rect', {
              parent: s.board,
              index: `z${i}`,
              seq: 20 + i,
              transform: translation(100 + i * 40, 400),
              size: [20, 20],
              cornerRadius: 0,
              fill: solid(rgba(0, 1, 0)),
              stroke: null,
            }),
          ),
        ).id,
    );
    s.store.sealHistory();
    const select = s.editor.tools.get('select')!;
    s.editor.select(extras);
    // 整体（100..160）中心 130；拖到画框里第一个和第二个之间（世界 x 180 附近）
    select.onPointerDown!(pointer({ x: 110, y: 410 }), s.editor);
    select.onPointerMove!(pointer({ x: 150, y: 300 }), s.editor);
    select.onPointerMove!(pointer({ x: 160, y: 115 }, { mod: true }), s.editor);
    select.onPointerUp!(pointer({ x: 160, y: 115 }, { mod: true, down: false }), s.editor);
    expect(layoutOrder(s.store, s.frame).map((n) => n.id)).toEqual([
      s.rects[1],
      extras[0],
      extras[1],
      s.rects[2],
      s.rects[0],
    ]);
    expect(s.store.get(extras[0]!)?.parent).toBe(s.frame);
  });
});

describe('拖动中按 Esc', () => {
  it('取消：让过位置的都回到原处，预览清掉，撤销历史里没有这一步', () => {
    const s = wrapped();
    const select = s.editor.tools.get('select')!;
    const before = s.store.history().labels.length;
    s.editor.select([s.rects[1]!]);
    select.onPointerDown!(pointer({ x: 130, y: 115 }), s.editor);
    select.onPointerMove!(pointer({ x: 180, y: 115 }), s.editor);
    select.onPointerMove!(pointer({ x: 240, y: 115 }, { mod: true }), s.editor);
    expect(pos(s, s.rects[2]!)).toEqual([0, 0]);
    select.onCancel!(s.editor);
    expect(s.editor.layoutDrag).toBeNull();
    expect(pos(s, s.rects[1]!)).toEqual([0, 0]);
    expect(pos(s, s.rects[2]!)).toEqual([105, 0]);
    expect(s.store.history().labels).toHaveLength(before);
  });
});

describe('组件里的自动布局', () => {
  it('实例里的东西被改大，实例自己重新排，排出来的位置不记成覆盖；主组件改间距，实例照着改', () => {
    const s = wrapped();
    s.editor.select([s.frame]);
    s.editor.commands.run('component.create');
    const main = s.store.get(s.editor.selection[0]!) as GroupNode;
    s.editor.commands.run('component.place', { componentId: main.id, at: { x: 600, y: 400 } });
    const instance = s.editor.selection[0]!;
    const copyFrame = s.store.children(instance)[0]!;
    const [first, second] = s.store.children(copyFrame.id);
    s.store.transact('override', (tx) => tx.update(first!.id, { size: [100, 30] }));
    s.store.sealHistory();
    expect(s.store.get(first!.id)?.overrides).toContain('size');
    expect(pos(s, second!.id)).toEqual([145, 0]);
    expect(s.store.get(second!.id)?.overrides ?? []).not.toContain('transform');
    // 主组件改间距：实例的画框照着改，按自己被改大的那个重新排
    setLayout(s, s.frame, { gap: 10 });
    expect(frameOf(s, copyFrame.id).layout!.gap).toBe(10);
    expect(pos(s, second!.id)).toEqual([110, 0]);
    expect(pos(s, s.rects[2]!)).toEqual([70, 0]);
  });
});

describe('换行和最小最大宽高', () => {
  it('宽度固定、开了换行：放不下的换到下一行，画框高度包住所有行；关掉换行回到一行', () => {
    const s = wrapped();
    // 子对象依次是 60、50、40 宽，间距 45
    setLayout(s, s.frame, { wrap: true, rowGap: 6, sizing: { h: 'fixed', v: 'hug' } });
    s.store.transact('narrow', (tx) => tx.update(s.frame, { size: [160, frameOf(s, s.frame).size[1]] }));
    s.store.sealHistory();
    // 60 + 45 + 50 = 155 ≤ 160，第三个换行
    expect(pos(s, s.rects[1]!)).toEqual([0, 0]);
    expect(pos(s, s.rects[2]!)).toEqual([105, 0]);
    expect(pos(s, s.rects[0]!)).toEqual([0, 36]);
    expect(frameOf(s, s.frame).size).toEqual([160, 30 + 6 + 40]);
    setLayout(s, s.frame, { wrap: undefined });
    expect(pos(s, s.rects[0]!)).toEqual([200, 0]);
  });

  it('填满的子对象按最小最大宽夹住，包住内容的画框按自己的最小宽撑开', () => {
    const s = wrapped();
    setLayout(s, s.frame, { sizing: { h: 'fixed', v: 'hug' } });
    s.store.transact('fill', (tx) => {
      tx.update(s.frame, { size: [400, 40] });
      tx.update(s.rects[1]!, { layoutSizing: { h: 'fill', v: 'fixed' }, layoutLimits: { maxW: 100 } });
    });
    s.store.sealHistory();
    // 剩下的 400 - 50 - 40 - 90 = 220 本来都给它，最大 100
    expect(s.editor.geometry.localBounds(s.store.get(s.rects[1]!)!).w).toBeCloseTo(100, 6);

    setLayout(s, s.frame, { sizing: { h: 'hug', v: 'hug' } });
    s.store.transact('min', (tx) => tx.update(s.frame, { layoutLimits: { minW: 500 } }));
    s.store.sealHistory();
    expect(frameOf(s, s.frame).size[0]).toBe(500);
  });
});

describe('在画布上拖间距和内边距', () => {
  /** 用选择工具从 a 拖到 b（不按修饰键，或者按给定的） */
  function dragTool(s: Scene, a: { x: number; y: number }, b: { x: number; y: number }, keys = {}) {
    const tool = s.editor.tools.get('select')!;
    tool.onPointerDown!(pointer(a, keys), s.editor);
    tool.onPointerMove!(pointer(b, keys), s.editor);
    tool.onPointerUp!(pointer(b, { ...keys, down: false }), s.editor);
  }
  /** 画框坐标里的点在屏幕上（测试里相机是 1 倍、不平移，屏幕就是世界坐标） */
  const toScreen = (s: Scene, frame: NodeId, p: { x: number; y: number }) => {
    const m = worldTransformOf(s, frame);
    return { x: m[4] + p.x, y: m[5] + p.y };
  };

  it('选中自动布局画框时每个间距、每条内边距中间有拖柄；拖间距的拖柄改间距，一步撤销', () => {
    const s = wrapped();
    setLayout(s, s.frame, { padding: [20, 20, 20, 20] });
    s.editor.select([s.frame]);
    const handles = layoutHandles(s.editor);
    expect(handles.filter((h) => h.kind === 'gap')).toHaveLength(2);
    expect(handles.filter((h) => h.kind === 'padding')).toHaveLength(4);
    const gap = handles.find((h) => h.kind === 'gap')!;
    const at = toScreen(s, s.frame, gap.center);
    expect(hitLayoutHandle(s.editor, at.x, at.y)).toMatchObject({ kind: 'gap', index: 0 });
    dragTool(s, at, { x: at.x + 15, y: at.y });
    expect(frameOf(s, s.frame).layout!.gap).toBe(45 + 15);
    s.store.undo();
    expect(frameOf(s, s.frame).layout!.gap).toBe(45);
  });

  it('拖内边距：往里拖变大；按住 Alt 对边一起改，按住 Shift 四边一起改；不小于 0', () => {
    const s = wrapped();
    setLayout(s, s.frame, { padding: [20, 20, 20, 20] });
    s.editor.select([s.frame]);
    const left = () => layoutHandles(s.editor).find((h) => h.kind === 'padding' && h.side === 3)!;
    let at = toScreen(s, s.frame, left().center);
    dragTool(s, at, { x: at.x + 8, y: at.y });
    expect(frameOf(s, s.frame).layout!.padding).toEqual([20, 20, 20, 28]);
    at = toScreen(s, s.frame, left().center);
    dragTool(s, at, { x: at.x - 4, y: at.y }, { alt: true });
    expect(frameOf(s, s.frame).layout!.padding).toEqual([20, 24, 20, 24]);
    at = toScreen(s, s.frame, left().center);
    dragTool(s, at, { x: at.x + 6, y: at.y }, { shift: true });
    expect(frameOf(s, s.frame).layout!.padding).toEqual([30, 30, 30, 30]);
    expect(layoutAfterDrag(frameOf(s, s.frame).layout!, left(), -100, false, false).padding[3]).toBe(0);
  });
});

describe('前面的盖在上面', () => {
  it('打开后排列顺序和层序反过来：层序最上面的排第一个；关掉恢复', () => {
    const s = wrapped();
    // 层序（从下到上）：rects[1]、rects[2]、rects[0]
    const order = () => layoutOrder(s.store, s.frame).map((n) => n.id);
    expect(order()).toEqual([s.rects[1], s.rects[2], s.rects[0]]);
    setLayout(s, s.frame, { firstOnTop: true });
    expect(order()).toEqual([s.rects[0], s.rects[2], s.rects[1]]);
    // 层序最上面的（rects[0]，宽 40）排第一个
    expect(pos(s, s.rects[0]!)).toEqual([0, 0]);
    expect(pos(s, s.rects[2]!)).toEqual([40 + 45, 0]);
    setLayout(s, s.frame, { firstOnTop: undefined });
    expect(pos(s, s.rects[1]!)).toEqual([0, 0]);
  });

  it('拖进去插在两个之间时，层序也夹在它们之间（倒过来算）', () => {
    const s = wrapped();
    setLayout(s, s.frame, { firstOnTop: true });
    const frame = frameOf(s, s.frame);
    // 排列：rects[0]（0–40）、rects[2]（85–135）、rects[1]（180–240）；放在 60 处，插在 rects[0] 和 rects[2] 之间
    const at = worldTransformOf(s, s.frame);
    const slot = layoutInsertion(s.editor, frame.id, { x: at[4] + 60, y: at[5] + 10 }, new Set())!;
    expect(slot.before).toBe(s.rects[0]);
    expect(slot.after).toBe(s.rects[2]);
    const index = (id: NodeId) => s.store.get(id)!.index;
    // 层序：要比 rects[2] 高、比 rects[0] 低
    expect(slot.index > index(s.rects[2]!) && slot.index < index(s.rects[0]!)).toBe(true);
  });

  it('文件里只能是布尔值', () => {
    const s = wrapped();
    const base = frameOf(s, s.frame).layout!;
    expect(isAutoLayout({ ...base, firstOnTop: true })).toBe(true);
    expect(isAutoLayout({ ...base, firstOnTop: 1 })).toBe(false);
  });
});

describe('按文字基线对齐（编辑器）', () => {
  it('两段字号不同的文字和一个方块：打开以后两段字第一行的基线在同一高度，方块的底边也在这条线上', async () => {
    const s = scene(ck, [[300, 100, 30, 30]]);
    const text = (seq: number, x: number, size: number) =>
      s.store.transact('text', (tx) =>
        tx.create(
          createNode('text', {
            parent: s.board,
            index: `b${seq}`,
            seq,
            transform: translation(x, 100),
            text: 'Hg',
            style: {
              fontFamily: { latin: 'Inter', cjk: 'Noto Sans SC' },
              fontSize: size,
              fontWeight: 400,
              lineHeight: 1.2,
              letterSpacing: 0,
            },
            align: 'left',
            sizing: 'auto',
            fill: solid(rgba(0, 0, 0)),
          }),
        ),
      ).id;
    addInterFont(s.editor);
    const big = text(1, 100, 40);
    const small = text(2, 200, 16);
    await s.editor.fontsReady(s.board);
    s.editor.select([big, small, s.rects[0]!]);
    s.editor.commands.run('frame.autoLayout');
    const frame = s.editor.selection[0]!;
    const baselineY = (id: NodeId) => {
      const node = s.store.get(id) as SceneNode;
      return node.transform[5] + s.editor.textLayouts.get(node as never).lines[0]!.baseline;
    };
    setLayout(s, frame, { baseline: true });
    expect(baselineY(small)).toBeCloseTo(baselineY(big), 6);
    const rect = s.store.get(s.rects[0]!) as SceneNode;
    expect(rect.transform[5] + 30).toBeCloseTo(baselineY(big), 6);
    // 关掉以后回到靠上对齐（⇧A 猜的是靠上）
    setLayout(s, frame, { baseline: undefined });
    expect(pos(s, small)[1]).toBe(0);
  });
});

describe('字体晚到时重新排', () => {
  const style = {
    fontFamily: { latin: 'Inter', cjk: 'Noto Sans SC' },
    fontSize: 16,
    fontWeight: 400,
    lineHeight: 1.4,
    letterSpacing: 0,
  };
  const textNode = (s: Scene, parent: NodeId, text: string, fill: boolean) =>
    createNode('text', {
      parent,
      index: s.store.indexOnTop(parent),
      seq: 1,
      size: [fill ? 100 : 0, 0],
      text,
      style,
      align: 'left',
      sizing: fill ? 'fixed' : 'auto',
      fill: solid(rgba(0, 0, 0)),
      ...(fill ? { layoutSizing: { h: 'fill', v: 'fixed' } as const } : {}),
    });

  it('文字变宽以后重新排：填满的子对象还是填满（不会被当成用户改了大小变成固定），平分剩下的宽度', async () => {
    const s = scene(ck, []);
    const row = createNode('frame', {
      parent: s.board,
      index: 'b0',
      seq: 1,
      size: [300, 40],
      fill: null,
      stroke: null,
      cornerRadius: 0,
      clip: false,
      layout: {
        direction: 'horizontal',
        gap: 8,
        padding: [0, 16, 0, 16],
        justify: 'start',
        align: 'center',
        // 宽高都固定：画框自己的大小不变，只有里面的东西跟着字体变
        sizing: { h: 'fixed', v: 'fixed' },
      },
    });
    s.store.transact('row', (tx) => tx.create(row));
    const label = textNode(s, row.id, 'Language', true);
    s.store.transact('label', (tx) => tx.create(label));
    const value = textNode(s, row.id, 'English (United States)', false);
    s.store.transact('value', (tx) => tx.create(value));
    const before = s.editor.geometry.localBounds(s.store.get(value.id)!).w;
    // 字体到了：自动宽度的那段字变宽，编辑器不进历史地重新排一次
    addInterFont(s.editor);
    await s.editor.fontsReady(s.board);
    const after = s.editor.geometry.localBounds(s.store.get(value.id)!).w;
    expect(after).not.toBeCloseTo(before, 0);
    const placed = s.store.get(label.id)!;
    expect(placed.layoutSizing).toEqual({ h: 'fill', v: 'fixed' });
    expect(placed.size[0]).toBeCloseTo(300 - 32 - 8 - after, 3);
  });

  it('组件实例里的东西被重新排时不记成覆盖', async () => {
    const s = scene(ck, []);
    const main = createNode('group', {
      parent: s.store.root.id,
      index: s.store.indexOnTop(s.store.root.id),
      seq: 1,
      name: 'Tag',
      component: true,
    });
    s.store.transact('main', (tx) => tx.create(main));
    const pill = createNode('frame', {
      parent: main.id,
      index: 'a0',
      seq: 1,
      size: [60, 24],
      fill: solid(rgba(0.9, 0.9, 1)),
      stroke: null,
      cornerRadius: 12,
      clip: false,
      layout: {
        direction: 'horizontal',
        gap: 0,
        padding: [4, 10, 4, 10],
        justify: 'start',
        align: 'start',
        sizing: { h: 'hug', v: 'hug' },
      },
    });
    s.store.transact('pill', (tx) => tx.create(pill));
    const label = textNode(s, pill.id, 'Hi', false);
    s.store.transact('label', (tx) => tx.create(label));
    const copies = instanceNodes(s.store, main.id, {
      parent: s.board,
      index: s.store.indexOnTop(s.board),
      transform: translation(0, 200),
      seq: 2,
    });
    s.store.transact('instance', (tx) => copies.forEach((n) => tx.create(n)));
    // 实例里改文字（覆盖），画框跟着变宽
    const copyText = copies.find((n) => n.source === label.id)!;
    s.store.transact('edit', (tx) => tx.update(copyText.id, { text: 'Hello world' }));
    addInterFont(s.editor);
    await s.editor.fontsReady(s.board);
    const copyPill = s.store.get(copies.find((n) => n.source === pill.id)!.id)!;
    expect(copyPill.overrides).toBeUndefined();
    expect(s.store.get(copyText.id)!.overrides).toEqual(['text']);
    // 画框照旧包住改过的文字
    const textW = s.editor.geometry.localBounds(s.store.get(copyText.id)!).w;
    expect(copyPill.size[0]).toBeCloseTo(textW + 20, 3);
  });
});

describe('竖排的文字放进自动布局', () => {
  it('按竖排文本框的真实外框排（原点在右上角、文本框在原点左边），不和别的东西叠在一起', async () => {
    const s = scene(ck, [[100, 100, 40, 40]]);
    const vertical = s.store.transact('text', (tx) =>
      tx.create(
        createNode('text', {
          parent: s.board,
          index: 'b1',
          seq: 1,
          transform: translation(300, 100),
          text: '竖排\n两列',
          style: {
            fontFamily: { latin: 'Inter', cjk: 'Noto Sans SC' },
            fontSize: 20,
            fontWeight: 400,
            lineHeight: 1.5,
            letterSpacing: 0,
          },
          align: 'left',
          sizing: 'auto',
          vertical: true,
          fill: solid(rgba(0, 0, 0)),
        }),
      ),
    ).id;
    addInterFont(s.editor);
    await s.editor.fontsReady(s.board);
    s.editor.select([s.rects[0]!, vertical]);
    s.editor.commands.run('frame.autoLayout');
    const frame = s.editor.selection[0]!;
    setLayout(s, frame, { direction: 'horizontal', gap: 10, padding: [0, 0, 0, 0] });
    const rect = s.editor.geometry.worldBounds(s.store.get(s.rects[0]!)!);
    const text = s.editor.geometry.worldBounds(s.store.get(vertical)!);
    const box = s.editor.geometry.worldBounds(s.store.get(frame)!);
    // 文字的外框在方块右边隔 10，整个在画框里
    expect(text.x).toBeCloseTo(rect.x + rect.w + 10, 3);
    expect(text.x + text.w).toBeLessThanOrEqual(box.x + box.w + 0.01);
    expect(text.y).toBeGreaterThanOrEqual(box.y - 0.01);
  });
});
