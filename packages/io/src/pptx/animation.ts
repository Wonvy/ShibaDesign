import {
  MAX_REPEAT,
  UNTIL_CLICK,
  createId,
  type Anchor,
  type AnimationStart,
  type Direction,
  type SlideAnimation,
  type Subpath,
  type TextUnit,
} from '@shiba/core';
import { child, type XmlElement } from '../xml';

/**
 * PPTX 的动画（#197）：幻灯片的 p:timing 里"主序列"的每个效果换成我们的一条动画（见 core 的 animation.ts）。
 *
 * PowerPoint 的时间树是一层层的并行组：主序列下每次单击一组，组里按开始时刻分小组，小组里是一个个效果；
 * 每个效果节点写着预设的种类（presetClass：进入、退出、强调、路径）、编号（presetID）、方向（presetSubtype）、
 * 开始方式（nodeType：单击、和上一个同时、在上一个之后）和延迟，里面的行为节点给出时长和对象（spTgt 的 spid）。
 *
 * 预设的效果换成我们有的：出现、淡入、飞入、浮入、缩放、擦除；别的进入效果（形状、轮子、随机线条……）算淡入，
 * 强调效果按样子换成脉冲、陀螺旋、跷跷板（抖动）、闪烁，路径动画照路径走。换了样子的数目记在 approximated 里。
 * 按段落播放的（每段一个效果节点，目标写着 txEl 的段落范围）合成一条按段落的动画。
 * 触发器（单击某个形状才播的交互序列）、媒体的播放暂停不导入，记在 skipped 里
 */

export interface PptxAnimation {
  /** 对象在幻灯片上的 id（cNvPr 的 id） */
  spid: string;
  animation: Omit<SlideAnimation, 'id' | 'target'>;
}

export interface PptxTiming {
  animations: PptxAnimation[];
  /** 换成了相近效果的 */
  approximated: number;
  /** 没有导入的（触发器、媒体、认不出的） */
  skipped: number;
}

const DIRECTION_OF_SUBTYPE: Record<number, Direction> = { 1: 'top', 2: 'right', 4: 'bottom', 8: 'left' };

/** presetSubtype 换成方向：上 1、右 2、下 4、左 8，斜的（3、6、9、12）取上下那个 */
function direction(subtype: number, fallback: Direction): Direction {
  if (DIRECTION_OF_SUBTYPE[subtype]) return DIRECTION_OF_SUBTYPE[subtype]!;
  if (subtype & 1) return 'top';
  if (subtype & 4) return 'bottom';
  return fallback;
}

/** 进入、退出效果：PowerPoint 的编号 → 我们的效果（没有方向的不带 direction）；null 是没有对应的，按淡入 */
function entranceOf(id: number, subtype: number, exit: boolean): { effect: string; direction?: Direction } | null {
  const kind = exit ? 'exit' : 'entrance';
  switch (id) {
    case 1:
      return { effect: exit ? 'exit.disappear' : 'entrance.appear' };
    case 10:
      return { effect: `${kind}.fade` };
    case 2: // 飞入、飞出
    case 7: // 缓慢进入（爬入）
      return { effect: `${kind}.fly`, direction: direction(subtype, 'bottom') };
    case 12: // 切入
    case 22: // 擦除
      return { effect: `${kind}.wipe`, direction: direction(subtype, exit ? 'bottom' : 'bottom') };
    case 42: // 浮入（上浮）
      return { effect: `${kind}.float`, direction: exit ? 'top' : 'bottom' };
    case 47: // 下浮
      return { effect: `${kind}.float`, direction: exit ? 'bottom' : 'top' };
    case 23: // 缩放
    case 53: // 缩放（2010 以后的"缩放"）
    case 31: // 旋转缩放
    case 55: // 展开
      return { effect: `${kind}.zoom` };
    default:
      return null;
  }
}

/** 强调效果：脉冲、放大缩小 → 脉冲；陀螺旋 → 旋转；跷跷板、波浪 → 抖动；闪烁、闪现 → 闪烁 */
function emphasisOf(id: number): string | null {
  switch (id) {
    case 6:
    case 26:
    case 28:
      return 'emphasis.pulse';
    case 8:
      return 'emphasis.spin';
    case 32:
    case 33:
    case 31:
      return 'emphasis.shake';
    case 27:
    case 34:
    case 35:
      return 'emphasis.flash';
    default:
      return null;
  }
}

const num = (value: string | undefined, fallback: number): number => {
  const n = Number(value);
  return value !== undefined && Number.isFinite(n) ? n : fallback;
};

/** 节点的开始延迟（stCondLst 里第一个 cond 的 delay，毫秒；"indefinite" 是等单击，算 0） */
function delayOf(cTn: XmlElement | null): number {
  const cond = child(child(cTn, 'p:stCondLst'), 'p:cond');
  return Math.max(0, num(cond?.attrs.delay, 0));
}

