import { describe, expect, it } from 'vitest';
import {
  DocStore,
  NO_ADJUSTMENTS,
  assetIdsOf,
  cleanHsl,
  combineSelectionMasks,
  computeEdgeGradient,
  contentAwareFill,
  createNode,
  expandSelectionMask,
  featherSelectionMask,
  hasHsl,
  hslLookupTable,
  imageSectionChanged,
  invertSelectionMask,
  magicWandSelect,
  poissonBlend,
  quickSelectStroke,
  rasterizeLasso,
  resetImageSection,
  retouchSize,
  selectionBounds,
  traceSelectionContours,
  validateDocument,
  type ImageFill,
  type SceneNode,
} from '@shiba/core';

/** 造一张纯色 RGBA 图 */
function solidImage(w: number, h: number, r: number, g: number, b: number, a = 255): Uint8Array {
  const out = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    out[i * 4] = r;
    out[i * 4 + 1] = g;
    out[i * 4 + 2] = b;
    out[i * 4 + 3] = a;
  }
  return out;
}

/** 往 RGBA 图里填一个矩形色块 */
function fillBox(
  rgba: Uint8Array,
  w: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  r: number,
  g: number,
  b: number,
  a = 255,
): void {
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const at = (y * w + x) * 4;
      rgba[at] = r;
      rgba[at + 1] = g;
      rgba[at + 2] = b;
      rgba[at + 3] = a;
    }
  }
}

describe('无损修补层（ImageRetouch）的数据模型与校验', () => {
  it('修补层分辨率上限 4096，小图保持原尺寸', () => {
    expect(retouchSize(8000, 4000)).toEqual({ width: 4096, height: 2048 });
    expect(retouchSize(640, 480)).toEqual({ width: 640, height: 480 });
  });

  it('资源引用包含修补层，文档校验认得合法与非法修补层', () => {
    const store = DocStore.create();
    const rect = store.transact('rect', (tx) =>
      tx.create(
        createNode('rect', {
          parent: store.root.id,
          index: 'a0',
          seq: 1,
          size: [100, 100],
          fill: {
            type: 'image',
            assetId: 'orig',
            fit: 'cover',
            matte: { assetId: 'mask' },
            retouch: { assetId: 'patch', hidden: false },
          },
          stroke: null,
          cornerRadius: 0,
        }),
      ),
    ) as SceneNode;
    expect(assetIdsOf(rect)).toEqual(['orig', 'mask', 'patch']);
    const docWith = (retouch: unknown) => {
      const data = JSON.parse(JSON.stringify(store.toJSON()));
      data.nodes[rect.id].fill.retouch = retouch;
      return data;
    };
    expect(() => validateDocument(docWith({ assetId: 'patch', hidden: true }))).not.toThrow();
    expect(() => validateDocument(docWith({ assetId: 'patch' }))).not.toThrow();
    for (const bad of [{ assetId: 123 }, { assetId: 'patch', hidden: 'true' }, 'patch', null]) {
      expect(() => validateDocument(docWith(bad))).toThrow(/badNode/);
    }
  });
});

