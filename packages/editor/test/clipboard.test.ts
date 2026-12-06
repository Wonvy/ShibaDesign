import { beforeAll, describe, expect, it } from 'vitest';
import {
  createNode,
  isComponent,
  isInstance,
  rgba,
  slides,
  solid,
  translation,
  worldTransform,
  type ArtboardNode,
  type Asset,
  type ColorStyleDef,
  type DocumentData,
  type NodeId,
  type SceneNode,
} from '@shiba/core';
import type { CanvasKit } from '@shiba/renderer';
import {
  FragmentError,
  PASTE_OFFSET,
  copyFragment,
  documentFragment,
  fragmentFromHtml,
  fragmentToHtml,
  insertFragment,
  pasteFragment,
  pastePlainText,
  validateFragment,
  type ClipboardFragment,
} from '../src';
import { canvasKit, scene } from './helpers';

let ck: CanvasKit;
beforeAll(async () => {
  ck = await canvasKit();
});

/** 一张 1 × 1 的 PNG */
const PNG = Uint8Array.from(
  atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='),
  (c) => c.charCodeAt(0),
);

const offsetOf = (node: SceneNode | undefined): [number, number] => [node!.transform[4], node!.transform[5]];

function addBoard(s: ReturnType<typeof scene>, x: number, size: readonly [number, number]): NodeId {
  const deck = slides(s.store);
  return s.store.transact('board', (tx) =>
    tx.create(
      createNode('artboard', {
        parent: s.store.root.id,
        index: s.store.indexOnTop(s.store.root.id),
        seq: 2,
        transform: translation(x, 0),
        size,
        fill: solid(rgba(1, 1, 1)),
        deck: { order: `${deck.at(-1)!.deck!.order}V`, notes: '' },
      }),
    ),
  ).id;
}

