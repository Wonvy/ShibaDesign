import { cssEasingFunction, layerPoser, slideTimeline, type LayerPose } from './animation-time';
import { effectExpressions, expressFrames, insetFractions } from './effect-expressions';
import { paintFrames, type ColorTracks } from './keyframe-paint';
import {
  TRACK_REST,
  activeExpressions,
  easingCss,
  trackFrames,
  tracksOf,
  type KeyEasing,
  type KeyframeEasing,
  type KeyframeExpressions,
  type KeyframeTracks,
  type OtherLayers,
  type TrackProperty,
} from './keyframe-tracks';
import type { NodeId, SoundRef, Subpath } from './model';
import { MOTION_PRESETS, motionPathEnds, sampleMotionPath } from './motion';
import type { Point, Rect } from './rect';
import type { TextUnit } from './text-units';

/**
 * 幻灯片动画：数据模型、效果库、时间安排。
 *
 * 模型和 PPT 的"动画窗格"是一回事：每页幻灯片有一个切换效果，和一张按顺序排列的动画列表。
 * 每条动画作用于这一页上的一个对象，属于"进入、强调、退出、动作路径"四类之一。
 *
 * 这个模块全是纯数据和纯函数，不碰 DOM。它把动画列表算成一组"什么时候、对谁、播哪些关键帧"，
 * 关键帧用的是 Web Animations API 的格式，播放器拿到后直接交给浏览器执行。
 */

export const ANIMATION_KINDS = ['entrance', 'emphasis', 'exit', 'motion'] as const;
export type AnimationKind = (typeof ANIMATION_KINDS)[number];

export const ANIMATION_STARTS = ['onClick', 'withPrevious', 'afterPrevious'] as const;
/** 单击时 / 与上一动画同时 / 上一动画之后 */
export type AnimationStart = (typeof ANIMATION_STARTS)[number];

export const DIRECTIONS = ['left', 'right', 'top', 'bottom'] as const;
/** 进入时表示"从哪边来"，退出时表示"往哪边去" */
export type Direction = (typeof DIRECTIONS)[number];

export interface SlideAnimation {
  id: string;
  /** 作用的对象，必须是这一页幻灯片的直接子节点 */
  target: NodeId;
  /** 效果 id，见 effects 注册表 */
  effect: string;
  start: AnimationStart;
  /** 时长，毫秒 */
  duration: number;
  /** 开始前的等待，毫秒 */
  delay: number;
  direction?: Direction;
  /**
   * 动作路径：对象沿着走的线，锚点模型同钢笔路径。坐标是幻灯片坐标里相对对象中心的位移，起点通常是 (0, 0)。
   * 同一个对象有好几条动作路径时，后一条从前一条的终点接着走（见 scheduleAnimations）。只有动作路径效果用它
   */
  path?: Subpath;
  /**
   * 沿路径转向：对象跟着路径的方向转，起点处是它本来的角度，路径拐多少它就转多少。只对动作路径有用，省略表示不转
   */
  orient?: boolean;
  /**
   * 文本动画：文字按段落、词或单个字拆开，一部分接一部分地播（每部分播同样的效果，开始时刻错开 textDelay）。
   * 只对文本对象有用，动作路径不拆（整个对象沿路径走）。省略表示整体播放
   */
  textUnit?: TextUnit;
  /** 文本动画相邻两部分开始的间隔，毫秒。省略时按单位取默认值（DEFAULT_TEXT_DELAY） */
  textDelay?: number;
  /**
   * 按段落时每段单击一次（PPT 的"按第一级段落"）：第一段按这条动画自己的开始方式播，后面每一段各占一次单击，
   * 每段都先等 delay。只在 textUnit 是 paragraph 时有用，省略表示各段按间隔接着播
   */
  paragraphClick?: boolean;
  /**
   * 重复：一共播几次（2 到 MAX_REPEAT），或者一直重复到下一次单击（UNTIL_CLICK，下一次单击时停在播完一遍的样子）。
   * 省略表示播一次
   */
  repeat?: number | typeof UNTIL_CLICK;
  /**
   * 关键帧（"关键帧"效果用，#52）：这条动画过程中的几个时刻对象是什么样（相对它原来的样子挪多少、缩放、旋转、
   * 不透明度），中间按每一帧的缓动过渡。按时刻排好，至少两帧。见 keyframesEffect
   */
  keyframes?: readonly AnimationKeyframe[];
  /**
   * 关键帧的属性轨道（#199）：每个属性各有各的关键帧和缓动，见 keyframe-tracks.ts。有它时不看 keyframes；
   * 在界面上改过关键帧以后存成它
   */
  tracks?: KeyframeTracks;
  /** 属性的表达式（After Effects 式）："关键帧"效果用，见 keyframe-expression.ts。省略表示没有 */
  expressions?: KeyframeExpressions;
  /** 颜色的关键帧（填充、文字的颜色）："关键帧"效果用，见 keyframe-paint.ts。省略表示没有 */
  colorTracks?: ColorTracks;
  /**
   * 这条动画开始时放的声音（PPT 的"效果选项 → 声音"，#196）：飞进来时嗖的一声这类。文字拆开播时只在第一部分开始时放一次，
   * 翻到别的页时停（soundKeep 时接着放完）。省略表示没有
   */
  sound?: SoundRef;
  /** 这条动画的声音翻页时不停、接着放完（#206）。省略是翻页时停 */
  soundKeep?: boolean;
  /**
   * 速度曲线：整条动画按这条曲线走（预设的或者贝塞尔曲线），代替效果自带的缓动。关键帧动画是给整串关键帧再套一层
   * （先慢后快地走完所有关键帧）。省略表示用效果自带的
   */
  easing?: KeyEasing;
}

/** 以前的关键帧（#52，现在读的时候换成轨道，见 tracksOf）：都是相对对象原来的样子，省略的是不变 */
export interface AnimationKeyframe {
  /** 在这条动画里的位置，0–1（乘上时长是时刻） */
  at: number;
  /** 往右、往下挪多少，幻灯片坐标 */
  x?: number;
  y?: number;
  /** 缩放，1 是原来大小 */
  scale?: number;
  /** 旋转，度，顺时针 */
  rotate?: number;
  /** 不透明度 0–1 */
  opacity?: number;
  /** 从这一帧到下一帧怎么过渡，省略是 easeInOut */
  easing?: KeyframeEasing;
}

