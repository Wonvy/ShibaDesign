import type { AnimationKeyframe } from './animation';
import { MAX_EXPRESSION_LENGTH, expressionSeed, expressionValue, type ExpressionEnv } from './keyframe-expression';

/**
 * 关键帧的属性轨道（#199）：每个属性（挪动的 X、Y，缩放的宽、高，旋转，不透明度）一条轨道，各有各的关键帧，
 * 每个关键帧到下一个怎么过渡也各自定（预设的几种，或者一条贝塞尔曲线）。和 After Effects 的时间轴一样。
 *
 * 数据存在动画自己身上（SlideAnimation.tracks），和"关键帧"效果共用同一条动画。以前的关键帧（keyframes，
 * 每一帧带着所有属性）照样能读：读的时候换成轨道（tracksOf），在界面上改过以后存成轨道。
 * 播放时把轨道编成 Web Animations 的关键帧（trackFrames），播放器、导出网页和视频都不用另外认它。
 */

/** 预设的缓动：匀速、加速、减速、先加速后减速、定格（停在这一帧的值，到下一帧时一下跳过去） */
export const KEYFRAME_EASINGS = ['linear', 'easeIn', 'easeOut', 'easeInOut', 'hold'] as const;
export type KeyframeEasing = (typeof KEYFRAME_EASINGS)[number];
/** 贝塞尔曲线的缓动：两个控制点 (x1, y1, x2, y2)，同 CSS 的 cubic-bezier()。x 在 0–1，y 可以超出（回弹） */
export type BezierEasing = readonly [number, number, number, number];
/** 一个关键帧到下一个怎么过渡 */
export type KeyEasing = KeyframeEasing | BezierEasing;

/** 贝塞尔缓动控制点的 y 最多超出 0–1 多少 */
export const MAX_BEZIER_OVERSHOOT = 4;

/** 变换的属性：挪动（幻灯片坐标）、缩放（1 是原来大小）、旋转（度，顺时针）、不透明度（0–1）。播放时是图层的 CSS 变换和透明度 */
export const TRANSFORM_PROPERTIES = ['x', 'y', 'scaleX', 'scaleY', 'rotate', 'opacity'] as const;
export type TransformProperty = (typeof TRANSFORM_PROPERTIES)[number];
/**
 * 形状的属性（#203）：宽、高、圆角各加多少（宽高以中心为准往两边长，圆角、描边不跟着放大）。
 * 改的是图层里面画的东西，播放时是一格格的胶片（见 keyframe-paint.ts）
 */
export const SHAPE_PROPERTIES = ['width', 'height', 'cornerRadius'] as const;
export type ShapeProperty = (typeof SHAPE_PROPERTIES)[number];

export const TRACK_PROPERTIES = [...TRANSFORM_PROPERTIES, ...SHAPE_PROPERTIES] as const;
/** 轨道的属性，都相对对象原来的样子 */
export type TrackProperty = (typeof TRACK_PROPERTIES)[number];

/** 没有轨道（或者轨道上没有关键帧）时属性的值：原来的样子 */
export const TRACK_REST: Readonly<Record<TrackProperty, number>> = {
  x: 0,
  y: 0,
  scaleX: 1,
  scaleY: 1,
  rotate: 0,
  opacity: 1,
  width: 0,
  height: 0,
  cornerRadius: 0,
};

/** 每个属性能取的范围（文件校验和界面输入都按它） */
export const TRACK_LIMITS: Readonly<Record<TrackProperty, readonly [number, number]>> = {
  x: [-1e6, 1e6],
  y: [-1e6, 1e6],
  scaleX: [0, 1000],
  scaleY: [0, 1000],
  rotate: [-1e5, 1e5],
  opacity: [0, 1],
  width: [-1e5, 1e5],
  height: [-1e5, 1e5],
  cornerRadius: [-1e5, 1e5],
};

/** 轨道上的一个关键帧 */
export interface TrackKey {
  /** 在这条动画里的位置，0–1（乘上时长是时刻） */
  at: number;
  value: number;
  /** 从这一帧到下一帧怎么过渡，省略是 easeInOut */
  easing?: KeyEasing;
}

