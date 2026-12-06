import {
  IDENTITY,
  activeEffects,
  applyToPoint,
  documentFontAsset,
  hasShapeStyle,
  invert,
  maskParts,
  multiply,
  paragraphStyles,
  scaling,
  strokeAlignOf,
  styleRuns,
  toSubpaths,
  worldTransform,
  type ArtboardNode,
  type BlendMode,
  type GradientFill,
  type Matrix,
  type NodeId,
  type SceneNode,
  type Subpath,
  type TextNode,
} from '@shiba/core';
import {
  MAX_PSD_SIDE,
  PSD_BLEND_KEYS,
  gdflBlock,
  isCjkFamily,
  lfx2Block,
  postscriptName,
  socoBlock,
  tyshBlock,
  vmskBlock,
  vstkBlock,
  writePsd,
  type PsdLayerInput,
  type PsdLayerMaskInput,
  type PsdTextParagraph,
  type PsdTextRun,
} from '@shiba/io';
import { transformed } from './nodes';
import { toPathData } from './path-data';
import type { PdfExportContext } from './pdf';
import { toSkMatrix } from './skia';

/**
 * 把画板导出成可编辑的分层 PSD：
 * - 合并图像和每个图层的 RGBA 像素由 CanvasKit 精确渲染；
 * - 隐藏图层也渲染像素（带上隐藏标志），在 Photoshop 里打开眼睛即刻可见；
 * - 图层自身的不透明度、27 种混合模式、投影/内阴影（lfx2）不重复烤进图层像素，改由 PSD 原生记录；
 * - 矢量形状带 SoCo/GdFl + vmsk + vstk；普通横排文字带原生 TySh + EngineData + Warp；蒙版组带矢量或像素蒙版。
 */

export interface PsdExportOptions {
  /** 导出倍率（1 或 2），默认 1 */
  scale?: number;
  /** 可选嵌入原始 .shiba 文档字节，再次在 ShibaDesign 打开时可无损继续编辑 */
  shibaSource?: Uint8Array;
}

export interface PsdExportContext extends PdfExportContext {
  renderArtboardRgba?(artboardId: NodeId, scale: number): { width: number; height: number; rgba: Uint8Array } | null;
  renderLayerRgba?(
    nodeId: NodeId,
    artboardId: NodeId,
    scale: number,
    options?: {
      skipShadowEffects?: boolean;
      ignoreOwnStyle?: boolean;
      forceVisible?: boolean;
      shellOnly?: boolean;
    },
  ): { left: number; top: number; width: number; height: number; rgba: Uint8Array } | null;
}

export async function exportPsd(
  context: PsdExportContext,
  artboardId: NodeId,
  options: PsdExportOptions = {},
): Promise<Uint8Array> {
  const board = context.store.get(artboardId);
  if (!board || board.type !== 'artboard') throw new Error('只能将画板导出为 PSD');
  const rawScale = options.scale ?? 1;
  const maxDim = Math.max(board.size[0], board.size[1], 1);
  const scale = Math.min(rawScale, MAX_PSD_SIDE / maxDim);

  const merged = context.renderArtboardRgba?.(artboardId, scale);
  const canvasW = merged?.width ?? Math.max(1, Math.min(MAX_PSD_SIDE, Math.round(board.size[0] * scale)));
  const canvasH = merged?.height ?? Math.max(1, Math.min(MAX_PSD_SIDE, Math.round(board.size[1] * scale)));
  const mergedRgba = merged?.rgba ?? new Uint8Array(canvasW * canvasH * 4);

  const exporter = new PsdSceneExporter(context, board, scale, canvasW, canvasH);
  const layers = exporter.collect();

  return writePsd({
    width: canvasW,
    height: canvasH,
    mergedRgba,
    layers,
    ...(options.shibaSource ? { shibaSource: options.shibaSource } : {}),
  });
}

class PsdSceneExporter {
  private readonly invBoardWorld: Matrix;
  private readonly boardToCanvas: Matrix;

  constructor(
    private readonly c: PsdExportContext,
    private readonly board: ArtboardNode,
    private readonly scale: number,
    private readonly canvasW: number,
    private readonly canvasH: number,
  ) {
    this.invBoardWorld = invert(worldTransform(c.store, board.id)) ?? IDENTITY;
    this.boardToCanvas = scaling(scale, scale);
  }

