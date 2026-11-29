/**
 * 约束：画框、画板改大小时，里面的对象怎么跟着变（做界面时常用：按钮靠右下角、标题栏左右拉伸）。
 * 每个方向一个：靠左（上）、靠右（下）、左右（上下）都靠、居中、按比例。省略等于靠左靠上，也就是以前的行为：
 * 容器改大小，里面的东西不动
 */

export const H_CONSTRAINTS = ['left', 'right', 'leftRight', 'center', 'scale'] as const;
export const V_CONSTRAINTS = ['top', 'bottom', 'topBottom', 'center', 'scale'] as const;
export type HConstraint = (typeof H_CONSTRAINTS)[number];
export type VConstraint = (typeof V_CONSTRAINTS)[number];

export interface Constraints {
  h: HConstraint;
  v: VConstraint;
}

export const DEFAULT_CONSTRAINTS: Constraints = { h: 'left', v: 'top' };

export function isConstraints(value: unknown): value is Constraints {
  if (typeof value !== 'object' || value === null) return false;
  const { h, v } = value as Record<string, unknown>;
  return (H_CONSTRAINTS as readonly unknown[]).includes(h) && (V_CONSTRAINTS as readonly unknown[]).includes(v);
}

/** 两个方向的约束统一成"靠起点、靠终点、两头都靠、居中、按比例" */
function axisMode(mode: HConstraint | VConstraint): 'start' | 'end' | 'both' | 'center' | 'scale' {
  switch (mode) {
    case 'left':
    case 'top':
      return 'start';
    case 'right':
    case 'bottom':
      return 'end';
    case 'leftRight':
    case 'topBottom':
      return 'both';
    default:
      return mode;
  }
}

/**
 * 一个方向上：容器的长度从 oldParent 变成 newParent 时，对象在容器里的起点和长度。
 * 靠起点不动；靠终点保持到终点的距离；两头都靠保持两边的距离（长度跟着变，至少 1）；
 * 居中保持中心到容器中心的距离；按比例起点和长度都乘上比例
 */
export function constrainAxis(
  mode: HConstraint | VConstraint,
  start: number,
  length: number,
  oldParent: number,
  newParent: number,
): { start: number; length: number } {
  const delta = newParent - oldParent;
  switch (axisMode(mode)) {
    case 'start':
      return { start, length };
    case 'end':
      return { start: start + delta, length };
    case 'both':
      return { start, length: Math.max(1, length + delta) };
    case 'center':
      return { start: start + delta / 2, length };
    case 'scale': {
      const k = oldParent > 0 ? newParent / oldParent : 1;
      return { start: start * k, length: length * k };
    }
  }
}

/**
 * 容器上有列（行）网格时按列算约束（Figma 的做法）：对象占着的那几列——从它的起点落在（或者之后的）第一列，
 * 到终点落在（或者之前的）最后一列——当作它的容器，约束相对这几列算。容器改大小时拉伸的列跟着变宽，
 * 占两列的按钮改完还是正好占两列。对象一列都不碰（整个在边距或者列间隔里）时返回 null，照旧按整个容器算。
 * @param oldBands 容器原来的大小下每一列的起点和宽度（core 的 stripeBands），newBands 是新大小下的，列数一样
 */
export function constrainAxisInBands(
  mode: HConstraint | VConstraint,
  start: number,
  length: number,
  oldBands: readonly { start: number; size: number }[],
  newBands: readonly { start: number; size: number }[],
): { start: number; length: number } | null {
  if (oldBands.length === 0 || oldBands.length !== newBands.length) return null;
  const eps = 1e-6;
  const end = start + length;
  const first = oldBands.findIndex((b) => b.start + b.size > start + eps);
  let last = -1;
  for (let i = oldBands.length - 1; i >= 0; i--) {
    if (oldBands[i]!.start < end - eps) {
      last = i;
      break;
    }
  }
  if (first < 0 || last < first) return null;
  const oldFrom = oldBands[first]!.start;
  const oldTo = oldBands[last]!.start + oldBands[last]!.size;
  const newFrom = newBands[first]!.start;
  const newTo = newBands[last]!.start + newBands[last]!.size;
  const r = constrainAxis(mode, start - oldFrom, length, oldTo - oldFrom, newTo - newFrom);
  return { start: newFrom + r.start, length: r.length };
}

/** 画在画布上的一段约束线（容器的本地坐标）：从 from 到 to；dotted 是按比例；tick 是居中时容器中线上的短竖（横）线 */
export interface ConstraintGuide {
  from: { x: number; y: number };
  to: { x: number; y: number };
  style: 'dashed' | 'dotted' | 'tick';
}

/**
 * 选中对象时画出它的约束（Figma 的做法），一眼看出容器改大小时它会怎么跟着变：
 * 靠左就从容器的左边到对象的左边画一段虚线（画在对象竖直方向的中间），靠右画到右边，左右都靠两边都画，
 * 按比例两边都画成点线；居中在容器的竖中线上画一小段竖线，中线和对象中心不重合时再连一段虚线。上下同理。
 * @param box 对象在容器本地坐标里的外接框
 * @param size 容器的宽高
 */
export function constraintGuides(
  box: { x: number; y: number; w: number; h: number },
  size: readonly [number, number],
  constraints: Constraints,
): ConstraintGuide[] {
  const out: ConstraintGuide[] = [];
  const [w, h] = size;
  const midY = box.y + box.h / 2;
  const midX = box.x + box.w / 2;
  const horizontal = (x1: number, x2: number, style: ConstraintGuide['style']): void => {
    if (Math.abs(x2 - x1) > 1e-6) out.push({ from: { x: x1, y: midY }, to: { x: x2, y: midY }, style });
  };
  const vertical = (y1: number, y2: number, style: ConstraintGuide['style']): void => {
    if (Math.abs(y2 - y1) > 1e-6) out.push({ from: { x: midX, y: y1 }, to: { x: midX, y: y2 }, style });
  };
  const hMode = axisMode(constraints.h);
  if (hMode === 'start' || hMode === 'both') horizontal(0, box.x, 'dashed');
  if (hMode === 'end' || hMode === 'both') horizontal(box.x + box.w, w, 'dashed');
  if (hMode === 'scale') {
    horizontal(0, box.x, 'dotted');
    horizontal(box.x + box.w, w, 'dotted');
  }
  if (hMode === 'center') {
    const tick = Math.min(box.h / 2, 8);
    out.push({ from: { x: w / 2, y: midY - tick }, to: { x: w / 2, y: midY + tick }, style: 'tick' });
    horizontal(w / 2, midX, 'dashed');
  }
  const vMode = axisMode(constraints.v);
  if (vMode === 'start' || vMode === 'both') vertical(0, box.y, 'dashed');
  if (vMode === 'end' || vMode === 'both') vertical(box.y + box.h, h, 'dashed');
  if (vMode === 'scale') {
    vertical(0, box.y, 'dotted');
    vertical(box.y + box.h, h, 'dotted');
  }
  if (vMode === 'center') {
    const tick = Math.min(box.w / 2, 8);
    out.push({ from: { x: midX - tick, y: h / 2 }, to: { x: midX + tick, y: h / 2 }, style: 'tick' });
    vertical(h / 2, midY, 'dashed');
  }
  return out;
}
