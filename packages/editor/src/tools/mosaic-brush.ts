import type { Image, Surface } from 'canvaskit-wasm';
import type { NodeId, Point } from '@shiba/core';
import type { Editor } from '../editor';
import type { Tool } from './tool';
import {
  commitRetouchSurface,
  createRetouchSurface,
  imageCoordMapping,
  pickImageToolTarget,
  readComposedPixels,
  sharedRetouchCollector,
  type ImageCoordMapping,
  type ImageToolTarget,
} from './image-retouch';

/**
 * 马赛克 / 局部模糊打码画笔（Shift+S）：
 * - 马赛克模式：按全局对齐的 blockSize × blockSize 网格做方块均值化，多次补涂不会错位重影；
 * - 模糊模式：对局部窗口做分离式三次方框平均（近似高斯模糊），用于隐私打码或局部虚化；
 * - 全无损：直接写入 ImageFill.retouch 修补层，受当前像素选区约束，随时可隐藏对比或恢复原图。
 */

interface Session {
  nodeId: NodeId;
  surface: Surface;
  width: number;
  height: number;
  assetId: string;
  pending: number;
  preview: Image | null;
}

interface ActiveStroke {
  mapping: ImageCoordMapping;
  mode: 'mosaic' | 'blur';
  radius: number;
  soft: number;
  opacity: number;
  blockSize: number;
  blurRadius: number;
  /** 本笔开始前的合成像素，和预算好的局部效果源像素 */
  sourceRgba: Uint8Array;
  /** 预先对局部或整图缓存的过滤结果：按需延迟计算脏块，60fps 跟手 */
  selectionMask: Uint8Array | null;
  layer: Uint8Array;
  before: Image;
  last: Point;
  touched: boolean;
}

type Box = [number, number, number, number];

/** 对局部窗口计算全局对齐的马赛克像素块（不预乘 RGBA，w × h） */
function renderMosaicBox(
  src: Uint8Array,
  imgW: number,
  imgH: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  blockSize: number,
): Uint8Array {
  const bw = x1 - x0;
  const bh = y1 - y0;
  const out = new Uint8Array(bw * bh * 4);
  const bs = Math.max(2, Math.round(blockSize));
  const bxStart = Math.floor(x0 / bs) * bs;
  const byStart = Math.floor(y0 / bs) * bs;

  for (let by = byStart; by < y1; by += bs) {
    const cy0 = Math.max(0, by);
    const cy1 = Math.min(imgH, by + bs);
    for (let bx = bxStart; bx < x1; bx += bs) {
      const cx0 = Math.max(0, bx);
      const cx1 = Math.min(imgW, bx + bs);
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let cnt = 0;
      for (let y = cy0; y < cy1; y++) {
        const row = y * imgW;
        for (let x = cx0; x < cx1; x++) {
          const at = (row + x) * 4;
          r += src[at]!;
          g += src[at + 1]!;
          b += src[at + 2]!;
          a += src[at + 3]!;
          cnt++;
        }
      }
      if (cnt === 0) continue;
      const mr = Math.round(r / cnt);
      const mg = Math.round(g / cnt);
      const mb = Math.round(b / cnt);
      const ma = Math.round(a / cnt);

      const fy0 = Math.max(y0, cy0);
      const fy1 = Math.min(y1, cy1);
      const fx0 = Math.max(x0, cx0);
      const fx1 = Math.min(x1, cx1);
      for (let y = fy0; y < fy1; y++) {
        for (let x = fx0; x < fx1; x++) {
          const dAt = ((y - y0) * bw + (x - x0)) * 4;
          out[dAt] = mr;
          out[dAt + 1] = mg;
          out[dAt + 2] = mb;
          out[dAt + 3] = ma;
        }
      }
    }
  }
  return out;
}