  collect(): PsdLayerInput[] {
    const layers: PsdLayerInput[] = [];
    if (this.board.fill) {
      const bg = this.buildArtboardBackground();
      if (bg) layers.push(bg);
    }
    for (const child of this.c.store.children(this.board.id)) {
      this.appendNode(child, layers);
    }
    return layers;
  }

  private buildArtboardBackground(): PsdLayerInput | null {
    const fill = this.board.fill;
    if (!fill) return null;
    const w = this.canvasW;
    const h = this.canvasH;
    const rectSubpath: Subpath[] = [
      {
        closed: true,
        anchors: [
          { x: 0, y: 0, inX: 0, inY: 0, outX: 0, outY: 0 },
          { x: w, y: 0, inX: w, inY: 0, outX: w, outY: 0 },
          { x: w, y: h, inX: w, inY: h, outX: w, outY: h },
          { x: 0, y: h, inX: 0, inY: h, outX: 0, outY: h },
        ],
      },
    ];
    const blocks: [string, Uint8Array][] = [];
    let rgba: Uint8Array | undefined;
    if (fill.type === 'solid') {
      blocks.push(
        ['SoCo', socoBlock(fill.color)],
        ['vmsk', vmskBlock(rectSubpath, w, h)],
        ['vstk', vstkBlock(null, true)],
      );
      rgba = solidRgba(w, h, fill.color);
    } else if (fill.type === 'gradient') {
      if (fill.kind === 'linear' || fill.kind === 'radial') {
        blocks.push(
          ['GdFl', gdflBlock(fill, w, h)],
          ['vmsk', vmskBlock(rectSubpath, w, h)],
          ['vstk', vstkBlock(null, true)],
        );
      }
      const rendered = this.c.renderLayerRgba?.(this.board.id, this.board.id, this.scale, {
        shellOnly: true,
        forceVisible: true,
        ignoreOwnStyle: true,
      });
      rgba = rendered?.rgba;
    }
    return {
      name: this.board.name || 'Background',
      top: 0,
      left: 0,
      bottom: rgba ? h : 0,
      right: rgba ? w : 0,
      ...(rgba ? { rgba } : {}),
      blendMode: 'normal',
      opacity: 1,
      ...(blocks.length > 0 ? { blocks } : {}),
    };
  }

  private appendNode(node: SceneNode, out: PsdLayerInput[]): void {
    if (node.type === 'group') {
      this.appendGroup(node, out);
      return;
    }
    if (node.type === 'frame') {
      this.appendFrame(node, out);
      return;
    }
    const layer = this.buildLeafLayer(node);
    if (layer) out.push(layer);
  }

  private appendGroup(node: SceneNode, out: PsdLayerInput[]): void {
    const { mask, contents } = maskParts(this.c.store, node);
    const children = mask ? contents : this.c.store.children(node.id);
    if (children.length === 0) return;

    out.push({
      name: '</Layer group>',
      top: 0,
      left: 0,
      bottom: 0,
      right: 0,
      blendMode: 'normal',
      opacity: 1,
      section: 3,
    });

    for (const child of children) {
      this.appendNode(child, out);
    }

    const effects = activeEffects(node);
    const blocks: [string, Uint8Array][] = [];
    const lfx = lfx2Block(effects, this.scale);
    if (lfx) blocks.push(['lfx2', lfx]);

    let rasterMask: PsdLayerMaskInput | undefined;
    if (mask?.visible) {
      if (node.type === 'group' && node.mask === 'shape') {
        const subpaths = this.subpathsInCanvas(mask);
        if (subpaths.length > 0) blocks.push(['vmsk', vmskBlock(subpaths, this.canvasW, this.canvasH)]);
      } else {
        rasterMask = this.rasterMaskFromNode(mask, node.type === 'group' && node.mask === 'luminance');
      }
    }

    const hasOwnModifiers = node.opacity < 0.9999 || node.blendMode !== 'normal' || effects.length > 0;
    out.push({
      name: node.name || 'Group',
      top: 0,
      left: 0,
      bottom: 0,
      right: 0,
      blendMode: hasOwnModifiers ? node.blendMode : 'pass',
      opacity: node.opacity,
      hidden: !node.visible,
      section: 1,
      ...(rasterMask ? { mask: rasterMask } : {}),
      ...(blocks.length > 0 ? { blocks } : {}),
    });
  }

