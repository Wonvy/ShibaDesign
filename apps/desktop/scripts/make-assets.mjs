import { readFileSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 画安装包和网页端要用的全部图标与安装界面图片，放进 build/（打包时 electron-builder 从这里取）以及 apps/web/，
 * 用 `npm run assets -w @shiba/desktop` 重新生成。
 * 基于 3D 柴犬主图 build/icon-source.png，用渲染引擎（CanvasKit）按平台尺寸合成，
 * 文字用 fontsource 的 Inter 和思源黑体，不用另装画图的工具；生成的文件进仓库。
 *
 * - 应用图标：macOS 按系统网格留白、放在浅白圆角底板上（icon.png、icon.icns），Windows（icon.ico）和网页（favicon.ico）
 *   统一生成标准多尺寸 ICO（16~128 为 32 位 BMP 含透明遮罩，256 为 PNG，确保 NSIS 安装/卸载程序与 Windows 外壳兼容），
 *   Linux 使用透明底多尺寸 PNG（icons/*.png），同时输出网页端图标（apps/web/public/icon.png、apps/web/src/assets/app-icon.png）
 * - .shiba 文件的图标：折了角的白纸，中间是 3D 柴犬图标（document.icns、document.ico；Linux 用系统自带文档图标）
 * - Windows 安装程序的图片：欢迎页、完成页左边的竖条（installerSidebar.bmp，164 × 314），其他页右上角的小图（installerHeader.bmp，150 × 57）
 * - macOS 的 dmg 窗口背景（background.png 和两倍图 background@2x.png，640 × 400）：箭头和中英两句"拖到应用程序文件夹"
 *
 * 安装程序的图片上不写产品以外的文字（安装程序的文字由它自己按系统语言换），dmg 的背景换不了语言，中英文都写上。
 */

const require = createRequire(import.meta.url);
const CanvasKitInit = require('canvaskit-wasm');
const bin = path.dirname(require.resolve('canvaskit-wasm/bin/canvaskit.wasm'));
const ck = await CanvasKitInit({ locateFile: (file) => path.join(bin, file) });

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const out = path.resolve(scriptsDir, '../build');
const webRoot = path.resolve(scriptsDir, '../../web');
mkdirSync(out, { recursive: true });

const mascotBytes = readFileSync(path.join(out, 'icon-source.png'));
const mascot = ck.MakeImageFromEncoded(mascotBytes);
if (!mascot) {
  throw new Error('无法解码 build/icon-source.png');
}

const BLUE_LIGHT = [59, 130, 246];
const BLUE = [37, 99, 235];
const BLUE_DARK = [29, 78, 216];
const color = ([r, g, b], a = 1) => ck.Color(r, g, b, a);

// ───────────── 画布和输出格式 ─────────────

/** 在 width × height 的透明画布上画，返回 RGBA 像素和 PNG。draw 拿到的 canvas 已经按 scale 放大 */
function render(width, height, draw, scale = 1) {
  const surface = ck.MakeSurface(width, height);
  const canvas = surface.getCanvas();
  canvas.clear(ck.TRANSPARENT);
  canvas.save();
  canvas.scale(scale, scale);
  draw(canvas);
  canvas.restore();
  surface.flush();
  const image = surface.makeImageSnapshot();
  const png = image.encodeToBytes();
  const pixels = image.readPixels(0, 0, {
    width,
    height,
    colorType: ck.ColorType.RGBA_8888,
    alphaType: ck.AlphaType.Unpremul,
    colorSpace: ck.ColorSpace.SRGB,
  });
  image.delete();
  surface.delete();
  return { width, height, png: Buffer.from(png), rgba: Buffer.from(pixels) };
}

/** 24 位、不压缩的 BMP（NSIS 只认这种），透明的地方垫白 */
function bmp({ width, height, rgba }) {
  const row = Math.ceil((width * 3) / 4) * 4;
  const size = 54 + row * height;
  const file = Buffer.alloc(size);
  file.write('BM', 0, 'ascii');
  file.writeUInt32LE(size, 2);
  file.writeUInt32LE(54, 10);
  file.writeUInt32LE(40, 14);
  file.writeInt32LE(width, 18);
  file.writeInt32LE(height, 22);
  file.writeUInt16LE(1, 26);
  file.writeUInt16LE(24, 28);
  file.writeUInt32LE(row * height, 34);
  file.writeInt32LE(2835, 38);
  file.writeInt32LE(2835, 42);
  for (let y = 0; y < height; y++) {
    // BMP 从下往上存
    const target = 54 + (height - 1 - y) * row;
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const a = rgba[i + 3] / 255;
      const over = (c) => Math.round(c * a + 255 * (1 - a));
      file[target + x * 3] = over(rgba[i + 2]);
      file[target + x * 3 + 1] = over(rgba[i + 1]);
      file[target + x * 3 + 2] = over(rgba[i]);
    }
  }
  return file;
}

