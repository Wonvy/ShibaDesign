import { describe, expect, it } from 'vitest';
import {
  applyImageLook,
  cleanAdjustments,
  cleanHsl,
  imageLookOf,
  imageSectionChanged,
  resetImageSection,
  NO_ADJUSTMENTS,
  type HslBandAdjust,
  type ImageFill,
} from '../src';

const plain: ImageFill = { type: 'image', assetId: 'a', fit: 'cover' };
const tuned: ImageFill = {
  type: 'image',
  assetId: 'a',
  fit: 'cover',
  adjust: { ...NO_ADJUSTMENTS, brightness: 20, hue: -30, blur: 4, sharpen: 80, sharpenRadius: 2 },
  curves: {
    rgb: [
      { x: 0, y: 0.1 },
      { x: 1, y: 0.9 },
    ],
  },
  filter: { preset: 'warm', amount: 60 },
  zoom: 1.5,
  panX: 0.2,
};

describe('图片调整的分节', () => {
  it('哪几节改过', () => {
    for (const section of ['filter', 'color', 'curves', 'detail', 'frame'] as const) {
      expect(imageSectionChanged(plain, section)).toBe(false);
      expect(imageSectionChanged(tuned, section)).toBe(true);
    }
    // 只有锐化半径、没有锐化强度不算改过（半径这时不起作用）
    expect(imageSectionChanged({ ...plain, adjust: { ...NO_ADJUSTMENTS, sharpenRadius: 3 } }, 'detail')).toBe(false);
  });

  it('重置一节，别的节不动；全都恢复后调整参数整个去掉', () => {
    const noColor = resetImageSection(tuned, 'color');
    expect(noColor.adjust).toEqual({ ...NO_ADJUSTMENTS, blur: 4, sharpen: 80, sharpenRadius: 2 });
    expect(noColor.curves).toBe(tuned.curves);
    expect(noColor.zoom).toBe(1.5);

    const noDetail = resetImageSection(noColor, 'detail');
    expect('adjust' in noDetail).toBe(false);

    expect('filter' in resetImageSection(tuned, 'filter')).toBe(false);
    expect('curves' in resetImageSection(tuned, 'curves')).toBe(false);
    const noFrame = resetImageSection(tuned, 'frame');
    expect(['zoom', 'panX', 'panY'].some((key) => key in noFrame)).toBe(false);
    expect(noFrame.filter).toBe(tuned.filter);
    // 没改过的节重置后原样返回
    expect(resetImageSection(plain, 'color')).toBe(plain);
  });

  it('整理参数：不锐化时去掉半径，全是默认值时去掉', () => {
    expect(cleanAdjustments({ ...NO_ADJUSTMENTS, sharpenRadius: 3 })).toBeUndefined();
    expect(cleanAdjustments({ ...NO_ADJUSTMENTS, sharpen: 50, sharpenRadius: 1 })).toEqual({
      ...NO_ADJUSTMENTS,
      sharpen: 50,
    });
  });

  it('cleanHsl 对缺省或非法通道值自动归零，不产生 NaN', () => {
    const partial = { red: { hue: 80 } as HslBandAdjust };
    expect(cleanHsl(partial)).toEqual({ red: { hue: 80, saturation: 0, lightness: 0 } });
    expect(cleanHsl({ blue: { hue: Number.NaN, saturation: 0, lightness: 0 } })).toBeUndefined();
  });
});

describe('复制调整、粘贴调整', () => {
  it('只搬调色、曲线、滤镜，图片和缩放位置留着；来源没有的项目标上也去掉', () => {
    const target: ImageFill = {
      type: 'image',
      assetId: 'b',
      fit: 'contain',
      curves: {
        red: [
          { x: 0, y: 0 },
          { x: 1, y: 0.5 },
        ],
      },
      zoom: 2,
    };
    const pasted = applyImageLook(target, imageLookOf(tuned));
    expect(pasted).toEqual({
      type: 'image',
      assetId: 'b',
      fit: 'contain',
      zoom: 2,
      adjust: tuned.adjust,
      curves: tuned.curves,
      filter: tuned.filter,
    });
    // 从没调过的图片复制：粘上以后目标的调整都去掉
    expect(applyImageLook(tuned, imageLookOf(plain))).toEqual({
      type: 'image',
      assetId: 'a',
      fit: 'cover',
      zoom: 1.5,
      panX: 0.2,
    });
  });
});
