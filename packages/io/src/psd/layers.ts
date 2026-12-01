import {
  rgba,
  spansFromStyles,
  type Anchor,
  type CharacterStyle,
  type Color,
  type Effect,
  type Fill,
  type GradientFill,
  type Matrix,
  type Stroke,
  type Subpath,
  type TextNode,
  type TextStyle,
} from '@shiba/core';
import { familyCategory, isCjkFamily, type FontChoices, type FontLookup, type FontPair } from '../pdf/fonts';
import {
  DescriptorReader,
  colorOf,
  engine,
  enumOf,
  num,
  obj,
  parseEngineData,
  readVersionedDescriptor,
  type DescriptorObject,
  type DescriptorValue,
  type EngineValue,
} from './descriptor';

/**
 * PSD 图层的附加信息（#198）：矢量蒙版、填充图层（纯色、渐变）、形状的描边、图层样式、文字图层。
 * 都只算出数据（路径、填充、效果、文字的样式），节点由 import.ts 建
 */

// ───────────── 矢量蒙版 ─────────────

/**
 * 矢量蒙版（vmsk / vsms）：版本、标志（1 反相、4 停用），后面每条记录 26 字节：选择子（0、3 是闭合、开放子路径的长度，
 * 1、2、4、5 是锚点），锚点记录是三对 8.24 的定点数（先 y 后 x，按画布的高、宽的比例）：前一个控制点、锚点、后一个控制点
 */
export function vectorMask(
  bytes: Uint8Array,
  width: number,
  height: number,
): { subpaths: Subpath[]; invert: boolean } | null {
  if (bytes.length < 8) return null;
  const r = new DescriptorReader(bytes);
  r.u32();
  const flags = r.u32();
  if (flags & 4) return null;
  const subpaths: Subpath[] = [];
  let current: Anchor[] | null = null;
  let closed = false;
  const flush = () => {
    if (current && current.length > 1) subpaths.push({ closed, anchors: current });
    else if (current && current.length === 1 && closed) subpaths.push({ closed, anchors: current });
  };
  let records = 0;
  while (r.at + 26 <= bytes.length && records++ < 200_000) {
    const selector = r.u16();
    const rec = r.take(24);
    const v = new DataView(rec.buffer, rec.byteOffset, 24);
    if (selector === 0 || selector === 3) {
      flush();
      current = [];
      closed = selector === 0;
    } else if (selector === 1 || selector === 2 || selector === 4 || selector === 5) {
      const f = (o: number) => v.getInt32(o) / 16777216;
      // 定点数换成像素：留到千分之一像素（8.24 的定点数乘上画布大小，末几位是误差）
      const pt = (o: number): [number, number] => [
        Math.round(f(o + 4) * width * 1000) / 1000,
        Math.round(f(o) * height * 1000) / 1000,
      ];
      const [inX, inY] = pt(0);
      const [x, y] = pt(8);
      const [outX, outY] = pt(16);
      (current ??= []).push({ x, y, inX, inY, outX, outY });
    }
  }
  flush();
  return subpaths.length > 0 ? { subpaths, invert: (flags & 1) !== 0 } : null;
}

/** 子路径的外框（锚点和控制点都算） */
export function subpathBounds(subpaths: readonly Subpath[]): { x: number; y: number; w: number; h: number } {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const s of subpaths)
    for (const a of s.anchors) {
      for (const [x, y] of [
        [a.x, a.y],
        [a.inX, a.inY],
        [a.outX, a.outY],
      ] as const) {
        minX = Math.min(minX, x);
        minY = Math.min(minY, y);
        maxX = Math.max(maxX, x);
        maxY = Math.max(maxY, y);
      }
    }
  if (!Number.isFinite(minX)) return { x: 0, y: 0, w: 0, h: 0 };
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