/** 一条动画最多几个关键帧 */
export const MAX_KEYFRAMES = 100;

/** 关键帧效果的 id */
export const KEYFRAMES_EFFECT = 'emphasis.keyframes';

/** 整理关键帧：按时刻排好、夹到 0–1；开头、结尾没有帧时补上（照最近的一帧） */
export function tidyKeyframes(list: readonly AnimationKeyframe[] | undefined): AnimationKeyframe[] {
  const sorted = [...(list ?? [])]
    .map((k) => ({ ...k, at: Math.min(1, Math.max(0, Number.isFinite(k.at) ? k.at : 0)) }))
    .sort((a, b) => a.at - b.at);
  if (sorted.length === 0) return [{ at: 0 }, { at: 1 }];
  if (sorted[0]!.at > 0) sorted.unshift({ ...sorted[0]!, at: 0 });
  if (sorted[sorted.length - 1]!.at < 1) sorted.push({ ...sorted[sorted.length - 1]!, at: 1 });
  return sorted;
}

/** 关键帧之间某个时刻（0–1）的样子：两边的帧按线性插值（加新帧时用） */
export function keyframeAt(list: readonly AnimationKeyframe[], at: number): AnimationKeyframe {
  const frames = tidyKeyframes(list);
  let i = 0;
  while (i + 1 < frames.length && frames[i + 1]!.at < at) i++;
  const a = frames[i]!;
  const b = frames[Math.min(i + 1, frames.length - 1)]!;
  const t = b.at > a.at ? (at - a.at) / (b.at - a.at) : 0;
  const mix = (x: number | undefined, y: number | undefined, rest: number): number => {
    const value = (x ?? rest) + ((y ?? rest) - (x ?? rest)) * t;
    return Math.round(value * 1000) / 1000;
  };
  return {
    at,
    x: mix(a.x, b.x, 0),
    y: mix(a.y, b.y, 0),
    scale: mix(a.scale, b.scale, 1),
    rotate: mix(a.rotate, b.rotate, 0),
    opacity: mix(a.opacity, b.opacity, 1),
    ...(a.easing ? { easing: a.easing } : {}),
  };
}

/** 重复到下一次单击 */
export const UNTIL_CLICK = 'untilClick';
export const MAX_REPEAT = 100;
/** 文本动画相邻两部分开始的默认间隔，毫秒 */
export const DEFAULT_TEXT_DELAY: Readonly<Record<TextUnit, number>> = { paragraph: 300, word: 120, char: 50 };
/** 文本动画间隔的上限，毫秒 */
export const MAX_TEXT_DELAY = 10000;

/** 一条动画按什么拆文字：设了单位、而且不是动作路径时才拆（对象是不是文本由调用方看） */
export function textUnitOf(animation: SlideAnimation): TextUnit | null {
  if (!animation.textUnit) return null;
  return getEffect(animation.effect)?.kind === 'motion' ? null : animation.textUnit;
}

/** 文本动画相邻两部分开始的间隔，毫秒 */
export function textDelayOf(animation: SlideAnimation, unit: TextUnit): number {
  const delay = animation.textDelay;
  return delay !== undefined && Number.isFinite(delay)
    ? Math.min(MAX_TEXT_DELAY, Math.max(0, delay))
    : DEFAULT_TEXT_DELAY[unit];
}

const UNIT_ORDER: readonly TextUnit[] = ['paragraph', 'word', 'char'];

/**
 * 一个对象的动画里最细的拆法：文字要拆到这么细，粗一些的动画把几部分合成一组一起播。没有要拆的动画时返回 null
 */
export function finestTextUnit(animations: readonly SlideAnimation[], target: NodeId): TextUnit | null {
  let finest = -1;
  for (const animation of animations) {
    if (animation.target !== target) continue;
    const unit = textUnitOf(animation);
    if (unit) finest = Math.max(finest, UNIT_ORDER.indexOf(unit));
  }
  return finest >= 0 ? UNIT_ORDER[finest]! : null;
}

/**
 * 一条动画占几次单击：按段落、每段单击一次时是段数（文本拆得开的话），否则是 1。
 * paragraphs 是对象的文字有几段（不是文本时传 0）
 */
export function animationClicks(animation: SlideAnimation, paragraphs: number): number {
  return animation.paragraphClick === true && textUnitOf(animation) === 'paragraph' ? Math.max(1, paragraphs) : 1;
}

/** 一条动画播几遍：loop 表示一直重复到下一次单击（排时间时按一遍算） */
export function repeatOf(animation: SlideAnimation): { iterations: number; loop: boolean } {
  const { repeat } = animation;
  if (repeat === UNTIL_CLICK) return { iterations: 1, loop: true };
  if (typeof repeat === 'number' && Number.isFinite(repeat)) {
    return { iterations: Math.min(MAX_REPEAT, Math.max(1, Math.round(repeat))), loop: false };
  }
  return { iterations: 1, loop: false };
}

export const TRANSITION_EFFECTS = ['none', 'fade', 'push', 'zoom', 'smooth'] as const;
/** smooth 是"平滑"：两页之间同一个对象自动补间移动，相当于 PPT 的平滑切换 */
export type TransitionEffect = (typeof TRANSITION_EFFECTS)[number];

/** 进入这一页时的切换效果 */
export interface SlideTransition {
  effect: TransitionEffect;
  /** 时长，毫秒 */
  duration: number;
  direction?: Direction;
}

export const DEFAULT_ANIMATION_DURATION = 500;
export const DEFAULT_TRANSITION: SlideTransition = { effect: 'none', duration: 600 };

// ───────────── 效果库 ─────────────

/** 一帧关键帧：CSS 属性名 → 值，可带 offset（0–1） */
export type Keyframe = Record<string, string | number>;

