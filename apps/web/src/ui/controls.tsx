import { ChevronDown, ChevronRight } from 'lucide-react';
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import { evaluateNumberInput, hasExplicitAlpha, parseColorText, toHex, type Color } from '@shiba/core';
import { useEditorMaybe } from '../editor/context';
import { AlphaInput, ColorPicker, checkerBackground } from './ColorPicker';
import { pushRecentColor } from './colors';

/** 图标按钮。title 同时用作悬停提示和无障碍名称 */
export function IconButton(props: {
  title: string;
  onClick: () => void;
  active?: boolean;
  disabled?: boolean;
  className?: string;
  children: ReactNode;
}): ReactNode {
  return (
    <button
      type="button"
      className={`icon-btn${props.active ? ' is-active' : ''}${props.className ? ` ${props.className}` : ''}`}
      title={props.title}
      aria-label={props.title}
      aria-pressed={props.active}
      disabled={props.disabled}
      onClick={props.onClick}
    >
      {props.children}
    </button>
  );
}

const SECTIONS_KEY = 'shiba.sections';

/** 折起来的分区偏好（仅记录用户显式折叠/展开过的分区；兼容旧版数组格式） */
function loadSectionPrefs(): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(SECTIONS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      const migrated: Record<string, boolean> = {};
      for (const item of parsed) {
        if (typeof item === 'string') migrated[item] = true;
      }
      return migrated;
    }
    if (parsed && typeof parsed === 'object') return parsed as Record<string, boolean>;
    return {};
  } catch {
    return {};
  }
}

function saveSectionPref(id: string, collapsed: boolean): void {
  try {
    const prefs = loadSectionPrefs();
    prefs[id] = collapsed;
    localStorage.setItem(SECTIONS_KEY, JSON.stringify(prefs));
  } catch {
    // 隐私模式下存不了，不影响使用
  }
}

const revealListeners = new Set<(id: string) => void>();
/** 还没有人接的露出请求：刚选中对象、属性栏还没换成它的各节时，那一节挂上以后自己接 */
let pendingReveal: { id: string; at: number } | null = null;
const PENDING_REVEAL_MS = 1500;

/**
 * 让属性栏的某一节露出来（菜单里的"背景…""版面网格…"）：折着的展开，滚到能看见的地方，闪一下。
 * 可以在选中对象之后马上调：这一节还没在属性栏里时，等它出来再露
 */
export function revealSection(id: string): void {
  pendingReveal = { id, at: performance.now() };
  for (const listener of [...revealListeners]) listener(id);
}

interface SectionHeaderHandle {
  /** 临时覆盖当前分区的标题（例如悬停对齐/调整按钮时实时显示操作名），传 null 恢复原标题 */
  setTitleOverride: (title: string | null) => void;
  /** 分区标题栏右侧的扩展槽，供子面板挂载紧凑控件（如对齐参照下拉） */
  actionsSlot: HTMLSpanElement | null;
}

const SectionHeaderContext = createContext<SectionHeaderHandle | null>(null);

/** 子面板用来临时改写所属分区的标题，或往标题栏右侧放紧凑控件 */
export function useSectionHeader(): SectionHeaderHandle | null {
  return useContext(SectionHeaderContext);
}