/** 一条动画的所有轨道：没有的属性就是不变 */
export type KeyframeTracks = { readonly [P in TrackProperty]?: readonly TrackKey[] };

/** 一条轨道最多几个关键帧 */
export const MAX_TRACK_KEYS = 100;

/**
 * 属性的表达式（After Effects 式，见 keyframe-expression.ts）：有表达式的属性每一刻的值由它算，value 是那一刻关键帧的值。
 * 没有关键帧的属性也能写（value 是原来的样子）
 */
export type KeyframeExpressions = { readonly [P in TrackProperty]?: string };

/** 算表达式时要知道的这条动画、这个对象、这一页的情况 */
export interface ExpressionContext {
  /** 随机数、抖动的种子：用动画的 id，每次算出来一样 */
  seed: string;
  /** 对象在这一页上的层序，最上面是 1 */
  index: number;
  layer: { width: number; height: number };
  comp: { width: number; height: number; numLayers: number };
}

const NO_CONTEXT: ExpressionContext = {
  seed: '',
  index: 1,
  layer: { width: 0, height: 0 },
  comp: { width: 0, height: 0, numLayers: 1 },
};

/** 真的要算的表达式：只认那几个属性、有内容、不超长的 */
export function activeExpressions(expressions: KeyframeExpressions | undefined): KeyframeExpressions {
  const out: { -readonly [P in TrackProperty]?: string } = {};
  for (const property of TRACK_PROPERTIES) {
    const source = expressions?.[property];
    if (typeof source === 'string' && source.trim() !== '' && source.length <= MAX_EXPRESSION_LENGTH) {
      out[property] = source;
    }
  }
  return out;
}

/**
 * 某个属性在某个位置（0–1）的值：有表达式时按表达式算（time 是这条动画开始以后的秒数，value 是这一刻关键帧的值），
 * 表达式有错、算不出数时用关键帧的值
 */
export function trackPropertyValue(
  tracks: KeyframeTracks,
  expressions: KeyframeExpressions | undefined,
  property: TrackProperty,
  at: number,
  duration: number,
  context: ExpressionContext = NO_CONTEXT,
): number {
  const keys = tidyTrack(tracks[property]);
  const rest = TRACK_REST[property];
  const keyed = trackValueAt(keys, at, rest);
  const source = expressions?.[property];
  if (typeof source !== 'string' || source.trim() === '') return keyed;
  return expressionValue(source, expressionEnv(keys, property, at, duration, context, keyed));
}

/** 表达式算某一刻时的环境 */
export function expressionEnv(
  keys: readonly TrackKey[],
  property: TrackProperty,
  at: number,
  duration: number,
  context: ExpressionContext,
  keyed?: number,
): ExpressionEnv {
  const seconds = Math.max(0, duration) / 1000;
  const rest = TRACK_REST[property];
  return {
    time: at * seconds,
    value: keyed ?? trackValueAt(keys, at, rest),
    valueAtTime: (t) => trackValueAt(keys, seconds > 0 ? t / seconds : 0, rest),
    keys: keys.map((k) => ({ time: k.at * seconds, value: k.value })),
    duration: seconds,
    index: context.index,
    layer: context.layer,
    comp: context.comp,
    seed: expressionSeed(`${context.seed}:${property}`),
  };
}
/** 同一条轨道上两帧至少隔多远（按这条动画的比例），比这近的算同一帧 */
export const MIN_KEY_GAP = 0.001;

const PRESET_BEZIER: Record<Exclude<KeyframeEasing, 'linear' | 'hold'>, BezierEasing> = {
  easeIn: [0.42, 0, 1, 1],
  easeOut: [0, 0, 0.58, 1],
  easeInOut: [0.42, 0, 0.58, 1],
};

export function isBezierEasing(easing: unknown): easing is BezierEasing {
  return (
    Array.isArray(easing) &&
    easing.length === 4 &&
    easing.every((v) => typeof v === 'number' && Number.isFinite(v)) &&
    easing[0] >= 0 &&
    easing[0] <= 1 &&
    easing[2] >= 0 &&
    easing[2] <= 1 &&
    Math.abs(easing[1]) <= MAX_BEZIER_OVERSHOOT &&
    Math.abs(easing[3]) <= MAX_BEZIER_OVERSHOOT
  );
}

