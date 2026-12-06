import { describe, expect, it } from 'vitest';
import { createNode, rgba, solid, type ImageFill, type PathNode, type RectNode, type SceneNode } from '@shiba/core';
import { placeSelectionToolbar } from '../src/components/selection-toolbar-layout';
import {
  isSelectionToolbarTool,
  resolveSelectionToolbar,
  stepValueByWheel,
} from '../src/components/selection-toolbar-model';

const IMG_FILL: ImageFill = { type: 'image', assetId: 'img-1', fit: 'cover' };

function makeRect(extra: Partial<RectNode> = {}): RectNode {
  return createNode('rect', {
    parent: 'page',
    index: 'a0',
    seq: 1,
    size: [120, 80],
    fill: solid(rgba(0.2, 0.4, 0.8)),
    stroke: null,
    cornerRadius: 0,
    ...extra,
  });
}

function makeText(text: string): SceneNode {
  return createNode('text', {
    parent: 'page',
    index: 'a0',
    seq: 1,
    text,
    style: {
      fontFamily: { latin: 'Inter', cjk: 'Noto Sans SC' },
      fontSize: 24,
      fontWeight: 400,
      lineHeight: 1.4,
      letterSpacing: 0,
    },
    align: 'left',
    sizing: 'auto',
    fill: solid(rgba(0, 0, 0)),
  });
}

function makeOpenLine(): PathNode {
  return createNode('path', {
    parent: 'page',
    index: 'a0',
    seq: 1,
    fill: null,
    stroke: { color: rgba(0, 0, 0), width: 2 },
    fillRule: 'nonzero',
    subpaths: [
      {
        closed: false,
        anchors: [
          { x: 0, y: 0, inX: 0, inY: 0, outX: 0, outY: 0 },
          { x: 100, y: 0, inX: 0, inY: 0, outX: 0, outY: 0 },
        ],
      },
    ],
  });
}

function makeClosedPath(): PathNode {
  return createNode('path', {
    parent: 'page',
    index: 'a0',
    seq: 1,
    fill: solid(rgba(0.2, 0.4, 0.8)),
    stroke: null,
    fillRule: 'nonzero',
    subpaths: [
      {
        closed: true,
        anchors: [
          { x: 0, y: 0, inX: 0, inY: 0, outX: 0, outY: 0 },
          { x: 100, y: 0, inX: 0, inY: 0, outX: 0, outY: 0 },
          { x: 50, y: 80, inX: 0, inY: 0, outX: 0, outY: 0 },
        ],
      },
    ],
  });
}

