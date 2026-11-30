import type { EffectFrames, Keyframe } from './animation';
import { cssEasingFunction, framesChannel, framesSample } from './animation-time';
import {
  ExpressionEvaluator,
  TRACK_REST,
  activeExpressions,
  samplePoints,
  scriptedProperty,
  type ExpressionContext,
  type KeyedSource,
  type KeyframeExpressions,
  type TrackProperty,
} from './keyframe-tracks';

/**
 * 进入、强调、退出、动作路径这些效果上的表达式（#204）：以前只有"关键帧"效果能写。效果自己编出来的关键帧
 * 当成"关键帧的值"（value 是这一刻效果本来的挪动、缩放、旋转、不透明度），按表达式算出每一刻的值，重新编成关键帧。
 * 只管挪动、缩放、旋转、不透明度（宽高、圆角、颜色只有关键帧效果有）。
 *
 * 和关键帧效果一样，time 跟着整条动画的缓动走（效果自带的，或者设了的速度曲线）：一遍时缓动照样在播放时套在整串关键帧上；
 * 重复播放、几遍连着编时（cycles > 1）每一遍的缓动算进去、返回的缓动是匀速。擦除的裁剪（clipPath）在新的点上照原来的插出来
 */

/** 效果的挪动、缩放、旋转、不透明度：transform 里的旋转和两个缩放各是第几位 */
const TRANSFORM_INDEX: Partial<Record<TrackProperty, number>> = { rotate: 0, scaleX: 1, scaleY: 2 };

/** 表达式能改的属性（效果上） */
const EFFECT_PROPERTIES = [
  'x',
  'y',
  'scaleX',
  'scaleY',
  'rotate',
  'opacity',
] as const satisfies readonly TrackProperty[];

/** 效果上真的要算的表达式：去掉宽高、圆角（效果没有胶片） */
export function effectExpressions(expressions: KeyframeExpressions | undefined): KeyframeExpressions {
  const active: Record<string, string> = { ...activeExpressions(expressions) };
  for (const p of ['width', 'height', 'cornerRadius', 'size']) delete active[p];
  return active;
}

const round = (v: number, digits: number): number => {
  const k = 10 ** digits;
  return Math.round(v * k) / k || 0;
};

/** inset(...) 里按百分比（或 0）写的四个边 → 比例 [上, 右, 下, 左]；写法不认识时返回 null */
export function insetFractions(value: string): [number, number, number, number] | null {
  const match = /^inset\(([^)]*)\)$/.exec(value.trim());
  if (!match) return null;
  const values: number[] = [];
  for (const token of match[1]!.trim().split(/\s+/)) {
    const m = /^(-?\d*\.?\d+)(%?)$/.exec(token);
    if (!m || (m[2] !== '%' && Number(m[1]) !== 0)) return null;
    values.push(Number(m[1]) / 100);
  }
  if (values.length === 0 || values.length > 4) return null;
  const [t, r = t, b = t, l = r] = values as [number, number?, number?, number?];
  return [t, r, b, l];
}

/** 裁剪在进度 p 的样子：inset 的四个边按帧插值；写法不认识时取进度到了的最后一帧 */
function clipAt(fx: readonly Keyframe[], p: number): string | undefined {
  const value = framesSample(
    fx,
    (frame) => (typeof frame.clipPath === 'string' ? insetFractions(frame.clipPath) : null),
    p,
    [0, 0, 0, 0],
  );
  if (value) return `inset(${value.map((v) => `${round(v * 100, 3)}%`).join(' ')})`;
  let last: string | undefined;
  fx.forEach((frame, i) => {
    const offset = typeof frame.offset === 'number' ? frame.offset : fx.length > 1 ? i / (fx.length - 1) : 1;
    if (typeof frame.clipPath === 'string' && offset <= p + 1e-9) last = frame.clipPath;
  });
  return last ?? fx.find((frame) => typeof frame.clipPath === 'string')?.clipPath?.toString();
}

/** 每秒取几个点，和关键帧效果一样 */
const SAMPLES_PER_SECOND = 60;
const MIN_SAMPLES = 8;
const MAX_SAMPLES = 240;

