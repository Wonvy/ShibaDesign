import { isAutoLayout, isItemSizing, isLayoutLimits } from './auto-layout';
import { isConstraints } from './constraints';
import { isEffectList } from './effects';
import { isExportList } from './export-settings';
import { isInteractionList, isSafeLinkUrl } from './interactions';
import { isLayoutGridList } from './layout-grid';
import { CORNER_STYLES } from './corners';
import { CURVE_CHANNELS, MAX_CURVE_POINTS } from './curves';
import { MAX_GRADIENT_STOPS } from './gradient';
import {
  BLEND_MODES,
  COMPONENT_PROP_TYPES,
  DOCUMENT_VERSION,
  EXTRA_BLEND_MODES,
  FRAME_SCROLLS,
  HSL_BANDS,
  MAX_ALT_TEXT,
  MAX_LOCAL_ADJUSTMENTS,
  MAX_PLACEHOLDER,
  MAX_SECTION_NAME,
  MAX_SLIDE_ADVANCE,
  TEXT_ALIGNS,
  TEXT_SCRIPTS,
  type DocumentData,
} from './model';
import {
  LIST_KINDS,
  MAX_BULLET_LENGTH,
  MAX_LINE_HEIGHT,
  MAX_LIST_LEVEL,
  MAX_LIST_START,
  MIN_LINE_HEIGHT,
} from './paragraphs';
import {
  ARROW_HEADS,
  MAX_ARROW_SCALE,
  MIN_ARROW_SCALE,
  MAX_DASH_SEGMENTS,
  MAX_MITER_LIMIT,
  MIN_MITER_LIMIT,
  STROKE_ALIGNS,
  STROKE_CAPS,
  STROKE_JOINS,
} from './stroke';
import { MAX_STYLE_NAME, MAX_STYLES } from './styles';
import { isDocumentFontList } from './fonts';
import { MAX_KEYFRAMES, MAX_REPEAT, UNTIL_CLICK } from './animation';
import { MAX_EXPRESSION_LENGTH } from './keyframe-expression';
import { COLOR_PROPERTIES } from './keyframe-paint';
import { MAX_SOUND_ACROSS, MAX_SOUND_TIME } from './sound';
import {
  EXPRESSION_PROPERTIES,
  KEYFRAME_EASINGS,
  MAX_TRACK_KEYS,
  TRACK_LIMITS,
  TRACK_PROPERTIES,
  isKeyEasing,
} from './keyframe-tracks';
import { TEXT_UNITS } from './text-units';
import { MAX_VARIABLE_NUMBER, NUMBER_TARGETS } from './variables';

/**
 * 文档数据校验。文档可能来自用户打开的文件，是不可信输入：
 * 结构不对的数据进了内核会导致崩溃甚至死循环（比如父子关系成环），所以在入口处拦住。
 *
 * 这里只保证"结构安全"：字段类型正确、数值有限、树没有环。
 * 不认识的节点类型会被放行，渲染器会忽略它们，这样旧版本打开新文件时不至于整个打不开。
 */

export type DocumentErrorReason = 'notObject' | 'newerVersion' | 'noRoot' | 'badNode' | 'cycle';

export class DocumentError extends Error {
  constructor(
    readonly reason: DocumentErrorReason,
    detail = '',
  ) {
    super(detail ? `${reason}: ${detail}` : reason);
  }
}

const MAX_NODES = 200_000;
const MAX_TEXT_LENGTH = 1_000_000;
/** 一条动作路径最多几个锚点 */
const MAX_MOTION_ANCHORS = 1000;

/** 一个画板（或页面）上最多几条辅助线 */
const MAX_GUIDES = 1000;

function isGuideList(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length <= MAX_GUIDES &&
    value.every(
      (g) =>
        isObject(g) &&
        typeof g.id === 'string' &&
        (g.axis === 'x' || g.axis === 'y') &&
        typeof g.offset === 'number' &&
        Number.isFinite(g.offset),
    )
  );
}

export function validateDocument(data: unknown): DocumentData {
  if (!isObject(data) || !isObject(data.nodes)) throw new DocumentError('notObject');
  if (typeof data.version !== 'number' || !Number.isFinite(data.version)) throw new DocumentError('notObject');
  if (data.version > DOCUMENT_VERSION) throw new DocumentError('newerVersion', String(data.version));
  if (typeof data.rootId !== 'string') throw new DocumentError('noRoot');

  const nodes = data.nodes;
  const ids = Object.keys(nodes);
  if (ids.length > MAX_NODES) throw new DocumentError('badNode', 'too many nodes');
  const root = nodes[data.rootId];
  if (!isObject(root) || root.parent !== null) throw new DocumentError('noRoot');

  for (const id of ids) {
    const node = nodes[id];
    if (!isObject(node)) throw new DocumentError('badNode', id);
    checkNode(id, node, nodes);
  }

  // 每个节点顺着 parent 往上走，必须能走到根。走过的节点记下来，整体是线性时间
  const reachesRoot = new Set<string>([data.rootId]);
  for (const id of ids) {
    const path = new Set<string>();
    let current: string | null = id;
    while (current !== null && !reachesRoot.has(current)) {
      if (path.has(current)) throw new DocumentError('cycle', id);
      path.add(current);
      current = (nodes[current] as { parent: string | null }).parent;
    }
    if (current === null) throw new DocumentError('badNode', `${id} is detached`);
    for (const visited of path) reachesRoot.add(visited);
  }

  checkComponents(nodes as Record<string, Record<string, unknown>>);
  return data as unknown as DocumentData;
}

/**
 * 组件的规则（见 components.ts）：主组件不能放在主组件里；主组件里不能直接或间接出现自己的实例，
 * 否则同步时会无限长下去
 */
