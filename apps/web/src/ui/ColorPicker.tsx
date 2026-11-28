import { Pipette } from 'lucide-react';
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import {
  fromHsv,
  hasExplicitAlpha,
  parseColorText,
  looksSameColor,
  toCssColor,
  toHex,
  toHsv,
  type Color,
  type Hsv,
} from '@shiba/core';
import { useEditorMaybe } from '../editor/context';
import { sampleFromCanvas } from './canvas-sample';
import { documentColors, pushRecentColor, recentColors } from './colors';

const WIDTH = 240;
const MARGIN = 8;

/** 透明的地方衬的棋盘格 */
export const CHECKER = 'repeating-conic-gradient(#c8c8c8 0 25%, #fff 0 50%) 0 0 / 8px 8px';

/** 有透明度的颜色叠在棋盘格上，色块、透明度条用 */
export function checkerBackground(color: Color): string {
  const css = toCssColor(color);
  return color.a >= 1 ? css : `linear-gradient(${css}, ${css}), ${CHECKER}`;
}

interface EyeDropperCtor {
  new (): { open(): Promise<{ sRGBHex: string }> };
}

/**
 * 颜色选择器：饱和度和明度的方块、色相条、透明度条（`alpha` 时），十六进制和透明度输入，吸管，最近用过和文档里的颜色。
 * 弹在颜色框下面（放不下时在上面），挂在 body 上，不会被属性栏的滚动区域裁掉。
 *
 * 拖动方块和滑条时连续触发 onChange，松手触发一次 onCommit，调用方据此把一次拖动合成一步撤销。
 * 色相单独记着：拖到灰色、黑色（这时颜色本身没有色相）时色相条不会跳回红色。
 */
