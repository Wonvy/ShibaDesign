import { beforeAll, describe, expect, it } from 'vitest';
import type { Anchor, PathNode, Subpath } from '@shiba/core';
import type { CanvasKit } from '@shiba/renderer';
import {
  breakAt,
  canBreakAt,
  canJoin,
  closeSubpaths,
  deleteAnchors,
  isSmooth,
  joinEndpoints,
  moveHandle,
  segmentAt,
  setSmooth,
  splitSegment,
  toggleSmooth,
} from '../src/path-edit';
import { anchorCornerTarget } from '../src';
import { canvasKit, pointer, scene } from './helpers';

let ck: CanvasKit;
beforeAll(async () => {
  ck = await canvasKit();
});

const corner = (x: number, y: number): Anchor => ({ x, y, inX: x, inY: y, outX: x, outY: y });
const curve: Subpath = {
  closed: false,
  anchors: [
    { x: 0, y: 0, inX: 0, inY: 0, outX: 0, outY: -60 },
    { x: 120, y: 0, inX: 120, inY: -60, outX: 120, outY: 0 },
  ],
};

describe('改锚点的纯函数', () => {
  it('在线段上加锚点，形状不变', () => {
    const [split] = splitSegment([curve], 0, 0, 0.5);
    expect(split!.anchors).toHaveLength(3);
    const mid = split!.anchors[1]!;
    // 原曲线在 t = 0.5 处：(60, -45)
    expect(mid.x).toBeCloseTo(60);
    expect(mid.y).toBeCloseTo(-45);
    expect(segmentAt([curve], { x: 60, y: -44 }, 3)).toMatchObject({ sub: 0, index: 0 });
    expect(segmentAt([curve], { x: 60, y: 30 }, 3)).toBeNull();
  });

  it('删锚点；尖角和平滑互相切换', () => {
    const square: Subpath = { closed: true, anchors: [corner(0, 0), corner(100, 0), corner(100, 100), corner(0, 100)] };
    expect(deleteAnchors([square], new Set(['0:1']))[0]!.anchors).toHaveLength(3);
    expect(deleteAnchors([square], new Set(['0:0', '0:1', '0:2']))).toEqual([]);
    const smooth = toggleSmooth([square], '0:1')[0]!.anchors[1]!;
    expect(smooth.inX).not.toBe(smooth.x);
    // 控制柄沿前后两个锚点的连线方向：(0,0) → (100,100)
    expect(smooth.outX - smooth.x).toBeCloseTo(smooth.outY - smooth.y);
    const back = toggleSmooth(toggleSmooth([square], '0:1'), '0:1')[0]!.anchors[1]!;
    expect(back).toEqual(corner(100, 0));
  });

  it('拖控制柄：平滑锚点的另一根反向跟着转，按住 Alt 只动这一根', () => {
    const smooth: Subpath = {
      closed: false,
      anchors: [corner(0, 0), { x: 50, y: 0, inX: 30, inY: 0, outX: 70, outY: 0 }, corner(100, 0)],
    };
    const mirrored = moveHandle([smooth], '0:1', 'out', { x: 50, y: 30 }, false)[0]!.anchors[1]!;
    expect([mirrored.outX, mirrored.outY]).toEqual([50, 30]);
    expect(mirrored.inX).toBeCloseTo(50);
    expect(mirrored.inY).toBeCloseTo(-20);
    const broken = moveHandle([smooth], '0:1', 'out', { x: 50, y: 30 }, true)[0]!.anchors[1]!;
    expect([broken.inX, broken.inY]).toEqual([30, 0]);
  });
});

