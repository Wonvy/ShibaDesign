import type { AnimationKeyframe } from './animation';
import {
  MAX_EXPRESSION_LENGTH,
  compileExpression,
  evaluateExpression,
  expressionSeed,
  type ExpressionEnv,
  type ExpressionError,
  type ExpressionLayer,
  type ExpressionLayers,
  type ExpressionValue,
} from './keyframe-expression';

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
 * 形状的属性（#203）：宽、高、圆角各加多少（宽高以中心为准往两边长，圆角、描边不跟着放大），描边的粗细加多少（#205）。
 * 改的是图层里面画的东西，播放时是一格格的胶片（见 keyframe-paint.ts）
 */
export const SHAPE_PROPERTIES = ['width', 'height', 'cornerRadius', 'strokeWidth'] as const;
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
  strokeWidth: 0,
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
  strokeWidth: [-1e4, 1e4],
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
 * 两个值的属性（#204）：位置（X、Y）、缩放（宽、高）、大小（宽高加多少）可以一起写一个表达式，value 是 [第一个, 第二个]，
 * 结果也是两个数的数组（和 After Effects 的 position、scale 一样）。写了它，这两个属性各自的表达式就不算了
 */
export const COMPOUND_PROPERTIES = {
  position: ['x', 'y'],
  scale: ['scaleX', 'scaleY'],
  size: ['width', 'height'],
} as const satisfies Record<string, readonly [TrackProperty, TrackProperty]>;
export type CompoundProperty = keyof typeof COMPOUND_PROPERTIES;
export const EXPRESSION_PROPERTIES = [...TRACK_PROPERTIES, 'position', 'scale', 'size'] as const;
/** 能写表达式的属性：轨道的属性，加上两个值的属性 */
export type ExpressionProperty = (typeof EXPRESSION_PROPERTIES)[number];

export function isCompoundProperty(property: string): property is CompoundProperty {
  return Object.prototype.hasOwnProperty.call(COMPOUND_PROPERTIES, property);
}

/** 某个属性属于哪个两个值的属性、是第几位；不属于的返回 null */
export function compoundOf(property: TrackProperty): { compound: CompoundProperty; index: number } | null {
  for (const [compound, parts] of Object.entries(COMPOUND_PROPERTIES)) {
    const index = (parts as readonly string[]).indexOf(property);
    if (index >= 0) return { compound: compound as CompoundProperty, index };
  }
  return null;
}

/**
 * 属性的表达式（After Effects 式，见 keyframe-expression.ts）：有表达式的属性每一刻的值由它算，value 是那一刻关键帧的值。
 * 没有关键帧的属性也能写（value 是原来的样子）
 */
export type KeyframeExpressions = { readonly [P in ExpressionProperty]?: string };

/** 这一页上别的对象（thisComp.layer）：怎么找、怎么拿它某个属性在某个时刻的值（排时间时给，见 scheduleAnimations） */
export interface OtherLayers {
  /** 按名字或层序（1 是最上面）找，找不到返回 null */
  find(
    ref: string | number,
  ): { id: string; name: string; index: number; width: number; height: number; x?: number; y?: number } | null;
  /** time 是这条动画开始以后的秒数（和表达式的 time 同一个基准）；算不了（互相引用）时返回 null */
  value(id: string, property: TrackProperty, time: number): number | null;
}

/** 算表达式时要知道的这条动画、这个对象、这一页的情况 */
export interface ExpressionContext {
  /** 随机数、抖动的种子：用动画的 id，每次算出来一样 */
  seed: string;
  /** 对象在这一页上的层序，最上面是 1 */
  index: number;
  /** 外框大小，x、y 是外框左上角在这一页上的位置（toComp 用，省略是 0） */
  layer: { width: number; height: number; x?: number; y?: number };
  comp: { width: number; height: number; numLayers: number };
  /** 这个对象（thisLayer.name；thisComp.layer 找到它自己时当成 thisLayer） */
  target?: string;
  name?: string;
  /** 这一页上别的对象。省略时 thisComp.layer 找不到对象 */
  others?: OtherLayers;
}

