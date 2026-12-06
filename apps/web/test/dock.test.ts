import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LAYOUT,
  activateTab,
  addRightTabs,
  clampFloating,
  closeTab,
  findTab,
  isTabVisible,
  moveTab,
  normalize,
  openTab,
  presetLayout,
  setGroupWeights,
  setSidebarsHidden,
  setZoneSize,
  toggleTab,
  updateFloating,
  type DockLayout,
} from '../src/dock/layout';

const KNOWN = new Set(['slides', 'layers', 'assets', 'properties', 'text', 'inspect', 'notes', 'image', 'history']);
const VIEW = { width: 1400, height: 900 };

describe('面板布局', () => {
  it('在同一组里调整顺序', () => {
    const next = moveTab(DEFAULT_LAYOUT, 'slides', { kind: 'tabs', group: 'left-1', index: 3 });
    expect(next.zones.left.groups[0]!.tabs).toEqual(['layers', 'assets', 'slides']);
    expect(next.zones.left.groups[0]!.active).toBe('slides');
  });

  it('并进别的组；原来的组空了就去掉', () => {
    const moved = moveTab(DEFAULT_LAYOUT, 'properties', { kind: 'tabs', group: 'left-1', index: 1 });
    expect(moved.zones.left.groups[0]!.tabs).toEqual(['slides', 'properties', 'layers', 'assets']);
    // 右边还剩动画、图片调整、字体、图标、图片、检查；把它们也挪走，右边的组就空了，去掉
    expect(moved.zones.right.groups[0]!.tabs).toEqual([
      'inspector:animation',
      'image',
      'text',
      'icons',
      'photos',
      'inspect',
    ]);
    let next = moved;
    for (const tab of ['inspector:animation', 'image', 'text', 'icons', 'photos', 'inspect']) {
      next = moveTab(next, tab, { kind: 'tabs', group: 'left-1', index: 2 });
    }
    expect(next.zones.right.groups).toEqual([]);
  });

  it('拆出新组、变成浮动窗、关掉', () => {
    const split = moveTab(DEFAULT_LAYOUT, 'assets', { kind: 'split', zone: 'left', index: 1 });
    expect(split.zones.left.groups.map((g) => g.tabs)).toEqual([['slides', 'layers'], ['assets']]);
    const floated = moveTab(split, 'layers', { kind: 'float', x: 300, y: 100, w: 260, h: 400 });
    expect(floated.floating).toHaveLength(1);
    expect(floated.floating[0]!.tabs).toEqual(['layers']);
    expect(findTab(floated, 'layers')?.kind).toBe('float');
    const closed = closeTab(floated, 'layers');
    expect(closed.floating).toEqual([]);
    expect(findTab(closed, 'layers')).toBeNull();
    // 原来的布局没被改
    expect(DEFAULT_LAYOUT.zones.left.groups[0]!.tabs).toEqual(['slides', 'layers', 'assets']);
  });

  it('打开、切换、来回开关；收起的停靠区打开时展开', () => {
    expect(isTabVisible(DEFAULT_LAYOUT, 'notes')).toBe(false);
    const shown = activateTab(DEFAULT_LAYOUT, 'notes');
    expect(shown.zones.bottom.collapsed).toBe(false);
    expect(isTabVisible(shown, 'notes')).toBe(true);
    const history = openTab(DEFAULT_LAYOUT, 'history', { float: { x: 100, y: 100, w: 300, h: 500 } });
    expect(history.floating[0]!.tabs).toEqual(['history']);
    expect(toggleTab(history, 'history', { zone: 'right' }).floating).toEqual([]);
    // 默认左栏收着：图层看不见，开关一下是展开它；再开关一下关掉
    const layers = toggleTab(DEFAULT_LAYOUT, 'layers', { zone: 'left' });
    expect(layers.zones.left.collapsed).toBe(false);
    expect(isTabVisible(layers, 'layers')).toBe(true);
    expect(findTab(toggleTab(layers, 'layers', { zone: 'left' }), 'layers')).toBeNull();
  });

  it('默认两边都收成图标条；右栏有属性、动画、图片调整、字体、图标、图片、检查；工作区预设是展开的', () => {
    expect(DEFAULT_LAYOUT.zones.left.collapsed).toBe(true);
    expect(DEFAULT_LAYOUT.zones.right.collapsed).toBe(true);
    expect(DEFAULT_LAYOUT.zones.right.groups[0]!.tabs).toEqual([
      'properties',
      'inspector:animation',
      'image',
      'text',
      'icons',
      'photos',
      'inspect',
    ]);
    const design = presetLayout('design', VIEW);
    expect(design.zones.left.collapsed).toBe(false);
    expect(design.zones.right.collapsed).toBe(false);
    // 修图预设把图片调整浮到画布右边，不和右栏重复
    const photo = presetLayout('photo', VIEW);
    expect(photo.floating[0]!.tabs).toEqual(['image']);
    expect(photo.zones.right.groups[0]!.tabs).not.toContain('image');
  });

  it('打开一个不在布局里的面板：停靠区收着时展开，切到它', () => {
    expect(DEFAULT_LAYOUT.zones.right.collapsed).toBe(true);
    const next = openTab(DEFAULT_LAYOUT, 'history', { zone: 'right' });
    expect(next.zones.right.collapsed).toBe(false);
    expect(next.zones.right.groups[0]!.active).toBe('history');
    expect(isTabVisible(next, 'history')).toBe(true);
  });

  it('升级时给存过的布局补上新的右栏选项卡：动画和图片调整跟在属性后面，图标、图片在检查前面；已经有的不补', () => {
    const old: DockLayout = {
      ...DEFAULT_LAYOUT,
      zones: {
        ...DEFAULT_LAYOUT.zones,
        right: {
          size: 300,
          collapsed: false,
          groups: [{ id: 'right-1', tabs: ['properties', 'text', 'inspect'], active: 'text', weight: 1 }],
        },
      },
    };
    const next = addRightTabs(old, ['inspector:animation', 'image', 'icons', 'photos']);
    expect(next.zones.right.groups[0]!.tabs).toEqual([
      'properties',
      'inspector:animation',
      'image',
      'text',
      'icons',
      'photos',
      'inspect',
    ]);
    // 当前看的那个、收不收起都不变
    expect(next.zones.right.groups[0]!.active).toBe('text');
    expect(next.zones.right.collapsed).toBe(false);
    // 已经有了（比如动画弹出成了浮动窗）的不补；都有了就原样返回
    const floating = openTab(old, 'inspector:animation', { float: { x: 10, y: 10, w: 300, h: 300 } });
    expect(addRightTabs(floating, ['inspector:animation']).zones.right.groups[0]!.tabs).toEqual([
      'properties',
      'text',
      'inspect',
    ]);
    expect(addRightTabs(next, ['icons', 'photos'])).toBe(next);
  });

  it('停靠区大小和面板组比例有上下限', () => {
    expect(setZoneSize(DEFAULT_LAYOUT, 'left', 20).zones.left.size).toBe(180);
    expect(setZoneSize(DEFAULT_LAYOUT, 'right', 5000).zones.right.size).toBe(640);
    const split = moveTab(DEFAULT_LAYOUT, 'assets', { kind: 'split', zone: 'left', index: 1 });
    expect(setGroupWeights(split, 'left', [0.7, 0]).zones.left.groups.map((g) => g.weight)).toEqual([0.7, 0.1]);
  });

  it('整理读回来的布局：坏数据用默认的，不认识和重复的面板去掉，浮动窗挪回窗口里', () => {
    expect(normalize(null, KNOWN, VIEW)).toEqual(DEFAULT_LAYOUT);
    expect(normalize({ version: 2 }, KNOWN, VIEW)).toEqual(DEFAULT_LAYOUT);
    const raw = JSON.parse(JSON.stringify(DEFAULT_LAYOUT)) as DockLayout;
    raw.zones.left.groups[0]!.tabs = ['slides', 'mystery', 'layers', 'slides'];
    raw.floating.push({
      id: 'f',
      tabs: ['layers', 'history'],
      active: 'layers',
      x: 5000,
      y: -50,
      w: 300,
      h: 300,
      collapsed: false,
    });
    const fixed = normalize(raw, KNOWN, VIEW);
    expect(fixed.zones.left.groups[0]!.tabs).toEqual(['slides', 'layers']);
    expect(fixed.floating[0]!.tabs).toEqual(['history']);
    expect(fixed.floating[0]!.active).toBe('history');
    expect(fixed.floating[0]!.x).toBeLessThanOrEqual(1400 - 48);
    expect(fixed.floating[0]!.y).toBe(0);
  });

  it('窗口很窄时浮动窗自动折叠，变宽时展开回来；自己点过的、拿出浏览器的不动', () => {
    let layout = moveTab(DEFAULT_LAYOUT, 'image', { kind: 'float', x: 100, y: 100, w: 300, h: 300 });
    layout = moveTab(layout, 'assets', { kind: 'float', x: 500, y: 100, w: 300, h: 300 });
    const [a, b] = layout.floating;
    layout = updateFloating(layout, b!.id, { detached: true });
    const narrow = clampFloating(layout, { width: 800, height: 700 });
    expect(narrow.floating.map((w) => [w.collapsed, w.autoCollapsed])).toEqual([
      [true, true],
      [false, undefined],
    ]);
    // 变宽：自动折叠的展开回来
    const wide = clampFloating(narrow, VIEW);
    expect(wide.floating[0]).toMatchObject({ id: a!.id, collapsed: false });
    expect(wide.floating[0]!.autoCollapsed).toBeUndefined();
    // 窄的时候自己点开了：之后变宽、变窄都按自己点的来
    const opened = updateFloating(narrow, a!.id, { collapsed: false });
    expect(opened.floating[0]!.autoCollapsed).toBeUndefined();
    expect(clampFloating(opened, VIEW).floating[0]!.collapsed).toBe(false);
    // 没有变化时原样返回
    expect(clampFloating(wide, VIEW)).toBe(wide);
  });

  it('拿出浏览器的浮动窗读回来时照旧浮在画布上（单独的窗口刷新以后就没了）', () => {
    let layout = moveTab(DEFAULT_LAYOUT, 'image', { kind: 'float', x: 100, y: 100, w: 300, h: 300 });
    layout = updateFloating(layout, layout.floating[0]!.id, { detached: true });
    expect(normalize(JSON.parse(JSON.stringify(layout)), KNOWN, VIEW).floating[0]!.detached).toBeUndefined();
  });

  it('Tab 快捷隐藏/恢复左右侧栏：不影响底栏和浮动窗，主动激活左右面板时自动显示回来', () => {
    const expanded = presetLayout('design', VIEW);
    expect(isTabVisible(expanded, 'layers')).toBe(true);
    expect(isTabVisible(expanded, 'properties')).toBe(true);

    const hidden = setSidebarsHidden(expanded, true);
    expect(hidden.sidebarsHidden).toBe(true);
    expect(isTabVisible(hidden, 'layers')).toBe(false);
    expect(isTabVisible(hidden, 'properties')).toBe(false);
    // 浮动窗仍可见
    const withFloat = openTab(hidden, 'history', { float: { x: 100, y: 100, w: 300, h: 400 } });
    expect(isTabVisible(withFloat, 'history')).toBe(true);
    expect(withFloat.sidebarsHidden).toBe(true);

    // 激活左侧栏里的面板会自动恢复两侧栏显示
    const activated = activateTab(hidden, 'layers');
    expect(activated.sidebarsHidden).toBeUndefined();
    expect(isTabVisible(activated, 'layers')).toBe(true);

    // 持久化 normalize 会保留 sidebarsHidden 状态
    expect(normalize(JSON.parse(JSON.stringify(hidden)), KNOWN, VIEW).sidebarsHidden).toBe(true);
    expect(setSidebarsHidden(hidden, false).sidebarsHidden).toBeUndefined();
  });
});