  private appendFrame(node: SceneNode, out: PsdLayerInput[]): void {
    if (node.type !== 'frame') return;
    const children = this.c.store.children(node.id);
    out.push({
      name: '</Layer group>',
      top: 0,
      left: 0,
      bottom: 0,
      right: 0,
      blendMode: 'normal',
      opacity: 1,
      section: 3,
    });

    if (node.fill || node.stroke) {
      const shell = this.buildFrameShellLayer(node);
      if (shell) out.push(shell);
    }
    for (const child of children) {
      this.appendNode(child, out);
    }

    const effects = activeEffects(node);
    const blocks: [string, Uint8Array][] = [];
    const lfx = lfx2Block(effects, this.scale);
    if (lfx) blocks.push(['lfx2', lfx]);
    if (node.clip) {
      const subpaths = this.subpathsInCanvas(node);
      if (subpaths.length > 0) blocks.push(['vmsk', vmskBlock(subpaths, this.canvasW, this.canvasH)]);
    }

    const hasOwnModifiers = node.opacity < 0.9999 || node.blendMode !== 'normal' || effects.length > 0;
    out.push({
      name: node.name || 'Frame',
      top: 0,
      left: 0,
      bottom: 0,
      right: 0,
      blendMode: hasOwnModifiers ? node.blendMode : 'pass',
      opacity: node.opacity,
      hidden: !node.visible,
      section: 1,
      ...(blocks.length > 0 ? { blocks } : {}),
    });
  }

  private buildFrameShellLayer(node: SceneNode & { type: 'frame' }): PsdLayerInput | null {
    const rendered = this.c.renderLayerRgba?.(node.id, this.board.id, this.scale, {
      shellOnly: true,
      skipShadowEffects: true,
      ignoreOwnStyle: true,
      forceVisible: true,
    });
    const blocks = this.vectorShapeBlocks(node, []);
    if (!rendered && blocks.length === 0) return null;
    return {
      name: `${node.name || 'Frame'} Background`,
      top: rendered?.top ?? 0,
      left: rendered?.left ?? 0,
      bottom: rendered ? rendered.top + rendered.height : 0,
      right: rendered ? rendered.left + rendered.width : 0,
      ...(rendered ? { rgba: rendered.rgba } : {}),
      blendMode: 'normal',
      opacity: 1,
      ...(blocks.length > 0 ? { blocks } : {}),
    };
  }

  private buildLeafLayer(node: SceneNode): PsdLayerInput | null {
    const effects = activeEffects(node);
    const hasBlur = effects.some((e) => e.type === 'layerBlur' || e.type === 'backgroundBlur');
    const blocks: [string, Uint8Array][] = [];
    let lfxAttached = false;

    if (!hasBlur) {
      const lfx = lfx2Block(effects, this.scale);
      if (lfx) {
        blocks.push(['lfx2', lfx]);
        lfxAttached = true;
      }
    }

    let isNativeText = false;
    if (node.type === 'text' && !hasBlur) {
      const tysh = this.buildTysh(node);
      if (tysh) {
        blocks.push(['TySh', tysh]);
        isNativeText = true;
      }
    }

    if (!isNativeText && hasShapeStyle(node) && !hasBlur) {
      blocks.push(...this.vectorShapeBlocks(node, effects));
    }

    const rendered = this.c.renderLayerRgba?.(node.id, this.board.id, this.scale, {
      skipShadowEffects: lfxAttached,
      ignoreOwnStyle: true,
      forceVisible: true,
    });

    if (!rendered && blocks.length === 0) return null;
    return {
      name: node.name || defaultLayerName(node),
      top: rendered?.top ?? 0,
      left: rendered?.left ?? 0,
      bottom: rendered ? rendered.top + rendered.height : 0,
      right: rendered ? rendered.left + rendered.width : 0,
      ...(rendered ? { rgba: rendered.rgba } : {}),
      blendMode: node.blendMode,
      opacity: node.opacity,
      hidden: !node.visible,
      ...(blocks.length > 0 ? { blocks } : {}),
    };
  }