const NO_CONTEXT: ExpressionContext = {
  seed: '',
  index: 1,
  layer: { width: 0, height: 0 },
  comp: { width: 0, height: 0, numLayers: 1 },
};

/**
 * 真的要算的表达式：只认那几个属性、有内容、不超长的。两个值的属性写了表达式时，它的两个属性各自的不算
 */
export function activeExpressions(expressions: KeyframeExpressions | undefined): KeyframeExpressions {
  const out: { -readonly [P in ExpressionProperty]?: string } = {};
  for (const property of EXPRESSION_PROPERTIES) {
    const source = expressions?.[property];
    if (typeof source === 'string' && source.trim() !== '' && source.length <= MAX_EXPRESSION_LENGTH) {
      out[property] = source;
    }
  }
  for (const [compound, parts] of Object.entries(COMPOUND_PROPERTIES)) {
    if (out[compound as CompoundProperty] !== undefined) for (const part of parts) delete out[part];
  }
  return out;
}

/** 有没有管某个属性的表达式（它自己的，或者它所在的两个值的属性的） */
export function scriptedProperty(expressions: KeyframeExpressions, property: TrackProperty): boolean {
  const compound = compoundOf(property);
  return expressions[property] !== undefined || (!!compound && expressions[compound.compound] !== undefined);
}

/**
 * 属性"关键帧的值"从哪来：轨道（关键帧效果），或者效果自己编出来的关键帧（进入、强调这些效果，见 effect-expressions.ts）。
 * at 是在这一遍里的位置（0–1）
 */
export interface KeyedSource {
  value(property: TrackProperty, at: number): number;
  keys(property: TrackProperty): readonly TrackKey[];
}

/** 轨道当关键帧的值 */
export function tracksSource(tracks: KeyframeTracks): KeyedSource {
  const tidy = new Map<TrackProperty, TrackKey[]>();
  const keys = (property: TrackProperty): TrackKey[] => {
    let list = tidy.get(property);
    if (!list) {
      list = tidyTrack(tracks[property]);
      tidy.set(property, list);
    }
    return list;
  };
  return { value: (property, at) => trackValueAt(keys(property), at, TRACK_REST[property]), keys };
}

/**
 * 一条动画的表达式怎么算（#204）：每个属性按时刻（秒）取值，有表达式的按表达式算，表达式里用到这个对象自己的别的属性
 * （thisLayer.transform.rotation、两个值的属性）时接着按这条动画算，互相引用时报 cycle（这几个都照关键帧走）；
 * 用到别的对象时问 context.others。
 *
 * 重复播放时（cycles > 1）几遍连在一起算：time 一直往前走（和 After Effects 一样），关键帧的值按这一遍里的位置取
 */
export class ExpressionEvaluator {
  private readonly active: KeyframeExpressions;
  private readonly seconds: number;
  private readonly stack = new Set<ExpressionProperty>();
  private readonly cache = new Map<string, ExpressionValue>();
  /** 正在算的这一点：时刻和它在这一遍里的位置（套过速度曲线的位置不一定等于时刻换算出来的） */
  private current: { time: number; at: number } | null = null;
  private readonly layers: ExpressionLayers;

  constructor(
    private readonly source: KeyedSource,
    expressions: KeyframeExpressions | undefined,
    duration: number,
    private readonly context: ExpressionContext = NO_CONTEXT,
    private readonly cycles = 1,
  ) {
    this.active = activeExpressions(expressions);
    this.seconds = Math.max(0, duration) / 1000;
    const others = context.others;
    const self: ExpressionLayer = {
      name: context.name ?? '',
      index: context.index,
      width: context.layer.width,
      height: context.layer.height,
      ...(context.layer.x !== undefined ? { x: context.layer.x } : {}),
      ...(context.layer.y !== undefined ? { y: context.layer.y } : {}),
      value: (property, time) => this.tryValue(property, time),
      keyed: (property, time) => this.keyed(property, time),
    };
    this.layers = {
      self,
      find: (ref) => {
        const found = others?.find(ref);
        if (!found || !others) return null;
        if (context.target !== undefined && found.id === context.target) return self;
        return {
          name: found.name,
          index: found.index,
          width: found.width,
          height: found.height,
          ...(found.x !== undefined ? { x: found.x } : {}),
          ...(found.y !== undefined ? { y: found.y } : {}),
          value: (property, time) => others.value(found.id, property, time),
        };
      },
    };
  }