/**
 * Windows 的 .ico：每个尺寸一张。256 的放 PNG（Vista 以后都认），小的放 32 位 BMP（带透明，老的工具、NSIS 也认）
 */
function ico(images) {
  const entries = images.map((image) => {
    if (image.width >= 256) return image.png;
    const { width, height, rgba } = image;
    const maskRow = Math.ceil(width / 32) * 4;
    const mask = maskRow * height;
    const data = Buffer.alloc(40 + width * height * 4 + mask);
    data.writeUInt32LE(40, 0);
    data.writeInt32LE(width, 4);
    // 高度写两倍：后面还有一层 1-bit AND 透明遮罩
    data.writeInt32LE(height * 2, 8);
    data.writeUInt16LE(1, 12);
    data.writeUInt16LE(32, 14);
    data.writeUInt32LE(width * height * 4 + mask, 20);
    const maskStart = 40 + width * height * 4;
    for (let y = 0; y < height; y++) {
      const target = 40 + (height - 1 - y) * width * 4;
      const maskTarget = maskStart + (height - 1 - y) * maskRow;
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;
        data[target + x * 4] = rgba[i + 2];
        data[target + x * 4 + 1] = rgba[i + 1];
        data[target + x * 4 + 2] = rgba[i];
        data[target + x * 4 + 3] = rgba[i + 3];
        if (rgba[i + 3] === 0) {
          data[maskTarget + (x >> 3)] |= 0x80 >> (x & 7);
        }
      }
    }
    return data;
  });
  const header = Buffer.alloc(6 + 16 * images.length);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  let offset = header.length;
  images.forEach((image, index) => {
    const at = 6 + index * 16;
    header[at] = image.width >= 256 ? 0 : image.width;
    header[at + 1] = image.height >= 256 ? 0 : image.height;
    header.writeUInt16LE(1, at + 4);
    header.writeUInt16LE(32, at + 6);
    header.writeUInt32LE(entries[index].length, at + 8);
    header.writeUInt32LE(offset, at + 12);
    offset += entries[index].length;
  });
  return Buffer.concat([header, ...entries]);
}

/**
 * macOS 的 .icns：每一项是"类型 + 长度 + 数据"。类型和像素尺寸的对应见下面 ICNS_TYPES，和苹果的 iconutil 写的一样：
 * 16、32 的一倍图（ic04、ic05）存成按通道压缩的 ARGB，别的存 PNG（16、32 存 PNG 的写法 icp4、icp5 系统读出来是花的）
 */
const ICNS_TYPES = [
  ['ic04', 16],
  ['ic05', 32],
  ['ic11', 32],
  ['ic12', 64],
  ['ic07', 128],
  ['ic13', 256],
  ['ic08', 256],
  ['ic14', 512],
  ['ic09', 512],
  ['ic10', 1024],
];

