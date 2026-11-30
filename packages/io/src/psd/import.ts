import { unzlibSync } from 'fflate';
import {
  AssetStore,
  createId,
  createNode,
  keyBetween,
  translation,
  validateDocument,
  type Asset,
  type BlendMode,
  type DocumentData,
  type Fill,
  type NodeId,
  type SceneNode,
  type Stroke,
} from '@shiba/core';
import type { FontChoices, FontLookup } from '../pdf/fonts';
import { encodePng } from '../pdf/png';
import { PsdImportError } from './errors';
import {
  fillLayerOf,
  layerStyleOf,
  shapeStrokeOf,
  shiftSubpaths,
  subpathBounds,
  textLayer,
  vectorMask,
  type LayerStyle,
} from './layers';

/**
 * 打开 PSD（#70）：一个画板，和画布一样大；每个像素图层一张图片（放在图层的范围上），图层组变成编组，
 * 不透明度、混合模式、隐藏、图层蒙版都带上。没有图层的（拼合过的）文件用合并的图像。
 *
 * 格式（Adobe 的 Photoshop 文件格式说明）：文件头（"8BPS"、版本 1 是 PSD、2 是 PSB）、颜色模式数据、图像资源、
 * 图层和蒙版信息（每个图层一条记录：范围、通道、混合模式、不透明度、标志、名字、附加信息；后面是每个通道的像素，
 * 不压缩、PackBits（RLE）或者 ZIP），最后是合并的图像。图层记录从下往上排，图层组用"分隔"记录（lsct）括起来。
 *
 * 认 8 位、16 位（取高字节）的 RGB、灰度、CMYK（粗略换成 RGB）。
 * #198 补上的：文字图层变成能改的文字（TySh 的描述符和 EngineData），纯色、渐变填充图层变成形状（有矢量蒙版的是路径），
 * 像素图层的矢量蒙版变成按形状遮的蒙版组，剪贴蒙版变成按透明度遮的蒙版组，图层样式的投影、内阴影、外发光变成效果，
 * 描边、颜色叠加用在形状和文字上。调整图层跳过，智能对象按它的像素当图片，数目记在报告里。
 * 文件是不可信的输入：尺寸、图层数、通道的长度都要先检查，越界时报错
 */

export interface PsdImportIssues {
  /** 调整图层、图案填充图层（没有导入） */
  adjustments: number;
  /** 读不了的文字图层（按图片导入，字不能改） */
  text: number;
  /** 智能对象（按图片导入） */
  smartObjects: number;
  /** 没法还原的剪贴蒙版（剪贴到图层组上的） */
  clipping: number;
  /** 读不了的图层（不认识的压缩方式） */
  unreadable: number;
  /** 认不了的图层样式（渐变叠加、斜面浮雕、光泽，像素图层的描边、颜色叠加） */
  styles: number;
}

export interface PsdImportOptions {
  /** 文字换用的字体，按无衬线、衬线、等宽分类（同打开 PDF、PPTX）。省略的类别用无衬线那组 */
  fonts?: Partial<FontChoices>;
  /** 宿主看看手里有没有文字图层用的字体（按 PostScript 名找） */
  findFont?: FontLookup;
  /** 字体我们没有时保留原来的名字（从 PostScript 名拆出家族名），显示时由宿主换成替代字体 */
  keepMissingFonts?: boolean;
}

export interface PsdImportReport {
  layers: number;
  width: number;
  height: number;
  issues: PsdImportIssues;
}

export interface PsdImportResult {
  document: DocumentData;
  assets: Asset[];
  report: PsdImportReport;
}

const MAX_SIDE = 30_000;
const MAX_PIXELS = 120_000_000;
const MAX_LAYERS = 4000;

const BLEND: Record<string, BlendMode> = {
  norm: 'normal',
  pass: 'normal',
  diss: 'dissolve',
  dark: 'darken',
  'mul ': 'multiply',
  idiv: 'color-burn',
  lbrn: 'linear-burn',
  dkCl: 'darker-color',
  lite: 'lighten',
  scrn: 'screen',
  'div ': 'color-dodge',
  lddg: 'linear-dodge',
  lgCl: 'lighter-color',
  over: 'overlay',
  sLit: 'soft-light',
  hLit: 'hard-light',
  vLit: 'vivid-light',
  lLit: 'linear-light',
  pLit: 'pin-light',
  hMix: 'hard-mix',
  diff: 'difference',
  smud: 'exclusion',
  fsub: 'subtract',
  fdiv: 'divide',
  'hue ': 'hue',
  'sat ': 'saturation',
  colr: 'color',
  'lum ': 'luminosity',
};