describe('直接选择工具', () => {
  it('矩形拖锚点：先转成路径（id 不变），锚点挪过去，外框重新对齐', () => {
    const s = scene(ck, [[100, 100, 100, 100]]);
    s.editor.select([s.rects[0]!]);
    s.editor.setTool('direct');
    const tool = s.editor.tools.get('direct')!;
    // 右下角的锚点在 (200, 200)
    tool.onPointerDown!(pointer({ x: 200, y: 200 }), s.editor);
    tool.onPointerMove!(pointer({ x: 210, y: 210 }), s.editor);
    tool.onPointerMove!(pointer({ x: 250, y: 230 }), s.editor);
    tool.onPointerUp!(pointer({ x: 250, y: 230 }, { down: false }), s.editor);
    const node = s.store.get(s.rects[0]!) as PathNode;
    expect(node.type).toBe('path');
    expect(node.size).toEqual([150, 130]);
    expect(s.editor.geometry.worldBounds(node)).toEqual({ x: 100, y: 100, w: 150, h: 130 });
    // 画布底部提示已转成路径；转换和挪锚点是一步撤销：撤一次就回到原来的矩形
    expect(s.editor.getState().notice?.id).toBe('convertedToPath');
    s.store.undo();
    const back = s.store.get(s.rects[0]!)!;
    expect(back.type).toBe('rect');
    expect(back.size).toEqual([100, 100]);
  });

  it('矩形拖锚点拖到一半按 Esc：转换也撤回，还是原来的矩形', () => {
    const s = scene(ck, [[100, 100, 100, 100]]);
    s.editor.select([s.rects[0]!]);
    s.editor.setTool('direct');
    const tool = s.editor.tools.get('direct')!;
    tool.onPointerDown!(pointer({ x: 200, y: 200 }), s.editor);
    tool.onPointerMove!(pointer({ x: 250, y: 230 }), s.editor);
    tool.onCancel!(s.editor);
    expect(s.store.get(s.rects[0]!)!.type).toBe('rect');
    expect(s.store.canRedo).toBe(false);
  });

  it('框选锚点后按 ⌫ 删掉；双击锚点变平滑', () => {
    const s = scene(ck, [[100, 100, 100, 100]]);
    s.editor.select([s.rects[0]!]);
    s.editor.commands.run('path.flatten');
    s.editor.setTool('direct');
    const tool = s.editor.tools.get('direct')!;
    // 框住右边的两个锚点
    tool.onPointerDown!(pointer({ x: 190, y: 50 }), s.editor);
    tool.onPointerMove!(pointer({ x: 260, y: 260 }), s.editor);
    tool.onPointerUp!(pointer({ x: 260, y: 260 }, { down: false }), s.editor);
    tool.onKeyDown!({ key: 'Backspace' } as KeyboardEvent, s.editor);
    const node = s.store.get(s.rects[0]!) as PathNode;
    expect(node.subpaths[0]!.anchors).toHaveLength(2);
  });

  it('钢笔停在选中路径的线段上单击加锚点，停在锚点上单击删锚点', () => {
    const s = scene(ck, [[100, 100, 100, 100]]);
    s.editor.select([s.rects[0]!]);
    s.editor.commands.run('path.flatten');
    s.editor.setTool('pen');
    const pen = s.editor.tools.get('pen')!;
    pen.onPointerDown!(pointer({ x: 150, y: 100 }), s.editor);
    pen.onPointerUp!(pointer({ x: 150, y: 100 }, { down: false }), s.editor);
    const anchors = () => (s.store.get(s.rects[0]!) as PathNode).subpaths[0]!.anchors.length;
    expect(anchors()).toBe(5);
    pen.onPointerDown!(pointer({ x: 150, y: 100 }), s.editor);
    pen.onPointerUp!(pointer({ x: 150, y: 100 }, { down: false }), s.editor);
    expect(anchors()).toBe(4);
  });
});