describe('魔棒与选区运算', () => {
  it('魔棒连续模式只选连通块，非连续模式选全图同色块', () => {
    // 40×20 白底，左右各一块红色矩形（互不连通）
    const w = 40;
    const h = 20;
    const img = solidImage(w, h, 255, 255, 255);
    fillBox(img, w, 2, 2, 12, 18, 220, 40, 40);
    fillBox(img, w, 26, 2, 36, 18, 220, 40, 40);

    const contiguous = magicWandSelect(img, w, h, 5, 10, { tolerance: 10, contiguous: true, antiAlias: false });
    expect(selectionBounds(contiguous, w, h)).toEqual({ x: 2, y: 2, width: 10, height: 16 });
    expect(contiguous[10 * w + 30]).toBe(0);

    const global = magicWandSelect(img, w, h, 5, 10, { tolerance: 10, contiguous: false, antiAlias: false });
    expect(selectionBounds(global, w, h)).toEqual({ x: 2, y: 2, width: 34, height: 16 });
    expect(global[10 * w + 30]).toBe(255);
    expect(global[10 * w + 18]).toBe(0);
  });

  it('魔棒按容差与抗锯齿软过渡，且不越过边界泄漏', () => {
    // 10×1 横条：颜色从 100 渐增到 190，每格加 10
    const w = 10;
    const h = 1;
    const img = new Uint8Array(w * 4);
    for (let x = 0; x < w; x++) {
      img[x * 4] = 100 + x * 10;
      img[x * 4 + 1] = 100;
      img[x * 4 + 2] = 100;
      img[x * 4 + 3] = 255;
    }
    // tol=25 时：x=0..2 距离 <= 20 选中 255；x=3 距离 30 落在抗锯齿带 (25, 31.25] 应为部分半透明且不继续往 x=4 传
    const m = magicWandSelect(img, w, h, 0, 0, { tolerance: 25, contiguous: true, antiAlias: true });
    expect(m[0]).toBe(255);
    expect(m[2]).toBe(255);
    expect(m[3]!).toBeGreaterThan(0);
    expect(m[3]!).toBeLessThan(255);
    expect(m[4]).toBe(0);
  });

  it('选区合并（加选/减选/交集/反选）、羽化、扩缩都准确', () => {
    const w = 30;
    const h = 30;
    const a = new Uint8Array(w * h);
    const b = new Uint8Array(w * h);
    for (let y = 8; y < 18; y++) for (let x = 8; x < 18; x++) a[y * w + x] = 255;
    for (let y = 12; y < 22; y++) for (let x = 12; x < 22; x++) b[y * w + x] = 255;

    const added = combineSelectionMasks(a, b, 'add');
    expect(selectionBounds(added, w, h)).toEqual({ x: 8, y: 8, width: 14, height: 14 });
    const sub = combineSelectionMasks(a, b, 'subtract');
    expect(sub[14 * w + 14]).toBe(0);
    expect(sub[9 * w + 9]).toBe(255);
    const inter = combineSelectionMasks(a, b, 'intersect');
    expect(selectionBounds(inter, w, h)).toEqual({ x: 12, y: 12, width: 6, height: 6 });

    const inv = invertSelectionMask(a);
    expect(inv[10 * w + 10]).toBe(0);
    expect(inv[0]).toBe(255);

    const expanded = expandSelectionMask(a, w, h, 3);
    expect(selectionBounds(expanded, w, h)).toEqual({ x: 5, y: 5, width: 16, height: 16 });
    const shrunk = expandSelectionMask(a, w, h, -2);
    expect(selectionBounds(shrunk, w, h)).toEqual({ x: 10, y: 10, width: 6, height: 6 });

    const feathered = featherSelectionMask(a, w, h, 2);
    expect(feathered[13 * w + 13]).toBeGreaterThan(240);
    expect(feathered[7 * w + 13]!).toBeGreaterThan(0);
    expect(feathered[7 * w + 13]!).toBeLessThan(200);
  });

  it('蚂蚁线轮廓提取：矩形简化成 4 点、带洞选区 2 环、对角棋盘格不自交成 8 字', () => {
    const w = 10;
    const h = 10;
    const rect = new Uint8Array(w * h);
    for (let y = 2; y < 7; y++) for (let x = 3; x < 8; x++) rect[y * w + x] = 255;
    const rectLoops = traceSelectionContours(rect, w, h);
    expect(rectLoops).toHaveLength(1);
    expect(rectLoops[0]).toHaveLength(4);

    // 挖一个洞 → 外框 + 内洞两个闭合环
    rect[4 * w + 5] = 0;
    expect(traceSelectionContours(rect, w, h)).toHaveLength(2);

    // 2×2 棋盘格对角接触 → 拆成两个独立的 4 点环，不粘成 8 字
    const checker = new Uint8Array([255, 0, 0, 255]);
    const checkerLoops = traceSelectionContours(checker, 2, 2);
    expect(checkerLoops).toHaveLength(2);
    expect(checkerLoops[0]).toHaveLength(4);
    expect(checkerLoops[1]).toHaveLength(4);
  });

  it('套索光栅化能准确填充多边形', () => {
    const mask = rasterizeLasso(
      [
        { x: 10, y: 10 },
        { x: 30, y: 10 },
        { x: 30, y: 30 },
        { x: 10, y: 30 },
      ],
      40,
      40,
    );
    expect(mask[20 * 40 + 20]).toBe(255);
    expect(mask[5 * 40 + 5]).toBe(0);
    expect(selectionBounds(mask, 40, 40)).toEqual({ x: 10, y: 10, width: 20, height: 20 });
  });
});