function checkComponents(nodes: Record<string, Record<string, unknown>>): void {
  const enclosing = (id: string | null): string | null => {
    for (let current = id; current !== null;) {
      const node = nodes[current]!;
      if (node.component === true) return current;
      current = node.parent as string | null;
    }
    return null;
  };
  /** 主组件 → 它里面的实例用到的组件 */
  const uses = new Map<string, Set<string>>();
  for (const [id, node] of Object.entries(nodes)) {
    if (node.component === true && enclosing(node.parent as string | null) !== null) {
      throw new DocumentError('badNode', `${id}: component inside component`);
    }
    if (typeof node.instanceOf !== 'string') continue;
    const host = enclosing(node.parent as string | null);
    if (host === null) continue;
    let set = uses.get(host);
    if (!set) uses.set(host, (set = new Set()));
    set.add(node.instanceOf);
  }
  // 深度优先找环：0 没访问过，1 在当前路径上，2 查完了
  const state = new Map<string, number>();
  const visit = (id: string): void => {
    state.set(id, 1);
    for (const next of uses.get(id) ?? []) {
      const s = state.get(next) ?? 0;
      if (s === 1) throw new DocumentError('cycle', `component ${next}`);
      if (s === 0) visit(next);
    }
    state.set(id, 2);
  };
  for (const id of uses.keys()) if (!state.has(id)) visit(id);
}

/** 样式的用途：省略，或者是一个短字符串。不认识的用途（更新的版本加的）不拒绝，版式取样式时用不上它而已 */
function isRole(value: unknown): boolean {
  return value === undefined || (typeof value === 'string' && value.length <= 32);
}

function isStringList(value: unknown, max: number): boolean {
  return Array.isArray(value) && value.length <= max && value.every((v) => typeof v === 'string' && v.length <= 64);
}

function isStyleList(value: unknown, check: (style: Record<string, unknown>) => boolean): boolean {
  return (
    Array.isArray(value) &&
    value.length <= MAX_STYLES &&
    value.every(
      (s) =>
        isObject(s) &&
        typeof s.id === 'string' &&
        s.id.length <= 64 &&
        typeof s.name === 'string' &&
        s.name.length <= MAX_STYLE_NAME &&
        (s.library === undefined || (typeof s.library === 'string' && s.library.length <= 200)) &&
        check(s),
    )
  );
}