  /** 有表达式的属性 */
  get expressions(): KeyframeExpressions {
    return this.active;
  }

  /** 时刻（秒）→ 在这一遍里的位置（0–1）。几遍连着算时，正好在两遍之间的时刻算前一遍的末尾 */
  position(time: number): number {
    if (this.current && time === this.current.time) return this.current.at;
    if (this.seconds <= 0) return time > 0 ? 1 : 0;
    const u = time / this.seconds;
    if (u <= 0) return 0;
    if (u >= this.cycles) return 1;
    return u - (Math.ceil(u) - 1);
  }

  /** 在某一点上算（time 秒，这一遍里的位置 at）：body 里取的值都按这一点 */
  at<T>(time: number, at: number, body: () => T): T {
    const previous = this.current;
    this.current = { time, at };
    this.cache.clear();
    try {
      return body();
    } finally {
      this.current = previous;
    }
  }

  /** 关键帧的值（不管表达式） */
  keyed(property: TrackProperty, time: number): number {
    return this.source.value(property, this.position(time));
  }

  /** 属性在某个时刻的值：有表达式时按表达式（出错、互相引用时照关键帧），否则是关键帧的值 */
  value(property: TrackProperty, time: number): number {
    return this.tryValue(property, time) ?? this.keyed(property, time);
  }

  /** 同上，但互相引用时返回 null（表达式里用到时好一路报上去） */
  tryValue(property: TrackProperty, time: number): number | null {
    const compound = compoundOf(property);
    if (compound && this.active[compound.compound] !== undefined) {
      const v = this.evaluate(compound.compound, time);
      return v === null ? null : Array.isArray(v) ? (v[compound.index] ?? 0) : (v as number);
    }
    if (this.active[property] === undefined) return this.keyed(property, time);
    const v = this.evaluate(property, time);
    return v === null ? null : Array.isArray(v) ? (v[0] ?? 0) : (v as number);
  }

  /** 表达式在某个时刻出的错（界面上显示）；没有表达式、没错时返回 null */
  error(name: ExpressionProperty, time: number, at = this.position(time)): ExpressionError | null {
    const source = this.active[name];
    if (source === undefined) return null;
    const compiled = compileExpression(source);
    if (!compiled.ok) return compiled.error;
    return this.at(time, at, () => {
      this.stack.add(name);
      try {
        const result = evaluateExpression(compiled.program, this.env(name, time));
        return result.ok ? null : result.error;
      } finally {
        this.stack.delete(name);
      }
    });
  }

  private evaluate(name: ExpressionProperty, time: number): ExpressionValue | null {
    const key = `${name}@${time}`;
    const cached = this.cache.get(key);
    if (cached !== undefined) return cached;
    if (this.stack.has(name)) return null;
    const env = this.env(name, time);
    const compiled = compileExpression(this.active[name]!);
    let value: ExpressionValue = env.value;
    if (compiled.ok) {
      this.stack.add(name);
      let result: ReturnType<typeof evaluateExpression>;
      try {
        result = evaluateExpression(compiled.program, env);
      } finally {
        this.stack.delete(name);
      }
      // 互相引用：不记下来（换个先后可能就不在环里），往上报
      if (!result.ok && result.error.code === 'cycle') return null;
      if (result.ok) value = result.value;
    }
    this.cache.set(key, value);
    return value;
  }

