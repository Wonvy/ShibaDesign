import {
  AlignHorizontalSpaceBetween,
  AlignVerticalSpaceBetween,
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  Bold,
  BringToFront,
  Check,
  ChevronDown,
  ChevronRight,
  ClipboardCopy,
  ClipboardPaste,
  Component,
  Contrast,
  Copy,
  Crop,
  Ellipsis,
  Expand,
  Eye,
  EyeOff,
  FlipHorizontal2,
  FlipVertical2,
  Grid3x3,
  Group,
  Italic,
  Layers,
  LayoutGrid,
  List,
  ListOrdered,
  Lock,
  LockOpen,
  Minus,
  PenTool,
  Plus,
  Presentation,
  Replace,
  RotateCcw,
  RotateCw,
  Scissors,
  SendToBack,
  Sparkles,
  Spline,
  SquareSplitHorizontal,
  SquaresExclude,
  SquaresIntersect,
  SquaresSubtract,
  SquaresUnite,
  Strikethrough,
  TextAlignCenter,
  TextAlignEnd,
  TextAlignJustify,
  TextAlignStart,
  Trash2,
  Underline,
  Ungroup,
  Unlink,
  type LucideIcon,
} from 'lucide-react';
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import {
  ARROW_HEADS,
  CHARACTER_STYLE_KEYS,
  dashKind,
  dashPreset,
  defaultLayoutGrid,
  fontsInUse,
  hasShapeStyle,
  rangeParagraphStyle,
  rangeStyle,
  rgba,
  sameStyleValue,
  solid,
  toCssColor,
  type ArrowHead,
  type BooleanOp,
  type CharacterStyle,
  type Color,
  type Fill,
  type ListKind,
  type Point,
  type SceneNode,
  type Stroke,
  type TextAlign,
  type TextNode,
} from '@shiba/core';
import {
  DEFAULT_FILL,
  DEFAULT_STROKE,
  previewAlign,
  previewDistribute,
  previewMatchSize,
  previewSwapPosition,
  type AlignTargetMode,
  type Editor,
  type OrderMode,
  type TextToggle,
} from '@shiba/editor';
import { showPanel } from '../dock/store';
import { useEditorState, useSelectedNodes } from '../editor/context';
import { pickImageFill } from '../files';
import { loadRecentFonts, recordRecentFont } from '../font-search';
import { mattingStatus, removeBackground, subscribeMatting } from '../matting';
import { useContextMenu } from '../menus/overlays';
import { ColorPicker, checkerBackground } from '../ui/ColorPicker';
import { revealSection } from '../ui/controls';
import { formatShortcut } from '../ui/shortcut';
import { toast } from '../ui/toast';
import { displayFontNames, useFontList } from './FontPicker';
import { placeSelectionToolbar, type LayoutRect } from './selection-toolbar-layout';
import {
  isSelectionToolbarTool,
  resolveSelectionToolbar,
  stepValueByWheel,
  type SelectionToolbarSection,
} from './selection-toolbar-model';

type PopoverKind =
  | 'font'
  | 'text-align'
  | 'text-color'
  | 'fill'
  | 'stroke'
  | 'line-style'
  | 'arrows'
  | 'opacity'
  | 'boolean'
  | 'align'
  | 'order'
  | 'more';

const POPOVER_MARGIN = 8;
const WHEEL_SETTLE_MS = 220;

const TEXT_ALIGN_ITEMS: { align: TextAlign; icon: LucideIcon; labelKey: string }[] = [
  { align: 'left', icon: TextAlignStart, labelKey: 'text.alignLeft' },
  { align: 'center', icon: TextAlignCenter, labelKey: 'text.alignCenter' },
  { align: 'right', icon: TextAlignEnd, labelKey: 'text.alignRight' },
  { align: 'justify', icon: TextAlignJustify, labelKey: 'text.alignJustify' },
];

const DASH_ITEMS = [
  { kind: 'solid' as const, labelKey: 'prop.solid' },
  { kind: 'dashed' as const, labelKey: 'prop.dashed' },
  { kind: 'dotted' as const, labelKey: 'prop.dotted' },
];

const QUICK_ARROWS: readonly (ArrowHead | 'none')[] = ['none', 'arrow', 'triangle', 'circle', 'diamond', 'bar'];
const INITIAL_STROKE: Stroke = { color: DEFAULT_STROKE, width: 2 };

const BOOLEAN_ITEMS: { op: BooleanOp; icon: LucideIcon; labelKey: string }[] = [
  { op: 'union', icon: SquaresUnite, labelKey: 'boolean.union' },
  { op: 'subtract', icon: SquaresSubtract, labelKey: 'boolean.subtract' },
  { op: 'intersect', icon: SquaresIntersect, labelKey: 'boolean.intersect' },
  { op: 'exclude', icon: SquaresExclude, labelKey: 'boolean.exclude' },
];

const ORDER_ITEMS: { mode: OrderMode; icon: LucideIcon; labelKey: string }[] = [
  { mode: 'front', icon: BringToFront, labelKey: 'order.front' },
  { mode: 'forward', icon: ArrowUp, labelKey: 'order.forward' },
  { mode: 'backward', icon: ArrowDown, labelKey: 'order.backward' },
  { mode: 'back', icon: SendToBack, labelKey: 'order.back' },
];

const ALIGN_MODES: { mode: AlignTargetMode; labelKey: string }[] = [
  { mode: 'left', labelKey: 'align.left' },
  { mode: 'hcenter', labelKey: 'align.hcenter' },
  { mode: 'right', labelKey: 'align.right' },
  { mode: 'top', labelKey: 'align.top' },
  { mode: 'vcenter', labelKey: 'align.vcenter' },
  { mode: 'bottom', labelKey: 'align.bottom' },
];

const hasFillNode = (node: SceneNode): node is Extract<SceneNode, { fill: unknown }> =>
  'fill' in node && node.type !== 'text';

/** 多选文本时的字符样式合并（和 TextPanel 一致） */
function mergeTextStyle(texts: readonly TextNode[]): ReturnType<typeof rangeStyle> {
  const [head, ...rest] = texts;
  const result = rangeStyle(head!, 0, head!.text.length);
  for (const node of rest) {
    const other = rangeStyle(node, 0, node.text.length);
    for (const key of CHARACTER_STYLE_KEYS) {
      if (other.mixed.has(key) || !sameStyleValue(key, other.style[key], result.style[key])) {
        result.mixed.add(key);
      }
    }
  }
  return result;
}

/** 迷你对齐图标（与排列面板同风格，14×14 清晰像素网格） */
function MiniAlignIcon({ mode }: { mode: AlignTargetMode }): ReactNode {
  const p = {
    width: 14,
    height: 14,
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.5,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true as const,
  };
  switch (mode) {
    case 'left':
      return (
        <svg {...p}>
          <path d="M3 3v10" />
          <rect x="5.5" y="6" width="7" height="4" rx="1.4" />
        </svg>
      );
    case 'hcenter':
      return (
        <svg {...p}>
          <path d="M8 2.5v3M8 10.5v3" />
          <rect x="4" y="6" width="8" height="4" rx="1.4" />
        </svg>
      );
    case 'right':
      return (
        <svg {...p}>
          <path d="M13 3v10" />
          <rect x="3.5" y="6" width="7" height="4" rx="1.4" />
        </svg>
      );
    case 'top':
      return (
        <svg {...p}>
          <path d="M3 3h10" />
          <rect x="6" y="5.5" width="4" height="7" rx="1.4" />
        </svg>
      );
    case 'vcenter':
      return (
        <svg {...p}>
          <path d="M2.5 8h3M10.5 8h3" />
          <rect x="6" y="4" width="4" height="8" rx="1.4" />
        </svg>
      );
    case 'bottom':
      return (
        <svg {...p}>
          <path d="M3 13h10" />
          <rect x="6" y="3.5" width="4" height="7" rx="1.4" />
        </svg>
      );
    case 'center':
      return (
        <svg {...p}>
          <path d="M8 4v8M4 8h8" />
        </svg>
      );
  }
}

/** 圆角图标（13×13） */
function CornerIcon(): ReactNode {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M4 12.5V8a4 4 0 0 1 4-4h4.5" />
    </svg>
  );
}

/** 线型图标（实线 / 虚线 / 点线） */
function DashIcon({ kind }: { kind: 'solid' | 'dashed' | 'dotted' | 'custom' }): ReactNode {
  if (kind === 'dotted') {
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
        <circle cx="3" cy="8" r="1.25" />
        <circle cx="6.33" cy="8" r="1.25" />
        <circle cx="9.66" cy="8" r="1.25" />
        <circle cx="13" cy="8" r="1.25" />
      </svg>
    );
  }
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      aria-hidden="true"
    >
      {kind === 'dashed' || kind === 'custom' ? (
        <path d="M2 8h3.2M6.8 8h2.8M11.2 8H14" />
      ) : (
        <path d="M2 8h12" strokeLinecap="round" />
      )}
    </svg>
  );
}

