import { createRequire } from 'node:module';
import { beforeAll, describe, expect, it } from 'vitest';
import { DocStore, createNode, keyBetween, rgba, solid, translation, type NodeId } from '@shiba/core';
import { createEditor } from '@shiba/editor';
import { loadCanvasKit, type CanvasKit } from '@shiba/renderer';
import { prototypeLinks, type SwapRequest } from '../src/present/compile';

const require = createRequire(import.meta.url);
let ck: CanvasKit;
beforeAll(async () => {
  ck = await loadCanvasKit(require.resolve('canvaskit-wasm/bin/canvaskit.wasm'));
});

/** 三页幻灯片排成一行，第二页隐藏；第一页上一个按钮在编组里 */
function setup() {
  const store = DocStore.create();
  const boards: NodeId[] = [];
  let order: string | null = null;
  store.transact('boards', (tx) => {
    for (let i = 0; i < 3; i++) {
      order = keyBetween(order, null);
      boards.push(
        tx.create(
          createNode('artboard', {
            parent: store.root.id,
            index: `a${i}`,
            seq: i + 1,
            transform: translation(i * 2000, 500),
            size: [1280, 720],
            fill: solid(rgba(1, 1, 1)),
            deck: { order, notes: '', ...(i === 1 ? { skip: true } : {}) },
          }),
        ).id,
      );
    }
  });
  const editor = createEditor({
    ck,
    store,
    theme: { background: rgba(0, 0, 0), accent: '#00f', label: '#888', handleFill: '#fff' },
    defaultFonts: { latin: 'Inter', cjk: 'Noto Sans SC' },
  });
  return { store, editor, boards };
}

describe('原型的热区', () => {
  it('每页的热区：编组里的也算，按页上的位置；目标页按实际播放的页数；目标页隐藏了跳过；返回是 -1', () => {
    const { store, editor, boards } = setup();
    const [first, hidden, last] = boards as [NodeId, NodeId, NodeId];
    store.transact('buttons', (tx) => {
      const group = tx.create(
        createNode('group', { parent: first, index: 'a0', seq: 1, transform: translation(100, 50) }),
      );
      tx.create(
        createNode('rect', {
          parent: group.id,
          index: 'a0',
          seq: 1,
          transform: translation(20, 30),
          size: [200, 60],
          cornerRadius: 0,
          fill: solid(rgba(0, 0, 1)),
          stroke: null,
          interactions: [
            {
              trigger: 'click',
              action: { type: 'navigate', target: last },
              transition: { effect: 'push', duration: 300 },
            },
          ],
        }),
      );
      tx.create(
        createNode('rect', {
          parent: first,
          index: 'a1',
          seq: 2,
          transform: translation(600, 600),
          size: [50, 50],
          cornerRadius: 0,
          fill: null,
          stroke: null,
          interactions: [{ trigger: 'click', action: { type: 'navigate', target: hidden } }],
        }),
      );
      tx.create(
        createNode('rect', {
          parent: last,
          index: 'a0',
          seq: 3,
          transform: translation(10, 10),
          size: [40, 40],
          cornerRadius: 0,
          fill: null,
          stroke: null,
          interactions: [{ trigger: 'click', action: { type: 'back' } }],
        }),
      );
    });
    // 隐藏的第二页不播：第一页是 0，第三页是 1
    const index = new Map([
      [first, 0],
      [last, 1],
    ]);
    // 热区记着所在的图层（这一页的直接子对象），播放器让它跟着那一层显示隐藏、移动
    const firstLinks = prototypeLinks(editor, first, index);
    expect(firstLinks.map(({ layer: _layer, node: _node, ...rest }) => rest)).toEqual([
      { x: 120, y: 80, width: 200, height: 60, target: 1, transition: { effect: 'push', duration: 300 } },
    ]);
    expect(editor.store.get(firstLinks[0]!.layer!)?.parent).toBe(first);
    const lastLinks = prototypeLinks(editor, last, index);
    expect(lastLinks.map(({ layer: _layer, node: _node, ...rest }) => rest)).toEqual([
      { x: 10, y: 10, width: 40, height: 40, target: -1 },
    ]);
  });

  it('编组里的对象的热区跟着编组那一层；打开链接的热区带着网址、不带过渡；不安全的网址跳过', () => {
    const { store, editor, boards } = setup();
    const slide = boards[0]!;
    let group = '';
    store.transact('build', (tx) => {
      const g = tx.create(
        createNode('group', { parent: slide, index: 'a0', seq: 1, transform: translation(100, 100) }),
      );
      group = g.id;
      tx.create(
        createNode('rect', {
          parent: g.id,
          index: 'a0',
          seq: 1,
          transform: translation(10, 20),
          size: [30, 30],
          cornerRadius: 0,
          fill: null,
          stroke: null,
          interactions: [
            {
              trigger: 'click',
              action: { type: 'url', url: 'https://example.com/a' },
              transition: { effect: 'fade', duration: 200 },
            },
          ],
        }),
      );
      tx.create(
        createNode('rect', {
          parent: slide,
          index: 'a1',
          seq: 2,
          size: [10, 10],
          cornerRadius: 0,
          fill: null,
          stroke: null,
          // 文件校验不会让这种网址进来；编译时再查一遍
          interactions: [{ trigger: 'click', action: { type: 'url', url: 'javascript:alert(1)' } }],
        }),
      );
    });
    expect(prototypeLinks(editor, slide, new Map([[slide, 0]]))).toEqual([
      {
        x: 110,
        y: 120,
        width: 30,
        height: 30,
        target: 0,
        layer: group,
        node: expect.any(String),
        url: 'https://example.com/a',
      },
    ]);
  });

  it('别的触发方式、弹窗、关掉弹窗、换样子；同一个对象的几条交互带着同一个 node；会滚动的画框里的按画框的本地坐标', () => {
    const { store, editor, boards } = setup();
    const [slide, popup] = boards as [NodeId, NodeId, NodeId];
    let button = '';
    let hoverLook = '';
    let frame = '';
    let row = '';
    let header = '';
    store.transact('build', (tx) => {
      hoverLook = tx.create(
        createNode('rect', {
          parent: store.root.id,
          index: 'b0',
          seq: 50,
          transform: translation(-500, 0),
          size: [200, 60],
          cornerRadius: 0,
          fill: solid(rgba(1, 0, 0)),
          stroke: null,
        }),
      ).id;
      button = tx.create(
        createNode('rect', {
          parent: slide,
          index: 'a0',
          seq: 51,
          transform: translation(100, 50),
          size: [200, 60],
          cornerRadius: 0,
          fill: solid(rgba(0, 0, 1)),
          stroke: null,
          interactions: [
            { trigger: 'click', action: { type: 'overlay', target: popup, position: 'bottom' } },
            { trigger: 'hover', action: { type: 'swap', target: hoverLook } },
            { trigger: 'drag', action: { type: 'close' } },
          ],
        }),
      ).id;
      frame = tx.create(
        createNode('frame', {
          parent: slide,
          index: 'a1',
          seq: 52,
          transform: translation(400, 100),
          size: [300, 400],
          cornerRadius: 0,
          clip: true,
          scroll: 'vertical',
          fill: null,
          stroke: null,
        }),
      ).id;
      row = tx.create(
        createNode('rect', {
          parent: frame,
          index: 'a0',
          seq: 53,
          transform: translation(0, 900),
          size: [300, 50],
          cornerRadius: 0,
          fill: null,
          stroke: null,
          interactions: [{ trigger: 'press', action: { type: 'back' } }],
        }),
      ).id;
      header = tx.create(
        createNode('rect', {
          parent: frame,
          index: 'a1',
          seq: 54,
          size: [300, 40],
          cornerRadius: 0,
          fill: null,
          stroke: null,
          scrollFixed: true,
          interactions: [{ trigger: 'click', action: { type: 'back' } }],
        }),
      ).id;
    });
    const swaps: SwapRequest[] = [];
    const links = prototypeLinks(editor, slide, new Map([[slide, 0]]), {
      overlayIndex: (id) => (id === popup ? 0 : null),
      swaps,
      scrollFrames: new Set([frame]),
    });
    const strip = ({ layer: _layer, ...rest }: (typeof links)[number]) => rest;
    expect(links.map(strip)).toEqual([
      {
        x: 100,
        y: 50,
        width: 200,
        height: 60,
        target: 0,
        overlay: { index: 0, position: 'bottom', closeOutside: true, dim: true },
        node: button,
      },
      { x: 100, y: 50, width: 200, height: 60, target: 0, trigger: 'hover', node: button },
      { x: 100, y: 50, width: 200, height: 60, target: 0, close: true, trigger: 'drag', node: button },
      // 滚动内容里的：画框的本地坐标，跟着画框那一层
      { x: 0, y: 900, width: 300, height: 50, target: -1, trigger: 'press', node: row, scroll: true },
      // 固定的子对象：照旧是页上的坐标
      { x: 400, y: 100, width: 300, height: 40, target: -1, node: header },
    ]);
    expect(links[3]!.layer).toBe(frame);
    expect(swaps).toHaveLength(1);
    expect(swaps[0]!.link).toBe(links[1]);
    expect(swaps[0]!.target.id).toBe(hoverLook);
    // 没有上下文（不编弹窗和换样子）时这两条跳过
    expect(prototypeLinks(editor, slide, new Map([[slide, 0]])).filter((l) => l.node === button)).toHaveLength(1);
  });
});