export function shiftSubpaths(subpaths: readonly Subpath[], dx: number, dy: number): Subpath[] {
  return subpaths.map((s) => ({
    closed: s.closed,
    anchors: s.anchors.map((a) => ({
      x: a.x + dx,
      y: a.y + dy,
      inX: a.inX + dx,
      inY: a.inY + dy,
      outX: a.outX + dx,
      outY: a.outY + dy,
    })),
  }));
}

// ───────────── 填充图层、描边 ─────────────

const color = (c: { r: number; g: number; b: number } | null, a = 1): Color | null =>
  c ? rgba(clamp01(c.r), clamp01(c.g), clamp01(c.b), clamp01(a)) : null;
const clamp01 = (n: number) => Math.max(0, Math.min(1, n));

/** 渐变描述符（Grdn：Clrs 色标、Trns 透明度色标，位置 0–4096）、角度、种类 → 我们的渐变（相对外框） */
function gradientOf(desc: DescriptorObject): GradientFill | null {
  const grad = obj(desc.Grad);
  const clrs = Array.isArray(grad?.Clrs) ? (grad!.Clrs as DescriptorValue[]) : [];
  const trns = Array.isArray(grad?.Trns) ? (grad!.Trns as DescriptorValue[]) : [];
  const alphaAt = (offset: number): number => {
    const stops = trns
      .map((t) => obj(t))
      .filter((t): t is DescriptorObject => !!t)
      .map((t) => ({ at: num(t.Lctn) / 4096, a: num(t.Opct, 100) / 100 }))
      .sort((a, b) => a.at - b.at);
    if (stops.length === 0) return 1;
    if (offset <= stops[0]!.at) return stops[0]!.a;
    for (let i = 1; i < stops.length; i++) {
      const p = stops[i - 1]!;
      const q = stops[i]!;
      if (offset <= q.at) return p.a + ((q.a - p.a) * (offset - p.at)) / Math.max(1e-9, q.at - p.at);
    }
    return stops[stops.length - 1]!.a;
  };
  let stops = clrs
    .map((c) => obj(c))
    .filter((c): c is DescriptorObject => !!c)
    .map((c) => {
      const offset = clamp01(num(c.Lctn) / 4096);
      return { offset, color: color(colorOf(c['Clr ']), alphaAt(offset)) };
    })
    .filter((s): s is { offset: number; color: Color } => !!s.color)
    .sort((a, b) => a.offset - b.offset);
  if (stops.length === 0) return null;
  if (desc.Rvrs === true) stops = stops.map((s) => ({ ...s, offset: 1 - s.offset })).reverse();
  if (stops.length === 1) stops = [stops[0]!, { ...stops[0]!, offset: 1 }];
  const type = enumOf(desc.Type);
  if (type === 'Rdl ')
    return { type: 'gradient', kind: 'radial', start: { x: 0.5, y: 0.5 }, end: { x: 1, y: 0.5 }, stops };
  // 角度：逆时针，0 是从左到右；y 往下
  const angle = (num(desc.Angl, 90) * Math.PI) / 180;
  const dx = Math.cos(angle) / 2;
  const dy = -Math.sin(angle) / 2;
  return {
    type: 'gradient',
    kind: 'linear',
    start: { x: 0.5 - dx, y: 0.5 - dy },
    end: { x: 0.5 + dx, y: 0.5 + dy },
    stops,
  };
}

/** 填充图层（SoCo 纯色、GdFl 渐变）的填充；不是填充图层、读不了时 null */
export function fillLayerOf(blocks: ReadonlyMap<string, Uint8Array>): Fill | null {
  try {
    const solidBytes = blocks.get('SoCo');
    if (solidBytes) {
      const c = color(colorOf(readVersionedDescriptor(solidBytes)['Clr ']));
      return c ? { type: 'solid', color: c } : null;
    }
    const gradBytes = blocks.get('GdFl');
    if (gradBytes) return gradientOf(readVersionedDescriptor(gradBytes));
  } catch {
    return null;
  }
  return null;
}