/** icns 的 ARGB：'ARGB' 后面依次是 A、R、G、B 四个通道，每个通道按 icns 的游程编码压 */
function icnsArgb({ width, height, rgba }) {
  const parts = [Buffer.from('ARGB', 'ascii')];
  for (const channel of [3, 0, 1, 2]) {
    const values = [];
    for (let i = 0; i < width * height; i++) values.push(rgba[i * 4 + channel]);
    const encoded = [];
    let i = 0;
    while (i < values.length) {
      let run = 1;
      while (i + run < values.length && values[i + run] === values[i] && run < 130) run++;
      if (run >= 3) {
        // 一段重复：控制字节 0x80 + (次数 - 3)
        encoded.push(0x80 + run - 3, values[i]);
        i += run;
        continue;
      }
      // 一段原样：控制字节 (个数 - 1)，最多 128 个，遇到三个以上一样的就停
      const start = i;
      while (i < values.length && i - start < 128) {
        if (i + 2 < values.length && values[i] === values[i + 1] && values[i] === values[i + 2]) break;
        i++;
      }
      encoded.push(i - start - 1, ...values.slice(start, i));
    }
    parts.push(Buffer.from(encoded));
  }
  return Buffer.concat(parts);
}

function icns(imageAt) {
  const parts = ICNS_TYPES.map(([type, size]) => {
    const image = imageAt(size);
    const data = type === 'ic04' || type === 'ic05' ? icnsArgb(image) : image.png;
    const head = Buffer.alloc(8);
    head.write(type, 0, 'ascii');
    head.writeUInt32BE(data.length + 8, 4);
    return Buffer.concat([head, data]);
  });
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(8);
  head.write('icns', 0, 'ascii');
  head.writeUInt32BE(body.length + 8, 4);
  return Buffer.concat([head, body]);
}

// ───────────── 字 ─────────────

const fonts = ck.TypefaceFontProvider.Make();
const fontFile = (pkg, name) =>
  readFileSync(path.join(path.dirname(require.resolve(`${pkg}/package.json`)), 'files', name));

/** Inter 的拉丁字母分片 */
for (const weight of [400, 600]) {
  fonts.registerFont(fontFile('@fontsource/inter', `inter-latin-${weight}-normal.woff2`), 'Inter');
}

/**
 * 思源黑体按字切成了一百多片：只载入这些字所在的那几片。每一片单独起一个名字，排版时挨个往后找：
 * 几片用同一个名字的话，同样粗细的只认得一片，别的片里的字会变成方块
 */
const fallbackFamilies = [];
function loadChinese(text) {
  const ranges = require('@fontsource/noto-sans-sc/unicode.json');
  const wanted = new Set([...text].map((ch) => ch.codePointAt(0)).filter((code) => code > 0x7f));
  const chunks = new Set();
  for (const [key, range] of Object.entries(ranges)) {
    for (const part of range.split(',')) {
      const [from, to] = part
        .trim()
        .replace(/^U\+/i, '')
        .split('-')
        .map((hex) => parseInt(hex, 16));
      for (const code of wanted) if (code >= from && code <= (to ?? from)) chunks.add(key.replace(/[[\]]/g, ''));
    }
  }
  for (const chunk of chunks) {
    const family = `Noto Sans SC ${chunk}`;
    fonts.registerFont(fontFile('@fontsource/noto-sans-sc', `noto-sans-sc-${chunk}-400-normal.woff2`), family);
    fallbackFamilies.push(family);
  }
}

