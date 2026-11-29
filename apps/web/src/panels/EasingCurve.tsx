import { useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  MAX_BEZIER_OVERSHOOT,
  bezierEase,
  cssEasingBezier,
  easingBezier,
  effectEasing,
  isBezierEasing,
  type BezierEasing,
  type KeyEasing,
  type SlideAnimation,
} from '@shiba/core';

/**
 * 缓动曲线的编辑器，两种看法（和 After Effects 的图表编辑器一样）：
 * - 数值：横向是时间、纵向是变化了多少，拖两个控制点调曲线，拖出方框是冲过头再回来；
 * - 速度：横向是时间、纵向是那一刻的速度（1 是平均速度），两头各一根横的手柄：上下拖是这一头的速度，
 *   左右拖是"影响"（这一头的速度管多长一段）。
 * 两种看法改的是同一条贝塞尔曲线（数值上的控制点 (x1, y1) 就是起点速度 y1 / x1、影响 x1，终点同理）。
 * 拖动中只改自己画的样子，松开才改文档（一步撤销）。看法记在浏览器里，各处一样
 */

const BOX = 120;
const PAD_Y = 36;
const PAD_X = 8;
const HEIGHT = BOX + PAD_Y * 2;
/** 速度看法里纵轴最多画到几倍的平均速度 */
const MAX_SPEED = 8;

type CurveMode = 'value' | 'speed';
const MODE_KEY = 'shiba.curveMode';

function readMode(): CurveMode {
  try {
    return localStorage.getItem(MODE_KEY) === 'speed' ? 'speed' : 'value';
  } catch {
    return 'value';
  }
}

const round = (v: number): number => Math.round(v * 100) / 100;
const clampY = (y: number): number => Math.min(MAX_BEZIER_OVERSHOOT, Math.max(-MAX_BEZIER_OVERSHOOT, y));

/** 曲线上的速度（1 是平均速度）：按曲线参数 s 取点，返回 (时间, 速度) */
export function speedSamples([x1, y1, x2, y2]: BezierEasing, count = 64): { x: number; v: number }[] {
  const out: { x: number; v: number }[] = [];
  for (let i = 0; i <= count; i++) {
    const s = i / count;
    const u = 1 - s;
    const x = 3 * u * u * s * x1 + 3 * u * s * s * x2 + s * s * s;
    const dx = 3 * u * u * x1 + 6 * u * s * (x2 - x1) + 3 * s * s * (1 - x2);
    const dy = 3 * u * u * y1 + 6 * u * s * (y2 - y1) + 3 * s * s * (1 - y2);
    const v = Math.abs(dx) < 1e-6 ? Math.sign(dy) * MAX_SPEED : dy / dx;
    out.push({ x, v: Math.min(MAX_SPEED, Math.max(-MAX_SPEED, v)) });
  }
  return out;
}

/**
 * 两头的速度：起点 y1 / x1，终点 (1 − y2) / (1 − x2)；影响是 x1 和 1 − x2。
 * 控制点和端点重合时（x、y 都是 0）切线方向由另一个控制点定（起点是 y2 / x2）
 */
function endSpeeds([x1, y1, x2, y2]: BezierEasing): { start: number; end: number } {
  const slope = (dx: number, dy: number): number =>
    dx > 1e-3 ? dy / dx : dy > 1e-6 ? MAX_SPEED : dy < -1e-6 ? -MAX_SPEED : 1;
  const start = x1 > 1e-3 || Math.abs(y1) > 1e-6 ? slope(x1, y1) : slope(x2, y2);
  const end = 1 - x2 > 1e-3 || Math.abs(1 - y2) > 1e-6 ? slope(1 - x2, 1 - y2) : slope(1 - x1, 1 - y1);
  return {
    start: Math.min(MAX_SPEED, Math.max(-MAX_SPEED, start)),
    end: Math.min(MAX_SPEED, Math.max(-MAX_SPEED, end)),
  };
}

/** 速度看法的纵轴范围 */
function speedRange(value: BezierEasing): { lo: number; hi: number } {
  const samples = speedSamples(value);
  const ends = endSpeeds(value);
  const top = Math.max(1.5, ends.start, ends.end, ...samples.map((p) => p.v));
  const bottom = Math.min(0, ends.start, ends.end, ...samples.map((p) => p.v));
  return { lo: bottom < 0 ? bottom * 1.15 : 0, hi: Math.min(MAX_SPEED, top * 1.15) };
}

/** 匀速写成 (0, 0, 1, 1) 时两个控制点和端点重合，速度看法里手柄没法拖，换成同一条直线的 (⅓, ⅓, ⅔, ⅔) */
function editable(value: BezierEasing): BezierEasing {
  const [x1, y1, x2, y2] = value;
  return x1 === 0 && y1 === 0 && x2 === 1 && y2 === 1 ? [1 / 3, 1 / 3, 2 / 3, 2 / 3] : value;
}

