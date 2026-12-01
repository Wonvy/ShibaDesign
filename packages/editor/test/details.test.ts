import { beforeAll, describe, expect, it } from 'vitest';
import { createNode, rgba, solid, translation, type PathNode, type TextNode } from '@shiba/core';
import { ensureTextFonts, type CanvasKit } from '@shiba/renderer';
import { captureOriginals, resizeLocal, textBoxOf } from '../src';
import { addInterFont, canvasKit, pointer, scene } from './helpers';

let ck: CanvasKit;
beforeAll(async () => {
  ck = await canvasKit();
});

const key = (name: string) => ({ key: name }) as KeyboardEvent;

describe('钢笔的修饰键', () => {
  it('按住 Shift 新锚点相对上一个锁定 45°；按住 Alt 拖控制柄只动出去的那根；按住空格挪动正在放的锚点', () => {
    const s = scene(ck, []);
    s.editor.setTool('pen');
    const pen = s.editor.tool;
    // 第一个锚点 (100,100)
    pen.onPointerDown!(pointer({ x: 100, y: 100 }, { mod: true }), s.editor);
    pen.onPointerUp!(pointer({ x: 100, y: 100 }, { down: false }), s.editor);
    // 第二个：按住 Shift 点在 (300, 120)，锁定成水平
    pen.onPointerDown!(pointer({ x: 300, y: 120 }, { shift: true, mod: true }), s.editor);
    // 拖出控制柄到 (350, 100)，再按住 Alt 拖到 (350, 60)：进来的那根留在 (250, 100)
    pen.onPointerMove!(pointer({ x: 350, y: 100 }), s.editor);
    pen.onPointerMove!(pointer({ x: 350, y: 60 }, { alt: true }), s.editor);
    // 按住空格挪 (10, 10)：锚点连同两根控制柄一起挪
    pen.onPointerMove!(pointer({ x: 360, y: 70 }, { space: true }), s.editor);
    pen.onPointerUp!(pointer({ x: 360, y: 70 }, { down: false }), s.editor);
    pen.onKeyDown!(key('Enter'), s.editor);
    const path = s.store.get(s.editor.selection[0]!) as PathNode;
    const [x0, y0] = [path.transform[4], path.transform[5]];
    const a = path.subpaths[0]!.anchors[1]!;
    expect([a.x + x0, a.y + y0]).toEqual([310, 110]);
    expect([a.inX + x0, a.inY + y0]).toEqual([260, 110]);
    expect([a.outX + x0, a.outY + y0]).toEqual([360, 70]);
  });
});

describe('选择的细节', () => {
  it('在组里双击空白处退回上一层，选中这个组', () => {
    const s = scene(ck, [
      [100, 100, 50, 50],
      [200, 100, 50, 50],
    ]);
    s.editor.select([...s.rects]);
    s.editor.commands.run('group.create');
    const group = s.editor.selection[0]!;
    s.editor.select([s.rects[0]!]);
    const select = s.editor.tools.get('select')!;
    // 第一下点在空白处（选区被清掉），紧接着双击
    select.onPointerDown!(pointer({ x: 600, y: 400 }), s.editor);
    select.onPointerUp!(pointer({ x: 600, y: 400 }, { down: false }), s.editor);
    select.onDoubleClick!(pointer({ x: 600, y: 400 }), s.editor);
    expect(s.editor.selection).toEqual([group]);
  });

  it('CAD 方向框选：左上往右下完全框住才选，右下往左上经过即选；开启强制完全框选后始终全包才选', () => {
    const s = scene(ck, [
      [100, 100, 50, 50],
      [200, 100, 50, 50],
    ]);
    const select = s.editor.tools.get('select')!;
    const dragMarquee = (x1: number, y1: number, x2: number, y2: number) => {
      select.onPointerDown!(pointer({ x: x1, y: y1 }), s.editor);
      select.onPointerMove!(pointer({ x: (x1 + x2) / 2, y: (y1 + y2) / 2 }), s.editor);
      select.onPointerMove!(pointer({ x: x2, y: y2 }), s.editor);
      select.onPointerUp!(pointer({ x: x2, y: y2 }, { down: false }), s.editor);
    };
    // 左上 -> 右下：只完整框住了 rects[0]，rects[1] 仅压到左半边不算选中
    dragMarquee(90, 90, 220, 160);
    expect(s.editor.selection).toEqual([s.rects[0]]);
    // 右下 -> 左上：经过即选，两个都选中
    s.editor.select([]);
    dragMarquee(220, 160, 90, 90);
    expect(s.editor.selection).toEqual([s.rects[0], s.rects[1]]);
    // 开启偏好 marqueeContain 后，哪怕右下 -> 左上也必须完全框住
    s.editor.select([]);
    s.editor.setView({ marqueeContain: true });
    dragMarquee(220, 160, 90, 90);
    expect(s.editor.selection).toEqual([s.rects[0]]);
  });
});