describe('选中浮动工具栏的上下文解析', () => {
  it('没有选中节点时返回 null', () => {
    expect(resolveSelectionToolbar([], null)).toBeNull();
  });

  it('只在使用选择工具或文本编辑状态时显示', () => {
    expect(isSelectionToolbarTool('select', null)).toBe(true);
    expect(isSelectionToolbarTool('text', null)).toBe(false);
    expect(isSelectionToolbarTool('text', { nodeId: 't1', start: 0, end: 2, typing: null })).toBe(true);
    expect(isSelectionToolbarTool('rect', null)).toBe(false);
    expect(isSelectionToolbarTool('pen', null)).toBe(false);
    expect(isSelectionToolbarTool('hand', null)).toBe(false);
    expect(isSelectionToolbarTool('clone-stamp', null)).toBe(false);
  });

  it('单选文本和编辑文字分别给出对应工具组', () => {
    const text = makeText('你好世界');
    const single = resolveSelectionToolbar([text], null)!;
    expect(single.kind).toBe('single-text');
    expect(single.sections).toEqual(['text-font', 'text-format', 'opacity', 'order', 'common']);
    expect(single.hasRotateHandle).toBe(true);

    const editing = resolveSelectionToolbar([text], { nodeId: text.id, start: 0, end: 2, typing: null })!;
    expect(editing.kind).toBe('text-editing');
    expect(editing.sections).toEqual(['text-font', 'text-format']);
    expect(editing.hasRotateHandle).toBe(false);
  });

  it('单选矩形、闭合路径、布尔组、开放直线各自呈现专属工具', () => {
    const rect = makeRect();
    const r = resolveSelectionToolbar([rect], null)!;
    expect(r.kind).toBe('single-shape');
    expect(r.sections).toContain('fill');
    expect(r.sections).toContain('stroke');
    expect(r.sections).toContain('corner');
    expect(r.sections).not.toContain('path-actions');

    const closed = makeClosedPath();
    const p = resolveSelectionToolbar([closed], null)!;
    expect(p.kind).toBe('single-shape');
    expect(p.isPath).toBe(true);
    expect(p.sections).toContain('path-actions');
    expect(p.sections).not.toContain('corner');

    const boolNode = createNode('boolean', {
      parent: 'page',
      index: 'a0',
      seq: 1,
      op: 'union',
      fill: solid(rgba(0.2, 0.4, 0.8)),
      stroke: null,
    });
    const b = resolveSelectionToolbar([boolNode], null)!;
    expect(b.kind).toBe('single-shape');
    expect(b.isBoolean).toBe(true);
    expect(b.sections).toContain('path-actions');

    const line = makeOpenLine();
    const l = resolveSelectionToolbar([line], null)!;
    expect(l.kind).toBe('single-line');
    expect(l.sections).toContain('stroke');
    expect(l.sections).toContain('line-style');
    expect(l.sections).toContain('path-actions');
    expect(l.sections).not.toContain('fill');
  });

  it('单选图片、画框、编组/蒙版/实例、画板与锁定对象', () => {
    const img = makeRect({ fill: IMG_FILL });
    const i = resolveSelectionToolbar([img], null)!;
    expect(i.kind).toBe('single-image');
    expect(i.sections).toContain('image-actions');
    expect(i.sections).toContain('corner');

    const frame = createNode('frame', {
      parent: 'page',
      index: 'a0',
      seq: 1,
      size: [200, 120],
      fill: null,
      stroke: null,
      cornerRadius: 0,
      clip: false,
    });
    const f = resolveSelectionToolbar([frame], null)!;
    expect(f.kind).toBe('single-frame');
    expect(f.sections).toContain('frame-actions');

    const maskGroup = createNode('group', { parent: 'page', index: 'a0', seq: 1, mask: 'shape' });
    const m = resolveSelectionToolbar([maskGroup], null)!;
    expect(m.kind).toBe('single-group');
    expect(m.isMask).toBe(true);
    expect(m.sections).toContain('group-actions');

    const instance = createNode('group', { parent: 'page', index: 'a0', seq: 1, instanceOf: 'comp-1' });
    const inst = resolveSelectionToolbar([instance], null)!;
    expect(inst.kind).toBe('single-group');
    expect(inst.isInstance).toBe(true);

    const board = createNode('artboard', {
      parent: 'page',
      index: 'a0',
      seq: 1,
      size: [800, 600],
      fill: solid(rgba(1, 1, 1)),
      deck: null,
    });
    const a = resolveSelectionToolbar([board], null)!;
    expect(a.kind).toBe('single-artboard');
    expect(a.hasRotateHandle).toBe(false);
    expect(a.sections).toContain('artboard-actions');

    const locked = makeRect({ locked: true });
    const lk = resolveSelectionToolbar([locked], null)!;
    expect(lk.kind).toBe('locked');
    expect(lk.sections).toEqual(['locked-actions']);
  });

  it('多选：全文本、全形状、全图片与混合类型各自分组', () => {
    const t1 = makeText('A');
    const t2 = makeText('B');
    const mt = resolveSelectionToolbar([t1, t2], null)!;
    expect(mt.kind).toBe('multi-text');
    expect(mt.count).toBe(2);
    expect(mt.canSwapText).toBe(true);
    expect(mt.canSwapPosition).toBe(true);
    expect(mt.canDistribute).toBe(false);
    expect(mt.sections).toEqual(['count', 'text-font', 'text-format', 'align', 'multi-structure', 'common']);

    const r1 = makeRect();
    const r2 = makeRect();
    const r3 = makeRect();
    const ms = resolveSelectionToolbar([r1, r2, r3], null)!;
    expect(ms.kind).toBe('multi-shape');
    expect(ms.canDistribute).toBe(true);
    expect(ms.canSwapPosition).toBe(false);
    expect(ms.sections).toContain('boolean');
    expect(ms.sections).toContain('align');

    const im1 = makeRect({ fill: IMG_FILL });
    const im2 = makeRect({ fill: IMG_FILL });
    const mi = resolveSelectionToolbar([im1, im2], null)!;
    expect(mi.kind).toBe('multi-image');
    expect(mi.sections).toContain('align');
    expect(mi.sections).not.toContain('boolean');

    const mixed: SceneNode[] = [t1, r1];
    const mm = resolveSelectionToolbar(mixed, null)!;
    expect(mm.kind).toBe('multi-mixed');
    expect(mm.canSwapPosition).toBe(true);
    expect(mm.sections).toEqual(['count', 'align', 'multi-structure', 'opacity', 'order', 'common']);
  });
});

