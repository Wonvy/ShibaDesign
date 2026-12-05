import { beforeAll, describe, expect, it } from 'vitest';
import { contentHash, linkedImages, validateDocument, type ImageFill, type ImageLink, type NodeId } from '@shiba/core';
import type { CanvasKit } from '@shiba/renderer';
import type { Editor } from '../src';
import { canvasKit, scene } from './helpers';

let ck: CanvasKit;

beforeAll(async () => {
  ck = await canvasKit();
});

/** size × size 的 PNG，整张一个颜色 */
function png(size: number, red: number): Uint8Array {
  const surface = ck.MakeSurface(size, size)!;
  surface.getCanvas().clear(ck.Color4f(red, 0.5, 0.5, 1));
  const image = surface.makeImageSnapshot();
  const bytes = image.encodeToBytes()!.slice();
  image.delete();
  surface.delete();
  return bytes;
}

function fillOf(editor: Editor, id: NodeId): ImageFill {
  const node = editor.store.get(id)!;
  if (!('fill' in node) || node.fill?.type !== 'image') throw new Error('不是图片填充');
  return node.fill;
}

async function linkFor(bytes: Uint8Array, id = 'token-1234', name = 'photo.png'): Promise<ImageLink> {
  return { id, name, hash: await contentHash(bytes) };
}

describe('链接的图片', () => {
  it('放上去的图片记着链接；两处链接同一个原图时一起更新、一步撤销，调色留着', async () => {
    const { editor, store } = scene(ck, []);
    const first = png(8, 0.2);
    const meta = await editor.assets.add(first, { mime: 'image/png', width: 8, height: 8, name: 'photo.png' });
    const link = await linkFor(first);
    editor.commands.run('image.place', { assetId: meta.id, link, at: { x: 100, y: 100 } });
    const a = editor.selection[0]!;
    editor.commands.run('image.place', { assetId: meta.id, link, at: { x: 300, y: 100 } });
    const b = editor.selection[0]!;
    store.transact('adjust', (tx) =>
      tx.update(a, {
        fill: {
          ...fillOf(editor, a),
          adjust: { brightness: 10, contrast: 0, saturation: 0, temperature: 0, tint: 0, hue: 0, blur: 0 },
        },
      }),
    );
    expect(fillOf(editor, a).link).toEqual(link);
    expect([...linkedImages(store).values()]).toEqual([{ link, nodes: [a, b] }]);

    // 原图改了：放进新的图，换过去
    const second = png(8, 0.9);
    const next = await editor.assets.add(second, { mime: 'image/png', width: 8, height: 8 });
    const hash = await contentHash(second);
    editor.commands.run('image.updateLink', { linkId: link.id, assetId: next.id, hash });
    for (const id of [a, b]) {
      expect(fillOf(editor, id).assetId).toBe(next.id);
      expect(fillOf(editor, id).link).toEqual({ ...link, hash });
    }
    expect(fillOf(editor, a).adjust?.brightness).toBe(10);
    store.undo();
    expect(fillOf(editor, a).assetId).toBe(meta.id);
    expect(fillOf(editor, b).assetId).toBe(meta.id);
  });

  it('重新链接换成另一个文件；嵌入去掉链接（按原图编号、或者选中的）', async () => {
    const { editor, store } = scene(ck, []);
    const bytes = png(4, 0.1);
    const meta = await editor.assets.add(bytes, { mime: 'image/png', width: 4, height: 4 });
    const link = await linkFor(bytes);
    editor.commands.run('image.place', { assetId: meta.id, link });
    const a = editor.selection[0]!;

    const other = png(4, 0.7);
    const otherMeta = await editor.assets.add(other, { mime: 'image/png', width: 4, height: 4 });
    const otherLink = await linkFor(other, 'token-5678', 'other.png');
    editor.commands.run('image.relink', { linkId: link.id, link: otherLink, assetId: otherMeta.id });
    expect(fillOf(editor, a)).toMatchObject({ assetId: otherMeta.id, link: otherLink });

    editor.select([a]);
    expect(editor.commands.canRun('image.embed')).toBe(true);
    editor.commands.run('image.embed');
    expect(fillOf(editor, a).link).toBeUndefined();
    expect(fillOf(editor, a).assetId).toBe(otherMeta.id);
    expect(editor.commands.canRun('image.embed')).toBe(false);
    store.undo();
    editor.commands.run('image.embed', { linkId: otherLink.id });
    expect(fillOf(editor, a).link).toBeUndefined();
  });

  it('文件里的链接按不可信输入检查：编号、文件名、指纹的格式不对时整份文档不认', async () => {
    const { editor, store } = scene(ck, []);
    const bytes = png(4, 0.3);
    const meta = await editor.assets.add(bytes, { mime: 'image/png', width: 4, height: 4 });
    editor.commands.run('image.place', { assetId: meta.id, link: await linkFor(bytes) });
    const a = editor.selection[0]!;
    const snapshot = (): unknown => JSON.parse(JSON.stringify(store.toJSON()));
    expect(() => validateDocument(snapshot())).not.toThrow();
    for (const bad of [
      { id: '../etc', name: 'x.png', hash: '0'.repeat(40) },
      { id: 'ok', name: '', hash: '0'.repeat(40) },
      { id: 'ok', name: 'x.png', hash: 'xyz' },
      'token',
    ]) {
      store.transact('bad', (tx) =>
        tx.update(a, { fill: { ...fillOf(editor, a), link: bad as unknown as ImageLink } }),
      );
      expect(() => validateDocument(snapshot())).toThrow();
      store.undo();
    }
  });
});