describe('多选时按各自的值改', () => {
  it('两个字号不一样的文本：按各自的字号加；其中一个有一段大字时那一段也加；一步撤销', () => {
    const s = scene(ck, []);
    const make = (seq: number, size: number, spans?: TextNode['spans']): TextNode =>
      s.store.transact('text', (tx) =>
        tx.create(
          createNode('text', {
            parent: s.board,
            index: s.store.indexOnTop(s.board),
            seq,
            transform: translation(100, 100 * seq),
            text: 'Hello',
            style: {
              fontFamily: { latin: 'Inter', cjk: 'Noto Sans SC' },
              fontSize: size,
              fontWeight: 400,
              lineHeight: 1.4,
              letterSpacing: 0,
            },
            align: 'left',
            sizing: 'auto',
            fill: solid(rgba(0, 0, 0)),
            spans,
          }),
        ),
      ) as TextNode;
    const a = make(1, 20);
    const b = make(2, 36, [{ start: 0, end: 2, style: { fontSize: 48 } }]);
    s.store.sealHistory();
    s.editor.select([a.id, b.id]);
    s.editor.commands.run('text.style', { map: { key: 'fontSize', next: (v: number) => v + 4 } });
    const text = (id: string) => s.store.get(id) as TextNode;
    expect(text(a.id).style.fontSize).toBe(24);
    expect(text(b.id).style.fontSize).toBe(40);
    expect(text(b.id).spans).toEqual([{ start: 0, end: 2, style: { fontSize: 52 } }]);
    s.editor.commands.run('text.style', { map: { key: 'letterSpacing', next: (v: number) => v - 1 } });
    expect(text(a.id).style.letterSpacing).toBe(-1);
    expect(text(b.id).style.letterSpacing).toBe(-1);
    s.store.undo();
    s.store.undo();
    expect(text(a.id).style.fontSize).toBe(20);
    expect(text(b.id).style.fontSize).toBe(36);
    expect(text(b.id).spans).toEqual([{ start: 0, end: 2, style: { fontSize: 48 } }]);
  });
});

describe('复制调整、粘贴调整', () => {
  it('从一张图复制调色、曲线、滤镜，粘到别的图上；图片和缩放不动，一步撤销；可以指定对象', () => {
    const s = scene(ck, [
      [0, 0, 100, 100],
      [200, 0, 100, 100],
      [400, 0, 100, 100],
    ]);
    const [a, b, c] = s.rects as [string, string, string];
    s.store.transact('fills', (tx) => {
      tx.update(a, {
        fill: {
          type: 'image',
          assetId: 'one',
          fit: 'cover',
          adjust: { brightness: 30, contrast: 0, saturation: -20, temperature: 0, tint: 0, hue: 0, blur: 0 },
          filter: { preset: 'mono', amount: 70 },
        },
      });
      tx.update(b, { fill: { type: 'image', assetId: 'two', fit: 'contain', zoom: 2, curves: { rgb: [] } } });
      tx.update(c, { fill: { type: 'image', assetId: 'three', fit: 'cover' } });
    });
    s.store.sealHistory();
    const fill = (id: string) => (s.store.get(id) as unknown as { fill: Record<string, unknown> }).fill;

    s.editor.select([a]);
    expect(s.editor.commands.canRun('image.pasteAdjustments')).toBe(false);
    s.editor.commands.run('image.copyAdjustments');
    s.editor.select([b]);
    s.editor.commands.run('image.pasteAdjustments');
    expect(fill(b)).toEqual({
      type: 'image',
      assetId: 'two',
      fit: 'contain',
      zoom: 2,
      adjust: fill(a).adjust,
      filter: { preset: 'mono', amount: 70 },
    });
    // 指定对象（浮动面板钉住的那张图）：不看选区
    s.editor.commands.run('image.pasteAdjustments', { ids: [c] });
    expect(fill(c).filter).toEqual({ preset: 'mono', amount: 70 });
    s.store.undo();
    s.store.undo();
    expect(fill(b)).toEqual({ type: 'image', assetId: 'two', fit: 'contain', zoom: 2, curves: { rgb: [] } });
    expect(fill(c)).toEqual({ type: 'image', assetId: 'three', fit: 'cover' });
  });
});