describe('复制粘贴：放在哪里', () => {
  it('粘回原来的画板：原件还在原处时往右下错开，连续粘贴越错越远，id 和血缘都是新的', () => {
    const s = scene(ck, [[100, 100, 50, 50]]);
    s.editor.select([s.rects[0]!]);
    const fragment = copyFragment(s.editor)!;
    const [first] = insertFragment(s.editor, fragment, { kind: 'auto' });
    const [second] = insertFragment(s.editor, fragment, { kind: 'auto' });
    expect(offsetOf(s.store.get(first!))).toEqual([100 + PASTE_OFFSET, 100 + PASTE_OFFSET]);
    expect(offsetOf(s.store.get(second!))).toEqual([100 + PASTE_OFFSET * 2, 100 + PASTE_OFFSET * 2]);
    expect(first).not.toBe(s.rects[0]);
    expect(s.store.get(first!)!.lineageId).not.toBe(s.store.get(s.rects[0]!)!.lineageId);
    expect(s.store.get(first!)!.parent).toBe(s.board);
    expect(s.editor.selection).toEqual([second]);
  });

  it('剪切后再粘贴：原件不在了，放回原处', () => {
    const s = scene(ck, [[100, 100, 50, 50]]);
    s.editor.select([s.rects[0]!]);
    const fragment = copyFragment(s.editor)!;
    s.editor.commands.run('edit.delete');
    const [pasted] = insertFragment(s.editor, fragment, { kind: 'auto' });
    expect(offsetOf(s.store.get(pasted!))).toEqual([100, 100]);
  });

  it('粘到一样大的另一页：保持在页面里的相对位置', () => {
    const s = scene(ck, [[300, 200, 50, 50]]);
    const other = addBoard(s, 1200, [1000, 600]);
    s.editor.select([s.rects[0]!]);
    const fragment = copyFragment(s.editor)!;
    s.editor.select([other]);
    const [pasted] = insertFragment(s.editor, fragment, { kind: 'auto' });
    expect(s.store.get(pasted!)!.parent).toBe(other);
    expect(offsetOf(s.store.get(pasted!))).toEqual([300, 200]);
  });

  it('粘到放不下的小画板：居中', () => {
    const s = scene(ck, [[800, 500, 100, 50]]);
    const small = addBoard(s, 1200, [400, 300]);
    s.editor.select([s.rects[0]!]);
    const fragment = copyFragment(s.editor)!;
    s.editor.select([small]);
    const [pasted] = insertFragment(s.editor, fragment, { kind: 'auto' });
    expect(offsetOf(s.store.get(pasted!))).toEqual([150, 125]);
  });

  it('原位粘贴保持世界坐标；粘贴到这里让中心落在那一点', () => {
    const s = scene(ck, [[100, 100, 50, 50]]);
    const other = addBoard(s, 1200, [400, 300]);
    s.editor.select([s.rects[0]!]);
    const fragment = copyFragment(s.editor)!;
    s.editor.select([other]);
    const [inPlace] = insertFragment(s.editor, fragment, { kind: 'inPlace' });
    expect(worldTransform(s.store, inPlace!).slice(4)).toEqual([100, 100]);
    const [here] = insertFragment(s.editor, fragment, { kind: 'at', point: { x: 500, y: 300 } });
    expect(worldTransform(s.store, here!).slice(4)).toEqual([475, 275]);
  });

  it('选中了对象时粘贴在它上面，层序紧挨着它', () => {
    const s = scene(ck, [
      [100, 100, 50, 50],
      [300, 100, 50, 50],
      [500, 100, 50, 50],
    ]);
    s.editor.select([s.rects[0]!]);
    const fragment = copyFragment(s.editor)!;
    const [pasted] = insertFragment(s.editor, fragment, { kind: 'auto' });
    const order = s.store.children(s.board).map((n) => n.id);
    expect(order.indexOf(pasted!)).toBe(1);
  });

  it('几个对象一起复制：保持彼此的位置和层序', () => {
    const s = scene(ck, [
      [100, 100, 50, 50],
      [300, 200, 50, 50],
    ]);
    s.editor.select([s.rects[1]!, s.rects[0]!]);
    const fragment = copyFragment(s.editor)!;
    expect(fragment.roots).toEqual([s.rects[0], s.rects[1]]);
    const pasted = insertFragment(s.editor, fragment, { kind: 'auto' });
    expect(pasted.map((id) => offsetOf(s.store.get(id)))).toEqual([
      [116, 116],
      [316, 216],
    ]);
  });
});

