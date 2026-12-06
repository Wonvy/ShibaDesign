import { beforeAll, describe, expect, it, vi } from 'vitest';
import { applyToPoint, worldTransform, type Anchor, type PathNode } from '@shiba/core';
import type { CanvasKit } from '@shiba/renderer';
import { ANCHOR_POINT_CURSOR, PATH_RESHAPE_CURSOR, PEN_CONTINUE_CURSOR } from '../src/tools/cursors';
import { canvasKit, pointer, scene } from './helpers';

let ck: CanvasKit;
beforeAll(async () => {
  ck = await canvasKit();
});

const key = (name: string) => ({ key: name }) as KeyboardEvent;

/** 把路径第 sub 条子路径的所有锚点换算到世界坐标，方便和绘制坐标对照 */
function worldAnchors(s: ReturnType<typeof scene>, id: string, sub = 0): Anchor[] {
  const node = s.store.get(id) as PathNode;
  const m = worldTransform(s.store, id);
  return node.subpaths[sub]!.anchors.map((a) => {
    const [x, y] = applyToPoint(m, a.x, a.y);
    const [inX, inY] = applyToPoint(m, a.inX, a.inY);
    const [outX, outY] = applyToPoint(m, a.outX, a.outY);
    return { x, y, inX, inY, outX, outY };
  });
}

