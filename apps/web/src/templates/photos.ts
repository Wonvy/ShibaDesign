import type { Asset } from '@shiba/core';

/**
 * 模板用的图片素材：用程序画出来的风景（渐变的天空、太阳、几层远近的山、湖面的倒影），是我们自己画的，
 * 许可没有问题，也不用随包带图片文件。按固定的种子画，每次一样。要用浏览器的画布，只能在浏览器里画
 * （Node 里跑的单元测试只检查文档，不画图）。
 */

export interface PhotoSpec {
  id: string;
  seed: number;
  sky: [string, string];
  sun: string;
  /** 从远到近几层山的颜色 */
  hills: string[];
  water: string;
}

export const PHOTOS: readonly PhotoSpec[] = [
  {
    id: 'tpl-photo-dawn',
    seed: 11,
    sky: ['#fcd5ce', '#9ec5f8'],
    sun: '#fff4d6',
    hills: ['#a8b9d8', '#7f93bd', '#566b99', '#33456e'],
    water: '#8fb2e6',
  },
  {
    id: 'tpl-photo-noon',
    seed: 23,
    sky: ['#e8f6ff', '#4ea3e8'],
    sun: '#ffffff',
    hills: ['#9fd0b5', '#6db58f', '#3f8f68', '#22603f'],
    water: '#5fa8d6',
  },
  {
    id: 'tpl-photo-dusk',
    seed: 37,
    sky: ['#ffb36b', '#5a2a6e'],
    sun: '#ffe3a3',
    hills: ['#b0607a', '#7d3f63', '#4e2850', '#2a1636'],
    water: '#8c4a6e',
  },
];

/** 固定种子的随机数（mulberry32） */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 一条山脊线：中点位移，每层细分一次起伏减半 */
function ridge(rand: () => number, width: number, base: number, rough: number): number[] {
  const steps = 128;
  const ys = new Array<number>(steps + 1).fill(base);
  ys[0] = base + (rand() - 0.5) * rough;
  ys[steps] = base + (rand() - 0.5) * rough;
  let span = steps;
  let amp = rough;
  while (span > 1) {
    const half = span / 2;
    for (let i = half; i < steps; i += span) {
      ys[i] = (ys[i - half]! + ys[i + half]!) / 2 + (rand() - 0.5) * amp;
    }
    span = half;
    amp *= 0.55;
  }
  return ys.map((y, i) => (i / steps) * width).flatMap((x, i) => [x, ys[i]!]);
}

/** 画一张风景，返回 JPEG 的字节 */
export function paintPhoto(spec: PhotoSpec, width = 1600, height = 1000): Uint8Array | null {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const rand = random(spec.seed);
  const horizon = height * 0.68;

  // 天空
  const sky = ctx.createLinearGradient(0, horizon, 0, 0);
  sky.addColorStop(0, spec.sky[0]);
  sky.addColorStop(1, spec.sky[1]);
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, width, height);

  // 太阳和光晕
  const sx = width * (0.25 + rand() * 0.5);
  const sy = horizon * (0.45 + rand() * 0.25);
  const glow = ctx.createRadialGradient(sx, sy, 0, sx, sy, height * 0.45);
  glow.addColorStop(0, `${spec.sun}cc`);
  glow.addColorStop(1, `${spec.sun}00`);
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = spec.sun;
  ctx.beginPath();
  ctx.arc(sx, sy, height * 0.06, 0, Math.PI * 2);
  ctx.fill();

  // 几层山：远的浅、起伏小、靠上，近的深、起伏大
  spec.hills.forEach((color, i) => {
    const depth = i / Math.max(1, spec.hills.length - 1);
    const base = horizon - height * (0.22 - depth * 0.16);
    const points = ridge(rand, width, base, height * (0.12 + depth * 0.12));
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(0, height);
    for (let k = 0; k < points.length; k += 2) ctx.lineTo(points[k]!, Math.min(points[k + 1]!, horizon));
    ctx.lineTo(width, height);
    ctx.closePath();
    ctx.fill();
  });

  // 湖面：倒影是上面画好的东西翻过来、压暗、加几条横的波光
  ctx.save();
  ctx.globalAlpha = 0.55;
  ctx.translate(0, horizon * 2);
  ctx.scale(1, -1);
  ctx.drawImage(canvas, 0, 0, width, horizon, 0, 0, width, horizon);
  ctx.restore();
  const water = ctx.createLinearGradient(0, horizon, 0, height);
  water.addColorStop(0, `${spec.water}88`);
  water.addColorStop(1, `${spec.water}ee`);
  ctx.fillStyle = water;
  ctx.fillRect(0, horizon, width, height - horizon);
  ctx.strokeStyle = 'rgba(255,255,255,0.18)';
  ctx.lineWidth = 2;
  for (let i = 0; i < 40; i++) {
    const y = horizon + 8 + rand() * (height - horizon - 16);
    const x = rand() * width;
    const len = 30 + rand() * 160;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x + len, y);
    ctx.stroke();
  }

  const url = canvas.toDataURL('image/jpeg', 0.86);
  const binary = atob(url.slice(url.indexOf(',') + 1));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** 模板用到的几张图（画不出来的跳过：文档里还是那几个图片填充，显示成缺图的灰色） */
export function paintPhotos(): Asset[] {
  if (typeof document === 'undefined') return [];
  return PHOTOS.flatMap((spec) => {
    const bytes = paintPhoto(spec);
    return bytes
      ? [{ meta: { id: spec.id, mime: 'image/jpeg', width: 1600, height: 1000, size: bytes.byteLength }, bytes }]
      : [];
  });
}
