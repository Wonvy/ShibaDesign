import { beforeAll, describe, expect, it } from 'vitest';
import {
  createNode,
  rgba,
  slideSections,
  slides,
  solid,
  translation,
  validateDocument,
  type ArtboardNode,
  type NodeId,
} from '@shiba/core';
import type { CanvasKit } from '@shiba/renderer';
import { playableSlides } from '../src';
import { canvasKit, pointer, scene } from './helpers';

let ck: CanvasKit;
beforeAll(async () => {
  ck = await canvasKit();
});

function addBoard(s: ReturnType<typeof scene>, x: number): NodeId {
  const deck = slides(s.store);
  return s.store.transact('board', (tx) =>
    tx.create(
      createNode('artboard', {
        parent: s.store.root.id,
        index: s.store.indexOnTop(s.store.root.id),
        seq: 2,
        transform: translation(x, 0),
        size: [1000, 600],
        fill: solid(rgba(1, 1, 1)),
        deck: { order: `${deck.at(-1)!.deck!.order}V`, notes: '' },
      }),
    ),
  ).id;
}

const world = (s: ReturnType<typeof scene>, id: NodeId) => s.editor.geometry.worldBounds(s.store.get(id)!);

describe('图层面板里拖动', () => {
  it('调整层序：放在某个同级的上面，在画布上不动', () => {
    const s = scene(ck, [
      [100, 100, 50, 50],
      [200, 100, 50, 50],
      [300, 100, 50, 50],
    ]);
    // 把最下面的挪到最上面
    s.editor.commands.run('node.moveTo', { ids: [s.rects[0]], parent: s.board, above: s.rects[2] });
    expect(s.store.children(s.board).map((n) => n.id)).toEqual([s.rects[1], s.rects[2], s.rects[0]]);
    // 放到最下面
    s.editor.commands.run('node.moveTo', { ids: [s.rects[0]], parent: s.board, above: null });
    expect(s.store.children(s.board).map((n) => n.id)).toEqual([s.rects[0], s.rects[1], s.rects[2]]);
  });

  it('拖进编组：在画布上的位置不变；不能拖进自己的子孙；Alt 是复制', () => {
    const s = scene(ck, [
      [100, 100, 50, 50],
      [200, 100, 50, 50],
      [400, 300, 50, 50],
    ]);
    s.editor.select([s.rects[0]!, s.rects[1]!]);
    s.editor.commands.run('group.create');
    const group = s.editor.selection[0]!;
    const before = world(s, s.rects[2]!);
    s.editor.commands.run('node.moveTo', { ids: [s.rects[2]], parent: group, above: null });
    expect(s.store.get(s.rects[2]!)!.parent).toBe(group);
    expect(world(s, s.rects[2]!)).toEqual(before);
    expect(s.editor.commands.canRun('node.moveTo', { ids: [group], parent: group, above: null })).toBe(false);
    expect(s.editor.commands.canRun('node.moveTo', { ids: [group], parent: s.rects[0], above: null })).toBe(false);

    s.editor.commands.run('node.moveTo', { ids: [s.rects[2]], parent: s.board, above: group, copy: true });
    const copy = s.editor.selection[0]!;
    expect(copy).not.toBe(s.rects[2]);
    expect(s.store.get(copy)!.parent).toBe(s.board);
    expect(s.store.get(s.rects[2]!)!.parent).toBe(group);
  });

  it('画板只能在页面上', () => {
    const s = scene(ck, [[100, 100, 50, 50]]);
    const other = addBoard(s, 1200);
    expect(s.editor.commands.canRun('node.moveTo', { ids: [other], parent: s.board, above: null })).toBe(false);
  });
});