describe('Illustrator 风格钢笔工具', () => {
  it('单击最后一个锚点收回出控制柄并继续绘制（不结束路径），按住拖动从尾点拉出新出柄且不动进柄', () => {
    const s = scene(ck, []);
    s.editor.setTool('pen');
    const pen = s.editor.tool;

    // 点 0：(100, 100)
    pen.onPointerDown!(pointer({ x: 100, y: 100 }, { mod: true }), s.editor);
    pen.onPointerUp!(pointer({ x: 100, y: 100 }, { down: false }), s.editor);

    // 点 1：(200, 100)，拖出对称手柄 out=(240, 100), in=(160, 100)
    pen.onPointerDown!(pointer({ x: 200, y: 100 }, { mod: true }), s.editor);
    pen.onPointerMove!(pointer({ x: 240, y: 100 }), s.editor);
    pen.onPointerUp!(pointer({ x: 240, y: 100 }, { down: false }), s.editor);

    // 单击当前尾点 (200, 100)：收回 outHandle，保留 inHandle=(160, 100)，且路径未结束
    pen.onPointerDown!(pointer({ x: 200, y: 100 }), s.editor);
    pen.onPointerUp!(pointer({ x: 200, y: 100 }, { down: false }), s.editor);
    expect(s.editor.selection).toEqual([]);

    // 继续画点 2：(300, 100) 尖角，然后按住尾点 (300, 100) 拖动到 (300, 160) 拉出新出柄（进柄留在 (300, 100)）
    pen.onPointerDown!(pointer({ x: 300, y: 100 }, { mod: true }), s.editor);
    pen.onPointerUp!(pointer({ x: 300, y: 100 }, { down: false }), s.editor);
    pen.onPointerDown!(pointer({ x: 300, y: 100 }), s.editor);
    pen.onPointerMove!(pointer({ x: 300, y: 160 }), s.editor);
    pen.onPointerUp!(pointer({ x: 300, y: 160 }, { down: false }), s.editor);

    // 再画点 3：(400, 160)，再按 P 结束开放路径（停留在钢笔工具）
    pen.onPointerDown!(pointer({ x: 400, y: 160 }, { mod: true }), s.editor);
    pen.onPointerUp!(pointer({ x: 400, y: 160 }, { down: false }), s.editor);
    expect(pen.onKeyDown!(key('p'), s.editor)).toBe(true);
    expect(s.editor.getState().tool).toBe('pen');

    const anchors = worldAnchors(s, s.editor.selection[0]!);
    expect(anchors).toHaveLength(4);
    // 点 1：in 保留 (160, 100)，out 被单击收回成 (200, 100)
    expect([anchors[1]!.inX, anchors[1]!.inY]).toEqual([160, 100]);
    expect([anchors[1]!.outX, anchors[1]!.outY]).toEqual([200, 100]);
    // 点 2：in 留在 (300, 100)，out 被按住尾点拉到 (300, 160)
    expect([anchors[2]!.inX, anchors[2]!.inY]).toEqual([300, 100]);
    expect([anchors[2]!.outX, anchors[2]!.outY]).toEqual([300, 160]);
  });

  it('拖新锚点时按 Alt 折断对称，在松手前先松开 Alt 也不会把进柄弹回', () => {
    const s = scene(ck, []);
    s.editor.setTool('pen');
    const pen = s.editor.tool;

    pen.onPointerDown!(pointer({ x: 100, y: 100 }, { mod: true }), s.editor);
    pen.onPointerUp!(pointer({ x: 100, y: 100 }, { down: false }), s.editor);

    pen.onPointerDown!(pointer({ x: 200, y: 100 }, { mod: true }), s.editor);
    pen.onPointerMove!(pointer({ x: 250, y: 100 }), s.editor);
    // 按住 Alt 折断出柄向上
    pen.onPointerMove!(pointer({ x: 220, y: 50 }, { alt: true }), s.editor);
    // 松开 Alt 后鼠标微动再松手：in 必须仍冻结在 (150, 100)
    pen.onPointerMove!(pointer({ x: 225, y: 45 }, { alt: false }), s.editor);
    pen.onPointerUp!(pointer({ x: 225, y: 45 }, { down: false }), s.editor);
    pen.onKeyDown!(key('Enter'), s.editor);

    const a1 = worldAnchors(s, s.editor.selection[0]!)[1]!;
    expect([a1.inX, a1.inY]).toEqual([150, 100]);
    expect([a1.outX, a1.outY]).toEqual([225, 45]);
  });

  it('闭合起点时：按住拖动对称调整；按住 Alt 闭合拖动则保持起点出柄不动、只反方向调进柄；Esc 取消不闭合', () => {
    const s = scene(ck, []);
    s.editor.setTool('pen');
    const pen = s.editor.tool;

    // 起点 (200, 300) 往右上拉出 out=(260, 240)
    pen.onPointerDown!(pointer({ x: 200, y: 300 }, { mod: true }), s.editor);
    pen.onPointerMove!(pointer({ x: 260, y: 240 }), s.editor);
    pen.onPointerUp!(pointer({ x: 260, y: 240 }, { down: false }), s.editor);

    // 中间点 (200, 140)
    pen.onPointerDown!(pointer({ x: 200, y: 140 }, { mod: true }), s.editor);
    pen.onPointerUp!(pointer({ x: 200, y: 140 }, { down: false }), s.editor);

    // 先试一次按住起点拖动然后按 Esc 取消：起点必须恢复原样、未闭合
    pen.onPointerDown!(pointer({ x: 200, y: 300 }), s.editor);
    pen.onPointerMove!(pointer({ x: 280, y: 300 }), s.editor);
    pen.onCancel!(s.editor);
    expect(s.editor.selection).toEqual([]);

    // 再按住起点拖动闭合：先普通拖歪，再按下 Alt → 原出柄 (260, 240) 恢复锁定，只用鼠标反方向控进柄
    pen.onPointerDown!(pointer({ x: 200, y: 300 }), s.editor);
    pen.onPointerMove!(pointer({ x: 250, y: 350 }), s.editor);
    pen.onPointerMove!(pointer({ x: 260, y: 360 }, { alt: true }), s.editor);
    // 松开 Alt 再松手：依然锁定原出柄
    pen.onPointerMove!(pointer({ x: 260, y: 360 }, { alt: false }), s.editor);
    pen.onPointerUp!(pointer({ x: 260, y: 360 }, { down: false }), s.editor);

    const path = s.store.get(s.editor.selection[0]!) as PathNode;
    expect(path.subpaths[0]!.closed).toBe(true);
    const first = worldAnchors(s, path.id)[0]!;
    // 原 out=(260, 240) 完好保留，in = 2*(200, 300) - (260, 360) = (140, 240)
    expect([first.outX, first.outY]).toEqual([260, 240]);
    expect([first.inX, first.inY]).toEqual([140, 240]);
  });

  it('闭合起点时未按 Alt 按住拖动：对称拉出闭合控制柄', () => {
    const s = scene(ck, []);
    s.editor.setTool('pen');
    const pen = s.editor.tool;

    pen.onPointerDown!(pointer({ x: 100, y: 100 }, { mod: true }), s.editor);
    pen.onPointerUp!(pointer({ x: 100, y: 100 }, { down: false }), s.editor);
    pen.onPointerDown!(pointer({ x: 200, y: 200 }, { mod: true }), s.editor);
    pen.onPointerUp!(pointer({ x: 200, y: 200 }, { down: false }), s.editor);

    // 回到起点按住往右拖到 (150, 100) 闭合
    pen.onPointerDown!(pointer({ x: 100, y: 100 }), s.editor);
    pen.onPointerMove!(pointer({ x: 150, y: 100 }), s.editor);
    pen.onPointerUp!(pointer({ x: 150, y: 100 }, { down: false }), s.editor);

    const path = s.store.get(s.editor.selection[0]!) as PathNode;
    expect(path.subpaths[0]!.closed).toBe(true);
    const first = worldAnchors(s, path.id)[0]!;
    expect([first.outX, first.outY]).toEqual([150, 100]);
    expect([first.inX, first.inY]).toEqual([50, 100]);
  });

  it('绘制过程中按住 Alt 临时调整控制柄与转换已有锚点；按住 Ctrl/⌘ 临时移动已有锚点', () => {
    const s = scene(ck, []);
    s.editor.setTool('pen');
    const pen = s.editor.tool;

    // 点 0：(100, 100) 尖角
    pen.onPointerDown!(pointer({ x: 100, y: 100 }, { mod: true }), s.editor);
    pen.onPointerUp!(pointer({ x: 100, y: 100 }, { down: false }), s.editor);
    // 点 1：(200, 100) 拖出对称手柄 in=(160, 100), out=(240, 100)
    pen.onPointerDown!(pointer({ x: 200, y: 100 }, { mod: true }), s.editor);
    pen.onPointerMove!(pointer({ x: 240, y: 100 }), s.editor);
    pen.onPointerUp!(pointer({ x: 240, y: 100 }, { down: false }), s.editor);

    // 绘制中按住 Alt 拖动点 1 的 out 控制柄端点 (240, 100) → (240, 60)，不动 in
    pen.onPointerDown!(pointer({ x: 240, y: 100 }, { alt: true }), s.editor);
    pen.onPointerMove!(pointer({ x: 240, y: 60 }, { alt: true }), s.editor);
    pen.onPointerUp!(pointer({ x: 240, y: 60 }, { down: false, alt: true }), s.editor);

    // 再按住 Ctrl/⌘ 把点 0 从 (100, 100) 挪到 (100, 150)
    pen.onPointerDown!(pointer({ x: 100, y: 100 }, { mod: true }), s.editor);
    pen.onPointerMove!(pointer({ x: 100, y: 150 }, { mod: true }), s.editor);
    pen.onPointerUp!(pointer({ x: 100, y: 150 }, { down: false, mod: true }), s.editor);

    pen.onKeyDown!(key('Enter'), s.editor);
    const anchors = worldAnchors(s, s.editor.selection[0]!);
    expect([anchors[0]!.x, anchors[0]!.y]).toEqual([100, 150]);
    expect([anchors[1]!.inX, anchors[1]!.inY]).toEqual([160, 100]);
    expect([anchors[1]!.outX, anchors[1]!.outY]).toEqual([240, 60]);
  });

  it('选中开放路径时，钢笔悬停端点显示续画光标，按住端点拉出控制柄接着画并闭合（原位更新，一步撤销）', () => {
    const s = scene(ck, []);
    s.editor.setTool('pen');
    const pen = s.editor.tool;
    const setCursor = vi.spyOn(s.editor, 'setCursor');

    // 画一条开放路径：(100, 100) -> (200, 100)
    pen.onPointerDown!(pointer({ x: 100, y: 100 }, { mod: true }), s.editor);
    pen.onPointerUp!(pointer({ x: 100, y: 100 }, { down: false }), s.editor);
    pen.onPointerDown!(pointer({ x: 200, y: 100 }, { mod: true }), s.editor);
    pen.onPointerUp!(pointer({ x: 200, y: 100 }, { down: false }), s.editor);
    pen.onKeyDown!(key('Enter'), s.editor);
    const id = s.editor.selection[0]!;

    // 悬停终点 (200, 100)：显示续画光标 PEN_CONTINUE_CURSOR
    pen.onPointerMove!(pointer({ x: 200, y: 100 }, { down: false }), s.editor);
    expect(setCursor).toHaveBeenLastCalledWith(PEN_CONTINUE_CURSOR);

    // 按住终点 (200, 100) 拖到 (200, 150) 拉出新出柄，再加点 (150, 200)，再点回起点 (100, 100) 闭合
    pen.onPointerDown!(pointer({ x: 200, y: 100 }), s.editor);
    pen.onPointerMove!(pointer({ x: 200, y: 150 }), s.editor);
    pen.onPointerUp!(pointer({ x: 200, y: 150 }, { down: false }), s.editor);
    pen.onPointerDown!(pointer({ x: 150, y: 200 }, { mod: true }), s.editor);
    pen.onPointerUp!(pointer({ x: 150, y: 200 }, { down: false }), s.editor);
    pen.onPointerDown!(pointer({ x: 100, y: 100 }), s.editor);
    pen.onPointerUp!(pointer({ x: 100, y: 100 }, { down: false }), s.editor);

    // 还是同一个节点 id，已经闭合，3 个锚点，点 1 有拉出的 out=(200, 150)
    expect(s.editor.selection).toEqual([id]);
    const path = s.store.get(id) as PathNode;
    expect(path.subpaths[0]!.closed).toBe(true);
    const anchors = worldAnchors(s, id);
    expect(anchors).toHaveLength(3);
    expect([anchors[1]!.outX, anchors[1]!.outY]).toEqual([200, 150]);

    // 撤销一次回到原来的 2 点开放路径
    s.store.undo();
    const reverted = s.store.get(id) as PathNode;
    expect(reverted.subpaths[0]!.closed).toBe(false);
    expect(reverted.subpaths[0]!.anchors).toHaveLength(2);
  });

  it('钢笔未画新路径时按住 Alt 临时切为锚点工具：可直接拉弯已有路径的直线段', () => {
    const s = scene(ck, [[100, 100, 100, 100]]);
    s.editor.select([s.rects[0]!]);
    s.editor.commands.run('path.flatten');
    s.editor.setTool('pen');
    const pen = s.editor.tool;
    const setCursor = vi.spyOn(s.editor, 'setCursor');

    // 按 Alt 悬停顶边中点 (150, 100)：显示曲线重塑光标
    pen.onPointerMove!(pointer({ x: 150, y: 100 }, { down: false, alt: true }), s.editor);
    expect(setCursor).toHaveBeenLastCalledWith(PATH_RESHAPE_CURSOR);

    // 按 Alt + Shift 向上拖 30 像素：顶边拉出垂直对称圆弧（手柄长度 = 4/3 * 30 = 40）
    pen.onPointerDown!(pointer({ x: 150, y: 100 }, { alt: true }), s.editor);
    pen.onPointerMove!(pointer({ x: 150, y: 70 }, { alt: true, shift: true }), s.editor);
    pen.onPointerUp!(pointer({ x: 150, y: 70 }, { down: false, alt: true }), s.editor);

    const anchors = worldAnchors(s, s.rects[0]!);
    expect(anchors[0]!.outX).toBeCloseTo(100, 3);
    expect(anchors[0]!.outY).toBeCloseTo(60, 3);
    expect(anchors[1]!.inX).toBeCloseTo(200, 3);
    expect(anchors[1]!.inY).toBeCloseTo(60, 3);
  });
});

