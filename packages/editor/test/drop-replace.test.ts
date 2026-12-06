import { beforeAll, describe, expect, it } from 'vitest';
import {
  DocStore,
  createNode,
  rectCenter,
  rgba,
  solid,
  translation,
  type GroupNode,
  type PathNode,
  type RectNode,
  type SceneNode,
} from '@shiba/core';
import type { CanvasKit } from '@shiba/renderer';
import {
  documentFragment,
  iconDropTarget,
  photoDropTarget,
  replaceNodeWithFragment,
  replaceNodesWithFragment,
  selectedIconTargets,
  selectedPhotoTargets,
  type IconNode,
} from '../src';
import { canvasKit, scene } from './helpers';

let ck: CanvasKit;
beforeAll(async () => {
  ck = await canvasKit();
});

const CIRCLE_ICON: IconNode = [['circle', { cx: '12', cy: '12', r: '10' }]];
const WIDE_ICON: IconNode = [['rect', { x: '2', y: '7', width: '20', height: '10', rx: '2' }]];

/** 造一个 1×1 的 PNG 放进资源库，返回 assetId */
async function addTestImage(editor: ReturnType<typeof scene>['editor'], name: string): Promise<string> {
  const bytes = new Uint8Array([
    137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 31, 21, 196,
    137, 0, 0, 0, 13, 73, 68, 65, 84, 120, 156, 99, 248, 255, 255, 255, 127, 0, 9, 251, 3, 253, 167, 113, 134, 166, 0,
    0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
  ]);
  const meta = await editor.assets.add(bytes, { mime: 'image/png', width: 100, height: 80, name });
  return meta.id;
}

/** 用一个临时文档构造一个类似 SVG 导入结果的 ClipboardFragment（单根编组） */
function makeSvgFragment(name: string, children: (parent: string) => SceneNode[]) {
  const store = DocStore.create();
  const board = createNode('artboard', {
    parent: store.root.id,
    index: 'a0',
    seq: 1,
    transform: translation(0, 0),
    size: [100, 100],
    fill: solid(rgba(1, 1, 1)),
    deck: null,
  });
  store.transact('init', (tx) => {
    tx.create(board);
    for (const node of children(board.id)) tx.create(node);
  });
  return documentFragment(store.toJSON(), [], board.id, name)!;
}

describe('图片拖入形状填充与替换', () => {
  it('拖到形状或已有图片上命中目标，拖到空白处、文本或锁定形状返回 null', async () => {
    const s = scene(ck, [
      [50, 50, 120, 80],
      [220, 50, 120, 80],
    ]);
    const [shapeId, lockedId] = s.rects;
    s.store.transact('setup', (tx) => {
      tx.update(lockedId!, { locked: true });
      tx.create(
        createNode('text', {
          id: 'label',
          parent: s.board,
          index: s.store.indexOnTop(s.board),
          seq: 1,
          transform: translation(50, 200),
          size: [120, 30],
          text: 'Hello',
          style: s.editor.defaultTextStyle,
          align: 'left',
          sizing: 'fixed',
          fill: solid(rgba(0, 0, 0)),
        }),
      );
    });
    s.store.sealHistory();

    expect(photoDropTarget(s.editor, { x: 100, y: 90 })?.id).toBe(shapeId);
    expect(photoDropTarget(s.editor, { x: 260, y: 90 })).toBeNull();
    expect(photoDropTarget(s.editor, { x: 80, y: 215 })).toBeNull();
    expect(photoDropTarget(s.editor, { x: 500, y: 400 })).toBeNull();

    const asset1 = await addTestImage(s.editor, 'a.png');
    const asset2 = await addTestImage(s.editor, 'b.png');

    // 直接填进未选中的形状（不要求预先选中），并保留 fit 替换原图片
    s.editor.select([]);
    s.editor.commands.run('image.setFill', { assetId: asset1, ids: [shapeId!], fit: 'contain' });
    const afterFill = s.store.get(shapeId!) as RectNode;
    expect(afterFill.fill).toMatchObject({ type: 'image', assetId: asset1, fit: 'contain' });
    expect(s.editor.selection).toEqual([shapeId]);

    // 已有图片填充的形状同样能命中并替换成新图片，保留原 fit
    expect(photoDropTarget(s.editor, { x: 100, y: 90 })?.id).toBe(shapeId);
    s.editor.commands.run('image.setFill', { assetId: asset2, ids: [shapeId!] });
    expect((s.store.get(shapeId!) as RectNode).fill).toMatchObject({ type: 'image', assetId: asset2, fit: 'contain' });

    // 一步撤销回到第一张图片
    s.store.undo();
    expect((s.store.get(shapeId!) as RectNode).fill).toMatchObject({ type: 'image', assetId: asset1, fit: 'contain' });
  });
});