describe('快速选择（边缘感知测地扩张）', () => {
  it('在主体内部涂一笔能扩展到整个主体，在强轮廓边界处自动刹停；减选能精准扣掉一部分', () => {
    const w = 80;
    const h = 80;
    // 浅蓝背景 + 中间带轻微明暗渐变的红色圆形主体
    const img = solidImage(w, h, 40, 120, 220);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const d = Math.hypot(x - 40, y - 40);
        if (d <= 22) {
          const shade = Math.round((x - 40) * 0.6);
          const at = (y * w + x) * 4;
          img[at] = Math.min(255, Math.max(0, 215 + shade));
          img[at + 1] = 55;
          img[at + 2] = 55;
        }
      }
    }
    const grad = computeEdgeGradient(img, w, h);
    // 在圆心附近轻点一下半径 4 的快速选择画笔
    const added = quickSelectStroke(img, w, h, null, [{ x: 40, y: 40 }], {
      mode: 'add',
      radius: 4,
      sensitivity: 35,
      gradient: grad,
    });
    // 圆内大片区域应被自动扩张选中（远大于画笔半径 4）
    expect(added[40 * w + 55]).toBe(255);
    expect(added[25 * w + 40]).toBe(255);
    // 背景绝不能被选进去
    expect(added[5 * w + 5]).toBe(0);
    expect(added[40 * w + 70]).toBe(0);

    // 往背景上误选了一块后，用减选画笔能把该块干净减去且不破坏圆主体
    const withExtra = new Uint8Array(added);
    for (let y = 2; y < 15; y++) for (let x = 2; x < 15; x++) withExtra[y * w + x] = 255;
    const cleaned = quickSelectStroke(img, w, h, withExtra, [{ x: 8, y: 8 }], {
      mode: 'subtract',
      radius: 3,
      sensitivity: 35,
      gradient: grad,
    });
    expect(cleaned[8 * w + 8]).toBe(0);
    expect(cleaned[4 * w + 4]).toBe(0);
    expect(cleaned[40 * w + 40]).toBe(255);
  });
});

describe('泊松无缝融合（修补工具核心）', () => {
  it('把暗处纹理修补到亮处瑕疵上：边界无接缝，内部纹理起伏保留且自动匹配目标亮度', () => {
    const w = 120;
    const h = 80;
    // 左半边明亮背景 (200, 190, 180) 上有一块黑色瑕疵；右半边较暗区域 (100, 90, 80) 带棋盘状细微纹理 (±10)
    const img = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const at = (y * w + x) * 4;
        const base = x < 60 ? 200 : 100;
        const texture = x >= 60 ? (((x >> 2) + (y >> 2)) & 1 ? 10 : -10) : 0;
        img[at] = base + texture;
        img[at + 1] = base - 10 + texture;
        img[at + 2] = base - 20 + texture;
        img[at + 3] = 255;
      }
    }
    // 瑕疵：左边 (18..42, 28..52) 涂黑
    fillBox(img, w, 18, 28, 42, 52, 10, 10, 10);

    const mask = new Uint8Array(w * h);
    for (let y = 16; y < 54; y++) {
      for (let x = 16; x < 44; x++) mask[y * w + x] = 255;
    }
    // 从右侧暗纹理处 (dx=+60, dy=0) 采样来无缝修补左侧亮背景里的瑕疵
    const result = poissonBlend(img, img, mask, w, h, 60, 0, { mode: 'normal', cycles: 6 });
    expect(result).not.toBeNull();
    const { bounds, rgba } = result!;
    expect(bounds).toEqual({ x: 16, y: 28 - 12, width: 28, height: 38 });

    // 选区中心原本是纯黑 10，现在应自动拉亮到 ~200（接近左侧亮底）同时保留 ±10 的源纹理反差
    const cx = Math.floor(bounds.width / 2);
    const cy = Math.floor(bounds.height / 2);
    const centerR = rgba[(cy * bounds.width + cx) * 4]!;
    expect(centerR).toBeGreaterThan(175);
    expect(centerR).toBeLessThan(225);

    // 紧挨选区左边界的像素与选区外亮底 (200) 过渡平顺（差值极小，无接缝）
    const edgeR = rgba[(cy * bounds.width + 0) * 4]!;
    expect(Math.abs(edgeR - 200)).toBeLessThanOrEqual(16);

    // 源纹理的内部高低反差被保留（最大值 - 最小值应接近源纹理的 ~20）
    let lo = 255;
    let hi = 0;
    for (let py = 6; py < bounds.height - 6; py++) {
      for (let px = 6; px < bounds.width - 6; px++) {
        const r = rgba[(py * bounds.width + px) * 4]!;
        if (r < lo) lo = r;
        if (r > hi) hi = r;
      }
    }
    expect(hi - lo).toBeGreaterThan(12);
  });

  it('选区贴近整张图边缘时不会吸进黑边（Neumann 边界）', () => {
    const w = 40;
    const h = 40;
    const img = solidImage(w, h, 210, 210, 210);
    // 在左上角贴边位置放一个瑕疵块
    fillBox(img, w, 0, 0, 10, 10, 20, 20, 20);
    const mask = new Uint8Array(w * h);
    for (let y = 0; y < 12; y++) for (let x = 0; x < 12; x++) mask[y * w + x] = 255;

    const result = poissonBlend(img, img, mask, w, h, 20, 20);
    expect(result).not.toBeNull();
    // 贴着 (0, 0) 的像素依然接近 210，不会掉黑
    expect(result!.rgba[0]!).toBeGreaterThan(200);
    expect(result!.rgba[3]!).toBe(255);
  });

  it('混合梯度模式（mixed）能同时保留源与目标中更强的纹理', () => {
    const w = 60;
    const h = 60;
    const target = solidImage(w, h, 200, 200, 200);
    // 目标上有一条横向暗纹（y=30）
    fillBox(target, w, 0, 29, w, 31, 130, 130, 130);
    const source = solidImage(w, h, 180, 180, 180);
    // 源上有一条竖向亮纹（x=30）
    fillBox(source, w, 29, 0, 31, h, 240, 240, 240);

    const mask = new Uint8Array(w * h);
    for (let y = 15; y < 45; y++) for (let x = 15; x < 45; x++) mask[y * w + x] = 255;

    const result = poissonBlend(target, source, mask, w, h, 0, 0, { mode: 'mixed', cycles: 6 });
    expect(result).not.toBeNull();
    const { bounds, rgba } = result!;
    // 横向暗纹在 (20, 30) 处比上下暗，竖向亮纹在 (30, 20) 处比左右亮
    const at = (gx: number, gy: number) => rgba[((gy - bounds.y) * bounds.width + (gx - bounds.x)) * 4]!;
    expect(at(20, 30)).toBeLessThan(at(20, 26) - 20);
    expect(at(30, 20)).toBeGreaterThan(at(26, 20) + 20);
  });
});