describe('复制粘贴：组件、样式、资源', () => {
  it('同一份文档里粘贴主组件，得到它的实例', () => {
    const s = scene(ck, [[100, 100, 50, 50]]);
    s.editor.select([s.rects[0]!]);
    s.editor.commands.run('component.create');
    const main = s.editor.selection[0]!;
    expect(isComponent(s.store.get(main))).toBe(true);
    const fragment = copyFragment(s.editor)!;
    const [pasted] = insertFragment(s.editor, fragment, { kind: 'auto' });
    const node = s.store.get(pasted!);
    expect(isInstance(node) && node.instanceOf).toBe(main);
    expect(s.store.children(pasted!)).toHaveLength(1);
  });

  it('粘贴到别的文档：实例的主组件不在时分离；主组件和实例一起复制时实例跟着新的主组件', () => {
    const a = scene(ck, [[100, 100, 50, 50]]);
    a.editor.select([a.rects[0]!]);
    a.editor.commands.run('component.create');
    const main = a.editor.selection[0]!;
    a.editor.commands.run('component.place', { componentId: main, at: { x: 500, y: 300 } });
    const instance = a.editor.selection[0]!;

    const b = scene(ck, []);
    a.editor.select([instance]);
    const [alone] = insertFragment(b.editor, copyFragment(a.editor)!, { kind: 'auto' });
    expect(isInstance(b.store.get(alone!))).toBe(false);
    expect(b.store.children(alone!).every((n) => n.source === undefined)).toBe(true);

    a.editor.select([main, instance]);
    const pasted = insertFragment(b.editor, copyFragment(a.editor)!, { kind: 'auto' });
    const [newMain, newInstance] = pasted.map((id) => b.store.get(id));
    expect(isComponent(newMain)).toBe(true);
    expect(isInstance(newInstance) && newInstance.instanceOf).toBe(newMain!.id);
    const copy = b.store.children(newInstance!.id)[0]!;
    expect(copy.source).toBe(b.store.children(newMain!.id)[0]!.id);
  });

  it('单独复制实例里的对象：粘出来是普通对象', () => {
    const s = scene(ck, [[100, 100, 50, 50]]);
    s.editor.select([s.rects[0]!]);
    s.editor.commands.run('component.create');
    const main = s.editor.selection[0]!;
    s.editor.commands.run('component.place', { componentId: main, at: { x: 500, y: 300 } });
    const copy = s.store.children(s.editor.selection[0]!)[0]!;
    s.editor.select([copy.id]);
    const [pasted] = insertFragment(s.editor, copyFragment(s.editor)!, { kind: 'auto' });
    expect(s.store.get(pasted!)!.source).toBeUndefined();
    // 实例里不能加东西：粘到实例外面
    expect(s.store.get(pasted!)!.parent).toBe(s.board);
  });

  it('别的文档里没有链接的颜色样式：断开链接，颜色留着', () => {
    const a = scene(ck, [[100, 100, 50, 50]]);
    const style: ColorStyleDef = { id: 'brand', name: 'Brand', color: rgba(0, 0.5, 1) };
    a.store.transact('style', (tx) => {
      tx.update(a.store.root.id, { colorStyles: [style] });
      tx.update(a.rects[0]!, { fill: { type: 'solid', color: style.color, colorStyle: 'brand' } });
    });
    a.editor.select([a.rects[0]!]);
    const fragment = copyFragment(a.editor)!;
    const [same] = insertFragment(a.editor, fragment, { kind: 'auto' });
    expect((s(a.store.get(same!)).fill as { colorStyle?: string }).colorStyle).toBe('brand');
    const b = scene(ck, []);
    const [other] = insertFragment(b.editor, fragment, { kind: 'auto' });
    const fill = s(b.store.get(other!)).fill as { colorStyle?: string; color: unknown };
    expect(fill.colorStyle).toBeUndefined();
    expect(fill.color).toEqual(style.color);
  });

  it('图片跟着带到别的文档；太大没带的计数', async () => {
    const a = scene(ck, [[100, 100, 50, 50]]);
    const meta = (await a.editor.importImage(PNG, { mime: 'image/png' }))!;
    a.store.transact('fill', (tx) =>
      tx.update(a.rects[0]!, { fill: { type: 'image', assetId: meta.id, fit: 'fill', adjustments: {} } as never }),
    );
    a.editor.select([a.rects[0]!]);
    const fragment = copyFragment(a.editor)!;
    expect(fragment.assets[0]!.data).toBeTypeOf('string');
    const b = scene(ck, []);
    const result = await pasteFragment(b.editor, fragment);
    expect(result.missingAssets).toBe(0);
    expect(b.editor.assets.has(meta.id)).toBe(true);

    const stripped: ClipboardFragment = { ...fragment, assets: [{ meta: fragment.assets[0]!.meta }] };
    const c = scene(ck, []);
    expect((await pasteFragment(c.editor, stripped)).missingAssets).toBe(1);
  });
});

function s(node: SceneNode | undefined): Record<string, unknown> {
  return node as unknown as Record<string, unknown>;
}