/** 属性栏的一节。给了 id 时标题可以点，折起来或展开，记住用户显式操作过的结果 */
export function Section(props: {
  id?: string;
  title: string;
  defaultCollapsed?: boolean;
  children: ReactNode;
  actions?: ReactNode;
}): ReactNode {
  const { id } = props;
  const [userPref, setUserPref] = useState<boolean | undefined>(() => (id ? loadSectionPrefs()[id] : undefined));
  const [flash, setFlash] = useState(false);
  const [titleOverride, setTitleOverride] = useState<string | null>(null);
  const [actionsSlot, setActionsSlot] = useState<HTMLSpanElement | null>(null);
  const ref = useRef<HTMLElement>(null);
  const collapsed = userPref !== undefined ? userPref : Boolean(props.defaultCollapsed);
  const headerCtx = useMemo<SectionHeaderHandle>(() => ({ setTitleOverride, actionsSlot }), [actionsSlot]);

  useEffect(() => {
    if (collapsed) setTitleOverride(null);
  }, [collapsed]);

  useEffect(() => {
    if (!id) return;
    const onReveal = (target: string): void => {
      if (target !== id) return;
      pendingReveal = null;
      saveSectionPref(id, false);
      setUserPref(false);
      setFlash(true);
      // 等展开以后再滚
      setTimeout(() => ref.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }), 0);
      setTimeout(() => setFlash(false), 900);
    };
    revealListeners.add(onReveal);
    if (pendingReveal?.id === id && performance.now() - pendingReveal.at < PENDING_REVEAL_MS) onReveal(id);
    return () => {
      revealListeners.delete(onReveal);
    };
  }, [id]);

  const toggle = (): void => {
    if (!id) return;
    const next = !collapsed;
    saveSectionPref(id, next);
    setUserPref(next);
  };
  const shownTitle = titleOverride ?? props.title;
  return (
    <section ref={ref} className={`section${collapsed ? ' is-collapsed' : ''}${flash ? ' is-flash' : ''}`}>
      <h3 className="section-title">
        {id ? (
          <button type="button" className="section-toggle" aria-expanded={!collapsed} onClick={toggle}>
            {collapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
            <span className={titleOverride ? 'section-title-live' : undefined}>{shownTitle}</span>
          </button>
        ) : (
          <span className={titleOverride ? 'section-title-live' : undefined}>{shownTitle}</span>
        )}
        <span className="section-title-right">
          <span ref={setActionsSlot} className="section-extra-actions" />
          {props.actions}
        </span>
      </h3>
      <SectionHeaderContext.Provider value={headerCtx}>{!collapsed && props.children}</SectionHeaderContext.Provider>
    </section>
  );
}

function format(value: number): string {
  return String(Math.round(value * 100) / 100);
}

/**
 * 数字输入框。输入过程中只改本地草稿，回车或失焦时才提交（Tab 跳到下一个框也会提交）；Esc 恢复。
 * 能输入算式：`100+20`、`*2`（现在的两倍）、`/3`、`+10`、`50%`（现在的一半），见 core 的 expression.ts。
 * 上下方向键加减 1，按住 Shift 加减 10。按住标签左右拖动改数值（Shift 每像素 10，Alt 每像素 0.1），整个拖动是一步撤销。
 *
 * 选中的几个对象这一项不一样（`mixed`）时，给了 `onCommitBy` 就按各自的值改：拖标签、方向键各自加减，
 * 输入 `+10`、`*2`、`50%` 这类相对的算式各自按自己的值算，输入一个数还是统一改成它。
 */
