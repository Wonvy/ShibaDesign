import type { Blender, Canvas, CanvasKit, RuntimeEffect, Shader } from 'canvaskit-wasm';
import type { ExtraBlendMode, Rect } from '@shiba/core';

/**
 * Photoshop 独有的混合模式（见 core 的 EXTRA_BLEND_MODES）。Skia 只有标准的 16 种，这几种用自定义的混合着色器（blender）做：
 * 对象先画进一个单独的层，合回去的时候用它和下面的东西混合。公式按 Photoshop 的说明（Adobe 的混合模式文档）：
 *
 * - 线性加深：底 + 混 − 1；线性减淡（添加）：底 + 混；减去：底 − 混；划分：底 ÷ 混（都夹在 0 到 1）
 * - 亮光：混 ≤ 0.5 时按 2 × 混做颜色加深，否则按 2 × 混 − 1 做颜色减淡；线性光：底 + 2 × 混 − 1；
 *   点光：混 ≤ 0.5 时取 min(底, 2 × 混)，否则取 max(底, 2 × 混 − 1)；实色混合：底 + 混 ≥ 1 时是 1，否则 0
 * - 深色、浅色：比较两种颜色三个通道加起来的大小，取小的（大的）那个颜色，不按通道分开比
 *
 * 颜色先去掉预乘再混合，再按标准的合成公式合起来：结果 = 混 × (1 − 底的透明度) + 底 × (1 − 混的透明度) + 两者都有的地方的混合结果，
 * 和 W3C 合成规范里分离式混合模式的做法一样，所以半透明、边缘的抗锯齿都和标准模式一样处理。
 *
 * 溶解不是逐像素的公式，而是按透明度随机地留下或去掉像素：层里画完对象以后，再盖一个噪点矩形，
 * 用一个只看噪点和层里透明度的混合着色器把层改成"噪点小于透明度的像素完全不透明，其余透明"，再正常合回去。
 * 噪点按本地坐标的整数格子取（一个文档单位一格），所以放大时颗粒跟着变大，和 Photoshop 里放大看溶解的样子一样。
 */

const BLEND_SKSL = `
uniform float mode;

half sum3(half3 c) { return c.r + c.g + c.b; }

half burn(half b, half s) {
  if (b >= 1.0) return 1.0;
  if (s <= 0.0) return 0.0;
  return 1.0 - min(1.0, (1.0 - b) / s);
}

half dodge(half b, half s) {
  if (b <= 0.0) return 0.0;
  if (s >= 1.0) return 1.0;
  return min(1.0, b / (1.0 - s));
}

half vivid(half b, half s) { return s <= 0.5 ? burn(b, 2.0 * s) : dodge(b, 2.0 * s - 1.0); }

half pin(half b, half s) { return s <= 0.5 ? min(b, 2.0 * s) : max(b, 2.0 * s - 1.0); }

half divide(half b, half s) {
  if (s <= 0.0) return b <= 0.0 ? 0.0 : 1.0;
  return min(1.0, b / s);
}

half3 mixColor(half3 s, half3 b) {
  if (mode < 0.5) return max(b + s - 1.0, half3(0));
  if (mode < 1.5) return sum3(s) < sum3(b) ? s : b;
  if (mode < 2.5) return min(b + s, half3(1));
  if (mode < 3.5) return sum3(s) > sum3(b) ? s : b;
  if (mode < 4.5) return half3(vivid(b.r, s.r), vivid(b.g, s.g), vivid(b.b, s.b));
  if (mode < 5.5) return clamp(b + 2.0 * s - 1.0, 0.0, 1.0);
  if (mode < 6.5) return half3(pin(b.r, s.r), pin(b.g, s.g), pin(b.b, s.b));
  if (mode < 7.5) return step(half3(1.0), b + s);
  if (mode < 8.5) return max(b - s, half3(0));
  return half3(divide(b.r, s.r), divide(b.g, s.g), divide(b.b, s.b));
}

half4 main(half4 src, half4 dst) {
  half3 s = src.a > 0.0 ? src.rgb / src.a : half3(0);
  half3 b = dst.a > 0.0 ? dst.rgb / dst.a : half3(0);
  half3 r = mixColor(s, b);
  half3 rgb = src.rgb * (1.0 - dst.a) + dst.rgb * (1.0 - src.a) + src.a * dst.a * r;
  return half4(rgb, src.a + dst.a * (1.0 - src.a));
}
`;