describe('Illustrator 风格锚点工具（Shift+C）与直接选择工具同步', () => {
  it('锚点工具：拖尖角拉出对称手柄、拖控制柄独立断开、单击控制柄收回单根、单击平滑点转尖角', () => {
    const s = scene(ck, [[100, 100, 100, 100]]);
    s.editor.select([s.rects[0]!]);
    s.editor.commands.run('path.flatten');
    s.editor.setTool('anchor');
    const tool = s.editor.tool;
    const setCursor = vi.spyOn(s.editor, 'setCursor');

    // 悬停在锚点上显示锚点工具光标
    tool.onPointerMove!(pointer({ x: 200, y: 100 }, { down: false }), s.editor);
    expect(setCursor).toHaveBeenLastCalledWith(ANCHOR_POINT_CURSOR);

    // 1. 按住右上角尖角 (200, 100) 拖动到 (200, 140)：拉出对称手柄 out=(200, 140), in=(200, 60)
    tool.onPointerDown!(pointer({ x: 200, y: 100 }), s.editor);
    tool.onPointerMove!(pointer({ x: 200, y: 140 }), s.editor);
    tool.onPointerUp!(pointer({ x: 200, y: 140 }, { down: false }), s.editor);
    let a1 = worldAnchors(s, s.rects[0]!)[1]!;
    expect([a1.outX, a1.outY]).toEqual([200, 140]);
    expect([a1.inX, a1.inY]).toEqual([200, 60]);

    // 2. 按住 out 控制柄端点 (200, 140) 拖动到 (240, 140)：独立断开调整，in 留在 (200, 60)
    tool.onPointerDown!(pointer({ x: 200, y: 140 }), s.editor);
    tool.onPointerMove!(pointer({ x: 240, y: 140 }), s.editor);
    tool.onPointerUp!(pointer({ x: 240, y: 140 }, { down: false }), s.editor);
    a1 = worldAnchors(s, s.rects[0]!)[1]!;
    expect([a1.outX, a1.outY]).toEqual([240, 140]);
    expect([a1.inX, a1.inY]).toEqual([200, 60]);

    // 3. 单击 in 控制柄端点 (200, 60)：只收回 in，保留 out=(240, 140)
    tool.onPointerDown!(pointer({ x: 200, y: 60 }), s.editor);
    tool.onPointerUp!(pointer({ x: 200, y: 60 }, { down: false }), s.editor);
    a1 = worldAnchors(s, s.rects[0]!)[1]!;
    expect([a1.inX, a1.inY]).toEqual([200, 100]);
    expect([a1.outX, a1.outY]).toEqual([240, 140]);

    // 4. 单击锚点 (200, 100)：转为尖角（收回剩下的控制柄）
    tool.onPointerDown!(pointer({ x: 200, y: 100 }), s.editor);
    tool.onPointerUp!(pointer({ x: 200, y: 100 }, { down: false }), s.editor);
    a1 = worldAnchors(s, s.rects[0]!)[1]!;
    expect([a1.inX, a1.inY]).toEqual([200, 100]);
    expect([a1.outX, a1.outY]).toEqual([200, 100]);
  });

  it('锚点工具在矩形上拖直线段：自动转路径并拉弯，按 Esc 取消还原为矩形', () => {
    const s = scene(ck, [[100, 100, 100, 100]]);
    s.editor.select([s.rects[0]!]);
    s.editor.setTool('anchor');
    const tool = s.editor.tool;

    // 拖顶边中点到一半按 Esc：还原为矩形
    tool.onPointerDown!(pointer({ x: 150, y: 100 }), s.editor);
    tool.onPointerMove!(pointer({ x: 150, y: 70 }), s.editor);
    tool.onCancel!(s.editor);
    expect(s.store.get(s.rects[0]!)!.type).toBe('rect');

    // 完整拖动顶边中点 (150, 100) → (150, 70)：直线变弯且曲线 t=0.5 正好经过 (150, 70)
    tool.onPointerDown!(pointer({ x: 150, y: 100 }), s.editor);
    tool.onPointerMove!(pointer({ x: 150, y: 70 }), s.editor);
    tool.onPointerUp!(pointer({ x: 150, y: 70 }, { down: false }), s.editor);
    expect(s.store.get(s.rects[0]!)!.type).toBe('path');
    const anchors = worldAnchors(s, s.rects[0]!);
    expect(anchors[0]!.outY).toBeCloseTo(60, 2);
    expect(anchors[1]!.inY).toBeCloseTo(60, 2);
    // 撤销一次回到原矩形
    s.store.undo();
    expect(s.store.get(s.rects[0]!)!.type).toBe('rect');
  });

  it('直接选择工具同步 Illustrator：拖直线段平移两端点、拖曲线段重塑曲线、半曲线锚点不凭空长出对侧柄', () => {
    const s = scene(ck, [[100, 100, 100, 100]]);
    s.editor.select([s.rects[0]!]);
    s.editor.commands.run('path.flatten');
    s.editor.setTool('direct');
    const direct = s.editor.tool;

    // 1. 拖顶边直线段 (150, 100) 向上平移 20 像素 → 顶边两端点一起上移到 y=80
    direct.onPointerDown!(pointer({ x: 150, y: 100 }), s.editor);
    direct.onPointerMove!(pointer({ x: 150, y: 80 }), s.editor);
    direct.onPointerUp!(pointer({ x: 150, y: 80 }, { down: false }), s.editor);
    let anchors = worldAnchors(s, s.rects[0]!);
    expect(anchors[0]!.y).toBeCloseTo(80, 3);
    expect(anchors[1]!.y).toBeCloseTo(80, 3);

    // 2. 按住 Alt 拖顶边直线段向上 30 像素 → 把直线段拉弯成曲线段
    direct.onPointerDown!(pointer({ x: 150, y: 80 }, { alt: true }), s.editor);
    direct.onPointerMove!(pointer({ x: 150, y: 50 }, { alt: true }), s.editor);
    direct.onPointerUp!(pointer({ x: 150, y: 50 }, { down: false, alt: true }), s.editor);
    anchors = worldAnchors(s, s.rects[0]!);
    expect(anchors[0]!.outY).toBeCloseTo(40, 2);
    expect(anchors[1]!.inY).toBeCloseTo(40, 2);

    // 3. 此时点 0 只有 out 手柄、没有 in 手柄；用直接选择工具拖 out 手柄（不按 Alt）不会凭空长出 in 手柄
    direct.onPointerDown!(pointer({ x: 100, y: 40 }), s.editor);
    direct.onPointerMove!(pointer({ x: 130, y: 40 }), s.editor);
    direct.onPointerUp!(pointer({ x: 130, y: 40 }, { down: false }), s.editor);
    anchors = worldAnchors(s, s.rects[0]!);
    expect(anchors[0]!.outX).toBeCloseTo(130, 2);
    expect(anchors[0]!.inX).toBeCloseTo(anchors[0]!.x, 3);
    expect(anchors[0]!.inY).toBeCloseTo(anchors[0]!.y, 3);
  });
});