describe('图标拖入目标判定', () => {
  it('命中已选中/未选中的空心图标中心与纯图形组，排除画框、文字和图片', async () => {
    const s = scene(ck, [[50, 260, 120, 80]]);
    const [photoRectId] = s.rects;
    s.store.transact('setup', (tx) => {
      tx.create(
        createNode('frame', {
          id: 'card',
          parent: s.board,
          index: s.store.indexOnTop(s.board),
          seq: 1,
          transform: translation(300, 50),
          size: [200, 150],
          fill: solid(rgba(0.95, 0.95, 0.95)),
          stroke: null,
          cornerRadius: 8,
          clip: true,
        }),
      );
    });
    s.store.sealHistory();

    const photoAsset = await addTestImage(s.editor, 'photo.png');
    s.editor.commands.run('image.setFill', { assetId: photoAsset, ids: [photoRectId!] });

    // 插入一个空心圆形图标在 (100, 100)，中心点正中是空白
    s.editor.commands.run('icon.insert', { name: 'circle', node: CIRCLE_ICON, at: { x: 100, y: 100 }, size: 60 });
    const iconId = s.editor.selection[0]!;

    // 选中状态下点中心空白处命中
    expect(iconDropTarget(s.editor, { x: 100, y: 100 })?.id).toBe(iconId);
    // 取消选中状态下点中心空白处同样能兜底命中
    s.editor.select([]);
    expect(iconDropTarget(s.editor, { x: 100, y: 100 })?.id).toBe(iconId);

    // 画框空白处、图片填充矩形、画板空白处都不作为图标替换目标
    expect(iconDropTarget(s.editor, { x: 400, y: 120 })).toBeNull();
    expect(iconDropTarget(s.editor, { x: 100, y: 300 })).toBeNull();
    expect(iconDropTarget(s.editor, { x: 700, y: 500 })).toBeNull();
  });
});

