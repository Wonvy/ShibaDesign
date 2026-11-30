import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 画应用图标（build/icon.png，1024 × 1024），用 `npm run icon -w @shiba/desktop` 重新生成。
 * 图标就是界面左上角那个标记（apps/web/src/styles.css 的 .brand-mark：强调色的方块，左下角是尖的），
 * 放大了反过来画：蓝底上一个白的标记。用渲染引擎（CanvasKit）画，不用另装画图的工具。
 * 打包时 electron-builder 拿这一张图生成各个系统要的格式（.icns、.ico、各种尺寸的 PNG）。
 *
 * macOS 的图标四周要留白（1024 里图形占 824），圆角由我们自己画；Windows、Linux 用同一张。
 */
const require = createRequire(import.meta.url);
const CanvasKitInit = require('canvaskit-wasm');
const bin = path.dirname(require.resolve('canvaskit-wasm/bin/canvaskit.wasm'));
const ck = await CanvasKitInit({ locateFile: (file) => path.join(bin, file) });

const SIZE = 1024;
const surface = ck.MakeSurface(SIZE, SIZE);
const canvas = surface.getCanvas();
canvas.clear(ck.TRANSPARENT);

// 底：圆角方块，从上到下由浅到深的强调色（#2563eb）
const plate = ck.RRectXY(ck.XYWHRect(100, 100, 824, 824), 186, 186);
const shadow = new ck.Paint();
shadow.setAntiAlias(true);
shadow.setColor(ck.Color(15, 23, 42, 0.28));
const blur = ck.MaskFilter.MakeBlur(ck.BlurStyle.Normal, 14, true);
shadow.setMaskFilter(blur);
canvas.drawRRect(ck.RRectXY(ck.XYWHRect(100, 116, 824, 824), 186, 186), shadow);

const fill = new ck.Paint();
fill.setAntiAlias(true);
const gradient = ck.Shader.MakeLinearGradient(
  [0, 100],
  [0, 924],
  [ck.Color(59, 130, 246, 1), ck.Color(29, 78, 216, 1)],
  [0, 1],
  ck.TileMode.Clamp,
);
fill.setShader(gradient);
canvas.drawRRect(plate, fill);

// 标记：和界面里一样的比例，圆角 5/16，左下角 1/16
const MARK = 400;
const left = (SIZE - MARK) / 2;
const top = (SIZE - MARK) / 2;
const round = (MARK * 5) / 16;
const sharp = MARK / 16;
const mark = new ck.Paint();
mark.setAntiAlias(true);
mark.setColor(ck.WHITE);
// 四个角依次是左上、右上、右下、左下，每个角两个半径
const radii = [round, round, round, round, round, round, sharp, sharp];
canvas.drawRRect(Float32Array.of(left, top, left + MARK, top + MARK, ...radii), mark);

surface.flush();
const image = surface.makeImageSnapshot();
const png = image.encodeToBytes();
const out = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../build/icon.png');
mkdirSync(path.dirname(out), { recursive: true });
writeFileSync(out, png);
console.log(`${out}  ${png.length} 字节`);

// CanvasKit 的对象用完要释放
image.delete();
mark.delete();
gradient.delete();
fill.delete();
blur.delete();
shadow.delete();
surface.delete();
