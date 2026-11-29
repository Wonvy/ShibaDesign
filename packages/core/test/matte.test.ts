import { describe, expect, it } from 'vitest';
import {
  DocStore,
  assetIdsOf,
  createNode,
  matteFromScores,
  matteSize,
  matteToRgba,
  refineMatte,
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

describe('边缘细化（按原图的颜色）', () => {
  /** 200 × 200：中间一个半径 60 的红色圆，蓝色的底。真实的蒙版是这个圆（边缘一个像素按覆盖面积） */
  function scene() {
    const size = 200;
    const guide = new Uint8Array(size * size * 4);
    const truth = new Float32Array(size * size);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const d = Math.hypot(x + 0.5 - 100, y + 0.5 - 100);
        const cover = Math.min(1, Math.max(0, 60.5 - d));
        truth[y * size + x] = cover;
        const i = (y * size + x) * 4;
        guide[i] = Math.round(220 * cover + 30 * (1 - cover));
        guide[i + 1] = Math.round(40 * cover + 60 * (1 - cover));
        guide[i + 2] = Math.round(40 * cover + 200 * (1 - cover));
        guide[i + 3] = 255;
      }
    }
    // 模型给的是一圈模糊的软边：真实蒙版方框模糊（半径 6）
    const blurred = new Uint8Array(size * size);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        let sum = 0;
        let count = 0;
        for (let dy = -6; dy <= 6; dy++) {
          for (let dx = -6; dx <= 6; dx++) {
            const yy = y + dy;
            const xx = x + dx;
            if (yy < 0 || yy >= size || xx < 0 || xx >= size) continue;
            sum += truth[yy * size + xx]!;
            count++;
          }
        }
        blurred[y * size + x] = Math.round((sum / count) * 255);
      }
    }
    return { size, guide, truth, blurred };
  }

  const error = (alpha: Uint8Array, truth: Float32Array): number =>
    alpha.reduce((sum, a, i) => sum + Math.abs(a / 255 - truth[i]!), 0) / alpha.length;

  it('软边贴回原图里真正的边：和真实蒙版的差别小一半以上；完全留下、完全去掉的地方不动', () => {
    const { size, guide, truth, blurred } = scene();
    const refined = refineMatte(blurred, guide, size, size);
    expect(error(refined, truth)).toBeLessThan(error(blurred, truth) * 0.5);
    // 圆心和角上本来就是 1 和 0，不动
    expect(refined[100 * size + 100]).toBe(blurred[100 * size + 100]);
    expect(refined[0]).toBe(0);
    // 边上：圆外 3 个像素接近去掉，圆内 3 个像素接近留下（模糊的时候都在 25% 到 75% 之间）
    expect(blurred[100 * size + 163]! / 255).toBeGreaterThan(0.2);
    expect(refined[100 * size + 163]! / 255).toBeLessThan(0.1);
    expect(blurred[100 * size + 158]! / 255).toBeLessThan(0.8);
    expect(refined[100 * size + 158]! / 255).toBeGreaterThan(0.9);
  });

  it('细线：模型只给了一团半透明，按颜色分出是前景的线留下、线中间的背景去掉', () => {
    // 100 × 100，左半边是红色的前景，右边是蓝底上一根根 1 像素宽的红线（隔 4 像素一根）
    const size = 100;
    const guide = new Uint8Array(size * size * 4);
    const alpha = new Uint8Array(size * size);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const red = x < 50 || (x < 70 && x % 4 === 0);
        const i = (y * size + x) * 4;
        guide.set(red ? [220, 40, 40, 255] : [30, 60, 200, 255], i);
        // 模型的样子：前景里是 1，线那一片是 0.4 的一团，再往右是 0
        alpha[y * size + x] = x < 50 ? 255 : x < 70 ? 102 : 0;
      }
    }
    const refined = refineMatte(alpha, guide, size, size);
    const at = (x: number): number => refined[50 * size + x]! / 255;
    expect(at(60)).toBeGreaterThan(0.75);
    expect(at(62)).toBeLessThan(0.25);
    expect(at(30)).toBe(1);
    expect(at(90)).toBe(0);
  });

  it('前后景颜色差不多时（透明的东西、同色的背景）不按颜色改，还是模型的值', () => {
    const size = 60;
    const guide = new Uint8Array(size * size * 4);
    const alpha = new Uint8Array(size * size);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        guide.set([128 + (x < 30 ? 5 : 0), 128, 128, 255], (y * size + x) * 4);
        alpha[y * size + x] = x < 20 ? 255 : x < 40 ? 128 : 0;
      }
    }
    const refined = refineMatte(alpha, guide, size, size);
    expect(Math.abs(refined[30 * size + 30]! - 128)).toBeLessThan(8);
  });

  it('没有软边时原样返回；大小不对时原样返回', () => {
    const solid = new Uint8Array(16).fill(255);
    const guide = new Uint8Array(64).fill(128);
    expect(refineMatte(solid, guide, 4, 4)).toBe(solid);
    expect(refineMatte(solid, new Uint8Array(4), 4, 4)).toBe(solid);
  });
});
