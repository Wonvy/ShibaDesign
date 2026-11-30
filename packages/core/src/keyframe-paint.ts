import { translation, multiply } from './matrix';
import type { Color, SceneNode } from './model';
import {
  MIN_KEY_GAP,
  MAX_TRACK_KEYS,
  SHAPE_PROPERTIES,
  ExpressionEvaluator,
  activeExpressions,
  easingFunction,
  samplePoints,
  scriptedProperty,
  tracksSource,
  type FrameOptions,
  type KeyEasing,
  type KeyframeTracks,
} from './keyframe-tracks';

/**
 * 关键帧里改"画出来的东西"的属性（#203）：颜色、真的宽高（圆角、描边不跟着放大）、圆角。
 * 挪动、缩放、旋转、不透明度在播放器里是图层的 CSS 变换和透明度；这几样改的是图层里面画的东西，
 * 所以编译演示稿时按每秒 30 帧把对象在每一刻的样子各画一张，排成一列（"胶片"），播放时按时刻一格一格地换
 * （见 paintFrames、apps/web/src/present/compile.ts 的 strip、播放器的 cells）。画布上直接按那一刻改节点再画（paintNode）。
 *
 * - 宽高、圆角、描边的粗细是数，和别的属性一样记在 tracks 里（width、height、cornerRadius、strokeWidth），
 *   都是相对原来的样子加多少，宽高以中心为准往两边长；
 * - 颜色记在 colorTracks 里：fill 是填充或文字的颜色，stroke 是描边的颜色（#205），每个关键帧是那一刻的颜色。
 */

export const COLOR_PROPERTIES = ['fill', 'stroke'] as const;
export type ColorProperty = (typeof COLOR_PROPERTIES)[number];

/** 颜色轨道上的一个关键帧 */
export interface ColorKey {
  /** 在这条动画里的位置，0–1 */
  at: number;
  value: Color;
  /** 到下一帧怎么过渡，省略是 easeInOut */
  easing?: KeyEasing;
}

export type ColorTracks = { readonly [P in ColorProperty]?: readonly ColorKey[] };

/** 这几样属性在某一刻的样子：宽高、圆角、描边粗细是加多少，fill、stroke 是颜色（没有颜色轨道时省略） */
export interface LayerPaint {
  width: number;
  height: number;
  cornerRadius: number;
  /** 描边的粗细加多少；省略是 0 */
  strokeWidth?: number;
  fill?: Color;
  stroke?: Color;
}

/** 一个对象能动哪几样 */
export interface PaintSupport {
  /** 宽高：形状、画框，固定宽度的文本 */
  size: boolean;
  /** 圆角：矩形、画框、多边形 */
  cornerRadius: boolean;
  /** 颜色：纯色填充的形状、文字 */
  fill: boolean;
  /** 描边的颜色、粗细：有描边的形状、文字（渐变描边只能改粗细） */
  stroke: boolean;
}

export function paintSupport(node: SceneNode | undefined): PaintSupport {
  if (!node) return { size: false, cornerRadius: false, fill: false, stroke: false };
  const size =
    node.type === 'rect' ||
    node.type === 'ellipse' ||
    node.type === 'polygon' ||
    node.type === 'frame' ||
    (node.type === 'text' && node.sizing === 'fixed' && !node.onPath);
  const cornerRadius = node.type === 'rect' || node.type === 'frame' || node.type === 'polygon';
  const fill = 'fill' in node && node.fill !== null && typeof node.fill === 'object' && node.fill.type === 'solid';
  const stroke = 'stroke' in node && node.stroke !== null && typeof node.stroke === 'object';
  return { size, cornerRadius, fill, stroke };
}

/** 对象原来的描边颜色（渐变描边、没有描边时 null） */
export function restStroke(node: SceneNode | undefined): Color | null {
  return node && 'stroke' in node && node.stroke && typeof node.stroke === 'object' && !node.stroke.gradient
    ? node.stroke.color
    : null;
}

/** 某个颜色属性原来的颜色 */
export function restColorOf(node: SceneNode | undefined, property: ColorProperty): Color | null {
  return property === 'stroke' ? restStroke(node) : restFill(node);
}