/** 一行字，按 align 对齐到 x（left / center / right），y 是第一行的顶 */
function text(canvas, content, { x, y, width, size, weight = 400, rgb, alpha = 1, align = 'center' }) {
  const style = new ck.ParagraphStyle({
    textStyle: {
      color: color(rgb, alpha),
      fontFamilies: ['Inter', ...fallbackFamilies],
      fontSize: size,
      fontStyle: { weight: { value: weight } },
    },
    textAlign: { left: ck.TextAlign.Left, center: ck.TextAlign.Center, right: ck.TextAlign.Right }[align],
  });
  const builder = ck.ParagraphBuilder.MakeFromFontProvider(style, fonts);
  builder.addText(content);
  const paragraph = builder.build();
  paragraph.layout(width);
  canvas.drawParagraph(paragraph, x, y);
  paragraph.delete();
  builder.delete();
}

// ───────────── 图形 ─────────────

function paint(setup) {
  const p = new ck.Paint();
  p.setAntiAlias(true);
  setup(p);
  return p;
}

/** 从上到下的蓝色渐变 */
function blueGradient(top, bottom, from = BLUE_LIGHT, to = BLUE_DARK) {
  return ck.Shader.MakeLinearGradient([0, top], [0, bottom], [color(from), color(to)], [0, 1], ck.TileMode.Clamp);
}

/** 绘制 3D 柴犬主图，保持透明通道并以线性+Mipmap 采样平滑缩放到指定正方形区域 */
function drawMascot(canvas, x, y, size) {
  canvas.drawImageRectOptions(
    mascot,
    [0, 0, mascot.width(), mascot.height()],
    [x, y, x + size, y + size],
    ck.FilterMode.Linear,
    ck.MipmapMode.Linear,
    null,
  );
}

/**
 * 应用图标，画在 1024 × 1024 的坐标里。
 * mac：按 macOS 的网格，底板 824 见方、四周留 100，浅白圆角底板配淡灰边框与柔和投影，让主图在浅色与深色程序坞都清楚；
 * 别的系统：保持透明背景，1:1 铺满用户提供的紧凑主图，避免小尺寸额外缩边
 */
function drawAppIcon(canvas, { mac }) {
  if (!mac) {
    drawMascot(canvas, 0, 0, 1024);
    return;
  }
  const inset = 100;
  const side = 1024 - inset * 2;
  const radius = 186;
  const blur = ck.MaskFilter.MakeBlur(ck.BlurStyle.Normal, 14, true);
  const shadow = paint((p) => {
    p.setColor(ck.Color(15, 23, 42, 0.24));
    p.setMaskFilter(blur);
  });
  canvas.drawRRect(ck.RRectXY(ck.XYWHRect(inset, inset + 16, side, side), radius, radius), shadow);
  const gradient = ck.Shader.MakeLinearGradient(
    [0, inset],
    [0, inset + side],
    [color([255, 255, 255]), color([241, 245, 249])],
    [0, 1],
    ck.TileMode.Clamp,
  );
  const plate = paint((p) => p.setShader(gradient));
  canvas.drawRRect(ck.RRectXY(ck.XYWHRect(inset, inset, side, side), radius, radius), plate);
  const border = paint((p) => {
    p.setStyle(ck.PaintStyle.Stroke);
    p.setStrokeWidth(2);
    p.setColor(ck.Color(15, 23, 42, 0.08));
  });
  canvas.drawRRect(ck.RRectXY(ck.XYWHRect(inset + 1, inset + 1, side - 2, side - 2), radius - 1, radius - 1), border);
  drawMascot(canvas, 168, 168, 688);
  for (const object of [blur, shadow, gradient, plate, border]) object.delete();
}

