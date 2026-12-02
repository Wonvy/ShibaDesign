import { describe, expect, it } from 'vitest';
import { createNode, rgba, solid, translation } from '@shiba/core';
import {
  LAYER_VIEW_STORAGE_KEY,
  isThumbContainer,
  layerThumbCssSize,
  layerThumbPixelSize,
  leafThumbKey,
  loadLayerViewMode,
  shouldShowThumbBadge,
} from '../src/components/layer-view';
import { saveLayerViewMode } from '../src/components/layer-view';

function memoryStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

describe('图层面板视图偏好与缩略图缓存', () => {
  it('默认紧凑列表；读取合法偏好、非法值回退默认并可持久化', () => {
    expect(loadLayerViewMode(null)).toBe('compact');
    expect(loadLayerViewMode(memoryStorage())).toBe('compact');
    expect(loadLayerViewMode(memoryStorage({ [LAYER_VIEW_STORAGE_KEY]: 'bad-value' }))).toBe('compact');

    const storage = memoryStorage();
    saveLayerViewMode('thumb-sm', storage);
    expect(loadLayerViewMode(storage)).toBe('thumb-sm');
    saveLayerViewMode('thumb-lg', storage);
    expect(loadLayerViewMode(storage)).toBe('thumb-lg');
  });

  it('缩略图尺寸与高分屏倍率（上限 2x）', () => {
    expect(layerThumbCssSize('compact')).toBe(0);
    expect(layerThumbCssSize('thumb-sm')).toBe(30);
    expect(layerThumbCssSize('thumb-lg')).toBe(46);

    expect(layerThumbPixelSize('compact', 2)).toBe(0);
    expect(layerThumbPixelSize('thumb-sm', 1)).toBe(30);
    expect(layerThumbPixelSize('thumb-sm', 2)).toBe(60);
    expect(layerThumbPixelSize('thumb-lg', 3)).toBe(92);
  });

  it('容器判断与微标显示规则', () => {
    const board = createNode('artboard', {
      parent: 'root',
      index: 'a0',
      seq: 1,
      size: [100, 100],
      fill: solid(rgba(1, 1, 1)),
      deck: null,
    });
    const frame = createNode('frame', {
      parent: board.id,
      index: 'a0',
      seq: 1,
      size: [50, 50],
      fill: null,
      stroke: null,
      clip: true,
      cornerRadius: 0,
    });
    const group = createNode('group', { parent: board.id, index: 'a1', seq: 1 });
    const rect = createNode('rect', {
      parent: board.id,
      index: 'a2',
      seq: 1,
      size: [20, 20],
      cornerRadius: 0,
      fill: solid(rgba(1, 0, 0)),
      stroke: null,
    });
    const text = createNode('text', {
      parent: board.id,
      index: 'a3',
      seq: 1,
      text: 'Hi',
      style: {
        fontFamily: { latin: 'Inter', cjk: 'Noto Sans SC' },
        fontSize: 16,
        fontWeight: 400,
        lineHeight: 1.4,
        letterSpacing: 0,
      },
      align: 'left',
      sizing: 'auto',
      fill: solid(rgba(0, 0, 0)),
    });

    expect(isThumbContainer(board)).toBe(true);
    expect(isThumbContainer(frame)).toBe(true);
    expect(isThumbContainer(group)).toBe(true);
    expect(isThumbContainer(rect)).toBe(false);
    expect(isThumbContainer(text)).toBe(false);

    expect(shouldShowThumbBadge(board)).toBe(true);
    expect(shouldShowThumbBadge(frame)).toBe(true);
    expect(shouldShowThumbBadge(group)).toBe(true);
    expect(shouldShowThumbBadge(text)).toBe(true);
    expect(shouldShowThumbBadge(rect)).toBe(false);
  });

  it('叶子节点缓存键：拖动位置、改名、改显隐或锁定时不变；改外观、尺寸或旋转时变化', () => {
    const base = createNode('rect', {
      parent: 'board',
      index: 'a0',
      seq: 1,
      name: '方块',
      visible: true,
      locked: false,
      transform: translation(10, 20),
      size: [40, 30],
      cornerRadius: 4,
      fill: solid(rgba(1, 0, 0)),
      stroke: null,
    });
    const movedAndHidden = {
      ...base,
      name: '新名字',
      visible: false,
      locked: true,
      index: 'a1',
      transform: translation(200, 300),
    };
    expect(leafThumbKey(movedAndHidden)).toBe(leafThumbKey(base));

    const resized = { ...base, size: [80, 30] as [number, number] };
    const recolored = { ...base, fill: solid(rgba(0, 0, 1)) };
    const rotated = { ...base, transform: [0, 1, -1, 0, 10, 20] as [number, number, number, number, number, number] };
    expect(leafThumbKey(resized)).not.toBe(leafThumbKey(base));
    expect(leafThumbKey(recolored)).not.toBe(leafThumbKey(base));
    expect(leafThumbKey(rotated)).not.toBe(leafThumbKey(base));
  });
});