/** 对局部窗口做快速 2 遍分离方框模糊（四周按 blurRadius 外扩取样，绝无拼接边界接缝） */
function renderBlurBox(
  src: Uint8Array,
  imgW: number,
  imgH: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  blurRadius: number,
): Uint8Array {
  const r = Math.max(1, Math.min(40, Math.round(blurRadius)));
  const pad = r * 2;
  const px0 = Math.max(0, x0 - pad);
  const py0 = Math.max(0, y0 - pad);
  const px1 = Math.min(imgW, x1 + pad);
  const py1 = Math.min(imgH, y1 + pad);
  const pw = px1 - px0;
  const ph = py1 - py0;

  let cur = new Float32Array(pw * ph * 4);
  let tmp = new Float32Array(pw * ph * 4);
  for (let y = 0; y < ph; y++) {
    const sy = py0 + y;
    for (let x = 0; x < pw; x++) {
      const sAt = (sy * imgW + (px0 + x)) * 4;
      const dAt = (y * pw + x) * 4;
      cur[dAt] = src[sAt]!;
      cur[dAt + 1] = src[sAt + 1]!;
      cur[dAt + 2] = src[sAt + 2]!;
      cur[dAt + 3] = src[sAt + 3]!;
    }
  }

  const span = 2 * r + 1;
  for (let pass = 0; pass < 2; pass++) {
    // 横向
    for (let y = 0; y < ph; y++) {
      const row = y * pw;
      for (let c = 0; c < 4; c++) {
        let sum = cur[row * 4 + c]! * (r + 1);
        for (let k = 1; k <= r; k++) sum += cur[(row + Math.min(pw - 1, k)) * 4 + c]!;
        for (let x = 0; x < pw; x++) {
          tmp[(row + x) * 4 + c] = sum / span;
          const addX = Math.min(pw - 1, x + r + 1);
          const subX = Math.max(0, x - r);
          sum += cur[(row + addX) * 4 + c]! - cur[(row + subX) * 4 + c]!;
        }
      }
    }
    // 纵向
    for (let x = 0; x < pw; x++) {
      for (let c = 0; c < 4; c++) {
        let sum = tmp[x * 4 + c]! * (r + 1);
        for (let k = 1; k <= r; k++) sum += tmp[(Math.min(ph - 1, k) * pw + x) * 4 + c]!;
        for (let y = 0; y < ph; y++) {
          cur[(y * pw + x) * 4 + c] = sum / span;
          const addY = Math.min(ph - 1, y + r + 1);
          const subY = Math.max(0, y - r);
          sum += tmp[(addY * pw + x) * 4 + c]! - tmp[(subY * pw + x) * 4 + c]!;
        }
      }
    }
  }

  const bw = x1 - x0;
  const bh = y1 - y0;
  const out = new Uint8Array(bw * bh * 4);
  const ox = x0 - px0;
  const oy = y0 - py0;
  for (let y = 0; y < bh; y++) {
    for (let x = 0; x < bw; x++) {
      const sAt = ((oy + y) * pw + (ox + x)) * 4;
      const dAt = (y * bw + x) * 4;
      out[dAt] = Math.round(Math.min(255, Math.max(0, cur[sAt]!)));
      out[dAt + 1] = Math.round(Math.min(255, Math.max(0, cur[sAt + 1]!)));
      out[dAt + 2] = Math.round(Math.min(255, Math.max(0, cur[sAt + 2]!)));
      out[dAt + 3] = Math.round(Math.min(255, Math.max(0, cur[sAt + 3]!)));
    }
  }
  return out;
}

