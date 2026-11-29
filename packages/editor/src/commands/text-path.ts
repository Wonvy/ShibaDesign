import {
  createNode,
  invert,
  keyBetween,
  multiply,
  nextSeq,
  rgba,
  translation,
  worldTransform,
  type Anchor,
  type Matrix,
  type SceneNode,
  type Subpath,
  type TextNode,
} from '@shiba/core';
import { TextPathPlacer, pathGeometry } from '@shiba/renderer';
import type { Editor } from '../editor';
import { flippedTextPath } from '../text-path-handles';
import type { Command } from './command';

/**
 * 沿路径排列（见 core 的 TextNode.onPath）。
 *
 * 选中一段文字和一个形状（路径、矩形、椭圆、多边形、星形、直线都行），文字沿着形状的轮廓排：
 * 轮廓换算到文字的本地坐标存进文字里，形状本身删掉，一步撤销。轮廓从哪里开始、往哪个方向走就是形状画出来的样子，
 * 起点可以在文本面板里往后挪。取消时把路径放回来（没有填充、细线描边），文字回到普通的横排，第一行的基线起点落在路径的起点上
 */

/** 选中的是不是正好一段文字加一个能当路径的形状 */
function pairOf(editor: Editor): { text: TextNode; shape: SceneNode } | null {
  const nodes = editor.selectedNodes();
  if (nodes.length !== 2) return null;
  const text = nodes.find((n): n is TextNode => n.type === 'text');
  const shape = nodes.find((n) => n !== text && SHAPES.has(n.type));
  return text && shape ? { text, shape } : null;
}

const SHAPES = new Set<SceneNode['type']>(['path', 'rect', 'ellipse', 'polygon']);

function transformAnchor(a: Anchor, m: Matrix): Anchor {
  const at = (x: number, y: number): [number, number] => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
  const [x, y] = at(a.x, a.y);
  const [inX, inY] = at(a.inX, a.inY);
  const [outX, outY] = at(a.outX, a.outY);
  return { ...a, x, y, inX, inY, outX, outY };
}

function transformSubpaths(subpaths: readonly Subpath[], m: Matrix): Subpath[] {
  return subpaths.map((sub) => ({ closed: sub.closed, anchors: sub.anchors.map((a) => transformAnchor(a, m)) }));
}

export const placeTextOnPath: Command = {
  id: 'text.onPath',
  enabled: (editor) => pairOf(editor) !== null,
  run(editor) {
    const pair = pairOf(editor);
    if (!pair) return;
    const { text, shape } = pair;
    const { store } = editor;
    const geometry = pathGeometry(editor.ck, editor.geometry.outlineOf(shape));
    const inverse = invert(worldTransform(store, text.id));
    if (!geometry || !inverse) return;
    // 形状的轮廓（相对它外框的左上角）→ 形状的本地坐标 → 画布 → 文字的本地坐标
    const m = multiply(inverse, multiply(worldTransform(store, shape.id), translation(geometry.box.x, geometry.box.y)));
    const subpaths = transformSubpaths(geometry.subpaths, m);
    // 闭合的路径（圆、矩形）：让第一行的正中落在路径最高的地方，字在上边从左往右读；不闭合的从起点开始
    let offset: number | undefined;
    if (subpaths[0]?.closed) {
      const placer = new TextPathPlacer(editor.ck, { subpaths });
      const width = editor.textLayouts.get({ ...text, onPath: undefined }).lines[0]?.width ?? 0;
      const start = placer.topDistance() - width / 2;
      offset = placer.length > 0 ? ((start % placer.length) + placer.length) % placer.length : undefined;
      placer.dispose();
    }
    store.transact('text on path', (tx) => {
      tx.update(text.id, { onPath: offset ? { subpaths, offset } : { subpaths } });
      tx.remove(shape.id);
    });
    editor.select([text.id]);
  },
};

export const releaseTextPath: Command = {
  id: 'text.releasePath',
  enabled: (editor) => editor.selectedNodes().some((n) => n.type === 'text' && n.onPath !== undefined),
  run(editor) {
    const { store } = editor;
    const texts = editor.selectedNodes().filter((n): n is TextNode => n.type === 'text' && n.onPath !== undefined);
    if (texts.length === 0) return;
    const created: string[] = [];
    store.transact('release text path', (tx) => {
      for (const text of texts) {
        const subpaths = text.onPath!.subpaths;
        const points = subpaths.flatMap((sub) =>
          sub.anchors.flatMap((a) => [a.x, a.inX, a.outX].map((x, i) => [x, [a.y, a.inY, a.outY][i]!])),
        );
        const xs = points.map((p) => p[0]!);
        const ys = points.map((p) => p[1]!);
        const box = {
          x: Math.min(...xs),
          y: Math.min(...ys),
          w: Math.max(...xs) - Math.min(...xs),
          h: Math.max(...ys) - Math.min(...ys),
        };
        // 放回来的路径插在文字的正下面
        const siblings = text.parent ? store.children(text.parent) : [];
        const below = siblings[siblings.findIndex((n) => n.id === text.id) - 1];
        const path = tx.create(
          createNode('path', {
            parent: text.parent,
            index: keyBetween(below?.index ?? null, text.index),
            seq: nextSeq(store, 'path'),
            transform: multiply(text.transform, translation(box.x, box.y)),
            size: [Math.max(box.w, 1), Math.max(box.h, 1)],
            subpaths: transformSubpaths(subpaths, translation(-box.x, -box.y)),
            fillRule: 'nonzero',
            fill: null,
            stroke: { color: rgba(0.6, 0.6, 0.6), width: 1 },
          }),
        );
        created.push(path.id);
        // 文字回到横排：第一行基线的起点放在路径的起点上
        const start = subpaths[0]?.anchors[0];
        const baseline = editor.textLayouts.get({ ...text, onPath: undefined }).lines[0]?.baseline ?? 0;
        tx.update(text.id, {
          onPath: undefined,
          transform: start ? multiply(text.transform, translation(start.x, start.y - baseline)) : text.transform,
        });
      }
    });
    editor.select([...texts.map((t) => t.id), ...created]);
  },
};

/** 把选中的沿路径排列的文字翻到路径的另一边（见 TextPath.flip），第一行的正中还在原来的位置，一步撤销 */
export const flipTextPath: Command = {
  id: 'text.flipPath',
  enabled: (editor) => editor.selectedNodes().some((n) => n.type === 'text' && n.onPath !== undefined),
  run(editor) {
    const texts = editor.selectedNodes().filter((n): n is TextNode => n.type === 'text' && n.onPath !== undefined);
    if (texts.length === 0) return;
    editor.store.transact('text path flip', (tx) => {
      for (const text of texts) {
        const onPath = flippedTextPath(editor, text);
        if (onPath) tx.update(text.id, { onPath });
      }
    });
  },
};