export function EasingCurve(props: { value: BezierEasing; onChange: (value: BezierEasing) => void }): ReactNode {
  const { t } = useTranslation();
  const [mode, setModeState] = useState<CurveMode>(readMode);
  const [draft, setDraft] = useState<BezierEasing | null>(null);
  const grab = useRef<{ which: 0 | 1; range: { lo: number; hi: number } } | null>(null);
  const svg = useRef<SVGSVGElement>(null);
  const value = draft ?? editable(props.value);
  const [x1, y1, x2, y2] = value;
  const sx = (x: number): number => PAD_X + x * BOX;

  const setMode = (next: CurveMode): void => {
    setModeState(next);
    try {
      localStorage.setItem(MODE_KEY, next);
    } catch {
      // 记不住就算了
    }
  };

  // 速度看法：拖动中纵轴范围不变（不然手柄一拖，刻度跟着跑）
  const range = grab.current?.range ?? speedRange(value);
  const sv = (v: number): number => PAD_Y / 2 + ((range.hi - v) / (range.hi - range.lo)) * (HEIGHT - PAD_Y);
  const sy = (y: number): number => PAD_Y + (1 - y) * BOX;

  /** 指针在图里的位置（viewBox 坐标） */
  const local = (clientX: number, clientY: number): { x: number; y: number } | null => {
    const box = svg.current?.getBoundingClientRect();
    if (!box || box.width <= 0) return null;
    const scale = (BOX + PAD_X * 2) / box.width;
    return { x: (clientX - box.left) * scale, y: (clientY - box.top) * scale };
  };

  const move = (clientX: number, clientY: number): void => {
    const held = grab.current;
    const p = local(clientX, clientY);
    if (!held || !p) return;
    const base = draft ?? editable(props.value);
    const x = Math.min(1, Math.max(0, (p.x - PAD_X) / BOX));
    if (mode === 'value') {
      const y = round(clampY(1 - (p.y - PAD_Y) / BOX));
      setDraft(held.which === 0 ? [round(x), y, base[2], base[3]] : [base[0], base[1], round(x), y]);
      return;
    }
    // 速度看法：横向是影响，纵向是这一头的速度
    const { lo, hi } = held.range;
    const v = hi - ((p.y - PAD_Y / 2) / (HEIGHT - PAD_Y)) * (hi - lo);
    if (held.which === 0) {
      const nx1 = round(Math.max(0.01, x));
      setDraft([nx1, round(clampY(v * nx1)), base[2], base[3]]);
    } else {
      const nx2 = round(Math.min(0.99, x));
      setDraft([base[0], base[1], nx2, round(clampY(1 - v * (1 - nx2)))]);
    }
  };
  const finish = (): void => {
    if (!grab.current) return;
    grab.current = null;
    if (draft) props.onChange(draft);
    setDraft(null);
  };
  const begin = (which: 0 | 1, pointerId: number): void => {
    grab.current = { which, range: speedRange(value) };
    try {
      svg.current?.setPointerCapture(pointerId);
    } catch {
      // 抓不住就算了
    }
  };

  const ease = bezierEase(value);
  const ends = endSpeeds(value);
  return (
    <div className="kf-curve">
      <div className="kf-curve-modes" role="radiogroup" aria-label={t('curve.mode')}>
        {(['value', 'speed'] as const).map((m) => (
          <button
            key={m}
            type="button"
            role="radio"
            aria-checked={mode === m}
            className={mode === m ? 'is-active' : undefined}
            title={t(`curve.${m}Hint`)}
            onClick={() => setMode(m)}
          >
            {t(`curve.${m}`)}
          </button>
        ))}
      </div>
      <svg
        ref={svg}
        viewBox={`0 0 ${BOX + PAD_X * 2} ${HEIGHT}`}
        role="img"
        aria-label={mode === 'value' ? t('curve.valueGraph') : t('curve.speedGraph')}
        onPointerMove={(e) => move(e.clientX, e.clientY)}
        onPointerUp={finish}
        onLostPointerCapture={finish}
      >
        {mode === 'value' ? (
          <>
            <rect className="kf-curve-box" x={sx(0)} y={sy(1)} width={BOX} height={BOX} />
            <line className="kf-curve-diagonal" x1={sx(0)} y1={sy(0)} x2={sx(1)} y2={sy(1)} />
            <line className="kf-curve-arm" x1={sx(0)} y1={sy(0)} x2={sx(x1)} y2={sy(y1)} />
            <line className="kf-curve-arm" x1={sx(1)} y1={sy(1)} x2={sx(x2)} y2={sy(y2)} />
            <polyline
              className="kf-curve-line"
              points={Array.from(
                { length: 41 },
                (_, i) => `${sx(i / 40).toFixed(1)},${sy(ease(i / 40)).toFixed(1)}`,
              ).join(' ')}
            />
            {([0, 1] as const).map((which) => (
              <circle
                key={which}
                className="kf-curve-handle"
                cx={sx(which === 0 ? x1 : x2)}
                cy={sy(which === 0 ? y1 : y2)}
                r={5}
                onPointerDown={(e) => begin(which, e.pointerId)}
              />
            ))}
          </>
        ) : (
          <>
            <rect
              className="kf-curve-box"
              x={sx(0)}
              y={sv(range.hi)}
              width={BOX}
              height={sv(range.lo) - sv(range.hi)}
            />
            {/* 平均速度（匀速时就是这条线）和速度 0 */}
            <line className="kf-curve-diagonal" x1={sx(0)} y1={sv(1)} x2={sx(1)} y2={sv(1)} />
            {range.lo < 0 && <line className="kf-curve-zero" x1={sx(0)} y1={sv(0)} x2={sx(1)} y2={sv(0)} />}
            <line className="kf-curve-arm" x1={sx(0)} y1={sv(ends.start)} x2={sx(x1)} y2={sv(ends.start)} />
            <line className="kf-curve-arm" x1={sx(1)} y1={sv(ends.end)} x2={sx(x2)} y2={sv(ends.end)} />
            <polyline
              className="kf-curve-line"
              points={speedSamples(value)
                .map((p) => `${sx(p.x).toFixed(1)},${sv(p.v).toFixed(1)}`)
                .join(' ')}
            />
            <rect className="kf-curve-anchor" x={sx(0) - 3} y={sv(ends.start) - 3} width={6} height={6} />
            <rect className="kf-curve-anchor" x={sx(1) - 3} y={sv(ends.end) - 3} width={6} height={6} />
            {([0, 1] as const).map((which) => (
              <circle
                key={which}
                className="kf-curve-handle"
                cx={sx(which === 0 ? x1 : x2)}
                cy={sv(which === 0 ? ends.start : ends.end)}
                r={5}
                onPointerDown={(e) => begin(which, e.pointerId)}
              />
            ))}
          </>
        )}
      </svg>
      <span className="field-note kf-curve-values">
        {mode === 'value'
          ? value.map(round).join(', ')
          : t('curve.speedValues', {
              start: round(ends.start),
              startInfluence: Math.round(x1 * 100),
              end: round(ends.end),
              endInfluence: Math.round((1 - x2) * 100),
            })}
      </span>
      <p className="menu-hint">{mode === 'value' ? t('keyframes.curveHint') : t('curve.speedHint')}</p>
    </div>
  );
}