describe('选中浮动工具栏的位置摆放', () => {
  const host = { w: 1000, h: 700 };
  const toolbar = { w: 320, h: 38 };

  it('普通元素默认摆在选区上方并让出旋转手柄，水平贴近鼠标点击点', () => {
    const pos = placeSelectionToolbar({
      anchor: { x: 460, y: 340 },
      selectionRect: { x: 400, y: 300, w: 120, h: 80 },
      toolbar,
      host,
      rulers: false,
      hasRotateHandle: true,
      hasSizeLabel: true,
    });
    expect(pos.side).toBe('above');
    expect(pos.left).toBe(460 - 160);
    expect(pos.top).toBe(300 - 36 - 38);
  });

  it('上方空间不足时自动翻到选区下方并避开尺寸标签', () => {
    const pos = placeSelectionToolbar({
      anchor: { x: 450, y: 40 },
      selectionRect: { x: 400, y: 20, w: 120, h: 80 },
      toolbar,
      host,
      rulers: false,
      hasRotateHandle: true,
      hasSizeLabel: true,
    });
    expect(pos.side).toBe('below');
    expect(pos.top).toBe(20 + 80 + 36);
  });

  it('大元素内部点击时直接跟在鼠标点上方弹出（PowerPoint 风格）', () => {
    const pos = placeSelectionToolbar({
      anchor: { x: 520, y: 420 },
      selectionRect: { x: 200, y: 100, w: 600, h: 480 },
      toolbar,
      host,
      rulers: false,
      hasRotateHandle: true,
      hasSizeLabel: true,
    });
    expect(pos.side).toBe('above');
    expect(pos.left).toBe(520 - 160);
    expect(pos.top).toBe(420 - 38 - 18);
  });

  it('会避开顶部的画布主悬浮工具栏与标尺', () => {
    const pos = placeSelectionToolbar({
      anchor: { x: 500, y: 110 },
      selectionRect: { x: 440, y: 80, w: 120, h: 60 },
      toolbar,
      host,
      rulers: true,
      hasRotateHandle: true,
      hasSizeLabel: true,
      avoidRect: { x: 300, y: 28, w: 400, h: 40 },
    });
    expect(pos.side).toBe('below');
    expect(pos.top).toBe(80 + 60 + 36);
  });

  it('靠边时水平位置自动夹紧在画布内', () => {
    const pos = placeSelectionToolbar({
      anchor: { x: 30, y: 300 },
      selectionRect: { x: 10, y: 280, w: 60, h: 60 },
      toolbar,
      host,
      rulers: true,
      hasRotateHandle: false,
      hasSizeLabel: false,
    });
    // 标尺 20px + 边距 10px
    expect(pos.left).toBe(30);
  });
});

describe('选中浮动工具栏的参数滚轮微调', () => {
  it('向上滚增大、向下滚减小，按住 Shift 使用大步长', () => {
    expect(stepValueByWheel(24, -100, { min: 1, max: 2000 })).toBe(25);
    expect(stepValueByWheel(24, 100, { min: 1, max: 2000 })).toBe(23);
    expect(stepValueByWheel(24, -100, { min: 1, max: 2000, shiftKey: true })).toBe(34);
    expect(stepValueByWheel(24, 100, { min: 1, max: 2000, shiftKey: true })).toBe(14);
  });

  it('按自定义步长和上下限夹紧，不产生浮点尾数', () => {
    expect(stepValueByWheel(95, -100, { min: 0, max: 100, step: 5, shiftStep: 10 })).toBe(100);
    expect(stepValueByWheel(100, -100, { min: 0, max: 100, step: 5 })).toBe(100);
    expect(stepValueByWheel(3, 100, { min: 0, max: 100, step: 5 })).toBe(0);
    expect(stepValueByWheel(0.2, -100, { step: 0.1 })).toBe(0.3);
  });

  it('横向滚轮（deltaY 为 0）返回 null 不触发修改', () => {
    expect(stepValueByWheel(24, 0, { min: 1, max: 2000 })).toBeNull();
  });
});