/** 形状图层的描边（vstk）：线、要不要填充；读不了时 null */
export function shapeStrokeOf(bytes: Uint8Array | undefined): { stroke: Stroke | null; fill: boolean } | null {
  if (!bytes) return null;
  try {
    const d = readVersionedDescriptor(bytes);
    const fill = d.fillEnabled !== false;
    if (d.strokeEnabled === false) return { stroke: null, fill };
    const content = obj(d.strokeStyleContent);
    const c = color(colorOf(content?.['Clr ']), num(d.strokeStyleOpacity, 100) / 100);
    const width = num(d.strokeStyleLineWidth, 1);
    if (!c || !(width > 0)) return { stroke: null, fill };
    const alignEnum = enumOf(d.strokeStyleLineAlignment) ?? '';
    const capEnum = enumOf(d.strokeStyleLineCapType) ?? '';
    const joinEnum = enumOf(d.strokeStyleLineJoinType) ?? '';
    const dashes = Array.isArray(d.strokeStyleLineDashSet) ? d.strokeStyleLineDashSet.map((x) => num(x)) : [];
    const stroke: Stroke = {
      color: c,
      width: Math.round(width * 100) / 100,
      ...(alignEnum.includes('Inside')
        ? { align: 'inside' as const }
        : alignEnum.includes('Outside')
          ? { align: 'outside' as const }
          : {}),
      ...(capEnum.includes('Round')
        ? { cap: 'round' as const }
        : capEnum.includes('Square')
          ? { cap: 'square' as const }
          : {}),
      ...(joinEnum.includes('Round')
        ? { join: 'round' as const }
        : joinEnum.includes('Bevel')
          ? { join: 'bevel' as const }
          : {}),
      ...(dashes.length > 0 && d.strokeStyleLineDashSet
        ? { dash: dashes.map((x) => Math.round(x * width * 100) / 100) }
        : {}),
    };
    return { stroke, fill };
  } catch {
    return null;
  }
}

// ───────────── 图层样式 ─────────────

export interface LayerStyle {
  effects: Effect[];
  /** 描边（形状、文字图层用；像素图层没法描图层的轮廓） */
  stroke: Stroke | null;
  /** 颜色叠加（形状、文字图层换掉填充色） */
  overlay: Color | null;
  /** 渐变叠加（形状图层换掉填充，文字图层变成渐变文字）；颜色叠加在它上面，两个都有时颜色叠加赢 */
  gradientOverlay: GradientFill | null;
  /** 认不了的（图案叠加、斜面浮雕、光泽……） */
  unsupported: number;
}

/** 渐变按 Photoshop 的缩放（Scl，百分数）绕中心缩短或拉长；透明度（Opct）乘进色标 */
function scaledGradient(g: GradientFill, scale: number, opacity: number): GradientFill {
  const k = Math.max(0.1, Math.min(1.5, scale));
  const stops = g.stops.map((s) => ({ ...s, color: { ...s.color, a: s.color.a * opacity } }));
  const { start, end } = g;
  if (g.kind === 'radial') {
    return { ...g, stops, end: { x: start.x + (end.x - start.x) * k, y: start.y + (end.y - start.y) * k } };
  }
  const mid = { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 };
  return {
    ...g,
    stops,
    start: { x: mid.x + (start.x - mid.x) * k, y: mid.y + (start.y - mid.y) * k },
    end: { x: mid.x + (end.x - mid.x) * k, y: mid.y + (end.y - mid.y) * k },
  };
}