export function isKeyEasing(easing: unknown): easing is KeyEasing {
  return (KEYFRAME_EASINGS as readonly unknown[]).includes(easing) || isBezierEasing(easing);
}

/** 缓动对应的贝塞尔控制点；匀速是对角线，定格没有曲线（返回 null） */
export function easingBezier(easing: KeyEasing | undefined): BezierEasing | null {
  const e = easing ?? 'easeInOut';
  if (typeof e !== 'string') return e;
  if (e === 'linear') return [0, 0, 1, 1];
  if (e === 'hold') return null;
  return PRESET_BEZIER[e];
}

const round = (v: number, digits: number): number => {
  const k = 10 ** digits;
  return Math.round(v * k) / k || 0;
};

/** 写成 CSS 的 easing（Web Animations 的关键帧用） */
export function easingCss(easing: KeyEasing | undefined): string {
  const e = easing ?? 'easeInOut';
  if (e === 'linear') return 'linear';
  if (e === 'hold') return 'steps(1, end)';
  const [x1, y1, x2, y2] = easingBezier(e)!;
  return `cubic-bezier(${round(x1, 4)}, ${round(y1, 4)}, ${round(x2, 4)}, ${round(y2, 4)})`;
}

/**
 * 三次贝塞尔缓动：给进度 t（0–1，时间），返回曲线上的值。先按 x 解出曲线参数（牛顿迭代，不收敛时二分），再算 y。
 * 和浏览器的 cubic-bezier() 一样
 */
export function bezierEase([x1, y1, x2, y2]: BezierEasing): (t: number) => number {
  const cx = 3 * x1;
  const bx = 3 * (x2 - x1) - cx;
  const ax = 1 - cx - bx;
  const cy = 3 * y1;
  const by = 3 * (y2 - y1) - cy;
  const ay = 1 - cy - by;
  const sampleX = (s: number): number => ((ax * s + bx) * s + cx) * s;
  const sampleY = (s: number): number => ((ay * s + by) * s + cy) * s;
  const slopeX = (s: number): number => (3 * ax * s + 2 * bx) * s + cx;
  const solve = (x: number): number => {
    let s = x;
    for (let i = 0; i < 8; i++) {
      const err = sampleX(s) - x;
      if (Math.abs(err) < 1e-7) return s;
      const d = slopeX(s);
      if (Math.abs(d) < 1e-6) break;
      s -= err / d;
    }
    let lo = 0;
    let hi = 1;
    s = x;
    for (let i = 0; i < 40 && hi - lo > 1e-7; i++) {
      const v = sampleX(s);
      if (v < x) lo = s;
      else hi = s;
      s = (lo + hi) / 2;
    }
    return s;
  };
  return (t) => {
    if (t <= 0) return 0;
    if (t >= 1) return 1;
    return sampleY(solve(t));
  };
}

/** 缓动函数：进度 t（0–1）→ 过渡了多少（0–1，回弹的可以超出） */
export function easingFunction(easing: KeyEasing | undefined): (t: number) => number {
  const e = easing ?? 'easeInOut';
  if (e === 'linear') return (t) => Math.min(1, Math.max(0, t));
  if (e === 'hold') return (t) => (t >= 1 ? 1 : 0);
  return bezierEase(easingBezier(e)!);
}

/** 两个缓动是不是一样（省略的当作 easeInOut，预设和同样的控制点也算一样） */
export function sameEasing(a: KeyEasing | undefined, b: KeyEasing | undefined): boolean {
  const pa = easingBezier(a);
  const pb = easingBezier(b);
  if (!pa || !pb) return (a ?? 'easeInOut') === (b ?? 'easeInOut');
  return pa.every((v, i) => Math.abs(v - pb[i]!) < 1e-6);
}