export interface EffectContext {
  /** 对象在幻灯片坐标里的外接矩形（前面的动作路径把它挪过的话，是挪过之后的位置） */
  box: Rect;
  slide: { width: number; height: number };
  direction: Direction;
  /** 这条动画的动作路径 */
  path?: Subpath;
  /** 动作路径：沿路径转向 */
  orient?: boolean;
  /** 关键帧效果：这条动画以前的关键帧 */
  keyframes?: readonly AnimationKeyframe[];
  /** 关键帧效果：这条动画的属性轨道（有它时不看 keyframes） */
  tracks?: KeyframeTracks;
  /** 这条动画播一遍的时长，毫秒（关键帧效果按它决定取点的密度） */
  duration?: number;
  /** 关键帧效果：属性的表达式 */
  expressions?: KeyframeExpressions;
  /** 关键帧效果：颜色的关键帧 */
  colorTracks?: ColorTracks;
  /** 关键帧效果：这条动画的 id（表达式随机数的种子） */
  id?: string;
  /** 对象在这一页上的层序（最上面是 1）和这一页一共几层（表达式的 index、thisComp.numLayers） */
  layer?: { index: number; count: number };
  /** 关键帧效果：几遍连着编（有表达式又重复播放时，见 ScheduledAnimation.cycles）和每一遍的缓动 */
  cycles?: number;
  ease?: (t: number) => number;
  /** 关键帧效果：表达式里的这个对象（id、名字）和这一页上别的对象 */
  target?: NodeId;
  name?: string;
  others?: OtherLayers;
}

export interface EffectFrames {
  /**
   * 作用在对象自身上的关键帧（缩放、旋转、透明度、裁剪），以对象中心为原点。
   * 省略表示这个效果没有这一部分。
   */
  fx?: Keyframe[];
  /** 让对象在幻灯片上整体平移的关键帧，用 CSS 的 translate 属性，单位是幻灯片坐标 */
  move?: Keyframe[];
  /**
   * 宽高、圆角、颜色每一刻的值（关键帧效果，见 keyframe-paint.ts 的 paintFrames）：一格一格地换，不在两格之间过渡。
   * 省略表示没有
   */
  paint?: Keyframe[];
  easing: string;
}

/**
 * 一个动画效果。新增效果：写一个 EffectDef，调用 registerEffect。
 * 播放器、编辑界面都不需要改——界面上的效果列表就是从注册表里读的。
 */
export interface EffectDef {
  id: string;
  kind: AnimationKind;
  /** 是否有方向可选（飞入、擦除这类） */
  directional?: boolean;
  /** 没有过程、瞬间完成的效果（出现、消失） */
  instant?: boolean;
  /** 动作路径效果：新加这条动画时给它的路径。自定义路径没有，要在画布上画 */
  defaultPath?(slide: { width: number; height: number }): Subpath;
  /** 关键帧效果：新加这条动画时给它的轨道和时长 */
  defaultTracks?(): { tracks: KeyframeTracks; duration: number };
  build(ctx: EffectContext): EffectFrames;
}

const effects = new Map<string, EffectDef>();

export function registerEffect(def: EffectDef): void {
  effects.set(def.id, def);
}

export function getEffect(id: string): EffectDef | undefined {
  return effects.get(id);
}

export function listEffects(kind?: AnimationKind): EffectDef[] {
  const all = [...effects.values()];
  return kind ? all.filter((e) => e.kind === kind) : all;
}

const EASE_OUT = 'cubic-bezier(0.16, 1, 0.3, 1)';
const EASE_IN = 'cubic-bezier(0.7, 0, 0.84, 0)';
const EASE_IN_OUT = 'cubic-bezier(0.65, 0, 0.35, 1)';

/** 把对象从某个方向完全移出幻灯片需要的位移 */
function offscreen(ctx: EffectContext): { x: number; y: number } {
  const { box, slide } = ctx;
  switch (ctx.direction) {
    case 'left':
      return { x: -(box.x + box.w), y: 0 };
    case 'right':
      return { x: slide.width - box.x, y: 0 };
    case 'top':
      return { x: 0, y: -(box.y + box.h) };
    case 'bottom':
      return { x: 0, y: slide.height - box.y };
  }
}

/** 从某个方向把对象整个裁掉时的 clip-path */
function clippedFrom(direction: Direction): string {
  switch (direction) {
    case 'left':
      return 'inset(0 100% 0 0)';
    case 'right':
      return 'inset(0 0 0 100%)';
    case 'top':
      return 'inset(0 0 100% 0)';
    case 'bottom':
      return 'inset(100% 0 0 0)';
  }
}

const SHOWN = 'inset(0 0 0 0)';
const px = (x: number, y: number): string => `${x}px ${y}px`;
const REST = px(0, 0);

/** 把一个进入效果倒过来，就是对应的退出效果 */
function reversed(frames: EffectFrames): EffectFrames {
  return {
    fx: frames.fx ? [...frames.fx].reverse() : undefined,
    move: frames.move ? [...frames.move].reverse() : undefined,
    easing: EASE_IN,
  };
}

const ENTRANCES: Omit<EffectDef, 'kind'>[] = [
  { id: 'appear', instant: true, build: () => ({ easing: 'linear' }) },
  { id: 'fade', build: () => ({ fx: [{ opacity: 0 }, { opacity: 1 }], easing: 'ease-out' }) },
  {
    id: 'fly',
    directional: true,
    build(ctx) {
      const from = offscreen(ctx);
      return { move: [{ translate: px(from.x, from.y) }, { translate: REST }], easing: EASE_OUT };
    },
  },
  {
    id: 'float',
    directional: true,
    build(ctx) {
      // 从指定方向浮进来一小段距离，同时淡入
      const sign = ctx.direction === 'left' || ctx.direction === 'top' ? -1 : 1;
      const horizontal = ctx.direction === 'left' || ctx.direction === 'right';
      const distance = 0.06 * Math.min(ctx.slide.width, ctx.slide.height);
      const from = horizontal ? px(sign * distance, 0) : px(0, sign * distance);
      return {
        move: [{ translate: from }, { translate: REST }],
        fx: [{ opacity: 0 }, { opacity: 1 }],
        easing: EASE_OUT,
      };
    },
  },
  {
    id: 'zoom',
    build: () => ({
      fx: [
        { transform: 'scale(0.3)', opacity: 0 },
        { transform: 'scale(1)', opacity: 1 },
      ],
      easing: EASE_OUT,
    }),
  },
  {
    id: 'wipe',
    directional: true,
    build: (ctx) => ({ fx: [{ clipPath: clippedFrom(ctx.direction) }, { clipPath: SHOWN }], easing: EASE_IN_OUT }),
  },
];

