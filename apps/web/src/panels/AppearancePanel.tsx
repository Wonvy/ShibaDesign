import { Image as ImageIcon, ImagePlus, Minus, Plus, Replace, SlidersHorizontal } from 'lucide-react';
import { createPortal } from 'react-dom';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  BLEND_MODE_GROUPS,
  IMAGE_FITS,
  STROKE_ALIGNS,
  DEFAULT_MITER_LIMIT,
  MAX_MITER_LIMIT,
  MIN_MITER_LIMIT,
  STROKE_CAPS,
  STROKE_JOINS,
  dashKind,
  dashPreset,
  defaultGradient,
  hasShapeStyle,
  solid,
  type BlendMode,
  type Fill,
  type GradientFill,
  type ImageFit,
  type Rect,
  type SceneNode,
  type Stroke,
  type StrokeAlign,
  type StrokeCap,
  type StrokeJoin,
  ARROW_HEADS,
  MAX_ARROW_SCALE,
  MIN_ARROW_SCALE,
  type ArrowHead,
  miterLimitOf,
} from '@shiba/core';
import { DEFAULT_FILL, DEFAULT_STROKE, type Editor } from '@shiba/editor';
import { useEditorState } from '../editor/context';
import { pickImageFill } from '../files';
import { IconButton, NumberField } from '../ui/controls';
import { Select } from '../ui/Select';
import { GradientEditor } from './GradientEditor';
import { ColorStyleField, GradientStyleRow } from './StylePickers';
import type { PanelProps } from './registry';
import { NumberVarPicker } from './NumberVarPicker';

/** 有填充的节点。文本的颜色可以按字设置，放在文本面板里改，这里不管 */
const hasFill = (node: SceneNode): node is Extract<SceneNode, { fill: unknown }> =>
  'fill' in node && node.type !== 'text';

/** 能用图片作填充的节点：形状类。画板和文本目前只支持纯色 */
const canHoldImage = (node: SceneNode): boolean => hasShapeStyle(node);

type FillKind = Fill['type'];

const FILL_LABELS: Record<FillKind, string> = {
  solid: 'prop.fillSolid',
  gradient: 'prop.fillGradient',
  image: 'prop.fillImage',
};

const FIT_LABELS: Record<ImageFit, string> = {
  cover: 'image.fitCover',
  contain: 'image.fitContain',
  stretch: 'image.fitStretch',
};

const DASH_KINDS = ['solid', 'dashed', 'dotted'] as const;
const CAP_LABELS: Record<StrokeCap, string> = {
  butt: 'prop.capButt',
  round: 'prop.capRound',
  square: 'prop.capSquare',
};
const ALIGN_LABELS: Record<StrokeAlign, string> = {
  center: 'prop.strokeCenter',
  inside: 'prop.strokeInside',
  outside: 'prop.strokeOutside',
};
const JOIN_LABELS: Record<StrokeJoin, string> = {
  miter: 'prop.joinMiter',
  round: 'prop.joinRound',
  bevel: 'prop.joinBevel',
};

// ───────── Illustrator 风格的外观与描边图示（悬停显示文本提示） ─────────

function FillKindIcon({ kind }: { kind: FillKind }): ReactNode {
  if (kind === 'image') return <ImageIcon size={13} aria-hidden="true" />;
  if (kind === 'gradient') {
    return (
      <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
        <defs>
          <linearGradient id="shiba-fill-grad-ico" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor="currentColor" stopOpacity="0.95" />
            <stop offset="100%" stopColor="currentColor" stopOpacity="0.15" />
          </linearGradient>
        </defs>
        <rect
          x="1.5"
          y="1.5"
          width="11"
          height="11"
          rx="2.2"
          fill="url(#shiba-fill-grad-ico)"
          stroke="currentColor"
          strokeWidth="1.2"
        />
      </svg>
    );
  }
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
      <rect x="2" y="2" width="10" height="10" rx="2.2" fill="currentColor" />
    </svg>
  );
}