/** 速度曲线的预设：除了几种固定的缓动，再给一条回弹的 */
export const BACK_EASING: BezierEasing = [0.34, 1.56, 0.64, 1];

const SPEED_PRESETS = ['linear', 'easeIn', 'easeOut', 'easeInOut'] as const;

/**
 * 一条动画的速度曲线（SlideAnimation.easing）：选"效果自带"时用效果本来的缓动（画出来给人看，改一下就成了自定义），
 * 别的是预设或者自己调的曲线。瞬间完成的效果没有
 */
export function SpeedCurveField(props: {
  animation: SlideAnimation;
  onChange: (easing: KeyEasing | undefined) => void;
}): ReactNode {
  const { animation, onChange } = props;
  const { t } = useTranslation();
  const own = effectEasing(animation.effect);
  if (own === null) return null;
  const easing = animation.easing;
  const custom = easing !== undefined && isBezierEasing(easing);
  const back = custom && easing.every((v, i) => Math.abs(v - BACK_EASING[i]!) < 1e-6);
  const selected = easing === undefined ? 'effect' : back ? 'back' : custom ? 'custom' : easing;
  const curve = easing !== undefined ? easingBezier(easing) : cssEasingBezier(own);
  return (
    <div className="kf-speed">
      <div className="prop-row">
        <span className="prop-label">{t('curve.speedCurve')}</span>
        <div className="prop-controls">
          <select
            className="select"
            aria-label={t('curve.speedCurve')}
            title={t('curve.speedCurveHint')}
            value={selected}
            onChange={(e) => {
              const next = e.target.value;
              if (next === 'effect') onChange(undefined);
              else if (next === 'back') onChange(BACK_EASING);
              else if (next === 'custom') onChange(curve ?? [0.42, 0, 0.58, 1]);
              else onChange(next as KeyEasing);
            }}
          >
            <option value="effect">{t('curve.effect')}</option>
            {SPEED_PRESETS.map((name) => (
              <option key={name} value={name}>
                {t(`keyframes.easings.${name}`)}
              </option>
            ))}
            <option value="back">{t('keyframes.easings.back')}</option>
            <option value="custom">{t('keyframes.easings.custom')}</option>
          </select>
        </div>
      </div>
      {curve && <EasingCurve value={curve} onChange={(bezier) => onChange(bezier)} />}
    </div>
  );
}