/** 图层样式（lfx2、lmfx）：投影、内阴影、外发光、描边、颜色叠加、渐变叠加；总开关关了、读不了时 null */
export function layerStyleOf(blocks: ReadonlyMap<string, Uint8Array>): LayerStyle | null {
  const bytes = blocks.get('lfx2') ?? blocks.get('lmfx');
  if (!bytes || bytes.length < 8) return null;
  let d: DescriptorObject;
  try {
    const r = new DescriptorReader(bytes);
    r.u32(); // 版本 0
    if (r.u32() !== 16) return null;
    d = r.descriptor();
  } catch {
    return null;
  }
  if (d.masterFXSwitch === false) return null;
  const list = (single: string, multi: string): DescriptorObject[] => {
    const many = Array.isArray(d[multi]) ? (d[multi] as DescriptorValue[]).map(obj) : [obj(d[single])];
    return many.filter((x): x is DescriptorObject => !!x && x.enab !== false);
  };
  const out: LayerStyle = { effects: [], stroke: null, overlay: null, gradientOverlay: null, unsupported: 0 };
  const shadow = (e: DescriptorObject, type: 'dropShadow' | 'innerShadow') => {
    const c = color(colorOf(e['Clr ']), num(e.Opct, 75) / 100);
    if (!c) return;
    const angle = ((e.uglg === true ? 120 : num(e.lagl, 120)) * Math.PI) / 180;
    const distance = num(e.Dstn, 5);
    const size = num(e.blur, 5);
    const spread = (size * num(e.Ckmt, 0)) / 100;
    out.effects.push({
      type,
      color: c,
      x: Math.round(-distance * Math.cos(angle) * 100) / 100 || 0,
      y: Math.round(distance * Math.sin(angle) * 100) / 100 || 0,
      blur: Math.round((size - spread) * 100) / 100,
      spread: Math.round((type === 'dropShadow' ? spread : spread) * 100) / 100,
    });
  };
  for (const e of list('DrSh', 'dropShadowMulti')) shadow(e, 'dropShadow');
  for (const e of list('IrSh', 'innerShadowMulti')) shadow(e, 'innerShadow');
  for (const e of list('OrGl', '')) {
    const c = color(colorOf(e['Clr ']), num(e.Opct, 75) / 100);
    if (!c) {
      out.unsupported++;
      continue;
    }
    const size = num(e.blur, 5);
    const spread = (size * num(e.Ckmt, 0)) / 100;
    out.effects.push({
      type: 'dropShadow',
      color: c,
      x: 0,
      y: 0,
      blur: Math.round((size - spread) * 100) / 100,
      spread: Math.round(spread * 100) / 100,
    });
  }
  const frame = list('FrFX', 'frameFXMulti')[0];
  if (frame) {
    const c = color(colorOf(frame['Clr ']), num(frame.Opct, 100) / 100);
    const style = enumOf(frame.Styl) ?? 'OutF';
    if (c && enumOf(frame.PntT) !== 'GrFl') {
      out.stroke = {
        color: c,
        width: Math.round(num(frame['Sz  '], 3) * 100) / 100,
        align: style === 'InsF' ? 'inside' : style === 'CtrF' ? 'center' : 'outside',
      };
    } else out.unsupported++;
  }
  const fill = list('SoFi', 'solidFillMulti')[0];
  if (fill) out.overlay = color(colorOf(fill['Clr ']), num(fill.Opct, 100) / 100);
  // 渐变叠加：只用第一个（好几个叠在一起的，多出来的记一笔）
  const gradients = list('GrFl', 'gradientFillMulti');
  if (gradients[0]) {
    const g = gradientOf(gradients[0]);
    if (g)
      out.gradientOverlay = scaledGradient(g, num(gradients[0]['Scl '], 100) / 100, num(gradients[0].Opct, 100) / 100);
    else out.unsupported++;
  }
  out.unsupported += Math.max(0, gradients.length - 1);
  for (const key of ['patternFill', 'ebbl', 'ChFX', 'IrGl']) {
    const e = d[key];
    const items = Array.isArray(e) ? e.map(obj) : [obj(e)];
    out.unsupported += items.filter((x) => x && x.enab !== false).length;
  }
  return out;
}

// ───────────── 文字图层 ─────────────

export interface FontOptions {
  fonts: FontChoices;
  findFont?: FontLookup;
  keepMissingFonts?: boolean;
}

/** PostScript 名里的家族名（"Helvetica-Bold" → Helvetica，"TimesNewRomanPSMT" → Times New Roman） */
export function familyFromPostScript(name: string): string {
  const base = name.split('-')[0]!.replace(/(PSMT|MT|PS)$/, '');
  return base.replace(/([a-z])([A-Z])/g, '$1 $2').trim() || name;
}

