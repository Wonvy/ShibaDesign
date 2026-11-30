import { createRequire } from 'node:module';
import { beforeAll, describe, expect, it } from 'vitest';
import { DocStore, type NodeId, type SceneNode, type TextNode } from '@shiba/core';
import { createEditor, relayoutAll } from '@shiba/editor';
import { importPdf } from '@shiba/io';
import { loadCanvasKit, type CanvasKit } from '@shiba/renderer';
import { addInterFont } from '../../../packages/editor/test/helpers';
import { environment, makePdf } from '../../../packages/io/test/pdf-fixtures';

/**
 * 打开 PDF 时认出来的表格换成自动布局以后（#189），在编辑器里改字：那一格变高、这一行跟着变高（同一行的别的格子拉齐）、
 * 下面的行往下挪；删短了又缩回原来的行高。要用到 io（打开 PDF）、编辑器（自动布局的整理器、排版），所以放在这里
 */

const require = createRequire(import.meta.url);
let ck: CanvasKit;
beforeAll(async () => {
  ck = await loadCanvasKit(require.resolve('canvaskit-wasm/bin/canvaskit.wasm'));
});

/** 两行两列的表格：格子从 (20, 10) 开始，每格 80 × 30，字号 10 */
const PDF = makePdf(
  [
    {
      content:
        '0.5 w 20 90 m 180 90 l 20 60 m 180 60 l 20 30 m 180 30 l 20 30 m 20 90 l 100 30 m 100 90 l 180 30 m 180 90 l S ' +
        'BT /F1 10 Tf 1 0 0 1 25 70 Tm (Name) Tj 1 0 0 1 105 70 Tm (Value) Tj ' +
        '1 0 0 1 25 40 Tm (Alpha) Tj 1 0 0 1 105 40 Tm (42) Tj ET',
      resources: '/Font << /F1 {helvetica} >>',
    },
  ],
  { helvetica: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>' },
);

async function open() {
  const { document, assets } = await importPdf(environment, PDF);
  const store = DocStore.fromJSON(document);
  const editor = createEditor({
    ck,
    store,
    theme: { background: { r: 0, g: 0, b: 0, a: 1 }, accent: '#00f', label: '#888', handleFill: '#fff' },
    defaultFonts: { latin: 'Inter', cjk: 'Noto Sans SC' },
  });
  editor.assets.replaceAll(assets);
  addInterFont(editor);
  const board = store.children(store.root.id)[0]!;
  await editor.fontsReady(board.id);
  const table = store.children(board.id).find((n) => n.type === 'frame')!;
  const rows = () => store.children(table.id);
  const cells = (row: number) => store.children(rows()[row]!.id);
  const textIn = (row: number, column: number) => store.children(cells(row)[column]!.id)[0] as TextNode;
  const box = (id: NodeId) => {
    const n = store.get(id) as SceneNode;
    return { x: n.transform[4], y: n.transform[5], w: n.size[0], h: n.size[1] };
  };
  return { editor, store, table, rows, cells, textIn, box };
}

describe('打开 PDF 的表格改字以后行跟着变高（#189）', () => {
  it('排一遍不动：生成时就是排出来的样子', async () => {
    const { editor, store, table, rows, cells, textIn, box } = await open();
    const before = [
      table.id,
      ...rows().map((r) => r.id),
      ...cells(0).map((c) => c.id),
      ...cells(1).map((c) => c.id),
    ].map((id) => box(id));
    const name = textIn(0, 0);
    const textBefore = box(name.id);
    relayoutAll(editor);
    const after = [
      table.id,
      ...rows().map((r) => r.id),
      ...cells(0).map((c) => c.id),
      ...cells(1).map((c) => c.id),
    ].map((id) => box(id));
    after.forEach((b, i) => {
      expect(b.x).toBeCloseTo(before[i]!.x, 1);
      expect(b.y).toBeCloseTo(before[i]!.y, 1);
      expect(b.w).toBeCloseTo(before[i]!.w, 1);
      expect(b.h).toBeCloseTo(before[i]!.h, 1);
    });
    expect(box(textIn(0, 0).id).x).toBeCloseTo(textBefore.x, 1);
    expect(store.get(name.id)!.type).toBe('text');
  });

  it('打长了：这一格折成几行，这一行变高，同一行的另一格拉齐，下面的行往下挪；删短了缩回 30；一步撤销', async () => {
    const { store, table, rows, cells, textIn, box } = await open();
    const name = textIn(0, 0);
    store.transact('type', (tx) =>
      tx.update(name.id, {
        text: 'Name of the item that is much longer than the cell',
        appearance: undefined,
      }),
    );
    store.sealHistory();
    const row0 = box(rows()[0]!.id);
    expect(row0.h).toBeGreaterThan(45);
    // 同一行的两格一样高（拉齐），格子线还是对齐的
    expect(box(cells(0)[0]!.id).h).toBeCloseTo(row0.h, 3);
    expect(box(cells(0)[1]!.id).h).toBeCloseTo(row0.h, 3);
    // 下面的行接在后面，表格跟着变高
    expect(box(rows()[1]!.id).y).toBeCloseTo(row0.h, 3);
    expect(box(rows()[1]!.id).h).toBeCloseTo(30, 3);
    expect(box(table.id).h).toBeCloseTo(row0.h + 30, 3);
    // 字还是格子的宽度减去两边的内边距，在格子里折行
    expect(box(textIn(0, 0).id).w).toBeCloseTo(70, 1);
    // 删短：缩回最小的行高 30，第二行回到 30
    store.transact('type', (tx) => tx.update(name.id, { text: 'Name' }));
    expect(box(rows()[0]!.id).h).toBeCloseTo(30, 3);
    expect(box(cells(0)[1]!.id).h).toBeCloseTo(30, 3);
    expect(box(rows()[1]!.id).y).toBeCloseTo(30, 3);
    expect(box(table.id).h).toBeCloseTo(60, 3);
    // 撤销：回到打长的样子
    store.undo();
    expect(box(rows()[0]!.id).h).toBeCloseTo(row0.h, 3);
    expect(box(rows()[1]!.id).y).toBeCloseTo(row0.h, 3);
  });
});