describe('内容识别填充（多尺度 PatchMatch + 泊松收尾）', () => {
  it('能自动从周围背景采样消除前景水印块并延续水平条纹纹理', () => {
    const w = 100;
    const h = 80;
    const img = new Uint8Array(w * h * 4);
    // 横向双色条纹背景（上浅蓝下亮黄），中间被一块纯黑杂物挡住
    for (let y = 0; y < h; y++) {
      const band = (y >> 3) & 1;
      for (let x = 0; x < w; x++) {
        const at = (y * w + x) * 4;
        img[at] = band ? 225 : 70;
        img[at + 1] = band ? 210 : 150;
        img[at + 2] = band ? 120 : 225;
        img[at + 3] = 255;
      }
    }
    // 杂物块：中间 (40..58, 30..48) 涂成刺眼的洋红
    fillBox(img, w, 40, 30, 58, 48, 250, 10, 180);

    const mask = new Uint8Array(w * h);
    for (let y = 28; y < 50; y++) for (let x = 38; x < 60; x++) mask[y * w + x] = 255;

    const result = contentAwareFill(img, mask, w, h);
    expect(result).not.toBeNull();
    const { bounds, rgba } = result!;
    expect(bounds).toEqual({ x: 38, y: 28, width: 22, height: 22 });

    // 检查杂物中心区域已完全消除洋红，并且上下不同条纹带分别还原出对应底色
    const at = (gx: number, gy: number) => {
      const i = ((gy - bounds.y) * bounds.width + (gx - bounds.x)) * 4;
      return [rgba[i]!, rgba[i + 1]!, rgba[i + 2]!, rgba[i + 3]!] as const;
    };
    // y=35 属于 band=0 (70, 150, 225)，y=43 属于 band=1 (225, 210, 120)
    const blueStripe = at(48, 35);
    const yellowStripe = at(48, 43);
    expect(blueStripe[3]).toBe(255);
    expect(blueStripe[2]).toBeGreaterThan(blueStripe[0] + 60);
    expect(yellowStripe[0]).toBeGreaterThan(yellowStripe[2] + 40);
  });

  it('整图全被选中没有参考像素时安全返回 null', () => {
    const img = solidImage(16, 16, 100, 100, 100);
    const mask = new Uint8Array(16 * 16).fill(255);
    expect(contentAwareFill(img, mask, 16, 16)).toBeNull();
  });
});