/** 描边对齐图示（居中 / 内侧 / 外侧）：细框表示几何路径，粗实线表示描边位置 */
function StrokeAlignIcon({ align }: { align: StrokeAlign }): ReactNode {
  switch (align) {
    case 'center':
      return (
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <rect
            x="3"
            y="3"
            width="10"
            height="10"
            rx="1.5"
            stroke="currentColor"
            strokeWidth="3.2"
            strokeOpacity="0.38"
          />
          <rect
            x="3"
            y="3"
            width="10"
            height="10"
            rx="1.5"
            stroke="currentColor"
            strokeWidth="1.2"
            strokeDasharray="2 1.5"
          />
        </svg>
      );
    case 'inside':
      return (
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <rect
            x="4"
            y="4"
            width="8"
            height="8"
            rx="0.8"
            stroke="currentColor"
            strokeWidth="2.8"
            strokeOpacity="0.45"
          />
          <rect x="2.2" y="2.2" width="11.6" height="11.6" rx="1.6" stroke="currentColor" strokeWidth="1.25" />
        </svg>
      );
    case 'outside':
      return (
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <rect
            x="2.6"
            y="2.6"
            width="10.8"
            height="10.8"
            rx="1.8"
            stroke="currentColor"
            strokeWidth="2.8"
            strokeOpacity="0.45"
          />
          <rect x="4.5" y="4.5" width="7" height="7" rx="0.8" stroke="currentColor" strokeWidth="1.25" />
        </svg>
      );
  }
}

/** 线型图示（实线 / 虚线 / 点线） */
function StrokeStyleIcon({ kind }: { kind: (typeof DASH_KINDS)[number] }): ReactNode {
  switch (kind) {
    case 'solid':
      return (
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M2 8h12" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
      );
    case 'dashed':
      return (
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M2 8h3.2M6.8 8h2.8M11.2 8H14" stroke="currentColor" strokeWidth="1.8" strokeLinecap="butt" />
        </svg>
      );
    case 'dotted':
      return (
        <svg width="15" height="15" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
          <circle cx="3" cy="8" r="1.25" />
          <circle cx="6.33" cy="8" r="1.25" />
          <circle cx="9.66" cy="8" r="1.25" />
          <circle cx="13" cy="8" r="1.25" />
        </svg>
      );
  }
}

/** 端点图示（平头 / 圆头 / 方头），参考 Illustrator 端点图标 */
function StrokeCapIcon({ cap }: { cap: StrokeCap }): ReactNode {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      {cap === 'butt' && (
        <>
          <path d="M2.5 5h7v6h-7" stroke="currentColor" strokeWidth="1.4" />
          <path d="M2.5 8h7" stroke="currentColor" strokeWidth="1" strokeDasharray="1.5 1.5" strokeOpacity="0.65" />
          <circle cx="9.5" cy="8" r="1.4" fill="currentColor" />
        </>
      )}
      {cap === 'round' && (
        <>
          <path d="M2.5 5h6a3 3 0 0 1 0 6h-6" stroke="currentColor" strokeWidth="1.4" />
          <path d="M2.5 8h6" stroke="currentColor" strokeWidth="1" strokeDasharray="1.5 1.5" strokeOpacity="0.65" />
          <circle cx="8.5" cy="8" r="1.4" fill="currentColor" />
        </>
      )}
      {cap === 'square' && (
        <>
          <path d="M2.5 5h9v6h-9" stroke="currentColor" strokeWidth="1.4" />
          <path d="M2.5 8h6" stroke="currentColor" strokeWidth="1" strokeDasharray="1.5 1.5" strokeOpacity="0.65" />
          <circle cx="8.5" cy="8" r="1.4" fill="currentColor" />
        </>
      )}
    </svg>
  );
}

/** 拐角图示（尖角 / 圆角 / 斜角），参考 Illustrator 边角图标 */
function StrokeJoinIcon({ join }: { join: StrokeJoin }): ReactNode {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      {join === 'miter' && <path d="M3.5 12.5V3.5h9" stroke="currentColor" strokeWidth="2.2" strokeLinejoin="miter" />}
      {join === 'round' && <path d="M3.5 12.5V5.5a2 2 0 0 1 2-2h7" stroke="currentColor" strokeWidth="2.2" />}
      {join === 'bevel' && <path d="M3.5 12.5V6l2.5-2.5h6.5" stroke="currentColor" strokeWidth="2.2" />}
      <circle cx="7.5" cy="7.5" r="1.15" fill="currentColor" fillOpacity="0.55" />
    </svg>
  );
}