/** 溶解：每个整数格子一个 0 到 1 的伪随机数，放在红色通道里 */
const NOISE_SKSL = `
half4 main(float2 p) {
  float2 c = floor(p);
  float n = fract(sin(dot(c, float2(12.9898, 78.233))) * 43758.5453);
  return half4(half(n), 0.0, 0.0, 1.0);
}
`;

/** 溶解：src 是噪点，dst 是层里画好的对象。噪点小于（透明度 × 不透明度）的像素留下、改成完全不透明，其余去掉 */
const DISSOLVE_SKSL = `
uniform float opacity;
half4 main(half4 src, half4 dst) {
  float a = float(dst.a) * opacity;
  if (dst.a <= 0.0 || float(src.r) >= a) return half4(0);
  return half4(dst.rgb / dst.a, 1.0);
}
`;

const MODE_INDEX: Record<Exclude<ExtraBlendMode, 'dissolve'>, number> = {
  'linear-burn': 0,
  'darker-color': 1,
  'linear-dodge': 2,
  'lighter-color': 3,
  'vivid-light': 4,
  'linear-light': 5,
  'pin-light': 6,
  'hard-mix': 7,
  subtract: 8,
  divide: 9,
};

interface Effects {
  blend: RuntimeEffect | null;
  noise: RuntimeEffect | null;
  dissolve: RuntimeEffect | null;
  blenders: Map<string, Blender>;
}

/** 每个 CanvasKit 实例编译一次。编译失败时是 null（不该发生），这时按正常模式画 */
const compiled = new WeakMap<CanvasKit, Effects>();

function effectsFor(ck: CanvasKit): Effects {
  let effects = compiled.get(ck);
  if (!effects) {
    const report = (error: string): void => console.error(`[shiba] 混合模式着色器编译失败：${error}`);
    effects = {
      blend: ck.RuntimeEffect.MakeForBlender(BLEND_SKSL, report),
      noise: ck.RuntimeEffect.Make(NOISE_SKSL, report),
      dissolve: ck.RuntimeEffect.MakeForBlender(DISSOLVE_SKSL, report),
      blenders: new Map(),
    };
    compiled.set(ck, effects);
  }
  return effects;
}

/** 溶解以外的 Photoshop 混合模式的混合着色器，属于这个模块（缓存着），调用方不要 delete。编译失败时是 null */
export function extraBlender(ck: CanvasKit, mode: Exclude<ExtraBlendMode, 'dissolve'>): Blender | null {
  const effects = effectsFor(ck);
  const cached = effects.blenders.get(mode);
  if (cached) return cached;
  if (!effects.blend) return null;
  const blender = effects.blend.makeBlender([MODE_INDEX[mode]]);
  effects.blenders.set(mode, blender);
  return blender;
}

/**
 * 溶解：在对象的层里（对象已经画好），把 bounds 范围按噪点改成"留下的像素完全不透明，其余透明"。
 * 不透明度在这里算进去（层本身按不透明度 1 合回去）
 */
export function applyDissolve(ck: CanvasKit, canvas: Canvas, bounds: Rect, opacity: number): void {
  const effects = effectsFor(ck);
  if (!effects.noise || !effects.dissolve) return;
  const noise: Shader = effects.noise.makeShader([]);
  const mask = effects.dissolve.makeBlender([opacity]);
  const paint = new ck.Paint();
  paint.setShader(noise);
  paint.setBlender(mask);
  canvas.drawRect(ck.XYWHRect(bounds.x, bounds.y, bounds.w, bounds.h), paint);
  paint.delete();
  noise.delete();
  mask.delete();
}