describe('HSL 分色、进阶光影与局部调整模型', () => {
  it('HSL 查表在 8 色相锚点精确编码且 0°/360° 首尾连续', () => {
    expect(cleanHsl({ red: { hue: 0, saturation: 0, lightness: 0 } })).toBeUndefined();
    expect(hasHsl({ blue: { hue: 0, saturation: 50, lightness: 0 } })).toBe(true);
    const lut = hslLookupTable({
      red: { hue: 100, saturation: 0, lightness: 0 },
      blue: { hue: 0, saturation: -100, lightness: 50 },
    });
    // 索引 0 (0° 红色)：R 通道 = 255 (+100)
    expect(lut[0]).toBe(255);
    // 索引 255 紧邻 0°：平滑衔接回到红色，R 接近 255
    expect(lut[255 * 4]!).toBeGreaterThan(245);
    // 240° 蓝色在 256 格里约 171：G 饱和度接近 1 (-100)，B 明度接近 192 (+50)
    const blueIdx = Math.round((240 / 360) * 256);
    expect(lut[blueIdx * 4 + 1]!).toBeLessThanOrEqual(5);
    expect(lut[blueIdx * 4 + 2]!).toBeGreaterThan(185);
  });

  it('tone / hsl / detail(vignette) 按节检测和重置互不干扰', () => {
    const fill: ImageFill = {
      type: 'image',
      assetId: 'img',
      fit: 'cover',
      adjust: { ...NO_ADJUSTMENTS, highlights: -40, shadows: 30, vignette: -25 },
      hsl: { green: { hue: 20, saturation: 10, lightness: 0 } },
    };
    expect(imageSectionChanged(fill, 'tone')).toBe(true);
    expect(imageSectionChanged(fill, 'hsl')).toBe(true);
    expect(imageSectionChanged(fill, 'detail')).toBe(true);
    const noTone = resetImageSection(fill, 'tone');
    expect(imageSectionChanged(noTone, 'tone')).toBe(false);
    expect(noTone.adjust?.vignette).toBe(-25);
    expect(imageSectionChanged(noTone, 'hsl')).toBe(true);
    const noHsl = resetImageSection(noTone, 'hsl');
    expect(noHsl.hsl).toBeUndefined();
  });

  it('localAdjustments 的资产收集和文档校验（含上限检查）准确', () => {
    const store = DocStore.create();
    const rect = store.transact('rect', (tx) =>
      tx.create(
        createNode('rect', {
          parent: store.root.id,
          index: 'a0',
          seq: 1,
          size: [100, 100],
          fill: {
            type: 'image',
            assetId: 'orig',
            fit: 'cover',
            hsl: { blue: { hue: 10, saturation: 20, lightness: -10 } },
            localAdjustments: [
              {
                id: 'loc1',
                name: '天空压暗',
                maskAssetId: 'mask1',
                adjust: { ...NO_ADJUSTMENTS, brightness: -20, highlights: -30 },
                lut: { assetId: 'lut1', amount: 50 },
              },
            ],
          },
          stroke: null,
          cornerRadius: 0,
        }),
      ),
    ) as SceneNode;
    expect(assetIdsOf(rect)).toEqual(['orig', 'mask1', 'lut1']);
    expect(() => validateDocument(JSON.parse(JSON.stringify(store.toJSON())))).not.toThrow();

    // 非法色系键 / 超出 16 条局部调整都会被拒绝
    const badHsl = JSON.parse(JSON.stringify(store.toJSON()));
    badHsl.nodes[rect.id].fill.hsl = { cyanish: { hue: 1, saturation: 0, lightness: 0 } };
    expect(() => validateDocument(badHsl)).toThrow(/badNode/);

    const tooMany = JSON.parse(JSON.stringify(store.toJSON()));
    tooMany.nodes[rect.id].fill.localAdjustments = Array.from({ length: 17 }, (_, i) => ({
      id: `l${i}`,
      maskAssetId: 'm',
    }));
    expect(() => validateDocument(tooMany)).toThrow(/badNode/);
  });
});