  private env(name: ExpressionProperty, time: number): ExpressionEnv {
    const parts: readonly TrackProperty[] = isCompoundProperty(name) ? COMPOUND_PROPERTIES[name] : [name];
    const keyedAt = (t: number): ExpressionValue =>
      parts.length === 1 ? this.keyed(parts[0]!, t) : parts.map((p) => this.keyed(p, t));
    // 两个值的属性：两条轨道的关键帧时刻合在一起
    const positions: number[] = [];
    for (const part of parts) {
      for (const key of this.source.keys(part)) {
        if (!positions.some((at) => Math.abs(at - key.at) < MIN_KEY_GAP)) positions.push(key.at);
      }
    }
    positions.sort((a, b) => a - b);
    const s = this.seconds;
    return {
      time,
      value: keyedAt(time),
      valueAtTime: keyedAt,
      keys: positions.map((at) => ({
        time: at * s,
        value: parts.length === 1 ? this.source.value(parts[0]!, at) : parts.map((p) => this.source.value(p, at)),
      })),
      duration: s,
      index: this.context.index,
      layer: this.context.layer,
      comp: this.context.comp,
      seed: expressionSeed(`${this.context.seed}:${name}`),
      layers: this.layers,
    };
  }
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
  const evaluator = new ExpressionEvaluator(tracksSource(tracks), expressions, duration, context);
  const time = (at * Math.max(0, duration)) / 1000;
  return evaluator.at(time, at, () => evaluator.value(property, time));
}

/** 表达式算某一刻时的环境（一个数的属性，不带别的对象；界面上检查表达式、测试用） */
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

/** 编关键帧时取的一个点：在整段里的位置 offset（几遍连着编时是几遍合起来的），这一遍里的位置 at，第几遍 cycle */
export interface SamplePoint {
  offset: number;
  at: number;
  cycle: number;
}

/** 几遍连着编时整段最多取多少个点 */
export const MAX_CYCLE_SAMPLES = 900;

/**
 * 取点（#204）。一遍时：按每秒 perSecond 个均匀取（min 到 max 个），加上 extra 里的位置，at 就是 offset
 * （速度曲线播放时再套）。几遍连着编时（cycles > 1）：按整段的长度取（最多 MAX_CYCLE_SAMPLES 个），每一遍的
 * 速度曲线（ease）算进 at 里（播放时整段匀速），两遍之间在同一个位置放两个点：前一遍的末尾、后一遍的开头，一下跳过去。
 * 整段最多 maxTotal 个点
 */
