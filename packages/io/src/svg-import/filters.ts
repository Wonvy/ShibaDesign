import { MAX_EFFECTS, type Color, type Effect, type ShadowEffect } from '@shiba/core';
import type { XmlElement } from '../xml';
import { parseCssColor } from './color';
import { colorMatrixOf, composeColorMatrix, type ColorMatrix } from './color-matrix';
import { localName, parseDeclarations } from './css';

/**
 * 把 SVG 的 <filter> 认成投影、内阴影、图层模糊、背景模糊。
 *
 * SVG 的滤镜是一串可以任意连接的图像运算，没法一一对应；但设计软件导出阴影、模糊时用的总是那几种写法：
 * - 我们自己导出的：SourceAlpha →（feMorphology 扩展）→（feComponentTransfer 反相，内阴影）→ feOffset → feGaussianBlur
 *   → feFlood 上色 → feComposite in，最后 feMerge 把投影、原图、内阴影叠起来，再整体 feGaussianBlur（图层模糊）；
 * - Figma：feColorMatrix 取 SourceAlpha（hardAlpha）→ feOffset → feGaussianBlur →（投影用 feComposite out 挖掉，
 *   内阴影用 feComposite arithmetic k2=-1 k3=1 反过来）→ feColorMatrix 上色 → feBlend；背景模糊是对 BackgroundImageFix 模糊；
 * - feDropShadow 一个元素就是一个投影；只有一个 feGaussianBlur 就是图层模糊。
 * 这里顺着运算往下走，记下每个中间结果"是什么"（原图、原图的透明度、一个正在做的阴影），走完以后看做出了哪些阴影和模糊。
 * 认不出来的运算（feTurbulence、feDisplacementMap、光照……）让整个滤镜算"没认全"，调用方据此记一笔
 */

interface ShadowDraft {
  kind: 'shadow';
  inner: boolean;
  dx: number;
  dy: number;
  sigma: number;
  spread: number;
  color: Color | null;
  knockout: boolean;
}

type Image =
  | { kind: 'graphic' }
  | { kind: 'alpha' }
  | { kind: 'background' }
  | { kind: 'empty' }
  | { kind: 'flood'; color: Color }
  | ShadowDraft
  | { kind: 'unknown' };

export interface FilterResult {
  effects: Effect[];
  /** 滤镜里的运算都认出来了 */
  complete: boolean;
  /**
   * 对原图调色的 feColorMatrix（变灰、去饱和、换色相，#200），几个合成一个；linear 是在线性 RGB 里算
   * （color-interpolation-filters 默认是 linearRGB）。调用方把它直接算进颜色。没有时省略
   */
  colorMatrix?: { matrix: ColorMatrix; linear: boolean };
}

