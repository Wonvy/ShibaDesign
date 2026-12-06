import {
  AlignHorizontalSpaceBetween,
  AlignVerticalSpaceBetween,
  ArrowDown,
  ArrowUp,
  BringToFront,
  Check,
  ChevronDown,
  ChevronRight,
  Crop,
  Group,
  Hash,
  RotateCw,
  Scissors,
  SendToBack,
  SquareSplitHorizontal,
  SquaresExclude,
  SquaresIntersect,
  SquaresSubtract,
  SquaresUnite,
  Ungroup,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { MASK_MODES, type BooleanOp } from '@shiba/core';
import {
  ALIGN_REFERENCES,
  ANCHOR_POINTS,
  effectiveAlignReference,
  previewAlign,
  previewAnchorOrigin,
  previewDistribute,
  previewMatchSize,
  previewStepBlend,
  previewSwapPosition,
  type AlignReference,
  type AlignTargetMode,
  type AnchorPoint,
  type OrderMode,
} from '@shiba/editor';
import { IconButton, NumberField } from '../ui/controls';
import { formatShortcut } from '../ui/shortcut';
import { useEditorState } from '../editor/context';
import { displayName } from '../names';
import type { PanelProps } from './registry';

/** 按固定间距分布用的间距：只在这次打开里记着（和 Illustrator 的对齐面板一样，不进文档） */
let lastGap = 0;

/** 折叠状态：记住调整和层序子区块的收起状态（存在浏览器里，不进文档） */
const ADJUST_COLLAPSED_KEY = 'shiba.arrange.adjustCollapsed';
function loadAdjustCollapsed(): boolean {
  try {
    return localStorage.getItem(ADJUST_COLLAPSED_KEY) === '1';
  } catch {
    return false;
  }
}

function saveAdjustCollapsed(collapsed: boolean): void {
  try {
    localStorage.setItem(ADJUST_COLLAPSED_KEY, collapsed ? '1' : '0');
  } catch {
    // 隐私模式下忽略
  }
}

// ───────────── 几何对齐与调整图标（清晰克制，16×16 对齐像素网格） ─────────────

function AlignIcon({ kind }: { kind: AlignTargetMode | 'hspacing' | 'vspacing' }): ReactNode {
  const common = {
    width: 16,
    height: 16,
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.5,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true as const,
  };
  switch (kind) {
    case 'top':
      return (
        <svg {...common}>
          <path d="M3 3h10" />
          <rect x="6" y="5.5" width="4" height="7" rx="1.5" />
        </svg>
      );
    case 'bottom':
      return (
        <svg {...common}>
          <path d="M3 13h10" />
          <rect x="6" y="3.5" width="4" height="7" rx="1.5" />
        </svg>
      );
    case 'left':
      return (
        <svg {...common}>
          <path d="M3 3v10" />
          <rect x="5.5" y="6" width="7" height="4" rx="1.5" />
        </svg>
      );
    case 'right':
      return (
        <svg {...common}>
          <path d="M13 3v10" />
          <rect x="3.5" y="6" width="7" height="4" rx="1.5" />
        </svg>
      );
    case 'center':
      return (
        <svg {...common}>
          <path d="M3 5.5V4a1 1 0 0 1 1-1h1.5M10.5 3H12a1 1 0 0 1 1 1v1.5M13 10.5V12a1 1 0 0 1-1 1h-1.5M5.5 13H4a1 1 0 0 1-1-1v-1.5" />
          <path d="M8 5.5v5M5.5 8h5" />
        </svg>
      );
    case 'hcenter':
      return (
        <svg {...common}>
          <path d="M8 2.5v3M8 10.5v3" />
          <rect x="4" y="6" width="8" height="4" rx="1.5" />
        </svg>
      );
    case 'vcenter':
      return (
        <svg {...common}>
          <path d="M2.5 8h3M10.5 8h3" />
          <rect x="6" y="4" width="4" height="8" rx="1.5" />
        </svg>
      );
    case 'hspacing':
      return (
        <svg {...common}>
          <path d="M3 3v10M13 3v10" />
          <rect x="6.25" y="5" width="3.5" height="6" rx="1" fill="currentColor" stroke="none" />
        </svg>
      );
    case 'vspacing':
      return (
        <svg {...common}>
          <path d="M3 3h10M3 13h10" />
          <rect x="5" y="6.25" width="6" height="3.5" rx="1" fill="currentColor" stroke="none" />
        </svg>
      );
  }
}

function AdjustIcon({
  kind,
}: {
  kind: 'width' | 'height' | 'size' | 'swapPos' | 'swapText' | 'corner' | 'blend';
}): ReactNode {
  const common = {
    width: 16,
    height: 16,
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.4,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true as const,
  };
  switch (kind) {
    case 'width':
      return (
        <svg {...common}>
          <path d="M3 8V4.5A1.5 1.5 0 0 1 4.5 3h7A1.5 1.5 0 0 1 13 4.5V8" />
          <path d="M3 11.5h10M5 9.5 3 11.5 5 13.5M11 9.5l2 2-2 2" />
        </svg>
      );
    case 'height':
      return (
        <svg {...common}>
          <path d="M8 3H4.5A1.5 1.5 0 0 0 3 4.5v7A1.5 1.5 0 0 0 4.5 13H8" />
          <path d="M11.5 3v10M9.5 5 11.5 3 13.5 5M9.5 11l2 2 2-2" />
        </svg>
      );
    case 'size':
      return (
        <svg {...common}>
          <rect x="3" y="8" width="5" height="5" rx="1" />
          <path d="M3 5.5V4a1 1 0 0 1 1-1h1.5M8 3h1.5M11.5 3H12a1 1 0 0 1 1 1v1.5M13 8v1.5M13 11.5V12a1 1 0 0 1-1 1h-1.5" />
        </svg>
      );
    case 'swapPos':
      return (
        <svg {...common}>
          <rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1" />
          <rect x="9" y="9" width="4.5" height="4.5" rx="1" />
          <path d="M9.5 4h1.5a1.5 1.5 0 0 1 1.5 1.5V7M10.8 2.8 9.5 4l1.3 1.2" />
          <path d="M6.5 12H5A1.5 1.5 0 0 1 3.5 10.5V9M5.2 13.2 6.5 12l-1.3-1.2" />
        </svg>
      );
    case 'swapText':
      return (
        <svg {...common}>
          <path d="M2.5 4.5h6M5.5 4.5v8M9.5 8h4M11.5 8v4.5" />
        </svg>
      );
    case 'corner':
      return (
        <svg {...common}>
          <path d="M4 13V8a4 4 0 0 1 4-4h5" />
        </svg>
      );
    case 'blend':
      return (
        <svg {...common}>
          <rect x="2.2" y="10.2" width="3.6" height="3.6" rx="0.8" />
          <rect x="5.4" y="6.6" width="5.2" height="5.2" rx="1" />
          <rect x="8.6" y="2.2" width="5.4" height="5.4" rx="1.2" />
        </svg>
      );
  }
}

const DISTRIBUTE_GAP: { axis: 'x' | 'y'; icon: LucideIcon }[] = [
  { axis: 'x', icon: AlignHorizontalSpaceBetween },
  { axis: 'y', icon: AlignVerticalSpaceBetween },
];

const ORDER: { mode: OrderMode; icon: LucideIcon }[] = [
  { mode: 'front', icon: BringToFront },
  { mode: 'forward', icon: ArrowUp },
  { mode: 'backward', icon: ArrowDown },
  { mode: 'back', icon: SendToBack },
];

const BOOLEAN: { op: BooleanOp; icon: LucideIcon }[] = [
  { op: 'union', icon: SquaresUnite },
  { op: 'subtract', icon: SquaresSubtract },
  { op: 'intersect', icon: SquaresIntersect },
  { op: 'exclude', icon: SquaresExclude },
];

/** 对齐区域悬停目标，用于实时刷新标题、提示及画布坐标预览 */
type HoverTarget =
  | { kind: 'align'; mode: AlignTargetMode }
  | { kind: 'distribute'; mode: 'hspacing' | 'vspacing' }
  | { kind: 'order'; mode: OrderMode }
  | { kind: 'boolean'; op: BooleanOp }
  | { kind: 'origin'; origin: AnchorPoint }
  | { kind: 'matchSize'; axis: 'width' | 'height' | 'both' }
  | { kind: 'swapPos' }
  | { kind: 'stepBlend' }
  | { kind: 'adjustLabel'; labelKey: string; hintKey?: string }
  | null;

const STRETCH_MODES = new Set<AlignTargetMode>(['left', 'right', 'top', 'bottom']);

/**
 * 重整优化后的「对齐与调整」面板（参考 ShibaPPT 简报侧栏的设计选项卡）：
 * 1. 对齐区：动态标题 + 右侧参照对象下拉（选择范围/先选/后选/画板/参考线 + 按视觉边界），
 *    左侧十字坐标对齐盘（上/左/居中/右/下）+ 右侧 3×4 网格（居中分布 / 层序 / 四种布尔），
 *    悬停时实时在画布绘制对齐坐标线、坐标数值胶囊与虚线预览框，支持 Shift 整体偏移与 Ctrl 延伸对齐。
 * 2. 调整区（可折叠）：左侧 3×3 九宫格参考点（中间高亮方块，同步画布锚点可视化），
 *    右侧网格（统一宽/高/大小/旋转、交换位置/文本、统一圆角）。
 * 3. 紧凑底条：按固定间距分布、层序与编组/包画框快捷按钮。
 */
export function ArrangePanel({ editor, nodes }: PanelProps): ReactNode {
  const { t } = useTranslation();
  const alignRef = useEditorState((s) => effectiveAlignReference(editor, s.view.alignReference));
  const origin = useEditorState((s) => s.view.transformOrigin);
  const visual = useEditorState((s) => s.view.alignVisual);
  const keyId = useEditorState((s) => s.keyObject);
  const anchors = useEditorState((s) => (s.tool === 'direct' ? s.pickedAnchors : 0));
  const docVersion = useEditorState((s) => s.docVersion);

  const [gap, setGap] = useState(lastGap);
  const [adjustCollapsed, setAdjustCollapsed] = useState(loadAdjustCollapsed);
  const [refMenuOpen, setRefMenuOpen] = useState(false);
  const [hover, setHover] = useState<HoverTarget>(null);
  const [mods, setMods] = useState<{ shift: boolean; ctrl: boolean }>({ shift: false, ctrl: false });

  const refDropdownRef = useRef<HTMLDivElement>(null);

  const key = keyId ? editor.store.get(keyId) : undefined;
  const many = nodes.length > 1;
  const orderable = nodes.some((n) => n.type !== 'artboard');
  const only = nodes.length === 1 ? nodes[0] : undefined;
  const existingBool = only?.type === 'boolean' ? only : null;
  const boolCommand = existingBool ? 'boolean.setOp' : 'boolean.create';

  const can = (command: string, args?: unknown) => editor.commands.canRun(command, args);
  const run = (command: string, args?: unknown) => () => editor.commands.run(command, args);

  // 点击外部或按 Esc 关闭参照对象下拉
  useEffect(() => {
    if (!refMenuOpen) return;
    const onPointerDown = (event: PointerEvent): void => {
      if (!refDropdownRef.current?.contains(event.target as Node)) setRefMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setRefMenuOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [refMenuOpen]);

  // 悬停按钮期间实时响应 Shift / Ctrl(⌘) 修饰键变化
  useEffect(() => {
    if (!hover) return;
    const sync = (event: KeyboardEvent): void => {
      setMods({ shift: event.shiftKey, ctrl: event.ctrlKey || event.metaKey });
    };
    const reset = (): void => setMods({ shift: false, ctrl: false });
    window.addEventListener('keydown', sync);
    window.addEventListener('keyup', sync);
    window.addEventListener('blur', reset);
    return () => {
      window.removeEventListener('keydown', sync);
      window.removeEventListener('keyup', sync);
      window.removeEventListener('blur', reset);
    };
  }, [hover]);

  // 根据当前悬停按钮和修饰键同步计算预览，面板坐标提示与画布叠层共享同一份结果（无首帧滞后）
  const activePreview = useMemo(() => {
    void docVersion;
    void alignRef;
    void visual;
    void keyId;
    void nodes;
    if (!hover) return null;
    if (hover.kind === 'align') {
      const stretch = mods.ctrl && STRETCH_MODES.has(hover.mode);
      const shift = !stretch && mods.shift;
      return previewAlign(editor, { mode: hover.mode, shift, stretch });
    }
    if (hover.kind === 'distribute') return previewDistribute(editor, hover.mode);
    if (hover.kind === 'origin') return previewAnchorOrigin(editor, hover.origin);
    if (hover.kind === 'matchSize') {
      return previewMatchSize(editor, {
        axis: hover.axis,
        origin,
        keepAspect: mods.shift && hover.axis !== 'both',
      });
    }
    if (hover.kind === 'swapPos') return previewSwapPosition(editor, origin);
    if (hover.kind === 'stepBlend') return previewStepBlend(editor, { origin, includePosition: mods.shift });
    return null;
  }, [editor, hover, mods, origin, alignRef, visual, keyId, nodes, docVersion]);

  useEffect(() => {
    editor.setAlignPreview(activePreview);
  }, [editor, activePreview]);

  // 卸载时清掉画布预览
  useEffect(() => () => editor.setAlignPreview(null), [editor]);

  const enterHover = (next: HoverTarget, event?: ReactMouseEvent): void => {
    if (event) setMods({ shift: event.shiftKey, ctrl: event.ctrlKey || event.metaKey });
    setHover(next);
  };

  const leaveHover = (): void => {
    setHover(null);
  };

  const handleAlignClick = (mode: AlignTargetMode, event: ReactMouseEvent): void => {
    const stretch = (event.ctrlKey || event.metaKey) && STRETCH_MODES.has(mode);
    const shift = !stretch && event.shiftKey;
    editor.commands.run('arrange.align', { mode, shift, stretch });
  };

  const handleWheelReference = (event: React.WheelEvent): void => {
    event.preventDefault();
    const index = ALIGN_REFERENCES.indexOf(alignRef);
    const step = event.deltaY > 0 ? 1 : -1;
    const next = ALIGN_REFERENCES[(index + step + ALIGN_REFERENCES.length) % ALIGN_REFERENCES.length]!;
    editor.commands.run('view.alignReference', next);
  };

  const toggleAdjust = (): void => {
    setAdjustCollapsed((prev) => {
      const next = !prev;
      saveAdjustCollapsed(next);
      return next;
    });
  };

  // 计算对齐区动态标题
  const alignHeading = (() => {
    if (hover?.kind === 'align') {
      const base = t(`align.${hover.mode}`);
      if (mods.ctrl && STRETCH_MODES.has(hover.mode)) return `${base} (${t('align.modeStretch')})`;
      if (mods.shift) return `${base} (${t('align.modeShift')})`;
      return base;
    }
    if (hover?.kind === 'distribute') return t(`distribute.${hover.mode}`);
    if (hover?.kind === 'order') return t(`order.${hover.mode}`);
    if (hover?.kind === 'boolean') return t(`boolean.${hover.op}`);
    return t('arrange.rowAlign');
  })();

  // 计算调整区动态标题
  const adjustHeading = (() => {
    if (hover?.kind === 'origin') return `${t('arrange.origin')} · ${t(`arrange.anchor_${hover.origin}`)}`;
    if (hover?.kind === 'matchSize') {
      const keyName =
        hover.axis === 'width'
          ? 'arrange.matchWidth'
          : hover.axis === 'height'
            ? 'arrange.matchHeight'
            : 'arrange.matchSize';
      return mods.shift && hover.axis !== 'both' ? `${t(keyName)} (${t('arrange.keepAspect')})` : t(keyName);
    }
    if (hover?.kind === 'swapPos') return t('arrange.swapPosition');
    if (hover?.kind === 'stepBlend') {
      return mods.shift ? `${t('arrange.stepBlend')} (${t('arrange.stepBlendShift')})` : t('arrange.stepBlend');
    }
    if (hover?.kind === 'adjustLabel') return t(hover.labelKey);
    return t('arrange.sectionAdjust');
  })();

  const alignBtnClass = (mode: AlignTargetMode): string => {
    const isHovered = hover?.kind === 'align' && hover.mode === mode;
    if (isHovered && mods.ctrl && STRETCH_MODES.has(mode)) return 'design-btn is-ctrl';
    if (isHovered && mods.shift) return 'design-btn is-shift';
    return 'design-btn';
  };

  const alignTooltip = (mode: AlignTargetMode): string => {
    const label = t(`align.${mode}`);
    const keyText = mode !== 'center' ? editor.keymap.keyFor('arrange.align', mode) : undefined;
    const title = keyText ? `${label} (${formatShortcut(keyText)})` : label;
    const hints = [t('align.shiftHint'), ...(STRETCH_MODES.has(mode) ? [t('align.ctrlHint')] : [])];
    return `${title}\n${hints.join(' · ')}`;
  };

  // 当前选区的紧凑坐标提示（当悬停对齐/分布按钮时显示目标坐标）
  const liveCoordHint = (() => {
    if (hover?.kind === 'align') {
      if (activePreview?.centerLabel) {
        return `${alignHeading} · X ${Math.round(activePreview.centerLabel.x)} / Y ${Math.round(activePreview.centerLabel.y)}`;
      }
      const line = activePreview?.lines[0];
      if (line) return `${alignHeading} · ${line.axisLabel} ${Math.round(line.coord)}`;
    }
    if (hover?.kind === 'origin') {
      return `${t('arrange.anchorHint', { anchor: t(`arrange.anchor_${hover.origin}`) })}`;
    }
    if (hover?.kind === 'matchSize') {
      return hover.axis !== 'both' ? t('arrange.matchSizeShiftHint') : t('arrange.matchOriginHint');
    }
    if (hover?.kind === 'swapPos') return t('arrange.swapOriginHint');
    if (hover?.kind === 'stepBlend') return t('arrange.stepBlendHint');
    if (hover?.kind === 'adjustLabel' && hover.hintKey) return t(hover.hintKey);
    return null;
  })();

  const refLabel = key ? displayName(key, t, editor.store) : t(`align.ref_${alignRef}`);

  return (
    <div className="design-arrange">
      {/* ───────── 对齐区块（十字坐标盘 + 2×4 分布与布尔 + 右上参照下拉） ───────── */}
      <div className="design-block" onMouseLeave={leaveHover}>
        <div className="design-block-head">
          <span className="design-block-title">{alignHeading}</span>
          <div className="ref-picker" ref={refDropdownRef}>
            <button
              type="button"
              className={`ref-picker-trigger${refMenuOpen ? ' is-open' : ''}${key ? ' is-key' : ''}`}
              title={t('align.referenceHint')}
              aria-haspopup="menu"
              aria-expanded={refMenuOpen}
              onClick={() => setRefMenuOpen((open) => !open)}
              onWheel={handleWheelReference}
            >
              <span className="ref-picker-text">{refLabel}</span>
              <ChevronDown size={12} className="ref-picker-caret" />
            </button>
            {refMenuOpen && (
              <div className="ref-picker-menu" role="menu" aria-label={t('align.reference')}>
                <div className="ref-picker-heading">{t('align.reference')}</div>
                {ALIGN_REFERENCES.map((ref) => {
                  const active = !key && alignRef === ref;
                  return (
                    <button
                      key={ref}
                      type="button"
                      role="menuitemradio"
                      aria-checked={active}
                      className={`ref-picker-item${active ? ' is-active' : ''}`}
                      onClick={() => {
                        if (key) editor.setKeyObject(null);
                        editor.commands.run('view.alignReference', ref);
                        setRefMenuOpen(false);
                      }}
                    >
                      <span className="ref-picker-check">{active && <Check size={12} />}</span>
                      <span>{t(`align.ref_${ref}`)}</span>
                    </button>
                  );
                })}
                <div className="ref-picker-sep" />
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={visual}
                  className={`ref-picker-item${visual ? ' is-active' : ''}`}
                  onClick={() => editor.commands.run('view.toggle', 'alignVisual')}
                >
                  <span className="ref-picker-check">{visual && <Check size={12} />}</span>
                  <span>{t('align.visualShort')}</span>
                </button>
              </div>
            )}
          </div>
        </div>

        <div className="align-board">
          {/* 左侧：十字形坐标方向盘 */}
          <div className="align-dpad" role="group" aria-label={t('arrange.rowAlign')}>
            <button
              type="button"
              className={`${alignBtnClass('top')} dpad-top`}
              title={alignTooltip('top')}
              aria-label={t('align.top')}
              disabled={!can('arrange.align', 'top')}
              onClick={(e) => handleAlignClick('top', e)}
              onMouseEnter={(e) => enterHover({ kind: 'align', mode: 'top' }, e)}
              onMouseLeave={leaveHover}
            >
              <AlignIcon kind="top" />
            </button>
            <button
              type="button"
              className={`${alignBtnClass('left')} dpad-left`}
              title={alignTooltip('left')}
              aria-label={t('align.left')}
              disabled={!can('arrange.align', 'left')}
              onClick={(e) => handleAlignClick('left', e)}
              onMouseEnter={(e) => enterHover({ kind: 'align', mode: 'left' }, e)}
              onMouseLeave={leaveHover}
            >
              <AlignIcon kind="left" />
            </button>
            <button
              type="button"
              className={`${alignBtnClass('center')} dpad-center`}
              title={alignTooltip('center')}
              aria-label={t('align.center')}
              disabled={!can('arrange.align', 'center')}
              onClick={(e) => handleAlignClick('center', e)}
              onMouseEnter={(e) => enterHover({ kind: 'align', mode: 'center' }, e)}
              onMouseLeave={leaveHover}
            >
              <AlignIcon kind="center" />
            </button>
            <button
              type="button"
              className={`${alignBtnClass('right')} dpad-right`}
              title={alignTooltip('right')}
              aria-label={t('align.right')}
              disabled={!can('arrange.align', 'right')}
              onClick={(e) => handleAlignClick('right', e)}
              onMouseEnter={(e) => enterHover({ kind: 'align', mode: 'right' }, e)}
              onMouseLeave={leaveHover}
            >
              <AlignIcon kind="right" />
            </button>
            <button
              type="button"
              className={`${alignBtnClass('bottom')} dpad-bottom`}
              title={alignTooltip('bottom')}
              aria-label={t('align.bottom')}
              disabled={!can('arrange.align', 'bottom')}
              onClick={(e) => handleAlignClick('bottom', e)}
              onMouseEnter={(e) => enterHover({ kind: 'align', mode: 'bottom' }, e)}
              onMouseLeave={leaveHover}
            >
              <AlignIcon kind="bottom" />
            </button>
          </div>

          {/* 右侧：3×4 快捷网格（第 1 行：居中与分布；第 2 行：层序；第 3 行：布尔运算） */}
          <div className="align-right-grid">
            <button
              type="button"
              className={alignBtnClass('hcenter')}
              title={alignTooltip('hcenter')}
              aria-label={t('align.hcenter')}
              disabled={!can('arrange.align', 'hcenter')}
              onClick={(e) => handleAlignClick('hcenter', e)}
              onMouseEnter={(e) => enterHover({ kind: 'align', mode: 'hcenter' }, e)}
              onMouseLeave={leaveHover}
            >
              <AlignIcon kind="hcenter" />
            </button>
            <button
              type="button"
              className={alignBtnClass('vcenter')}
              title={alignTooltip('vcenter')}
              aria-label={t('align.vcenter')}
              disabled={!can('arrange.align', 'vcenter')}
              onClick={(e) => handleAlignClick('vcenter', e)}
              onMouseEnter={(e) => enterHover({ kind: 'align', mode: 'vcenter' }, e)}
              onMouseLeave={leaveHover}
            >
              <AlignIcon kind="vcenter" />
            </button>
            <button
              type="button"
              className="design-btn"
              title={withKey(editor, t('distribute.hspacing'), 'arrange.distribute', 'hspacing')}
              aria-label={t('distribute.hspacing')}
              disabled={!can('arrange.distribute', 'hspacing')}
              onClick={run('arrange.distribute', 'hspacing')}
              onMouseEnter={(e) => enterHover({ kind: 'distribute', mode: 'hspacing' }, e)}
              onMouseLeave={leaveHover}
            >
              <AlignIcon kind="hspacing" />
            </button>
            <button
              type="button"
              className="design-btn"
              title={withKey(editor, t('distribute.vspacing'), 'arrange.distribute', 'vspacing')}
              aria-label={t('distribute.vspacing')}
              disabled={!can('arrange.distribute', 'vspacing')}
              onClick={run('arrange.distribute', 'vspacing')}
              onMouseEnter={(e) => enterHover({ kind: 'distribute', mode: 'vspacing' }, e)}
              onMouseLeave={leaveHover}
            >
              <AlignIcon kind="vspacing" />
            </button>

            {ORDER.map(({ mode, icon: Icon }) => (
              <button
                key={mode}
                type="button"
                className="design-btn"
                title={withKey(editor, t(`order.${mode}`), 'arrange.order', mode)}
                aria-label={t(`order.${mode}`)}
                disabled={!can('arrange.order', mode)}
                onClick={run('arrange.order', mode)}
                onMouseEnter={(e) => enterHover({ kind: 'order', mode }, e)}
                onMouseLeave={leaveHover}
              >
                <Icon size={15} />
              </button>
            ))}

            {BOOLEAN.map(({ op, icon: Icon }) => (
              <button
                key={op}
                type="button"
                className={`design-btn${existingBool?.op === op ? ' is-active' : ''}`}
                title={withKey(editor, t(`boolean.${op}`), boolCommand, op)}
                aria-label={t(`boolean.${op}`)}
                aria-pressed={existingBool?.op === op}
                disabled={!can(boolCommand, op)}
                onClick={run(boolCommand, op)}
                onMouseEnter={(e) => enterHover({ kind: 'boolean', op }, e)}
                onMouseLeave={leaveHover}
              >
                <Icon size={15} />
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* ───────── 调整区块（3×3 九宫格参考点 + 2×4 统一/交换/样式网格） ───────── */}
      <div className="design-block design-adjust-block" onMouseLeave={leaveHover}>
        <button
          type="button"
          className="design-block-head design-block-toggle"
          aria-expanded={!adjustCollapsed}
          onClick={toggleAdjust}
        >
          <span className="design-block-title">{adjustHeading}</span>
          {adjustCollapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
        </button>

        {!adjustCollapsed && (
          <div className="adjust-board">
            {/* 左侧：3×3 九宫格参考点 */}
            <div className="origin-grid" role="radiogroup" aria-label={t('arrange.origin')}>
              {ANCHOR_POINTS.map((pt) => {
                const active = origin === pt;
                return (
                  <button
                    key={pt}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    aria-label={t(`arrange.anchor_${pt}`)}
                    title={t(`arrange.anchor_${pt}`)}
                    className={`origin-cell${active ? ' is-active' : ''}`}
                    onClick={() => editor.commands.run('view.transformOrigin', pt)}
                    onMouseEnter={(e) => enterHover({ kind: 'origin', origin: pt }, e)}
                    onMouseLeave={leaveHover}
                  >
                    {active && <span className="origin-dot" />}
                  </button>
                );
              })}
            </div>

            {/* 右侧：2×4 调整操作网格 */}
            <div className="adjust-grid">
              <button
                type="button"
                className="design-btn"
                title={`${t('arrange.matchWidth')} (${t('arrange.matchSizeShiftHint')})`}
                aria-label={t('arrange.matchWidth')}
                disabled={!can('arrange.matchSize', { axis: 'width', origin })}
                onClick={(e) =>
                  editor.commands.run('arrange.matchSize', {
                    axis: 'width',
                    origin,
                    keepAspect: e.shiftKey,
                  })
                }
                onMouseEnter={(e) => enterHover({ kind: 'matchSize', axis: 'width' }, e)}
                onMouseLeave={leaveHover}
              >
                <AdjustIcon kind="width" />
              </button>
              <button
                type="button"
                className="design-btn"
                title={`${t('arrange.matchHeight')} (${t('arrange.matchSizeShiftHint')})`}
                aria-label={t('arrange.matchHeight')}
                disabled={!can('arrange.matchSize', { axis: 'height', origin })}
                onClick={(e) =>
                  editor.commands.run('arrange.matchSize', {
                    axis: 'height',
                    origin,
                    keepAspect: e.shiftKey,
                  })
                }
                onMouseEnter={(e) => enterHover({ kind: 'matchSize', axis: 'height' }, e)}
                onMouseLeave={leaveHover}
              >
                <AdjustIcon kind="height" />
              </button>
              <button
                type="button"
                className="design-btn"
                title={`${t('arrange.matchSize')} · ${t('arrange.matchOriginHint')}`}
                aria-label={t('arrange.matchSize')}
                disabled={!can('arrange.matchSize', { axis: 'both', origin })}
                onClick={() => editor.commands.run('arrange.matchSize', { axis: 'both', origin })}
                onMouseEnter={(e) => enterHover({ kind: 'matchSize', axis: 'both' }, e)}
                onMouseLeave={leaveHover}
              >
                <AdjustIcon kind="size" />
              </button>
              <button
                type="button"
                className="design-btn"
                title={t('arrange.matchRotationHint')}
                aria-label={t('arrange.matchRotation')}
                disabled={!can('arrange.matchRotation', { origin })}
                onClick={() => editor.commands.run('arrange.matchRotation', { origin })}
                onMouseEnter={(e) =>
                  enterHover(
                    { kind: 'adjustLabel', labelKey: 'arrange.matchRotation', hintKey: 'arrange.matchRotationHint' },
                    e,
                  )
                }
                onMouseLeave={leaveHover}
              >
                <RotateCw size={15} />
              </button>

              <button
                type="button"
                className="design-btn"
                title={`${t('arrange.swapPosition')} · ${t('arrange.swapOriginHint')}`}
                aria-label={t('arrange.swapPosition')}
                disabled={!can('arrange.swapPosition', { origin })}
                onClick={() => editor.commands.run('arrange.swapPosition', { origin })}
                onMouseEnter={(e) => enterHover({ kind: 'swapPos' }, e)}
                onMouseLeave={leaveHover}
              >
                <AdjustIcon kind="swapPos" />
              </button>
              <button
                type="button"
                className="design-btn"
                title={t('arrange.swapText')}
                aria-label={t('arrange.swapText')}
                disabled={!can('arrange.swapText')}
                onClick={run('arrange.swapText')}
                onMouseEnter={(e) => enterHover({ kind: 'adjustLabel', labelKey: 'arrange.swapText' }, e)}
                onMouseLeave={leaveHover}
              >
                <AdjustIcon kind="swapText" />
              </button>
              <button
                type="button"
                className="design-btn"
                title={t('arrange.matchCornerHint')}
                aria-label={t('arrange.matchCornerRadius')}
                disabled={!can('arrange.matchCornerRadius')}
                onClick={(e) => editor.commands.run('arrange.matchCornerRadius', { proportional: e.shiftKey })}
                onMouseEnter={(e) =>
                  enterHover(
                    { kind: 'adjustLabel', labelKey: 'arrange.matchCornerRadius', hintKey: 'arrange.matchCornerHint' },
                    e,
                  )
                }
                onMouseLeave={leaveHover}
              >
                <AdjustIcon kind="corner" />
              </button>
              <button
                type="button"
                className={`design-btn${hover?.kind === 'stepBlend' && mods.shift ? ' is-shift' : ''}`}
                title={t('arrange.stepBlendHint')}
                aria-label={t('arrange.stepBlend')}
                disabled={!can('arrange.stepBlend')}
                onClick={(e) => editor.commands.run('arrange.stepBlend', { origin, includePosition: e.shiftKey })}
                onMouseEnter={(e) => enterHover({ kind: 'stepBlend' }, e)}
                onMouseLeave={leaveHover}
              >
                <AdjustIcon kind="blend" />
              </button>
            </div>
          </div>
        )}
      </div>

      {/* ───────── 紧凑底条：固定间距分布 + 编组/画框（层序已并入对齐区中间行） ───────── */}
      {(many || orderable) && (
        <div className="design-compact-rows">
          <div className="design-compact-row">
            {many ? (
              <>
                <span className="arrange-gap">
                  <NumberField
                    label={t('distribute.gap')}
                    value={gap}
                    onCommit={(value) => {
                      lastGap = value;
                      setGap(value);
                    }}
                  />
                </span>
                <div className="button-row align-row">
                  {DISTRIBUTE_GAP.map(({ axis, icon: Icon }) => (
                    <IconButton
                      key={axis}
                      title={t(axis === 'x' ? 'distribute.hgap' : 'distribute.vgap')}
                      disabled={!can('arrange.distributeGap', { axis, gap })}
                      onClick={run('arrange.distributeGap', { axis, gap })}
                    >
                      <Icon size={15} />
                    </IconButton>
                  ))}
                </div>
                {orderable && <span className="row-divider" />}
              </>
            ) : (
              <span className="arrange-label">{t('arrange.rowGroup')}</span>
            )}
            {orderable && (
              <div className="button-row align-row">
                <IconButton
                  title={withKey(editor, t('group.create'), 'group.create')}
                  disabled={!can('group.create')}
                  onClick={run('group.create')}
                >
                  <Group size={15} />
                </IconButton>
                <IconButton
                  title={withKey(editor, t('group.release'), 'group.release')}
                  disabled={!can('group.release')}
                  onClick={run('group.release')}
                >
                  <Ungroup size={15} />
                </IconButton>
                <IconButton
                  title={withKey(editor, t('frame.wrap'), 'frame.wrap')}
                  disabled={!can('frame.wrap')}
                  onClick={run('frame.wrap')}
                >
                  <Hash size={15} />
                </IconButton>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ───────── 实时坐标 / 锚点 / 对齐基准说明 ───────── */}
      {liveCoordHint ? (
        <p className="menu-hint key-object-hint design-coord-hint">{liveCoordHint}</p>
      ) : anchors >= 2 ? (
        <p className="menu-hint key-object-hint design-coord-hint">{t('align.anchors', { count: anchors })}</p>
      ) : key ? (
        <p className="menu-hint key-object-hint design-coord-hint">
          {t('align.keyObjectIs', { name: displayName(key, t, editor.store) })}{' '}
          <button type="button" className="text-btn text-btn-small" onClick={() => editor.setKeyObject(null)}>
            {t('align.keyObjectClearShort')}
          </button>
        </p>
      ) : (
        many && <p className="menu-hint key-object-hint design-coord-hint">{t('align.keyObjectHint')}</p>
      )}
    </div>
  );
}

/** 在提示文字后面附上快捷键 */
function withKey(editor: PanelProps['editor'], label: string, command: string, args?: unknown): string {
  const key = editor.keymap.keyFor(command, args);
  return key ? `${label} (${formatShortcut(key)})` : label;
}

/**
 * 布尔运算。选中多个形状时，按钮把它们编成布尔组；
 * 选中一个已有的布尔组时，按钮切换它的运算类型，当前类型高亮。
 */
export function BooleanPanel({ editor, nodes }: PanelProps): ReactNode {
  const { t } = useTranslation();
  const only = nodes.length === 1 ? nodes[0] : undefined;
  const existing = only?.type === 'boolean' ? only : null;
  const command = existing ? 'boolean.setOp' : 'boolean.create';
  return (
    <div className="button-row">
      {BOOLEAN.map(({ op, icon: Icon }) => (
        <IconButton
          key={op}
          title={t(`boolean.${op}`)}
          active={existing?.op === op}
          disabled={!editor.commands.canRun(command, op)}
          onClick={() => editor.commands.run(command, op)}
        >
          <Icon size={16} />
        </IconButton>
      ))}
      <span className="row-divider" />
      {/* 分割、修边：换成一块块钢笔路径（不能再改回去），所以和上面四个非破坏的运算分开放 */}
      <IconButton
        title={t('boolean.divideHint')}
        disabled={!editor.commands.canRun('boolean.divide')}
        onClick={() => editor.commands.run('boolean.divide')}
      >
        <SquareSplitHorizontal size={16} />
      </IconButton>
      <IconButton
        title={t('boolean.trimHint')}
        disabled={!editor.commands.canRun('boolean.trim')}
        onClick={() => editor.commands.run('boolean.trim')}
      >
        <Scissors size={16} />
      </IconButton>
      <span className="row-divider" />
      <IconButton
        title={t('boolean.release')}
        disabled={!editor.commands.canRun('boolean.release')}
        onClick={() => editor.commands.run('boolean.release')}
      >
        <Ungroup size={16} />
      </IconButton>
    </div>
  );
}

/**
 * 蒙版：选了两个以上的对象时可以创建（最上面的那个当蒙版）；选中蒙版组时可以换模式或者释放
 */
export function MaskPanel({ editor, nodes }: PanelProps): ReactNode {
  const { t } = useTranslation();
  const only = nodes.length === 1 ? nodes[0] : undefined;
  const group = only?.type === 'group' && only.mask ? only : null;
  if (!group) {
    return (
      <div className="mask-panel">
        <button
          type="button"
          className="text-btn mask-create"
          disabled={!editor.commands.canRun('mask.create')}
          onClick={() => editor.commands.run('mask.create')}
        >
          <Crop size={14} />
          {t('mask.create')}
        </button>
        <p className="menu-hint">{t('mask.createHint')}</p>
      </div>
    );
  }
  return (
    <div className="mask-panel">
      <div className="button-row align-row">
        <div className="segmented segmented-small" role="radiogroup" aria-label={t('panel.mask')}>
          {MASK_MODES.map((mode) => (
            <button
              key={mode}
              type="button"
              role="radio"
              aria-checked={group.mask === mode}
              className={group.mask === mode ? 'is-active' : ''}
              title={t(`mask.${mode}Hint`)}
              onClick={() => editor.commands.run('mask.setMode', mode)}
            >
              {t(`mask.${mode}`)}
            </button>
          ))}
        </div>
        <span className="row-divider" />
        <IconButton title={t('mask.release')} onClick={() => editor.commands.run('mask.release')}>
          <Ungroup size={16} />
        </IconButton>
      </div>
      <p className="menu-hint">{t(`mask.${group.mask}Hint`)}</p>
    </div>
  );
}