describe('锚点的断开、连接、闭合', () => {
  const square: Subpath = { closed: true, anchors: [corner(0, 0), corner(10, 0), corner(10, 10), corner(0, 10)] };
  const line = (x0: number, y0: number, x1: number, y1: number): Subpath => ({
    closed: false,
    anchors: [corner(x0, y0), corner(x1, y1)],
  });
  const points = (sub: Subpath) => sub.anchors.map((a) => [a.x, a.y]);

  it('闭合的路径在锚点处断开：从这个锚点开始绕一圈回到它，两头是同一个位置', () => {
    const { subpaths, ends } = breakAt([square], '0:2');
    expect(subpaths[0]!.closed).toBe(false);
    expect(points(subpaths[0]!)).toEqual([
      [10, 10],
      [0, 10],
      [0, 0],
      [10, 0],
      [10, 10],
    ]);
    expect(ends).toEqual(['0:0', '0:4']);
  });

  it('开放的路径在中间的锚点处分成两段；两头的锚点不能断开', () => {
    const open: Subpath = { closed: false, anchors: [corner(0, 0), corner(5, 5), corner(10, 0)] };
    expect(canBreakAt([open], '0:0')).toBe(false);
    const { subpaths, ends } = breakAt([open], '0:1');
    expect(subpaths.map(points)).toEqual([
      [
        [0, 0],
        [5, 5],
      ],
      [
        [5, 5],
        [10, 0],
      ],
    ]);
    expect(ends).toEqual(['0:1', '1:0']);
  });

  it('连接两条线的端点：接成一条，方向不对的先倒过来；重合的端点合成一个', () => {
    // 第一条的起点接第二条的终点：两条都要倒过来
    const joined = joinEndpoints([line(0, 0, 10, 0), line(20, 0, 30, 0)], '0:0', '1:1');
    expect(joined).toHaveLength(1);
    expect(points(joined[0]!)).toEqual([
      [10, 0],
      [0, 0],
      [30, 0],
      [20, 0],
    ]);
    const touching = joinEndpoints([line(0, 0, 10, 0), line(10, 0, 20, 5)], '0:1', '1:0');
    expect(points(touching[0]!)).toEqual([
      [0, 0],
      [10, 0],
      [20, 5],
    ]);
    // 同一条的两头：闭合；不是端点、或者是闭合路径上的锚点：不能连
    const open: Subpath = { closed: false, anchors: [corner(0, 0), corner(5, 5), corner(10, 0)] };
    expect(joinEndpoints([open], '0:0', '0:2')[0]!.closed).toBe(true);
    expect(canJoin([open], '0:0', '0:1')).toBe(false);
    expect(canJoin([square, open], '0:0', '1:0')).toBe(false);
  });

  it('闭合路径：只闭合选中的锚点所在的；没选时闭合全部开放的；转尖角、转平滑只动没转过的', () => {
    const subpaths = [line(0, 0, 10, 0), line(0, 5, 10, 5)];
    expect(closeSubpaths(subpaths, new Set(['1:0'])).map((s) => s.closed)).toEqual([false, true]);
    expect(closeSubpaths(subpaths, new Set()).map((s) => s.closed)).toEqual([true, true]);
    const smooth = setSmooth([square], new Set(['0:1', '0:2']), true);
    expect(smooth[0]!.anchors.map(isSmooth)).toEqual([false, true, true, false]);
    expect(setSmooth(smooth, new Set(['0:1']), false)[0]!.anchors.map(isSmooth)).toEqual([false, false, true, false]);
  });
});