export function ColorPicker(props: {
  value: Color;
  alpha: boolean;
  label: string;
  /** 颜色框：弹出层按它摆，点它不算点外面 */
  anchor: HTMLElement;
  onChange: (color: Color) => void;
  onCommit: () => void;
  onClose: () => void;
  /** 键盘打开时把焦点放进方块里 */
  autoFocus?: boolean;
}): ReactNode {
  const { t } = useTranslation();
  const editor = useEditorMaybe();
  const rootRef = useRef<HTMLDivElement>(null);
  const squareRef = useRef<HTMLDivElement>(null);
  const [hsv, setHsv] = useState<Hsv>(() => toHsv(props.value));
  const [alpha, setAlpha] = useState(props.value.a);
  const [hexDraft, setHexDraft] = useState<string | null>(null);
  const [sampling, setSampling] = useState(false);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  /** 最后一次自己发出去的颜色：外面传回来的值和它一样时不用重算 HSV（重算会丢掉色相） */
  const emitted = useRef<Color>(props.value);
  const opened = useRef<Color>(props.value);
  const stopSampling = useRef<(() => void) | null>(null);
  const latest = useRef(props);
  latest.current = props;

  // 外面的值变了（撤销、换了选中的对象、在颜色框里输入）：跟着变，色相能保留就保留
  useEffect(() => {
    if (looksSameColor(props.value, emitted.current)) return;
    emitted.current = props.value;
    setHsv((old) => toHsv(props.value, old.h));
    setAlpha(props.value.a);
  }, [props.value]);

  // 位置：颜色框下面，左边对齐；下面放不下时放在上面；左右不出窗口
  useLayoutEffect(() => {
    const place = (): void => {
      const box = props.anchor.getBoundingClientRect();
      const height = rootRef.current?.offsetHeight ?? 0;
      const left = Math.max(MARGIN, Math.min(box.left, window.innerWidth - WIDTH - MARGIN));
      let top = box.bottom + 4;
      if (top + height > window.innerHeight - MARGIN) top = Math.max(MARGIN, box.top - 4 - height);
      setPosition((old) => (old && old.left === left && old.top === top ? old : { left, top }));
    };
    place();
    window.addEventListener('resize', place);
    // 属性栏滚动时跟着颜色框走
    document.addEventListener('scroll', place, true);
    // 自己变高了（取色时多一行提示、色板多一行）也要重新摆，放在上面时才不会盖住颜色框
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(place);
    if (rootRef.current) observer?.observe(rootRef.current);
    return () => {
      window.removeEventListener('resize', place);
      document.removeEventListener('scroll', place, true);
      observer?.disconnect();
    };
  }, [props.anchor]);

  // 点外面、按 Esc 关闭；关闭时颜色变过就记进最近用过的颜色
  useEffect(() => {
    const onPointerDown = (e: PointerEvent): void => {
      if (stopSampling.current) return;
      const target = e.target as Node;
      if (rootRef.current?.contains(target) || props.anchor.contains(target)) return;
      latest.current.onClose();
    };
    // 焦点不在取色器里时（比如刚点过画布）按 Esc 也是关取色器，不传给编辑器去取消选择
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape' || stopSampling.current) return;
      e.preventDefault();
      e.stopPropagation();
      latest.current.onClose();
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
      stopSampling.current?.();
      if (!looksSameColor(emitted.current, opened.current)) pushRecentColor(emitted.current);
    };
  }, [props.anchor]);

  useEffect(() => {
    if (props.autoFocus) squareRef.current?.focus();
  }, [props.autoFocus]);

  const emit = (next: Hsv, a: number): void => {
    setHsv(next);
    setAlpha(a);
    // 拖动中用最新的回调和值：调用方的回调里常常带着这一刻的状态
    const color = fromHsv(next, props.alpha ? a : latest.current.value.a);
    emitted.current = color;
    latest.current.onChange(color);
  };

  /** 只改透明度：颜色照原样，不经过 HSV 再算一遍 */
  const emitAlpha = (a: number): void => {
    setAlpha(a);
    const color = { ...latest.current.value, a };
    emitted.current = color;
    latest.current.onChange(color);
  };

  /** 选定一个现成的颜色（吸管、色板）：改值、提交；色板上的颜色不带透明度，透明度保持 */
  const choose = (color: Color, keepAlpha = true): void => {
    const next = { ...color, a: keepAlpha || !props.alpha ? props.value.a : color.a };
    setHsv((old) => toHsv(next, old.h));
    setAlpha(next.a);
    emitted.current = next;
    props.onChange(next);
    props.onCommit();
  };

  /** 方块和滑条的拖动：按下就跳到那里，拖动中连续改，松手提交 */
  const drag =
    (apply: (fx: number, fy: number) => void) =>
    (event: ReactPointerEvent<HTMLDivElement>): void => {
      if (event.button !== 0) return;
      event.preventDefault();
      const el = event.currentTarget;
      el.focus();
      try {
        el.setPointerCapture(event.pointerId);
      } catch {
        // 脚本模拟的事件拿不到指针，照样能拖
      }
      const update = (e: { clientX: number; clientY: number }): void => {
        const box = el.getBoundingClientRect();
        const fx = Math.min(1, Math.max(0, (e.clientX - box.left) / Math.max(1, box.width)));
        const fy = Math.min(1, Math.max(0, (e.clientY - box.top) / Math.max(1, box.height)));
        apply(fx, fy);
      };
      update(event);
      const move = (e: PointerEvent): void => update(e);
      const up = (): void => {
        el.removeEventListener('pointermove', move);
        el.removeEventListener('pointerup', up);
        el.removeEventListener('pointercancel', up);
        latest.current.onCommit();
      };
      el.addEventListener('pointermove', move);
      el.addEventListener('pointerup', up);
      el.addEventListener('pointercancel', up);
    };

  /** 方向键微调：每按一下 1%（色相 1°），按住 Shift 10 倍，每一下是一步撤销 */
  const keys =
    (apply: (dx: number, dy: number) => void) =>
    (e: ReactKeyboardEvent<HTMLDivElement>): void => {
      const step = e.shiftKey ? 10 : 1;
      const delta: Record<string, [number, number]> = {
        ArrowLeft: [-step, 0],
        ArrowRight: [step, 0],
        ArrowUp: [0, step],
        ArrowDown: [0, -step],
      };
      const d = delta[e.key];
      if (!d) return;
      e.preventDefault();
      e.stopPropagation();
      apply(d[0], d[1]);
      props.onCommit();
    };

  const hueColor = toCssColor(fromHsv({ h: hsv.h, s: 1, v: 1 }));
  const opaque = fromHsv(hsv);
  // 十六进制按外面的值显示，不用 HSV 反算（反算有浮点误差，0.1 会显示成 19 而不是 1A）
  const hex = toHex(props.value).slice(1).toUpperCase();
  const eyeDropper = typeof window !== 'undefined' ? (window as { EyeDropper?: EyeDropperCtor }).EyeDropper : undefined;
  const canSample = !!eyeDropper || !!editor?.container;

  const pickColor = (): void => {
    if (stopSampling.current) {
      stopSampling.current();
      stopSampling.current = null;
      setSampling(false);
      return;
    }
    if (eyeDropper) {
      // 浏览器的吸管（Chromium 内核才有）：能取屏幕上任何地方的颜色
      new eyeDropper()
        .open()
        .then((result) => {
          const parsed = parseColorText(result.sRGBHex);
          if (parsed) choose(parsed);
        })
        .catch(() => undefined);
      return;
    }
    if (!editor) return;
    setSampling(true);
    stopSampling.current = sampleFromCanvas(
      editor,
      (color) => {
        stopSampling.current = null;
        setSampling(false);
        if (color) choose(color);
      },
      () => rootRef.current,
    );
  };

  const applyHex = (text: string): void => {
    setHexDraft(null);
    const parsed = parseColorText(text);
    if (!parsed) return;
    choose(parsed, !hasExplicitAlpha(text));
  };

  const swatchRow = (title: string, colors: Color[]) =>
    colors.length > 0 && (
      <div className="palette-row">
        <span className="palette-title">{title}</span>
        <div className="palette-swatches">
          {colors.map((c) => (
            <button
              key={toHex(c) + c.a}
              type="button"
              className="palette-swatch"
              title={toHex(c).toUpperCase()}
              aria-label={toHex(c).toUpperCase()}
              style={{ background: toHex(c) }}
              onClick={() => {
                choose(c);
                pushRecentColor(c);
              }}
            />
          ))}
        </div>
      </div>
    );
  const recent = recentColors();
  const inDocument = editor ? documentColors(editor.store) : [];

  return createPortal(
    <div
      ref={rootRef}
      className="color-picker"
      role="dialog"
      aria-label={props.label}
      style={{ left: position?.left ?? -9999, top: position?.top ?? -9999, width: WIDTH }}
      onKeyDown={(e) => {
        // 焦点在取色器里：Esc 关掉它、焦点回到色块；其他不带 ⌘ / Ctrl 的键不传给编辑器，免得在滑条上按 R 换了工具
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          props.onClose();
          props.anchor.querySelector<HTMLElement>('.color-swatch')?.focus();
          return;
        }
        if (!e.metaKey && !e.ctrlKey) e.stopPropagation();
      }}
    >
      <div
        ref={squareRef}
        className="color-square"
        role="slider"
        tabIndex={0}
        aria-label={t('color.saturation')}
        aria-valuetext={`${Math.round(hsv.s * 100)}%, ${Math.round(hsv.v * 100)}%`}
        aria-valuenow={Math.round(hsv.s * 100)}
        style={{ backgroundColor: hueColor }}
        onPointerDown={drag((fx, fy) => emit({ h: hsv.h, s: fx, v: 1 - fy }, alpha))}
        onKeyDown={keys((dx, dy) =>
          emit(
            {
              h: hsv.h,
              s: Math.min(1, Math.max(0, hsv.s + dx / 100)),
              v: Math.min(1, Math.max(0, hsv.v + dy / 100)),
            },
            alpha,
          ),
        )}
      >
        <span
          className="color-thumb"
          style={{ left: `${hsv.s * 100}%`, top: `${(1 - hsv.v) * 100}%`, background: toCssColor(opaque) }}
        />
      </div>

      <div className="color-picker-row">
        {canSample && (
          <button
            type="button"
            className={`icon-btn color-tool${sampling ? ' is-active' : ''}`}
            title={eyeDropper ? t('color.eyedropper') : t('color.sampleCanvas')}
            aria-label={eyeDropper ? t('color.eyedropper') : t('color.sampleCanvas')}
            aria-pressed={sampling}
            onClick={pickColor}
          >
            <Pipette size={14} />
          </button>
        )}
        <div className="color-sliders">
          <div
            className="color-slider color-hue"
            role="slider"
            tabIndex={0}
            aria-label={t('color.hue')}
            aria-valuemin={0}
            aria-valuemax={360}
            aria-valuenow={Math.round(hsv.h)}
            onPointerDown={drag((fx) => emit({ ...hsv, h: fx * 360 }, alpha))}
            onKeyDown={keys((dx, dy) => emit({ ...hsv, h: Math.min(360, Math.max(0, hsv.h + dx + dy)) }, alpha))}
          >
            <span className="color-slider-thumb" style={{ left: `${(hsv.h / 360) * 100}%`, background: hueColor }} />
          </div>
          {props.alpha && (
            <div
              className="color-slider color-alpha"
              role="slider"
              tabIndex={0}
              aria-label={t('color.alpha')}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(alpha * 100)}
              style={{
                background: `linear-gradient(to right, ${toCssColor({ ...opaque, a: 0 })}, ${toCssColor(opaque)}), ${CHECKER}`,
              }}
              onPointerDown={drag((fx) => emitAlpha(Math.round(fx * 100) / 100))}
              onKeyDown={keys((dx, dy) => emitAlpha(Math.min(1, Math.max(0, Math.round(alpha * 100 + dx + dy) / 100))))}
            >
              <span
                className="color-slider-thumb"
                style={{ left: `${alpha * 100}%`, background: checkerBackground({ ...opaque, a: alpha }) }}
              />
            </div>
          )}
        </div>
      </div>
      {sampling && <p className="panel-hint">{t('color.sampleHint')}</p>}

      <div className="color-picker-row">
        <input
          className="field-input color-hex"
          aria-label={`${props.label} HEX`}
          value={hexDraft ?? hex}
          spellCheck={false}
          onChange={(e) => setHexDraft(e.target.value)}
          onBlur={(e) => {
            if (hexDraft !== null) applyHex(e.target.value);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur();
            if (e.key === 'Escape') {
              e.stopPropagation();
              setHexDraft(null);
            }
          }}
        />
        {props.alpha && (
          <AlphaInput
            label={t('color.alpha')}
            value={alpha}
            onCommit={(a) => {
              emitAlpha(a);
              props.onCommit();
            }}
          />
        )}
      </div>

      {swatchRow(t('color.recent'), recent)}
      {swatchRow(t('color.document'), inDocument)}
    </div>,
    document.body,
  );
}