function checkNode(id: string, node: Record<string, unknown>, nodes: Record<string, unknown>): void {
  const fail = (what: string): never => {
    throw new DocumentError('badNode', `${id}: ${what}`);
  };
  if (node.id !== id) fail('id');
  if (typeof node.type !== 'string') fail('type');
  if (typeof node.lineageId !== 'string') fail('lineageId');
  if (typeof node.index !== 'string') fail('index');
  if (!isFiniteNumber(node.seq)) fail('seq');
  if (node.name !== undefined && typeof node.name !== 'string') fail('name');
  if (node.alt !== undefined && (typeof node.alt !== 'string' || node.alt.length > MAX_ALT_TEXT)) fail('alt');
  if (node.propRefs !== undefined && !isPropRefs(node.propRefs)) fail('propRefs');
  if (node.numberVars !== undefined && !isNumberBindings(node.numberVars)) fail('numberVars');
  if (node.parent !== null && (typeof node.parent !== 'string' || !isObject(nodes[node.parent]))) fail('parent');
  if (!isNumberArray(node.transform, 6)) fail('transform');
  if (!isNumberArray(node.size, 2)) fail('size');
  if (!isFiniteNumber(node.opacity)) fail('opacity');
  if (
    typeof node.blendMode !== 'string' ||
    !([...BLEND_MODES, ...EXTRA_BLEND_MODES] as readonly string[]).includes(node.blendMode)
  )
    fail('blendMode');
  if (typeof node.visible !== 'boolean' || typeof node.locked !== 'boolean') fail('visible/locked');
  if (node.source !== undefined && typeof node.source !== 'string') fail('source');
  if (node.overrides !== undefined && !isStringList(node.overrides, 100)) fail('overrides');
  if (node.constraints !== undefined && !isConstraints(node.constraints)) fail('constraints');
  if (node.effects !== undefined && !isEffectList(node.effects)) fail('effects');
  if (node.effectStyle !== undefined && typeof node.effectStyle !== 'string') fail('effects');
  if (node.layoutSizing !== undefined && !isItemSizing(node.layoutSizing)) fail('layoutSizing');
  if (node.layoutLimits !== undefined && !isLayoutLimits(node.layoutLimits)) fail('layoutLimits');
  if (node.layoutIgnore !== undefined && typeof node.layoutIgnore !== 'boolean') fail('layoutIgnore');
  if (node.exports !== undefined && !isExportList(node.exports)) fail('exports');
  if (node.interactions !== undefined && !isInteractionList(node.interactions)) fail('interactions');
  if (node.scrollFixed !== undefined && typeof node.scrollFixed !== 'boolean') fail('scrollFixed');
  if (node.library !== undefined && (typeof node.library !== 'string' || node.library.length > 200)) fail('library');
  if (
    node.placeholder !== undefined &&
    (typeof node.placeholder !== 'string' || node.placeholder.length > MAX_PLACEHOLDER)
  ) {
    fail('placeholder');
  }

  if ('fill' in node && node.fill !== null && !isFill(node.fill)) fail('fill');
  if ('stroke' in node && node.stroke !== null) {
    const stroke = node.stroke;
    if (!isObject(stroke) || !isColor(stroke.color) || !isFiniteNumber(stroke.width)) fail('stroke');
    const { dash, dashOffset, cap, join, miterLimit, align, colorStyle, arrowStart, arrowEnd, arrowScale, gradient } =
      stroke as Record<string, unknown>;
    const isArrow = (v: unknown): boolean => v === undefined || (ARROW_HEADS as readonly unknown[]).includes(v);
    if (!isArrow(arrowStart) || !isArrow(arrowEnd)) fail('stroke');
    if (
      arrowScale !== undefined &&
      !(isFiniteNumber(arrowScale) && arrowScale >= MIN_ARROW_SCALE && arrowScale <= MAX_ARROW_SCALE)
    ) {
      fail('stroke');
    }
    if (
      (dash !== undefined &&
        !(
          Array.isArray(dash) &&
          dash.length <= MAX_DASH_SEGMENTS &&
          dash.every((v) => isFiniteNumber(v) && (v as number) >= 0 && (v as number) <= 100_000)
        )) ||
      (dashOffset !== undefined && !isFiniteNumber(dashOffset)) ||
      (cap !== undefined && !(STROKE_CAPS as readonly unknown[]).includes(cap)) ||
      (join !== undefined && !(STROKE_JOINS as readonly unknown[]).includes(join)) ||
      (miterLimit !== undefined &&
        !(
          isFiniteNumber(miterLimit) &&
          (miterLimit as number) >= MIN_MITER_LIMIT &&
          (miterLimit as number) <= MAX_MITER_LIMIT
        )) ||
      (align !== undefined && !(STROKE_ALIGNS as readonly unknown[]).includes(align)) ||
      (colorStyle !== undefined && typeof colorStyle !== 'string') ||
      (gradient !== undefined && !(isFill(gradient) && (gradient as { type: unknown }).type === 'gradient'))
    ) {
      fail('stroke');
    }
  }

  switch (node.type) {
    case 'rect':
      if (!isFiniteNumber(node.cornerRadius)) fail('cornerRadius');
      if (
        node.cornerRadii !== undefined &&
        !(Array.isArray(node.cornerRadii) && node.cornerRadii.length === 4 && node.cornerRadii.every(isNonNegative))
      ) {
        fail('cornerRadii');
      }
      if (!isCornerLook(node)) fail('cornerStyle');
      break;
    case 'frame':
      if (!isFiniteNumber(node.cornerRadius) || node.cornerRadius < 0) fail('cornerRadius');
      if (
        node.cornerRadii !== undefined &&
        !(Array.isArray(node.cornerRadii) && node.cornerRadii.length === 4 && node.cornerRadii.every(isNonNegative))
      ) {
        fail('cornerRadii');
      }
      if (!isCornerLook(node)) fail('cornerStyle');
      if (typeof node.clip !== 'boolean') fail('clip');
      if (node.variableMode !== undefined && (typeof node.variableMode !== 'string' || node.variableMode.length > 64)) {
        fail('variableMode');
      }
      if (node.scroll !== undefined && !(FRAME_SCROLLS as readonly unknown[]).includes(node.scroll)) fail('scroll');
      if (node.componentSet !== undefined && typeof node.componentSet !== 'boolean') fail('componentSet');
      if (node.componentProps !== undefined && !isComponentPropList(node.componentProps)) fail('componentProps');
      if (node.layout !== undefined && !isAutoLayout(node.layout)) fail('layout');
      if (node.layoutGrids !== undefined && !isLayoutGridList(node.layoutGrids)) fail('layoutGrids');
      if (node.gridStyle !== undefined && typeof node.gridStyle !== 'string') fail('layoutGrids');
      break;
    case 'polygon':
      if (!isFiniteNumber(node.sides) || node.sides < 3 || node.sides > 60) fail('sides');
      if (
        node.innerRatio !== undefined &&
        !(isFiniteNumber(node.innerRatio) && node.innerRatio > 0 && node.innerRatio <= 1)
      ) {
        fail('innerRatio');
      }
      if (!isFiniteNumber(node.cornerRadius) || node.cornerRadius < 0) fail('cornerRadius');
      if (!isCornerLook(node)) fail('cornerStyle');
      break;
    case 'path':
      if (!Array.isArray(node.subpaths) || !node.subpaths.every(isSubpath)) fail('subpaths');
      if (!isCornerLook(node)) fail('cornerStyle');
      break;
    case 'boolean':
      if (typeof node.op !== 'string') fail('op');
      break;
    case 'artboard':
      if (node.deck !== null && !isDeck(node.deck)) fail('deck');
      if (node.guides !== undefined && !isGuideList(node.guides)) fail('guides');
      if (node.layoutGrids !== undefined && !isLayoutGridList(node.layoutGrids)) fail('layoutGrids');
      if (node.gridStyle !== undefined && typeof node.gridStyle !== 'string') fail('layoutGrids');
      if (node.variableMode !== undefined && (typeof node.variableMode !== 'string' || node.variableMode.length > 64)) {
        fail('variableMode');
      }
      break;
    case 'group':
      if (node.mask !== undefined && typeof node.mask !== 'string') fail('mask');
      if (node.component !== undefined && typeof node.component !== 'boolean') fail('component');
      if (node.instanceOf !== undefined && typeof node.instanceOf !== 'string') fail('instanceOf');
      if (node.component === true && node.instanceOf !== undefined) fail('component/instanceOf');
      if (node.slideMaster !== undefined && typeof node.slideMaster !== 'boolean') fail('slideMaster');
      if (
        node.instanceBox !== undefined &&
        !(
          Array.isArray(node.instanceBox) &&
          node.instanceBox.length === 2 &&
          node.instanceBox.every((v: unknown) => isFiniteNumber(v) && (v as number) > 0 && (v as number) <= 1e6)
        )
      ) {
        fail('instanceBox');
      }
      if (node.variant !== undefined && !isStringRecord(node.variant)) fail('variant');
      if (node.componentProps !== undefined && !isComponentPropList(node.componentProps)) fail('componentProps');
      if (node.propValues !== undefined && !isPropValues(node.propValues)) fail('propValues');
      if (node.exposed !== undefined && typeof node.exposed !== 'boolean') fail('exposed');
      break;
    case 'page':
      if (node.effectStyles !== undefined && !isStyleList(node.effectStyles, (s) => isEffectList(s.effects))) {
        fail('effectStyles');
      }
      if (node.gridStyles !== undefined && !isStyleList(node.gridStyles, (s) => isLayoutGridList(s.grids))) {
        fail('gridStyles');
      }
      if (
        node.colorStyles !== undefined &&
        !isStyleList(
          node.colorStyles,
          (s) =>
            isColor(s.color) &&
            isRole(s.role) &&
            (s.values === undefined || isValueRecord(s.values, isColor)) &&
            (s.aliases === undefined || isValueRecord(s.aliases, (v) => typeof v === 'string' && v.length <= 64)),
        )
      ) {
        fail('colorStyles');
      }
      if (
        node.textStyles !== undefined &&
        !isStyleList(
          node.textStyles,
          (s) => isTextStyle(s.style) && isRole(s.role) && (s.paragraph === undefined || isStyleParagraph(s.paragraph)),
        )
      ) {
        fail('textStyles');
      }
      if (
        node.gradientStyles !== undefined &&
        !isStyleList(
          node.gradientStyles,
          (s) => isFill(s.gradient) && (s.gradient as { type?: unknown }).type === 'gradient',
        )
      ) {
        fail('gradientStyles');
      }
      if (node.guides !== undefined && !isGuideList(node.guides)) fail('guides');
      if (node.loop !== undefined && typeof node.loop !== 'boolean') fail('loop');
      if (node.variableModes !== undefined && !isModeList(node.variableModes)) fail('variableModes');
      if (node.soundtrack !== undefined && !isSoundRef(node.soundtrack)) fail('soundtrack');
      if (node.fonts !== undefined && !isDocumentFontList(node.fonts)) fail('fonts');
      if (node.activeMode !== undefined && typeof node.activeMode !== 'string') fail('activeMode');
      if (
        node.numberVariables !== undefined &&
        !isStyleList(
          node.numberVariables,
          (v) =>
            isVariableNumber(v.value) &&
            (v.values === undefined || isValueRecord(v.values, isVariableNumber)) &&
            (v.aliases === undefined || isValueRecord(v.aliases, (id) => typeof id === 'string' && id.length <= 64)),
        )
      ) {
        fail('numberVariables');
      }
      break;
    case 'text': {
      if (typeof node.text !== 'string' || node.text.length > MAX_TEXT_LENGTH) fail('text');
      if (!isTextStyle(node.style)) fail('style');
      if (node.textStyle !== undefined && typeof node.textStyle !== 'string') fail('textStyle');
      if (typeof node.align !== 'string' || typeof node.sizing !== 'string') fail('align/sizing');
      if (node.spans !== undefined && !isSpans(node.spans, (node.text as string).length)) fail('spans');
      if (node.paragraphs !== undefined && !isParagraphs(node.paragraphs, node.text as string)) fail('paragraphs');
      if (node.autoSpace !== undefined && typeof node.autoSpace !== 'boolean') fail('autoSpace');
      if (node.squeezePunctuation !== undefined && typeof node.squeezePunctuation !== 'boolean') {
        fail('squeezePunctuation');
      }
      if (node.vertical !== undefined && typeof node.vertical !== 'boolean') fail('vertical');
      if (node.onPath !== undefined && !isTextPath(node.onPath)) fail('onPath');
      if (node.appearance !== undefined && !isAppearance(node.appearance)) fail('appearance');
      if (
        node.fillGradient !== undefined &&
        !(isFill(node.fillGradient) && (node.fillGradient as { type: unknown }).type === 'gradient')
      ) {
        fail('fillGradient');
      }
      break;
    }
  }
}