/** 一串用空格或逗号分开的长度；有一项不是非负数就返回 null */
function parseDash(text: string): number[] | null {
  const parts = text.split(/[\s,，]+/).filter(Boolean);
  if (parts.length === 0) return [];
  const values = parts.map(Number);
  return values.every((v) => Number.isFinite(v) && v >= 0) && values.length <= 16 ? values : null;
}

/** 虚线间隔的输入框：输入时只改草稿，回车或失焦时提交，写错了恢复原样 */
function DashField(props: { value: readonly number[]; label: string; onCommit: (dash: number[]) => void }): ReactNode {
  const shown = props.value.map((v) => String(Math.round(v * 100) / 100)).join(' ');
  const [draft, setDraft] = useState<string | null>(null);
  const commit = (text: string): void => {
    setDraft(null);
    const parsed = parseDash(text);
    if (parsed && parsed.join(' ') !== props.value.join(' ')) props.onCommit(parsed);
  };
  return (
    <label className="field">
      <input
        className="field-input"
        aria-label={props.label}
        value={draft ?? shown}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={(e) => commit(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur();
          if (e.key === 'Escape') {
            setDraft(null);
            e.currentTarget.blur();
          }
        }}
      />
    </label>
  );
}

/** 资源库里一张图片的小预览 */
function AssetThumb({ editor, assetId }: { editor: Editor; assetId: string }): ReactNode {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    const bytes = editor.assets.get(assetId);
    if (!bytes) {
      setUrl(null);
      return;
    }
    const created = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: editor.assets.meta(assetId)?.mime }));
    setUrl(created);
    return () => URL.revokeObjectURL(created);
  }, [editor, assetId]);
  return <span className="asset-thumb" style={url ? { backgroundImage: `url("${url}")` } : undefined} />;
}