/** 透明度的百分比输入：回车、失焦时提交，上下方向键加减 1（Shift 10） */
export function AlphaInput(props: { label: string; value: number; onCommit: (alpha: number) => void }): ReactNode {
  const [draft, setDraft] = useState<string | null>(null);
  const percent = Math.round(props.value * 100);
  const commit = (text: string): void => {
    setDraft(null);
    const n = Number(text.replace(/%$/, '').trim());
    if (!Number.isFinite(n) || text.trim() === '') return;
    const next = Math.min(100, Math.max(0, Math.round(n)));
    if (next !== percent) props.onCommit(next / 100);
  };
  return (
    <label className="field color-alpha-field" title={props.label}>
      <input
        className="field-input"
        inputMode="numeric"
        aria-label={props.label}
        value={draft ?? String(percent)}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={(e) => commit(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur();
          if (e.key === 'Escape') {
            e.stopPropagation();
            setDraft(null);
          }
          if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
            e.preventDefault();
            const step = (e.shiftKey ? 10 : 1) * (e.key === 'ArrowUp' ? 1 : -1);
            setDraft(null);
            const next = Math.min(100, Math.max(0, percent + step));
            if (next !== percent) props.onCommit(next / 100);
          }
        }}
      />
      <span className="field-suffix">%</span>
    </label>
  );
}