export function NumberField(props: {
  label: string;
  value: number;
  onCommit: (value: number) => void;
  min?: number;
  max?: number;
  suffix?: string;
  disabled?: boolean;
  /** 选中的几个对象（或几段字）这一项不一样：显示为空白，输入后统一改成新值 */
  mixed?: boolean;
  /**
   * 值不一样时按各自的值改：调用方把 `next` 用在每个对象自己现在的值上（`next(旧值)` 得到新值，已经夹在 min、max 之间）。
   * 拖标签时每一帧给的是这一帧比上一帧多出来的部分，所以夹到下限的对象往回拖时从下限开始加
   */
  onCommitBy?: (next: (old: number) => number) => void;
}): ReactNode {
  const [draft, setDraft] = useState<string | null>(null);
  const editor = useEditorMaybe();
  const shown = draft ?? (props.mixed ? '' : format(props.value));
  // 拖标签时每一帧都用最新的提交函数：调用方的函数里往往带着这一刻的选区范围，用旧的会越改越偏
  const commitRef = useRef(props.onCommit);
  commitRef.current = props.onCommit;
  const commitByRef = useRef(props.onCommitBy);
  commitByRef.current = props.onCommitBy;
  /** 值不一样、而且调用方能按各自的值改 */
  const each = !!props.mixed && !!props.onCommitBy;

  const clamp = (n: number): number => Math.min(props.max ?? Infinity, Math.max(props.min ?? -Infinity, n));
  const commit = (text: string): void => {
    setDraft(null);
    if (each) {
      // 先拿一个值试算：算不出来（比如空着、写错了）就什么都不改
      if (evaluateNumberInput(text, props.value) === null) return;
      props.onCommitBy!((old) => {
        const result = evaluateNumberInput(text, old);
        return result === null ? old : clamp(Math.round(result * 10000) / 10000);
      });
      return;
    }
    const parsed = evaluateNumberInput(text, props.value);
    if (parsed === null) return;
    const next = clamp(Math.round(parsed * 10000) / 10000);
    if (next !== props.value || props.mixed) props.onCommit(next);
  };

  /** 公共的按水平位移更新数值逻辑（标签/后缀直接拖、未聚焦输入框超过阈值后拖都共用它） */
  const applyScrubStep = (
    dx: number,
    e: PointerEvent,
    state: { base: number; last: number; applied: number; byEach: boolean },
  ): void => {
    const step = e.shiftKey ? 10 : e.altKey ? 0.1 : 1;
    if (state.byEach) {
      const total = Math.round(Math.round(dx) * step * 100) / 100;
      const delta = Math.round((total - state.applied) * 100) / 100;
      if (delta === 0) return;
      state.applied = total;
      commitByRef.current?.((old) => clamp(Math.round((old + delta) * 100) / 100));
      return;
    }
    const next = clamp(Math.round((state.base + Math.round(dx) * step) * 100) / 100);
    if (next === state.last) return;
    state.last = next;
    commitRef.current(next);
  };

  /** 按住标签或后缀左右拖：每移动一像素加减 1（Shift 10，Alt 0.1），整个拖动合成一步撤销 */
  const startScrub = (event: ReactPointerEvent<HTMLSpanElement>): void => {
    if (props.disabled || event.button !== 0) return;
    event.preventDefault();
    const target = event.currentTarget;
    try {
      target.setPointerCapture(event.pointerId);
    } catch {
      // 拿不到指针（比如脚本模拟的事件）也照样能拖，只是移出标签后收不到移动
    }
    const startX = event.clientX;
    const base = props.mixed ? 0 : props.value;
    const state = { base, last: base, applied: 0, byEach: each };
    editor?.store.beginGroup();
    const move = (e: PointerEvent): void => applyScrubStep(e.clientX - startX, e, state);
    const up = (): void => {
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', up);
      target.removeEventListener('pointercancel', up);
      editor?.store.endGroup();
    };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', up);
    target.addEventListener('pointercancel', up);
  };

  /**
   * 在未聚焦的数字输入框上按住左右拖：移动不到 3 像素算普通点击（正常聚焦输入），
   * 超过 3 像素进入拖拽改数值。这样没有内嵌标签的数字框（如不透明度、描边粗细等）也能直接拉动。
   */
  const startInputScrub = (event: ReactPointerEvent<HTMLInputElement>): void => {
    if (props.disabled || event.button !== 0) return;
    const input = event.currentTarget;
    if (document.activeElement === input) return;
    const startX = event.clientX;
    const startY = event.clientY;
    const base = props.mixed ? 0 : props.value;
    const state = { base, last: base, applied: 0, byEach: each };
    let scrubbing = false;
    let originX = startX;
    const move = (e: PointerEvent): void => {
      if (!scrubbing) {
        if (Math.hypot(e.clientX - startX, e.clientY - startY) < 3) return;
        scrubbing = true;
        originX = e.clientX;
        input.blur();
        window.getSelection()?.removeAllRanges();
        try {
          input.setPointerCapture(event.pointerId);
        } catch {
          // 拿不到指针也照常通过 window 监听移动
        }
        document.body.style.cursor = 'ew-resize';
        editor?.store.beginGroup();
      }
      applyScrubStep(e.clientX - originX, e, state);
    };
    const up = (): void => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      if (scrubbing) {
        document.body.style.cursor = '';
        editor?.store.endGroup();
        const suppressClick = (ce: MouseEvent): void => {
          ce.preventDefault();
          ce.stopPropagation();
        };
        window.addEventListener('click', suppressClick, { capture: true, once: true });
        setTimeout(() => window.removeEventListener('click', suppressClick, true), 0);
      }
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  };

  return (
    <label className="field">
      <span className={`field-label${props.disabled ? '' : ' is-scrubbable'}`} onPointerDown={startScrub}>
        {props.label}
      </span>
      <input
        className="field-input"
        inputMode="decimal"
        value={shown}
        placeholder={props.mixed ? '—' : undefined}
        disabled={props.disabled}
        onPointerDown={startInputScrub}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={(e) => commit(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur();
          if (e.key === 'Escape') {
            setDraft(null);
            e.currentTarget.blur();
          }
          if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
            e.preventDefault();
            const step = (e.shiftKey ? 10 : 1) * (e.key === 'ArrowUp' ? 1 : -1);
            if (each && draft === null) {
              props.onCommitBy!((old) => clamp(old + step));
              return;
            }
            const base = Number(shown);
            const next = clamp((Number.isFinite(base) ? base : props.value) + step);
            setDraft(null);
            props.onCommit(next);
          }
        }}
      />
      {props.suffix && (
        <span className={`field-suffix${props.disabled ? '' : ' is-scrubbable'}`} onPointerDown={startScrub}>
          {props.suffix}
        </span>
      )}
    </label>
  );
}