/** 没有像素、只改下面的颜色的图层（调整图层、填充图层）的附加信息键 */
const ADJUSTMENT_KEYS = new Set([
  'levl',
  'curv',
  'brit',
  'hue2',
  'hue ',
  'blnc',
  'vibA',
  'expA',
  'mixr',
  'clrL',
  'nvrt',
  'post',
  'thrs',
  'grdm',
  'selc',
  'phfl',
  'CgEd',
  'blwh',
  'SoCo',
  'GdFl',
  'PtFl',
]);

/** 读二进制的游标：大端，越界时抛 invalid */
class Reader {
  private view: DataView;
  at = 0;
  constructor(readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  private need(n: number): void {
    if (n < 0 || this.at + n > this.bytes.length) throw new PsdImportError('invalid', 'unexpected end');
  }
  u8(): number {
    this.need(1);
    return this.bytes[this.at++]!;
  }
  u16(): number {
    this.need(2);
    const v = this.view.getUint16(this.at);
    this.at += 2;
    return v;
  }
  i16(): number {
    this.need(2);
    const v = this.view.getInt16(this.at);
    this.at += 2;
    return v;
  }
  u32(): number {
    this.need(4);
    const v = this.view.getUint32(this.at);
    this.at += 4;
    return v;
  }
  i32(): number {
    this.need(4);
    const v = this.view.getInt32(this.at);
    this.at += 4;
    return v;
  }
  u64(): number {
    this.need(8);
    const v = Number(this.view.getBigUint64(this.at));
    this.at += 8;
    return v;
  }
  ascii(n: number): string {
    this.need(n);
    const s = String.fromCharCode(...this.bytes.subarray(this.at, this.at + n));
    this.at += n;
    return s;
  }
  take(n: number): Uint8Array {
    this.need(n);
    const out = this.bytes.subarray(this.at, this.at + n);
    this.at += n;
    return out;
  }
  skip(n: number): void {
    this.need(n);
    this.at += n;
  }
}

interface ChannelInfo {
  id: number;
  length: number;
}

interface LayerRecord {
  top: number;
  left: number;
  bottom: number;
  right: number;
  channels: ChannelInfo[];
  blend: string;
  opacity: number;
  clipping: boolean;
  hidden: boolean;
  name: string;
  /** lsct：0 普通，1、2 是组（开、关），3 是组的底边（分隔） */
  section: number;
  keys: Set<string>;
  /** 要细读的附加信息（文字、图层样式、矢量蒙版、填充图层、形状的描边）的原始数据 */
  blocks: Map<string, Uint8Array>;
  mask: { top: number; left: number; bottom: number; right: number; defaultColor: number; disabled: boolean } | null;
  /** 每个通道解出来的像素（8 位），按 id */
  data: Map<number, Uint8Array>;
  unreadable: boolean;
}

/** 要细读的附加信息 */
const BLOCK_KEYS = new Set(['TySh', 'lfx2', 'lmfx', 'vmsk', 'vsms', 'SoCo', 'GdFl', 'vstk']);

export async function importPsd(bytes: Uint8Array, options: PsdImportOptions = {}): Promise<PsdImportResult> {
  const sans = options.fonts?.sans ?? { latin: 'Inter', cjk: 'Noto Sans SC' };
  const fontOptions = {
    fonts: { sans, serif: options.fonts?.serif ?? sans, mono: options.fonts?.mono ?? sans },
    ...(options.findFont ? { findFont: options.findFont } : {}),
    ...(options.keepMissingFonts ? { keepMissingFonts: true } : {}),
  };
  const r = new Reader(bytes);
  if (bytes.length < 26 || r.ascii(4) !== '8BPS') throw new PsdImportError('invalid');
  const version = r.u16();
  if (version !== 1 && version !== 2) throw new PsdImportError('invalid');
  const big = version === 2;
  r.skip(6);
  const channelCount = r.u16();
  const height = r.u32();
  const width = r.u32();
  const depth = r.u16();
  const mode = r.u16();
  if (width < 1 || height < 1 || channelCount < 1 || channelCount > 56) throw new PsdImportError('invalid');
  if (width > MAX_SIDE || height > MAX_SIDE || width * height > MAX_PIXELS) throw new PsdImportError('tooLarge');
  if (depth !== 8 && depth !== 16) throw new PsdImportError('unsupported', `depth ${depth}`);
  // 1 灰度、3 RGB、4 CMYK
  if (mode !== 1 && mode !== 3 && mode !== 4) throw new PsdImportError('unsupported', `mode ${mode}`);
  const bytesPerSample = depth / 8;

  r.skip(r.u32()); // 颜色模式数据
  r.skip(r.u32()); // 图像资源
  const layerSectionLength = big ? r.u64() : r.u32();
  const layerSectionEnd = r.at + layerSectionLength;
  const issues: PsdImportIssues = { adjustments: 0, text: 0, smartObjects: 0, clipping: 0, unreadable: 0, styles: 0 };
  let records: LayerRecord[] = [];
  if (layerSectionLength > 0) {
    records = readLayers(r, big, bytesPerSample, issues);
    r.at = layerSectionEnd;
  }

  const assets = new AssetStore();
  const nodes: Record<NodeId, SceneNode> = {};
  const root = createNode('page', { parent: null, index: 'a0', seq: 1 });
  nodes[root.id] = root;
  const board = createNode('artboard', {
    parent: root.id,
    index: 'a0',
    seq: 1,
    size: [width, height],
    fill: null,
    deck: null,
  });
  nodes[board.id] = board;
  const seq: Record<string, number> = {};
  const next = (type: string): number => (seq[type] = (seq[type] ?? 0) + 1);
  let count = 0;

  /** 一个图层的像素 → RGBA；空的、读不了的返回 null */
  const pixels = (layer: LayerRecord): Uint8Array | null => {
    const w = layer.right - layer.left;
    const h = layer.bottom - layer.top;
    if (w <= 0 || h <= 0 || layer.unreadable) return null;
    const out = toRgba(layer.data, w, h, mode);
    if (!out) return null;
    applyMask(out, layer, w, h);
    return out;
  };

  const imageNode = async (
    layer: LayerRecord,
    parent: NodeId,
    index: string,
    given?: Uint8Array,
  ): Promise<SceneNode | null> => {
    const rgba = given ?? pixels(layer);
    if (!rgba) return null;
    const w = layer.right - layer.left;
    const h = layer.bottom - layer.top;
    const png = encodePng(w, h, rgba, 4);
    const meta = await assets.add(png, {
      mime: 'image/png',
      width: w,
      height: h,
      name: `${layer.name || 'layer'}.png`,
    });
    count++;
    return createNode('rect', {
      parent,
      index,
      seq: next('rect'),
      ...(layer.name ? { name: layer.name.slice(0, 80) } : {}),
      transform: translation(layer.left, layer.top),
      size: [w, h],
      cornerRadius: 0,
      fill: { type: 'image', assetId: meta.id, fit: 'stretch' },
      stroke: null,
      opacity: layer.opacity / 255,
      blendMode: BLEND[layer.blend] ?? 'normal',
      visible: !layer.hidden,
    });
  };

  /** 名字、不透明度、混合模式、隐藏：每种图层都带 */
  const common = (layer: LayerRecord) => ({
    ...(layer.name ? { name: layer.name.slice(0, 80) } : {}),
    opacity: layer.opacity / 255,
    blendMode: BLEND[layer.blend] ?? ('normal' as BlendMode),
    visible: !layer.hidden,
  });

  /**
   * 图层样式用到节点上：投影、内阴影、外发光是效果；描边、颜色叠加、渐变叠加只能用在形状和文字上（文字没有描边，
   * 渐变叠加在文字上是渐变文字），用不上的记一笔。颜色叠加在渐变叠加上面：两个都有时颜色叠加赢
   */
  const styled = (node: SceneNode, style: LayerStyle | null): SceneNode => {
    if (!style) return node;
    issues.styles += style.unsupported;
    let out = node;
    if (style.effects.length > 0) out = { ...out, effects: style.effects.slice(0, 16) } as SceneNode;
    const vector = out.type === 'path' || (out.type === 'rect' && out.fill?.type !== 'image');
    if (style.gradientOverlay && !style.overlay) {
      if (vector) out = { ...out, fill: style.gradientOverlay } as SceneNode;
      else if (out.type === 'text') out = { ...out, fillGradient: style.gradientOverlay } as SceneNode;
      else issues.styles++;
    }
    if (style.overlay) {
      if (vector) out = { ...out, fill: { type: 'solid', color: style.overlay } } as SceneNode;
      else if (out.type === 'text') out = { ...out, fill: { type: 'solid', color: style.overlay } } as SceneNode;
      else issues.styles++;
    }
    if (style.stroke) {
      if (vector) out = { ...out, stroke: style.stroke } as SceneNode;
      else issues.styles++;
    }
    return out;
  };

  /** 矢量蒙版（停用的、读不了的是 null） */
  const vectorOf = (layer: LayerRecord) => {
    const bytes = layer.blocks.get('vmsk') ?? layer.blocks.get('vsms');
    if (!bytes) return null;
    try {
      return vectorMask(bytes, width, height);
    } catch {
      return null;
    }
  };

  /**
   * 矢量蒙版的形状：反相的（遮住路径里面、留下外面）加一个整张画布的矩形，按奇偶规则填，路径里面就成了洞
   */
  const maskShape = (vector: NonNullable<ReturnType<typeof vectorOf>>) => {
    if (!vector.invert) return { subpaths: vector.subpaths, fillRule: 'nonzero' as const };
    const corner = (x: number, y: number) => ({ x, y, inX: x, inY: y, outX: x, outY: y });
    const canvas = {
      closed: true,
      anchors: [corner(0, 0), corner(width, 0), corner(width, height), corner(0, height)],
    };
    return { subpaths: [canvas, ...vector.subpaths], fillRule: 'evenodd' as const };
  };

  const pathNode = (
    subpaths: Parameters<typeof shiftSubpaths>[0],
    fill: Fill | null,
    stroke: Stroke | null,
    layer: LayerRecord | null,
    fillRule: 'nonzero' | 'evenodd' = 'nonzero',
  ): SceneNode => {
    const b = subpathBounds(subpaths);
    return createNode('path', {
      parent: '',
      index: '',
      seq: next('path'),
      ...(layer ? common(layer) : {}),
      transform: translation(b.x, b.y),
      size: [Math.max(1, b.w), Math.max(1, b.h)],
      subpaths: shiftSubpaths(subpaths, -b.x, -b.y),
      fillRule,
      fill,
      stroke,
    });
  };

  /**
   * 填充图层（纯色、渐变）：有矢量蒙版的是形状图层，变成路径（描边、要不要填充按 vstk）；没有的铺满整个画布。
   * 纯色填充带着像素蒙版（没有矢量蒙版）时，按蒙版画成一张图
   */
  const fillNode = async (layer: LayerRecord, fill: Fill): Promise<SceneNode | null> => {
    const vector = vectorOf(layer);
    const shapeStroke = shapeStrokeOf(layer.blocks.get('vstk'));
    const paint = shapeStroke && !shapeStroke.fill ? null : fill;
    const stroke = shapeStroke?.stroke ?? null;
    if (vector) {
      count++;
      const { subpaths, fillRule } = maskShape(vector);
      return pathNode(subpaths, paint, stroke, layer, fillRule);
    }
    const mask = layer.mask;
    const plane = layer.data.get(-2) ?? layer.data.get(-3);
    if (mask && !mask.disabled && plane && mask.defaultColor === 0 && fill.type === 'solid') {
      const w = mask.right - mask.left;
      const h = mask.bottom - mask.top;
      if (w > 0 && h > 0) {
        const rgba = new Uint8Array(w * h * 4);
        const c = fill.color;
        for (let i = 0; i < w * h; i++) {
          rgba[i * 4] = Math.round(c.r * 255);
          rgba[i * 4 + 1] = Math.round(c.g * 255);
          rgba[i * 4 + 2] = Math.round(c.b * 255);
          rgba[i * 4 + 3] = Math.round(plane[i]! * c.a);
        }
        return imageNode(
          { ...layer, top: mask.top, left: mask.left, bottom: mask.bottom, right: mask.right, mask: null },
          '',
          '',
          rgba,
        );
      }
    }
    count++;
    return createNode('rect', {
      parent: '',
      index: '',
      seq: next('rect'),
      ...common(layer),
      size: [width, height],
      cornerRadius: 0,
      fill: paint,
      stroke,
    });
  };

  /** 文字图层 → 能改的文字；读不了时 null（调用方按图片导入） */
  const textNode = (layer: LayerRecord): SceneNode | null => {
    const bytes = layer.blocks.get('TySh');
    if (!bytes) return null;
    try {
      const { node } = textLayer(bytes, fontOptions);
      count++;
      return createNode('text', { parent: '', index: '', seq: next('text'), ...common(layer), ...node });
    } catch {
      return null;
    }
  };

  /** 一层里的东西（从下往上）：节点，和剪贴到它上面的节点 */
  interface Entry {
    node: SceneNode;
    clipped: SceneNode[];
  }

  /**
   * 剪贴蒙版：底下的图层照常画；剪贴到它上面的图层放进一个按透明度遮的蒙版组，蒙版是底下那个图层的一份拷贝
   * （图片的拷贝用同一个资源文件）。底下图层的不透明度、混合模式、隐藏放在外面那个编组上（剪贴组整体跟着它）
   */
  const materialize = (entries: Entry[]): SceneNode[] =>
    entries.map(({ node, clipped }) => {
      if (clipped.length === 0) return node;
      const wrapper = createNode('group', {
        parent: '',
        index: '',
        seq: next('group'),
        ...(node.name ? { name: node.name } : {}),
        opacity: node.opacity,
        blendMode: node.blendMode,
        visible: node.visible,
      });
      const base = { ...node, opacity: 1, blendMode: 'normal', visible: true } as SceneNode;
      const copy = { ...base, id: createId(), lineageId: createId() } as SceneNode & {
        effects?: unknown;
        name?: string;
      };
      delete copy.effects;
      delete copy.name;
      const masked = createNode('group', { parent: '', index: '', seq: next('group'), mask: 'alpha' });
      let index: string | null = null;
      for (const child of [...clipped, copy]) {
        index = keyBetween(index, null);
        nodes[child.id] = { ...child, parent: masked.id, index } as SceneNode;
      }
      nodes[base.id] = { ...base, parent: wrapper.id, index: 'a0' } as SceneNode;
      nodes[masked.id] = { ...masked, parent: wrapper.id, index: 'a1' };
      return wrapper;
    });

  const push = (level: Entry[], node: SceneNode, clipping: boolean): void => {
    const base = level[level.length - 1];
    if (clipping && base && base.node.type !== 'group') base.clipped.push(node);
    else {
      if (clipping) issues.clipping++;
      level.push({ node, clipped: [] });
    }
  };

  if (records.length > 0) {
    // 从下往上：碰到组的底边（3）开一层，碰到组本身（1、2）收起来变成编组
    const stack: Entry[][] = [[]];
    for (const layer of records) {
      if (layer.section === 3) {
        stack.push([]);
        continue;
      }
      if (layer.section === 1 || layer.section === 2) {
        const inner = materialize(stack.length > 1 ? stack.pop()! : []);
        const group = createNode('group', {
          parent: null,
          index: '',
          seq: next('group'),
          ...(layer.name ? { name: layer.name.slice(0, 80) } : {}),
          opacity: layer.opacity / 255,
          blendMode: layer.blend === 'pass' ? 'normal' : (BLEND[layer.blend] ?? 'normal'),
          visible: !layer.hidden,
        });
        let index: string | null = null;
        for (const node of inner) {
          index = keyBetween(index, null);
          nodes[node.id] = { ...node, parent: group.id, index } as SceneNode;
        }
        if (inner.length > 0) push(stack[stack.length - 1]!, styled(group, layerStyleOf(layer.blocks)), layer.clipping);
        continue;
      }
      const style = layerStyleOf(layer.blocks);
      const fill = fillLayerOf(layer.blocks);
      if (fill) {
        const node = await fillNode(layer, fill);
        if (node) push(stack[stack.length - 1]!, styled(node, style), layer.clipping);
        continue;
      }
      if ([...layer.keys].some((k) => ADJUSTMENT_KEYS.has(k))) {
        issues.adjustments++;
        continue;
      }
      if (layer.keys.has('TySh') || layer.keys.has('tySh')) {
        const text = textNode(layer);
        if (text) {
          push(stack[stack.length - 1]!, styled(text, style), layer.clipping);
          continue;
        }
        issues.text++;
      }
      if (layer.keys.has('SoLd') || layer.keys.has('PlLd') || layer.keys.has('SoLE')) issues.smartObjects++;
      let node = await imageNode(layer, '', '');
      if (!node) continue;
      // 像素图层的矢量蒙版：按形状遮的蒙版组（图片在下，蒙版的路径在上），名字、不透明度这些放在组上
      const vector = vectorOf(layer);
      if (vector) {
        const masked = createNode('group', {
          parent: '',
          index: '',
          seq: next('group'),
          mask: 'shape',
          ...common(layer),
        });
        const image = { ...node, opacity: 1, blendMode: 'normal', visible: true } as SceneNode & { name?: string };
        delete image.name;
        const { subpaths, fillRule } = maskShape(vector);
        const shape = pathNode(subpaths, { type: 'solid', color: { r: 1, g: 1, b: 1, a: 1 } }, null, null, fillRule);
        nodes[image.id] = { ...image, parent: masked.id, index: 'a0' } as SceneNode;
        nodes[shape.id] = { ...shape, parent: masked.id, index: 'a1' } as SceneNode;
        node = masked;
      }
      push(stack[stack.length - 1]!, styled(node, style), layer.clipping);
    }
    // 没收起来的组（文件不完整）：里面的东西放到外面
    while (stack.length > 1) {
      const inner = stack.pop()!;
      stack[stack.length - 1]!.push(...inner);
    }
    let index: string | null = null;
    for (const node of materialize(stack[0]!)) {
      index = keyBetween(index, null);
      nodes[node.id] = { ...node, parent: board.id, index } as SceneNode;
    }
  }

  // 没有图层（拼合过的文件）：用合并的图像
  if (count === 0) {
    const merged = readMerged(r, width, height, channelCount, bytesPerSample, big);
    if (merged) {
      // 只要颜色通道：拼合过的文件里多出来的通道是存下来的选区，不是透明度
      const colors = mode === 3 ? 3 : mode === 1 ? 1 : 4;
      const data = new Map<number, Uint8Array>();
      merged.slice(0, colors).forEach((plane, i) => data.set(i, plane));
      const layer: LayerRecord = {
        top: 0,
        left: 0,
        bottom: height,
        right: width,
        channels: [],
        blend: 'norm',
        opacity: 255,
        clipping: false,
        hidden: false,
        name: '',
        section: 0,
        keys: new Set(),
        blocks: new Map(),
        mask: null,
        data,
        unreadable: false,
      };
      const node = await imageNode(layer, board.id, 'a0');
      if (node) nodes[node.id] = node;
    }
  }

  const document = { version: 1, rootId: root.id, nodes } as DocumentData;
  let valid: DocumentData;
  try {
    valid = validateDocument(JSON.parse(JSON.stringify(document)));
  } catch (error) {
    throw new PsdImportError('invalid', String(error));
  }
  return { document: valid, assets: assets.all(), report: { layers: count, width, height, issues } };
}

/** 图层信息：每个图层的记录，然后每个通道的像素 */
function readLayers(r: Reader, big: boolean, bytesPerSample: number, issues: PsdImportIssues): LayerRecord[] {
  const infoLength = big ? r.u64() : r.u32();
  if (infoLength === 0) return [];
  const infoEnd = r.at + infoLength;
  const count = Math.abs(r.i16());
  if (count > MAX_LAYERS) throw new PsdImportError('tooLarge', 'too many layers');
  const layers: LayerRecord[] = [];
  for (let i = 0; i < count; i++) {
    const top = r.i32();
    const left = r.i32();
    const bottom = r.i32();
    const right = r.i32();
    const w = right - left;
    const h = bottom - top;
    if (w < 0 || h < 0 || w > MAX_SIDE || h > MAX_SIDE) throw new PsdImportError('invalid', 'layer bounds');
    const channelCount = r.u16();
    if (channelCount > 56) throw new PsdImportError('invalid', 'channels');
    const channels: ChannelInfo[] = [];
    for (let c = 0; c < channelCount; c++) channels.push({ id: r.i16(), length: big ? r.u64() : r.u32() });
    const signature = r.ascii(4);
    if (signature !== '8BIM' && signature !== '8B64') throw new PsdImportError('invalid', 'blend signature');
    const blend = r.ascii(4);
    const opacity = r.u8();
    const clipping = r.u8() === 1;
    const flags = r.u8();
    r.skip(1);
    const extraLength = r.u32();
    const extraEnd = r.at + extraLength;
    // 图层蒙版
    let mask: LayerRecord['mask'] = null;
    const maskLength = r.u32();
    if (maskLength >= 18) {
      const mTop = r.i32();
      const mLeft = r.i32();
      const mBottom = r.i32();
      const mRight = r.i32();
      const defaultColor = r.u8();
      const maskFlags = r.u8();
      mask = { top: mTop, left: mLeft, bottom: mBottom, right: mRight, defaultColor, disabled: (maskFlags & 2) !== 0 };
      r.skip(maskLength - 18);
    } else r.skip(maskLength);
    r.skip(r.u32()); // 混合范围
    // 名字：Pascal 字符串，连长度字节补到 4 的倍数
    const nameLength = r.u8();
    let name = decodeLatin1(r.take(nameLength));
    r.skip((4 - ((nameLength + 1) % 4)) % 4);
    let section = 0;
    const keys = new Set<string>();
    const blocks = new Map<string, Uint8Array>();
    while (r.at + 12 <= extraEnd) {
      const sig = r.ascii(4);
      if (sig !== '8BIM' && sig !== '8B64') break;
      const key = r.ascii(4);
      const wide =
        big &&
        [
          'LMsk',
          'Lr16',
          'Lr32',
          'Layr',
          'Mt16',
          'Mt32',
          'Mtrn',
          'Alph',
          'FMsk',
          'lnk2',
          'FEid',
          'FXid',
          'PxSD',
        ].includes(key);
      const length = wide ? r.u64() : r.u32();
      const start = r.at;
      keys.add(key);
      if (BLOCK_KEYS.has(key) && start + length <= extraEnd) blocks.set(key, r.bytes.subarray(start, start + length));
      if (key === 'luni' && length >= 4) {
        const chars = r.u32();
        if (chars * 2 + 4 <= length) {
          let unicode = '';
          for (let k = 0; k < chars; k++) unicode += String.fromCharCode(r.u16());
          name = unicode.replace(/\0+$/, '');
        }
      } else if ((key === 'lsct' || key === 'lsdk') && length >= 4) {
        section = r.u32();
      }
      r.at = start + length;
      if (r.at > extraEnd) break;
    }
    r.at = extraEnd;
    layers.push({
      top,
      left,
      bottom,
      right,
      channels,
      blend,
      opacity,
      clipping,
      hidden: (flags & 2) !== 0,
      name,
      section,
      keys,
      blocks,
      mask,
      data: new Map(),
      unreadable: false,
    });
  }
  // 每个图层每个通道的像素
  for (const layer of layers) {
    for (const channel of layer.channels) {
      const end = r.at + channel.length;
      if (end > r.bytes.length) throw new PsdImportError('invalid', 'channel data');
      const isMask = channel.id === -2 || channel.id === -3;
      const w = isMask && layer.mask ? layer.mask.right - layer.mask.left : layer.right - layer.left;
      const h = isMask && layer.mask ? layer.mask.bottom - layer.mask.top : layer.bottom - layer.top;
      if (channel.length >= 2 && w > 0 && h > 0) {
        const compression = r.u16();
        const raw = r.take(channel.length - 2);
        const plane = decodeChannel(raw, compression, w, h, bytesPerSample, big);
        if (plane) layer.data.set(channel.id, plane);
        else if (!isMask && channel.id >= -1) {
          layer.unreadable = true;
          issues.unreadable++;
        }
      }
      r.at = end;
    }
  }
  r.at = infoEnd;
  return layers;
}

/** 一个通道的像素（8 位）：0 不压缩、1 PackBits、2 ZIP、3 ZIP 加差分 */
function decodeChannel(
  raw: Uint8Array,
  compression: number,
  w: number,
  h: number,
  bytesPerSample: number,
  big: boolean,
): Uint8Array | null {
  const rowBytes = w * bytesPerSample;
  let samples: Uint8Array;
  if (compression === 0) {
    if (raw.length < rowBytes * h) return null;
    samples = raw.subarray(0, rowBytes * h);
  } else if (compression === 1) {
    const countSize = big ? 4 : 2;
    if (raw.length < h * countSize) return null;
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    samples = new Uint8Array(rowBytes * h);
    let at = h * countSize;
    for (let y = 0; y < h; y++) {
      const length = countSize === 4 ? view.getUint32(y * 4) : view.getUint16(y * 2);
      if (at + length > raw.length) return null;
      unpackBits(raw.subarray(at, at + length), samples, y * rowBytes, rowBytes);
      at += length;
    }
  } else if (compression === 2 || compression === 3) {
    try {
      samples = unzlibSync(raw);
    } catch {
      return null;
    }
    if (samples.length < rowBytes * h) return null;
    if (compression === 3) {
      // 差分：每一行里每个样本加上前一个（16 位时按两个字节的数加）
      samples = samples.slice();
      for (let y = 0; y < h; y++) {
        const row = y * rowBytes;
        if (bytesPerSample === 1) {
          for (let x = 1; x < w; x++) samples[row + x] = (samples[row + x]! + samples[row + x - 1]!) & 0xff;
        } else {
          let previous = (samples[row]! << 8) | samples[row + 1]!;
          for (let x = 1; x < w; x++) {
            const at = row + x * 2;
            const value = (((samples[at]! << 8) | samples[at + 1]!) + previous) & 0xffff;
            samples[at] = value >> 8;
            samples[at + 1] = value & 0xff;
            previous = value;
          }
        }
      }
    }
  } else return null;
  if (bytesPerSample === 1) return samples.subarray(0, w * h);
  // 16 位：取高字节
  const out = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) out[i] = samples[i * 2]!;
  return out;
}