/** 对象原来的颜色（加颜色关键帧时，没有关键帧的地方用它） */
export function restFill(node: SceneNode | undefined): Color | null {
  return node && 'fill' in node && node.fill && typeof node.fill === 'object' && node.fill.type === 'solid'
    ? node.fill.color
    : null;
}

/**
 * 按某一刻的样子改一个节点（不进文档，只是画的时候用）：宽高以中心为准往两边长（变换跟着挪），圆角加上去（不小于 0），
 * 换颜色。这个对象不能动的那几样不管
 */
export function paintNode(node: SceneNode, paint: LayerPaint): SceneNode {
  const support = paintSupport(node);
  let next: SceneNode = node;
  if (support.size && (paint.width !== 0 || paint.height !== 0)) {
    const w = Math.max(0, node.size[0] + paint.width);
    const h = Math.max(0, node.size[1] + paint.height);
    const dx = (node.size[0] - w) / 2;
    const dy = (node.size[1] - h) / 2;
    next = { ...next, size: [w, h], transform: multiply(node.transform, translation(dx, dy)) } as SceneNode;
  }
  if (support.cornerRadius && paint.cornerRadius !== 0 && 'cornerRadius' in next) {
    const radius = (r: number): number => Math.max(0, r + paint.cornerRadius);
    const radii = 'cornerRadii' in next ? next.cornerRadii : undefined;
    next = {
      ...next,
      cornerRadius: radius(next.cornerRadius),
      ...(radii ? { cornerRadii: radii.map(radius) as [number, number, number, number] } : {}),
    } as SceneNode;
  }
  if (support.fill && paint.fill && 'fill' in next && next.fill && next.fill.type === 'solid') {
    next = { ...next, fill: { ...next.fill, color: paint.fill } } as SceneNode;
  }
  if (support.stroke && 'stroke' in next && next.stroke) {
    const width = paint.strokeWidth ?? 0;
    const color = paint.stroke && !next.stroke.gradient ? paint.stroke : null;
    if (width !== 0 || color) {
      next = {
        ...next,
        stroke: {
          ...next.stroke,
          ...(width !== 0 ? { width: Math.max(0, next.stroke.width + width) } : {}),
          ...(color ? { color } : {}),
        },
      } as SceneNode;
    }
  }
  return next;
}

// ───────────── 颜色轨道 ─────────────

export function tidyColorTrack(keys: readonly ColorKey[] | undefined): ColorKey[] {
  const sorted = [...(keys ?? [])]
    .filter((k) => Number.isFinite(k.at))
    .map((k) => ({ ...k, at: Math.min(1, Math.max(0, k.at)) }))
    .sort((a, b) => a.at - b.at);
  const out: ColorKey[] = [];
  for (const key of sorted) {
    if (out.length > 0 && key.at - out[out.length - 1]!.at < MIN_KEY_GAP) out[out.length - 1] = key;
    else out.push(key);
  }
  return out;
}

const mix = (a: number, b: number, t: number): number => a + (b - a) * t;

/** 颜色轨道在某个位置的颜色：两头延续，中间按前一帧的缓动在 RGB 和透明度上过渡 */
export function colorValueAt(keys: readonly ColorKey[] | undefined, at: number, rest: Color): Color {
  const list = keys ?? [];
  if (list.length === 0) return rest;
  if (at <= list[0]!.at) return list[0]!.value;
  const last = list[list.length - 1]!;
  if (at >= last.at) return last.value;
  let i = 0;
  while (i + 2 < list.length && list[i + 1]!.at <= at) i++;
  const a = list[i]!;
  const b = list[i + 1]!;
  const t = easingFunction(a.easing)(b.at > a.at ? (at - a.at) / (b.at - a.at) : 1);
  const clamp = (v: number): number => Math.min(1, Math.max(0, v));
  return {
    r: clamp(mix(a.value.r, b.value.r, t)),
    g: clamp(mix(a.value.g, b.value.g, t)),
    b: clamp(mix(a.value.b, b.value.b, t)),
    a: clamp(mix(a.value.a, b.value.a, t)),
  };
}