/** 所有子孙（深度优先，按文件里的顺序） */
function* descendants(el: XmlElement): Generator<XmlElement> {
  for (const c of el.children) {
    yield c;
    yield* descendants(c);
  }
}

interface RawEffect {
  spid: string;
  presetClass: string;
  presetId: number;
  subtype: number;
  nodeType: string;
  delay: number;
  duration: number;
  /** 目标是第几段（txEl 的 pRg）；整个对象时 null */
  paragraph: number | null;
  repeat: number | typeof UNTIL_CLICK | undefined;
  motion: string | null;
  iterate: { unit: TextUnit; gap: number } | null;
}

function readEffect(cTn: XmlElement): RawEffect | null {
  let spid: string | null = null;
  let paragraph: number | null = null;
  let duration = 0;
  let motion: string | null = null;
  for (const d of descendants(cTn)) {
    if (d.name === 'p:spTgt' && spid === null) {
      spid = d.attrs.spid ?? null;
      const range = child(child(d, 'p:txEl'), 'p:pRg');
      if (range) paragraph = num(range.attrs.st, 0);
    }
    if (d.name === 'p:cTn' && d !== cTn) {
      const dur = num(d.attrs.dur, NaN);
      if (Number.isFinite(dur) && dur > 1) duration = Math.max(duration, dur + delayOf(d));
    }
    if (d.name === 'p:animMotion' && motion === null) motion = d.attrs.path ?? null;
  }
  if (spid === null) return null;
  const repeatAttr = cTn.attrs.repeatCount;
  const repeat =
    repeatAttr === 'indefinite'
      ? UNTIL_CLICK
      : repeatAttr !== undefined && num(repeatAttr, 1000) >= 2000
        ? Math.min(MAX_REPEAT, Math.round(num(repeatAttr, 1000) / 1000))
        : undefined;
  const iterate = child(cTn, 'p:iterate');
  let iterateUnit: { unit: TextUnit; gap: number } | null = null;
  if (iterate && (iterate.attrs.type === 'wd' || iterate.attrs.type === 'lt')) {
    const pct = child(iterate, 'p:tmPct');
    const abs = child(iterate, 'p:tmAbs');
    const effectDuration = duration || 500;
    const gap = abs
      ? num(abs.attrs.val, 0)
      : pct
        ? (num(pct.attrs.val, 10000) / 100000) * effectDuration
        : effectDuration * 0.1;
    iterateUnit = { unit: iterate.attrs.type === 'wd' ? 'word' : 'char', gap: Math.max(0, Math.round(gap)) };
  }
  return {
    spid,
    presetClass: cTn.attrs.presetClass ?? '',
    presetId: num(cTn.attrs.presetID, 0),
    subtype: num(cTn.attrs.presetSubtype, 0),
    nodeType: cTn.attrs.nodeType ?? 'clickEffect',
    delay: delayOf(cTn),
    duration: duration || 500,
    paragraph,
    repeat,
    motion,
    iterate: iterateUnit,
  };
}

/**
 * PowerPoint 的动作路径（"M 0 0 L 0.25 0 E"，x、y 是幻灯片宽高的比例，相对对象原来的位置）→ 我们的路径
 * （幻灯片的像素，相对对象中心的位移）
 */