describe('幻灯片条里拖动、隐藏', () => {
  it('挪到某个位置、多页一起挪、Alt 复制', () => {
    const s = scene(ck, []);
    const b = addBoard(s, 1200);
    const c = addBoard(s, 2400);
    const a = s.board;
    s.editor.commands.run('artboard.reorder', { ids: [c], index: 0 });
    expect(slides(s.store).map((n) => n.id)).toEqual([c, a, b]);
    s.editor.commands.run('artboard.reorder', { ids: [c, a], index: 1 });
    expect(slides(s.store).map((n) => n.id)).toEqual([b, c, a]);
    s.editor.commands.run('artboard.reorder', { ids: [b], index: 3, copy: true });
    const order = slides(s.store).map((n) => n.id);
    expect(order).toHaveLength(4);
    expect(order.slice(0, 3)).toEqual([b, c, a]);
  });

  it('隐藏幻灯片：演示时跳过，编辑时还在；文件校验', () => {
    const s = scene(ck, []);
    const b = addBoard(s, 1200);
    s.editor.commands.run('artboard.toggleSkip', [b]);
    expect((s.store.get(b) as ArtboardNode).deck!.skip).toBe(true);
    expect(playableSlides(s.editor).map((n) => n.id)).toEqual([s.board]);
    expect(slides(s.store)).toHaveLength(2);
    s.editor.commands.run('artboard.toggleSkip', [b]);
    expect((s.store.get(b) as ArtboardNode).deck!.skip).toBeUndefined();

    const data = s.store.toJSON() as unknown as { nodes: Record<string, { deck: Record<string, unknown> }> };
    data.nodes[b]!.deck.skip = 'yes';
    expect(() => validateDocument(data)).toThrow();
  });

  it('分节：从某一页开始新的一节、改名、去掉；复制那一页不再开一节；文件校验', () => {
    const s = scene(ck, []);
    const b = addBoard(s, 1200);
    const c = addBoard(s, 2400);
    expect(slideSections(slides(s.store))).toEqual([]);
    s.editor.commands.run('slide.setSection', { slideId: b, name: '  第二部分  ' });
    const sections = slideSections(slides(s.store));
    expect(sections.map((x) => [x.name, x.slides.map((n) => n.id)])).toEqual([
      [null, [s.board]],
      ['第二部分', [b, c]],
    ]);
    // 复制节的开头那一页：副本接在这一节里
    s.editor.commands.run('artboard.duplicate', b);
    expect(slideSections(slides(s.store)).map((x) => x.slides.length)).toEqual([1, 3]);
    s.store.undo();
    s.editor.commands.run('slide.setSection', { slideId: b, name: null });
    expect(slideSections(slides(s.store))).toEqual([]);
    s.store.undo();
    expect((s.store.get(b) as ArtboardNode).deck!.section).toBe('第二部分');

    const data = s.store.toJSON() as unknown as { nodes: Record<string, { deck: Record<string, unknown> }> };
    data.nodes[b]!.deck.section = 'x'.repeat(101);
    expect(() => validateDocument(data)).toThrow();
  });

  it('几页一起设切换效果，一步撤销', () => {
    const s = scene(ck, []);
    const b = addBoard(s, 1200);
    s.editor.commands.run('slide.setTransition', {
      slideIds: [s.board, b],
      transition: { effect: 'fade', duration: 400 },
    });
    expect([s.board, b].map((id) => (s.store.get(id) as ArtboardNode).deck!.transition?.effect)).toEqual([
      'fade',
      'fade',
    ]);
    s.store.undo();
    expect([s.board, b].map((id) => (s.store.get(id) as ArtboardNode).deck!.transition)).toEqual([
      undefined,
      undefined,
    ]);
  });
});

describe('在画布上选中蒙版', () => {
  /** 一个大方块被一个小方块蒙住（小方块在上面当蒙版） */
  function masked() {
    const s = scene(ck, [
      [100, 100, 300, 200],
      [200, 150, 100, 100],
    ]);
    s.editor.select([...s.rects]);
    s.editor.commands.run('mask.create');
    const group = s.editor.selection[0]!;
    return { s, group, content: s.rects[0]!, mask: s.rects[1]! };
  }

  it('进入蒙版组后点在蒙版的轮廓线上选中蒙版，拖它挪的是蒙版；点里面还是内容', () => {
    const { s, content, mask } = masked();
    const select = s.editor.tool;
    const click = (x: number, y: number) => {
      select.onPointerDown!(pointer({ x, y }), s.editor);
      select.onPointerUp!(pointer({ x, y }, { down: false }), s.editor);
    };
    // 先选中内容（进入蒙版组）
    s.editor.select([content]);
    expect(s.editor.ghostTarget()).toEqual({ kind: 'masked', id: content });
    // 蒙版的左边在 x = 200：点在线上（差 3 像素）选中蒙版
    click(203, 200);
    expect(s.editor.selection).toEqual([mask]);
    // 选中的是蒙版本身时不用半透明画
    expect(s.editor.ghostTarget()).toBeNull();
    select.onPointerDown!(pointer({ x: 203, y: 200 }), s.editor);
    select.onPointerMove!(pointer({ x: 213, y: 200 }), s.editor);
    select.onPointerMove!(pointer({ x: 253, y: 200 }), s.editor);
    select.onPointerUp!(pointer({ x: 253, y: 200 }, { down: false }), s.editor);
    expect(s.store.get(mask)!.transform[4]).toBe(250);
    expect(s.store.get(content)!.transform[4]).toBe(100);
    // 点在蒙版里面的空处：选中内容
    click(270, 210);
    expect(s.editor.selection).toEqual([content]);
  });

  it('没进入蒙版组时点轮廓线选中的是整个蒙版组', () => {
    const { s, group } = masked();
    s.editor.clearSelection();
    s.editor.tool.onPointerDown!(pointer({ x: 203, y: 200 }), s.editor);
    s.editor.tool.onPointerUp!(pointer({ x: 203, y: 200 }, { down: false }), s.editor);
    expect(s.editor.selection).toEqual([group]);
  });
});