/** PackBits：n 在 0..127 时照抄后面 n+1 个字节，-127..-1 时下一个字节重复 1-n 次 */
function unpackBits(input: Uint8Array, out: Uint8Array, offset: number, length: number): void {
  let i = 0;
  let o = offset;
  const end = offset + length;
  while (i < input.length && o < end) {
    const n = (input[i++]! << 24) >> 24;
    if (n >= 0) {
      const count = Math.min(n + 1, end - o, input.length - i);
      out.set(input.subarray(i, i + count), o);
      i += n + 1;
      o += count;
    } else if (n !== -128) {
      const count = Math.min(1 - n, end - o);
      out.fill(input[i++] ?? 0, o, o + count);
      o += count;
    }
  }
}

/** 合并的图像：所有通道一起压缩，RLE 时先是所有通道所有行的长度 */
function readMerged(
  r: Reader,
  width: number,
  height: number,
  channels: number,
  bytesPerSample: number,
  big: boolean,
): Uint8Array[] | null {
  if (r.at + 2 > r.bytes.length) return null;
  const compression = r.u16();
  const rowBytes = width * bytesPerSample;
  const planes: Uint8Array[] = [];
  if (compression === 0) {
    for (let c = 0; c < channels; c++) {
      if (r.at + rowBytes * height > r.bytes.length) return null;
      const plane = decodeChannel(r.take(rowBytes * height), 0, width, height, bytesPerSample, big);
      if (!plane) return null;
      planes.push(plane);
    }
    return planes;
  }
  if (compression !== 1) return null;
  const countSize = big ? 4 : 2;
  const lengths: number[] = [];
  for (let i = 0; i < channels * height; i++) lengths.push(countSize === 4 ? r.u32() : r.u16());
  for (let c = 0; c < channels; c++) {
    const samples = new Uint8Array(rowBytes * height);
    for (let y = 0; y < height; y++) {
      const length = lengths[c * height + y]!;
      if (r.at + length > r.bytes.length) return null;
      unpackBits(r.take(length), samples, y * rowBytes, rowBytes);
    }
    planes.push(bytesPerSample === 1 ? samples : decodeChannel(samples, 0, width, height, 2, big)!);
  }
  return planes;
}