describe('阴影颜色链接颜色样式的命令', () => {
  it('套用到第几个效果、按样式选中、断开', () => {
    const s = scene(ck, [[0, 0, 100, 100]]);
    const rect = s.rects[0]!;
    const shadow = { type: 'dropShadow' as const, color: rgba(0, 0, 0, 0.25), x: 0, y: 4, blur: 8, spread: 0 };
    s.store.transact('fx', (tx) => tx.update(rect, { effects: [{ type: 'layerBlur', radius: 2 }, shadow] }));
    s.editor.commands.run('style.color.add', { id: 'brand', name: 'Brand', color: rgba(0.2, 0.4, 0.9) });
    s.editor.select([rect]);
    // 第 0 个是模糊，套不上
    s.editor.commands.run('style.color.apply', { id: 'brand', target: { effect: 0 } });
    const effects = () => (s.store.get(rect) as unknown as { effects: Record<string, unknown>[] }).effects;
    expect(effects()[0]).toEqual({ type: 'layerBlur', radius: 2 });
    s.editor.commands.run('style.color.apply', { id: 'brand', target: { effect: 1 } });
    expect(effects()[1]).toMatchObject({ color: rgba(0.2, 0.4, 0.9), colorStyle: 'brand', y: 4 });
    s.editor.select([]);
    s.editor.commands.run('select.byStyle', 'brand');
    expect(s.editor.selection).toEqual([rect]);
    s.editor.commands.run('style.color.detach', { target: { effect: 1 } });
    expect(effects()[1]!.colorStyle).toBeUndefined();
    expect(effects()[1]!.color).toEqual(rgba(0.2, 0.4, 0.9));
  });
});

describe('竖排', () => {
  async function textScene(patch: Partial<TextNode> = {}) {
    const s = scene(ck, []);
    addInterFont(s.editor);
    const node = s.store.transact('t', (tx) =>
      tx.create(
        createNode('text', {
          parent: s.store.root.id,
          index: s.store.indexOnTop(s.store.root.id),
          seq: 1,
          transform: translation(100, 100),
          text: 'Hello world',
          style: {
            fontFamily: { latin: 'Inter', cjk: 'Inter' },
            fontSize: 20,
            fontWeight: 400,
            lineHeight: 1.5,
            letterSpacing: 0,
          },
          align: 'left',
          sizing: 'auto',
          fill: solid(rgba(0, 0, 0)),
          ...patch,
        }),
      ),
    ) as TextNode;
    await ensureTextFonts(s.editor.fonts, node);
    s.editor.select([node.id]);
    return { s, id: node.id };
  }

  it('横排、竖排互换：文本框的左上角不动，竖排时一段是一列；撤销回到原样', async () => {
    const { s, id } = await textScene();
    const before = s.store.get(id) as TextNode;
    const box = s.editor.geometry.worldBounds(before);
    s.editor.commands.run('text.vertical');
    const node = s.store.get(id) as TextNode;
    expect(node.vertical).toBe(true);
    const after = s.editor.geometry.worldBounds(node);
    expect(after.x).toBeCloseTo(box.x, 3);
    expect(after.y).toBeCloseTo(box.y, 3);
    // 一列宽 30（20 号字、1.5 倍行高），一列的长度就是原来那一行的长度
    expect(after.w).toBeCloseTo(30, 0);
    expect(after.h).toBeCloseTo(s.editor.textLayouts.get(before).width, 0);
    s.editor.commands.run('text.vertical');
    expect(s.store.get(id)).toMatchObject({ transform: before.transform });
    expect((s.store.get(id) as TextNode).vertical).toBeUndefined();
    s.store.undo();
    s.store.undo();
    expect(s.store.get(id)).toBe(before);
  });

  it('固定宽度的文本换成竖排：折行的宽度变成一列的长度；上下拉文本框改一列的长度，宽度跟着列数变', async () => {
    const { s, id } = await textScene({ sizing: 'fixed', size: [60, 0], text: 'one two three four' });
    s.editor.commands.run('text.vertical', true);
    let node = s.store.get(id) as TextNode;
    expect(node.size).toEqual([0, 60]);
    expect(s.editor.textLayouts.get(node).height).toBe(60);
    const columns = s.editor.textLayouts.get(node).width;
    const local = s.editor.geometry.localBounds(node);
    s.store.transact('resize', (tx) =>
      resizeLocal(tx, s.store, captureOriginals(s.store, [id], textBoxOf(s.editor.textLayouts)), id, local, {
        ...local,
        w: local.w + 50,
        h: 200,
      }),
    );
    node = s.store.get(id) as TextNode;
    // 横向拖不动，竖向是一列的长度；列长了，列数变少
    expect(node.size[1]).toBeCloseTo(200, 3);
    expect(node.transform).toEqual(translation(100 + columns, 100));
    expect(s.editor.textLayouts.get(node).width).toBeLessThan(columns);
  });
});