for (const def of ENTRANCES) {
  registerEffect({ ...def, kind: 'entrance', id: `entrance.${def.id}` });
  // 每个进入效果都有一个倒放的退出效果。出现的反面叫消失，其余同名
  const exitId = def.id === 'appear' ? 'disappear' : def.id;
  registerEffect({ ...def, kind: 'exit', id: `exit.${exitId}`, build: (ctx) => reversed(def.build(ctx)) });
}

registerEffect({
  id: 'emphasis.pulse',
  kind: 'emphasis',
  build: () => ({
    fx: [{ transform: 'scale(1)' }, { transform: 'scale(1.12)' }, { transform: 'scale(1)' }],
    easing: EASE_IN_OUT,
  }),
});
registerEffect({
  id: 'emphasis.spin',
  kind: 'emphasis',
  build: () => ({ fx: [{ transform: 'rotate(0deg)' }, { transform: 'rotate(360deg)' }], easing: EASE_IN_OUT }),
});
registerEffect({
  id: 'emphasis.shake',
  kind: 'emphasis',
  build: () => ({
    fx: [
      { transform: 'rotate(0deg)' },
      { transform: 'rotate(-6deg)' },
      { transform: 'rotate(5deg)' },
      { transform: 'rotate(-3deg)' },
      { transform: 'rotate(2deg)' },
      { transform: 'rotate(0deg)' },
    ],
    easing: 'ease-in-out',
  }),
});
registerEffect({
  id: 'emphasis.flash',
  kind: 'emphasis',
  build: () => ({
    fx: [{ opacity: 1 }, { opacity: 0.15 }, { opacity: 1 }, { opacity: 0.15 }, { opacity: 1 }],
    easing: 'linear',
  }),
});

/**
 * 关键帧（#52、#199）：轨道编成 Web Animations 的关键帧（见 trackFrames）：缩放、旋转、不透明度作用在对象自己上
 * （以中心为原点），挪动是整体平移。以前的关键帧先换成轨道（tracksOf），编出来和以前一样。和动画列表共用同一条动画，
 * 播放器、预览、导出视频都不用另外认它
 */
registerEffect({
  id: KEYFRAMES_EFFECT,
  kind: 'emphasis',
  defaultTracks: () => {
    // 跳一下：往上 40、放大一点，再回来
    const up = (value: number, rest: number) => [
      { at: 0, value: rest },
      { at: 0.5, value, easing: 'easeIn' as const },
      { at: 1, value: rest, easing: 'easeOut' as const },
    ];
    return { tracks: { y: up(-40, 0), scaleX: up(1.1, 1), scaleY: up(1.1, 1) }, duration: 1200 };
  },
  build(ctx) {
    const tracks = tracksOf({ tracks: ctx.tracks, keyframes: ctx.keyframes });
    const options = {
      expressions: ctx.expressions,
      context: {
        seed: ctx.id ?? '',
        index: ctx.layer?.index ?? 1,
        layer: { width: ctx.box.w, height: ctx.box.h, x: ctx.box.x, y: ctx.box.y },
        comp: { width: ctx.slide.width, height: ctx.slide.height, numLayers: ctx.layer?.count ?? 1 },
        ...(ctx.target !== undefined ? { target: ctx.target } : {}),
        ...(ctx.name !== undefined ? { name: ctx.name } : {}),
        ...(ctx.others ? { others: ctx.others } : {}),
      },
      ...(ctx.cycles ? { cycles: ctx.cycles } : {}),
      ...(ctx.ease ? { ease: ctx.ease } : {}),
    };
    const frames = trackFrames(tracks, ctx.duration ?? 1000, options);
    const paint = paintFrames(tracks, ctx.colorTracks, ctx.duration ?? 1000, options);
    return { ...frames, ...(paint ? { paint } : {}), easing: 'linear' };
  },
});

/**
 * 效果自带的缓动（CSS 的写法）：界面上"速度曲线"选"效果自带"时画给人看。瞬间完成的、不认识的效果返回 null
 */
export function effectEasing(effect: string): string | null {
  const def = getEffect(effect);
  if (!def || def.instant) return null;
  return def.build({ box: { x: 0, y: 0, w: 100, h: 100 }, slide: { width: 1000, height: 1000 }, direction: 'left' })
    .easing;
}

// ───────────── 动作路径 ─────────────

/** 坐标保留两位小数，导出的网页里关键帧不会是一长串数字 */
const round2 = (v: number): number => Math.round(v * 100) / 100;

/**
 * 沿路径按弧长等分取点，排成 translate 关键帧。路径没有长度时停在起点。
 * 沿路径转向时再按每个点的切线方向排一组旋转关键帧（offset 和平移的一一对应，两组用同一个缓动，播放时同步）
 */
function motionFrames(ctx: EffectContext): EffectFrames {
  const points = ctx.path ? sampleMotionPath(ctx.path) : [];
  if (points.length === 0) return { easing: EASE_IN_OUT };
  if (points.length === 1) points.push(points[0]!);
  const n = points.length - 1;
  const frames: EffectFrames = {
    move: points.map((p, i) => ({ translate: px(round2(p.x), round2(p.y)), offset: i / n })),
    easing: EASE_IN_OUT,
  };
  if (ctx.orient) {
    const angles = pathAngles(points);
    frames.fx = angles.map((a, i) => ({
      transform: `rotate(${Math.round((a - angles[0]!) * 10) / 10}deg)`,
      offset: i / n,
    }));
  }
  return frames;
}