/** 通道 → RGBA：RGB 是 0、1、2，灰度是 0，CMYK 是 0–3（存的是反过来的：255 是没有墨）；-1 是透明度 */
function toRgba(data: Map<number, Uint8Array>, w: number, h: number, mode: number): Uint8Array | null {
  const n = w * h;
  const out = new Uint8Array(n * 4);
  const alpha = data.get(-1);
  if (mode === 3) {
    const [r, g, b] = [data.get(0), data.get(1), data.get(2)];
    if (!r || !g || !b) return null;
    for (let i = 0; i < n; i++) {
      out[i * 4] = r[i]!;
      out[i * 4 + 1] = g[i]!;
      out[i * 4 + 2] = b[i]!;
      out[i * 4 + 3] = alpha ? alpha[i]! : 255;
    }
  } else if (mode === 1) {
    const gray = data.get(0);
    if (!gray) return null;
    for (let i = 0; i < n; i++) {
      out[i * 4] = out[i * 4 + 1] = out[i * 4 + 2] = gray[i]!;
      out[i * 4 + 3] = alpha ? alpha[i]! : 255;
    }
  } else {
    const [c, m, y, k] = [data.get(0), data.get(1), data.get(2), data.get(3)];
    if (!c || !m || !y || !k) return null;
    for (let i = 0; i < n; i++) {
      const kk = k[i]! / 255;
      out[i * 4] = Math.round(c[i]! * kk);
      out[i * 4 + 1] = Math.round(m[i]! * kk);
      out[i * 4 + 2] = Math.round(y[i]! * kk);
      out[i * 4 + 3] = alpha ? alpha[i]! : 255;
    }
  }
  return out;
}

/** 图层蒙版：按蒙版（在它自己的范围里，范围外是默认颜色）乘到透明度上 */
function applyMask(rgba: Uint8Array, layer: LayerRecord, w: number, h: number): void {
  const mask = layer.mask;
  const plane = layer.data.get(-2) ?? layer.data.get(-3);
  if (!mask || mask.disabled || !plane) return;
  const mw = mask.right - mask.left;
  for (let y = 0; y < h; y++) {
    const my = layer.top + y - mask.top;
    for (let x = 0; x < w; x++) {
      const mx = layer.left + x - mask.left;
      const value =
        my >= 0 && my < mask.bottom - mask.top && mx >= 0 && mx < mw ? plane[my * mw + mx]! : mask.defaultColor;
      const at = (y * w + x) * 4 + 3;
      rgba[at] = Math.round((rgba[at]! * value) / 255);
    }
  }
}

function decodeLatin1(bytes: Uint8Array): string {
  return String.fromCharCode(...bytes);
}