export function motionPath(text: string, width: number, height: number): Subpath | null {
  const tokens = text
    .trim()
    .split(/[\s,]+/)
    .filter(Boolean);
  const anchors: Anchor[] = [];
  let i = 0;
  const read = (): [number, number] | null => {
    const x = Number(tokens[i]);
    const y = Number(tokens[i + 1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    i += 2;
    return [x * width, y * height];
  };
  let closed = false;
  while (i < tokens.length && anchors.length < 500) {
    const cmd = tokens[i++]!;
    if (cmd === 'M' || cmd === 'L' || cmd === 'm' || cmd === 'l') {
      const p = read();
      if (!p) break;
      if (cmd === 'M' || cmd === 'm') anchors.length = 0;
      anchors.push({ x: p[0], y: p[1], inX: p[0], inY: p[1], outX: p[0], outY: p[1] });
    } else if (cmd === 'C' || cmd === 'c') {
      const c1 = read();
      const c2 = read();
      const p = read();
      if (!c1 || !c2 || !p) break;
      const last = anchors[anchors.length - 1];
      if (last) anchors[anchors.length - 1] = { ...last, outX: c1[0], outY: c1[1] };
      anchors.push({ x: p[0], y: p[1], inX: c2[0], inY: c2[1], outX: p[0], outY: p[1] });
    } else if (cmd === 'Z' || cmd === 'z') {
      closed = true;
    } else if (cmd === 'E' || cmd === 'e') {
      break;
    } else {
      // 认不出的命令：跳过一个数
      i++;
    }
  }
  if (anchors.length < 2) return null;
  return { closed, anchors };
}

/** 读一页的 p:timing。slide 是幻灯片的大小（动作路径按它换算） */
export function readTiming(timing: XmlElement | null, slide: { width: number; height: number }): PptxTiming {
  const result: PptxTiming = { animations: [], approximated: 0, skipped: 0 };
  if (!timing) return result;
  const root = child(child(timing, 'p:tnLst'), 'p:par');
  if (!root) return result;
  // 主序列；交互序列（触发器）不导入
  let main: XmlElement | null = null;
  for (const d of descendants(root)) {
    if (d.name !== 'p:cTn') continue;
    if (d.attrs.nodeType === 'mainSeq' && !main) main = d;
    if (d.attrs.nodeType === 'interactiveSeq') {
      result.skipped += [...descendants(d)].filter((x) => x.name === 'p:cTn' && x.attrs.presetClass).length;
    }
  }
  if (!main) return result;
  const effects: RawEffect[] = [];
  for (const d of descendants(main)) {
    if (d.name !== 'p:cTn' || !d.attrs.presetClass) continue;
    const effect = readEffect(d);
    if (!effect || !['entr', 'exit', 'emph', 'path'].includes(effect.presetClass)) {
      result.skipped++;
      continue;
    }
    effects.push(effect);
  }

  // 按段落：同一个对象、同一个预设，目标是一段段的，合成一条
  let lastMerged: { raw: RawEffect; out: PptxAnimation; count: number; lastDelay: number } | null = null;
  for (const raw of effects) {
    if (
      lastMerged &&
      raw.paragraph !== null &&
      lastMerged.raw.paragraph !== null &&
      raw.spid === lastMerged.raw.spid &&
      raw.presetClass === lastMerged.raw.presetClass &&
      raw.presetId === lastMerged.raw.presetId
    ) {
      const anim = lastMerged.out.animation as SlideAnimation;
      if (raw.nodeType === 'clickEffect') anim.paragraphClick = true;
      else if (lastMerged.count === 1) {
        anim.textDelay =
          raw.nodeType === 'afterEffect' ? anim.duration + raw.delay : Math.max(0, raw.delay - lastMerged.lastDelay);
      }
      lastMerged.count++;
      lastMerged.lastDelay = raw.delay;
      continue;
    }
    const start: AnimationStart =
      raw.nodeType === 'withEffect' ? 'withPrevious' : raw.nodeType === 'afterEffect' ? 'afterPrevious' : 'onClick';
    let effect: string | null = null;
    let dir: Direction | undefined;
    let pathData: Subpath | undefined;
    let approximated = false;
    if (raw.presetClass === 'entr' || raw.presetClass === 'exit') {
      const mapped = entranceOf(raw.presetId, raw.subtype, raw.presetClass === 'exit');
      if (mapped) {
        effect = mapped.effect;
        dir = mapped.direction;
      } else {
        effect = raw.presetClass === 'exit' ? 'exit.fade' : 'entrance.fade';
        approximated = true;
      }
    } else if (raw.presetClass === 'emph') {
      effect = emphasisOf(raw.presetId);
      if (!effect) {
        effect = 'emphasis.pulse';
        approximated = true;
      }
    } else {
      const motion = raw.motion ? motionPath(raw.motion, slide.width, slide.height) : null;
      if (!motion) {
        result.skipped++;
        continue;
      }
      effect = 'motion.custom';
      pathData = motion;
    }
    if (approximated) result.approximated++;
    const animation: Omit<SlideAnimation, 'id' | 'target'> & { textUnit?: TextUnit } = {
      effect,
      start,
      duration: Math.round(Math.max(1, Math.min(600_000, raw.duration))),
      delay: Math.round(Math.min(600_000, raw.delay)),
      ...(dir ? { direction: dir } : {}),
      ...(pathData ? { path: pathData } : {}),
      ...(raw.repeat !== undefined ? { repeat: raw.repeat } : {}),
      ...(raw.iterate ? { textUnit: raw.iterate.unit, textDelay: raw.iterate.gap } : {}),
      ...(raw.paragraph !== null && !raw.iterate ? { textUnit: 'paragraph' as TextUnit } : {}),
    };
    const out: PptxAnimation = { spid: raw.spid, animation };
    result.animations.push(out);
    lastMerged = raw.paragraph !== null ? { raw, out, count: 1, lastDelay: raw.delay } : null;
  }
  // 只有一段的按段落动画就是整体的
  for (const a of result.animations) {
    const anim = a.animation as SlideAnimation;
    if (anim.textUnit === 'paragraph' && anim.textDelay === undefined && !anim.paragraphClick)
      delete (anim as { textUnit?: TextUnit }).textUnit;
  }
  return result;
}

/** 换成文档里的动画（补上 id 和目标） */
export function toSlideAnimation(a: PptxAnimation, target: string): SlideAnimation {
  return { id: createId(), target, ...a.animation };
}
