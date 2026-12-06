import {
  PATH_CLOSE,
  PATH_CUBIC,
  PATH_LINE,
  PATH_MOVE,
  PATH_QUAD,
  createNode,
  descendants,
  hasShapeStyle,
  nextSeq,
  rectCenter,
  toSubpaths,
  translation,
  type BaseNode,
  type Color,
  type DocStore,
  type Fill,
  type ImageFill,
  type NodeId,
  type Point,
  type Rect,
  type SceneNode,
  type Stroke,
  type Transaction,
} from '@shiba/core';
import { fromPathData, toPathData } from '@shiba/renderer';
import type { Editor } from '../editor';
import { DEFAULT_STROKE, localOrigin } from '../ops';
import { pruneAnimations } from './animation';
import type { Command } from './command';

/**
 * 插入图标：图标库（lucide，ISC 许可）的一个图标变成一条普通的钢笔路径，之后可以改锚点、改颜色粗细。
 * 图标是 24 × 24 的画布上几段描边（path、circle、rect、line、polyline、polygon、ellipse），
 * 合成一条有多段子路径的路径，描边是圆头圆角、没有填充，和图标库里的样子一样
 */

/** 图标库的数据格式：[标签名, 属性][]，属性里的数可能写成字符串 */
export type IconNode = readonly (readonly [string, Readonly<Record<string, unknown>>, ...unknown[]])[];

export interface InsertIconArgs {
  name: string;
  node: IconNode;
  /** 放在哪里（世界坐标，图标的中心）；省略时放在当前画板中间或视口中间 */
  at?: Point;
  /** 边长，默认 48（图标库原来是 24，线宽 2，一起放大一倍） */
  size?: number;
  /** 线宽，按图标原来 24 的画布算（和图标库里的粗细一个意思），默认 2；放上去的实际线宽跟着边长按比例变 */
  strokeWidth?: number;
}

export interface ReplaceIconArgs {
  targetId?: NodeId;
  /** 同时替换多个选中的图形（比如选中多个图标后双击新图标） */
  targetIds?: readonly NodeId[];
  name: string;
  node: IconNode;
  /** 原目标没有轮廓时按图标 24 画布算的默认线宽 */
  strokeWidth?: number;
}

/** 从原图标/图形提取出来的外观：轮廓（描边）和填充（不含图片填充） */
export interface IconTargetStyle {
  stroke: Stroke | null;
  fill: Exclude<Fill, ImageFill> | null;
  /** 轮廓是不是来自路径节点（原目标是直角形状时给线条图标用圆头圆角更自然） */
  fromPath: boolean;
}

/** 从原目标节点（单图形或纯图形编组）里提取轮廓与填充样式 */
export function extractTargetStyle(store: DocStore, target: SceneNode): IconTargetStyle {
  const nodes = [target, ...descendants(store, target.id)].filter((n) => n.visible);
  let stroke: Stroke | null = null;
  let fill: Exclude<Fill, ImageFill> | null = null;
  let fromPath = false;
  for (const node of nodes) {
    if (!hasShapeStyle(node)) continue;
    if (!stroke && node.stroke) {
      // 去掉开放路径箭头，免得替换图标后长出箭头
      const { arrowStart: _as, arrowEnd: _ae, arrowScale: _ak, ...clean } = node.stroke;
      stroke = clean;
      fromPath = node.type === 'path';
    }
    if (!fill && node.fill && node.fill.type !== 'image') {
      fill = node.fill;
    }
    if (stroke && fill) break;
  }
  return { stroke, fill, fromPath };
}

/** 替换节点时从原节点继承的通用视觉/布局属性（不透明度、混合模式、阴影效果、约束、自动布局设置、交互、导出） */
export function inheritedTraits(target: SceneNode): Partial<BaseNode> {
  return {
    opacity: target.opacity,
    blendMode: target.blendMode,
    ...(target.constraints ? { constraints: target.constraints } : {}),
    ...(target.effects ? { effects: target.effects } : {}),
    ...(target.effectStyle ? { effectStyle: target.effectStyle } : {}),
    ...(target.layoutSizing ? { layoutSizing: target.layoutSizing } : {}),
    ...(target.layoutIgnore !== undefined ? { layoutIgnore: target.layoutIgnore } : {}),
    ...(target.layoutLimits ? { layoutLimits: target.layoutLimits } : {}),
    ...(target.interactions ? { interactions: target.interactions } : {}),
    ...(target.scrollFixed !== undefined ? { scrollFixed: target.scrollFixed } : {}),
    ...(target.exports ? { exports: target.exports } : {}),
  };
}