/**
 * 每个点处路径的方向（度）：用前后两个点的连线（两头用相邻的点），连续的角度不会从 179° 跳到 -179°，
 * 转了一圈就是 360°。两个点重合、方向算不出来时沿用前一个
 */
export function pathAngles(points: readonly Point[]): number[] {
  const out: number[] = [];
  let last: number | null = null;
  for (let i = 0; i < points.length; i++) {
    const a = points[Math.max(0, i - 1)]!;
    const b = points[Math.min(points.length - 1, i + 1)]!;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    let angle: number = Math.hypot(dx, dy) > 1e-9 ? (Math.atan2(dy, dx) * 180) / Math.PI : (last ?? 0);
    if (last !== null) {
      while (angle - last > 180) angle -= 360;
      while (angle - last < -180) angle += 360;
    }
    out.push(angle);
    last = angle;
  }
  // 开头几个点算不出方向时，用后面第一个算得出的
  const first = out.findIndex((_, i) => {
    const a = points[Math.max(0, i - 1)]!;
    const b = points[Math.min(points.length - 1, i + 1)]!;
    return Math.hypot(b.x - a.x, b.y - a.y) > 1e-9;
  });
  if (first > 0) for (let i = 0; i < first; i++) out[i] = out[first]!;
  return out;
}

for (const id of ['line', 'arc', 'circle'] as const) {
  registerEffect({ id: `motion.${id}`, kind: 'motion', defaultPath: MOTION_PRESETS[id], build: motionFrames });
}
/** 自定义路径：在画布上从对象中心开始画 */
export const CUSTOM_MOTION_EFFECT = 'motion.custom';
registerEffect({ id: CUSTOM_MOTION_EFFECT, kind: 'motion', build: motionFrames });

/** 把关键帧里的 translate 整体挪一段（前面的动作路径把对象挪走了，后面的平移从那里算起） */
function shiftMove(frames: Keyframe[] | undefined, by: Point): Keyframe[] | undefined {
  if (!frames || (by.x === 0 && by.y === 0)) return frames;
  return frames.map((frame) => {
    const match = typeof frame.translate === 'string' ? /^(\S+)px (\S+)px$/.exec(frame.translate) : null;
    if (!match) return frame;
    return { ...frame, translate: px(round2(Number(match[1]) + by.x), round2(Number(match[2]) + by.y)) };
  });
}

// ───────────── 时间安排 ─────────────

/** 排好时间的一条动画，播放器直接执行 */
export interface ScheduledAnimation {
  /** 来自哪一条动画（SlideAnimation.id）。编译给播放器时去掉 */
  source: string;
  /** 作用的对象 */
  target: NodeId;
  /** 文本动画：作用于对象里的哪一部分（TextPartBox.id）。省略表示整个对象 */
  part?: string;
  /**
   * 文本动画：和这一部分一起播的几部分（含它自己，按粗一些的单位播时同一段、同一个词的几部分）。
   * 缩放、旋转、擦除要按这一组的中心和范围做（见 partFx）。只有一部分时省略
   */
  group?: readonly string[];
  /** 相对这一步开始的时刻，毫秒 */
  start: number;
  /** 播一遍的时长 */
  duration: number;
  /** 播几遍，省略表示一遍 */
  iterations?: number;
  /** 一直重复到下一次单击 */
  loop?: boolean;
  /**
   * 有表达式又重复播放时几遍连着编成一段（#204）：fx、move、paint 是这么多遍连起来的（表达式的 time 一直往前走，
   * 每一遍的缓动已经算进去，easing 是匀速）。播放时一段的时长是 duration × cycles，播 iterations ÷ cycles 段
   * （一直重复的照样一直重复）。duration、iterations 还是一遍的时长和遍数。省略是 1
   */
  cycles?: number;
  easing: string;
  fx?: Keyframe[];
  move?: Keyframe[];
  /** 宽高、圆角、颜色的胶片（见 EffectFrames.paint）。拆开播的文字不带。编译给播放器时换成 cells */
  paint?: Keyframe[];
  /** 开始时把对象显示出来（进入效果） */
  show: boolean;
  /** 结束时把对象藏起来（退出效果） */
  hide: boolean;
}

export interface SlideSchedule {
  /**
   * 一页的动画分成若干步。第 0 步在进入这一页后自动播放，之后每单击一次播放一步。
   * 第 0 步可能是空的。
   */
  steps: ScheduledAnimation[][];
  /** 进入这一页时应该先藏起来的对象：它们的第一条动画是进入效果 */
  hiddenAtStart: NodeId[];
  /** 进入这一页时应该先藏起来的文字部分：对象的第一条动画是拆开播的进入效果 */
  hiddenPartsAtStart: string[];
}

/** 文本对象拆开后的一部分（按这个对象的动画里最细的单位拆，见 finestTextUnit） */
export interface TextPartBox {
  id: string;
  /** 幻灯片坐标里的外接矩形 */
  box: Rect;
  /** 属于第几段、第几个词：按粗一些的单位播的动画，同一段、同一个词的几部分一起播 */
  paragraph: number;
  word: number;
}

export interface ScheduleInput {
  slide: { width: number; height: number };
  /** 这一页上每个可以做动画的对象在幻灯片坐标里的外接矩形。不在这里面的对象，对应的动画会被忽略 */
  boxes: ReadonlyMap<NodeId, Rect>;
  /** 拆开的文本对象的各部分，按先后排好。没有的对象不拆（textUnit 当作没设） */
  parts?: ReadonlyMap<NodeId, readonly TextPartBox[]>;
  /** 每个对象在这一页上的层序（最上面是 1）和一共几层，关键帧的表达式用（index、thisComp.numLayers）。省略时都当 1 */
  layers?: { index: ReadonlyMap<NodeId, number>; count: number };
  /** 每个对象的名字（表达式的 thisComp.layer("名字")），界面层按显示名给。省略时只能按层序找 */
  names?: ReadonlyMap<NodeId, string>;
}

/** 几遍连着编时一段最长多少毫秒（再长的分成几段一样长的，每段从头算 time） */
export const MAX_CYCLE_SPAN = 30000;