/** 整理一条轨道：位置夹到 0–1、按位置排好，挨得太近的只留后面那个 */
export function tidyTrack(keys: readonly TrackKey[] | undefined): TrackKey[] {
  const sorted = [...(keys ?? [])]
    .filter((k) => Number.isFinite(k.at) && Number.isFinite(k.value))
    .map((k) => ({ ...k, at: Math.min(1, Math.max(0, k.at)) }))
    .sort((a, b) => a.at - b.at);
  const out: TrackKey[] = [];
  for (const key of sorted) {
    if (out.length > 0 && key.at - out[out.length - 1]!.at < MIN_KEY_GAP) out[out.length - 1] = key;
    else out.push(key);
  }
  return out;
}

/**
 * 一条动画的轨道：有 tracks 时就是它；只有以前的 keyframes 时换成轨道——某个属性在哪一帧上不是原来的样子，
 * 就给它一条轨道，每一帧都是这条轨道上的一个关键帧（帧上没写的是原来的值，缓动照搬），播出来和以前一样
 */
export function tracksOf(animation: {
  tracks?: KeyframeTracks;
  keyframes?: readonly AnimationKeyframe[];
}): KeyframeTracks {
  if (animation.tracks) return animation.tracks;
  if (!animation.keyframes) return {};
  const frames = legacyFrames(animation.keyframes);
  const out: { -readonly [P in TrackProperty]?: TrackKey[] } = {};
  const read = (frame: AnimationKeyframe, property: TransformProperty): number => {
    if (property === 'scaleX' || property === 'scaleY') return frame.scale ?? 1;
    return frame[property] ?? TRACK_REST[property];
  };
  for (const property of TRANSFORM_PROPERTIES) {
    if (frames.every((frame) => read(frame, property) === TRACK_REST[property])) continue;
    out[property] = frames.map((frame) => ({
      at: frame.at,
      value: read(frame, property),
      ...(frame.easing ? { easing: frame.easing } : {}),
    }));
  }
  return out;
}

/** 以前的关键帧按时刻排好、夹到 0–1，开头结尾缺的照最近的一帧补上 */
function legacyFrames(list: readonly AnimationKeyframe[]): AnimationKeyframe[] {
  const sorted = [...list]
    .map((k) => ({ ...k, at: Math.min(1, Math.max(0, Number.isFinite(k.at) ? k.at : 0)) }))
    .sort((a, b) => a.at - b.at);
  if (sorted.length === 0) return [{ at: 0 }, { at: 1 }];
  if (sorted[0]!.at > 0) sorted.unshift({ ...sorted[0]!, at: 0 });
  if (sorted[sorted.length - 1]!.at < 1) sorted.push({ ...sorted[sorted.length - 1]!, at: 1 });
  return sorted;
}

/** 一条轨道在某个位置（0–1）的值：第一帧之前是第一帧的值，最后一帧之后是最后一帧的，中间按前一帧的缓动过渡 */
export function trackValueAt(keys: readonly TrackKey[] | undefined, at: number, rest: number): number {
  const list = keys ?? [];
  if (list.length === 0) return rest;
  if (at <= list[0]!.at) return list[0]!.value;
  const last = list[list.length - 1]!;
  if (at >= last.at) return last.value;
  let i = 0;
  while (i + 2 < list.length && list[i + 1]!.at <= at) i++;
  const a = list[i]!;
  const b = list[i + 1]!;
  const t = b.at > a.at ? (at - a.at) / (b.at - a.at) : 1;
  return a.value + (b.value - a.value) * easingFunction(a.easing)(t);
}

/** 所有属性在某个位置的值 */
export function tracksValueAt(tracks: KeyframeTracks, at: number): Record<TrackProperty, number> {
  const out = { ...TRACK_REST };
  for (const property of TRACK_PROPERTIES) out[property] = trackValueAt(tracks[property], at, TRACK_REST[property]);
  return out;
}

/** 夹到属性的范围里 */
export function clampTrackValue(property: TrackProperty, value: number): number {
  const [lo, hi] = TRACK_LIMITS[property];
  return Math.min(hi, Math.max(lo, Number.isFinite(value) ? value : TRACK_REST[property]));
}