  private vectorShapeBlocks(
    node: SceneNode,
    _effects: readonly ReturnType<typeof activeEffects>[number][],
  ): [string, Uint8Array][] {
    if (!hasShapeStyle(node)) return [];
    const fill = node.fill;
    if (!fill || fill.type === 'image') return [];
    if (fill.type === 'gradient' && fill.kind === 'angular') return [];
    if (node.stroke?.gradient) return [];

    const subpaths = this.subpathsInCanvas(node);
    if (subpaths.length === 0) return [];

    const blocks: [string, Uint8Array][] = [];
    if (fill.type === 'solid') {
      blocks.push(['SoCo', socoBlock(fill.color)]);
    } else if (fill.type === 'gradient') {
      const [w, h] = node.size;
      blocks.push(['GdFl', gdflBlock(fill as GradientFill, w * this.scale, h * this.scale)]);
    }
    blocks.push(['vmsk', vmskBlock(subpaths, this.canvasW, this.canvasH)]);
    blocks.push(['vstk', vstkBlock(node.stroke, true, node.stroke ? strokeAlignOf(node) : undefined)]);
    return blocks;
  }

  private buildTysh(node: TextNode): Uint8Array | null {
    // 沿路径排列与竖排暂不支持写成原生横向 TySh；PDF 保留外观的文字和渐变填充文字照常写成可编辑文字图层
    if (node.onPath || node.vertical) return null;
    if (!node.text.trim()) return null;

    const toBoard = multiply(this.invBoardWorld, worldTransform(this.c.store, node.id));
    const toCanvas = multiply(this.boardToCanvas, toBoard);
    const sx = Math.hypot(toCanvas[0], toCanvas[1]);
    const sy = Math.hypot(toCanvas[2], toCanvas[3]);
    if (sx < 1e-6 || sy < 1e-6 || Math.abs(toCanvas[0] * toCanvas[2] + toCanvas[1] * toCanvas[3]) > 1e-3 * sx * sy) {
      return null;
    }

    const linScale = (sx + sy) / 2;
    const unit: Matrix = [
      toCanvas[0] / sx,
      toCanvas[1] / sx,
      toCanvas[2] / sy,
      toCanvas[3] / sy,
      toCanvas[4],
      toCanvas[5],
    ];

    const resolveFont = (fontFamily: { latin: string; cjk: string }, isCjk: boolean): string => {
      const latinRaw = fontFamily.latin;
      if (documentFontAsset(latinRaw)) {
        const latinLabel = this.c.fonts.label(latinRaw).trim();
        if (latinLabel && !latinLabel.startsWith('asset:') && (!isCjk || isCjkFamily(latinLabel))) {
          return latinLabel;
        }
      }
      const raw = isCjk ? fontFamily.cjk : latinRaw;
      const label = this.c.fonts.label(raw).trim();
      if (label && !label.startsWith('asset:')) return label;
      return isCjk ? 'Noto Sans SC' : 'Inter';
    };

    const runs: PsdTextRun[] = [];
    const cjkChar = /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/;
    const gradientColor = node.fillGradient?.stops[0]?.color;
    for (const r of styleRuns(node)) {
      const seg = node.text.slice(r.start, r.end).replace(/\r\n?/g, '\n');
      // 按中西文切分片段，使 Photoshop 与本地双字体排版保持一致
      let start = 0;
      while (start < seg.length) {
        const isCjk = cjkChar.test(seg[start]!);
        let end = start + 1;
        while (end < seg.length && cjkChar.test(seg[end]!) === isCjk) end++;
        const family = resolveFont(r.style.fontFamily, isCjk);
        runs.push({
          length: end - start,
          postscriptFont: postscriptName(family, r.style.fontWeight, Boolean(r.style.italic)),
          isCjk,
          fontSize: r.style.fontSize * linScale,
          lineHeight: node.style.lineHeight,
          letterSpacing: r.style.letterSpacing * linScale,
          underline: r.style.underline,
          strikethrough: r.style.strikethrough,
          color: r.style.color ?? gradientColor ?? { r: 0, g: 0, b: 0, a: 1 },
        });
        start = end;
      }
    }

    const paras = paragraphStyles(node);
    const lines = node.text.replace(/\r\n?/g, '\n').split('\n');
    const psdParas: PsdTextParagraph[] = lines.map((line, i) => {
      const p = paras[i]!;
      return {
        length: line.length + 1,
        align: p.align,
        spaceBefore: p.spaceBefore * linScale,
        spaceAfter: p.spaceAfter * linScale,
        indent: p.indent * linScale,
        firstLine: p.firstLine * linScale,
      };
    });

    const localBounds = this.c.geometry.localBounds(node);
    const lineHeightPx = node.style.fontSize * node.style.lineHeight;
    const isPointLeft = node.sizing === 'auto' && node.align === 'left';

    if (isPointLeft) {
      // 点文字原点在第一行的基线上，与 psd/layers.ts 第 523 行逆变换对应
      const baselineY = ((lineHeightPx - node.style.fontSize) / 2 + node.style.fontSize * 0.9) * linScale;
      const [ox, oy] = applyToPoint(unit, 0, baselineY);
      const transform: Matrix = [unit[0], unit[1], unit[2], unit[3], ox, oy];
      const left = localBounds.x * linScale;
      const right = (localBounds.x + localBounds.w) * linScale;
      const top = -baselineY;
      const bottom = (localBounds.y + localBounds.h) * linScale - baselineY;
      return tyshBlock({
        text: node.text,
        transform,
        shapeType: 0,
        boxWidth: Math.max(1, right - left),
        boxHeight: Math.max(1, bottom - top),
        bounds: [left, top, right, bottom],
        runs,
        paragraphs: psdParas,
      });
    }

    const boxW = (node.sizing === 'fixed' ? node.size[0] : Math.max(1, localBounds.w + 2)) * linScale;
    const boxH = Math.max(lineHeightPx * lines.length, localBounds.h) * linScale;
    return tyshBlock({
      text: node.text,
      transform: unit,
      shapeType: 1,
      boxWidth: boxW,
      boxHeight: boxH,
      bounds: [0, 0, boxW, boxH],
      runs,
      paragraphs: psdParas,
    });
  }