/**
 * 有表达式又重复播放时几遍连着编（见 ScheduledAnimation.cycles）：一段不超过 MAX_CYCLE_SPAN；一直重复到单击的编一段、
 * 一段一段地重复；播几遍的能全编进一段就全编，不能时分成几段一样长的（取能整除的），分不了就不连着编
 */
export function cyclesFor(duration: number, iterations: number, loop: boolean): number {
  if (duration <= 0 || (!loop && iterations <= 1)) return 1;
  const fit = Math.max(1, Math.floor(MAX_CYCLE_SPAN / duration));
  if (loop) return Math.min(fit, MAX_REPEAT);
  if (iterations <= fit) return iterations;
  for (let c = fit; c > 1; c--) if (iterations % c === 0) return c;
  return 1;
}

/** 某个样子里某个属性的值（和轨道的属性一样，相对原来的样子） */
function poseValue(pose: LayerPose, property: TrackProperty): number {
  switch (property) {
    case 'x':
    case 'y':
    case 'scaleX':
    case 'scaleY':
    case 'rotate':
    case 'opacity':
      return pose[property];
    default:
      return pose.paint?.[property] ?? TRACK_REST[property];
  }
}

/** 有向图的强连通分量（Tarjan）：先出来的是被依赖的（边从用的指向被用的），一个分量里的互相依赖 */
function stronglyConnected(nodes: readonly string[], edges: ReadonlyMap<string, readonly string[]>): string[][] {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const out: string[][] = [];
  let counter = 0;
  const visit = (v: string): void => {
    index.set(v, counter);
    low.set(v, counter);
    counter++;
    stack.push(v);
    onStack.add(v);
    for (const w of edges.get(v) ?? []) {
      if (!index.has(w)) {
        visit(w);
        low.set(v, Math.min(low.get(v)!, low.get(w)!));
      } else if (onStack.has(w)) low.set(v, Math.min(low.get(v)!, index.get(w)!));
    }
    if (low.get(v) === index.get(v)) {
      const group: string[] = [];
      let w: string;
      do {
        w = stack.pop()!;
        onStack.delete(w);
        group.push(w);
      } while (w !== v);
      out.push(group);
    }
  };
  for (const v of nodes) if (!index.has(v)) visit(v);
  return out;
}

/**
 * 把动画列表排成播放步骤。规则和 PPT 一致：
 * - "单击时"开启新的一步；
 * - "与上一动画同时"和上一条动画同一时刻开始；
 * - "上一动画之后"等上一条动画播完再开始；
 * - 每条动画自己的延迟再往后加；
 * - 动作路径播完对象停在终点。同一个对象后面的动画（下一条路径、飞出等平移）按列表顺序从这个位置接着算。
 */
/**
 * 一条动画播放时属于第几步：第 0 步是进入页面时自动播的（第一条"单击时"之前的那些），之后每单击一次播一步。
 * `playable` 判断一条动画排不排得进去（对象还在不在这一页上、看不看得见），排不进去的不占步数，
 * 和 scheduleAnimations 跳过的一致；不认识的效果也跳过。这条动画本身排不进去时返回 null。
 * `clicks` 给出一条动画占几次单击（每段单击一次的文本动画占好几次，见 animationClicks），省略时都是 1；
 * 返回的是它开始的那一步
 */
export function animationStep(
  animations: readonly SlideAnimation[],
  id: string,
  playable: (animation: SlideAnimation) => boolean,
  clicks?: (animation: SlideAnimation) => number,
): number | null {
  let step = 0;
  for (const animation of animations) {
    const ok = getEffect(animation.effect) !== undefined && playable(animation);
    if (!ok) {
      if (animation.id === id) return null;
      continue;
    }
    if (animation.start === 'onClick') step += 1;
    if (animation.id === id) return step;
    step += Math.max(1, clicks ? clicks(animation) : 1) - 1;
  }
  return null;
}