function withTrack(tracks: KeyframeTracks, property: TrackProperty, keys: readonly TrackKey[]): KeyframeTracks {
  const { [property]: _old, ...rest } = tracks;
  return keys.length > 0 ? { ...rest, [property]: keys } : rest;
}

/**
 * 在某条轨道的某个位置记一个关键帧：那里（MIN_KEY_GAP 以内）已经有一帧时改它的值（缓动不变），没有时加一帧
 * （缓动照前一帧的）。轨道满了（MAX_TRACK_KEYS）时只能改已有的
 */
export function setTrackKey(
  tracks: KeyframeTracks,
  property: TrackProperty,
  at: number,
  value: number,
): KeyframeTracks {
  const keys = tidyTrack(tracks[property]);
  const position = Math.min(1, Math.max(0, at));
  const v = clampTrackValue(property, value);
  const index = keys.findIndex((k) => Math.abs(k.at - position) < MIN_KEY_GAP);
  if (index >= 0)
    return withTrack(
      tracks,
      property,
      keys.map((k, i) => (i === index ? { ...k, value: v } : k)),
    );
  if (keys.length >= MAX_TRACK_KEYS) return tracks;
  const before = [...keys].reverse().find((k) => k.at < position);
  const key: TrackKey = { at: position, value: v, ...(before?.easing ? { easing: before.easing } : {}) };
  return withTrack(tracks, property, tidyTrack([...keys, key]));
}

/** 改一个关键帧（按它在整理后的轨道里的序号）：位置不越过两边的帧 */
export function updateTrackKey(
  tracks: KeyframeTracks,
  property: TrackProperty,
  index: number,
  patch: Partial<TrackKey>,
): KeyframeTracks {
  const keys = tidyTrack(tracks[property]);
  const key = keys[index];
  if (!key) return tracks;
  const next: TrackKey = { ...key, ...patch };
  if (patch.at !== undefined) {
    const lo = index > 0 ? keys[index - 1]!.at + MIN_KEY_GAP : 0;
    const hi = index < keys.length - 1 ? keys[index + 1]!.at - MIN_KEY_GAP : 1;
    next.at = round(Math.min(hi, Math.max(lo, patch.at)), 4);
  }
  if (patch.value !== undefined) next.value = clampTrackValue(property, patch.value);
  if ('easing' in patch && patch.easing === undefined) delete next.easing;
  return withTrack(
    tracks,
    property,
    keys.map((k, i) => (i === index ? next : k)),
  );
}

/** 去掉一个关键帧；轨道上没有关键帧了，整条轨道去掉 */
export function removeTrackKey(tracks: KeyframeTracks, property: TrackProperty, index: number): KeyframeTracks {
  const keys = tidyTrack(tracks[property]);
  return withTrack(
    tracks,
    property,
    keys.filter((_, i) => i !== index),
  );
}

/** 所有轨道上关键帧的位置，排好、去重 */
export function trackKeyTimes(tracks: KeyframeTracks): number[] {
  const times: number[] = [];
  for (const property of TRACK_PROPERTIES) {
    for (const key of tracks[property] ?? []) {
      if (!times.some((t) => Math.abs(t - key.at) < MIN_KEY_GAP)) times.push(key.at);
    }
  }
  return times.sort((a, b) => a - b);
}

/** 编出来的一帧 Web Animations 关键帧 */
type Frame = Record<string, string | number>;

/** 每秒取几个点（各条轨道的关键帧对不齐、缓动不一样时，按这个密度取点，点和点之间匀速） */
const SAMPLES_PER_SECOND = 60;
const MIN_SAMPLES = 8;
const MAX_SAMPLES = 240;