function weightFromName(name: string): number | null {
  const style = (name.split('-')[1] ?? name).toLowerCase();
  if (/thin|hairline/.test(style)) return 100;
  if (/extralight|ultralight/.test(style)) return 200;
  if (/light/.test(style)) return 300;
  if (/semibold|demibold/.test(style)) return 600;
  if (/extrabold|ultrabold/.test(style)) return 800;
  if (/black|heavy/.test(style)) return 900;
  if (/bold/.test(style)) return 700;
  if (/medium/.test(style)) return 500;
  return null;
}

function fontPair(postscript: string, options: FontOptions): FontPair {
  const found = postscript ? options.findFont?.(postscript) : null;
  const family = found ?? (postscript ? familyFromPostScript(postscript) : '');
  const category = family ? familyCategory(family) : 'sans';
  const fallback = options.fonts[category];
  const latin = found ?? (options.keepMissingFonts && family ? family : fallback.latin);
  const cjk = isCjkFamily(family) ? (found ?? (options.keepMissingFonts ? family : fallback.cjk)) : fallback.cjk;
  return { latin, cjk };
}

type EngineDict = { [key: string]: EngineValue };
const dict = (v: EngineValue | undefined): EngineDict | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as EngineDict) : null;
const list = (v: EngineValue | undefined): EngineValue[] => (Array.isArray(v) ? v : []);
const numberOf = (v: EngineValue | undefined, fallback: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? v : fallback;

export interface PsdText {
  node: Pick<TextNode, 'text' | 'style' | 'align' | 'sizing' | 'size' | 'fill' | 'transform'> &
    Partial<Pick<TextNode, 'spans'>>;
}

/**
 * 文字图层（TySh）→ 文本节点的内容：字（EngineData 的 Editor.Text 或者描述符的 Txt）、每段字的样式（StyleRun，
 * 缺的项用默认样式表补）、对齐（第一段的 Justification）、字号乘上变换的缩放、行距（不是自动行距时按 Leading）、
 * 字距（Tracking，千分之一个字宽）、颜色（FillColor 的 A R G B）。点文字的原点是第一行的基线，位置按描述符的
 * bounds 摆；段落文字（BoxBounds）是固定宽度的框。读不了时抛错（调用方退回成图片）
 */
export function textLayer(bytes: Uint8Array, options: FontOptions): PsdText {
  const r = new DescriptorReader(bytes);
  r.u16();
  const t: Matrix = [r.f64(), r.f64(), r.f64(), r.f64(), r.f64(), r.f64()];
  r.u16();
  if (r.u32() !== 16) throw new Error('text: descriptor version');
  const desc = r.descriptor();
  const engineBytes = desc.EngineData;
  const data = engineBytes instanceof Uint8Array ? parseEngineData(engineBytes) : undefined;
  const raw = (
    typeof engine(data, 'EngineDict', 'Editor', 'Text') === 'string'
      ? (engine(data, 'EngineDict', 'Editor', 'Text') as string)
      : typeof desc['Txt '] === 'string'
        ? (desc['Txt '] as string)
        : ''
  ).replace(/\r/g, '\n');
  const text = raw.replace(/\n$/, '');
  if (!text.trim()) throw new Error('text: empty');
  const scale = Math.sqrt(Math.abs(t[0] * t[3] - t[1] * t[2])) || 1;
  const resources = dict(engine(data, 'ResourceDict')) ?? dict(engine(data, 'DocumentResources'));
  const fontSet = list(engine(resources ?? undefined, 'FontSet')).map((f) => {
    const name = engine(f, 'Name');
    return typeof name === 'string' ? name : '';
  });
  const defaults = dict(engine(resources ?? undefined, 'StyleSheetSet', 0, 'StyleSheetData')) ?? {};
  const runs = list(engine(data, 'EngineDict', 'StyleRun', 'RunArray'));
  const lengths = list(engine(data, 'EngineDict', 'StyleRun', 'RunLengthArray')).map((n) => numberOf(n, 0));

  const styleOf = (sheet: EngineDict): { style: TextStyle; color: Color } => {
    const get = (key: string): EngineValue | undefined => (key in sheet ? sheet[key] : defaults[key]);
    const fontIndex = numberOf(get('Font'), 0);
    const postscript = fontSet[fontIndex] ?? '';
    const size = Math.max(1, numberOf(get('FontSize'), 12) * scale);
    const values = list(engine(get('FillColor'), 'Values')).map((v) => numberOf(v, 0));
    const c =
      values.length >= 4
        ? rgba(clamp01(values[1]!), clamp01(values[2]!), clamp01(values[3]!), clamp01(values[0]!))
        : rgba(0, 0, 0);
    const auto = get('AutoLeading') !== false;
    const leading = numberOf(get('Leading'), 0) * scale;
    const weight = get('FauxBold') === true ? 700 : (weightFromName(postscript) ?? 400);
    const italic = get('FauxItalic') === true || /italic|oblique/i.test(postscript.split('-')[1] ?? '');
    return {
      style: {
        fontFamily: fontPair(postscript, options),
        fontSize: Math.round(size * 100) / 100,
        fontWeight: weight,
        lineHeight: !auto && leading > 0 ? Math.round((leading / size) * 100) / 100 : 1.2,
        letterSpacing: Math.round((numberOf(get('Tracking'), 0) / 1000) * size * 100) / 100,
        ...(italic ? { italic: true } : {}),
        ...(get('Underline') === true ? { underline: true } : {}),
        ...(get('Strikethrough') === true ? { strikethrough: true } : {}),
      },
      color: c,
    };
  };

  // 每个字的样式：按 RunLengthArray 把样式铺到字上（长度按 UTF-16 算，包括段落末尾的换行）
  const perChar: { style: TextStyle; color: Color }[] = [];
  runs.forEach((run, i) => {
    const sheet = dict(engine(run, 'StyleSheet', 'StyleSheetData')) ?? {};
    const resolved = styleOf(sheet);
    for (let k = 0; k < (lengths[i] ?? 0) && perChar.length < raw.length; k++) perChar.push(resolved);
  });
  const first = perChar[0] ?? styleOf({});
  while (perChar.length < text.length) perChar.push(perChar[perChar.length - 1] ?? first);
  const base = first.style;
  // 按 UTF-16 的单位（和 RunLengthArray、文本节点的位置一样）
  const units: (Partial<CharacterStyle> | null)[] = [];
  for (let i = 0; i < text.length; i++) {
    units.push(diff(base, first.color, perChar[i]?.style ?? base, perChar[i]?.color ?? first.color));
  }
  const justification = numberOf(
    engine(data, 'EngineDict', 'ParagraphRun', 'RunArray', 0, 'ParagraphSheet', 'Properties', 'Justification'),
    0,
  );
  const align: TextNode['align'] =
    justification === 1 ? 'right' : justification === 2 ? 'center' : justification >= 3 ? 'justify' : 'left';
  const fill = { type: 'solid' as const, color: first.color };
  const spans = spansFromStyles({ style: base, fill }, units);

  // 位置：段落文字是 BoxBounds 的框（原点是框的左上角），点文字按 bounds（相对原点，原点在第一行的基线上）
  const box = findKey(data, 'BoxBounds');
  const shapeType = numberOf(findKey(data, 'ShapeType'), 0);
  const unit: Matrix = [t[0] / scale, t[1] / scale, t[2] / scale, t[3] / scale, t[4], t[5]];
  const place = (dx: number, dy: number): Matrix => [
    unit[0],
    unit[1],
    unit[2],
    unit[3],
    unit[4] + unit[0] * dx + unit[2] * dy,
    unit[5] + unit[1] * dx + unit[3] * dy,
  ];
  const bounds = obj(desc.bounds) ?? obj(desc.boundingBox);
  if (shapeType === 1 && Array.isArray(box) && box.length >= 4) {
    // Photoshop EngineData 的 BoxBounds 顺序是 [top, left, bottom, right]
    const [top, left, bottom, right] = box.map((v) => numberOf(v, 0) * scale);
    return {
      node: {
        text,
        style: base,
        align,
        sizing: 'fixed',
        size: [
          Math.max(1, Math.round((right! - left!) * 100) / 100),
          Math.max(1, Math.round((bottom! - top!) * 100) / 100),
        ],
        fill,
        transform: place(left!, top!),
        ...(spans ? { spans } : {}),
      },
    };
  }
  const left = num(bounds?.Left) * scale;
  const right = num(bounds?.Rght) * scale;
  const lines = text.split('\n').length;
  const lineHeight = base.fontSize * base.lineHeight;
  // 第一行的基线到行框顶上：行高多出来的一半加上大约 0.9 个字号的字身（上伸部分）
  const top = -((lineHeight - base.fontSize) / 2 + base.fontSize * 0.9);
  const pointAlign = align === 'justify' ? 'left' : align;
  const measured = right > left ? right - left : base.fontSize * text.length * 0.6;
  if (pointAlign === 'left') {
    return {
      node: {
        text,
        style: base,
        align: pointAlign,
        sizing: 'auto',
        size: [Math.max(1, Math.round(measured * 100) / 100), Math.round(lineHeight * lines * 100) / 100],
        fill,
        transform: place(right > left ? left : 0, top),
        ...(spans ? { spans } : {}),
      },
    };
  }
  // 居中、靠右的点文字：换成的字体宽窄不一样时，要守住的是中线、右边。做成一个宽一些的固定宽度的框
  // （宽出原来的一半再加一个字号，换了字体也不会折行），按中线或右边摆
  const boxWidth = Math.round((measured * 1.5 + base.fontSize) * 100) / 100;
  const anchor = pointAlign === 'center' ? (left + right) / 2 - boxWidth / 2 : (right > left ? right : 0) - boxWidth;
  return {
    node: {
      text,
      style: base,
      align: pointAlign,
      sizing: 'fixed',
      size: [Math.max(1, boxWidth), Math.round(lineHeight * lines * 100) / 100],
      fill,
      transform: place(anchor, top),
      ...(spans ? { spans } : {}),
    },
  };
}

/** 在 EngineData 里找第一个叫 key 的值（深度优先） */
function findKey(v: EngineValue | undefined, key: string, depth = 0): EngineValue | undefined {
  if (!v || typeof v !== 'object' || depth > 40) return undefined;
  if (!Array.isArray(v) && key in v) return (v as EngineDict)[key];
  for (const item of Array.isArray(v) ? v : Object.values(v)) {
    const found = findKey(item, key, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

function diff(base: TextStyle, baseColor: Color, style: TextStyle, color: Color): Partial<CharacterStyle> | null {
  const out: Partial<CharacterStyle> = {};
  if (style.fontFamily.latin !== base.fontFamily.latin || style.fontFamily.cjk !== base.fontFamily.cjk)
    out.fontFamily = style.fontFamily;
  if (style.fontSize !== base.fontSize) out.fontSize = style.fontSize;
  if (style.fontWeight !== base.fontWeight) out.fontWeight = style.fontWeight;
  if (!!style.italic !== !!base.italic) out.italic = !!style.italic;
  if (!!style.underline !== !!base.underline) out.underline = !!style.underline;
  if (!!style.strikethrough !== !!base.strikethrough) out.strikethrough = !!style.strikethrough;
  if (style.letterSpacing !== base.letterSpacing) out.letterSpacing = style.letterSpacing;
  if (color.r !== baseColor.r || color.g !== baseColor.g || color.b !== baseColor.b || color.a !== baseColor.a)
    out.color = color;
  return Object.keys(out).length > 0 ? out : null;
}