export function scheduleAnimations(animations: readonly SlideAnimation[], input: ScheduleInput): SlideSchedule {
  const steps: ScheduledAnimation[][] = [[]];
  const hiddenAtStart: NodeId[] = [];
  const hiddenPartsAtStart: string[] = [];
  const seen = new Set<NodeId>();
  /** 每个对象被前面的动作路径挪了多远 */
  const moved = new Map<NodeId, Point>();
  let previous: { start: number; end: number } | null = null;

  // 表达式引用别的对象（thisComp.layer）：先照常排一遍，引用一律当别的对象没动、记下谁引用了谁；
  // 排完再按依赖的先后，用排好的样子把引用了别人的那几条重编一遍（见下面的 resolveReferences）
  const candidates = [...input.boxes.keys()];
  const indexOf = (id: NodeId): number => input.layers?.index.get(id) ?? 1;
  const find: OtherLayers['find'] = (ref) => {
    let id: NodeId | undefined;
    if (typeof ref === 'number') id = candidates.find((c) => indexOf(c) === ref);
    else {
      // 同名的取最上面的
      for (const c of candidates) {
        if (input.names?.get(c) !== ref) continue;
        if (id === undefined || indexOf(c) < indexOf(id)) id = c;
      }
    }
    if (id === undefined) return null;
    const box = input.boxes.get(id)!;
    return {
      id,
      name: input.names?.get(id) ?? '',
      index: indexOf(id),
      width: box.w,
      height: box.h,
      x: box.x,
      y: box.y,
    };
  };
  /** 每条动画引用了哪些对象 */
  const references = new Map<string, Set<NodeId>>();
  const recording = (animationId: string): OtherLayers => ({
    find,
    value: (id, property) => {
      let set = references.get(animationId);
      if (!set) references.set(animationId, (set = new Set()));
      set.add(id);
      return TRACK_REST[property];
    },
  });
  /** 引用了别人的动画怎么重编：编出来的几组（文字拆开播时一组一组的）各放回哪几项 */
  const rebuilds = new Map<
    string,
    {
      target: NodeId;
      groups: { items: ScheduledAnimation[]; rect: Rect; step: number; whole: boolean }[];
      make: (rect: Rect, others: OtherLayers) => RebuiltFrames;
    }
  >();

  for (const animation of animations) {
    const def = getEffect(animation.effect);
    const box = input.boxes.get(animation.target);
    if (!def || !box) continue;

    if (animation.start === 'onClick') {
      steps.push([]);
      previous = null;
    }
    const base: number = !previous ? 0 : animation.start === 'afterPrevious' ? previous.end : previous.start;
    const start: number = base + Math.max(0, animation.delay);
    const duration = def.instant ? 0 : Math.max(0, animation.duration);
    // 瞬间完成的效果重复没有意义
    const { iterations, loop } = def.instant ? { iterations: 1, loop: false } : repeatOf(animation);
    const offset = moved.get(animation.target) ?? { x: 0, y: 0 };
    const keyframed = def.id === KEYFRAMES_EFFECT;
    // 有表达式（关键帧效果上的，或者别的效果上管挪动、缩放、旋转、不透明度的）又重复播放：几遍连着编
    const scripted =
      !def.instant &&
      Object.keys(keyframed ? activeExpressions(animation.expressions) : effectExpressions(animation.expressions))
        .length > 0;
    const cycles = scripted ? cyclesFor(duration, iterations, loop) : 1;
    // 速度曲线：设了就代替效果自带的缓动
    const speed = animation.easing !== undefined && !def.instant ? easingCss(animation.easing) : null;
    const curve = (frames: EffectFrames): string => speed ?? frames.easing;
    const layer = { index: indexOf(animation.target), count: input.layers?.count ?? 1 };
    const name = input.names?.get(animation.target);
    const make = (rect: Rect, others: OtherLayers): RebuiltFrames => {
      const shifted = { ...rect, x: rect.x + offset.x, y: rect.y + offset.y };
      const frames = def.build({
        box: shifted,
        slide: input.slide,
        direction: animation.direction ?? 'left',
        path: animation.path,
        orient: animation.orient,
        ...(animation.keyframes ? { keyframes: animation.keyframes } : {}),
        ...(animation.tracks ? { tracks: animation.tracks } : {}),
        ...(animation.expressions ? { expressions: animation.expressions } : {}),
        ...(animation.colorTracks ? { colorTracks: animation.colorTracks } : {}),
        id: animation.id,
        layer,
        duration,
        target: animation.target,
        ...(name !== undefined ? { name } : {}),
        others,
        ...(cycles > 1 ? { cycles, ease: cssEasingFunction(speed ?? 'linear') } : {}),
      });
      const expressed =
        keyframed || !scripted
          ? frames
          : expressFrames(frames, {
              expressions: animation.expressions,
              duration,
              context: {
                seed: animation.id,
                index: layer.index,
                layer: { width: shifted.w, height: shifted.h, x: shifted.x, y: shifted.y },
                comp: { width: input.slide.width, height: input.slide.height, numLayers: layer.count },
                target: animation.target,
                ...(name !== undefined ? { name } : {}),
                others,
              },
              cycles,
              easing: curve(frames),
            });
      return {
        fx: expressed.fx,
        move: shiftMove(expressed.move, offset),
        paint: expressed.paint,
        // 几遍连着编时每一遍的缓动已经算进去了
        easing: cycles > 1 ? 'linear' : curve(expressed),
      };
    };
    const others = recording(animation.id);
    if (def.kind === 'motion' && animation.path) {
      const { end } = motionPathEnds(animation.path);
      moved.set(animation.target, { x: offset.x + end.x, y: offset.y + end.y });
    }
    const timing = {
      duration,
      ...(iterations > 1 ? { iterations } : {}),
      ...(loop ? { loop: true } : {}),
      ...(cycles > 1 ? { cycles } : {}),
      show: def.kind === 'entrance',
      hide: def.kind === 'exit',
    };
    const groups: { items: ScheduledAnimation[]; rect: Rect; step: number; whole: boolean }[] = [];

    const unit = textUnitOf(animation);
    const parts = unit ? input.parts?.get(animation.target) : undefined;
    let last = start;
    /** 每段单击一次：第二段起每段新开一步 */
    const stepped = unit === 'paragraph' && animation.paragraphClick === true;
    if (unit && parts && parts.length > 0) {
      // 拆开播：同一组（同一段、同一个词，逐字时每部分自己一组）的几部分一起播，效果按这一组的外框算，组与组错开
      const delay = textDelayOf(animation, unit);
      const partGroups = new Map<number, TextPartBox[]>();
      parts.forEach((part, index) => {
        const key = unit === 'paragraph' ? part.paragraph : unit === 'word' ? part.word : index;
        const group = partGroups.get(key);
        if (group) group.push(part);
        else partGroups.set(key, [part]);
      });
      [...partGroups.values()].forEach((group, index) => {
        const rect = unionRects(group.map((part) => part.box));
        const frames = make(rect, others);
        let at = start + index * delay;
        if (stepped) {
          at = start;
          if (index > 0) {
            steps.push([]);
            at = Math.max(0, animation.delay);
          }
        }
        last = at;
        const together = group.length > 1 ? group.map((part) => part.id) : undefined;
        const items: ScheduledAnimation[] = [];
        for (const part of group) {
          const item: ScheduledAnimation = {
            source: animation.id,
            target: animation.target,
            part: part.id,
            ...(together ? { group: together } : {}),
            start: at,
            easing: frames.easing,
            fx: frames.fx,
            move: frames.move,
            ...timing,
          };
          steps[steps.length - 1]!.push(item);
          items.push(item);
        }
        groups.push({ items, rect, step: steps.length - 1, whole: false });
      });
    } else {
      const frames = make(box, others);
      const item: ScheduledAnimation = {
        source: animation.id,
        target: animation.target,
        start,
        easing: frames.easing,
        fx: frames.fx,
        move: frames.move,
        ...(frames.paint ? { paint: frames.paint } : {}),
        ...timing,
      };
      steps[steps.length - 1]!.push(item);
      groups.push({ items: [item], rect: box, step: steps.length - 1, whole: true });
    }
    if (scripted) rebuilds.set(animation.id, { target: animation.target, groups, make });
    // 每段单击一次时，后面"与上一动画同时"的跟着最后一段
    previous = { start: stepped ? last : start, end: last + duration * iterations };

    if (!seen.has(animation.target)) {
      seen.add(animation.target);
      if (def.kind === 'entrance') {
        if (unit && parts && parts.length > 0) hiddenPartsAtStart.push(...parts.map((part) => part.id));
        else hiddenAtStart.push(animation.target);
      }
    }
  }
  const schedule: SlideSchedule = { steps, hiddenAtStart, hiddenPartsAtStart };
  if (references.size > 0) resolveReferences(schedule, references, rebuilds, find);
  return schedule;
}