/** .shiba 文件的图标：折了右上角的白纸，中间是 3D 柴犬图标。1024 坐标 */
function drawDocumentIcon(canvas, { small = false }) {
  const left = small ? 150 : 186;
  const right = 1024 - left;
  const top = small ? 40 : 72;
  const bottom = 1024 - top;
  const fold = small ? 230 : 200;
  const radius = 28;
  const builder = new ck.PathBuilder();
  builder.moveTo(left + radius, top);
  builder.lineTo(right - fold, top);
  builder.lineTo(right, top + fold);
  builder.lineTo(right, bottom - radius);
  builder.quadTo(right, bottom, right - radius, bottom);
  builder.lineTo(left + radius, bottom);
  builder.quadTo(left, bottom, left, bottom - radius);
  builder.lineTo(left, top + radius);
  builder.quadTo(left, top, left + radius, top);
  builder.close();
  const page = builder.detach();
  builder.delete();
  if (!small) {
    const blur = ck.MaskFilter.MakeBlur(ck.BlurStyle.Normal, 10, true);
    const shadow = paint((p) => {
      p.setColor(ck.Color(15, 23, 42, 0.22));
      p.setMaskFilter(blur);
    });
    canvas.save();
    canvas.translate(0, 10);
    canvas.drawPath(page, shadow);
    canvas.restore();
    shadow.delete();
    blur.delete();
  }
  const white = paint((p) => p.setColor(color([255, 255, 255])));
  canvas.drawPath(page, white);
  const edge = paint((p) => {
    p.setStyle(ck.PaintStyle.Stroke);
    p.setStrokeWidth(small ? 28 : 6);
    p.setColor(color([203, 213, 225]));
  });
  canvas.drawPath(page, edge);
  // 折起来的角
  const cornerBuilder = new ck.PathBuilder();
  cornerBuilder.moveTo(right - fold, top);
  cornerBuilder.lineTo(right - fold, top + fold - radius);
  cornerBuilder.quadTo(right - fold, top + fold, right - fold + radius, top + fold);
  cornerBuilder.lineTo(right, top + fold);
  cornerBuilder.close();
  const corner = cornerBuilder.detach();
  cornerBuilder.delete();
  const flap = paint((p) => p.setColor(color([226, 232, 240])));
  canvas.drawPath(corner, flap);
  canvas.drawPath(corner, edge);
  const size = small ? 480 : 420;
  drawMascot(canvas, (1024 - size) / 2, small ? 370 : 410, size);
  for (const object of [page, corner, white, edge, flap]) object.delete();
}

/** 在设计稿里拖动一条曲线的样子：控制柄、锚点。安装程序竖条上的装饰 */
function drawCurveMotif(canvas, points, { stroke, handle, width }) {
  const [p0, c1, c2, p1] = points;
  const curveBuilder = new ck.PathBuilder();
  curveBuilder.moveTo(...p0);
  curveBuilder.cubicTo(...c1, ...c2, ...p1);
  const curve = curveBuilder.detach();
  curveBuilder.delete();
  const line = paint((p) => {
    p.setStyle(ck.PaintStyle.Stroke);
    p.setStrokeWidth(width);
    p.setColor(stroke);
    p.setStrokeCap(ck.StrokeCap.Round);
  });
  canvas.drawPath(curve, line);
  const thin = paint((p) => {
    p.setStyle(ck.PaintStyle.Stroke);
    p.setStrokeWidth(width / 2);
    p.setColor(handle);
  });
  canvas.drawLine(...p0, ...c1, thin);
  canvas.drawLine(...p1, ...c2, thin);
  const dot = paint((p) => p.setColor(handle));
  for (const [x, y] of [c1, c2]) canvas.drawCircle(x, y, width * 1.6, dot);
  const anchorFill = paint((p) => p.setColor(ck.WHITE));
  for (const [x, y] of [p0, p1]) {
    const s = width * 2.4;
    canvas.drawRect(ck.XYWHRect(x - s, y - s, s * 2, s * 2), anchorFill);
    canvas.drawRect(ck.XYWHRect(x - s, y - s, s * 2, s * 2), thin);
  }
  for (const object of [curve, line, thin, dot, anchorFill]) object.delete();
}

// ───────────── 各个文件 ─────────────

const written = [];
function save(name, data) {
  writeFileSync(path.join(out, name), data);
  written.push(`${name}  ${data.length} 字节`);
}

function saveWeb(relPath, data) {
  const target = path.join(webRoot, relPath);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, data);
  written.push(`../web/${relPath}  ${data.length} 字节`);
}