/**
 * 把轨道编成 Web Animations 的关键帧：缩放、旋转、不透明度作用在对象自己上（fx，以中心为原点），挪动是整体平移（move）。
 * 有表达式的属性按表达式算（options.expressions，这时总是按下面第二种取点）。
 * - 各条轨道的关键帧都在同样的几个位置、每一段的缓动也一样时（以前的关键帧都是这样），一个关键帧编成一帧，
 *   缓动写在帧上，和以前一样；
 * - 对不齐时（每个属性各有各的关键帧、各有各的缓动），Web Animations 的一组关键帧只能有一种分段，就按时长每秒取 60 个点
 *   （至少 8、最多 240 个，加上每个关键帧的位置；定格的在跳之前多取一个点），点和点之间匀速，各属性按自己的缓动算准。
 * 都是相对对象原来的样子；没有挪动时不编平移的那一组
 */
export function trackFrames(
  tracks: KeyframeTracks,
  duration: number,
  options: { expressions?: KeyframeExpressions; context?: ExpressionContext } = {},
): { fx: Frame[]; move?: Frame[] } {
  // 只管变换的属性；宽高、圆角编成胶片（paintFrames）
  const expressions = activeExpressions(options.expressions);
  for (const p of SHAPE_PROPERTIES) delete (expressions as Record<string, string>)[p];
  const scripted = Object.keys(expressions).length > 0;
  const tidy: { -readonly [P in TrackProperty]?: TrackKey[] } = {};
  for (const property of TRANSFORM_PROPERTIES) {
    const keys = tidyTrack(tracks[property]);
    if (keys.length > 0) tidy[property] = keys;
  }
  const times = trackKeyTimes(tidy);
  if (times.length === 0 || times[0]! > 0) times.unshift(0);
  if (times[times.length - 1]! < 1) times.push(1);
  const present = TRANSFORM_PROPERTIES.filter((p) => tidy[p]);

  // 对得齐：每条轨道的关键帧正好在这几个位置上，同一段的缓动都一样
  const aligned =
    !scripted &&
    present.every((p) => {
      const keys = tidy[p]!;
      return keys.length === times.length && keys.every((k, i) => Math.abs(k.at - times[i]!) < MIN_KEY_GAP);
    }) &&
    times.every((_, i) => present.every((p) => sameEasing(tidy[p]![i]!.easing, tidy[present[0]!]![i]!.easing)));

  let points: { at: number; easing: string }[];
  if (aligned) {
    points = times.map((at, i) => ({
      at,
      easing: easingCss(present.length > 0 ? tidy[present[0]!]![i]!.easing : undefined),
    }));
  } else {
    const n = Math.min(
      MAX_SAMPLES,
      Math.max(MIN_SAMPLES, Math.ceil((Math.max(0, duration) / 1000) * SAMPLES_PER_SECOND)),
    );
    const at = new Set<number>();
    for (let i = 0; i <= n; i++) at.add(round(i / n, 4));
    for (const t of times) at.add(round(t, 4));
    // 定格的那一段：在下一帧之前多取一个点，跳得干脆
    for (const p of present) {
      const keys = tidy[p]!;
      keys.forEach((k, i) => {
        if (k.easing === 'hold' && keys[i + 1]) at.add(round(Math.max(k.at, keys[i + 1]!.at - 0.0005), 4));
      });
    }
    points = [...at].sort((a, b) => a - b).map((t) => ({ at: t, easing: 'linear' }));
  }

  const value = (p: TrackProperty, at: number): number =>
    expressions[p]
      ? Math.min(1e6, Math.max(-1e6, trackPropertyValue(tidy, expressions, p, at, duration, options.context)))
      : trackValueAt(tidy[p], at, TRACK_REST[p]);
  const fx = points.map(({ at, easing }) => {
    const sx = round(value('scaleX', at), 4);
    const sy = round(value('scaleY', at), 4);
    return {
      offset: at,
      transform: `rotate(${round(value('rotate', at), 2)}deg) ${sx === sy ? `scale(${sx})` : `scale(${sx}, ${sy})`}`,
      opacity: round(Math.min(1, Math.max(0, value('opacity', at))), 4),
      easing,
    };
  });
  if (!tidy.x && !tidy.y && !expressions.x && !expressions.y) return { fx };
  const move = points.map(({ at, easing }) => ({
    offset: at,
    translate: `${round(value('x', at), 2)}px ${round(value('y', at), 2)}px`,
    easing,
  }));
  return { fx, move };
}