/** 外观：填充、描边、不透明度、混合模式。多选时显示第一个对象的值，修改作用于全部 */
export function AppearancePanel({ editor, nodes }: PanelProps): ReactNode {
  const { t } = useTranslation();
  const { store } = editor;
  const seal = useCallback(() => store.sealHistory(), [store]);

  const fillable = nodes.filter(hasFill);
  const strokable = nodes.filter(hasShapeStyle);
  const fill: Fill | null = fillable[0]?.fill ?? null;
  const stroke = strokable[0]?.stroke ?? null;
  const first = nodes[0]!;
  const imageAllowed = nodes.some(canHoldImage);

  const setFill = (next: Fill | null, mergeKey?: string): void =>
    editor.updateSelection(
      'fill',
      (node) => {
        if (!hasFill(node)) return null;
        // 图片填充只给形状；选区里的画板和文本保持原样
        if (next?.type === 'image' && !canHoldImage(node)) return null;
        return { fill: next } as { fill: Fill | null };
      },
      mergeKey,
    );

  const setStroke = (next: Stroke | null, mergeKey?: string): void =>
    editor.updateSelection('stroke', (node) => (hasShapeStyle(node) ? { stroke: next } : null), mergeKey);
  /** 改每个对象自己描边的某几项，其余保持原样 */
  const patchStroke = (patch: Partial<Stroke>, mergeKey?: string): void => {
    editor.updateSelection(
      'stroke',
      (node) => (hasShapeStyle(node) && node.stroke ? { stroke: { ...node.stroke, ...patch } } : null),
      mergeKey,
    );
    if (!mergeKey) seal();
  };
  const kind = stroke ? dashKind(stroke) : 'solid';
  // 箭头只对开放的钢笔路径有意义
  const isOpenPath = (n: SceneNode): boolean => n.type === 'path' && n.subpaths.some((sub) => !sub.closed);
  const hasOpenPath = nodes.some(isOpenPath);
  // 描边的位置只对闭合的形状有意义；全是开放路径时不显示
  const hasClosedShape = nodes.some((n) => hasShapeStyle(n) && !isOpenPath(n));
  const fillEditing = useEditorState((s) => s.fillEditing);
  const hasStrokeAdvanced = Boolean(
    stroke &&
    ((stroke.align && stroke.align !== 'center') ||
      kind !== 'solid' ||
      (stroke.cap && stroke.cap !== 'butt') ||
      (stroke.join && stroke.join !== 'miter') ||
      (stroke.miterLimit !== undefined && stroke.miterLimit !== DEFAULT_MITER_LIMIT) ||
      stroke.arrowStart ||
      stroke.arrowEnd),
  );
  const [strokeMore, setStrokeMore] = useState(false);
  const strokeMoreAnchorRef = useRef<HTMLSpanElement>(null);
  const strokePopoverRef = useRef<HTMLDivElement>(null);
  const [strokePopoverPos, setStrokePopoverPos] = useState<{ left: number; top: number; up: boolean }>({
    left: 0,
    top: 0,
    up: false,
  });

  // 描边被删除时自动收起高级弹出菜单
  useEffect(() => {
    if (!stroke && strokeMore) setStrokeMore(false);
  }, [stroke, strokeMore]);

  // 打开描边高级菜单时自动判断向下或向上弹出，避免超出视口底边，且不占属性栏垂直空间
  useLayoutEffect(() => {
    if (!strokeMore || !strokeMoreAnchorRef.current) return;
    const rect = strokeMoreAnchorRef.current.getBoundingClientRect();
    const gap = 6;
    const margin = 8;
    const popoverW = strokePopoverRef.current?.offsetWidth || 228;
    const popoverH = strokePopoverRef.current?.offsetHeight || 220;
    const spaceBelow = window.innerHeight - rect.bottom - margin;
    const spaceAbove = rect.top - margin;
    const up = spaceBelow < popoverH + gap && spaceAbove > spaceBelow;
    const left = Math.max(margin, Math.min(rect.right - popoverW, window.innerWidth - popoverW - margin));
    const top = up ? rect.top - gap : rect.bottom + gap;
    setStrokePopoverPos({ left, top, up });
  }, [strokeMore, kind, hasClosedShape, hasOpenPath, Boolean(stroke?.arrowStart || stroke?.arrowEnd)]);

  // 点击菜单外面、按 Esc、窗口缩放时关闭描边高级菜单（点中内部 Select 的下拉框不关）
  useEffect(() => {
    if (!strokeMore) return;
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as HTMLElement | null;
      if (!target) return;
      if (strokeMoreAnchorRef.current?.contains(target) || strokePopoverRef.current?.contains(target)) return;
      if (target.closest('.select-dropdown')) return;
      setStrokeMore(false);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setStrokeMore(false);
      }
    };
    const onResize = (): void => setStrokeMore(false);
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', onResize);
    };
  }, [strokeMore]);

  const removeFill = (
    <IconButton
      title={t('prop.remove')}
      onClick={() => {
        setFill(null);
        seal();
      }}
    >
      <Minus size={14} />
    </IconButton>
  );
  const chooseImage = (title: string, icon: ReactNode): ReactNode =>
    imageAllowed && (
      <IconButton title={title} onClick={() => void pickImageFill(editor)}>
        {icon}
      </IconButton>
    );

  /** 选中的每个节点按自己的外框算出新的渐变 */
  const updateGradient = (next: (fill: GradientFill, bounds: Rect) => GradientFill, mergeKey?: string): void =>
    editor.updateSelection(
      'fill',
      (node) =>
        hasFill(node) && node.fill?.type === 'gradient'
          ? ({ fill: next(node.fill, editor.geometry.localBounds(node)) } as { fill: Fill })
          : null,
      mergeKey,
    );

  /** 选中的每个节点按自己的外框算出新的描边渐变 */
  const updateStrokeGradient = (next: (fill: GradientFill, bounds: Rect) => GradientFill, mergeKey?: string): void =>
    editor.updateSelection(
      'stroke',
      (node) =>
        hasShapeStyle(node) && node.stroke?.gradient
          ? { stroke: { ...node.stroke, gradient: next(node.stroke.gradient, editor.geometry.localBounds(node)) } }
          : null,
      mergeKey,
    );

  /** 描边换成渐变（从描边的颜色生成）或者换回纯色（回到原来的颜色） */
  const switchStroke = (kind: 'solid' | 'gradient'): void => {
    editor.updateSelection('stroke', (node) => {
      if (!hasShapeStyle(node) || !node.stroke) return null;
      if (kind === 'solid') {
        const { gradient: _gradient, ...rest } = node.stroke;
        return { stroke: rest };
      }
      if (node.stroke.gradient) return null;
      const bounds = editor.geometry.localBounds(node);
      return { stroke: { ...node.stroke, gradient: defaultGradient(node.stroke.color, 'linear', bounds.w, bounds.h) } };
    });
    seal();
  };

  /** 换填充的种类：纯色和渐变之间互换时保留颜色，换成图片时先选图片 */
  const switchFill = (kind: FillKind): void => {
    if (kind === fill?.type) return;
    if (kind === 'image') {
      void pickImageFill(editor);
      return;
    }
    editor.updateSelection('fill', (node) => {
      if (!hasFill(node)) return null;
      const current = node.fill;
      const color =
        current?.type === 'solid'
          ? current.color
          : current?.type === 'gradient'
            ? current.stops[0]!.color
            : DEFAULT_FILL;
      if (kind === 'solid') return { fill: solid(color) } as { fill: Fill };
      const bounds = editor.geometry.localBounds(node);
      return { fill: defaultGradient(color, 'linear', bounds.w, bounds.h) } as { fill: Fill };
    });
    seal();
  };
  const kinds: FillKind[] = imageAllowed ? ['solid', 'gradient', 'image'] : ['solid', 'gradient'];

  return (
    <div className="appearance">
      {fillable.length > 0 && (
        <div className="prop-row">
          <span className="prop-label">{t('prop.fill')}</span>
          <div className="prop-controls">
            {fill ? (
              <>
                <div
                  className="segmented segmented-small segmented-icons"
                  role="radiogroup"
                  aria-label={t('prop.fill')}
                >
                  {kinds.map((kind) => (
                    <button
                      key={kind}
                      type="button"
                      role="radio"
                      aria-checked={fill.type === kind}
                      aria-label={t(FILL_LABELS[kind])}
                      title={t(FILL_LABELS[kind])}
                      className={fill.type === kind ? 'is-active' : ''}
                      onClick={() => switchFill(kind)}
                    >
                      <FillKindIcon kind={kind} />
                    </button>
                  ))}
                </div>
                {removeFill}
              </>
            ) : (
              <>
                <IconButton
                  title={t('prop.add')}
                  onClick={() => {
                    setFill(solid(DEFAULT_FILL));
                    seal();
                  }}
                >
                  <Plus size={14} />
                </IconButton>
                {chooseImage(t('image.useAsFill'), <ImagePlus size={14} />)}
              </>
            )}
          </div>
        </div>
      )}

      {fill?.type === 'solid' && (
        <div className="prop-row">
          <span className="prop-label" />
          <div className="prop-controls">
            <ColorStyleField
              editor={editor}
              target="fill"
              label={t('prop.fill')}
              value={fill.color}
              alpha
              linked={fill.colorStyle}
              onChange={(color) => setFill(solid(color), 'fill-color')}
              onCommit={seal}
            />
          </div>
        </div>
      )}

      {fill?.type === 'gradient' && fillable[0] && first.type !== 'text' && (
        <GradientStyleRow editor={editor} linked={fill.gradientStyle} />
      )}
      {fill?.type === 'gradient' && fillable[0] && (
        <div className="prop-row">
          <span className="prop-label" />
          <GradientEditor
            fill={fill}
            bounds={editor.geometry.localBounds(fillable[0])}
            update={updateGradient}
            seal={seal}
            onCanvas={
              nodes.length === 1
                ? {
                    active: fillEditing?.id === first.id && fillEditing.kind === 'gradient',
                    toggle: () =>
                      editor.setFillEditing(fillEditing?.id === first.id ? null : { id: first.id, kind: 'gradient' }),
                  }
                : undefined
            }
          />
        </div>
      )}

      {fill?.type === 'image' && (
        <div className="prop-row">
          <span className="prop-label" />
          <div className="prop-controls">
            <AssetThumb editor={editor} assetId={fill.assetId} />
            <Select
              ariaLabel={t('image.fit')}
              value={fill.fit}
              options={IMAGE_FITS.map((fit) => ({ value: fit, label: t(FIT_LABELS[fit]) }))}
              onChange={(v) => {
                setFill({ ...fill, fit: v as ImageFit });
                seal();
              }}
            />
            {chooseImage(t('image.replace'), <Replace size={14} />)}
          </div>
        </div>
      )}

      {strokable.length > 0 && (
        <div className="prop-row">
          <span className="prop-label">{t('prop.stroke')}</span>
          <div className="prop-controls">
            {stroke ? (
              <>
                <div
                  className="segmented segmented-small segmented-icons"
                  role="radiogroup"
                  aria-label={t('prop.stroke')}
                >
                  {(['solid', 'gradient'] as const).map((strokeKind) => (
                    <button
                      key={strokeKind}
                      type="button"
                      role="radio"
                      aria-checked={(stroke.gradient ? 'gradient' : 'solid') === strokeKind}
                      aria-label={t(FILL_LABELS[strokeKind])}
                      title={t(FILL_LABELS[strokeKind])}
                      className={(stroke.gradient ? 'gradient' : 'solid') === strokeKind ? 'is-active' : ''}
                      onClick={() => switchStroke(strokeKind)}
                    >
                      <FillKindIcon kind={strokeKind} />
                    </button>
                  ))}
                </div>
                <IconButton
                  title={t('prop.remove')}
                  onClick={() => {
                    setStroke(null);
                    seal();
                  }}
                >
                  <Minus size={14} />
                </IconButton>
              </>
            ) : (
              <IconButton
                title={t('prop.add')}
                onClick={() => {
                  setStroke({ color: DEFAULT_STROKE, width: 1 });
                  seal();
                }}
              >
                <Plus size={14} />
              </IconButton>
            )}
          </div>
        </div>
      )}

      {stroke && !stroke.gradient && (
        <div className="prop-row">
          <span className="prop-label" />
          <div className="prop-controls">
            <ColorStyleField
              editor={editor}
              target="stroke"
              label={t('prop.stroke')}
              value={stroke.color}
              alpha
              linked={stroke.colorStyle}
              onChange={(c) => patchStroke({ color: c }, 'stroke-color')}
              onCommit={seal}
            />
          </div>
        </div>
      )}

      {stroke?.gradient && strokable[0] && (
        <div className="prop-row">
          <span className="prop-label" />
          <GradientEditor
            fill={stroke.gradient}
            bounds={editor.geometry.localBounds(strokable[0])}
            update={updateStrokeGradient}
            seal={seal}
          />
        </div>
      )}

      {stroke && (
        <div className="prop-row">
          <span className="prop-label">{t('prop.strokeWidth')}</span>
          <div className="prop-controls">
            <NumberField
              label=""
              value={stroke.width}
              mixed={strokable.some((n) => n.stroke && n.stroke.width !== stroke.width)}
              min={0}
              max={1000}
              onCommitBy={(next) => {
                // 几个对象线宽不一样：各按各的加减，虚线、点线的间隔跟着各自的线宽变
                editor.updateSelection('stroke', (node) => {
                  if (!hasShapeStyle(node) || !node.stroke) return null;
                  const width = next(node.stroke.width);
                  const own = dashKind(node.stroke);
                  const dash = own === 'dashed' || own === 'dotted' ? dashPreset(own, width) : {};
                  return { stroke: { ...node.stroke, width, ...dash } };
                });
                seal();
              }}
              onCommit={(v) => {
                // 用的是虚线、点线预设时，间隔跟着线宽一起变
                patchStroke(
                  kind === 'dashed' || kind === 'dotted' ? { width: v, ...dashPreset(kind, v) } : { width: v },
                );
              }}
            />
            <NumberVarPicker editor={editor} nodes={strokable} target="strokeWidth" />
            <span ref={strokeMoreAnchorRef} className="stroke-more-anchor">
              <IconButton
                title={t('prop.strokeMore')}
                active={strokeMore}
                className={hasStrokeAdvanced && !strokeMore ? 'has-dot' : undefined}
                onClick={() => setStrokeMore((open) => !open)}
              >
                <SlidersHorizontal size={13} />
              </IconButton>
            </span>
          </div>
        </div>
      )}

      {stroke &&
        strokeMore &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={strokePopoverRef}
            className="stroke-advanced stroke-advanced-popover menu-list"
            role="dialog"
            aria-label={t('prop.strokeMore')}
            data-placement={strokePopoverPos.up ? 'top' : 'bottom'}
            style={{ left: strokePopoverPos.left, top: strokePopoverPos.top }}
            onKeyDown={(event) => event.stopPropagation()}
          >
            {hasClosedShape && (
              <div className="prop-row">
                <span className="prop-label">{t('prop.strokeAlign')}</span>
                <div className="prop-controls">
                  <div
                    className="segmented segmented-small segmented-icons"
                    role="radiogroup"
                    aria-label={t('prop.strokeAlign')}
                  >
                    {STROKE_ALIGNS.map((align) => (
                      <button
                        key={align}
                        type="button"
                        role="radio"
                        aria-checked={(stroke.align ?? 'center') === align}
                        aria-label={t(ALIGN_LABELS[align])}
                        className={(stroke.align ?? 'center') === align ? 'is-active' : ''}
                        title={
                          hasOpenPath && align !== 'center'
                            ? `${t(ALIGN_LABELS[align])}: ${t('prop.strokeAlignOpenHint')}`
                            : t(ALIGN_LABELS[align])
                        }
                        onClick={() => patchStroke({ align: align === 'center' ? undefined : align })}
                      >
                        <StrokeAlignIcon align={align} />
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}

            <div className="prop-row">
              <span className="prop-label">{t('prop.strokeStyle')}</span>
              <div className="prop-controls">
                <div
                  className="segmented segmented-small segmented-icons"
                  role="radiogroup"
                  aria-label={t('prop.strokeStyle')}
                >
                  {DASH_KINDS.map((option) => (
                    <button
                      key={option}
                      type="button"
                      role="radio"
                      aria-checked={kind === option}
                      aria-label={t(`prop.${option}`)}
                      title={t(`prop.${option}`)}
                      className={kind === option ? 'is-active' : ''}
                      onClick={() => patchStroke(dashPreset(option, stroke.width))}
                    >
                      <StrokeStyleIcon kind={option} />
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {kind !== 'solid' && (
              <div className="prop-row">
                <span className="prop-label">{t('prop.dashPattern')}</span>
                <div className="prop-controls field-grid">
                  <DashField
                    label={t('prop.dashPattern')}
                    value={stroke.dash ?? []}
                    onCommit={(dash) => patchStroke({ dash: dash.length > 0 ? dash : undefined })}
                  />
                  <NumberField
                    label={t('prop.dashOffset')}
                    value={stroke.dashOffset ?? 0}
                    min={-100000}
                    max={100000}
                    onCommit={(v) => patchStroke({ dashOffset: v === 0 ? undefined : v })}
                  />
                </div>
              </div>
            )}

            <div className="prop-row">
              <span className="prop-label">{t('prop.cap')}</span>
              <div className="prop-controls">
                <div className="segmented segmented-small segmented-icons" role="radiogroup" aria-label={t('prop.cap')}>
                  {STROKE_CAPS.map((cap) => (
                    <button
                      key={cap}
                      type="button"
                      role="radio"
                      aria-checked={(stroke.cap ?? 'butt') === cap}
                      aria-label={t(CAP_LABELS[cap])}
                      title={t(CAP_LABELS[cap])}
                      className={(stroke.cap ?? 'butt') === cap ? 'is-active' : ''}
                      onClick={() => patchStroke({ cap: cap === 'butt' ? undefined : cap })}
                    >
                      <StrokeCapIcon cap={cap} />
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div className="prop-row">
              <span className="prop-label">{t('prop.join')}</span>
              <div className="prop-controls">
                <div
                  className="segmented segmented-small segmented-icons"
                  role="radiogroup"
                  aria-label={t('prop.join')}
                >
                  {STROKE_JOINS.map((join) => (
                    <button
                      key={join}
                      type="button"
                      role="radio"
                      aria-checked={(stroke.join ?? 'miter') === join}
                      aria-label={t(JOIN_LABELS[join])}
                      title={t(JOIN_LABELS[join])}
                      className={(stroke.join ?? 'miter') === join ? 'is-active' : ''}
                      onClick={() => patchStroke({ join: join === 'miter' ? undefined : join })}
                    >
                      <StrokeJoinIcon join={join} />
                    </button>
                  ))}
                </div>
                {(stroke.join ?? 'miter') === 'miter' && (
                  <span className="stroke-miter-field" title={t('prop.miterLimit')}>
                    <NumberField
                      label={t('prop.miterLimitShort')}
                      value={miterLimitOf(stroke)}
                      min={MIN_MITER_LIMIT}
                      max={MAX_MITER_LIMIT}
                      suffix="×"
                      onCommit={(v) => patchStroke({ miterLimit: v === DEFAULT_MITER_LIMIT ? undefined : v })}
                    />
                  </span>
                )}
              </div>
            </div>

            {hasOpenPath && (
              <div className="prop-row">
                <span className="prop-label">{t('prop.arrows')}</span>
                <div className="prop-controls arrow-controls">
                  {(['arrowStart', 'arrowEnd'] as const).map((end) => (
                    <Select
                      key={end}
                      ariaLabel={t(`prop.${end}`)}
                      title={t(`prop.${end}`)}
                      value={stroke[end] ?? 'none'}
                      options={[
                        { value: 'none', label: t('prop.arrowNone') },
                        ...ARROW_HEADS.map((head) => ({ value: head, label: t(`prop.arrow_${head}`) })),
                      ]}
                      onChange={(value) => {
                        patchStroke({ [end]: value === 'none' ? undefined : (value as ArrowHead) });
                      }}
                    />
                  ))}
                </div>
              </div>
            )}

            {hasOpenPath && (stroke.arrowStart || stroke.arrowEnd) && (
              <div className="prop-row">
                <span className="prop-label">{t('prop.arrowSize')}</span>
                <div className="prop-controls">
                  <NumberField
                    label=""
                    value={Math.round((stroke.arrowScale ?? 1) * 100)}
                    min={MIN_ARROW_SCALE * 100}
                    max={MAX_ARROW_SCALE * 100}
                    suffix="%"
                    onCommit={(v) => {
                      const scale = Math.round(v) / 100;
                      patchStroke({ arrowScale: Math.abs(scale - 1) < 1e-9 ? undefined : scale });
                    }}
                  />
                </div>
              </div>
            )}
          </div>,
          document.body,
        )}

      <div className="prop-row">
        <span className="prop-label">{t('prop.opacity')}</span>
        <div className="prop-controls">
          <input
            type="range"
            className="slider"
            aria-label={t('prop.opacity')}
            min={0}
            max={100}
            value={Math.round(first.opacity * 100)}
            onChange={(e) =>
              editor.updateSelection('opacity', () => ({ opacity: Number(e.target.value) / 100 }), 'opacity')
            }
            onPointerUp={seal}
            onKeyUp={seal}
            onBlur={seal}
          />
          <NumberField
            label=""
            value={Math.round(first.opacity * 100)}
            mixed={nodes.some((n) => Math.round(n.opacity * 100) !== Math.round(first.opacity * 100))}
            min={0}
            max={100}
            suffix="%"
            onCommit={(v) => {
              editor.updateSelection('opacity', () => ({ opacity: v / 100 }));
              seal();
            }}
            onCommitBy={(next) => {
              editor.updateSelection('opacity', (node) => ({ opacity: next(Math.round(node.opacity * 100)) / 100 }));
              seal();
            }}
          />
          <NumberVarPicker editor={editor} nodes={nodes} target="opacity" />
        </div>
      </div>

      <div className="prop-row">
        <span className="prop-label">{t('prop.blendMode')}</span>
        <div className="prop-controls">
          {/* 按 Photoshop 的分组排；Photoshop 独有的几种导出 PDF、SVG 时连同下面的东西烤成图片 */}
          <Select
            ariaLabel={t('prop.blendMode')}
            value={first.blendMode}
            options={BLEND_MODE_GROUPS.flatMap((group, i) =>
              group.map((mode) => ({
                value: mode,
                label: t(`blend.${mode}`),
                group: t(`blendGroup.${i}`),
              })),
            )}
            onChange={(mode) => {
              editor.updateSelection('blend', () => ({ blendMode: mode as BlendMode }));
              seal();
            }}
          />
        </div>
      </div>
    </div>
  );
}