/**
 * 颜色输入：色块 + 十六进制文本（`alpha` 时再加一个透明度的百分比）。点色块弹出颜色选择器（`ColorPicker`），
 * 吸管、最近用过和文档里的颜色都在选择器里。
 * 拖动选择器时连续触发 onChange，松手后触发一次 onCommit，方便调用方把整个拖动合并成一步撤销。
 * 不给 `alpha` 时透明度由调用方自己管，这里改颜色时保持原来的透明度。
 */
export function ColorField(props: {
  value: Color;
  onChange: (color: Color) => void;
  onCommit: () => void;
  label: string;
  /** 能不能在这里改透明度 */
  alpha?: boolean;
}): ReactNode {
  const rootRef = useRef<HTMLDivElement>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [open, setOpen] = useState<{ keyboard: boolean } | null>(null);
  const { t } = useTranslation();
  const hex = toHex(props.value);
  const alpha = props.alpha ?? false;

  const apply = (text: string): void => {
    const parsed = parseColorText(text);
    if (!parsed) return;
    props.onChange({ ...parsed, a: alpha && hasExplicitAlpha(text) ? parsed.a : props.value.a });
    props.onCommit();
    pushRecentColor(parsed);
  };

  return (
    <div className="color-field" ref={rootRef}>
      <button
        type="button"
        className={`color-swatch${open ? ' is-active' : ''}`}
        title={t('color.open')}
        aria-label={`${props.label} – ${t('color.open')}`}
        aria-haspopup="dialog"
        aria-expanded={!!open}
        onClick={(e) => setOpen((v) => (v ? null : { keyboard: e.detail === 0 }))}
      >
        <span style={{ background: checkerBackground(props.value) }} />
      </button>
      <input
        className="field-input color-hex"
        aria-label={`${props.label} HEX`}
        // 不写 #，省地方（输入时有没有 # 都行）
        value={draft ?? hex.slice(1).toUpperCase()}
        spellCheck={false}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={(e) => {
          if (draft !== null) apply(e.target.value);
          setDraft(null);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur();
          if (e.key === 'Escape') {
            setDraft(null);
            e.currentTarget.blur();
          }
        }}
      />
      {alpha && (
        <AlphaInput
          label={t('color.alpha')}
          value={props.value.a}
          onCommit={(a) => {
            props.onChange({ ...props.value, a });
            props.onCommit();
          }}
        />
      )}
      {open && rootRef.current && (
        <ColorPicker
          value={props.value}
          alpha={alpha}
          label={props.label}
          anchor={rootRef.current}
          autoFocus={open.keyboard}
          onChange={props.onChange}
          onCommit={props.onCommit}
          onClose={() => setOpen(null)}
        />
      )}
    </div>
  );
}

/**
 * 只有色块的颜色输入（资源面板里颜色样式前面的那个）：点开颜色选择器，规则和 `ColorField` 一样
 */
export function ColorSwatch(props: {
  value: Color;
  onChange: (color: Color) => void;
  onCommit: () => void;
  label: string;
  alpha?: boolean;
  className?: string;
}): ReactNode {
  const rootRef = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState<{ keyboard: boolean } | null>(null);
  const { t } = useTranslation();
  return (
    <span className="color-swatch-anchor" ref={rootRef}>
      <button
        type="button"
        className={`color-swatch${props.className ? ` ${props.className}` : ''}${open ? ' is-active' : ''}`}
        title={props.label}
        aria-label={`${props.label} – ${t('color.open')}`}
        aria-haspopup="dialog"
        aria-expanded={!!open}
        onClick={(e) => setOpen((v) => (v ? null : { keyboard: e.detail === 0 }))}
      >
        <span style={{ background: checkerBackground(props.value) }} />
      </button>
      {open && rootRef.current && (
        <ColorPicker
          value={props.value}
          alpha={props.alpha ?? false}
          label={props.label}
          anchor={rootRef.current}
          autoFocus={open.keyboard}
          onChange={props.onChange}
          onCommit={props.onCommit}
          onClose={() => setOpen(null)}
        />
      )}
    </span>
  );
}
