import { beforeAll, describe, expect, it } from 'vitest';
import {
  createNode,
  rgba,
  solid,
  translation,
  type Anchor,
  type ArtboardNode,
  type FrameNode,
  type GroupNode,
  type PathNode,
  type PolygonNode,
  type RectNode,
  type TextNode,
} from '@shiba/core';
import type { CanvasKit } from '@shiba/renderer';
import { fitCurve, polygonHandles } from '../src';
import { addInterFont, canvasKit, pointer, scene, type Scene } from './helpers';

let ck: CanvasKit;
beforeAll(async () => {
  ck = await canvasKit();
});

/** 用当前工具从 a 拖到 b（mod 关掉吸附，免得落点被吸走） */
function drag(
  s: Scene,
  a: { x: number; y: number },
  b: { x: number; y: number },
  options: { shift?: boolean; alt?: boolean } = {},
) {
  const tool = s.editor.tool;
  tool.onPointerDown!(pointer(a, { mod: true, ...options }), s.editor);
  tool.onPointerMove!(pointer({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, { mod: true, ...options }), s.editor);
  tool.onPointerMove!(pointer(b, { mod: true, ...options }), s.editor);
  tool.onPointerUp!(pointer(b, { mod: true, down: false, ...options }), s.editor);
}

/** 选中的那一个节点 */
const selected = <T>(s: Scene) => s.store.get(s.editor.selection[0]!) as T;

/** 一段三次曲线上 t 处的点 */
function bezier(a: Anchor, b: Anchor, t: number) {
  const u = 1 - t;
  return {
    x: u * u * u * a.x + 3 * u * u * t * a.outX + 3 * u * t * t * b.inX + t * t * t * b.x,
    y: u * u * u * a.y + 3 * u * u * t * a.outY + 3 * u * t * t * b.inY + t * t * t * b.y,
  };
}

/** 一串点离拟合出来的曲线最远有多远 */
function worstDistance(points: { x: number; y: number }[], anchors: Anchor[], closed: boolean): number {
  const samples: { x: number; y: number }[] = [];
  const count = closed ? anchors.length : anchors.length - 1;
  for (let i = 0; i < count; i++) {
    for (let k = 0; k <= 200; k++) samples.push(bezier(anchors[i]!, anchors[(i + 1) % anchors.length]!, k / 200));
  }
  let worst = 0;
  for (const p of points) {
    let best = Infinity;
    for (const q of samples) best = Math.min(best, Math.hypot(p.x - q.x, p.y - q.y));
    worst = Math.max(worst, best);
  }
  return worst;
}

describe('直线和箭头', () => {
  it('拖出一条两个锚点的开放路径，只有描边；画完选中它、回到选择工具', () => {
    const s = scene(ck);
    s.editor.setTool('line');
    drag(s, { x: 300, y: 300 }, { x: 500, y: 400 });
    const path = selected<PathNode>(s);
    expect(path.type).toBe('path');
    expect(path.fill).toBeNull();
    expect(path.stroke?.arrowEnd).toBeUndefined();
    expect(path.subpaths).toHaveLength(1);
    expect(path.subpaths[0]!.closed).toBe(false);
    expect(path.transform).toEqual([1, 0, 0, 1, 300, 300]);
    expect(path.size).toEqual([200, 100]);
    expect(path.subpaths[0]!.anchors.map((a) => [a.x, a.y])).toEqual([
      [0, 0],
      [200, 100],
    ]);
    expect(s.editor.tool.id).toBe('select');
  });

  it('按住 Shift 方向锁定在 45° 的倍数上；按住 Alt 以起点为中点往两边画', () => {
    const s = scene(ck);
    s.editor.setTool('line');
    drag(s, { x: 300, y: 300 }, { x: 500, y: 320 }, { shift: true });
    const flat = selected<PathNode>(s);
    expect(flat.size[1]).toBeCloseTo(0, 9);
    expect(flat.size[0]).toBeCloseTo(Math.hypot(200, 20), 9);

    s.editor.setTool('line');
    drag(s, { x: 500, y: 300 }, { x: 600, y: 350 }, { alt: true });
    const centered = selected<PathNode>(s);
    expect(centered.transform).toEqual([1, 0, 0, 1, 400, 250]);
    expect(centered.size).toEqual([200, 100]);
  });

  it('箭头工具在终点加一个箭头；一步撤销', () => {
    const s = scene(ck);
    s.editor.setTool('arrow');
    drag(s, { x: 300, y: 300 }, { x: 500, y: 300 });
    const arrow = selected<PathNode>(s);
    expect(arrow.stroke?.arrowEnd).toBe('arrow');
    expect(arrow.stroke?.arrowStart).toBeUndefined();
    s.store.undo();
    expect(s.store.get(arrow.id)).toBeUndefined();
  });

  it('点一下不动不画；Esc 取消正在画的线', () => {
    const s = scene(ck);
    s.editor.setTool('line');
    const before = s.store.children(s.board).length;
    const tool = s.editor.tool;
    tool.onPointerDown!(pointer({ x: 300, y: 300 }, { mod: true }), s.editor);
    tool.onPointerUp!(pointer({ x: 300, y: 300 }, { mod: true, down: false }), s.editor);
    expect(s.store.children(s.board).length).toBe(before);
    tool.onPointerDown!(pointer({ x: 300, y: 300 }, { mod: true }), s.editor);
    tool.onPointerMove!(pointer({ x: 400, y: 300 }, { mod: true }), s.editor);
    expect(s.store.children(s.board).length).toBe(before + 1);
    tool.onCancel!(s.editor);
    expect(s.store.children(s.board).length).toBe(before);
  });
});

describe('多边形和星形', () => {
  it('多边形工具画三角形，星形工具画五角星；对象名字分开叫', () => {
    const s = scene(ck);
    s.editor.setTool('polygon');
    drag(s, { x: 300, y: 300 }, { x: 400, y: 400 });
    const triangle = selected<PolygonNode>(s);
    expect(triangle).toMatchObject({ type: 'polygon', sides: 3, size: [100, 100], cornerRadius: 0 });
    expect(triangle.innerRatio).toBeUndefined();
    s.editor.setTool('star');
    drag(s, { x: 500, y: 300 }, { x: 600, y: 400 });
    const star = selected<PolygonNode>(s);
    expect(star).toMatchObject({ type: 'polygon', sides: 5 });
    expect(star.innerRatio).toBeCloseTo(0.382, 3);
  });

  it('画的时候按 ↑ ↓ 加减角数，下次画还是它', () => {
    const s = scene(ck);
    s.editor.setTool('star');
    const tool = s.editor.tool;
    tool.onPointerDown!(pointer({ x: 300, y: 300 }, { mod: true }), s.editor);
    tool.onPointerMove!(pointer({ x: 400, y: 400 }, { mod: true }), s.editor);
    // 测试在 Node 里跑，没有 KeyboardEvent：工具只看 key
    const key = (k: string) => ({ key: k }) as KeyboardEvent;
    expect(tool.onKeyDown!(key('ArrowUp'), s.editor)).toBe(true);
    expect(tool.onKeyDown!(key('ArrowUp'), s.editor)).toBe(true);
    tool.onPointerUp!(pointer({ x: 400, y: 400 }, { mod: true, down: false }), s.editor);
    expect(selected<PolygonNode>(s).sides).toBe(7);
    // 一步撤销：撤掉整个星形
    const count = s.store.children(s.board).length;
    s.store.undo();
    expect(s.store.children(s.board).length).toBe(count - 1);
    s.editor.setTool('star');
    drag(s, { x: 500, y: 300 }, { x: 600, y: 400 });
    expect(selected<PolygonNode>(s).sides).toBe(7);
    // 没在画的时候方向键不归它管
    expect(s.editor.tools.get('star')!.onKeyDown!(key('ArrowUp'), s.editor)).toBe(false);
  });

  it('画布上的控件：左右拖边数，拖星形的内径；一次拖动一步撤销', () => {
    const s = scene(ck);
    s.editor.setTool('star');
    drag(s, { x: 300, y: 300 }, { x: 500, y: 500 });
    const id = s.editor.selection[0]!;
    const handles = polygonHandles(s.editor);
    expect(handles.map((h) => h.kind)).toEqual(['sides', 'inner']);
    // 边数控件在顶上那个顶点 (400, 300) 上方 18 像素
    const sides = handles[0]!;
    expect(sides.at.x).toBeCloseTo(400);
    expect(sides.at.y).toBeCloseTo(282);
    const select = s.editor.tools.get('select')!;
    select.onPointerDown!(pointer(sides.at), s.editor);
    select.onPointerMove!(pointer({ x: sides.at.x + 33, y: sides.at.y }), s.editor);
    select.onPointerUp!(pointer({ x: sides.at.x + 33, y: sides.at.y }, { down: false }), s.editor);
    expect((s.store.get(id) as PolygonNode).sides).toBe(7);
    // 内径：拖到离中心 (400, 400) 半个外接半径的地方
    const inner = polygonHandles(s.editor).find((h) => h.kind === 'inner')!;
    select.onPointerDown!(pointer(inner.at), s.editor);
    select.onPointerMove!(pointer({ x: 400, y: 350 }), s.editor);
    select.onPointerUp!(pointer({ x: 400, y: 350 }, { down: false }), s.editor);
    expect((s.store.get(id) as PolygonNode).innerRatio).toBeCloseTo(0.5, 3);
    s.store.undo();
    expect((s.store.get(id) as PolygonNode).innerRatio).toBeCloseTo(0.382, 3);
    expect((s.store.get(id) as PolygonNode).sides).toBe(7);
    // 多边形只有边数控件
    s.editor.setTool('polygon');
    drag(s, { x: 600, y: 300 }, { x: 700, y: 400 });
    expect(polygonHandles(s.editor).map((h) => h.kind)).toEqual(['sides']);
  });
});

describe('工具锁定', () => {
  it('锁住的工具画完不回到选择工具；换工具时解开；再锁一次解开', () => {
    const s = scene(ck);
    s.editor.lockTool('rect');
    expect(s.editor.toolLocked).toBe(true);
    drag(s, { x: 300, y: 300 }, { x: 400, y: 400 });
    drag(s, { x: 500, y: 300 }, { x: 600, y: 400 });
    expect(s.editor.tool.id).toBe('rect');
    expect(s.store.children(s.board).filter((n) => n.type === 'rect')).toHaveLength(3);
    s.editor.setTool('ellipse');
    expect(s.editor.toolLocked).toBe(false);
    s.editor.setTool('rect');
    expect(s.editor.toolLocked).toBe(false);
    s.editor.lockTool('line');
    s.editor.lockTool('line');
    expect(s.editor.toolLocked).toBe(false);
    expect(s.editor.tool.id).toBe('line');
  });

  it('Esc：锁着时解锁回到选择工具，选中的不变；没锁时取消选择', () => {
    const s = scene(ck);
    s.editor.select([s.rects[0]!]);
    s.editor.lockTool('ellipse');
    s.editor.commands.run('edit.deselect');
    expect(s.editor.tool.id).toBe('select');
    expect(s.editor.toolLocked).toBe(false);
    expect(s.editor.selection).toEqual([s.rects[0]]);
    s.editor.commands.run('edit.deselect');
    expect(s.editor.selection).toEqual([]);
  });
});

describe('铅笔', () => {
  it('手画的曲线拟合成少量锚点的平滑路径，离画过的点不超过容差', () => {
    const points = Array.from({ length: 120 }, (_, i) => ({ x: i * 5, y: 300 + Math.sin(i / 10) * 60 }));
    const anchors = fitCurve(points, 2.5);
    expect(anchors.length).toBeGreaterThanOrEqual(2);
    expect(anchors.length).toBeLessThan(15);
    expect(worstDistance(points, anchors, false)).toBeLessThan(2.5);
    // 一条直线只剩两个锚点
    expect(
      fitCurve(
        [0, 1, 2, 3, 4, 5].map((i) => ({ x: i * 20, y: i * 10 })),
        2,
      ),
    ).toHaveLength(2);
    expect(fitCurve([{ x: 1, y: 1 }], 2)).toEqual([]);
    // 闭合：首尾重合，接口两边的控制柄在一条直线上
    const ring = Array.from({ length: 60 }, (_, i) => ({
      x: Math.cos((i / 60) * Math.PI * 2) * 100,
      y: Math.sin((i / 60) * Math.PI * 2) * 100,
    }));
    const loop = fitCurve(ring, 1, true);
    const first = loop[0]!;
    const last = loop[loop.length - 1]!;
    expect(Math.hypot(first.x - last.x, first.y - last.y)).toBeLessThan(1e-9);
    const cross = (first.outX - first.x) * (last.inY - last.y) - (first.outY - first.y) * (last.inX - last.x);
    expect(Math.abs(cross)).toBeLessThan(1e-6);
    expect(worstDistance(ring, loop, false)).toBeLessThan(1);
  });

  it('画一圈回到起点附近是闭合的形状；没回到起点是开放的线', () => {
    const s = scene(ck);
    s.editor.setTool('pencil');
    const tool = s.editor.tool;
    const circle = Array.from({ length: 73 }, (_, i) => {
      const a = (i / 72) * Math.PI * 2;
      return { x: 500 + Math.cos(a) * 100, y: 300 + Math.sin(a) * 100 };
    });
    tool.onPointerDown!(pointer(circle[0]!), s.editor);
    for (const p of circle.slice(1)) tool.onPointerMove!(pointer(p), s.editor);
    tool.onPointerUp!(pointer(circle[72]!, { down: false }), s.editor);
    const closed = selected<PathNode>(s);
    expect(closed.subpaths[0]!.closed).toBe(true);
    expect(closed.subpaths[0]!.anchors.length).toBeLessThan(12);
    // 拟合出来的圆和原来的圆差不到 3 个像素（坐标换回世界坐标比较）
    const [, , , , ox, oy] = closed.transform;
    const world = closed.subpaths[0]!.anchors.map((a) => ({
      x: a.x + ox,
      y: a.y + oy,
      inX: a.inX + ox,
      inY: a.inY + oy,
      outX: a.outX + ox,
      outY: a.outY + oy,
    }));
    expect(worstDistance(circle, world, true)).toBeLessThan(3);
    expect(s.editor.tool.id).toBe('select');

    s.editor.setTool('pencil');
    const arc = circle.slice(0, 30);
    tool.onPointerDown!(pointer(arc[0]!), s.editor);
    for (const p of arc.slice(1)) tool.onPointerMove!(pointer(p), s.editor);
    tool.onPointerUp!(pointer(arc[29]!, { down: false }), s.editor);
    expect(selected<PathNode>(s).subpaths[0]!.closed).toBe(false);
  });

  /** 画好的路径的锚点，换回世界坐标 */
  const worldAnchors = (node: PathNode) =>
    node.subpaths[0]!.anchors.map((a) => [a.x + node.transform[4], a.y + node.transform[5]].map((v) => Math.round(v)));

  it('按住 Alt 拉直线：从按下 Alt 的地方到松手处是一条直线，两头是尖角', () => {
    const s = scene(ck, []);
    s.editor.setTool('pencil');
    const tool = s.editor.tool;
    tool.onPointerDown!(pointer({ x: 100, y: 100 }), s.editor);
    for (let x = 110; x <= 200; x += 10) tool.onPointerMove!(pointer({ x, y: 100 + Math.sin(x / 20) * 3 }), s.editor);
    // 按住 Alt 往下拉到 (200, 300)，中间晃一晃也只记两头
    tool.onPointerMove!(pointer({ x: 250, y: 200 }, { alt: true }), s.editor);
    tool.onPointerMove!(pointer({ x: 200, y: 300 }, { alt: true }), s.editor);
    tool.onPointerUp!(pointer({ x: 200, y: 300 }, { alt: true, down: false }), s.editor);
    const path = selected<PathNode>(s);
    const anchors = path.subpaths[0]!.anchors;
    const last = anchors[anchors.length - 1]!;
    const before = anchors[anchors.length - 2]!;
    expect(worldAnchors(path).at(-1)).toEqual([200, 300]);
    // 最后一段是直线：终点没有控制柄，前一个锚点的出控制柄和它重合
    expect([last.inX, last.inY]).toEqual([last.x, last.y]);
    expect([before.outX, before.outY]).toEqual([before.x, before.y]);
  });

  it('选中一条开放的路径，按住 Shift 从它的一头开始画：接在这条路径上，一步撤销', () => {
    const s = scene(ck, []);
    s.editor.setTool('line');
    const line = s.editor.tool;
    line.onPointerDown!(pointer({ x: 100, y: 100 }), s.editor);
    line.onPointerMove!(pointer({ x: 300, y: 100 }), s.editor);
    line.onPointerUp!(pointer({ x: 300, y: 100 }, { down: false }), s.editor);
    const id = s.editor.selection[0]!;
    const before = s.store.get(id) as PathNode;
    expect(before.subpaths[0]!.anchors).toHaveLength(2);
    s.editor.setTool('pencil');
    const tool = s.editor.tool;
    // 从终点 (300, 100) 附近按住 Shift 开始画，往下画一段直线
    tool.onPointerDown!(pointer({ x: 303, y: 102 }, { shift: true }), s.editor);
    for (let y = 120; y <= 300; y += 20) tool.onPointerMove!(pointer({ x: 300, y }, { shift: true }), s.editor);
    tool.onPointerUp!(pointer({ x: 300, y: 300 }, { down: false }), s.editor);
    const after = s.store.get(id) as PathNode;
    const points = worldAnchors(after);
    expect(points[0]).toEqual([100, 100]);
    expect(points[1]).toEqual([300, 100]);
    expect(points.at(-1)).toEqual([300, 300]);
    expect(s.store.get(id)).toBeDefined();
    s.store.undo();
    expect((s.store.get(id) as PathNode).subpaths[0]!.anchors).toHaveLength(2);
  });

  it('平滑程度：容差越大锚点越少；夹在上下限之间', () => {
    const wave = Array.from({ length: 80 }, (_, i) => ({ x: 100 + i * 5, y: 300 + Math.sin(i / 4) * 30 }));
    const draw = (s: ReturnType<typeof scene>): number => {
      s.editor.setTool('pencil');
      const tool = s.editor.tool;
      tool.onPointerDown!(pointer(wave[0]!), s.editor);
      for (const p of wave.slice(1)) tool.onPointerMove!(pointer(p), s.editor);
      tool.onPointerUp!(pointer(wave.at(-1)!, { down: false }), s.editor);
      return selected<PathNode>(s).subpaths[0]!.anchors.length;
    };
    const fine = scene(ck, []);
    fine.editor.setPencilTolerance(0.5);
    const rough = scene(ck, []);
    rough.editor.setPencilTolerance(20);
    expect(draw(rough)).toBeLessThan(draw(fine));
    rough.editor.setPencilTolerance(1000);
    expect(rough.editor.pencilTolerance).toBe(20);
  });
});

describe('等比缩放', () => {
  function strokedRect() {
    const s = scene(ck, [[100, 100, 100, 100]]);
    s.store.transact('look', (tx) =>
      tx.update(s.rects[0]!, { cornerRadius: 10, stroke: { color: rgba(0, 0, 0), width: 2, dash: [4, 2] } }),
    );
    s.store.sealHistory();
    s.editor.select([s.rects[0]!]);
    return s;
  }

  it('缩放工具：以选区中心为中心拖到两倍，尺寸、描边、虚线、圆角一起变；一步撤销', () => {
    const s = strokedRect();
    s.editor.setTool('scale');
    const tool = s.editor.tool;
    tool.onPointerDown!(pointer({ x: 250, y: 150 }), s.editor);
    tool.onPointerMove!(pointer({ x: 300, y: 150 }), s.editor);
    tool.onPointerMove!(pointer({ x: 350, y: 150 }), s.editor);
    tool.onPointerUp!(pointer({ x: 350, y: 150 }, { down: false }), s.editor);
    const rect = s.store.get(s.rects[0]!) as RectNode;
    expect(rect.size).toEqual([200, 200]);
    expect(rect.transform[4]).toBeCloseTo(50, 9);
    expect(rect.transform[5]).toBeCloseTo(50, 9);
    expect(rect.cornerRadius).toBeCloseTo(20, 9);
    expect(rect.stroke).toMatchObject({ width: 4, dash: [8, 4] });
    s.store.undo();
    expect(s.store.get(s.rects[0]!)).toMatchObject({ size: [100, 100], cornerRadius: 10, stroke: { width: 2 } });
  });

  it('按住 Alt 单击换缩放中心，之后拖动以它为中心', () => {
    const s = strokedRect();
    s.editor.setTool('scale');
    const tool = s.editor.tool;
    tool.onPointerDown!(pointer({ x: 100, y: 100 }, { alt: true }), s.editor);
    tool.onPointerUp!(pointer({ x: 100, y: 100 }, { alt: true, down: false }), s.editor);
    tool.onPointerDown!(pointer({ x: 200, y: 200 }), s.editor);
    tool.onPointerMove!(pointer({ x: 150, y: 150 }), s.editor);
    tool.onPointerUp!(pointer({ x: 150, y: 150 }, { down: false }), s.editor);
    const rect = s.store.get(s.rects[0]!) as RectNode;
    // 左上角不动，缩到一半
    expect(rect.transform[4]).toBeCloseTo(100, 9);
    expect(rect.transform[5]).toBeCloseTo(100, 9);
    expect(rect.size[0]).toBeCloseTo(50, 9);
    expect(rect.stroke?.width).toBeCloseTo(1, 9);
  });

  it('缩放工具下拖选区的控制柄也是等比缩放：对面的角（边）不动，按住 Alt 时中心不动', () => {
    const drag = (handle: string, to: { x: number; y: number }, alt = false) => {
      const s = strokedRect();
      s.editor.setTool('scale');
      // 没挂载画布时没有叠加层：换一个只会说"按在这个控制柄上"的
      (s.editor as unknown as { overlay: unknown }).overlay = {
        hitHandle: () => ({ kind: 'resize', handle }),
        frameAngle: () => 0,
      };
      const tool = s.editor.tool;
      tool.onPointerDown!(pointer({ x: 200, y: 200 }, { alt }), s.editor);
      tool.onPointerMove!(pointer(to), s.editor);
      tool.onPointerUp!(pointer(to, { down: false }), s.editor);
      return s.store.get(s.rects[0]!) as RectNode;
    };
    // 右下角拖到 (300, 250)：在对角线上的投影是 1.75 倍，左上角不动
    const corner = drag('se', { x: 300, y: 250 });
    expect(corner.size[0]).toBeCloseTo(175, 9);
    expect(corner.size[1]).toBeCloseTo(175, 9);
    expect(corner.transform[4]).toBeCloseTo(100, 9);
    expect(corner.transform[5]).toBeCloseTo(100, 9);
    expect(corner.stroke?.width).toBeCloseTo(3.5, 9);
    // 按住 Alt：以中心 (150, 150) 缩放，2.5 倍
    const centered = drag('se', { x: 300, y: 250 }, true);
    expect(centered.size[0]).toBeCloseTo(250, 9);
    expect(centered.transform[4]).toBeCloseTo(25, 9);
    // 右边的控制柄只看横着的方向：1.5 倍，左边不动，上下按中线
    const edge = drag('e', { x: 250, y: 400 });
    expect(edge.size).toEqual([150, 150]);
    expect(edge.transform[4]).toBeCloseTo(100, 9);
    expect(edge.transform[5]).toBeCloseTo(75, 9);
  });

  it('属性面板里输入比例：以 Alt 单击定下的中心缩放', () => {
    const s = strokedRect();
    s.editor.setTool('scale');
    const tool = s.editor.tool;
    tool.onPointerDown!(pointer({ x: 100, y: 100 }, { alt: true }), s.editor);
    tool.onPointerUp!(pointer({ x: 100, y: 100 }, { alt: true, down: false }), s.editor);
    s.editor.commands.run('arrange.scale', 200);
    const rect = s.store.get(s.rects[0]!) as RectNode;
    expect(rect.size).toEqual([200, 200]);
    expect(rect.transform[4]).toBeCloseTo(100, 9);
    // 换了工具就回到选区中心
    s.editor.setTool('select');
    s.editor.setTool('scale');
    s.editor.commands.run('arrange.scale', 50);
    const after = s.store.get(s.rects[0]!) as RectNode;
    expect(after.transform[4]).toBeCloseTo(150, 9);
  });

  it('Esc 取消正在进行的缩放', () => {
    const s = strokedRect();
    s.editor.setTool('scale');
    const tool = s.editor.tool;
    tool.onPointerDown!(pointer({ x: 250, y: 150 }), s.editor);
    tool.onPointerMove!(pointer({ x: 350, y: 150 }), s.editor);
    tool.onCancel!(s.editor);
    expect(s.store.get(s.rects[0]!)).toMatchObject({ size: [100, 100], stroke: { width: 2 } });
  });

  it('“等比缩放”命令按百分比缩放；百分比不是正数时不可用', () => {
    const s = strokedRect();
    s.editor.commands.run('arrange.scale', 50);
    const rect = s.store.get(s.rects[0]!) as RectNode;
    expect(rect.size).toEqual([50, 50]);
    expect(rect.cornerRadius).toBeCloseTo(5, 9);
    expect(rect.stroke?.width).toBeCloseTo(1, 9);
    expect(s.editor.commands.canRun('arrange.scale', 0)).toBe(false);
  });

  it('画板整体等比缩放：命令和缩放工具拖控制柄都能连同内部图形、文字、自动布局和组件实例一起缩放；一步撤销', () => {
    const s = strokedRect();
    addInterFont(s.editor);
    const { store, editor, board } = s;
    // 在画板里补上投影、自动宽度文本、固定宽度文本、自动布局画框，以及画板外的组件实例
    const autoText = store.transact('auto text', (tx) =>
      tx.create(
        createNode('text', {
          parent: board,
          index: store.indexOnTop(board),
          seq: 1,
          transform: translation(50, 50),
          text: 'Hello',
          style: {
            fontFamily: { latin: 'Inter', cjk: 'Noto Sans SC' },
            fontSize: 20,
            fontWeight: 400,
            lineHeight: 1.4,
            letterSpacing: 1,
          },
          align: 'left',
          sizing: 'auto',
          fill: solid(rgba(0, 0, 0)),
        }),
      ),
    );
    const fixedText = store.transact('fixed text', (tx) =>
      tx.create(
        createNode('text', {
          parent: board,
          index: store.indexOnTop(board),
          seq: 1,
          transform: translation(50, 120),
          size: [200, 0],
          text: 'Fixed width text',
          style: {
            fontFamily: { latin: 'Inter', cjk: 'Noto Sans SC' },
            fontSize: 16,
            fontWeight: 400,
            lineHeight: 1.4,
            letterSpacing: 0,
          },
          align: 'left',
          sizing: 'fixed',
          fill: solid(rgba(0, 0, 0)),
        }),
      ),
    );
    const layoutFrame = store.transact('layout frame', (tx) => {
      const f = tx.create(
        createNode('frame', {
          parent: board,
          index: store.indexOnTop(board),
          seq: 1,
          transform: translation(300, 100),
          size: [160, 80],
          fill: solid(rgba(1, 1, 1)),
          stroke: null,
          clip: true,
          cornerRadius: 4,
          layout: {
            direction: 'horizontal',
            gap: 10,
            rowGap: 6,
            padding: [4, 8, 4, 8],
            justify: 'start',
            align: 'start',
            sizing: { h: 'hug', v: 'hug' },
          },
          layoutLimits: { minW: 50, maxH: 300 },
        }),
      );
      tx.create(
        createNode('rect', {
          parent: f.id,
          index: 'a0',
          seq: 1,
          transform: translation(0, 0),
          size: [40, 20],
          cornerRadius: 0,
          fill: solid(rgba(0, 0, 1)),
          stroke: null,
        }),
      );
      return f;
    });
    // 主组件放在画板外，画板里放一个实例，检验实例整体缩放时不重复缩副本参数
    const mainRect = store.transact('main rect', (tx) =>
      tx.create(
        createNode('rect', {
          parent: store.root.id,
          index: store.indexOnTop(store.root.id),
          seq: 1,
          transform: translation(1200, 100),
          size: [40, 40],
          cornerRadius: 0,
          fill: solid(rgba(0, 1, 0)),
          stroke: { color: rgba(0, 0, 0), width: 2 },
        }),
      ),
    );
    editor.select([mainRect.id]);
    editor.commands.run('component.create');
    const main = store.get(editor.selection[0]!) as GroupNode;
    const copyId = store.children(main.id)[0]!.id;
    const origCopyStroke = (store.get(copyId) as RectNode).stroke?.width;
    editor.commands.run('component.place', { componentId: main.id, at: { x: 600, y: 200 } });
    const instanceId = editor.selection[0]!;
    store.transact('board fx', (tx) => {
      tx.update(instanceId, { parent: board, index: store.indexOnTop(board) });
      tx.update(board, {
        effects: [{ type: 'dropShadow', color: rgba(0, 0, 0, 0.2), x: 0, y: 4, blur: 8, spread: 0 }],
      });
    });
    store.sealHistory();

    editor.select([board]);
    editor.commands.run('arrange.scale', 200);

    const b2 = store.get(board) as ArtboardNode;
    expect(b2.size).toEqual([2000, 1200]);
    expect(b2.effects).toEqual([{ type: 'dropShadow', color: rgba(0, 0, 0, 0.2), x: 0, y: 8, blur: 16, spread: 0 }]);

    const rect2 = store.get(s.rects[0]!) as RectNode;
    expect(rect2.size).toEqual([200, 200]);
    expect(rect2.cornerRadius).toBeCloseTo(20, 9);
    expect(rect2.stroke).toMatchObject({ width: 4, dash: [8, 4] });

    const auto2 = store.get(autoText.id) as TextNode;
    expect(auto2.sizing).toBe('auto');
    expect(auto2.style.fontSize).toBeCloseTo(40, 9);
    expect(auto2.style.letterSpacing).toBeCloseTo(2, 9);
    expect(auto2.transform[4]).toBeCloseTo(100, 9);

    const fixed2 = store.get(fixedText.id) as TextNode;
    expect(fixed2.sizing).toBe('fixed');
    expect(fixed2.style.fontSize).toBeCloseTo(32, 9);
    expect(fixed2.size[0]).toBeCloseTo(400, 9);

    const frame2 = store.get(layoutFrame.id) as FrameNode;
    expect(frame2.layout).toMatchObject({ gap: 20, rowGap: 12, padding: [8, 16, 8, 16] });
    expect(frame2.layoutLimits).toEqual({ minW: 100, maxH: 600 });

    const inst2 = store.get(instanceId) as GroupNode;
    expect(inst2.transform[0]).toBeCloseTo(2, 9);
    const instCopy = store.children(instanceId)[0] as RectNode;
    // 副本自身的描边宽度不变，由实例的变换矩阵统一放大
    expect(instCopy.stroke?.width).toBe(origCopyStroke);

    // 一步撤销恢复原状
    store.undo();
    expect((store.get(board) as ArtboardNode).size).toEqual([1000, 600]);
    expect((store.get(s.rects[0]!) as RectNode).size).toEqual([100, 100]);
    expect((store.get(autoText.id) as TextNode).style.fontSize).toBe(20);
    expect((store.get(layoutFrame.id) as FrameNode).layout?.gap).toBe(10);

    // 缩放工具下直接拖画板右下角控制柄到 (1500, 900)（1.5 倍，左上角不动）
    editor.setTool('scale');
    (editor as unknown as { overlay: unknown }).overlay = {
      hitHandle: () => ({ kind: 'resize', handle: 'se' }),
      frameAngle: () => 0,
    };
    const tool = editor.tool;
    tool.onPointerDown!(pointer({ x: 1000, y: 600 }), editor);
    tool.onPointerMove!(pointer({ x: 1500, y: 900 }), editor);
    tool.onPointerUp!(pointer({ x: 1500, y: 900 }, { down: false }), editor);
    expect((store.get(board) as ArtboardNode).size).toEqual([1500, 900]);
    expect((store.get(s.rects[0]!) as RectNode).size).toEqual([150, 150]);
    expect((store.get(autoText.id) as TextNode).style.fontSize).toBeCloseTo(30, 9);
  });

  it('等比缩放画板时切换“按约束”：画板自身尺寸和效果按比例变，内部靠右的图形尺寸和描边不变', () => {
    const s = strokedRect();
    const { store, editor, board } = s;
    store.transact('setup', (tx) => {
      tx.update(board, {
        effects: [{ type: 'dropShadow', color: rgba(0, 0, 0, 0.2), x: 0, y: 4, blur: 8, spread: 0 }],
      });
      tx.update(s.rects[0]!, { constraints: { h: 'right', v: 'top' } });
    });
    store.sealHistory();

    editor.setView({ scaleByConstraints: true });
    editor.select([board]);
    editor.commands.run('arrange.scale', 200);

    const b2 = store.get(board) as ArtboardNode;
    expect(b2.size).toEqual([2000, 1200]);
    expect(b2.effects).toEqual([{ type: 'dropShadow', color: rgba(0, 0, 0, 0.2), x: 0, y: 8, blur: 16, spread: 0 }]);
    const r2 = store.get(s.rects[0]!) as RectNode;
    // 原画板宽 1000，矩形在 x=100、w=100，距右边 800；画板变 2000 后矩形仍在距右边 800 处，大小和描边不变
    expect(r2.size).toEqual([100, 100]);
    expect(r2.stroke?.width).toBe(2);
    expect(r2.transform[4]).toBeCloseTo(2000 - 800 - 100, 9);

    store.undo();
    editor.setView({ scaleByConstraints: false });
    editor.commands.run('arrange.scale', 200);
    expect((store.get(s.rects[0]!) as RectNode).size).toEqual([200, 200]);
    expect((store.get(s.rects[0]!) as RectNode).stroke?.width).toBe(4);
  });

  it('锁定的画板不能等比缩放', () => {
    const s = strokedRect();
    s.store.transact('lock', (tx) => tx.update(s.board, { locked: true }));
    s.store.sealHistory();
    s.editor.select([s.board]);
    expect(s.editor.commands.canRun('arrange.scale', 200)).toBe(false);
    expect(s.editor.commands.reason('arrange.scale', 200)).toBe('locked');
    s.editor.setTool('scale');
    const tool = s.editor.tool;
    tool.onPointerDown!(pointer({ x: 1000, y: 300 }), s.editor);
    tool.onPointerMove!(pointer({ x: 1500, y: 300 }), s.editor);
    tool.onPointerUp!(pointer({ x: 1500, y: 300 }, { down: false }), s.editor);
    expect((s.store.get(s.board) as ArtboardNode).size).toEqual([1000, 600]);
  });
});

describe('吸管和视图缩放', () => {
  it('吸管：取指针底下的颜色填给选中的对象，图片上取到的也是颜色、不会变成图片', () => {
    const s = scene(ck, [
      [100, 100, 100, 100],
      [300, 100, 100, 100],
    ]);
    // 第二个矩形填的是一张图片，描边、不透明度也和第一个不一样
    s.store.transact('look', (tx) =>
      tx.update(s.rects[1]!, {
        fill: { type: 'image', assetId: 'photo', fit: 'cover' },
        stroke: { color: rgba(0, 1, 0), width: 6 },
        opacity: 0.5,
      }),
    );
    s.store.sealHistory();
    s.editor.select([s.rects[0]!]);
    s.editor.setTool('eyedropper');
    // 画布上那一点画出来是什么颜色由渲染器说了算，测试里换成固定的一个
    const picked = rgba(0.2, 0.4, 0.8);
    s.editor.sampleColorAt = () => picked;

    s.editor.tool.onPointerDown!(pointer({ x: 350, y: 150 }), s.editor);
    // 填充换成取到的颜色，还是个形状（不是图片）；描边、不透明度不动
    expect(s.store.get(s.rects[0]!)).toMatchObject({ fill: solid(picked), stroke: null, opacity: 1 });
    // 选中的还是原来那个
    expect(s.editor.selection).toEqual([s.rects[0]]);

    // 取不到颜色（还没挂上渲染器）时什么都不做
    s.editor.sampleColorAt = () => null;
    s.editor.tool.onPointerDown!(pointer({ x: 350, y: 150 }), s.editor);
    expect(s.store.get(s.rects[0]!)).toMatchObject({ fill: solid(picked) });
  });

  it('吸管按住 Alt：把点到的对象的整个外观套过来（这时候图片填充照搬）', () => {
    const s = scene(ck, [
      [100, 100, 100, 100],
      [300, 100, 100, 100],
    ]);
    const image = { type: 'image', assetId: 'photo', fit: 'cover' } as const;
    s.store.transact('look', (tx) =>
      tx.update(s.rects[1]!, { fill: image, stroke: { color: rgba(0, 1, 0), width: 6 }, opacity: 0.5 }),
    );
    s.store.sealHistory();
    s.editor.select([s.rects[0]!]);
    s.editor.setTool('eyedropper');
    s.editor.tool.onPointerDown!(pointer({ x: 350, y: 150 }, { alt: true }), s.editor);
    expect(s.store.get(s.rects[0]!)).toMatchObject({ fill: image, stroke: { width: 6 }, opacity: 0.5 });
    // 点到的是选中的那个自己：不动
    s.store.sealHistory();
    s.editor.tool.onPointerDown!(pointer({ x: 150, y: 150 }, { alt: true }), s.editor);
    expect(s.store.get(s.rects[0]!)).toMatchObject({ fill: image });
  });

  it('视图缩放：单击放大一倍，按住 Alt 单击缩小一半，点的位置不动', () => {
    const s = scene(ck);
    s.editor.setTool('zoom');
    const tool = s.editor.tool;
    tool.onPointerDown!(pointer({ x: 200, y: 100 }), s.editor);
    tool.onPointerUp!(pointer({ x: 200, y: 100 }, { down: false }), s.editor);
    expect(s.editor.camera.zoom).toBeCloseTo(2, 9);
    expect(s.editor.worldToScreen(200, 100)).toEqual({ x: 200, y: 100 });
    tool.onPointerDown!(pointer({ x: 200, y: 100 }, { alt: true }), s.editor);
    tool.onPointerUp!(pointer({ x: 200, y: 100 }, { alt: true, down: false }), s.editor);
    expect(s.editor.camera.zoom).toBeCloseTo(1, 9);
  });
});

describe('效果跟着等比缩放和复制属性', () => {
  it('等比缩放时阴影的偏移、模糊、扩展和模糊半径按比例变；复制属性带上效果', () => {
    const s = scene(ck, [
      [100, 100, 100, 100],
      [300, 100, 100, 100],
    ]);
    s.store.transact('fx', (tx) =>
      tx.update(s.rects[0]!, {
        effects: [
          { type: 'dropShadow', color: rgba(0, 0, 0, 0.3), x: 2, y: 4, blur: 8, spread: 1 },
          { type: 'layerBlur', radius: 6 },
        ],
      }),
    );
    s.store.sealHistory();
    s.editor.select([s.rects[0]!]);
    s.editor.commands.run('arrange.scale', 200);
    expect((s.store.get(s.rects[0]!) as RectNode).effects).toEqual([
      { type: 'dropShadow', color: rgba(0, 0, 0, 0.3), x: 4, y: 8, blur: 16, spread: 2 },
      { type: 'layerBlur', radius: 12 },
    ]);
    s.editor.commands.run('edit.copyProperties');
    s.editor.select([s.rects[1]!]);
    s.editor.commands.run('edit.pasteProperties');
    expect((s.store.get(s.rects[1]!) as RectNode).effects).toHaveLength(2);
  });
});