/** 计算把源包围盒等比放进目标包围盒（最大边贴合、保持宽高比不变形）的缩放系数 */
export function fitScale(target: Rect, source: Rect): number {
  if (target.w > 0.5 && target.h > 0.5 && source.w > 0.5 && source.h > 0.5) {
    return Math.min(target.w / source.w, target.h / source.h);
  }
  return Math.max(target.w, target.h, 1) / Math.max(source.w, source.h, 1);
}

function colorKey(color: Color): string {
  return `${Math.round(color.r * 255)},${Math.round(color.g * 255)},${Math.round(color.b * 255)},${Math.round(color.a * 255)}`;
}

/** 构造替换后的轮廓描边：原目标是路径时保留原端点拐角，否则保留新图标原本的端点拐角（默认圆头圆角） */
function adaptedStroke(
  source: Stroke,
  fromPath: boolean,
  fallbackCap?: Stroke['cap'],
  fallbackJoin?: Stroke['join'],
): Stroke {
  return {
    ...source,
    cap: fromPath ? (source.cap ?? fallbackCap ?? 'round') : (fallbackCap ?? 'round'),
    join: fromPath ? (source.join ?? fallbackJoin ?? 'round') : (fallbackJoin ?? 'round'),
  };
}

/**
 * 把原图标的轮廓与颜色样式套到新插入的图标节点树上（给在线 SVG 图标替换用）：
 * - 单色图标：有描边的节点自动继承原轮廓（或原填充色）；有填充的节点自动继承原填充（原目标只有轮廓时用轮廓色作填充，原目标同时有填充和轮廓时轮廓也一起套上）；
 * - 多色彩色图标：保留自身多彩配色，只在其本身也是描边型且原目标有轮廓时同步线宽。
 */
export function applyIconStyleToTree(tx: Transaction, store: DocStore, rootId: NodeId, style: IconTargetStyle): void {
  if (!style.stroke && !style.fill) return;
  const root = tx.get(rootId);
  if (!root) return;
  const shapes = [root, ...descendants(store, rootId)].filter(
    (n): n is SceneNode & { fill: Fill | null; stroke: Stroke | null } => n.visible && hasShapeStyle(n),
  );
  if (shapes.length === 0) return;

  const colors = new Set<string>();
  let hasGradient = false;
  for (const node of shapes) {
    if (node.fill) {
      if (node.fill.type === 'solid') colors.add(colorKey(node.fill.color));
      else if (node.fill.type === 'gradient') hasGradient = true;
    }
    if (node.stroke) {
      if (node.stroke.gradient) hasGradient = true;
      else colors.add(colorKey(node.stroke.color));
    }
  }
  const monochrome = !hasGradient && colors.size <= 1;

  for (const node of shapes) {
    if (!monochrome) {
      if (style.stroke && node.stroke && !node.fill) {
        tx.update(node.id, { stroke: { ...node.stroke, width: style.stroke.width } });
      }
      continue;
    }

    let nextFill: Fill | null = node.fill;
    let nextStroke: Stroke | null = node.stroke;

    if (node.stroke) {
      if (style.stroke) {
        nextStroke = adaptedStroke(style.stroke, style.fromPath, node.stroke.cap, node.stroke.join);
      } else if (style.fill?.type === 'solid') {
        nextStroke = {
          ...node.stroke,
          color: style.fill.color,
          ...(style.fill.colorStyle ? { colorStyle: style.fill.colorStyle } : {}),
        };
      } else if (style.fill?.type === 'gradient') {
        nextStroke = {
          ...node.stroke,
          color: style.fill.stops[0]?.color ?? node.stroke.color,
          gradient: style.fill,
        };
      }
    }

    if (node.fill && node.fill.type !== 'image') {
      if (style.fill) {
        nextFill = style.fill;
        // 原目标既有填充又有轮廓：面型图标一并继承轮廓
        if (style.stroke && !nextStroke) {
          nextStroke = adaptedStroke(style.stroke, style.fromPath);
        }
      } else if (style.stroke) {
        // 原目标只有轮廓没有填充：面型图标继承轮廓颜色（含渐变/颜色样式）
        nextFill = style.stroke.gradient
          ? style.stroke.gradient
          : {
              type: 'solid',
              color: style.stroke.color,
              ...(style.stroke.colorStyle ? { colorStyle: style.stroke.colorStyle } : {}),
            };
      }
    }

    if (nextFill !== node.fill || nextStroke !== node.stroke) {
      tx.update(node.id, { fill: nextFill, stroke: nextStroke });
    }
  }
}

/** 图标库的画布边长和线宽 */
const ICON_BOX = 24;
const ICON_STROKE = 2;
const DEFAULT_SIZE = 48;