/** 重编出来的关键帧：放回排好的那几项 */
interface RebuiltFrames {
  fx?: Keyframe[];
  move?: Keyframe[];
  paint?: Keyframe[];
  easing: string;
}

/**
 * 表达式引用了别的对象的动画重编一遍（#204）：引用的值是那个对象在同一时刻（这条动画开始的时刻加上表达式的 time）
 * 排好的样子（slidePoseAt 同一套算法，算上它所有的动画）。被引用的对象自己的动画也引用了别人时，先编它（按依赖的先后）；
 * 互相引用（绕成一圈）的，圈里的引用一律报 cycle，表达式照关键帧走。时间（每条动画什么时候开始）不受表达式影响，排一遍就定了
 */
function resolveReferences(
  schedule: SlideSchedule,
  references: ReadonlyMap<string, ReadonlySet<NodeId>>,
  rebuilds: ReadonlyMap<
    string,
    {
      target: NodeId;
      groups: { items: ScheduledAnimation[]; rect: Rect; step: number; whole: boolean }[];
      make: (rect: Rect, others: OtherLayers) => RebuiltFrames;
    }
  >,
  find: OtherLayers['find'],
): void {
  const timeline = slideTimeline(schedule);
  const referencing = [...references.keys()].filter((id) => rebuilds.has(id));
  /** 每个对象上引用了别人的动画 */
  const byTarget = new Map<NodeId, string[]>();
  for (const id of referencing) {
    const target = rebuilds.get(id)!.target;
    byTarget.set(target, [...(byTarget.get(target) ?? []), id]);
  }
  const edges = new Map<string, string[]>(
    referencing.map((id) => [id, [...references.get(id)!].flatMap((target) => byTarget.get(target) ?? [])]),
  );
  for (const group of stronglyConnected(referencing, edges)) {
    const cyclic = group.length > 1 || (edges.get(group[0]!) ?? []).includes(group[0]!);
    const blocked = new Set(cyclic ? group.map((id) => rebuilds.get(id)!.target) : []);
    for (const id of group) {
      const rebuild = rebuilds.get(id)!;
      for (const entry of rebuild.groups) {
        const begin = (timeline.steps[entry.step]?.start ?? 0) + entry.items[0]!.start;
        const posers = new Map<NodeId, ReturnType<typeof layerPoser>>();
        const others: OtherLayers = {
          find,
          value: (target, property, time) => {
            if (blocked.has(target)) return null;
            let poser = posers.get(target);
            if (!poser) posers.set(target, (poser = layerPoser(schedule, timeline, target)));
            return poseValue(poser(begin + time * 1000), property);
          },
        };
        const frames = rebuild.make(entry.rect, others);
        for (const item of entry.items) {
          item.fx = frames.fx;
          item.move = frames.move;
          item.easing = frames.easing;
          if (entry.whole) {
            if (frames.paint) item.paint = frames.paint;
            else delete item.paint;
          }
        }
      }
    }
  }
}

function unionRects(rects: readonly Rect[]): Rect {
  const x = Math.min(...rects.map((r) => r.x));
  const y = Math.min(...rects.map((r) => r.y));
  const right = Math.max(...rects.map((r) => r.x + r.w));
  const bottom = Math.max(...rects.map((r) => r.y + r.h));
  return { x, y, w: right - x, h: bottom - y };
}

/**
 * 文本动画里一部分文字的效果关键帧。效果是按一个对象写的：以它自己的中心为原点、按它自己的范围擦除。
 * 按粗一些的单位播、文字却按更细的拆开时（按段落播、同一个文本还有逐字的动画），同一段的几个字是一组（group）：
 * 缩放、旋转的原点换成整组的中心（transformOrigin，相对这一部分的左上角），擦除的 inset 百分比换成
 * 整组的范围落在这一部分上的像素（可以是负的，伸出这一部分；相对的两边加起来不会超过这一部分的大小，CSS 不会再按比例缩）。
 * 不是一组时原点明确写成这一部分的中心：播完的动画停在最后一帧（fill: forwards），前一条按整组的原点会留在元素上。
 * part、group 是同一个坐标系里的外框
 */
export function partFx(fx: readonly Keyframe[], part: Rect, group?: Rect | null): Keyframe[] {
  const transforms = fx.some((frame) => frame.transform !== undefined);
  const round = (n: number): number => Math.round(n * 100) / 100;
  const origin = group
    ? `${round(group.x + group.w / 2 - part.x)}px ${round(group.y + group.h / 2 - part.y)}px`
    : '50% 50%';
  return fx.map((frame) => {
    const out: Keyframe = { ...frame };
    if (transforms) out.transformOrigin = origin;
    const inset = group && typeof frame.clipPath === 'string' ? insetFractions(frame.clipPath) : null;
    if (group && inset) {
      const [t, r, b, l] = inset;
      const left = group.x + l * group.w - part.x;
      const right = part.x + part.w - (group.x + group.w - r * group.w);
      const top = group.y + t * group.h - part.y;
      const bottom = part.y + part.h - (group.y + group.h - b * group.h);
      out.clipPath = `inset(${[top, right, bottom, left].map((v) => `${round(v)}px`).join(' ')})`;
    }
    return out;
  });
}

/** 一步动画从开始到全部播完要多久，毫秒 */
export function stepDuration(step: readonly ScheduledAnimation[]): number {
  return step.reduce((max, a) => Math.max(max, a.start + a.duration * (a.iterations ?? 1)), 0);
}