function withColorTrack(tracks: ColorTracks, property: ColorProperty, keys: readonly ColorKey[]): ColorTracks {
  const { [property]: _old, ...rest } = tracks;
  return keys.length > 0 ? { ...rest, [property]: keys } : rest;
}

/** 在某个位置记一个颜色：那里已经有一帧时改它，没有时加一帧（缓动照前一帧的） */
export function setColorKey(tracks: ColorTracks, property: ColorProperty, at: number, value: Color): ColorTracks {
  const keys = tidyColorTrack(tracks[property]);
  const position = Math.min(1, Math.max(0, at));
  const index = keys.findIndex((k) => Math.abs(k.at - position) < MIN_KEY_GAP);
  if (index >= 0)
    return withColorTrack(
      tracks,
      property,
      keys.map((k, i) => (i === index ? { ...k, value } : k)),
    );
  if (keys.length >= MAX_TRACK_KEYS) return tracks;
  const before = [...keys].reverse().find((k) => k.at < position);
  const key: ColorKey = { at: position, value, ...(before?.easing ? { easing: before.easing } : {}) };
  return withColorTrack(tracks, property, tidyColorTrack([...keys, key]));
}

/** 改一个颜色关键帧：位置不越过两边的帧 */
export function updateColorKey(
  tracks: ColorTracks,
  property: ColorProperty,
  index: number,
  patch: Partial<ColorKey>,
): ColorTracks {
  const keys = tidyColorTrack(tracks[property]);
  const key = keys[index];
  if (!key) return tracks;
  const next: ColorKey = { ...key, ...patch };
  if (patch.at !== undefined) {
    const lo = index > 0 ? keys[index - 1]!.at + MIN_KEY_GAP : 0;
    const hi = index < keys.length - 1 ? keys[index + 1]!.at - MIN_KEY_GAP : 1;
    next.at = Math.round(Math.min(hi, Math.max(lo, patch.at)) * 10000) / 10000;
  }
  if ('easing' in patch && patch.easing === undefined) delete next.easing;
  return withColorTrack(
    tracks,
    property,
    keys.map((k, i) => (i === index ? next : k)),
  );
}

export function removeColorKey(tracks: ColorTracks, property: ColorProperty, index: number): ColorTracks {
  return withColorTrack(
    tracks,
    property,
    tidyColorTrack(tracks[property]).filter((_, i) => i !== index),
  );
}

// ───────────── 编成一帧帧 ─────────────

/**
 * 胶片每秒几帧（#205）：最多和屏幕一样每秒 60 帧（以前是 30，宽高变化在 60 帧的屏幕上看得出一格格的）；
 * 一共最多 MAX_PAINT_FRAMES 格，长的动画格子摊开（2 秒以内是 60 帧，4 秒是 30 帧）
 */
export const PAINT_FPS = 60;
export const MAX_PAINT_FRAMES = 120;

const round2 = (v: number): number => Math.round(v * 100) / 100 || 0;

/** 颜色写成 CSS 的 rgba()（胶片的帧里、Web Animations 的写法） */
export function paintColorCss(color: Color): string {
  const c = (v: number): number => Math.round(Math.min(1, Math.max(0, v)) * 255);
  return `rgba(${c(color.r)}, ${c(color.g)}, ${c(color.b)}, ${Math.round(Math.min(1, Math.max(0, color.a)) * 1000) / 1000})`;
}

/** rgba(r, g, b, a) → 颜色；写法不认识时返回 null */
export function parsePaintColor(text: string): Color | null {
  const m = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)$/.exec(text.trim());
  if (!m) return null;
  return {
    r: Number(m[1]) / 255,
    g: Number(m[2]) / 255,
    b: Number(m[3]) / 255,
    a: m[4] === undefined ? 1 : Number(m[4]),
  };
}

/** 一帧（胶片里的一格）：位置 0–1，和这一刻宽高、圆角加多少、颜色 */
type PaintFrame = Record<string, string | number>;