/** 一段声音：资源 id 和 0–1 的音量 */
function isSoundRef(value: unknown): boolean {
  const time = (v: unknown): boolean => v === undefined || (isFiniteNumber(v) && v >= 0 && v <= MAX_SOUND_TIME);
  return (
    isObject(value) &&
    typeof value.assetId === 'string' &&
    value.assetId.length <= 64 &&
    (value.volume === undefined || (isFiniteNumber(value.volume) && value.volume >= 0 && value.volume <= 1)) &&
    time(value.start) &&
    time(value.end) &&
    (value.start === undefined || value.end === undefined || (value.end as number) > (value.start as number)) &&
    time(value.fadeIn) &&
    time(value.fadeOut)
  );
}

/** 一页的声音：另外有延迟、跨几页（1 到 MAX_SOUND_ACROSS 的整数） */
function isSlideSound(value: unknown): boolean {
  return (
    isSoundRef(value) &&
    isObject(value) &&
    (value.delay === undefined || (isFiniteNumber(value.delay) && value.delay >= 0 && value.delay <= MAX_SOUND_TIME)) &&
    (value.across === undefined ||
      (Number.isInteger(value.across) &&
        (value.across as number) >= 1 &&
        (value.across as number) <= MAX_SOUND_ACROSS)) &&
    (value.loop === undefined || typeof value.loop === 'boolean')
  );
}