describe('复制粘贴：幻灯片', () => {
  it('复制画板：新的一页排在当前页后面，放在已有画板右边，动画指向新的对象', () => {
    const st = scene(ck, [[100, 100, 50, 50]]);
    addBoard(st, 1200, [1000, 600]);
    st.editor.setActiveArtboard(st.board);
    st.editor.select([st.rects[0]!]);
    st.editor.commands.run('animation.add', { effect: 'entrance.fade' });
    st.editor.select([st.board]);
    const fragment = copyFragment(st.editor)!;
    const [board] = insertFragment(st.editor, fragment, { kind: 'auto' });
    const pasted = st.store.get(board!) as ArtboardNode;
    expect(slides(st.store).map((n) => n.id)).toEqual([st.board, board, expect.any(String)]);
    expect(pasted.transform[4]).toBe(1200 + 1000 + 80);
    const child = st.store.children(board!)[0]!;
    expect(pasted.deck!.animations!.map((a) => a.target)).toEqual([child.id]);
  });
});

describe('剪贴板数据', () => {
  it('写成 HTML 再读回来是一样的', () => {
    const st = scene(ck, [[100, 100, 50, 50]]);
    st.editor.select([st.rects[0]!]);
    const fragment = copyFragment(st.editor)!;
    const html = fragmentToHtml(fragment, '矩形 <1>');
    expect(html).toContain('矩形 &lt;1&gt;');
    expect(fragmentFromHtml(html)).toEqual(fragment);
    expect(fragmentFromHtml('<b>别的软件</b>')).toBeNull();
  });

  it('坏数据被拒绝：成环、画板不在最外层、不认识的资源类型', () => {
    const st = scene(ck, [[100, 100, 50, 50]]);
    st.editor.select([st.rects[0]!]);
    const good = copyFragment(st.editor)!;
    const rect = good.nodes[0]!;
    const cyclic = { ...good, nodes: [{ ...rect, parent: rect.id }] };
    expect(() => validateFragment(cyclic)).toThrow(FragmentError);
    const board = createNode('artboard', { parent: rect.id, index: 'a0', seq: 1, fill: null, deck: null });
    expect(() => validateFragment({ ...good, nodes: [rect, board] })).toThrow(FragmentError);
    const asset = { meta: { id: 'a'.repeat(40), mime: 'text/html', width: 1, height: 1, size: 1 } };
    expect(() => validateFragment({ ...good, assets: [asset] })).toThrow(FragmentError);
    expect(() => fragmentFromHtml('<span data-shibadesign-fragment="bm90IGpzb24="></span>')).toThrow(FragmentError);
  });
});