describe('图标替换：等比调整尺寸与自动继承轮廓', () => {
  it('本机图标替换原图标：尺寸等比适配、中心重合、保留层序与不透明度、继承轮廓，一步撤销还原', () => {
    const s = scene(ck, [[400, 400, 40, 40]]);
    s.editor.commands.run('icon.insert', { name: 'circle', node: CIRCLE_ICON, at: { x: 200, y: 160 }, size: 72 });
    const originalId = s.editor.selection[0]!;
    const red = rgba(0.9, 0.2, 0.1);
    s.store.transact('style', (tx) => {
      tx.update(originalId, {
        opacity: 0.75,
        stroke: { color: red, width: 3.5, dash: [4, 2], cap: 'square', join: 'miter' },
      });
    });
    s.store.sealHistory();
    const beforeNode = s.store.get(originalId)!;
    const beforeBox = s.editor.geometry.worldBounds(beforeNode);
    const beforeCenter = rectCenter(beforeBox);
    const beforeIndex = beforeNode.index;

    // 用宽扁的 WIDE_ICON（20×10，宽高比 2:1）替换原来的 60×60 圆形图标
    s.editor.commands.run('icon.replace', { targetId: originalId, name: 'wide', node: WIDE_ICON });

    expect(s.store.get(originalId)).toBeUndefined();
    const replaced = s.store.get(s.editor.selection[0]!) as PathNode;
    expect(replaced.type).toBe('path');
    expect(replaced.name).toBe('wide');
    expect(replaced.parent).toBe(beforeNode.parent);
    expect(replaced.index).toBe(beforeIndex);
    expect(replaced.opacity).toBe(0.75);

    // 尺寸等比调整：宽度贴合原图标宽度，高度保持 2:1 比例，中心完全重合
    const afterBox = s.editor.geometry.worldBounds(replaced);
    const afterCenter = rectCenter(afterBox);
    expect(afterBox.w).toBeCloseTo(beforeBox.w, 1);
    expect(afterBox.h).toBeCloseTo(beforeBox.w / 2, 1);
    expect(afterCenter.x).toBeCloseTo(beforeCenter.x, 1);
    expect(afterCenter.y).toBeCloseTo(beforeCenter.y, 1);

    // 轮廓自动继承（颜色、线宽、虚线、端点、拐角）
    expect(replaced.stroke).toMatchObject({ color: red, width: 3.5, dash: [4, 2], cap: 'square', join: 'miter' });

    // 一步撤销完整还原
    s.store.undo();
    expect(s.store.get(replaced.id)).toBeUndefined();
    expect(s.store.get(originalId)?.name).toBe('circle');
  });

  it('本机图标替换无轮廓的纯色图形时自动继承原填充色', () => {
    const green = rgba(0.1, 0.7, 0.3);
    const s = scene(ck, [[100, 100, 80, 50]]);
    const [badgeId] = s.rects;
    s.store.transact('style', (tx) => tx.update(badgeId!, { fill: solid(green), stroke: null }));
    s.store.sealHistory();

    s.editor.commands.run('icon.replace', { targetId: badgeId!, name: 'circle', node: CIRCLE_ICON });
    const replaced = s.store.get(s.editor.selection[0]!) as PathNode;
    const afterBox = s.editor.geometry.worldBounds(replaced);
    // 80×50 框里等比放入正方形圆图标 → 50×50，居中在 (140, 125)
    expect(afterBox.w).toBeCloseTo(50, 1);
    expect(afterBox.h).toBeCloseTo(50, 1);
    expect(rectCenter(afterBox).x).toBeCloseTo(140, 1);
    expect(rectCenter(afterBox).y).toBeCloseTo(125, 1);
    expect(replaced.stroke?.color).toEqual(green);
  });

  it('在线 SVG 图标片段替换原图形：等比缩放居中，单色轮廓/填充自动继承，多色图标保留原配色', async () => {
    const blue = rgba(0.1, 0.4, 0.9);
    const orange = rgba(0.95, 0.5, 0.1);
    const s = scene(ck, [[100, 120, 64, 64]]);
    const [targetId] = s.rects;
    s.store.transact('style', (tx) => {
      tx.update(targetId!, { fill: solid(blue), stroke: { color: orange, width: 3 } });
    });
    s.store.sealHistory();

    // 1. 单色面型 SVG 片段替换：继承蓝色填充并同时套上橙色 3px 轮廓
    const monoFragment = makeSvgFragment('mono-icon', (parent) => [
      createNode('rect', {
        parent,
        index: 'a0',
        seq: 1,
        transform: translation(0, 0),
        size: [24, 12],
        fill: solid(rgba(0, 0, 0)),
        stroke: null,
        cornerRadius: 0,
      }),
    ]);
    const [monoId] = await replaceNodeWithFragment(s.editor, targetId!, monoFragment);
    expect(s.store.get(targetId!)).toBeUndefined();
    const monoGroup = s.store.get(monoId!) as GroupNode;
    const monoChild = s.store.children(monoGroup.id)[0] as RectNode;
    const monoBox = s.editor.geometry.worldBounds(monoGroup);
    expect(monoBox.w).toBeCloseTo(64, 1);
    expect(monoBox.h).toBeCloseTo(32, 1);
    expect(rectCenter(monoBox).x).toBeCloseTo(132, 1);
    expect(rectCenter(monoBox).y).toBeCloseTo(152, 1);
    expect(monoChild.fill).toEqual(solid(blue));
    expect(monoChild.stroke).toMatchObject({ color: orange, width: 3 });

    // 2. 多色 SVG 片段替换：等比适配尺寸但保留自身多彩配色
    const c1 = rgba(1, 0, 0);
    const c2 = rgba(0, 1, 0);
    const multiFragment = makeSvgFragment('color-icon', (parent) => [
      createNode('rect', {
        parent,
        index: 'a0',
        seq: 1,
        transform: translation(0, 0),
        size: [10, 20],
        fill: solid(c1),
        stroke: null,
        cornerRadius: 0,
      }),
      createNode('rect', {
        parent,
        index: 'a1',
        seq: 2,
        transform: translation(10, 0),
        size: [10, 20],
        fill: solid(c2),
        stroke: null,
        cornerRadius: 0,
      }),
    ]);
    const [multiId] = await replaceNodeWithFragment(s.editor, monoId!, multiFragment);
    const multiKids = s.store.children(multiId!) as RectNode[];
    expect(multiKids[0]!.fill).toEqual(solid(c1));
    expect(multiKids[1]!.fill).toEqual(solid(c2));
    // 等比适配进 64×32 框 → 32×32
    const multiBox = s.editor.geometry.worldBounds(s.store.get(multiId!)!);
    expect(multiBox.w).toBeCloseTo(32, 1);
    expect(multiBox.h).toBeCloseTo(32, 1);

    // 撤销两步回到最初的 target
    s.store.undo();
    expect(s.store.get(monoId!)).toBeDefined();
    s.store.undo();
    expect(s.store.get(targetId!)).toBeDefined();
  });

  it('选中多个图形时双击替换：selectedPhotoTargets / selectedIconTargets 筛出目标，一次事务全部替换并保留各自轮廓与尺寸', async () => {
    const red = rgba(0.9, 0.1, 0.1);
    const blue = rgba(0.1, 0.3, 0.9);
    const s = scene(ck, [
      [40, 40, 60, 60],
      [160, 40, 100, 50],
    ]);
    const [aId, bId] = s.rects;
    s.store.transact('setup', (tx) => {
      tx.update(aId!, { stroke: { color: red, width: 2 } });
      tx.update(bId!, { stroke: { color: blue, width: 5 } });
      tx.create(
        createNode('text', {
          id: 'txt',
          parent: s.board,
          index: s.store.indexOnTop(s.board),
          seq: 1,
          transform: translation(40, 140),
          size: [80, 24],
          text: 'Text',
          style: s.editor.defaultTextStyle,
          align: 'left',
          sizing: 'fixed',
          fill: solid(rgba(0, 0, 0)),
        }),
      );
    });
    s.store.sealHistory();

    // 同时选中两个形状和一个文本：筛出的可替换目标不含文本
    s.editor.select([aId!, bId!, 'txt']);
    expect(selectedPhotoTargets(s.editor).map((n) => n.id)).toEqual([aId, bId]);
    expect(selectedIconTargets(s.editor).map((n) => n.id)).toEqual([aId, bId]);

    // 批量本机图标替换：一次撤销事务里两个图形各按各自尺寸与轮廓替换
    s.editor.commands.run('icon.replace', {
      targetIds: selectedIconTargets(s.editor).map((n) => n.id),
      name: 'circle',
      node: CIRCLE_ICON,
    });
    expect(s.store.get(aId!)).toBeUndefined();
    expect(s.store.get(bId!)).toBeUndefined();
    expect(s.store.get('txt')).toBeDefined();
    expect(s.editor.selection).toHaveLength(2);

    const [repA, repB] = s.editor.selection.map((id) => s.store.get(id) as PathNode);
    expect(s.editor.geometry.worldBounds(repA!).w).toBeCloseTo(60, 1);
    expect(repA!.stroke).toMatchObject({ color: red, width: 2 });
    expect(s.editor.geometry.worldBounds(repB!).w).toBeCloseTo(50, 1);
    expect(repB!.stroke).toMatchObject({ color: blue, width: 5 });

    // 再用在线 SVG 片段一次性批量替换这两个新图标，各自继承各自的轮廓
    const strokeFragment = makeSvgFragment('svg-icon', (parent) => [
      createNode('rect', {
        parent,
        index: 'a0',
        seq: 1,
        transform: translation(0, 0),
        size: [20, 20],
        fill: null,
        stroke: { color: rgba(0, 0, 0), width: 2 },
        cornerRadius: 0,
      }),
    ]);
    const svgIds = await replaceNodesWithFragment(s.editor, s.editor.selection, strokeFragment);
    expect(svgIds).toHaveLength(2);
    const [svgA, svgB] = svgIds.map((id) => s.store.children(id)[0] as RectNode);
    expect(svgA!.stroke).toMatchObject({ color: red, width: 2 });
    expect(svgB!.stroke).toMatchObject({ color: blue, width: 5 });

    // 撤销两步回到最初的两个矩形
    s.store.undo();
    expect(s.store.get(repA!.id)).toBeDefined();
    s.store.undo();
    expect(s.store.get(aId!)).toBeDefined();
    expect(s.store.get(bId!)).toBeDefined();
  });
});