export function expressFrames(
  frames: EffectFrames,
  options: {
    expressions: KeyframeExpressions | undefined;
    /** 一遍的时长，毫秒 */
    duration: number;
    context?: ExpressionContext;
    /** 几遍连着编（见 ScheduledAnimation.cycles） */
    cycles?: number;
    /** 整条动画的缓动（CSS 的写法）：几遍连着编时算进去 */
    easing: string;
  },
): EffectFrames {
  const expressions = effectExpressions(options.expressions);
  if (Object.keys(expressions).length === 0 || options.duration <= 0) return frames;
  const fx = frames.fx ?? [];
  const move = frames.move ?? [];
  const scripted = (p: TrackProperty): boolean => scriptedProperty(expressions, p);
  const hasTransform =
    fx.some((f) => f.transform !== undefined) ||
    ['rotate', 'scaleX', 'scaleY'].some((p) => scripted(p as TrackProperty));
  const hasOpacity = fx.some((f) => f.opacity !== undefined) || scripted('opacity');
  const hasClip = fx.some((f) => f.clipPath !== undefined);
  const hasMove = move.length > 0 || scripted('x') || scripted('y');

  // 效果本来在进度 at 的值
  const base: KeyedSource = {
    value(property, at) {
      if (property === 'x' || property === 'y') {
        const v = move.length > 0 ? framesChannel(move, 'translate', at) : null;
        return v ? v[property === 'x' ? 0 : 1]! : 0;
      }
      if (property === 'opacity') return framesChannel(fx, 'opacity', at)?.[0] ?? 1;
      const index = TRANSFORM_INDEX[property];
      if (index !== undefined) return framesChannel(fx, 'transform', at)?.[index] ?? TRACK_REST[property];
      return TRACK_REST[property];
    },
    keys: () => [],
  };

  const cycles = Math.max(1, Math.floor(options.cycles ?? 1));
  const ease = cycles > 1 ? cssEasingFunction(options.easing) : undefined;
  const extra = [...fx, ...move].flatMap((f) => (typeof f.offset === 'number' ? [f.offset] : []));
  const points = samplePoints(options.duration, SAMPLES_PER_SECOND, MIN_SAMPLES, MAX_SAMPLES, extra, cycles, ease);
  const evaluator = new ExpressionEvaluator(base, expressions, options.duration, options.context, cycles);
  const seconds = options.duration / 1000;
  const values = points.map((point) => {
    const time = (point.cycle + point.at) * seconds;
    return evaluator.at(time, point.at, () => {
      const out = {} as Record<TrackProperty, number>;
      for (const p of EFFECT_PROPERTIES) {
        out[p] = scripted(p) ? Math.min(1e6, Math.max(-1e6, evaluator.value(p, time))) : evaluator.keyed(p, time);
      }
      return out;
    });
  });
  const outFx: Keyframe[] = points.map((point, i) => {
    const v = values[i]!;
    const frame: Keyframe = { offset: point.offset };
    if (hasTransform) {
      const sx = round(v.scaleX, 4);
      const sy = round(v.scaleY, 4);
      frame.transform = `rotate(${round(v.rotate, 2)}deg) ${sx === sy ? `scale(${sx})` : `scale(${sx}, ${sy})`}`;
    }
    if (hasOpacity) frame.opacity = round(Math.min(1, Math.max(0, v.opacity)), 4);
    if (hasClip) {
      const clip = clipAt(fx, point.at);
      if (clip !== undefined) frame.clipPath = clip;
    }
    frame.easing = 'linear';
    return frame;
  });
  const outMove: Keyframe[] | undefined = hasMove
    ? points.map((point, i) => ({
        offset: point.offset,
        translate: `${round(values[i]!.x, 2)}px ${round(values[i]!.y, 2)}px`,
        easing: 'linear',
      }))
    : undefined;
  return {
    ...frames,
    ...(hasTransform || hasOpacity || hasClip ? { fx: outFx } : {}),
    ...(outMove ? { move: outMove } : {}),
    easing: cycles > 1 ? 'linear' : frames.easing,
  };
}