function num(value: string | undefined, fallback = 0): number {
  const n = value === undefined ? NaN : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function attr(element: XmlElement, name: string): string | undefined {
  return element.attrs[name] ?? parseDeclarations(element.attrs.style ?? '')[name];
}

/** feFlood、feDropShadow 的颜色和透明度 */
function floodColor(element: XmlElement): Color {
  const color = parseCssColor(attr(element, 'flood-color') ?? 'black') ?? { r: 0, g: 0, b: 0, a: 1 };
  const opacity = Math.min(1, Math.max(0, num(attr(element, 'flood-opacity'), 1)));
  return { ...color, a: color.a * opacity };
}

/**
 * feColorMatrix 是不是"给透明度上色"：红绿蓝三行只有常数项，透明度那一行只乘透明度（Figma 的写法）。
 * 是的话返回颜色（透明度是乘的倍数）
 */
function tintMatrix(values: number[]): Color | null {
  if (values.length !== 20) return null;
  // 每行五个数：红、绿、蓝三行的前四个，透明度那一行的前三个都是 0
  const zeroRgb = [0, 1, 2, 3, 5, 6, 7, 8, 10, 11, 12, 13, 15, 16, 17].every((i) => Math.abs(values[i]!) < 1e-6);
  if (!zeroRgb || Math.abs(values[19]!) > 1e-6) return null;
  const clamp = (v: number) => Math.min(1, Math.max(0, v));
  return { r: clamp(values[4]!), g: clamp(values[9]!), b: clamp(values[14]!), a: clamp(values[18]!) };
}

function copy(image: ShadowDraft): ShadowDraft {
  return { ...image };
}

export function readFilter(filter: XmlElement): FilterResult {
  const results = new Map<string, Image>();
  let previous: Image = { kind: 'graphic' };
  let complete = true;
  const shadows: ShadowDraft[] = [];
  let layerBlur = 0;
  let backgroundBlur = 0;
  let colorMatrix: { matrix: ColorMatrix; linear: boolean } | undefined;
  /** 在线性 RGB 还是 sRGB 里算：运算自己写了按它的，否则按滤镜的，默认线性 */
  const linearRgb = (step: XmlElement): boolean => {
    const value = attr(step, 'color-interpolation-filters') ?? attr(filter, 'color-interpolation-filters');
    return value?.trim() !== 'sRGB';
  };

  const input = (name: string | undefined): Image => {
    if (name === undefined || name === '') return previous;
    if (name === 'SourceGraphic') return { kind: 'graphic' };
    if (name === 'SourceAlpha') return { kind: 'alpha' };
    if (name === 'BackgroundImage' || name === 'BackgroundAlpha') return { kind: 'background' };
    return results.get(name) ?? { kind: 'unknown' };
  };
  const isAlphaLike = (image: Image): boolean => image.kind === 'alpha' || image.kind === 'shadow';
  const finish = (image: ShadowDraft): void => {
    if (!shadows.includes(image)) shadows.push(image);
  };

  for (const step of filter.children) {
    const name = localName(step.name);
    let result: Image = { kind: 'unknown' };
    switch (name) {
      case 'feFlood': {
        const color = floodColor(step);
        result = color.a <= 0 ? { kind: 'empty' } : { kind: 'flood', color };
        break;
      }
      case 'feColorMatrix': {
        const source = input(step.attrs.in);
        const type = step.attrs.type ?? 'matrix';
        const values = (step.attrs.values ?? '')
          .trim()
          .split(/[\s,]+/)
          .filter(Boolean)
          .map(Number);
        if (source.kind === 'alpha' || source.kind === 'graphic') {
          // 取透明度（Figma 的 hardAlpha：最后一行 0 0 0 127 0）
          const tint = type === 'matrix' ? tintMatrix(values) : null;
          const matrix = source.kind === 'graphic' ? colorMatrixOf(type, values) : null;
          if (tint && source.kind === 'alpha' && tint.a > 1 - 1e-6) result = { kind: 'alpha' };
          else if (type === 'matrix' && values.length === 20 && values[18]! > 1) result = { kind: 'alpha' };
          else if (matrix) {
            // 对原图调色：记下来，几个接着的合成一个
            const linear = linearRgb(step);
            colorMatrix = colorMatrix
              ? { matrix: composeColorMatrix(colorMatrix.matrix, matrix), linear }
              : { matrix, linear };
            result = { kind: 'graphic' };
          } else complete = false;
        } else if (source.kind === 'shadow') {
          const tint = type === 'matrix' ? tintMatrix(values) : null;
          if (tint) {
            const shadow = copy(source);
            shadow.color = tint;
            result = shadow;
            finish(shadow);
          } else complete = false;
        } else complete = false;
        break;
      }
      case 'feOffset': {
        const source = input(step.attrs.in);
        if (isAlphaLike(source)) {
          const shadow: ShadowDraft =
            source.kind === 'shadow'
              ? copy(source)
              : { kind: 'shadow', inner: false, dx: 0, dy: 0, sigma: 0, spread: 0, color: null, knockout: false };
          shadow.dx += num(step.attrs.dx);
          shadow.dy += num(step.attrs.dy);
          result = shadow;
        } else complete = false;
        break;
      }
      case 'feGaussianBlur': {
        const source = input(step.attrs.in);
        const deviation = (step.attrs.stdDeviation ?? '0')
          .trim()
          .split(/[\s,]+/)
          .map(Number);
        const sigma = Math.max(0, Number.isFinite(deviation[0]) ? deviation[0]! : 0);
        if (isAlphaLike(source)) {
          const shadow: ShadowDraft =
            source.kind === 'shadow'
              ? copy(source)
              : { kind: 'shadow', inner: false, dx: 0, dy: 0, sigma: 0, spread: 0, color: null, knockout: false };
          shadow.sigma = Math.hypot(shadow.sigma, sigma);
          result = shadow;
        } else if (source.kind === 'graphic' || source.kind === 'unknown') {
          // 模糊原图（或者 feMerge、feBlend 合起来的结果）：图层模糊
          layerBlur = Math.max(layerBlur, sigma);
          result = { kind: 'graphic' };
        } else if (source.kind === 'background' || source.kind === 'empty') {
          backgroundBlur = Math.max(backgroundBlur, sigma);
          result = { kind: 'empty' };
        } else complete = false;
        break;
      }
      case 'feMorphology': {
        const source = input(step.attrs.in);
        const radius = num(step.attrs.radius?.split(/[\s,]+/)[0]);
        if (isAlphaLike(source)) {
          const shadow: ShadowDraft =
            source.kind === 'shadow'
              ? copy(source)
              : { kind: 'shadow', inner: false, dx: 0, dy: 0, sigma: 0, spread: 0, color: null, knockout: false };
          shadow.spread += step.attrs.operator === 'dilate' ? radius : -radius;
          result = shadow;
        } else complete = false;
        break;
      }
      case 'feComponentTransfer': {
        const source = input(step.attrs.in);
        const funcA = step.children.find((c) => localName(c.name) === 'feFuncA');
        const table = (funcA?.attrs.tableValues ?? '')
          .trim()
          .split(/[\s,]+/)
          .map(Number);
        if (isAlphaLike(source) && funcA?.attrs.type === 'table' && table[0] === 1 && table[1] === 0) {
          // 反过来的透明度：内阴影
          const shadow: ShadowDraft =
            source.kind === 'shadow'
              ? copy(source)
              : { kind: 'shadow', inner: false, dx: 0, dy: 0, sigma: 0, spread: 0, color: null, knockout: false };
          shadow.inner = true;
          shadow.spread = -shadow.spread;
          result = shadow;
        } else if (source.kind === 'alpha' && funcA?.attrs.type === 'linear') {
          // 我们导出的"只在对象外面显示"：把透明度放大以后用来挖
          result = { kind: 'alpha' };
        } else complete = false;
        break;
      }
      case 'feComposite': {
        const a = input(step.attrs.in);
        const b = input(step.attrs.in2);
        const operator = step.attrs.operator ?? 'over';
        if (operator === 'in' && a.kind === 'flood' && b.kind === 'shadow') {
          const shadow = copy(b);
          shadow.color = a.color;
          result = shadow;
          finish(shadow);
        } else if (operator === 'in' && a.kind === 'shadow' && b.kind === 'flood') {
          const shadow = copy(a);
          shadow.color = b.color;
          result = shadow;
          finish(shadow);
        } else if (operator === 'in' && a.kind === 'shadow' && b.kind === 'alpha') {
          // 内阴影只留在对象里面
          result = a;
        } else if (operator === 'in' && (a.kind === 'empty' || a.kind === 'graphic') && b.kind === 'alpha') {
          // Figma 的背景模糊：模糊过的背景按形状裁
          result = a;
        } else if (operator === 'out' && a.kind === 'shadow' && b.kind === 'alpha') {
          const shadow = copy(a);
          shadow.knockout = true;
          result = shadow;
          if (shadows.includes(a)) shadows[shadows.indexOf(a)] = shadow;
        } else if (operator === 'arithmetic' && a.kind === 'shadow' && b.kind === 'alpha') {
          // Figma 的内阴影：k2 = -1、k3 = 1，即 透明度 - 偏移模糊过的透明度
          if (num(step.attrs.k2) < 0 && num(step.attrs.k3) > 0) {
            const shadow = copy(a);
            shadow.inner = true;
            result = shadow;
          } else complete = false;
        } else if (operator === 'over') {
          result = a.kind === 'shadow' ? a : { kind: 'unknown' };
        } else complete = false;
        break;
      }
      case 'feDropShadow': {
        const deviation = (step.attrs.stdDeviation ?? '2')
          .trim()
          .split(/[\s,]+/)
          .map(Number);
        const shadow: ShadowDraft = {
          kind: 'shadow',
          inner: false,
          dx: num(step.attrs.dx, 2),
          dy: num(step.attrs.dy, 2),
          sigma: Math.max(0, Number.isFinite(deviation[0]) ? deviation[0]! : 2),
          spread: 0,
          color: floodColor(step),
          knockout: false,
        };
        finish(shadow);
        result = { kind: 'graphic' };
        break;
      }
      case 'feMerge':
      case 'feBlend':
        // 把阴影和原图叠在一起：阴影本身已经记下了，合起来的结果当成"原图"（后面的模糊是图层模糊）
        result = { kind: 'unknown' };
        break;
      default:
        complete = false;
    }
    if (step.attrs.result) results.set(step.attrs.result, result);
    previous = result;
  }

  const effects: Effect[] = [];
  // 投影在下面、内阴影在上面，各自按出现的先后
  for (const inner of [false, true]) {
    for (const s of shadows) {
      if (s.inner !== inner || !s.color) continue;
      const effect: ShadowEffect = {
        type: inner ? 'innerShadow' : 'dropShadow',
        color: s.color,
        x: round(s.dx),
        y: round(s.dy),
        blur: round(s.sigma * 2),
        spread: round(s.spread),
        ...(s.knockout && !inner ? { knockout: true } : {}),
      };
      effects.push(effect);
    }
  }
  if (layerBlur > 0) effects.push({ type: 'layerBlur', radius: round(layerBlur * 2) });
  if (backgroundBlur > 0) effects.push({ type: 'backgroundBlur', radius: round(backgroundBlur * 2) });
  if (effects.length === 0 && !colorMatrix) complete = false;
  return { effects: effects.slice(0, MAX_EFFECTS), complete, ...(colorMatrix ? { colorMatrix } : {}) };
}

const round = (v: number): number => Math.round(v * 100) / 100 || 0;