describe('复制属性、纯文字、创建副本', () => {
  it('复制属性再粘贴：填充、描边、不透明度、圆角套过去，文本只收纯色', () => {
    const st = scene(ck, [
      [100, 100, 50, 50],
      [300, 100, 50, 50],
    ]);
    st.store.transact('style', (tx) =>
      tx.update(st.rects[0]!, {
        fill: solid(rgba(0, 1, 0)),
        stroke: { color: rgba(0, 0, 1), width: 3 },
        opacity: 0.5,
        cornerRadius: 8,
      }),
    );
    st.editor.select([st.rects[0]!]);
    st.editor.commands.run('edit.copyProperties');
    st.editor.select([st.rects[1]!]);
    st.editor.commands.run('edit.pasteProperties');
    const target = s(st.store.get(st.rects[1]!));
    expect(target.fill).toEqual(solid(rgba(0, 1, 0)));
    expect(target.stroke).toEqual({ color: rgba(0, 0, 1), width: 3 });
    expect(target.opacity).toBe(0.5);
    expect(target.cornerRadius).toBe(8);
    expect(st.editor.getState().notice?.id).toBe('pastedStyle');
  });

  it('拷贝/粘贴图层样式：渐变填充在形状与文本之间互通，并触发提示', () => {
    const st = scene(ck, [[100, 100, 120, 60]]);
    const gradient = {
      type: 'gradient' as const,
      kind: 'linear' as const,
      start: { x: 0, y: 0 },
      end: { x: 1, y: 0 },
      stops: [
        { offset: 0, color: rgba(1, 0, 0) },
        { offset: 1, color: rgba(0, 0, 1) },
      ],
    };
    const textId = st.store.transact('setup', (tx) => {
      tx.update(st.rects[0]!, { fill: gradient });
      return tx.create(
        createNode('text', {
          parent: st.board,
          index: st.store.indexOnTop(st.board),
          seq: 1,
          transform: translation(300, 100),
          size: [100, 40],
          text: 'Hello',
          style: {
            fontFamily: { latin: 'Inter', cjk: 'Noto Sans SC' },
            fontSize: 24,
            fontWeight: 400,
            lineHeight: 1.2,
            letterSpacing: 0,
          },
          align: 'left',
          sizing: 'auto',
          fill: solid(rgba(0, 0, 0)),
        }),
      );
    }).id;

    // 形状渐变 → 文本
    st.editor.select([st.rects[0]!]);
    st.editor.commands.run('edit.copyProperties');
    expect(st.editor.getState().notice?.id).toBe('copiedStyle');
    st.editor.select([textId]);
    st.editor.commands.run('edit.pasteProperties');
    const textNode = st.store.get(textId)!;
    expect(textNode.type === 'text' && textNode.fillGradient).toEqual(gradient);
    expect(st.editor.getState().notice?.id).toBe('pastedStyle');

    // 文本渐变 → 新矩形
    const rect2 = st.store.transact('rect2', (tx) =>
      tx.create(
        createNode('rect', {
          parent: st.board,
          index: st.store.indexOnTop(st.board),
          seq: 2,
          transform: translation(500, 100),
          size: [80, 80],
          cornerRadius: 0,
          fill: solid(rgba(0, 0, 0)),
          stroke: null,
        }),
      ),
    ).id;
    st.editor.select([textId]);
    st.editor.commands.run('edit.copyProperties');
    st.editor.select([rect2]);
    st.editor.commands.run('edit.pasteProperties');
    expect(s(st.store.get(rect2)).fill).toEqual(gradient);
  });

  it('拷贝/粘贴图层样式：涉及图片时不替换图片内容本身，图片之间只同步调色与滤镜', () => {
    const st = scene(ck, [
      [0, 0, 100, 100],
      [150, 0, 100, 100],
      [300, 0, 100, 100],
    ]);
    const adjustA = {
      brightness: 20,
      contrast: 10,
      saturation: -15,
      temperature: 0,
      tint: 0,
      hue: 0,
      blur: 0,
    };
    const imgA = {
      type: 'image' as const,
      assetId: 'photo-a',
      fit: 'cover' as const,
      zoom: 1.5,
      panX: 0.2,
      adjust: adjustA,
      filter: { preset: 'vivid', amount: 80 },
    };
    const imgB = {
      type: 'image' as const,
      assetId: 'photo-b',
      fit: 'contain' as const,
      zoom: 1.2,
      panY: -0.3,
    };
    st.store.transact('setup', (tx) => {
      tx.update(st.rects[0]!, {
        fill: imgA,
        stroke: { color: rgba(1, 0, 0), width: 4 },
        cornerRadius: 12,
        opacity: 0.8,
      });
      tx.update(st.rects[1]!, { fill: imgB });
      tx.update(st.rects[2]!, { fill: solid(rgba(0, 0.5, 1)) });
    });

    // 1. 图片 A → 图片 B：保留图 B 自己的 assetId/fit/zoom/pan，只同步调色、滤镜、描边、圆角、不透明度
    st.editor.select([st.rects[0]!]);
    st.editor.commands.run('edit.copyProperties');
    st.editor.select([st.rects[1]!]);
    st.editor.commands.run('edit.pasteProperties');
    const bAfter = s(st.store.get(st.rects[1]!));
    expect(bAfter.fill).toEqual({
      type: 'image',
      assetId: 'photo-b',
      fit: 'contain',
      zoom: 1.2,
      panY: -0.3,
      adjust: adjustA,
      filter: { preset: 'vivid', amount: 80 },
    });
    expect(bAfter.stroke).toEqual({ color: rgba(1, 0, 0), width: 4 });
    expect(bAfter.cornerRadius).toBe(12);
    expect(bAfter.opacity).toBe(0.8);

    // 2. 图片 A → 普通形状：不把图片塞进普通形状，保留原纯色填充，只贴圆角/描边/不透明度
    st.editor.select([st.rects[2]!]);
    st.editor.commands.run('edit.pasteProperties');
    const cAfter = s(st.store.get(st.rects[2]!));
    expect(cAfter.fill).toEqual(solid(rgba(0, 0.5, 1)));
    expect(cAfter.stroke).toEqual({ color: rgba(1, 0, 0), width: 4 });
    expect(cAfter.cornerRadius).toBe(12);

    // 3. 普通形状 → 图片 B：不把图片替换成纯色，图片内容保留，只贴圆角/描边
    st.store.transact('style-c', (tx) => tx.update(st.rects[2]!, { cornerRadius: 24, stroke: null }));
    st.editor.select([st.rects[2]!]);
    st.editor.commands.run('edit.copyProperties');
    st.editor.select([st.rects[1]!]);
    st.editor.commands.run('edit.pasteProperties');
    const bAfterShape = s(st.store.get(st.rects[1]!));
    expect(bAfterShape.fill).toMatchObject({ type: 'image', assetId: 'photo-b' });
    expect(bAfterShape.cornerRadius).toBe(24);
    expect(bAfterShape.stroke).toBeNull();
  });

  it('粘贴图层样式按 view.pasteStyle 选项过滤属性，支持关闭图片调色或只贴部分样式', () => {
    const st = scene(ck, [
      [0, 0, 100, 100],
      [150, 0, 100, 100],
    ]);
    const adjustA = {
      brightness: 30,
      contrast: 15,
      saturation: 10,
      temperature: 0,
      tint: 0,
      hue: 0,
      blur: 0,
    };
    st.store.transact('setup', (tx) => {
      tx.update(st.rects[0]!, {
        fill: { type: 'image', assetId: 'photo-a', fit: 'cover', adjust: adjustA },
        stroke: { color: rgba(0, 1, 0), width: 5 },
        cornerRadius: 16,
        opacity: 0.6,
      });
      tx.update(st.rects[1]!, {
        fill: { type: 'image', assetId: 'photo-b', fit: 'cover' },
        stroke: null,
        cornerRadius: 0,
        opacity: 1,
      });
    });

    // 只勾选圆角和描边，关闭不透明度与图片调色
    st.editor.setView({
      pasteStyle: {
        fill: false,
        stroke: true,
        opacity: false,
        corners: true,
        effects: false,
        text: false,
        imageAdjust: false,
      },
    });
    st.editor.select([st.rects[0]!]);
    st.editor.commands.run('edit.copyProperties');
    st.editor.select([st.rects[1]!]);
    st.editor.commands.run('edit.pasteProperties');

    const target = s(st.store.get(st.rects[1]!));
    expect(target.fill).toEqual({ type: 'image', assetId: 'photo-b', fit: 'cover' });
    expect(target.stroke).toEqual({ color: rgba(0, 1, 0), width: 5 });
    expect(target.cornerRadius).toBe(16);
    expect(target.opacity).toBe(1);
  });

  it('粘贴纯文字：建一个文本，长段落改成自动折行', () => {
    const st = scene(ck, []);
    st.editor.setActiveArtboard(st.board);
    const id = pastePlainText(st.editor, '第一行\r\n第二行')!;
    const node = st.store.get(id)!;
    expect(node.type === 'text' && node.text).toBe('第一行\n第二行');
    expect(node.type === 'text' && node.sizing).toBe('auto');
    expect(node.parent).toBe(st.board);
    const long = st.store.get(pastePlainText(st.editor, 'x'.repeat(200))!)!;
    expect(long.type === 'text' && long.sizing).toBe('fixed');
    expect(pastePlainText(st.editor, '   ')).toBeNull();
  });

  it('创建副本后挪一段再创建副本：按同样的偏移继续', () => {
    const st = scene(ck, [[100, 100, 50, 50]]);
    st.editor.select([st.rects[0]!]);
    st.editor.commands.run('edit.duplicate');
    const first = st.editor.selection[0]!;
    expect(offsetOf(st.store.get(first))).toEqual([116, 116]);
    st.store.transact('move', (tx) => tx.update(first, { transform: translation(200, 100) }));
    st.editor.commands.run('edit.duplicate');
    expect(offsetOf(st.store.get(st.editor.selection[0]!))).toEqual([300, 100]);
    st.editor.commands.run('edit.duplicate');
    expect(offsetOf(st.store.get(st.editor.selection[0]!))).toEqual([400, 100]);
    // 选区换了就恢复默认的错开
    st.editor.select([st.rects[0]!]);
    st.editor.commands.run('edit.duplicate');
    expect(offsetOf(st.store.get(st.editor.selection[0]!))).toEqual([116, 116]);
  });
});