export function samplePoints(
  duration: number,
  perSecond: number,
  min: number,
  max: number,
  extra: readonly number[] = [],
  cycles = 1,
  ease: (t: number) => number = (t) => t,
  maxTotal = MAX_CYCLE_SAMPLES,
): SamplePoint[] {
  const seconds = Math.max(0, duration) / 1000;
  if (cycles <= 1) {
    const n = Math.min(max, Math.max(min, Math.ceil(seconds * perSecond)));
    const at = new Set<number>();
    for (let i = 0; i <= n; i++) at.add(round(i / n, 4));
    for (const t of extra) at.add(round(Math.min(1, Math.max(0, t)), 4));
    return [...at].sort((a, b) => a - b).map((offset) => ({ offset, at: offset, cycle: 0 }));
  }
  const total = Math.min(maxTotal, Math.max(min * cycles, Math.ceil(seconds * cycles * perSecond)));
  const m = Math.max(2, Math.round(total / cycles));
  const points: SamplePoint[] = [];
  for (let k = 0; k < cycles; k++) {
    for (let j = 0; j <= m; j++) {
      const u = j / m;
      points.push({
        offset: round((k + u) / cycles, 6),
        at: Math.min(1, Math.max(0, ease(u))),
        cycle: k,
      });
    }
  }
  return points;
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

/** 编关键帧时的选项：表达式、算表达式的情况；重复的几遍连着编（cycles，这时每一遍的速度曲线 ease 算进去） */
export interface FrameOptions {
  expressions?: KeyframeExpressions;
  context?: ExpressionContext;
  cycles?: number;
  ease?: (t: number) => number;
}

/**
 * 把轨道编成 Web Animations 的关键帧：缩放、旋转、不透明度作用在对象自己上（fx，以中心为原点），挪动是整体平移（move）。
 * 有表达式的属性按表达式算（options.expressions，这时总是按下面第二种取点）。
 * - 各条轨道的关键帧都在同样的几个位置、每一段的缓动也一样时（以前的关键帧都是这样），一个关键帧编成一帧，
 *   缓动写在帧上，和以前一样；
 * - 对不齐时（每个属性各有各的关键帧、各有各的缓动），Web Animations 的一组关键帧只能有一种分段，就按时长每秒取 60 个点
 *   （至少 8、最多 240 个，加上每个关键帧的位置；定格的在跳之前多取一个点），点和点之间匀速，各属性按自己的缓动算准。
 * - 有表达式又重复播放时，几遍连着编成一段（options.cycles，见 samplePoints），time 一直往前走。
 * 都是相对对象原来的样子；没有挪动时不编平移的那一组
 */
export function trackFrames(
  tracks: KeyframeTracks,
  duration: number,
  options: FrameOptions = {},
): { fx: Frame[]; move?: Frame[] } {
  // 只管变换的属性；宽高、圆角编成胶片（paintFrames）
  const expressions = activeExpressions(options.expressions);
  for (const p of [...SHAPE_PROPERTIES, 'size'] as const) delete (expressions as Record<string, string>)[p];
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

  const cycles = scripted ? Math.max(1, Math.floor(options.cycles ?? 1)) : 1;
  let points: (SamplePoint & { easing: string })[];
  if (aligned) {
    points = times.map((at, i) => ({
      offset: at,
      at,
      cycle: 0,
      easing: easingCss(present.length > 0 ? tidy[present[0]!]![i]!.easing : undefined),
    }));
  } else {
    // 定格的那一段：在下一帧之前多取一个点，跳得干脆
    const extra = [...times];
    for (const p of present) {
      const keys = tidy[p]!;
      keys.forEach((k, i) => {
        if (k.easing === 'hold' && keys[i + 1]) extra.push(Math.max(k.at, keys[i + 1]!.at - 0.0005));
      });
    }
    points = samplePoints(duration, SAMPLES_PER_SECOND, MIN_SAMPLES, MAX_SAMPLES, extra, cycles, options.ease).map(
      (point) => ({ ...point, easing: 'linear' }),
    );
  }

  const evaluator = new ExpressionEvaluator(tracksSource(tidy), expressions, duration, options.context, cycles);
  const seconds = Math.max(0, duration) / 1000;
  const values = points.map((point) => {
    const time = (point.cycle + point.at) * seconds;
    return evaluator.at(time, point.at, () => {
      const out = {} as Record<TransformProperty, number>;
      for (const p of TRANSFORM_PROPERTIES) {
        out[p] = scriptedProperty(expressions, p)
          ? Math.min(1e6, Math.max(-1e6, evaluator.value(p, time)))
          : evaluator.keyed(p, time);
      }
      return out;
    });
  });
  const fx = points.map(({ offset, easing }, i) => {
    const v = values[i]!;
    const sx = round(v.scaleX, 4);
    const sy = round(v.scaleY, 4);
    return {
      offset,
      transform: `rotate(${round(v.rotate, 2)}deg) ${sx === sy ? `scale(${sx})` : `scale(${sx}, ${sy})`}`,
      opacity: round(Math.min(1, Math.max(0, v.opacity)), 4),
      easing,
    };
  });
  if (!tidy.x && !tidy.y && !scriptedProperty(expressions, 'x') && !scriptedProperty(expressions, 'y')) return { fx };
  const move = points.map(({ offset, easing }, i) => ({
    offset,
    translate: `${round(values[i]!.x, 2)}px ${round(values[i]!.y, 2)}px`,
    easing,
  }));
  return { fx, move };
}