/**
 * 有宽高、圆角、颜色、描边的关键帧（或者表达式）时，按每秒 60 帧取点（至少两帧、最多 120 帧，加上每个关键帧的位置），
 * 每一帧记下这一刻这几样的值。没有时返回 undefined。播放器一格一格地换（不在两帧之间过渡），画布上也一样。
 * 重复的几遍连着编时（options.cycles，有表达式又重复播放）按整段取点，见 samplePoints
 */
export function paintFrames(
  tracks: KeyframeTracks,
  colorTracks: ColorTracks | undefined,
  duration: number,
  options: FrameOptions = {},
): PaintFrame[] | undefined {
  const expressions = activeExpressions(options.expressions);
  const shapes = SHAPE_PROPERTIES.filter((p) => (tracks[p]?.length ?? 0) > 0 || scriptedProperty(expressions, p));
  const fill = tidyColorTrack(colorTracks?.fill);
  const stroke = tidyColorTrack(colorTracks?.stroke);
  if (shapes.length === 0 && fill.length === 0 && stroke.length === 0) return undefined;
  const scripted = shapes.some((p) => scriptedProperty(expressions, p));
  const cycles = scripted ? Math.max(1, Math.floor(options.cycles ?? 1)) : 1;
  const extra = [
    ...shapes.flatMap((p) => (tracks[p] ?? []).map((k) => k.at)),
    ...fill.map((k) => k.at),
    ...stroke.map((k) => k.at),
  ];
  // 胶片的每一格都是一张图：几遍连着编时整段也最多 MAX_PAINT_FRAMES 格
  const points = samplePoints(duration, PAINT_FPS, 2, MAX_PAINT_FRAMES, extra, cycles, options.ease, MAX_PAINT_FRAMES);
  const evaluator = new ExpressionEvaluator(tracksSource(tracks), expressions, duration, options.context, cycles);
  const seconds = Math.max(0, duration) / 1000;
  const black: Color = { r: 0, g: 0, b: 0, a: 1 };
  return points.map(({ offset, at, cycle }) => {
    const frame: PaintFrame = { offset };
    const time = (cycle + at) * seconds;
    evaluator.at(time, at, () => {
      for (const p of shapes) frame[p] = round2(evaluator.value(p, time));
    });
    if (fill.length > 0) frame.fill = paintColorCss(colorValueAt(fill, at, black));
    if (stroke.length > 0) frame.stroke = paintColorCss(colorValueAt(stroke, at, black));
    return frame;
  });
}

/** 胶片的一帧 → 这几样的值（没写的是不变） */
export function paintOfFrame(frame: Readonly<Record<string, string | number>>): LayerPaint {
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const fill = typeof frame.fill === 'string' ? parsePaintColor(frame.fill) : null;
  const stroke = typeof frame.stroke === 'string' ? parsePaintColor(frame.stroke) : null;
  const strokeWidth = num(frame.strokeWidth);
  return {
    width: num(frame.width),
    height: num(frame.height),
    cornerRadius: num(frame.cornerRadius),
    ...(strokeWidth !== 0 ? { strokeWidth } : {}),
    ...(fill ? { fill } : {}),
    ...(stroke ? { stroke } : {}),
  };
}

/** 两个样子是不是一样（胶片里连着一样的帧只画一张） */
export function samePaint(a: LayerPaint, b: LayerPaint): boolean {
  const same = (x: number, y: number): boolean => Math.abs(x - y) < 0.005;
  // 颜色按写出来的样子比（0–255 的整数、透明度三位小数），写不出差别的算一样
  const byte = (v: number): number => Math.round(Math.min(1, Math.max(0, v)) * 255);
  const colorSame = (x: Color | undefined, y: Color | undefined): boolean =>
    (!x && !y) ||
    (!!x &&
      !!y &&
      byte(x.r) === byte(y.r) &&
      byte(x.g) === byte(y.g) &&
      byte(x.b) === byte(y.b) &&
      Math.abs(x.a - y.a) < 0.001);
  return (
    same(a.width, b.width) &&
    same(a.height, b.height) &&
    same(a.cornerRadius, b.cornerRadius) &&
    same(a.strokeWidth ?? 0, b.strokeWidth ?? 0) &&
    colorSame(a.fill, b.fill) &&
    colorSame(a.stroke, b.stroke)
  );
}