  private subpathsInCanvas(node: SceneNode): Subpath[] {
    const toBoard = multiply(this.invBoardWorld, worldTransform(this.c.store, node.id));
    const toCanvas = multiply(this.boardToCanvas, toBoard);
    const outline = this.c.geometry.outlineOf(node);
    const copy = transformed(this.c.ck, outline, toSkMatrix(toCanvas));
    try {
      return toSubpaths(toPathData(this.c.ck, copy));
    } finally {
      copy.delete();
    }
  }

  private rasterMaskFromNode(mask: SceneNode, luminance: boolean): PsdLayerMaskInput | undefined {
    const rendered = this.c.renderLayerRgba?.(mask.id, this.board.id, this.scale, { forceVisible: true });
    if (!rendered) return undefined;
    const n = rendered.width * rendered.height;
    const plane = new Uint8Array(n);
    const rgba = rendered.rgba;
    for (let i = 0; i < n; i++) {
      const a = rgba[i * 4 + 3]!;
      if (!luminance) {
        plane[i] = a;
      } else {
        const lum = 0.2126 * rgba[i * 4]! + 0.7152 * rgba[i * 4 + 1]! + 0.0722 * rgba[i * 4 + 2]!;
        plane[i] = Math.round((lum * a) / 255);
      }
    }
    return {
      top: rendered.top,
      left: rendered.left,
      bottom: rendered.top + rendered.height,
      right: rendered.left + rendered.width,
      defaultColor: 0,
      plane,
    };
  }
}

function solidRgba(w: number, h: number, color: { r: number; g: number; b: number; a: number }): Uint8Array {
  const out = new Uint8Array(w * h * 4);
  const r = Math.round(color.r * 255);
  const g = Math.round(color.g * 255);
  const b = Math.round(color.b * 255);
  const a = Math.round(color.a * 255);
  for (let i = 0; i < w * h; i++) {
    out[i * 4] = r;
    out[i * 4 + 1] = g;
    out[i * 4 + 2] = b;
    out[i * 4 + 3] = a;
  }
  return out;
}

function defaultLayerName(node: SceneNode): string {
  switch (node.type) {
    case 'text':
      return node.text.split('\n')[0]?.slice(0, 40) || 'Text';
    case 'rect':
      return 'Rectangle';
    case 'ellipse':
      return 'Ellipse';
    case 'polygon':
      return 'Polygon';
    case 'path':
      return 'Path';
    case 'boolean':
      return 'Boolean';
    default:
      return 'Layer';
  }
}

export { PSD_BLEND_KEYS, type BlendMode };