describe('画布模式下重新排列画板', () => {
  it('只在画布视图且至少有两个未锁定画板时可用', () => {
    const s = scene(ck, []);
    // 只有 1 个画板：画布视图下缺第 2 个画板
    expect(s.editor.commands.canRun('artboard.arrange')).toBe(false);
    expect(s.editor.commands.reason('artboard.arrange')).toBe('needTwoArtboards');

    const b = addBoard(s, 1200);
    s.store.transact('lock', (tx) => tx.update(b, { locked: true }));
    expect(s.editor.commands.canRun('artboard.arrange')).toBe(false);
    expect(s.editor.commands.reason('artboard.arrange')).toBe('needTwoArtboards');

    s.store.transact('unlock', (tx) => tx.update(b, { locked: false }));
    expect(s.editor.commands.canRun('artboard.arrange')).toBe(true);

    // 切到幻灯片视图后，即使有多个画板也不可用
    s.editor.setViewMode('slides');
    expect(s.editor.commands.canRun('artboard.arrange')).toBe(false);
    expect(s.editor.commands.reason('artboard.arrange')).toBe('canvasOnly');
  });

  it('按默认顺序、位置、名称排列，并只重排未锁定或指定画板', () => {
    const s = scene(ck, [[10, 20, 100, 100]]);
    s.editor.setViewMode('canvas');
    const rectId = s.rects[0]!;
    const a = s.board;
    const b = addBoard(s, 2000);
    const c = addBoard(s, 500);
    const d = addBoard(s, 1500);
    // 给四块画板设名字和散乱坐标
    s.store.transact('setup', (tx) => {
      tx.update(a, { name: 'Board 10', transform: translation(800, 500) });
      tx.update(b, { name: 'Board 2', transform: translation(100, 400) });
      tx.update(c, { name: 'Board 1', transform: translation(400, 50) });
      tx.update(d, { name: 'Locked', locked: true, transform: translation(3000, 3000) });
    });
    s.store.sealHistory();

    // 1. 按默认顺序（幻灯片播放顺序：a, b, c），按行网格 2 列，跳过锁定的 d
    s.editor.commands.run('artboard.arrange', { layout: 'gridRow', perLine: 2, spacingX: 50, spacingY: 60 });
    // 起点取未锁定三块画板的外框左上角 (100, 50)
    expect([a, b, c].map((id) => [s.store.get(id)!.transform[4], s.store.get(id)!.transform[5]])).toEqual([
      [100, 50],
      [1150, 50],
      [100, 710],
    ]);
    // 画板里的矩形跟随画板在画布上移动，一步撤销能全部复原
    expect(world(s, rectId)).toEqual({ x: 110, y: 70, w: 100, h: 100 });
    expect(s.store.get(d)!.transform[4]).toBe(3000);

    s.store.undo();
    expect([s.store.get(a)!.transform[4], s.store.get(a)!.transform[5]]).toEqual([800, 500]);
    expect(world(s, rectId)).toEqual({ x: 810, y: 520, w: 100, h: 100 });

    // 2. 按名称自然排序：Board 1 -> Board 2 -> Board 10
    s.editor.commands.run('artboard.arrange', { layout: 'row', order: 'name', spacingX: 100, spacingY: 0 });
    expect([c, b, a].map((id) => [s.store.get(id)!.transform[4], s.store.get(id)!.transform[5]])).toEqual([
      [100, 50],
      [1200, 50],
      [2300, 50],
    ]);

    // 3. 只排指定的两块，并测试按当前位置排序
    s.store.transact('move b c', (tx) => {
      tx.update(a, { transform: translation(0, 0) });
      tx.update(b, { transform: translation(500, 200) });
      tx.update(c, { transform: translation(200, 200) });
    });
    s.editor.commands.run('artboard.arrange', {
      ids: [b, c],
      layout: 'column',
      order: 'position',
      spacingX: 0,
      spacingY: 40,
    });
    // a 没在 ids 里保持原地；c 在左、b 在右，所以竖排时 c 在前、b 在后
    expect([s.store.get(a)!.transform[4], s.store.get(a)!.transform[5]]).toEqual([0, 0]);
    expect([c, b].map((id) => [s.store.get(id)!.transform[4], s.store.get(id)!.transform[5]])).toEqual([
      [200, 200],
      [200, 840],
    ]);
  });

  it('预览使用合并键且可整体放弃回退', () => {
    const s = scene(ck, []);
    s.editor.setViewMode('canvas');
    const b = addBoard(s, 1500);
    s.store.sealHistory();
    const key = s.editor.newMergeKey('arrange artboards preview');

    s.editor.commands.run('artboard.arrange', {
      layout: 'column',
      spacingX: 80,
      spacingY: 100,
      preview: key,
    });
    expect([s.store.get(b)!.transform[4], s.store.get(b)!.transform[5]]).toEqual([0, 700]);

    s.editor.store.abandon(key);
    expect([s.store.get(b)!.transform[4], s.store.get(b)!.transform[5]]).toEqual([1500, 0]);
  });
});
