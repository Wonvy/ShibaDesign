import { describe, expect, it } from 'vitest';
import {
  AssetStore,
  DocStore,
  createNode,
  type ArtboardNode,
  type ExportSetting,
  type NodeId,
  type Rect,
  type RectNode,
  type SceneNode,
  type TextNode,
  type Transaction,
} from '@shiba/core';
import {
  MAX_RASTER_EXPORT_SIDE,
  jpegBytesPerPixel,
  quickEstimateExportSetting,
  quickEstimateImage,
  quickEstimatePdf,
  quickEstimateSvg,
  type EstimateEnv,
  type EstimateGeometry,
} from '../src/export-estimate';
import { DEFAULT_PDF_CHOICE } from '../src/pdf-export';

function makeGeometry(extraMargin?: (node: SceneNode) => number): EstimateGeometry {
  return {
    localBounds: (node): Rect => ({ x: 0, y: 0, w: node.size[0], h: node.size[1] }),
    drawnBounds: (node): Rect => {
      const m = extraMargin?.(node) ?? 0;
      return { x: -m, y: -m, w: node.size[0] + m * 2, h: node.size[1] + m * 2 };
    },
  };
}

function makeEnv(extraMargin?: (node: SceneNode) => number): {
  env: EstimateEnv;
  store: DocStore;
  assets: AssetStore;
  pageId: NodeId;
} {
  const store = DocStore.create();
  const assets = new AssetStore();
  return {
    env: { store, assets, geometry: makeGeometry(extraMargin) },
    store,
    assets,
    pageId: store.root.id,
  };
}

function addArtboard(
  store: DocStore,
  tx: Transaction,
  parent: NodeId,
  name: string,
  size: [number, number],
): ArtboardNode {
  return tx.create(
    createNode('artboard', {
      parent,
      index: store.indexOnTop(parent),
      seq: 1,
      name,
      size,
      fill: { type: 'solid', color: { r: 1, g: 1, b: 1, a: 1 } },
      deck: null,
    }),
  );
}

function addRect(
  store: DocStore,
  tx: Transaction,
  parent: NodeId,
  extra: Partial<Omit<RectNode, 'type' | 'parent' | 'index'>> = {},
): RectNode {
  return tx.create(
    createNode('rect', {
      parent,
      index: store.indexOnTop(parent),
      seq: 1,
      name: extra.name ?? 'Rect',
      size: extra.size ?? [100, 80],
      ...(extra.transform ? { transform: extra.transform } : {}),
      fill: extra.fill ?? { type: 'solid', color: { r: 0.2, g: 0.4, b: 0.9, a: 1 } },
      stroke: extra.stroke ?? null,
      cornerRadius: extra.cornerRadius ?? 0,
      ...(extra.effects ? { effects: extra.effects } : {}),
    }),
  );
}

function addText(store: DocStore, tx: Transaction, parent: NodeId, text: string): TextNode {
  return tx.create(
    createNode('text', {
      parent,
      index: store.indexOnTop(parent),
      seq: 1,
      name: 'Title',
      size: [400, 60],
      text,
      align: 'left',
      sizing: 'fixed',
      fill: { type: 'solid', color: { r: 0, g: 0, b: 0, a: 1 } },
      style: {
        fontFamily: { latin: 'Inter', cjk: 'Noto Sans SC' },
        fontSize: 24,
        fontWeight: 600,
        italic: false,
        lineHeight: 1.4,
        letterSpacing: 0,
      },
    }),
  );
}

function putFakeAsset(assets: AssetStore, id: string, mime: string, size: number, width: number, height: number): void {
  assets.put({
    meta: { id, mime, size, width, height },
    bytes: new Uint8Array(0),
  });
}