/** 挂在 body 上的轻量弹出面板，自动避开窗口边缘，点击外面或按 Esc 关闭 */
function FloatingPopover(props: {
  anchor: HTMLElement | null;
  preferAbove: boolean;
  label: string;
  className?: string;
  /** 编辑文字时弹出菜单不抢走隐藏输入框焦点，保持文字选区和输入法不断开 */
  preventFocusLoss?: boolean;
  onClose: () => void;
  children: ReactNode;
}): ReactNode {
  const popRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    const place = (): void => {
      const a = props.anchor?.getBoundingClientRect();
      const box = popRef.current?.getBoundingClientRect();
      if (!a || !box) return;
      const left = Math.max(
        POPOVER_MARGIN,
        Math.min(a.left + a.width / 2 - box.width / 2, window.innerWidth - box.width - POPOVER_MARGIN),
      );
      const below = a.bottom + 6;
      const above = a.top - 6 - box.height;
      let top = props.preferAbove ? above : below;
      if (top < POPOVER_MARGIN) top = below;
      if (top + box.height > window.innerHeight - POPOVER_MARGIN) {
        top = Math.max(POPOVER_MARGIN, above);
      }
      setPos((old) =>
        old && old.left === Math.round(left) && old.top === Math.round(top)
          ? old
          : { left: Math.round(left), top: Math.round(top) },
      );
    };
    place();
    window.addEventListener('resize', place);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(place);
    if (popRef.current) observer?.observe(popRef.current);
    return () => {
      window.removeEventListener('resize', place);
      observer?.disconnect();
    };
  }, [props.anchor, props.preferAbove]);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null;
      if (!target) return;
      if (popRef.current?.contains(target) || props.anchor?.contains(target)) return;
      props.onClose();
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      props.onClose();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [props.anchor, props.onClose]);

  if (!props.anchor) return null;
  return createPortal(
    <div
      ref={popRef}
      className={`st-popover${props.className ? ` ${props.className}` : ''}`}
      role="dialog"
      aria-label={props.label}
      style={{
        left: pos?.left ?? -9999,
        top: pos?.top ?? -9999,
        visibility: pos ? 'visible' : 'hidden',
      }}
      onPointerDown={(e) => {
        e.stopPropagation();
        if (props.preventFocusLoss && !(e.target instanceof HTMLInputElement)) e.preventDefault();
      }}
      onWheel={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (!e.metaKey && !e.ctrlKey) e.stopPropagation();
      }}
    >
      {props.children}
    </div>,
    document.body,
  );
}

/**
 * 给支持鼠标滚轮调参的控件挂非被动 wheel 监听：
 * React 的合成 onWheel 是被动的，无法 preventDefault；这里用原生监听阻止默认滚动并拦截冒泡。
 */
function WheelAdjust(props: {
  className?: string;
  onWheelStep: (deltaY: number, shiftKey: boolean) => void;
  children: ReactNode;
}): ReactNode {
  const ref = useRef<HTMLDivElement>(null);
  const onStepRef = useRef(props.onWheelStep);
  onStepRef.current = props.onWheelStep;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onWheel = (event: WheelEvent): void => {
      if (event.deltaY === 0 || event.ctrlKey || event.metaKey) return;
      event.preventDefault();
      event.stopPropagation();
      onStepRef.current(event.deltaY, event.shiftKey);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  return (
    <div ref={ref} className={props.className}>
      {props.children}
    </div>
  );
}

/** 紧凑数字输入框：用于字号、描边粗细、圆角，支持回车提交、上下方向键与鼠标滚轮微调 */
function CompactNumber(props: {
  value: number | null;
  min?: number;
  max?: number;
  step?: number;
  shiftStep?: number;
  label: string;
  width?: number;
  onCommit: (next: number) => void;
  /** 滚轮连续调整时的提交回调（带合并键，省略时回退到 onCommit） */
  onWheelCommit?: (next: number) => void;
  /** 自定义滚轮处理（例如多选 mixed 字号按字分别增减） */
  onWheelStep?: (deltaY: number, shiftKey: boolean) => void;
}): ReactNode {
  const [draft, setDraft] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const latestRef = useRef(props);
  latestRef.current = props;
  const shown = props.value === null ? '' : String(Math.round(props.value * 10) / 10);
  const clampVal = (v: number): number => {
    let out = v;
    if (props.min !== undefined) out = Math.max(props.min, out);
    if (props.max !== undefined) out = Math.min(props.max, out);
    return out;
  };
  const commit = (text: string): void => {
    setDraft(null);
    const trimmed = text.trim();
    if (!trimmed) return;
    const n = Number(trimmed);
    if (!Number.isFinite(n)) return;
    const next = clampVal(n);
    if (props.value === null || next !== Math.round(props.value * 10) / 10) props.onCommit(next);
  };

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent): void => {
      if (event.deltaY === 0 || event.ctrlKey || event.metaKey) return;
      event.preventDefault();
      event.stopPropagation();
      const cur = latestRef.current;
      setDraft(null);
      if (cur.onWheelStep) {
        cur.onWheelStep(event.deltaY, event.shiftKey);
        return;
      }
      const next = stepValueByWheel(cur.value ?? 0, event.deltaY, {
        min: cur.min,
        max: cur.max,
        step: cur.step,
        shiftStep: cur.shiftStep,
        shiftKey: event.shiftKey,
      });
      if (next !== null && next !== cur.value) {
        (cur.onWheelCommit ?? cur.onCommit)(next);
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  return (
    <input
      ref={inputRef}
      className="st-number"
      style={props.width ? { width: props.width } : undefined}
      inputMode="decimal"
      aria-label={props.label}
      title={props.label}
      placeholder="—"
      value={draft ?? shown}
      onFocus={(e) => e.currentTarget.select()}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={(e) => commit(e.target.value)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Enter') {
          commit(e.currentTarget.value);
          e.currentTarget.blur();
          return;
        }
        if (e.key === 'Escape') {
          setDraft(null);
          e.currentTarget.blur();
          return;
        }
        if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
          e.preventDefault();
          const base = props.value ?? 0;
          const delta = (e.shiftKey ? 10 : (props.step ?? 1)) * (e.key === 'ArrowUp' ? 1 : -1);
          const next = clampVal(Math.round((base + delta) * 10) / 10);
          setDraft(null);
          props.onCommit(next);
        }
      }}
    />
  );
}

/** 填充/描边色块的外观预览 */
function fillSwatchBackground(fill: Fill | null): string {
  if (!fill) return 'transparent';
  if (fill.type === 'solid') return checkerBackground(fill.color);
  if (fill.type === 'gradient') {
    const stops = fill.stops.map((s) => `${toCssColor(s.color)} ${Math.round(s.offset * 100)}%`).join(', ');
    return `linear-gradient(135deg, ${stops})`;
  }
  return 'var(--panel-3)';
}

/**
 * 选中元素后在鼠标点击附近动态弹出的浮动工具栏（类似 PowerPoint 迷你工具栏）：
 * - 按单选 / 多选 / 文本编辑 / 图片 / 形状 / 线条 / 画框 / 编组 / 画板 / 锁定自动切换对应的高频工具
 * - 拖动、平移、缩放或右键菜单打开时自动隐藏，松手后平稳出现并避开主工具栏与旋转手柄
 * - 可在“视图”菜单、“设置”对话框或本栏“更多”菜单里随时开关（记在浏览器本地偏好中）
 */