describe('文字里的超链接在演示里能点', () => {
  it('链着的几个字每行一块热区（在页上的位置），点了打开网址；文字自己设了交互时以交互为准', async () => {
    const { store, editor, boards } = setup();
    const { addInterFont } = await import('../../../packages/editor/test/helpers');
    addInterFont(editor);
    const slide = boards[0]!;
    const node = store.transact('text', (tx) =>
      tx.create(
        createNode('text', {
          parent: slide,
          index: 'a0',
          seq: 1,
          transform: translation(100, 200),
          text: 'Visit example now',
          style: {
            fontFamily: { latin: 'Inter', cjk: 'Noto Sans SC' },
            fontSize: 40,
            fontWeight: 400,
            lineHeight: 1.4,
            letterSpacing: 0,
          },
          align: 'left',
          sizing: 'auto',
          fill: solid(rgba(0, 0, 0)),
          spans: [{ start: 6, end: 13, style: { link: 'https://example.com/' } }],
        }),
      ),
    );
    await editor.fontsReady(node.id);
    const links = prototypeLinks(editor, slide, new Map([[slide, 0]]));
    expect(links).toHaveLength(1);
    const rect = editor.textLayouts.selectionRects(store.get(node.id) as never, 6, 13)[0]!;
    expect(links[0]).toMatchObject({ url: 'https://example.com/', target: 0, layer: node.id });
    expect(links[0]!.x).toBeCloseTo(100 + rect.x, 3);
    expect(links[0]!.width).toBeCloseTo(rect.w, 3);
    store.transact('click', (tx) =>
      tx.update(node.id, { interactions: [{ trigger: 'click', action: { type: 'back' } }] }),
    );
    const own = prototypeLinks(editor, slide, new Map([[slide, 0]]));
    expect(own).toHaveLength(1);
    expect(own[0]!.url).toBeUndefined();
  });
});