// 所有平台与应用图标均由 build/icon-source.png 统一合成，ICO 小尺寸写 32 位 BMP 兼容 NSIS 与 Windows 外壳
const appIcon = (size, mac) => render(size, size, (canvas) => drawAppIcon(canvas, { mac }), size / 1024);
const documentIcon = (size) =>
  render(size, size, (canvas) => drawDocumentIcon(canvas, { small: size <= 48 }), size / 1024);

save('icon.png', appIcon(1024, true).png);
save(
  'icon.icns',
  icns((size) => appIcon(size, true)),
);
const appIco = ico([16, 24, 32, 48, 64, 128, 256].map((size) => appIcon(size, false)));
save('icon.ico', appIco);
rmSync(path.join(out, 'icons'), { recursive: true, force: true });
mkdirSync(path.join(out, 'icons'));
for (const size of [16, 24, 32, 48, 64, 128, 256, 512, 1024]) {
  save(`icons/${size}x${size}.png`, appIcon(size, false).png);
}

// 网页端与标题栏图标
saveWeb('public/favicon.ico', appIco);
saveWeb('public/icon.png', appIcon(256, false).png);
saveWeb('src/assets/app-icon.png', appIcon(64, false).png);

save('document.icns', icns(documentIcon));
save('document.ico', ico([16, 24, 32, 48, 64, 128, 256].map(documentIcon)));

// 安装程序左边的竖条：蓝色渐变，上面是白色圆角徽章里的 3D 柴犬图标和名字，下面一条正在编辑的曲线
const sidebar = render(164, 314, (canvas) => {
  const gradient = ck.Shader.MakeLinearGradient(
    [0, 0],
    [164, 314],
    [color(BLUE_LIGHT), color(BLUE), color([30, 64, 175])],
    [0, 0.5, 1],
    ck.TileMode.Clamp,
  );
  const background = paint((p) => p.setShader(gradient));
  canvas.drawRect(ck.XYWHRect(0, 0, 164, 314), background);
  // 几块很淡的方块，像画布上散着的对象
  const faint = paint((p) => p.setColor(ck.Color(255, 255, 255, 0.07)));
  canvas.drawRRect(ck.RRectXY(ck.XYWHRect(-26, 150, 92, 92), 22, 22), faint);
  canvas.drawCircle(150, 96, 44, faint);
  canvas.drawRRect(ck.RRectXY(ck.XYWHRect(108, 262, 70, 70), 16, 16), faint);
  drawCurveMotif(
    canvas,
    [
      [22, 252],
      [56, 196],
      [104, 300],
      [142, 226],
    ],
    { stroke: ck.Color(255, 255, 255, 0.85), handle: ck.Color(255, 255, 255, 0.55), width: 2 },
  );
  const badgeBlur = ck.MaskFilter.MakeBlur(ck.BlurStyle.Normal, 4, true);
  const badgeShadow = paint((p) => {
    p.setColor(ck.Color(15, 23, 42, 0.2));
    p.setMaskFilter(badgeBlur);
  });
  canvas.drawRRect(ck.RRectXY(ck.XYWHRect(46, 33, 72, 72), 18, 18), badgeShadow);
  const white = paint((p) => p.setColor(ck.WHITE));
  canvas.drawRRect(ck.RRectXY(ck.XYWHRect(46, 30, 72, 72), 18, 18), white);
  drawMascot(canvas, 52, 36, 60);
  text(canvas, 'ShibaDesign', { x: 0, y: 114, width: 164, size: 17, weight: 600, rgb: [255, 255, 255] });
  for (const object of [gradient, background, faint, badgeBlur, badgeShadow, white]) object.delete();
});
save('installerSidebar.bmp', bmp(sidebar));