export function SelectionToolbar(props: { editor: Editor; host: RefObject<HTMLElement | null> }): ReactNode {
  const { editor, host: hostRef } = props;
  const { t, i18n } = useTranslation();
  const enabled = useEditorState((s) => s.view.selectionToolbar);
  const rulers = useEditorState((s) => s.view.rulers);
  const sizeLabel = useEditorState((s) => s.view.sizeLabel);
  const tool = useEditorState((s) => s.tool);
  const textEditing = useEditorState((s) => s.textEditing);
  const fillEditing = useEditorState((s) => s.fillEditing);
  const zoom = useEditorState((s) => s.zoom);
  const docVersion = useEditorState((s) => s.docVersion);
  const nodes = useSelectedNodes();
  const contextMenu = useContextMenu();
  const matting = useSyncExternalStore(subscribeMatting, mattingStatus);
  useFontList(editor);

  const selectionKey = useMemo(() => nodes.map((n) => n.id).join(','), [nodes]);
  const descriptor = useMemo(() => resolveSelectionToolbar(nodes, textEditing), [nodes, textEditing]);

  // 拖动或滚轮缩放平移时暂时隐藏，避免遮挡操作画面
  const [dragging, setDragging] = useState(false);
  const [wheeling, setWheeling] = useState(false);
  // 最近一次在画布上点击/松手的世界坐标，用于贴近鼠标位置弹出
  const [clickAnchor, setClickAnchor] = useState<{ world: Point; selection: string } | null>(null);
  const [openPopover, setOpenPopover] = useState<PopoverKind | null>(null);
  const [popoverAnchor, setPopoverAnchor] = useState<HTMLElement | null>(null);
  const [toolbarSize, setToolbarSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });

  const rootRef = useRef<HTMLDivElement>(null);
  const mergeKeyRef = useRef<string | null>(null);
  const draggingRef = useRef(false);
  const wheelMergeRef = useRef<{ kind: string; key: string; timer: ReturnType<typeof setTimeout> | null } | null>(null);

  // 连续滚轮调同一个参数合并成一步撤销，停顿片刻或换参数时封存
  const sealWheelHistory = useCallback(() => {
    const cur = wheelMergeRef.current;
    if (!cur) return;
    if (cur.timer) clearTimeout(cur.timer);
    wheelMergeRef.current = null;
    editor.store.sealHistory();
  }, [editor]);

  const wheelMergeKey = useCallback(
    (kind: string): string => {
      const cur = wheelMergeRef.current;
      if (cur && cur.kind !== kind) {
        if (cur.timer) clearTimeout(cur.timer);
        editor.store.sealHistory();
      }
      const key = cur && cur.kind === kind ? cur.key : editor.newMergeKey(`st-wheel:${kind}`);
      if (cur?.timer) clearTimeout(cur.timer);
      const timer = setTimeout(() => {
        wheelMergeRef.current = null;
        editor.store.sealHistory();
      }, 400);
      wheelMergeRef.current = { kind, key, timer };
      return key;
    },
    [editor],
  );

  useEffect(() => () => sealWheelHistory(), [sealWheelHistory]);

  // 选区或开关变化时关掉已打开的子菜单并清掉对齐预览
  useEffect(() => {
    setOpenPopover(null);
    setPopoverAnchor(null);
    editor.setAlignPreview(null);
  }, [selectionKey, enabled, tool, editor]);

  useEffect(() => {
    if (openPopover !== 'align') editor.setAlignPreview(null);
  }, [openPopover, editor]);

  // 监听画布上的鼠标按下/松手与滚轮：记录点击位置、拖动/滚轮期间自动隐藏
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let wheelTimer: ReturnType<typeof setTimeout> | null = null;
    let pointerButton: number | null = null;
    let spaceHeld = false;

    const isUiTarget = (target: EventTarget | null): boolean =>
      target instanceof Element &&
      Boolean(
        target.closest('.selection-toolbar, .floating-toolbar, .st-popover, .color-picker, .menu-list, .context-menu'),
      );

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.code === 'Space') spaceHeld = true;
    };
    const onKeyUp = (event: KeyboardEvent): void => {
      if (event.code === 'Space') spaceHeld = false;
    };
    const onBlur = (): void => {
      spaceHeld = false;
    };

    const onPointerDown = (event: PointerEvent): void => {
      if ((event.button !== 0 && event.button !== 1) || isUiTarget(event.target)) return;
      pointerButton = event.button;
      draggingRef.current = true;
      setDragging(true);
      setOpenPopover(null);
      setPopoverAnchor(null);
    };

    const onPointerUp = (event: PointerEvent): void => {
      if (!draggingRef.current) return;
      const wasPrimarySelect = pointerButton === 0 && !spaceHeld;
      pointerButton = null;
      draggingRef.current = false;
      setDragging(false);
      if (!wasPrimarySelect) return;
      const box = host.getBoundingClientRect();
      const x = event.clientX - box.left;
      const y = event.clientY - box.top;
      if (x >= 0 && y >= 0 && x <= box.width && y <= box.height) {
        const world = editor.screenToWorld(x, y);
        // 等编辑器的 pointerup 处理完选区后再把锚点和最新选区绑定
        queueMicrotask(() => {
          setClickAnchor({ world, selection: editor.selection.join(',') });
        });
      }
    };

    const onWheel = (event: WheelEvent): void => {
      if (isUiTarget(event.target)) return;
      setWheeling(true);
      setOpenPopover(null);
      setPopoverAnchor(null);
      if (wheelTimer) clearTimeout(wheelTimer);
      wheelTimer = setTimeout(() => {
        wheelTimer = null;
        setWheeling(false);
      }, WHEEL_SETTLE_MS);
    };

    host.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('pointerup', onPointerUp, true);
    window.addEventListener('pointercancel', onPointerUp, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('blur', onBlur);
    host.addEventListener('wheel', onWheel, { capture: true, passive: true });
    return () => {
      if (wheelTimer) clearTimeout(wheelTimer);
      host.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('pointerup', onPointerUp, true);
      window.removeEventListener('pointercancel', onPointerUp, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('blur', onBlur);
      host.removeEventListener('wheel', onWheel, true);
    };
  }, [editor, hostRef]);

  const visible =
    enabled &&
    !dragging &&
    !wheeling &&
    !contextMenu &&
    !fillEditing &&
    descriptor !== null &&
    isSelectionToolbarTool(tool, textEditing);

  // 测量浮动工具栏实际宽高，内容切换时自动重新摆位
  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!visible || !el) return;
    const measure = (): void => {
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      setToolbarSize((old) => (old.w === w && old.h === h ? old : { w, h }));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [visible, descriptor?.kind, selectionKey, docVersion]);

  const closePopover = useCallback(() => {
    setOpenPopover(null);
    setPopoverAnchor(null);
    mergeKeyRef.current = null;
    editor.setAlignPreview(null);
  }, [editor]);

  const togglePopover = useCallback(
    (kind: PopoverKind, anchor: HTMLElement | null) => {
      setOpenPopover((current) => {
        if (current === kind) {
          setPopoverAnchor(null);
          mergeKeyRef.current = null;
          return null;
        }
        setPopoverAnchor(anchor);
        mergeKeyRef.current = editor.newMergeKey(`st-${kind}`);
        return kind;
      });
    },
    [editor],
  );

  if (!visible || !descriptor) return null;

  const hostEl = hostRef.current;
  const hostBox = hostEl?.getBoundingClientRect();
  const hostSize = { w: hostBox?.width ?? editor.viewport.width, h: hostBox?.height ?? editor.viewport.height };
  if (hostSize.w <= 0 || hostSize.h <= 0) return null;

  // 计算选区在画布容器里的屏幕外框（跟随 zoom / docVersion 实时刷新）
  void zoom;
  void docVersion;
  const worldBounds = editor.selectionBounds();
  let selectionRect: LayoutRect | null = null;
  if (worldBounds) {
    const tl = editor.worldToScreen(worldBounds.x, worldBounds.y);
    const br = editor.worldToScreen(worldBounds.x + worldBounds.w, worldBounds.y + worldBounds.h);
    selectionRect = {
      x: Math.min(tl.x, br.x),
      y: Math.min(tl.y, br.y),
      w: Math.abs(br.x - tl.x),
      h: Math.abs(br.y - tl.y),
    };
  }

  // 画布主悬浮工具栏的位置：动态浮动栏主动避让，不互相遮挡
  let avoidRect: LayoutRect | null = null;
  const mainToolbarEl = hostEl?.querySelector<HTMLElement>('.floating-toolbar');
  if (mainToolbarEl && hostBox) {
    const tb = mainToolbarEl.getBoundingClientRect();
    avoidRect = { x: tb.left - hostBox.left, y: tb.top - hostBox.top, w: tb.width, h: tb.height };
  }

  const screenAnchor =
    clickAnchor && clickAnchor.selection === selectionKey
      ? editor.worldToScreen(clickAnchor.world.x, clickAnchor.world.y)
      : null;

  const placement = placeSelectionToolbar({
    anchor: screenAnchor,
    selectionRect,
    toolbar: toolbarSize.w > 0 ? toolbarSize : { w: 320, h: 38 },
    host: hostSize,
    rulers,
    hasRotateHandle: descriptor.hasRotateHandle,
    hasSizeLabel: sizeLabel && !textEditing,
    avoidRect,
  });

  const withShortcut = (label: string, command: string, args?: unknown): string => {
    const key = editor.keymap.keyFor(command, args);
    return key ? `${label} (${formatShortcut(key)})` : label;
  };

  // ───────────── 常用派生数据 ─────────────
  const first = nodes[0]!;
  const texts = nodes.filter((n): n is TextNode => n.type === 'text');
  const firstText = texts[0] ?? null;
  const editingTarget = firstText && textEditing?.nodeId === firstText.id ? textEditing : null;
  const textCaret = editingTarget !== null && editingTarget.start === editingTarget.end && firstText!.text.length > 0;
  const textCharState = firstText
    ? editingTarget?.typing && textCaret
      ? { style: editingTarget.typing, mixed: new Set<keyof CharacterStyle>() }
      : editingTarget
        ? rangeStyle(firstText, editingTarget.start, editingTarget.end)
        : mergeTextStyle(texts)
    : null;
  const textParaState = firstText
    ? editingTarget
      ? rangeParagraphStyle(firstText, editingTarget.start, editingTarget.end)
      : rangeParagraphStyle(firstText, 0, firstText.text.length)
    : null;

  const zhUi = i18n.language.startsWith('zh');
  const primarySlot: 'latin' | 'cjk' = zhUi ? 'cjk' : 'latin';
  const fontInfos = editor.fonts.familyInfos();
  const fontInfoMap = new Map(fontInfos.map((f) => [f.name, f]));
  const resolveFontLabel = (raw: string): string => {
    const info = fontInfos.find((f) => f.name === raw || f.name === editor.fonts.canonical(raw));
    return displayFontNames(raw, editor.fonts.label(raw), zhUi, info?.aliases).primary;
  };

  const fillable = nodes.filter(hasFillNode);
  const strokable = nodes.filter(hasShapeStyle);
  const firstFill: Fill | null = fillable[0]?.fill ?? null;
  const firstStroke: Stroke | null = strokable[0]?.stroke ?? null;

  const setFillColor = (color: Color, mergeKey?: string): void => {
    editor.updateSelection(
      'fill',
      (node) => (hasFillNode(node) ? ({ fill: solid(color) } as { fill: Fill | null }) : null),
      mergeKey,
    );
  };

  const setStrokeColor = (color: Color, mergeKey?: string): void => {
    editor.updateSelection(
      'stroke',
      (node) => {
        if (!hasShapeStyle(node)) return null;
        const base = node.stroke ?? INITIAL_STROKE;
        return { stroke: { ...base, color } };
      },
      mergeKey,
    );
  };

  const setStrokeWidth = (width: number, mergeKey?: string): void => {
    editor.updateSelection(
      'stroke',
      (node) => {
        if (!hasShapeStyle(node)) return null;
        if (width <= 0) return { stroke: null };
        const base = node.stroke ?? INITIAL_STROKE;
        return { stroke: { ...base, width } };
      },
      mergeKey,
    );
    if (!mergeKey) editor.store.sealHistory();
  };

  const patchStroke = (patch: Partial<Stroke>): void => {
    editor.updateSelection('stroke', (node) => {
      if (!hasShapeStyle(node)) return null;
      const base = node.stroke ?? INITIAL_STROKE;
      return { stroke: { ...base, ...patch } };
    });
    editor.store.sealHistory();
  };

  const setCornerRadius = (radius: number, mergeKey?: string): void => {
    editor.updateSelection(
      'corner radius',
      (node) =>
        node.type === 'rect' || node.type === 'frame'
          ? { cornerRadius: Math.max(0, radius), corners: undefined }
          : null,
      mergeKey,
    );
    if (!mergeKey) editor.store.sealHistory();
  };

  const setOpacityPercent = (percent: number, mergeKey?: string): void => {
    const next = Math.max(0, Math.min(1, percent / 100));
    editor.updateSelection('opacity', () => ({ opacity: next }), mergeKey);
    if (!mergeKey) editor.store.sealHistory();
  };

  const setChars = (patch: Partial<CharacterStyle>, options: { mergeKey?: string; refocus?: boolean } = {}): void => {
    editor.commands.run('text.style', { patch, ...options });
  };

  const setParagraph = (align: TextAlign): void => {
    editor.commands.run('text.paragraph', { patch: { align }, refocus: Boolean(textEditing) });
  };

  const textColor: Color = textCharState?.style.color ?? firstText?.fill?.color ?? rgba(0, 0, 0);
  const currentDash = firstStroke ? dashKind(firstStroke) : 'solid';
  const currentRadius =
    first.type === 'rect' || first.type === 'frame'
      ? nodes.every((n) => (n.type === 'rect' || n.type === 'frame') && n.cornerRadius === first.cornerRadius)
        ? first.cornerRadius
        : null
      : null;

  const opacityPercent = Math.round(first.opacity * 100);
  const allLocked = nodes.every((n) => n.locked);
  const allHidden = nodes.every((n) => !n.visible);

  // ───────────── 各功能区块渲染 ─────────────

  const renderSection = (section: SelectionToolbarSection): ReactNode => {
    switch (section) {
      case 'count':
        return (
          <span className="st-count" title={t('selectionToolbar.selectedCount', { count: descriptor.count })}>
            {descriptor.count}
          </span>
        );

      case 'text-font': {
        if (!textCharState) return null;
        const fontMixed = textCharState.mixed.has('fontFamily');
        const fontLabel = fontMixed ? t('text.mixed') : resolveFontLabel(textCharState.style.fontFamily[primarySlot]);
        const fontSize = textCharState.mixed.has('fontSize') ? null : textCharState.style.fontSize;
        const stepFontSizeByWheel = (deltaY: number, shiftKey: boolean): void => {
          const mergeKey = wheelMergeKey('fontSize');
          if (fontSize === null) {
            editor.commands.run('text.style', {
              map: {
                key: 'fontSize',
                next: (old: number) => stepValueByWheel(old, deltaY, { min: 1, max: 2000, shiftKey }) ?? old,
              },
              mergeKey,
              refocus: Boolean(textEditing),
            });
            return;
          }
          const next = stepValueByWheel(fontSize, deltaY, { min: 1, max: 2000, shiftKey });
          if (next !== null && next !== fontSize) {
            setChars({ fontSize: next }, { mergeKey, refocus: Boolean(textEditing) });
          }
        };
        return (
          <div className="st-group">
            <button
              type="button"
              className={`st-btn st-font-btn${openPopover === 'font' ? ' is-active' : ''}`}
              title={`${t('text.changeFont')}: ${fontLabel}`}
              aria-haspopup="menu"
              aria-expanded={openPopover === 'font'}
              onClick={(e) => togglePopover('font', e.currentTarget)}
            >
              <span className="st-font-name">{fontLabel}</span>
              <ChevronDown size={11} className="st-caret" />
            </button>
            <WheelAdjust className="st-stepper" onWheelStep={stepFontSizeByWheel}>
              <button
                type="button"
                className="st-step-btn"
                title={withShortcut(t('menu.fontSmaller'), 'text.fontStep', -1)}
                aria-label={t('menu.fontSmaller')}
                onClick={() => editor.commands.run('text.fontStep', -1)}
              >
                <Minus size={11} />
              </button>
              <CompactNumber
                label={t('text.size')}
                value={fontSize}
                min={1}
                max={2000}
                width={38}
                onCommit={(v) => setChars({ fontSize: v }, { refocus: Boolean(textEditing) })}
                onWheelStep={stepFontSizeByWheel}
              />
              <button
                type="button"
                className="st-step-btn"
                title={withShortcut(t('menu.fontBigger'), 'text.fontStep', 1)}
                aria-label={t('menu.fontBigger')}
                onClick={() => editor.commands.run('text.fontStep', 1)}
              >
                <Plus size={11} />
              </button>
            </WheelAdjust>
          </div>
        );
      }

      case 'text-format': {
        if (!textCharState || !textParaState) return null;
        const isOn = (key: TextToggle): boolean =>
          key === 'bold'
            ? textCharState.style.fontWeight >= 600 && !textCharState.mixed.has('fontWeight')
            : textCharState.style[key] && !textCharState.mixed.has(key);
        const curAlign = textParaState.style.align;
        const AlignIconComp = TEXT_ALIGN_ITEMS.find((i) => i.align === curAlign)?.icon ?? TextAlignStart;
        const toggles: { key: TextToggle; icon: LucideIcon; labelKey: string }[] =
          descriptor.kind === 'multi-text'
            ? [
                { key: 'bold', icon: Bold, labelKey: 'text.bold' },
                { key: 'italic', icon: Italic, labelKey: 'text.italic' },
                { key: 'underline', icon: Underline, labelKey: 'text.underline' },
              ]
            : [
                { key: 'bold', icon: Bold, labelKey: 'text.bold' },
                { key: 'italic', icon: Italic, labelKey: 'text.italic' },
                { key: 'underline', icon: Underline, labelKey: 'text.underline' },
                { key: 'strikethrough', icon: Strikethrough, labelKey: 'text.strikethrough' },
              ];
        return (
          <div className="st-group">
            {toggles.map(({ key, icon: Icon, labelKey }) => (
              <button
                key={key}
                type="button"
                className={`st-icon-btn${isOn(key) ? ' is-active' : ''}`}
                title={withShortcut(t(labelKey), 'text.toggle', key)}
                aria-label={t(labelKey)}
                aria-pressed={isOn(key)}
                onClick={() => editor.commands.run('text.toggle', key)}
              >
                <Icon size={14} />
              </button>
            ))}
            <button
              type="button"
              className={`st-icon-btn st-text-color-btn${openPopover === 'text-color' ? ' is-active' : ''}`}
              title={t('text.color')}
              aria-label={t('text.color')}
              onClick={(e) => togglePopover('text-color', e.currentTarget)}
            >
              <span className="st-text-color-a">A</span>
              <span className="st-text-color-bar" style={{ background: checkerBackground(textColor) }} />
            </button>
            <button
              type="button"
              className={`st-btn st-dropdown-btn${openPopover === 'text-align' ? ' is-active' : ''}`}
              title={t('selectionToolbar.paragraphAndList')}
              aria-label={t('selectionToolbar.paragraphAndList')}
              aria-haspopup="menu"
              aria-expanded={openPopover === 'text-align'}
              onClick={(e) => togglePopover('text-align', e.currentTarget)}
            >
              <AlignIconComp size={14} />
              <ChevronDown size={10} className="st-caret" />
            </button>
          </div>
        );
      }

      case 'fill':
        return (
          <div className="st-group">
            <button
              type="button"
              className={`st-swatch-btn${openPopover === 'fill' ? ' is-active' : ''}`}
              title={t('prop.fill')}
              aria-label={t('prop.fill')}
              onClick={(e) => {
                if (firstFill?.type === 'gradient') {
                  closePopover();
                  showPanel('properties');
                  revealSection('appearance');
                  return;
                }
                if (!firstFill) {
                  setFillColor(DEFAULT_FILL);
                  editor.store.sealHistory();
                }
                togglePopover('fill', e.currentTarget);
              }}
            >
              <span
                className={`st-swatch${!firstFill ? ' is-empty' : ''}`}
                style={firstFill ? { background: fillSwatchBackground(firstFill) } : undefined}
              />
            </button>
          </div>
        );

      case 'stroke':
        return (
          <div className="st-group">
            <button
              type="button"
              className={`st-swatch-btn${openPopover === 'stroke' ? ' is-active' : ''}`}
              title={t('prop.stroke')}
              aria-label={t('prop.stroke')}
              onClick={(e) => {
                if (!firstStroke) {
                  editor.updateSelection('stroke', (n) =>
                    hasShapeStyle(n) ? { stroke: { ...INITIAL_STROKE } } : null,
                  );
                  editor.store.sealHistory();
                }
                togglePopover('stroke', e.currentTarget);
              }}
            >
              <span
                className={`st-stroke-ring${!firstStroke ? ' is-empty' : ''}`}
                style={firstStroke ? { borderColor: toCssColor(firstStroke.color) } : undefined}
              />
            </button>
            {descriptor.count === 1 && (
              <CompactNumber
                label={t('prop.strokeWidth')}
                value={firstStroke?.width ?? 0}
                min={0}
                max={200}
                width={34}
                onCommit={(v) => setStrokeWidth(v)}
                onWheelCommit={(v) => setStrokeWidth(v, wheelMergeKey('strokeWidth'))}
              />
            )}
          </div>
        );

      case 'line-style':
        return (
          <div className="st-group">
            <button
              type="button"
              className={`st-btn st-dropdown-btn${openPopover === 'line-style' ? ' is-active' : ''}`}
              title={t('prop.strokeStyle')}
              aria-label={t('prop.strokeStyle')}
              aria-haspopup="menu"
              aria-expanded={openPopover === 'line-style'}
              onClick={(e) => togglePopover('line-style', e.currentTarget)}
            >
              <DashIcon kind={currentDash} />
              <ChevronDown size={10} className="st-caret" />
            </button>
            <button
              type="button"
              className={`st-btn st-dropdown-btn${openPopover === 'arrows' ? ' is-active' : ''}${
                firstStroke?.arrowStart || firstStroke?.arrowEnd ? ' is-on' : ''
              }`}
              title={t('prop.arrows')}
              aria-label={t('prop.arrows')}
              aria-haspopup="menu"
              aria-expanded={openPopover === 'arrows'}
              onClick={(e) => togglePopover('arrows', e.currentTarget)}
            >
              <ArrowUpRight size={14} />
              <ChevronDown size={10} className="st-caret" />
            </button>
          </div>
        );

      case 'corner': {
        const stepCornerByWheel = (deltaY: number, shiftKey: boolean): void => {
          const next = stepValueByWheel(currentRadius ?? 0, deltaY, { min: 0, max: 2000, shiftKey });
          if (next !== null && next !== currentRadius) setCornerRadius(next, wheelMergeKey('cornerRadius'));
        };
        return (
          <WheelAdjust className="st-group st-corner-group" onWheelStep={stepCornerByWheel}>
            <span className="st-mini-icon" title={t('prop.radius')}>
              <CornerIcon />
            </span>
            <CompactNumber
              label={t('prop.radius')}
              value={currentRadius}
              min={0}
              max={2000}
              width={34}
              onCommit={(v) => setCornerRadius(v)}
              onWheelStep={stepCornerByWheel}
            />
          </WheelAdjust>
        );
      }

      case 'image-actions':
        return (
          <div className="st-group">
            <button
              type="button"
              className="st-icon-btn"
              title={t('image.replace')}
              aria-label={t('image.replace')}
              onClick={() => void pickImageFill(editor)}
            >
              <Replace size={14} />
            </button>
            <button
              type="button"
              className="st-icon-btn"
              title={t('menu.adjustImagePosition')}
              aria-label={t('menu.adjustImagePosition')}
              onClick={() => editor.setFillEditing({ id: first.id, kind: 'image' })}
            >
              <Crop size={14} />
            </button>
            <button
              type="button"
              className="st-icon-btn"
              title={t('image.removeBg')}
              aria-label={t('image.removeBg')}
              disabled={matting.busy}
              onClick={() => void removeBackground(editor, [first.id])}
            >
              <Sparkles size={14} />
            </button>
            <button
              type="button"
              className="st-icon-btn"
              title={t('panel.image')}
              aria-label={t('panel.image')}
              onClick={() => showPanel('image')}
            >
              <Contrast size={14} />
            </button>
          </div>
        );

      case 'frame-actions': {
        const isClip = first.type === 'frame' && first.clip;
        return (
          <div className="st-group">
            <button
              type="button"
              className={`st-icon-btn${descriptor.hasAutoLayout ? ' is-active' : ''}`}
              title={withShortcut(
                t(descriptor.hasAutoLayout ? 'frame.removeAutoLayout' : 'frame.autoLayout'),
                descriptor.hasAutoLayout ? 'frame.removeAutoLayout' : 'frame.autoLayout',
              )}
              aria-label={t(descriptor.hasAutoLayout ? 'frame.removeAutoLayout' : 'frame.autoLayout')}
              aria-pressed={descriptor.hasAutoLayout}
              onClick={() =>
                editor.commands.run(descriptor.hasAutoLayout ? 'frame.removeAutoLayout' : 'frame.autoLayout')
              }
            >
              <LayoutGrid size={14} />
            </button>
            <button
              type="button"
              className={`st-icon-btn${isClip ? ' is-active' : ''}`}
              title={t('prop.clipContent')}
              aria-label={t('prop.clipContent')}
              aria-pressed={isClip}
              onClick={() => {
                editor.updateSelection('frame clip', (node) => (node.type === 'frame' ? { clip: !isClip } : null));
                editor.store.sealHistory();
              }}
            >
              <Crop size={14} />
            </button>
          </div>
        );
      }

      case 'group-actions':
        return (
          <div className="st-group">
            {descriptor.isMask && (
              <button
                type="button"
                className="st-btn"
                title={withShortcut(t('mask.release'), 'mask.toggle')}
                onClick={() => editor.commands.run('mask.release')}
              >
                <Scissors size={13} />
                <span>{t('mask.release')}</span>
              </button>
            )}
            {descriptor.isInstance && (
              <>
                <button
                  type="button"
                  className="st-icon-btn"
                  title={t('component.goToMain')}
                  aria-label={t('component.goToMain')}
                  disabled={!editor.commands.canRun('component.goToMain')}
                  onClick={() => editor.commands.run('component.goToMain')}
                >
                  <Component size={14} />
                </button>
                <button
                  type="button"
                  className="st-icon-btn"
                  title={t('component.reset')}
                  aria-label={t('component.reset')}
                  disabled={!editor.commands.canRun('component.reset')}
                  onClick={() => editor.commands.run('component.reset')}
                >
                  <RotateCcw size={14} />
                </button>
                <button
                  type="button"
                  className="st-icon-btn"
                  title={t('component.detach')}
                  aria-label={t('component.detach')}
                  disabled={!editor.commands.canRun('component.detach')}
                  onClick={() => editor.commands.run('component.detach')}
                >
                  <Unlink size={14} />
                </button>
              </>
            )}
            {!descriptor.isMask && !descriptor.isInstance && (
              <>
                <button
                  type="button"
                  className="st-icon-btn"
                  title={withShortcut(t('group.release'), 'group.release')}
                  aria-label={t('group.release')}
                  disabled={!editor.commands.canRun('group.release')}
                  onClick={() => editor.commands.run('group.release')}
                >
                  <Ungroup size={14} />
                </button>
                <button
                  type="button"
                  className="st-icon-btn"
                  title={withShortcut(t('frame.autoLayout'), 'frame.autoLayout')}
                  aria-label={t('frame.autoLayout')}
                  disabled={!editor.commands.canRun('frame.autoLayout')}
                  onClick={() => editor.commands.run('frame.autoLayout')}
                >
                  <LayoutGrid size={14} />
                </button>
              </>
            )}
          </div>
        );

      case 'artboard-actions': {
        const isSlide = first.type === 'artboard' && first.deck !== null;
        const hasGrids = first.type === 'artboard' && Boolean(first.layoutGrids?.length) && editor.view.layoutGrids;
        return (
          <div className="st-group">
            <button
              type="button"
              className="st-icon-btn"
              title={t('menu.fitContent')}
              aria-label={t('menu.fitContent')}
              disabled={!editor.commands.canRun('artboard.fitContent', first.id)}
              onClick={() => editor.commands.run('artboard.fitContent', first.id)}
            >
              <Expand size={14} />
            </button>
            <button
              type="button"
              className={`st-icon-btn${hasGrids ? ' is-active' : ''}`}
              title={t('menu.artboardGrids')}
              aria-label={t('menu.artboardGrids')}
              aria-pressed={hasGrids}
              onClick={() => {
                if (first.type !== 'artboard') return;
                if (!first.layoutGrids?.length) {
                  editor.store.transact('layout grids', (tx) =>
                    tx.update(first.id, { layoutGrids: [defaultLayoutGrid('columns')] }),
                  );
                  editor.store.sealHistory();
                  if (!editor.view.layoutGrids) editor.commands.run('view.toggle', 'layoutGrids');
                } else {
                  editor.commands.run('view.toggle', 'layoutGrids');
                }
              }}
            >
              <Grid3x3 size={14} />
            </button>
            <button
              type="button"
              className={`st-icon-btn${isSlide ? ' is-active' : ''}`}
              title={t(isSlide ? 'menu.unmakeSlide' : 'menu.makeSlide')}
              aria-label={t(isSlide ? 'menu.unmakeSlide' : 'menu.makeSlide')}
              aria-pressed={isSlide}
              onClick={() => editor.commands.run('artboard.toggleSlide', first.id)}
            >
              <Presentation size={14} />
            </button>
          </div>
        );
      }

      case 'path-actions':
        return (
          <div className="st-group">
            {descriptor.isPath && (
              <button
                type="button"
                className="st-icon-btn"
                title={withShortcut(t('tool.direct'), 'tool.set', 'direct')}
                aria-label={t('tool.direct')}
                onClick={() => editor.commands.run('tool.set', 'direct')}
              >
                <PenTool size={14} />
              </button>
            )}
            {descriptor.isBoolean && (
              <>
                <button
                  type="button"
                  className="st-icon-btn"
                  title={withShortcut(t('menu.flatten'), 'path.flatten')}
                  aria-label={t('menu.flatten')}
                  disabled={!editor.commands.canRun('path.flatten')}
                  onClick={() => editor.commands.run('path.flatten')}
                >
                  <Spline size={14} />
                </button>
                <button
                  type="button"
                  className="st-icon-btn"
                  title={t('boolean.release')}
                  aria-label={t('boolean.release')}
                  disabled={!editor.commands.canRun('boolean.release')}
                  onClick={() => editor.commands.run('boolean.release')}
                >
                  <Ungroup size={14} />
                </button>
              </>
            )}
          </div>
        );

      case 'boolean':
        return (
          <div className="st-group">
            <button
              type="button"
              className={`st-btn st-dropdown-btn${openPopover === 'boolean' ? ' is-active' : ''}`}
              title={t('panel.boolean')}
              aria-label={t('panel.boolean')}
              aria-haspopup="menu"
              aria-expanded={openPopover === 'boolean'}
              onClick={(e) => togglePopover('boolean', e.currentTarget)}
            >
              <SquaresUnite size={14} />
              <ChevronDown size={10} className="st-caret" />
            </button>
          </div>
        );

      case 'align':
        return (
          <div className="st-group">
            <button
              type="button"
              className={`st-btn st-dropdown-btn${openPopover === 'align' ? ' is-active' : ''}`}
              title={t('panel.align')}
              aria-label={t('panel.align')}
              aria-haspopup="menu"
              aria-expanded={openPopover === 'align'}
              onClick={(e) => togglePopover('align', e.currentTarget)}
            >
              <MiniAlignIcon mode="hcenter" />
              <ChevronDown size={10} className="st-caret" />
            </button>
          </div>
        );

      case 'multi-structure':
        return (
          <div className="st-group">
            <button
              type="button"
              className="st-icon-btn"
              title={withShortcut(t('group.create'), 'group.create')}
              aria-label={t('group.create')}
              disabled={!editor.commands.canRun('group.create')}
              onClick={() => editor.commands.run('group.create')}
            >
              <Group size={14} />
            </button>
            <button
              type="button"
              className="st-icon-btn"
              title={withShortcut(t('frame.autoLayout'), 'frame.autoLayout')}
              aria-label={t('frame.autoLayout')}
              disabled={!editor.commands.canRun('frame.autoLayout')}
              onClick={() => editor.commands.run('frame.autoLayout')}
            >
              <LayoutGrid size={14} />
            </button>
            {editor.commands.canRun('mask.toggle') && (
              <button
                type="button"
                className="st-icon-btn"
                title={withShortcut(t('mask.create'), 'mask.toggle')}
                aria-label={t('mask.create')}
                onClick={() => editor.commands.run('mask.toggle')}
              >
                <Scissors size={14} />
              </button>
            )}
          </div>
        );

      case 'transform':
        return (
          <div className="st-group">
            <button
              type="button"
              className="st-icon-btn"
              title={withShortcut(t('transform.flipH'), 'arrange.flip', 'horizontal')}
              aria-label={t('transform.flipH')}
              onClick={() => editor.commands.run('arrange.flip', 'horizontal')}
            >
              <FlipHorizontal2 size={14} />
            </button>
            <button
              type="button"
              className="st-icon-btn"
              title={withShortcut(t('transform.flipV'), 'arrange.flip', 'vertical')}
              aria-label={t('transform.flipV')}
              onClick={() => editor.commands.run('arrange.flip', 'vertical')}
            >
              <FlipVertical2 size={14} />
            </button>
          </div>
        );

      case 'opacity': {
        const stepOpacityByWheel = (deltaY: number, shiftKey: boolean): void => {
          const next = stepValueByWheel(opacityPercent, deltaY, {
            min: 0,
            max: 100,
            step: 5,
            shiftStep: 10,
            shiftKey,
          });
          if (next !== null && next !== opacityPercent) setOpacityPercent(next, wheelMergeKey('opacity'));
        };
        return (
          <WheelAdjust className="st-group" onWheelStep={stepOpacityByWheel}>
            <button
              type="button"
              className={`st-btn st-opacity-btn${openPopover === 'opacity' ? ' is-active' : ''}`}
              title={t('prop.opacity')}
              aria-label={t('prop.opacity')}
              aria-haspopup="dialog"
              aria-expanded={openPopover === 'opacity'}
              onClick={(e) => togglePopover('opacity', e.currentTarget)}
            >
              {opacityPercent}%
            </button>
          </WheelAdjust>
        );
      }

      case 'order':
        return (
          <div className="st-group">
            <button
              type="button"
              className={`st-btn st-dropdown-btn${openPopover === 'order' ? ' is-active' : ''}`}
              title={t('panel.order')}
              aria-label={t('panel.order')}
              aria-haspopup="menu"
              aria-expanded={openPopover === 'order'}
              onClick={(e) => togglePopover('order', e.currentTarget)}
            >
              <Layers size={14} />
              <ChevronDown size={10} className="st-caret" />
            </button>
          </div>
        );

      case 'common': {
        const isBoard = descriptor.kind === 'single-artboard';
        return (
          <div className="st-group">
            <button
              type="button"
              className="st-icon-btn"
              title={withShortcut(
                t(isBoard ? 'menu.duplicateArtboard' : 'menu.duplicate'),
                isBoard ? 'artboard.duplicate' : 'edit.duplicate',
              )}
              aria-label={t(isBoard ? 'menu.duplicateArtboard' : 'menu.duplicate')}
              onClick={() =>
                isBoard ? editor.commands.run('artboard.duplicate', first.id) : editor.commands.run('edit.duplicate')
              }
            >
              <Copy size={14} />
            </button>
            {!isBoard && (
              <button
                type="button"
                className={`st-icon-btn${allLocked ? ' is-active' : ''}`}
                title={withShortcut(t(allLocked ? 'menu.unlock' : 'menu.lock'), 'node.toggleLock')}
                aria-label={t(allLocked ? 'menu.unlock' : 'menu.lock')}
                onClick={() => editor.commands.run('node.toggleLock')}
              >
                {allLocked ? <LockOpen size={14} /> : <Lock size={14} />}
              </button>
            )}
            <button
              type="button"
              className="st-icon-btn is-danger"
              title={withShortcut(
                t(isBoard ? 'menu.deleteArtboard' : 'menu.delete'),
                isBoard ? 'artboard.delete' : 'edit.delete',
              )}
              aria-label={t(isBoard ? 'menu.deleteArtboard' : 'menu.delete')}
              onClick={() =>
                isBoard ? editor.commands.run('artboard.delete', first.id) : editor.commands.run('edit.delete')
              }
            >
              <Trash2 size={14} />
            </button>
          </div>
        );
      }

      case 'locked-actions':
        return (
          <div className="st-group">
            <button
              type="button"
              className="st-btn is-accent"
              title={withShortcut(t('menu.unlock'), 'node.toggleLock')}
              onClick={() => editor.commands.run('node.toggleLock')}
            >
              <LockOpen size={13} />
              <span>{t('menu.unlock')}</span>
            </button>
            <button
              type="button"
              className="st-icon-btn"
              title={withShortcut(t(allHidden ? 'menu.show' : 'menu.hide'), 'node.toggleVisible')}
              aria-label={t(allHidden ? 'menu.show' : 'menu.hide')}
              onClick={() => editor.commands.run('node.toggleVisible')}
            >
              {allHidden ? <Eye size={14} /> : <EyeOff size={14} />}
            </button>
          </div>
        );
    }
  };

  // ───────────── 弹出子面板渲染 ─────────────
  const preferAbove = placement.side === 'above';

  const renderPopover = (): ReactNode => {
    if (!openPopover || !popoverAnchor) return null;

    if (openPopover === 'fill' && firstFill?.type === 'solid') {
      return (
        <ColorPicker
          value={firstFill.color}
          alpha
          label={t('prop.fill')}
          anchor={popoverAnchor}
          onChange={(color) => setFillColor(color, mergeKeyRef.current ?? undefined)}
          onCommit={() => editor.store.sealHistory()}
          onClose={closePopover}
        />
      );
    }

    if (openPopover === 'stroke' && firstStroke) {
      return (
        <ColorPicker
          value={firstStroke.color}
          alpha
          label={t('prop.stroke')}
          anchor={popoverAnchor}
          onChange={(color) => setStrokeColor(color, mergeKeyRef.current ?? undefined)}
          onCommit={() => editor.store.sealHistory()}
          onClose={closePopover}
        />
      );
    }

    if (openPopover === 'text-color' && firstText) {
      return (
        <ColorPicker
          value={textColor}
          alpha
          label={t('text.color')}
          anchor={popoverAnchor}
          onChange={(color) => setChars({ color }, { mergeKey: mergeKeyRef.current ?? undefined })}
          onCommit={() => editor.store.sealHistory()}
          onClose={closePopover}
        />
      );
    }

    if (openPopover === 'font' && textCharState) {
      const quickDocNames: string[] = [];
      const pushFont = (name: string): void => {
        if (fontInfoMap.has(name) && !quickDocNames.includes(name)) quickDocNames.push(name);
      };
      for (const u of fontsInUse(editor.store)) pushFont(editor.fonts.canonical(u.family) ?? u.family);
      for (const info of fontInfos) if (info.origin === 'document') pushFont(info.name);
      const recentList = loadRecentFonts().filter((n) => fontInfoMap.has(n));
      const fontMixed = textCharState.mixed.has('fontFamily');
      const pickFont = (name: string): void => {
        closePopover();
        recordRecentFont(name);
        setChars({ fontFamily: { latin: name, cjk: name } }, { refocus: Boolean(textEditing) });
      };
      const row = (name: string, prefix: string): ReactNode => {
        const checked = !fontMixed && textCharState.style.fontFamily[primarySlot] === name;
        return (
          <button
            key={`${prefix}:${name}`}
            type="button"
            className={`st-menu-item${checked ? ' is-active' : ''}`}
            onClick={() => pickFont(name)}
          >
            <span className="st-menu-check">{checked ? <Check size={12} /> : null}</span>
            <span className="st-menu-text" style={{ fontFamily: `"${name.replace(/"/g, '')}", sans-serif` }}>
              {resolveFontLabel(name)}
            </span>
          </button>
        );
      };
      return (
        <FloatingPopover
          anchor={popoverAnchor}
          preferAbove={preferAbove}
          label={t('text.changeFont')}
          className="st-pop-menu"
          preventFocusLoss={Boolean(textEditing)}
          onClose={closePopover}
        >
          <div className="st-pop-heading">{t('fonts.quickDocument')}</div>
          {quickDocNames.length === 0 ? (
            <div className="st-pop-empty">{t('fonts.noDocFonts')}</div>
          ) : (
            quickDocNames.map((n) => row(n, 'doc'))
          )}
          {recentList.length > 0 && (
            <>
              <div className="st-pop-sep" />
              <div className="st-pop-heading">{t('fonts.originRecent')}</div>
              {recentList.slice(0, 8).map((n) => row(n, 'recent'))}
            </>
          )}
          <div className="st-pop-sep" />
          <button
            type="button"
            className="st-menu-item"
            onClick={() => {
              closePopover();
              showPanel('text');
            }}
          >
            <span className="st-menu-text">{t('fonts.more')}</span>
            <ChevronRight size={12} />
          </button>
        </FloatingPopover>
      );
    }

    if (openPopover === 'text-align' && textParaState) {
      const listOn = (kind: ListKind): boolean => textParaState.style.list === kind && !textParaState.mixed.has('list');
      const allVertical = texts.length > 0 && texts.every((n) => n.vertical === true);
      return (
        <FloatingPopover
          anchor={popoverAnchor}
          preferAbove={preferAbove}
          label={t('selectionToolbar.paragraphAndList')}
          preventFocusLoss={Boolean(textEditing)}
          onClose={closePopover}
        >
          <div className="st-pop-row">
            {TEXT_ALIGN_ITEMS.map(({ align, icon: Icon, labelKey }) => {
              const active = textParaState.style.align === align && !textParaState.mixed.has('align');
              return (
                <button
                  key={align}
                  type="button"
                  className={`st-icon-btn${active ? ' is-active' : ''}`}
                  title={t(labelKey)}
                  aria-label={t(labelKey)}
                  aria-pressed={active}
                  onClick={() => setParagraph(align)}
                >
                  <Icon size={14} />
                </button>
              );
            })}
          </div>
          <div className="st-pop-sep" />
          <div className="st-pop-row">
            <button
              type="button"
              className={`st-icon-btn${listOn('bullet') ? ' is-active' : ''}`}
              title={t('text.bullets')}
              aria-label={t('text.bullets')}
              aria-pressed={listOn('bullet')}
              onClick={() => editor.commands.run('text.list', 'bullet')}
            >
              <List size={14} />
            </button>
            <button
              type="button"
              className={`st-icon-btn${listOn('number') ? ' is-active' : ''}`}
              title={t('text.numbering')}
              aria-label={t('text.numbering')}
              aria-pressed={listOn('number')}
              onClick={() => editor.commands.run('text.list', 'number')}
            >
              <ListOrdered size={14} />
            </button>
            <button
              type="button"
              className={`st-btn${allVertical ? ' is-active' : ''}`}
              title={t('text.vertical')}
              aria-pressed={allVertical}
              onClick={() => editor.commands.run('text.vertical')}
            >
              {t('text.vertical')}
            </button>
          </div>
        </FloatingPopover>
      );
    }

    if (openPopover === 'line-style') {
      return (
        <FloatingPopover
          anchor={popoverAnchor}
          preferAbove={preferAbove}
          label={t('prop.strokeStyle')}
          onClose={closePopover}
        >
          <div className="st-pop-row">
            {DASH_ITEMS.map(({ kind, labelKey }) => (
              <button
                key={kind}
                type="button"
                className={`st-btn${currentDash === kind ? ' is-active' : ''}`}
                title={t(labelKey)}
                aria-pressed={currentDash === kind}
                onClick={() => {
                  const width = firstStroke?.width ?? INITIAL_STROKE.width;
                  patchStroke(dashPreset(kind, width));
                  closePopover();
                }}
              >
                <DashIcon kind={kind} />
                <span>{t(labelKey)}</span>
              </button>
            ))}
          </div>
        </FloatingPopover>
      );
    }

    if (openPopover === 'arrows') {
      const startArrow: ArrowHead | 'none' = firstStroke?.arrowStart ?? 'none';
      const endArrow: ArrowHead | 'none' = firstStroke?.arrowEnd ?? 'none';
      const renderArrowRow = (
        which: 'arrowStart' | 'arrowEnd',
        current: ArrowHead | 'none',
        titleKey: string,
      ): ReactNode => (
        <div className="st-arrow-section">
          <div className="st-pop-heading">{t(titleKey)}</div>
          <div className="st-pop-grid-3">
            {QUICK_ARROWS.filter((h) => h === 'none' || ARROW_HEADS.includes(h)).map((head) => (
              <button
                key={head}
                type="button"
                className={`st-chip${current === head ? ' is-active' : ''}`}
                onClick={() => patchStroke({ [which]: head === 'none' ? undefined : head })}
              >
                {t(head === 'none' ? 'prop.arrowNone' : `prop.arrow_${head}`)}
              </button>
            ))}
          </div>
        </div>
      );
      return (
        <FloatingPopover
          anchor={popoverAnchor}
          preferAbove={preferAbove}
          label={t('prop.arrows')}
          onClose={closePopover}
        >
          {renderArrowRow('arrowStart', startArrow, 'prop.arrowStart')}
          <div className="st-pop-sep" />
          {renderArrowRow('arrowEnd', endArrow, 'prop.arrowEnd')}
        </FloatingPopover>
      );
    }

    if (openPopover === 'opacity') {
      return (
        <FloatingPopover
          anchor={popoverAnchor}
          preferAbove={preferAbove}
          label={t('prop.opacity')}
          onClose={closePopover}
        >
          <WheelAdjust
            className="st-opacity-pop"
            onWheelStep={(deltaY, shiftKey) => {
              const next = stepValueByWheel(opacityPercent, deltaY, {
                min: 0,
                max: 100,
                step: 5,
                shiftStep: 10,
                shiftKey,
              });
              if (next !== null && next !== opacityPercent) setOpacityPercent(next, wheelMergeKey('opacity'));
            }}
          >
            <span className="st-pop-heading">{t('prop.opacity')}</span>
            <input
              type="range"
              min={0}
              max={100}
              value={opacityPercent}
              aria-label={t('prop.opacity')}
              onChange={(e) => {
                setOpacityPercent(Number(e.target.value), mergeKeyRef.current ?? undefined);
              }}
              onPointerUp={() => editor.store.sealHistory()}
              onKeyUp={() => editor.store.sealHistory()}
            />
            <span className="st-opacity-val">{opacityPercent}%</span>
          </WheelAdjust>
        </FloatingPopover>
      );
    }

    if (openPopover === 'boolean') {
      return (
        <FloatingPopover
          anchor={popoverAnchor}
          preferAbove={preferAbove}
          label={t('panel.boolean')}
          className="st-pop-menu"
          onClose={closePopover}
        >
          {BOOLEAN_ITEMS.map(({ op, icon: Icon, labelKey }) => (
            <button
              key={op}
              type="button"
              className="st-menu-item"
              disabled={!editor.commands.canRun('boolean.create', op)}
              onClick={() => {
                editor.commands.run('boolean.create', op);
                closePopover();
              }}
            >
              <Icon size={14} />
              <span className="st-menu-text">{t(labelKey)}</span>
            </button>
          ))}
          <div className="st-pop-sep" />
          <button
            type="button"
            className="st-menu-item"
            disabled={!editor.commands.canRun('boolean.divide')}
            onClick={() => {
              editor.commands.run('boolean.divide');
              closePopover();
            }}
          >
            <SquareSplitHorizontal size={14} />
            <span className="st-menu-text">{t('boolean.divide')}</span>
          </button>
          <button
            type="button"
            className="st-menu-item"
            disabled={!editor.commands.canRun('boolean.trim')}
            onClick={() => {
              editor.commands.run('boolean.trim');
              closePopover();
            }}
          >
            <Scissors size={14} />
            <span className="st-menu-text">{t('boolean.trim')}</span>
          </button>
        </FloatingPopover>
      );
    }

    if (openPopover === 'align') {
      return (
        <FloatingPopover
          anchor={popoverAnchor}
          preferAbove={preferAbove}
          label={t('panel.align')}
          onClose={closePopover}
        >
          <div className="st-pop-heading">{t('panel.align')}</div>
          <div className="st-pop-row">
            {ALIGN_MODES.map(({ mode, labelKey }) => (
              <button
                key={mode}
                type="button"
                className="st-icon-btn"
                title={t(labelKey)}
                aria-label={t(labelKey)}
                onMouseEnter={() => editor.setAlignPreview(previewAlign(editor, { mode }))}
                onMouseLeave={() => editor.setAlignPreview(null)}
                onClick={(e) => {
                  editor.setAlignPreview(null);
                  editor.commands.run('arrange.align', { mode, shift: e.shiftKey, stretch: e.ctrlKey || e.metaKey });
                }}
              >
                <MiniAlignIcon mode={mode} />
              </button>
            ))}
          </div>
          {(descriptor.canDistribute || descriptor.canSwapPosition || descriptor.canSwapText) && (
            <>
              <div className="st-pop-sep" />
              <div className="st-pop-row">
                {descriptor.canDistribute && (
                  <>
                    <button
                      type="button"
                      className="st-icon-btn"
                      title={t('distribute.hspacing')}
                      aria-label={t('distribute.hspacing')}
                      onMouseEnter={() => editor.setAlignPreview(previewDistribute(editor, 'hspacing'))}
                      onMouseLeave={() => editor.setAlignPreview(null)}
                      onClick={() => {
                        editor.setAlignPreview(null);
                        editor.commands.run('arrange.distribute', 'hspacing');
                      }}
                    >
                      <AlignHorizontalSpaceBetween size={14} />
                    </button>
                    <button
                      type="button"
                      className="st-icon-btn"
                      title={t('distribute.vspacing')}
                      aria-label={t('distribute.vspacing')}
                      onMouseEnter={() => editor.setAlignPreview(previewDistribute(editor, 'vspacing'))}
                      onMouseLeave={() => editor.setAlignPreview(null)}
                      onClick={() => {
                        editor.setAlignPreview(null);
                        editor.commands.run('arrange.distribute', 'vspacing');
                      }}
                    >
                      <AlignVerticalSpaceBetween size={14} />
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="st-chip"
                  title={t('arrange.matchWidth')}
                  disabled={!editor.commands.canRun('arrange.matchSize', 'width')}
                  onMouseEnter={() => editor.setAlignPreview(previewMatchSize(editor, { axis: 'width' }))}
                  onMouseLeave={() => editor.setAlignPreview(null)}
                  onClick={() => {
                    editor.setAlignPreview(null);
                    editor.commands.run('arrange.matchSize', 'width');
                  }}
                >
                  {t('selectionToolbar.matchW')}
                </button>
                <button
                  type="button"
                  className="st-chip"
                  title={t('arrange.matchHeight')}
                  disabled={!editor.commands.canRun('arrange.matchSize', 'height')}
                  onMouseEnter={() => editor.setAlignPreview(previewMatchSize(editor, { axis: 'height' }))}
                  onMouseLeave={() => editor.setAlignPreview(null)}
                  onClick={() => {
                    editor.setAlignPreview(null);
                    editor.commands.run('arrange.matchSize', 'height');
                  }}
                >
                  {t('selectionToolbar.matchH')}
                </button>
                {descriptor.canSwapPosition && (
                  <button
                    type="button"
                    className="st-chip"
                    title={t('arrange.swapPosition')}
                    disabled={!editor.commands.canRun('arrange.swapPosition')}
                    onMouseEnter={() => editor.setAlignPreview(previewSwapPosition(editor))}
                    onMouseLeave={() => editor.setAlignPreview(null)}
                    onClick={() => {
                      editor.setAlignPreview(null);
                      editor.commands.run('arrange.swapPosition');
                    }}
                  >
                    {t('selectionToolbar.swapPos')}
                  </button>
                )}
                {descriptor.canSwapText && (
                  <button
                    type="button"
                    className="st-chip"
                    title={t('arrange.swapText')}
                    disabled={!editor.commands.canRun('arrange.swapText')}
                    onClick={() => editor.commands.run('arrange.swapText')}
                  >
                    {t('selectionToolbar.swapText')}
                  </button>
                )}
              </div>
            </>
          )}
        </FloatingPopover>
      );
    }

    if (openPopover === 'order') {
      return (
        <FloatingPopover
          anchor={popoverAnchor}
          preferAbove={preferAbove}
          label={t('panel.order')}
          className="st-pop-menu"
          onClose={closePopover}
        >
          {ORDER_ITEMS.map(({ mode, icon: Icon, labelKey }) => (
            <button
              key={mode}
              type="button"
              className="st-menu-item"
              disabled={!editor.commands.canRun('arrange.order', mode)}
              onClick={() => {
                editor.commands.run('arrange.order', mode);
                closePopover();
              }}
            >
              <Icon size={14} />
              <span className="st-menu-text">{t(labelKey)}</span>
            </button>
          ))}
        </FloatingPopover>
      );
    }

    if (openPopover === 'more') {
      const canCopyStyle = editor.commands.canRun('edit.copyProperties');
      const canPasteStyle = editor.commands.canRun('edit.pasteProperties');
      const canRotate = editor.commands.canRun('arrange.rotate', 90);
      const canCreateComp = editor.commands.canRun('component.create');
      const canRemoveFill = fillable.length > 0 && firstFill !== null;
      const canRemoveStroke = strokable.length > 0 && firstStroke !== null;
      return (
        <FloatingPopover
          anchor={popoverAnchor}
          preferAbove={preferAbove}
          label={t('selectionToolbar.more')}
          className="st-pop-menu"
          onClose={closePopover}
        >
          {canCopyStyle && (
            <button
              type="button"
              className="st-menu-item"
              onClick={() => {
                editor.commands.run('edit.copyProperties');
                closePopover();
              }}
            >
              <ClipboardCopy size={13} />
              <span className="st-menu-text">{t('menu.copyProperties')}</span>
            </button>
          )}
          {canPasteStyle && (
            <button
              type="button"
              className="st-menu-item"
              onClick={() => {
                editor.commands.run('edit.pasteProperties');
                closePopover();
              }}
            >
              <ClipboardPaste size={13} />
              <span className="st-menu-text">{t('menu.pasteProperties')}</span>
            </button>
          )}
          {canRemoveFill && (
            <button
              type="button"
              className="st-menu-item"
              onClick={() => {
                editor.updateSelection('fill', (n) =>
                  hasFillNode(n) ? ({ fill: null } as { fill: Fill | null }) : null,
                );
                editor.store.sealHistory();
                closePopover();
              }}
            >
              <Minus size={13} />
              <span className="st-menu-text">{t('selectionToolbar.clearFill')}</span>
            </button>
          )}
          {canRemoveStroke && (
            <button
              type="button"
              className="st-menu-item"
              onClick={() => {
                setStrokeWidth(0);
                closePopover();
              }}
            >
              <Minus size={13} />
              <span className="st-menu-text">{t('selectionToolbar.clearStroke')}</span>
            </button>
          )}
          {canRotate && (
            <>
              <div className="st-pop-sep" />
              <button
                type="button"
                className="st-menu-item"
                onClick={() => {
                  editor.commands.run('arrange.rotate', 90);
                  closePopover();
                }}
              >
                <RotateCw size={13} />
                <span className="st-menu-text">{t('transform.rotate90')}</span>
              </button>
              <button
                type="button"
                className="st-menu-item"
                onClick={() => {
                  editor.commands.run('arrange.rotate', -90);
                  closePopover();
                }}
              >
                <RotateCcw size={13} />
                <span className="st-menu-text">{t('menu.rotateCcw')}</span>
              </button>
            </>
          )}
          {canCreateComp && (
            <button
              type="button"
              className="st-menu-item"
              onClick={() => {
                editor.commands.run('component.create');
                closePopover();
              }}
            >
              <Component size={13} />
              <span className="st-menu-text">{t('component.create')}</span>
            </button>
          )}
          <div className="st-pop-sep" />
          <button
            type="button"
            className="st-menu-item"
            onClick={() => {
              closePopover();
              editor.setView({ selectionToolbar: false });
              toast(t('selectionToolbar.disabledHint'));
            }}
          >
            <EyeOff size={13} />
            <span className="st-menu-text">{t('selectionToolbar.disable')}</span>
          </button>
        </FloatingPopover>
      );
    }

    return null;
  };

  const style: CSSProperties = {
    left: placement.left,
    top: placement.top,
    visibility: toolbarSize.w > 0 ? 'visible' : 'hidden',
  };

  return (
    <>
      <div
        ref={rootRef}
        className="selection-toolbar"
        data-kind={descriptor.kind}
        style={style}
        role="toolbar"
        aria-label={t('selectionToolbar.label')}
        onPointerDown={(event) => {
          event.stopPropagation();
          // 编辑文字时点击工具栏按钮不抢走隐藏输入框焦点，保持选区和输入法不断开
          if (textEditing && !(event.target instanceof HTMLInputElement)) {
            event.preventDefault();
          }
        }}
        onWheel={(event) => event.stopPropagation()}
      >
        {descriptor.sections.map((section, index) => (
          <Fragment key={section}>
            {index > 0 && <span className="st-sep" aria-hidden="true" />}
            {renderSection(section)}
          </Fragment>
        ))}
        {descriptor.kind !== 'text-editing' && (
          <>
            <span className="st-sep" aria-hidden="true" />
            <button
              type="button"
              className={`st-icon-btn${openPopover === 'more' ? ' is-active' : ''}`}
              title={t('selectionToolbar.more')}
              aria-label={t('selectionToolbar.more')}
              aria-haspopup="menu"
              aria-expanded={openPopover === 'more'}
              onClick={(e) => togglePopover('more', e.currentTarget)}
            >
              <Ellipsis size={14} />
            </button>
          </>
        )}
      </div>
      {renderPopover()}
    </>
  );
}