describe('把另一份文档的内容放进来（插入 SVG）', () => {
  it('画板里的东西包成一个以文件名命名的编组，按粘贴的规则放到指定的位置，图片跟着带进来', async () => {
    const page = createNode('page', { parent: null, index: 'a0', seq: 1 });
    const board = createNode('artboard', {
      parent: page.id,
      index: 'a0',
      seq: 1,
      size: [200, 100],
      fill: null,
      deck: null,
    });
    const asset: Asset = {
      meta: { id: 'f'.repeat(40), mime: 'image/png', width: 1, height: 1, size: PNG.length },
      bytes: PNG,
    };
    const rect = createNode('rect', {
      parent: board.id,
      index: 'a0',
      seq: 1,
      transform: translation(10, 10),
      size: [50, 50],
      cornerRadius: 0,
      fill: { type: 'image', assetId: asset.meta.id, fit: 'cover' },
      stroke: null,
    });
    const group = createNode('group', { parent: board.id, index: 'a1', seq: 1 });
    const dot = createNode('ellipse', {
      parent: group.id,
      index: 'a0',
      seq: 1,
      transform: translation(100, 40),
      size: [20, 20],
      fill: solid(rgba(0, 0, 1)),
      stroke: null,
    });
    const data: DocumentData = {
      version: 1,
      rootId: page.id,
      nodes: { [page.id]: page, [board.id]: board, [rect.id]: rect, [group.id]: group, [dot.id]: dot },
    };
    const fragment = documentFragment(data, [asset], board.id, 'Logo')!;
    expect(fragment.roots).toHaveLength(1);
    expect(fragment.nodes.map((n) => n.type)).toEqual(['group', 'rect', 'group', 'ellipse']);
    expect(fragment.nodes[0]!.name).toBe('Logo');
    expect(() => validateFragment(JSON.parse(JSON.stringify(fragment)))).not.toThrow();

    const target = scene(ck, []);
    const result = await pasteFragment(target.editor, fragment, { kind: 'at', point: { x: 500, y: 300 } });
    expect(result.missingAssets).toBe(0);
    const [id] = result.ids;
    const pasted = target.store.get(id!)!;
    expect(pasted.name).toBe('Logo');
    expect(target.editor.selection).toEqual([id]);
    expect(target.store.children(id!).map((n) => n.type)).toEqual(['rect', 'group']);
    // 内容的中心（200 × 100 的画板）落在 (500, 300)
    expect(worldTransform(target.store, target.store.children(id!)[0]!.id).slice(4)).toEqual([410, 260]);
    const fill = target.store.children(id!)[0]!;
    expect(fill.type === 'rect' && fill.fill?.type === 'image' && target.editor.assets.has(fill.fill.assetId)).toBe(
      true,
    );
    expect(documentFragment(data, [], dot.id)).toBeNull();
  });
});