describe('锚点菜单', () => {
  it('直接选择工具里右键点在锚点上：弹锚点菜单，选中它；命令断开、闭合都是一步撤销', () => {
    const s = scene(ck, [[100, 100, 100, 100]]);
    s.editor.select([s.rects[0]!]);
    s.editor.commands.run('path.flatten');
    s.editor.setTool('direct');
    const info = s.editor.contextAt(200, 200);
    expect(info.target).toEqual({ kind: 'anchor', id: s.rects[0], keys: ['0:2'] });
    expect(s.editor.commands.canRun('anchor.join')).toBe(false);
    expect(s.editor.commands.run('anchor.break')).toBe(true);
    const path = () => s.store.get(s.rects[0]!) as PathNode;
    expect(path().subpaths[0]!.closed).toBe(false);
    expect(path().subpaths[0]!.anchors).toHaveLength(5);
    // 断开后选中的是两头，正好可以再连起来
    expect(s.editor.commands.canRun('anchor.join')).toBe(true);
    s.editor.commands.run('anchor.join');
    expect(path().subpaths[0]!.closed).toBe(true);
    expect(path().subpaths[0]!.anchors).toHaveLength(4);
    s.store.undo();
    s.store.undo();
    expect(path().subpaths[0]!.closed).toBe(true);
    // 在空白处右键：不是锚点菜单
    expect(s.editor.contextAt(600, 500).target.kind).not.toBe('anchor');
    // 选择工具里点在锚点的位置上：是对象菜单
    s.editor.setTool('select');
    expect(s.editor.contextAt(200, 200).target.kind).toBe('object');
  });

  it('右键菜单的"圆角…"：选中的锚点设半径，一步撤销；0 去掉圆角；负数不行', () => {
    const s = scene(ck, [[100, 100, 100, 100]]);
    s.editor.select([s.rects[0]!]);
    s.editor.commands.run('path.flatten');
    s.editor.setTool('direct');
    s.editor.contextAt(200, 200);
    const path = () => s.store.get(s.rects[0]!) as PathNode;
    expect(s.editor.commands.canRun('anchor.radius', -1)).toBe(false);
    expect(s.editor.commands.run('anchor.radius', 12)).toBe(true);
    expect(path().subpaths[0]!.anchors.map((a) => a.radius)).toEqual([undefined, undefined, 12, undefined]);
    s.editor.commands.run('anchor.radius', 0);
    expect(path().subpaths[0]!.anchors[2]!.radius).toBeUndefined();
    s.store.undo();
    expect(path().subpaths[0]!.anchors[2]!.radius).toBe(12);
    // 不在直接选择工具里时不能用
    s.editor.setTool('select');
    expect(s.editor.commands.canRun('anchor.radius', 5)).toBe(false);
  });

  it('钢笔放锚点、直接选择工具拖锚点时吸到别的路径的锚点、中点和线上', () => {
    const s = scene(ck, [
      [100, 100, 100, 100],
      [400, 100, 100, 100],
    ]);
    // 第一个矩形转成路径，它的锚点和边的中点、边本身都是候选
    s.editor.select([s.rects[0]!]);
    s.editor.commands.run('path.flatten');
    const targets = s.editor.pointTargets();
    expect(targets.points).toContainEqual({ x: 200, y: 100 });
    expect(targets.points).toContainEqual({ x: 150, y: 100 });
    expect(targets.curves).toHaveLength(4);
    // 钢笔在 (203, 97) 单击：吸到角上的锚点 (200, 100)（先取消选区：钢笔点在选中的路径上是加删锚点）
    s.editor.clearSelection();
    s.editor.setTool('pen');
    const pen = s.editor.tools.get('pen')!;
    pen.onPointerMove!(pointer({ x: 203, y: 97 }, { down: false }), s.editor);
    expect(s.editor.snapFeedback?.points).toEqual([{ x: 200, y: 100 }]);
    pen.onPointerDown!(pointer({ x: 203, y: 97 }), s.editor);
    pen.onPointerUp!(pointer({ x: 203, y: 97 }, { down: false }), s.editor);
    // 再在边上 (170, 103) 单击：吸到边上 (170, 100)
    pen.onPointerDown!(pointer({ x: 170, y: 103 }), s.editor);
    pen.onPointerUp!(pointer({ x: 170, y: 103 }, { down: false }), s.editor);
    s.editor.setTool('select');
    const drawn = s.store.get(s.editor.selection[0]!) as PathNode;
    const m = drawn.transform;
    const world = drawn.subpaths[0]!.anchors.map((a) =>
      [a.x + m[4], a.y + m[5]].map((v) => Math.round(v * 1000) / 1000),
    );
    expect(world).toEqual([
      [200, 100],
      [170, 100],
    ]);
    // 正在改的路径自己不算候选（两条路径都去掉就没有了）
    expect(s.editor.pointTargets([s.rects[0]!, drawn.id]).points).toEqual([]);
  });

  it('直接选择工具里只在选中的锚点上出圆角控件，拖它选中的几个一起变，一步撤销', () => {
    const s = scene(ck, [[100, 100, 200, 200]]);
    s.editor.select([s.rects[0]!]);
    s.editor.commands.run('path.flatten');
    s.editor.setTool('direct');
    const direct = s.editor.tools.get('direct')!;
    const path = () => s.store.get(s.rects[0]!) as PathNode;
    // 没选锚点：没有控件
    expect(anchorCornerTarget(s.editor, path(), new Set())).toBeNull();
    // 单击右下角的锚点 (300, 300) 选中它
    direct.onPointerDown!(pointer({ x: 300, y: 300 }), s.editor);
    direct.onPointerUp!(pointer({ x: 300, y: 300 }, { down: false }), s.editor);
    const target = anchorCornerTarget(s.editor, path(), new Set(['0:2']))!;
    expect(target.widgets.map((w) => w.key)).toEqual(['0:2']);
    // 控件在角里面，沿角平分线离角 14 像素：(290.1, 290.1)
    const at = { x: 300 - 14 / Math.SQRT2, y: 300 - 14 / Math.SQRT2 };
    direct.onPointerDown!(pointer(at), s.editor);
    // 往里拖 20 像素（沿平分线）：半径加 20·sin(45°) ≈ 14
    direct.onPointerMove!(pointer({ x: at.x - 20 / Math.SQRT2, y: at.y - 20 / Math.SQRT2 }), s.editor);
    direct.onPointerUp!(pointer({ x: at.x - 20 / Math.SQRT2, y: at.y - 20 / Math.SQRT2 }, { down: false }), s.editor);
    expect(path().subpaths[0]!.anchors.map((a) => a.radius)).toEqual([undefined, undefined, 14, undefined]);
    s.store.undo();
    expect(path().subpaths[0]!.anchors[2]!.radius).toBeUndefined();
  });
});