/** 关键帧：位置 0–1，挪动、旋转是有限的数，缩放大于 0，不透明度 0–1，缓动只认那几种 */
function isKeyframeList(value: unknown): boolean {
  const finite = (v: unknown, limit = 1e6): boolean =>
    v === undefined || (isFiniteNumber(v) && Math.abs(v as number) <= limit);
  return (
    Array.isArray(value) &&
    value.length <= MAX_KEYFRAMES &&
    value.every(
      (k) =>
        isObject(k) &&
        isFiniteNumber(k.at) &&
        (k.at as number) >= 0 &&
        (k.at as number) <= 1 &&
        finite(k.x) &&
        finite(k.y) &&
        finite(k.rotate, 1e5) &&
        (k.scale === undefined ||
          (isFiniteNumber(k.scale) && (k.scale as number) > 0 && (k.scale as number) <= 1000)) &&
        (k.opacity === undefined ||
          (isFiniteNumber(k.opacity) && (k.opacity as number) >= 0 && (k.opacity as number) <= 1)) &&
        (k.easing === undefined || (KEYFRAME_EASINGS as readonly unknown[]).includes(k.easing)),
    )
  );
}

/** 关键帧的属性轨道：只认那几个属性，每条轨道的关键帧位置 0–1、值在属性的范围里，缓动是预设的或者合法的贝塞尔曲线 */
function isKeyframeTracks(value: unknown): boolean {
  if (!isObject(value)) return false;
  return Object.entries(value).every(([property, keys]) => {
    if (!(TRACK_PROPERTIES as readonly string[]).includes(property)) return false;
    const [lo, hi] = TRACK_LIMITS[property as keyof typeof TRACK_LIMITS];
    return (
      Array.isArray(keys) &&
      keys.length <= MAX_TRACK_KEYS &&
      keys.every(
        (k) =>
          isObject(k) &&
          isFiniteNumber(k.at) &&
          (k.at as number) >= 0 &&
          (k.at as number) <= 1 &&
          isFiniteNumber(k.value) &&
          (k.value as number) >= lo &&
          (k.value as number) <= hi &&
          (k.easing === undefined || isKeyEasing(k.easing)),
      )
    );
  });
}

/** 颜色的关键帧：只认 fill，每个关键帧位置 0–1、颜色合法、缓动合法 */
function isColorTracks(value: unknown): boolean {
  return (
    isObject(value) &&
    Object.entries(value).every(
      ([property, keys]) =>
        (COLOR_PROPERTIES as readonly string[]).includes(property) &&
        Array.isArray(keys) &&
        keys.length <= MAX_TRACK_KEYS &&
        keys.every(
          (k) =>
            isObject(k) &&
            isFiniteNumber(k.at) &&
            (k.at as number) >= 0 &&
            (k.at as number) <= 1 &&
            isColor(k.value) &&
            (k.easing === undefined || isKeyEasing(k.easing)),
        ),
    )
  );
}

/** 属性的表达式：只认那几个属性，是字符串、不超长（写错了不算文件坏，播放时照关键帧走） */
function isKeyframeExpressions(value: unknown): boolean {
  return (
    isObject(value) &&
    Object.entries(value).every(
      ([property, source]) =>
        // 轨道的属性，加上两个值的属性（位置、缩放、大小，#204）
        (EXPRESSION_PROPERTIES as readonly string[]).includes(property) &&
        typeof source === 'string' &&
        source.length <= MAX_EXPRESSION_LENGTH,
    )
  );
}

/** 模式最多几个 */
const MAX_MODES = 20;

function isModeList(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length <= MAX_MODES &&
    value.every(
      (m) =>
        isObject(m) &&
        typeof m.id === 'string' &&
        typeof m.name === 'string' &&
        m.name.length <= 200 &&
        (m.library === undefined || (typeof m.library === 'string' && m.library.length <= 200)) &&
        (m.sources === undefined ||
          (Array.isArray(m.sources) &&
            m.sources.length <= MAX_MODES &&
            m.sources.every((k) => typeof k === 'string' && k.length <= 64))),
    )
  );
}