const num = (attrs: Readonly<Record<string, unknown>>, key: string, fallback = 0): number => {
  const value = Number(attrs[key]);
  return Number.isFinite(value) ? value : fallback;
};

/** 一个图标的路径数据（core 的 path-data 格式），已经缩放到 size */
export function iconPathData(editor: Editor, node: IconNode, size: number): number[] {
  const { ck } = editor;
  const scale = size / ICON_BOX;
  const data: number[] = [];
  for (const [tag, attrs] of node) {
    let path = null;
    if (tag === 'path' && typeof attrs.d === 'string') {
      path = ck.Path.MakeFromSVGString(attrs.d);
    } else {
      const builder = new ck.PathBuilder();
      if (tag === 'circle') {
        const r = num(attrs, 'r');
        builder.addOval(ck.XYWHRect(num(attrs, 'cx') - r, num(attrs, 'cy') - r, r * 2, r * 2));
      } else if (tag === 'ellipse') {
        const rx = num(attrs, 'rx');
        const ry = num(attrs, 'ry');
        builder.addOval(ck.XYWHRect(num(attrs, 'cx') - rx, num(attrs, 'cy') - ry, rx * 2, ry * 2));
      } else if (tag === 'rect') {
        const rect = ck.XYWHRect(num(attrs, 'x'), num(attrs, 'y'), num(attrs, 'width'), num(attrs, 'height'));
        const rx = num(attrs, 'rx', num(attrs, 'ry'));
        const ry = num(attrs, 'ry', rx);
        if (rx > 0 || ry > 0) builder.addRRect(ck.RRectXY(rect, rx, ry));
        else builder.addRect(rect);
      } else if (tag === 'line') {
        builder.moveTo(num(attrs, 'x1'), num(attrs, 'y1'));
        builder.lineTo(num(attrs, 'x2'), num(attrs, 'y2'));
      } else if ((tag === 'polyline' || tag === 'polygon') && typeof attrs.points === 'string') {
        const values = attrs.points
          .trim()
          .split(/[\s,]+/)
          .map(Number)
          .filter(Number.isFinite);
        for (let i = 0; i + 1 < values.length; i += 2) {
          if (i === 0) builder.moveTo(values[i]!, values[i + 1]!);
          else builder.lineTo(values[i]!, values[i + 1]!);
        }
        if (tag === 'polygon') builder.close();
      }
      path = builder.detach();
      builder.delete();
    }
    if (!path) continue;
    data.push(...scalePathData(toPathData(ck, path), scale));
    path.delete();
  }
  return data;
}

/** 路径数据里的坐标都乘上 scale（命令编号不动） */
function scalePathData(data: readonly number[], scale: number): number[] {
  const counts: Record<number, number> = {
    [PATH_MOVE]: 2,
    [PATH_LINE]: 2,
    [PATH_CUBIC]: 6,
    [PATH_QUAD]: 4,
    [PATH_CLOSE]: 0,
  };
  const out: number[] = [];
  for (let i = 0; i < data.length;) {
    const command = data[i]!;
    const count = counts[command];
    if (count === undefined) break;
    out.push(command);
    for (let k = 1; k <= count; k++) out.push(data[i + k]! * scale);
    i += count + 1;
  }
  return out;
}

/** 在画布上放一个图标，返回新路径的 id；图标里什么都画不出来时返回 null */
export function insertIconNode(editor: Editor, args: InsertIconArgs): NodeId | null {
  const { store } = editor;
  const size = args.size ?? DEFAULT_SIZE;
  const subpaths = toSubpaths(iconPathData(editor, args.node, size));
  if (subpaths.length === 0) return null;
  const at = args.at ?? editor.defaultInsertPoint();
  const box = { x: at.x - size / 2, y: at.y - size / 2, w: size, h: size };
  const container = editor.containerAt(at).id;
  const origin = localOrigin(store, container, box);
  const stroke: Stroke = {
    color: DEFAULT_STROKE,
    width: ((args.strokeWidth ?? ICON_STROKE) * size) / ICON_BOX,
    cap: 'round',
    join: 'round',
  };
  const node = createNode('path', {
    parent: container,
    index: store.indexOnTop(container),
    seq: nextSeq(store, 'path'),
    name: args.name,
    transform: translation(origin.x, origin.y),
    size: [size, size],
    subpaths,
    fillRule: 'nonzero',
    fill: null,
    stroke,
  });
  store.transact('insert icon', (tx) => tx.create(node));
  store.sealHistory();
  return node.id;
}

export const insertIcon: Command<InsertIconArgs> = {
  id: 'icon.insert',
  run(editor, args) {
    const id = insertIconNode(editor, args);
    if (id) editor.select([id]);
  },
};