describe('毫秒级导出大小估算（零渲染纯元数据）', () => {
  it('位图估算：精确计算单画板、单图形（含绘制外扩）和多选并集的像素尺寸，超 8192 立即报错', () => {
    const { env, store, pageId } = makeEnv((n) => (n.type === 'rect' ? 5 : 0));
    const { board, rect1, rect2, huge } = store.transact('setup', (tx) => {
      const board = addArtboard(store, tx, pageId, 'B1', [1920, 1080]);
      const rect1 = addRect(store, tx, board.id, { name: 'R1', size: [100, 60], transform: [1, 0, 0, 1, 10, 20] });
      const rect2 = addRect(store, tx, board.id, { name: 'R2', size: [100, 60], transform: [1, 0, 0, 1, 200, 120] });
      const huge = addArtboard(store, tx, pageId, 'Huge', [3000, 1000]);
      return { board, rect1, rect2, huge };
    });

    // 单画板走 localBounds，精确到像素
    const b1x = quickEstimateImage(env, [board.id], 'png', 1);
    const b2x = quickEstimateImage(env, [board.id], 'png', 2);
    expect(b1x).not.toBeNull();
    expect(b1x && 'width' in b1x && [b1x.width, b1x.height]).toEqual([1920, 1080]);
    expect(b2x && 'width' in b2x && [b2x.width, b2x.height]).toEqual([3840, 2160]);
    expect(b2x && 'bytes' in b2x && b1x && 'bytes' in b1x && b2x.bytes > b1x.bytes).toBe(true);

    // 单非画板走 drawnBounds（各向外扩 5px）
    const r1 = quickEstimateImage(env, [rect1.id], 'png', 2);
    expect(r1 && 'width' in r1 && [r1.width, r1.height]).toEqual([220, 140]);

    // 多选在世界坐标下取并集：rect1 [5..115, 15..85] ∪ rect2 [195..305, 115..185] => 300 × 170
    const multi = quickEstimateImage(env, [rect1.id, rect2.id], 'png', 1);
    expect(multi && 'width' in multi && [multi.width, multi.height]).toEqual([300, 170]);

    // 超过 8192 像素上限直接返回 overflow
    expect(quickEstimateImage(env, [huge.id], 'png', 3)).toEqual({ overflow: true });
    expect(MAX_RASTER_EXPORT_SIDE).toBe(8192);
  });

  it('JPEG 质量与照片覆盖率单调递增：质量越高、照片占比越大，估算体积越大', () => {
    expect(jpegBytesPerPixel(50, 0.5)).toBeLessThan(jpegBytesPerPixel(85, 0.5));
    expect(jpegBytesPerPixel(85, 0.5)).toBeLessThan(jpegBytesPerPixel(98, 0.5));
    expect(jpegBytesPerPixel(85, 0)).toBeLessThan(jpegBytesPerPixel(85, 1));

    const { env, store, assets, pageId } = makeEnv();
    putFakeAsset(assets, 'photo-1', 'image/jpeg', 600_000, 2000, 1500);
    const { vecBoard, photoBoard } = store.transact('setup', (tx) => {
      const vecBoard = addArtboard(store, tx, pageId, 'Vec', [1200, 800]);
      const photoBoard = addArtboard(store, tx, pageId, 'Photo', [1200, 800]);
      addRect(store, tx, photoBoard.id, {
        name: 'Pic',
        size: [1200, 800],
        fill: { type: 'image', assetId: 'photo-1', fit: 'cover' },
      });
      return { vecBoard, photoBoard };
    });

    const q50 = quickEstimateImage(env, [photoBoard.id], 'jpeg', 1, 50);
    const q85 = quickEstimateImage(env, [photoBoard.id], 'jpeg', 1, 85);
    const q98 = quickEstimateImage(env, [photoBoard.id], 'jpeg', 1, 98);
    const vec = quickEstimateImage(env, [vecBoard.id], 'jpeg', 1, 85);
    expect(q50 && 'bytes' in q50 && q85 && 'bytes' in q85 && q50.bytes < q85.bytes).toBe(true);
    expect(q85 && 'bytes' in q85 && q98 && 'bytes' in q98 && q85.bytes < q98.bytes).toBe(true);
    expect(vec && 'bytes' in vec && q85 && 'bytes' in q85 && vec.bytes < q85.bytes).toBe(true);
  });

  it('PDF 估算：反映图片降采样 DPI、压缩方式、资产去重、效果倍率、轮廓文字与嵌入源文件', () => {
    const { env, store, assets, pageId } = makeEnv();
    // 一张高分辨率 4000×3000 照片（原始 3.5 MB）放在 400×300 pt 盒子里（原始约 720 DPI）
    putFakeAsset(assets, 'big-photo', 'image/jpeg', 3_500_000, 4000, 3000);
    const board = store.transact('setup', (tx) => {
      const b = addArtboard(store, tx, pageId, 'Poster', [800, 600]);
      addRect(store, tx, b.id, {
        name: 'Pic1',
        size: [400, 300],
        fill: { type: 'image', assetId: 'big-photo', fit: 'cover' },
      });
      addRect(store, tx, b.id, {
        name: 'Pic2',
        size: [400, 300],
        transform: [1, 0, 0, 1, 400, 0],
        fill: { type: 'image', assetId: 'big-photo', fit: 'cover' },
      });
      addRect(store, tx, b.id, {
        name: 'Card',
        size: [300, 200],
        effects: [{ type: 'dropShadow', x: 0, y: 8, blur: 20, spread: 0, color: { r: 0, g: 0, b: 0, a: 0.3 } }],
      });
      addText(store, tx, b.id, '设计海报排版测试 Hello World');
      return b;
    });

    // 1. maxDpi 降采样：原始 > 300 DPI > 150 DPI > 72 DPI
    const orig = quickEstimatePdf(env, [board.id], { ...DEFAULT_PDF_CHOICE, maxDpi: 0 })!;
    const dpi300 = quickEstimatePdf(env, [board.id], { ...DEFAULT_PDF_CHOICE, maxDpi: 300 })!;
    const dpi150 = quickEstimatePdf(env, [board.id], { ...DEFAULT_PDF_CHOICE, maxDpi: 150 })!;
    const dpi72 = quickEstimatePdf(env, [board.id], { ...DEFAULT_PDF_CHOICE, maxDpi: 72 })!;
    expect(orig.bytes).toBeGreaterThan(dpi300.bytes);
    expect(dpi300.bytes).toBeGreaterThan(dpi150.bytes);
    expect(dpi150.bytes).toBeGreaterThan(dpi72.bytes);

    // 2. 同资产同分辨率去重：2 个相同图片节点不应导致 3.5MB 被算两次
    expect(orig.bytes).toBeLessThan(6_000_000);

    // 3. JPEG 压缩明显小于无损压缩
    const asJpeg = quickEstimatePdf(env, [board.id], {
      ...DEFAULT_PDF_CHOICE,
      compression: 'jpeg',
      jpegQuality: 75,
      maxDpi: 150,
    })!;
    const asLossless = quickEstimatePdf(env, [board.id], {
      ...DEFAULT_PDF_CHOICE,
      compression: 'lossless',
      maxDpi: 150,
    })!;
    expect(asJpeg.bytes).toBeLessThan(asLossless.bytes);

    // 4. 效果清晰度（rasterScale）越高，含投影节点估算越大
    const r1 = quickEstimatePdf(env, [board.id], { ...DEFAULT_PDF_CHOICE, rasterScale: 1 })!;
    const r3 = quickEstimatePdf(env, [board.id], { ...DEFAULT_PDF_CHOICE, rasterScale: 3 })!;
    expect(r3.bytes).toBeGreaterThan(r1.bytes);

    // 5. 嵌入源文件仅在标准 PDF 生效，PDF/A 和 PDF/X 自动忽略
    const stdBase = quickEstimatePdf(env, [board.id], { ...DEFAULT_PDF_CHOICE, maxDpi: 150, embedSource: false })!;
    const stdEmbed = quickEstimatePdf(env, [board.id], { ...DEFAULT_PDF_CHOICE, maxDpi: 150, embedSource: true })!;
    expect(stdEmbed.bytes - stdBase.bytes).toBeGreaterThanOrEqual(3_500_000);

    const pdfaBase = quickEstimatePdf(env, [board.id], {
      ...DEFAULT_PDF_CHOICE,
      standard: 'pdfa-2b',
      maxDpi: 150,
      embedSource: false,
    })!;
    const pdfaEmbed = quickEstimatePdf(env, [board.id], {
      ...DEFAULT_PDF_CHOICE,
      standard: 'pdfa-2b',
      maxDpi: 150,
      embedSource: true,
    })!;
    expect(pdfaEmbed.bytes).toBe(pdfaBase.bytes);

    // 6. 自定义 ICC 配置计入体积
    const pdfxIcc = quickEstimatePdf(
      env,
      [board.id],
      { ...DEFAULT_PDF_CHOICE, standard: 'pdfx-4', maxDpi: 150 },
      { profile: new Uint8Array(500_000), components: 4, condition: 'Custom', info: 'CMYK' },
    )!;
    expect(pdfxIcc.bytes - pdfaBase.bytes).toBeGreaterThan(450_000);
  });

  it('SVG 与右侧导出设置估算（png / jpeg / svg / pdf）均正常工作', () => {
    const { env, store, assets, pageId } = makeEnv();
    putFakeAsset(assets, 'img-a', 'image/png', 100_000, 600, 400);
    const board = store.transact('setup', (tx) => {
      const b = addArtboard(store, tx, pageId, 'Card', [600, 400]);
      addRect(store, tx, b.id, {
        name: 'Bg',
        size: [600, 400],
        fill: { type: 'image', assetId: 'img-a', fit: 'cover' },
      });
      return b;
    });

    const svgBytes = quickEstimateSvg(env, [board.id], false);
    expect(svgBytes).not.toBeNull();
    expect(svgBytes!).toBeGreaterThan(130_000);

    const settings: ExportSetting[] = [
      { format: 'png', scale: 2, suffix: '@2x' },
      { format: 'jpeg', scale: 1, suffix: '', quality: 80 },
      { format: 'svg', scale: 1, suffix: '' },
      { format: 'pdf', scale: 1, suffix: '' },
    ];
    for (const s of settings) {
      const res = quickEstimateExportSetting(env, board, s, DEFAULT_PDF_CHOICE);
      expect(res).not.toBeNull();
      expect(res!.bytes).toBeGreaterThan(0);
    }
    const png2 = quickEstimateExportSetting(env, board, settings[0]!, DEFAULT_PDF_CHOICE);
    expect(png2?.width).toBe(1200);
    expect(png2?.height).toBe(800);
  });

  it('大文档性能：50 个画板共 1000+ 节点估算耗时在毫秒级（< 50ms），不卡主线程', () => {
    const { env, store, assets, pageId } = makeEnv();
    putFakeAsset(assets, 'p1', 'image/jpeg', 2_000_000, 3000, 2000);
    const boardIds: NodeId[] = [];
    store.transact('big-doc', (tx) => {
      for (let i = 0; i < 50; i++) {
        const b = addArtboard(store, tx, pageId, `Slide ${i + 1}`, [1920, 1080]);
        boardIds.push(b.id);
        for (let j = 0; j < 20; j++) {
          addRect(store, tx, b.id, {
            name: `Item ${j}`,
            size: [120, 80],
            fill: j === 0 ? { type: 'image', assetId: 'p1', fit: 'cover' } : undefined,
          });
        }
      }
    });

    const t0 = performance.now();
    const res = quickEstimatePdf(env, boardIds, DEFAULT_PDF_CHOICE);
    const elapsed = performance.now() - t0;

    expect(res?.pages).toBe(50);
    expect(res?.bytes).toBeGreaterThan(2_000_000);
    expect(elapsed).toBeLessThan(50);
  });
});