/** 每个模式一个值：模式 id → 值 */
function isValueRecord(value: unknown, check: (v: unknown) => boolean): boolean {
  if (!isObject(value) || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  return entries.length <= MAX_MODES && entries.every(([, v]) => check(v));
}

function isVariableNumber(value: unknown): boolean {
  return isFiniteNumber(value) && Math.abs(value as number) <= MAX_VARIABLE_NUMBER;
}

function isNumberBindings(value: unknown): boolean {
  if (!isObject(value) || Array.isArray(value)) return false;
  return Object.entries(value).every(
    ([key, v]) => (NUMBER_TARGETS as readonly string[]).includes(key) && typeof v === 'string',
  );
}

/** 组件属性、变体的名字和文字值最长多少；最多几项 */
const MAX_PROP_NAME = 200;
const MAX_PROP_TEXT = 10_000;
const MAX_PROPS = 200;

/** 变体的取值：属性名 → 值，都是不太长的字符串 */
function isStringRecord(value: unknown): boolean {
  if (!isObject(value) || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  return (
    entries.length <= MAX_PROPS &&
    entries.every(
      ([key, v]) => key.length <= MAX_PROP_NAME && typeof v === 'string' && (v as string).length <= MAX_PROP_NAME,
    )
  );
}

function isComponentPropList(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length <= MAX_PROPS &&
    value.every(
      (p) =>
        isObject(p) &&
        typeof p.id === 'string' &&
        typeof p.name === 'string' &&
        p.name.length <= MAX_PROP_NAME &&
        (COMPONENT_PROP_TYPES as readonly unknown[]).includes(p.type) &&
        (p.default === undefined ||
          (p.type === 'boolean' && typeof p.default === 'boolean') ||
          (p.type === 'number' && isFiniteNumber(p.default) && Math.abs(p.default) <= MAX_VARIABLE_NUMBER)),
    )
  );
}

function isPropValues(value: unknown): boolean {
  if (!isObject(value) || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  return (
    entries.length <= MAX_PROPS &&
    entries.every(
      ([, v]) =>
        typeof v === 'boolean' ||
        (typeof v === 'string' && v.length <= MAX_PROP_TEXT) ||
        (isFiniteNumber(v) && Math.abs(v) <= MAX_VARIABLE_NUMBER),
    )
  );
}

function isPropRefs(value: unknown): boolean {
  return (
    isObject(value) &&
    !Array.isArray(value) &&
    (value.visible === undefined || typeof value.visible === 'string') &&
    (value.text === undefined || typeof value.text === 'string') &&
    (value.swap === undefined || typeof value.swap === 'string') &&
    (value.numbers === undefined ||
      (isObject(value.numbers) &&
        Object.entries(value.numbers).every(
          ([key, id]) => (NUMBER_TARGETS as readonly string[]).includes(key) && typeof id === 'string',
        )))
  );
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNumberArray(value: unknown, length: number): boolean {
  return Array.isArray(value) && value.length === length && value.every(isFiniteNumber);
}

/** 曲线：每个通道（可省略）是 2 到 MAX_CURVE_POINTS 个坐标为数的点。超出 0–1、顺序乱的渲染时会整理，这里不拒绝 */
function isCurves(value: unknown): boolean {
  if (!isObject(value)) return false;
  return CURVE_CHANNELS.every((channel) => {
    const points = value[channel];
    if (points === undefined) return true;
    return (
      Array.isArray(points) &&
      points.length >= 2 &&
      points.length <= MAX_CURVE_POINTS &&
      points.every((point) => isObject(point) && isFiniteNumber(point.x) && isFiniteNumber(point.y))
    );
  });
}

function isTextStyle(style: unknown): boolean {
  return (
    isObject(style) &&
    isObject(style.fontFamily) &&
    typeof style.fontFamily.latin === 'string' &&
    typeof style.fontFamily.cjk === 'string' &&
    isFiniteNumber(style.fontSize) &&
    isFiniteNumber(style.fontWeight) &&
    isFiniteNumber(style.lineHeight) &&
    isFiniteNumber(style.letterSpacing) &&
    ['italic', 'underline', 'strikethrough'].every((k) => style[k] === undefined || typeof style[k] === 'boolean') &&
    (style.script === undefined || style.script === 'super' || style.script === 'sub')
  );
}

function isColor(value: unknown): boolean {
  return isObject(value) && [value.r, value.g, value.b, value.a].every(isFiniteNumber);
}

function isFill(value: unknown): boolean {
  if (!isObject(value)) return false;
  if (value.type === 'solid') {
    return isColor(value.color) && (value.colorStyle === undefined || typeof value.colorStyle === 'string');
  }
  if (value.type === 'image') {
    if (typeof value.assetId !== 'string' || typeof value.fit !== 'string') return false;
    for (const key of ['zoom', 'panX', 'panY']) {
      if (value[key] !== undefined && !isFiniteNumber(value[key])) return false;
    }
    if (value.adjust !== undefined && !(isObject(value.adjust) && Object.values(value.adjust).every(isFiniteNumber))) {
      return false;
    }
    if (value.curves !== undefined && !isCurves(value.curves)) return false;
    if (value.hsl !== undefined && !isImageHsl(value.hsl)) return false;
    if (value.filter !== undefined && !isPresetFilter(value.filter)) return false;
    if (value.lut !== undefined && !isImageLut(value.lut)) return false;
    if (value.matte !== undefined) {
      const matte = value.matte;
      if (!isObject(matte) || typeof matte.assetId !== 'string') return false;
      if (matte.hidden !== undefined && typeof matte.hidden !== 'boolean') return false;
    }
    if (value.retouch !== undefined) {
      const retouch = value.retouch;
      if (!isObject(retouch) || typeof retouch.assetId !== 'string') return false;
      if (retouch.hidden !== undefined && typeof retouch.hidden !== 'boolean') return false;
    }
    if (value.localAdjustments !== undefined && !isLocalAdjustmentList(value.localAdjustments)) return false;
    if (value.link !== undefined && !isImageLink(value.link)) return false;
    return true;
  }
  if (value.type === 'gradient') {
    if (typeof value.kind !== 'string' || !isPoint(value.start) || !isPoint(value.end)) return false;
    if (value.aspect !== undefined && !(isFiniteNumber(value.aspect) && value.aspect > 0)) return false;
    const stops = value.stops;
    return (
      Array.isArray(stops) &&
      stops.length >= 2 &&
      stops.length <= MAX_GRADIENT_STOPS &&
      stops.every((s) => isObject(s) && isFiniteNumber(s.offset) && s.offset >= 0 && s.offset <= 1 && isColor(s.color))
    );
  }
  return false;
}

/** 链接的原图（ImageLink）：编号是令牌那样的短字符串，文件名不长，指纹是 40 位十六进制 */
const HSL_BAND_SET = new Set<string>(HSL_BANDS);

function isPresetFilter(value: unknown): boolean {
  return (
    isObject(value) && typeof value.preset === 'string' && value.preset.length <= 64 && isFiniteNumber(value.amount)
  );
}

function isImageLut(value: unknown): boolean {
  if (!isObject(value) || typeof value.assetId !== 'string' || !isFiniteNumber(value.amount)) return false;
  if (value.name !== undefined && (typeof value.name !== 'string' || value.name.length > 200)) return false;
  return true;
}

function isImageHsl(value: unknown): boolean {
  if (!isObject(value)) return false;
  for (const [band, entry] of Object.entries(value)) {
    if (!HSL_BAND_SET.has(band)) return false;
    if (
      !isObject(entry) ||
      !isFiniteNumber(entry.hue) ||
      !isFiniteNumber(entry.saturation) ||
      !isFiniteNumber(entry.lightness)
    ) {
      return false;
    }
  }
  return true;
}

function isLocalAdjustmentList(value: unknown): boolean {
  if (!Array.isArray(value) || value.length > MAX_LOCAL_ADJUSTMENTS) return false;
  for (const item of value) {
    if (!isObject(item)) return false;
    if (typeof item.id !== 'string' || item.id.length === 0 || item.id.length > 64) return false;
    if (item.name !== undefined && (typeof item.name !== 'string' || item.name.length > 120)) return false;
    if (typeof item.maskAssetId !== 'string' || item.maskAssetId.length === 0) return false;
    if (item.hidden !== undefined && typeof item.hidden !== 'boolean') return false;
    if (item.invert !== undefined && typeof item.invert !== 'boolean') return false;
    if (item.adjust !== undefined && !(isObject(item.adjust) && Object.values(item.adjust).every(isFiniteNumber))) {
      return false;
    }
    if (item.curves !== undefined && !isCurves(item.curves)) return false;
    if (item.hsl !== undefined && !isImageHsl(item.hsl)) return false;
    if (item.filter !== undefined && !isPresetFilter(item.filter)) return false;
    if (item.lut !== undefined && !isImageLut(item.lut)) return false;
  }
  return true;
}

function isImageLink(value: unknown): boolean {
  return (
    isObject(value) &&
    typeof value.id === 'string' &&
    /^[\w-]{1,128}$/.test(value.id) &&
    typeof value.name === 'string' &&
    value.name.length > 0 &&
    value.name.length <= 256 &&
    typeof value.hash === 'string' &&
    /^[0-9a-f]{40}$/.test(value.hash)
  );
}

function isPoint(value: unknown): boolean {
  return isObject(value) && isFiniteNumber(value.x) && isFiniteNumber(value.y);
}

function isDeck(value: unknown): boolean {
  if (!isObject(value) || typeof value.order !== 'string') return false;
  const { transition, animations, notes, skip, advance, section } = value;
  if (skip !== undefined && typeof skip !== 'boolean') return false;
  if (section !== undefined && (typeof section !== 'string' || section.length > MAX_SECTION_NAME)) return false;
  if (advance !== undefined && !(isFiniteNumber(advance) && advance >= 0 && advance <= MAX_SLIDE_ADVANCE)) {
    return false;
  }
  // 备注会显示在演讲者视图里：只能是文字，长度有上限
  if (notes !== undefined && (typeof notes !== 'string' || notes.length > MAX_TEXT_LENGTH)) return false;
  if (value.sound !== undefined && !isSlideSound(value.sound)) return false;
  if (transition !== undefined) {
    if (!isObject(transition) || typeof transition.effect !== 'string' || !isFiniteNumber(transition.duration)) {
      return false;
    }
  }
  if (animations === undefined) return true;
  return (
    Array.isArray(animations) &&
    animations.length <= 2000 &&
    animations.every(
      (a) =>
        isObject(a) &&
        typeof a.id === 'string' &&
        typeof a.target === 'string' &&
        typeof a.effect === 'string' &&
        typeof a.start === 'string' &&
        isFiniteNumber(a.duration) &&
        isFiniteNumber(a.delay) &&
        (a.orient === undefined || typeof a.orient === 'boolean') &&
        (a.textUnit === undefined || (TEXT_UNITS as readonly unknown[]).includes(a.textUnit)) &&
        (a.textDelay === undefined || (isFiniteNumber(a.textDelay) && a.textDelay >= 0)) &&
        (a.paragraphClick === undefined || typeof a.paragraphClick === 'boolean') &&
        (a.repeat === undefined ||
          a.repeat === UNTIL_CLICK ||
          (Number.isInteger(a.repeat) && (a.repeat as number) >= 1 && (a.repeat as number) <= MAX_REPEAT)) &&
        (a.path === undefined ||
          (isSubpath(a.path) && (a.path as { anchors: unknown[] }).anchors.length <= MAX_MOTION_ANCHORS)) &&
        (a.keyframes === undefined || isKeyframeList(a.keyframes)) &&
        (a.tracks === undefined || isKeyframeTracks(a.tracks)) &&
        (a.expressions === undefined || isKeyframeExpressions(a.expressions)) &&
        (a.colorTracks === undefined || isColorTracks(a.colorTracks)) &&
        (a.sound === undefined || isSoundRef(a.sound)) &&
        (a.soundKeep === undefined || typeof a.soundKeep === 'boolean') &&
        (a.easing === undefined || isKeyEasing(a.easing)),
    )
  );
}

/** 字符级样式的区间：按位置排好、互不重叠、在文字范围内，样式项的类型正确 */
function isSpans(value: unknown, length: number): boolean {
  if (!Array.isArray(value) || value.length > length) return false;
  let at = 0;
  for (const span of value) {
    if (!isObject(span) || !Number.isInteger(span.start) || !Number.isInteger(span.end)) return false;
    const start = span.start as number;
    const end = span.end as number;
    if (start < at || end <= start || end > length || !isObject(span.style)) return false;
    at = end;
    const style = span.style;
    const family = style.fontFamily;
    if (
      family !== undefined &&
      !(isObject(family) && typeof family.latin === 'string' && typeof family.cjk === 'string')
    ) {
      return false;
    }
    for (const key of ['fontSize', 'fontWeight', 'letterSpacing']) {
      if (style[key] !== undefined && !isFiniteNumber(style[key])) return false;
    }
    for (const key of ['italic', 'underline', 'strikethrough']) {
      if (style[key] !== undefined && typeof style[key] !== 'boolean') return false;
    }
    if (style.script !== undefined && !(TEXT_SCRIPTS as readonly unknown[]).includes(style.script)) return false;
    if (style.color !== undefined && style.color !== null && !isColor(style.color)) return false;
    if (style.colorStyle !== undefined && typeof style.colorStyle !== 'string') return false;
    // 超链接：只认 http、https、mailto、tel（文件是不可信的输入，javascript: 这类不认）
    if (style.link !== undefined && !isSafeLinkUrl(style.link)) return false;
    if (style.tcy !== undefined && typeof style.tcy !== 'boolean') return false;
  }
  return true;
}

/** 文字样式里的段落参数：对齐、段前距、段后距（都可以省略） */
function isStyleParagraph(value: unknown): boolean {
  if (!isObject(value)) return false;
  if (value.align !== undefined && !(TEXT_ALIGNS as readonly unknown[]).includes(value.align)) return false;
  for (const key of ['spaceBefore', 'spaceAfter']) {
    const v = value[key];
    if (v !== undefined && !(isFiniteNumber(v) && (v as number) >= 0 && (v as number) <= 10_000)) return false;
  }
  return true;
}

/** 段落样式：每段一项（可以是 null），不比段落多，值的类型和范围都对 */
function isParagraphs(value: unknown, text: string): boolean {
  if (!Array.isArray(value) || value.length > text.split('\n').length) return false;
  for (const entry of value) {
    if (entry === null) continue;
    if (!isObject(entry)) return false;
    for (const [key, v] of Object.entries(entry)) {
      if (key === 'align') {
        if (!(TEXT_ALIGNS as readonly unknown[]).includes(v)) return false;
      } else if (key === 'list') {
        if (v !== null && !(LIST_KINDS as readonly unknown[]).includes(v)) return false;
      } else if (key === 'level') {
        if (!Number.isInteger(v) || (v as number) < 0 || (v as number) > MAX_LIST_LEVEL) return false;
      } else if (['spaceBefore', 'spaceAfter', 'indent', 'indentRight'].includes(key)) {
        if (!isFiniteNumber(v) || (v as number) < 0 || (v as number) > 10_000) return false;
      } else if (key === 'firstLine') {
        // 负的是悬挂缩进
        if (!isFiniteNumber(v) || Math.abs(v as number) > 10_000) return false;
      } else if (key === 'lineHeight') {
        if (!isFiniteNumber(v) || (v as number) < MIN_LINE_HEIGHT || (v as number) > MAX_LINE_HEIGHT) return false;
      } else if (key === 'listStart') {
        if (v !== null && (!Number.isInteger(v) || (v as number) < 1 || (v as number) > MAX_LIST_START)) return false;
      } else if (key === 'bullet') {
        if (v !== null && (typeof v !== 'string' || v.length === 0 || v.length > MAX_BULLET_LENGTH || /[\r\n]/.test(v)))
          return false;
      } else if (key === 'listWrap') {
        if (v !== 'text' && v !== 'marker') return false;
      } else {
        return false;
      }
    }
  }
  return true;
}

/** 一段文字的字形个数上限，远超一页能放下的字 */
const MAX_APPEARANCE_GLYPHS = 200_000;

function isAppearance(value: unknown): boolean {
  if (!isObject(value) || typeof value.basis !== 'string' || !isFiniteNumber(value.baseline)) return false;
  if (!Array.isArray(value.runs)) return false;
  let count = 0;
  for (const run of value.runs) {
    if (!isObject(run) || typeof run.library !== 'string' || !isNumberArray(run.matrix, 4)) return false;
    if (run.color !== undefined && !isColor(run.color)) return false;
    if (run.font !== undefined && (typeof run.font !== 'string' || run.font.length === 0 || run.font.length > 128))
      return false;
    const glyphs = run.glyphs;
    if (!Array.isArray(glyphs) || glyphs.length % 3 !== 0) return false;
    count += glyphs.length / 3;
    if (count > MAX_APPEARANCE_GLYPHS) return false;
    for (let i = 0; i < glyphs.length; i += 3) {
      const index = glyphs[i];
      if (!Number.isInteger(index) || index < 0 || !isFiniteNumber(glyphs[i + 1]) || !isFiniteNumber(glyphs[i + 2])) {
        return false;
      }
    }
  }
  return true;
}

function isSubpath(value: unknown): boolean {
  return (
    isObject(value) &&
    typeof value.closed === 'boolean' &&
    Array.isArray(value.anchors) &&
    value.anchors.every(
      (a) =>
        isObject(a) &&
        [a.x, a.y, a.inX, a.inY, a.outX, a.outY].every(isFiniteNumber) &&
        (a.radius === undefined || isNonNegative(a.radius)),
    )
  );
}

/** 沿路径排列的路径：至少一条子路径，起点的偏移是有限的数 */
function isTextPath(value: unknown): boolean {
  return (
    isObject(value) &&
    Array.isArray(value.subpaths) &&
    value.subpaths.length > 0 &&
    value.subpaths.length <= 1000 &&
    value.subpaths.every(isSubpath) &&
    (value.offset === undefined || isFiniteNumber(value.offset)) &&
    (value.flip === undefined || typeof value.flip === 'boolean')
  );
}

function isNonNegative(value: unknown): boolean {
  return isFiniteNumber(value) && value >= 0;
}

/** 圆角样式只能是认识的那几种，平滑度在 0 到 1 之间 */
function isCornerLook(node: Record<string, unknown>): boolean {
  const style = node.cornerStyle;
  const smoothing = node.cornerSmoothing;
  if (style !== undefined && !(CORNER_STYLES as readonly unknown[]).includes(style)) return false;
  return smoothing === undefined || (isFiniteNumber(smoothing) && smoothing >= 0 && smoothing <= 1);
}