// 安装程序其他页右上角：白底上一个 3D 柴犬小图标
const header = render(150, 57, (canvas) => {
  const white = paint((p) => p.setColor(ck.WHITE));
  canvas.drawRect(ck.XYWHRect(0, 0, 150, 57), white);
  drawMascot(canvas, 98, 6.5, 44);
  white.delete();
});
save('installerHeader.bmp', bmp(header));

// dmg 的窗口背景：两个图标的位置见 electron-builder.yml 的 dmg.contents（这里的 ICON_LEFT、ICON_RIGHT、ICON_Y）
const DMG = { width: 640, height: 400 };
const ICON_LEFT = 180;
const ICON_RIGHT = 460;
const ICON_Y = 190;
const LINE_EN = 'Drag ShibaDesign to the Applications folder to install';
const LINE_ZH = '把 ShibaDesign 拖到“应用程序”文件夹，就安装好了';
loadChinese(LINE_ZH);
function drawDmgBackground(canvas) {
  const gradient = ck.Shader.MakeLinearGradient(
    [0, 0],
    [0, DMG.height],
    [color([248, 250, 252]), color([238, 242, 255])],
    [0, 1],
    ck.TileMode.Clamp,
  );
  const background = paint((p) => p.setShader(gradient));
  canvas.drawRect(ck.XYWHRect(0, 0, DMG.width, DMG.height), background);
  // 很淡的点阵，像画布的网格
  const dots = paint((p) => p.setColor(ck.Color(100, 116, 139, 0.12)));
  for (let x = 20; x < DMG.width; x += 24) for (let y = 20; y < DMG.height; y += 24) canvas.drawCircle(x, y, 1, dots);
  // 两个图标之间的箭头：一段弯的线加箭头
  const from = [ICON_LEFT + 78, ICON_Y - 6];
  const to = [ICON_RIGHT - 82, ICON_Y - 6];
  const arrowBuilder = new ck.PathBuilder();
  arrowBuilder.moveTo(...from);
  arrowBuilder.cubicTo(from[0] + 40, from[1] - 34, to[0] - 40, to[1] - 34, ...to);
  const arrow = arrowBuilder.detach();
  arrowBuilder.delete();
  const stroke = paint((p) => {
    p.setStyle(ck.PaintStyle.Stroke);
    p.setStrokeWidth(3);
    p.setStrokeCap(ck.StrokeCap.Round);
    p.setStrokeJoin(ck.StrokeJoin.Round);
    p.setColor(color(BLUE));
    p.setPathEffect(ck.PathEffect.MakeDash([2, 9], 0));
  });
  canvas.drawPath(arrow, stroke);
  const headBuilder = new ck.PathBuilder();
  headBuilder.moveTo(to[0] - 14, to[1] - 12);
  headBuilder.lineTo(to[0] + 2, to[1] + 1);
  headBuilder.lineTo(to[0] - 16, to[1] + 6);
  const head = headBuilder.detach();
  headBuilder.delete();
  const solidStroke = paint((p) => {
    p.setStyle(ck.PaintStyle.Stroke);
    p.setStrokeWidth(3);
    p.setStrokeCap(ck.StrokeCap.Round);
    p.setStrokeJoin(ck.StrokeJoin.Round);
    p.setColor(color(BLUE));
  });
  canvas.drawPath(head, solidStroke);
  text(canvas, LINE_EN, { x: 0, y: 306, width: DMG.width, size: 13, weight: 600, rgb: [51, 65, 85] });
  text(canvas, LINE_ZH, { x: 0, y: 328, width: DMG.width, size: 12.5, rgb: [100, 116, 139] });
  for (const object of [gradient, background, dots, arrow, stroke, head, solidStroke]) object.delete();
}
save('background.png', render(DMG.width, DMG.height, drawDmgBackground).png);
save('background@2x.png', render(DMG.width * 2, DMG.height * 2, drawDmgBackground, 2).png);

mascot.delete();
fonts.delete();
console.log(written.join('\n'));