export function createMosaicBrushTool(): Tool {
  let session: Session | null = null;
  let stroke: ActiveStroke | null = null;
  let hover: Point | null = null;
  let active = false;

  const syncPreview = (editor: Editor): void => {
    if (!session) return;
    const show = session.preview && (stroke || session.pending > 0);
    editor.images.setRetouchPreview(session.nodeId, show ? session.preview : null);
    if (!show && session.preview) {
      session.preview.delete();
      session.preview = null;
    }
    editor.requestRender();
  };

  const refreshPreview = (editor: Editor): void => {
    if (!session) return;
    const old = session.preview;
    session.preview = session.surface.makeImageSnapshot();
    syncPreview(editor);
    old?.delete();
  };

  const disposeSession = (editor: Editor): void => {
    if (!session) return;
    editor.images.setRetouchPreview(session.nodeId, null);
    session.preview?.delete();
    session.surface.delete();
    session = null;
    editor.requestRender();
  };

  const ensureSession = (editor: Editor, target: ImageToolTarget): Session | null => {
    const currentId = target.fill.retouch && !target.fill.retouch.hidden ? target.fill.retouch.assetId : '';
    if (session && session.nodeId === target.node.id) {
      if (session.pending > 0 || session.assetId === currentId) return session;
    }
    if (session && session.pending > 0) return null;
    disposeSession(editor);
    const surface = createRetouchSurface(editor, target);
    if (!surface) return null;
    session = {
      nodeId: target.node.id,
      surface,
      width: target.workWidth,
      height: target.workHeight,
      assetId: currentId,
      pending: 0,
      preview: null,
    };
    return session;
  };

  const composite = (editor: Editor, box: Box): void => {
    if (!stroke || !session) return;
    const { ck } = editor;
    const [x0, y0, x1, y1] = box;
    const w = x1 - x0;
    const h = y1 - y0;
    if (w <= 0 || h <= 0) return;

    const filtered =
      stroke.mode === 'mosaic'
        ? renderMosaicBox(stroke.sourceRgba, session.width, session.height, x0, y0, x1, y1, stroke.blockSize)
        : renderBlurBox(stroke.sourceRgba, session.width, session.height, x0, y0, x1, y1, stroke.blurRadius);

    for (let y = 0; y < h; y++) {
      const row = (y0 + y) * session.width + x0;
      for (let x = 0; x < w; x++) {
        const wt = stroke.layer[row + x]!;
        const at = (y * w + x) * 4;
        filtered[at + 3] = Math.round(((wt * filtered[at + 3]!) / 255) * stroke.opacity);
      }
    }

    const img = ck.MakeImage(
      {
        width: w,
        height: h,
        alphaType: ck.AlphaType.Unpremul,
        colorType: ck.ColorType.RGBA_8888,
        colorSpace: ck.ColorSpace.SRGB,
      },
      filtered,
      w * 4,
    );
    if (!img) return;
    const canvas = session.surface.getCanvas();
    const rect = ck.LTRBRect(x0, y0, x1, y1);
    canvas.save();
    canvas.clipRect(rect, ck.ClipOp.Intersect, false);
    const copy = new ck.Paint();
    copy.setBlendMode(ck.BlendMode.Src);
    canvas.drawImageRect(stroke.before, rect, rect, copy);
    copy.delete();
    const paint = new ck.Paint();
    paint.setBlendMode(ck.BlendMode.SrcOver);
    canvas.drawImage(img, x0, y0, paint);
    paint.delete();
    canvas.restore();
    img.delete();
  };

  const dab = (from: Point, to: Point): Box | null => {
    if (!stroke || !session) return null;
    const { radius: r, soft, layer, selectionMask } = stroke;
    const { width, height } = session;
    const x0 = Math.max(0, Math.floor(Math.min(from.x, to.x) - r - 1));
    const y0 = Math.max(0, Math.floor(Math.min(from.y, to.y) - r - 1));
    const x1 = Math.min(width, Math.ceil(Math.max(from.x, to.x) + r + 1));
    const y1 = Math.min(height, Math.ceil(Math.max(from.y, to.y) + r + 1));
    if (x0 >= x1 || y0 >= y1) return null;

    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const len2 = dx * dx + dy * dy;
    const inner = r * (1 - soft);
    const band = Math.max(1, r - inner);
    let any = false;

    for (let y = y0; y < y1; y++) {
      const row = y * width;
      for (let x = x0; x < x1; x++) {
        const px = x + 0.5 - from.x;
        const py = y + 0.5 - from.y;
        const t = len2 > 0 ? Math.min(1, Math.max(0, (px * dx + py * dy) / len2)) : 0;
        const d = Math.hypot(px - t * dx, py - t * dy);
        if (d >= r + 0.5) continue;
        let weight: number;
        if (soft <= 0) weight = Math.min(1, Math.max(0, r + 0.5 - d));
        else {
          const k = Math.min(1, Math.max(0, (d - inner) / band));
          weight = 1 - k * k * (3 - 2 * k);
        }
        const idx = row + x;
        if (selectionMask) {
          const sel = selectionMask[idx]! / 255;
          if (sel <= 0) continue;
          weight *= sel;
        }
        const value = Math.round(weight * 255);
        if (value > layer[idx]!) {
          layer[idx] = value;
          any = true;
        }
      }
    }
    if (any) stroke.touched = true;
    return any ? [x0, y0, x1, y1] : null;
  };

  const revertStroke = (editor: Editor): void => {
    if (!stroke || !session) return;
    const canvas = session.surface.getCanvas();
    const paint = new editor.ck.Paint();
    paint.setBlendMode(editor.ck.BlendMode.Src);
    canvas.drawImage(stroke.before, 0, 0, paint);
    paint.delete();
    stroke.before.delete();
    stroke = null;
    refreshPreview(editor);
  };

  const finishStroke = (editor: Editor): void => {
    if (!stroke || !session) return;
    if (!stroke.touched) {
      revertStroke(editor);
      return;
    }
    const label = stroke.mode === 'mosaic' ? 'mosaic brush' : 'blur brush';
    stroke.before.delete();
    stroke = null;
    const current = session;
    current.pending++;
    commitRetouchSurface(
      editor,
      current.nodeId,
      current.surface,
      current.width,
      current.height,
      label,
      sharedRetouchCollector,
    )
      .then((newId) => {
        if (newId) current.assetId = newId;
      })
      .catch((err: unknown) => console.error('[shiba] 打码画笔保存失败', err))
      .finally(() => {
        current.pending--;
        if (session === current) {
          if (!active && current.pending === 0) disposeSession(editor);
          else syncPreview(editor);
        }
      });
  };

  return {
    id: 'mosaic-brush',
    cursor: 'none',

    onActivate() {
      active = true;
    },

    onDeactivate(editor) {
      active = false;
      hover = null;
      if (stroke) finishStroke(editor);
      if (session && session.pending === 0) disposeSession(editor);
    },

    onCancel(editor) {
      revertStroke(editor);
    },

    onPointerDown(e, editor) {
      if (e.button !== 0 || stroke) return;
      hover = { x: e.x, y: e.y };
      const target = pickImageToolTarget(editor, e.world, true);
      if (!target) return;
      const mapping = imageCoordMapping(editor, target);
      if (!mapping) return;
      const p = mapping.worldToPixel(e.world);
      if (p.x < 0 || p.y < 0 || p.x >= target.workWidth || p.y >= target.workHeight) return;

      const current = ensureSession(editor, target);
      if (!current) return;
      const sourceRgba = readComposedPixels(editor, target);
      if (!sourceRgba) return;

      const settings = editor.getState().mosaicBrush;
      const radius = mapping.screenRadiusToPixel(settings.size / 2, e.world);
      stroke = {
        mapping,
        mode: settings.mode,
        radius,
        soft: Math.min(1, Math.max(0, 1 - settings.hardness)),
        opacity: Math.min(1, Math.max(0.05, settings.opacity)),
        blockSize: settings.blockSize,
        blurRadius: settings.blurRadius,
        sourceRgba,
        selectionMask: editor.pixelSelection.maskFor(target.node.id, current.width, current.height),
        layer: new Uint8Array(current.width * current.height),
        before: current.surface.makeImageSnapshot(),
        last: p,
        touched: false,
      };
      const box = dab(p, p);
      if (box) composite(editor, box);
      refreshPreview(editor);
    },

    onPointerMove(e, editor) {
      hover = { x: e.x, y: e.y };
      if (!stroke || !e.down) {
        editor.requestRender();
        return;
      }
      const p = stroke.mapping.worldToPixel(e.world);
      if (Math.hypot(p.x - stroke.last.x, p.y - stroke.last.y) < Math.max(0.5, stroke.radius * 0.12)) {
        editor.requestRender();
        return;
      }
      const box = dab(stroke.last, p);
      stroke.last = p;
      if (box) composite(editor, box);
      refreshPreview(editor);
    },

    onPointerUp(_e, editor) {
      if (stroke) finishStroke(editor);
    },

    onKeyDown(event, editor) {
      if (event.metaKey || event.ctrlKey) return false;
      const { size, mode } = editor.getState().mosaicBrush;
      if (event.key === '[' || event.key === ']') {
        const step = Math.max(1, Math.round(size * 0.15));
        editor.setMosaicBrush({ size: size + (event.key === ']' ? step : -step) });
        editor.requestRender();
        return true;
      }
      if (event.key === 'x' || event.key === 'X') {
        editor.setMosaicBrush({ mode: mode === 'mosaic' ? 'blur' : 'mosaic' });
        return true;
      }
      if (event.key === 'Escape' && !stroke) {
        editor.setTool('select');
        return true;
      }
      return false;
    },

    dragHint() {
      return stroke ? 'mosaic-brush' : null;
    },

    drawOverlay(ctx, editor) {
      if (!hover) return;
      const { size, mode } = editor.getState().mosaicBrush;
      const r = Math.max(3, size / 2);
      ctx.save();
      ctx.beginPath();
      ctx.arc(hover.x, hover.y, r, 0, Math.PI * 2);
      ctx.setLineDash(mode === 'blur' ? [3, 3] : []);
      ctx.lineWidth = 3;
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.45)';
      ctx.stroke();
      ctx.lineWidth = 1;
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.95)';
      ctx.stroke();
      ctx.restore();
    },
  };
}
