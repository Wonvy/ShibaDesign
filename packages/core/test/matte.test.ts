import { describe, expect, it } from 'vitest';
import {
  DocStore,
  assetIdsOf,
  createNode,
  matteFromScores,
  matteSize,
  matteToRgba,
  validateDocument,
  type SceneNode,
} from '@shiba/core';

describe('去背景的蒙版', () => {
  it('蒙版和图片一样的宽高比，长边不超过 2048，小图和图片一样大', () => {
    expect(matteSize(4000, 3000)).toEqual({ width: 2048, height: 1536 });
    expect(matteSize(1000, 6000)).toEqual({ width: 341, height: 2048 });
    expect(matteSize(300, 200)).toEqual({ width: 300, height: 200 });
    expect(matteSize(10, 10, 4)).toEqual({ width: 4, height: 4 });
  });

  it('模型输出按最小、最大值拉伸到 0–255，再按像素中心双线性缩放', () => {
    // 2 × 2：左边一列 0.2，右边一列 0.8 → 拉伸成 0 和 1
    const scores = new Float32Array([0.2, 0.8, 0.2, 0.8]);
    const matte = matteFromScores(scores, 2, 4, 2);
    // 第 0 列在源图里落在 -0.25（夹到 0），第 1 列 0.25，第 2 列 0.75，第 3 列 1.25（夹到 1）
    expect([...matte.slice(0, 4)]).toEqual([0, 64, 191, 255]);
    expect([...matte.slice(4, 8)]).toEqual([0, 64, 191, 255]);
  });

  it('输出全是一个值时没法分前后，当成全部留下；坏的数当成背景', () => {
    expect([...matteFromScores(new Float32Array([0.5, 0.5, 0.5, 0.5]), 2, 3, 1)]).toEqual([255, 255, 255]);
    const withNaN = matteFromScores(new Float32Array([NaN, 1, 0, 1]), 2, 2, 2);
    expect([...withNaN]).toEqual([0, 255, 0, 255]);
    expect(() => matteFromScores(new Float32Array(3), 2, 2, 2)).toThrow(RangeError);
  });

  it('存成 PNG 的像素：白色，透明度是蒙版', () => {
    expect([...matteToRgba(new Uint8Array([0, 128]))]).toEqual([255, 255, 255, 0, 255, 255, 255, 128]);
  });

  it('文档校验认得蒙版，资源引用里有蒙版', () => {
    const store = DocStore.create();
    const rect = store.transact('rect', (tx) =>
      tx.create(
        createNode('rect', {
          parent: store.root.id,
          index: 'a0',
          seq: 1,
          size: [10, 10],
          fill: { type: 'image', assetId: 'img', fit: 'cover', matte: { assetId: 'mask' } },
          stroke: null,
          cornerRadius: 0,
        }),
      ),
    ) as SceneNode;
    expect(assetIdsOf(rect)).toEqual(['img', 'mask']);
    const documentWith = (matte: unknown) => {
      const data = JSON.parse(JSON.stringify(store.toJSON()));
      data.nodes[rect.id].fill.matte = matte;
      return data;
    };
    expect(() => validateDocument(documentWith({ assetId: 'mask', hidden: true }))).not.toThrow();
    for (const bad of [{ assetId: 3 }, { assetId: 'mask', hidden: 'yes' }, 'mask', null]) {
      expect(() => validateDocument(documentWith(bad))).toThrow(/badNode/);
    }
  });
});