/**
 * 用本机 lucide 图标替换画布上的一个或多个目标图形/原图标：
 * - 每个目标分别等比缩放到和自己原尺寸一样并居中对齐；
 * - 保持原来的父容器、图层顺序和通用视觉/布局属性；
 * - 原目标有轮廓则自动继承原轮廓（颜色、线宽、虚线、样式链接等），无轮廓有填充时继承填充色；
 * - 全部替换在一步撤销里完成，返回新生成的节点 id 列表。
 */
export function replaceIconNodes(editor: Editor, args: ReplaceIconArgs): NodeId[] {
  const { store, ck } = editor;
  const ids = args.targetIds ?? (args.targetId ? [args.targetId] : []);
  const targets = ids.map((id) => store.get(id)).filter((node): node is SceneNode => Boolean(node && node.parent));
  if (targets.length === 0) return [];

  const unitData = iconPathData(editor, args.node, ICON_BOX);
  if (unitData.length === 0) return [];

  // 算出单位图标路径的实际紧包围盒，用完立刻释放 CanvasKit Path
  const tempPath = fromPathData(ck, unitData);
  const b = tempPath.computeTightBounds();
  tempPath.delete();
  const rawBox: Rect =
    Number.isFinite(b[0]) && b[2]! >= b[0]!
      ? { x: b[0]!, y: b[1]!, w: b[2]! - b[0]!, h: b[3]! - b[1]! }
      : { x: 0, y: 0, w: ICON_BOX, h: ICON_BOX };

  let seq = nextSeq(store, 'path');
  const pairs: { removeId: NodeId; node: SceneNode }[] = [];

  for (const target of targets) {
    const targetBox = editor.geometry.worldBounds(target);
    const k = fitScale(targetBox, rawBox);
    const size = ICON_BOX * k;
    const subpaths = toSubpaths(scalePathData(unitData, k));
    if (subpaths.length === 0) continue;

    const targetCenter = rectCenter(targetBox);
    const localCx = (rawBox.x + rawBox.w / 2) * k;
    const localCy = (rawBox.y + rawBox.h / 2) * k;
    const origin = localOrigin(store, target.parent!, {
      x: targetCenter.x - localCx,
      y: targetCenter.y - localCy,
      w: size,
      h: size,
    });

    const style = extractTargetStyle(store, target);
    const defaultWidth = ((args.strokeWidth ?? ICON_STROKE) * size) / ICON_BOX;
    let stroke: Stroke;
    if (style.stroke) {
      stroke = adaptedStroke(style.stroke, style.fromPath);
    } else if (style.fill?.type === 'solid') {
      stroke = {
        color: style.fill.color,
        ...(style.fill.colorStyle ? { colorStyle: style.fill.colorStyle } : {}),
        width: defaultWidth,
        cap: 'round',
        join: 'round',
      };
    } else if (style.fill?.type === 'gradient') {
      stroke = {
        color: style.fill.stops[0]?.color ?? DEFAULT_STROKE,
        gradient: style.fill,
        width: defaultWidth,
        cap: 'round',
        join: 'round',
      };
    } else {
      stroke = {
        color: DEFAULT_STROKE,
        width: defaultWidth,
        cap: 'round',
        join: 'round',
      };
    }

    const node = createNode('path', {
      ...inheritedTraits(target),
      parent: target.parent,
      index: target.index,
      seq: seq++,
      name: args.name,
      transform: translation(origin.x, origin.y),
      size: [size, size],
      subpaths,
      fillRule: 'nonzero',
      fill: null,
      stroke,
    });
    pairs.push({ removeId: target.id, node });
  }

  if (pairs.length === 0) return [];
  store.transact('replace icon', (tx) => {
    for (const { removeId, node } of pairs) {
      if (!tx.get(removeId)) continue;
      tx.create(node);
      tx.remove(removeId);
    }
    pruneAnimations(tx, store);
  });
  store.sealHistory();
  return pairs.map((p) => p.node.id);
}

/** 替换单个目标图形的快捷封装 */
export function replaceIconNode(editor: Editor, args: ReplaceIconArgs): NodeId | null {
  return replaceIconNodes(editor, args)[0] ?? null;
}

export const replaceIcon: Command<ReplaceIconArgs> = {
  id: 'icon.replace',
  enabled: (editor, args) => {
    const ids = args?.targetIds ?? (args?.targetId ? [args.targetId] : []);
    return ids.some((id) => Boolean(editor.store.get(id)?.parent));
  },
  run(editor, args) {
    const created = replaceIconNodes(editor, args);
    if (created.length > 0) {
      editor.setTool('select');
      editor.select(created);
    }
  },
};
