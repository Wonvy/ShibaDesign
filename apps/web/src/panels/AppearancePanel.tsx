import { ImagePlus, Minus, Plus, Replace } from 'lucide-react';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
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
import { ColorField, IconButton, NumberField } from '../ui/controls';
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
                <div className="segmented segmented-small" role="radiogroup" aria-label={t('prop.fill')}>
                  {kinds.map((kind) => (
                    <button
                      key={kind}
                      type="button"
                      role="radio"
                      aria-checked={fill.type === kind}
                      className={fill.type === kind ? 'is-active' : ''}
                      onClick={() => switchFill(kind)}
                    >
                      {t(FILL_LABELS[kind])}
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
            <select
              className="select"
              aria-label={t('image.fit')}
              value={fill.fit}
              onChange={(e) => {
                setFill({ ...fill, fit: e.target.value as ImageFit });
                seal();
              }}
            >
              {IMAGE_FITS.map((fit) => (
                <option key={fit} value={fit}>
                  {t(FIT_LABELS[fit])}
                </option>
              ))}
            </select>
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
                <div className="segmented segmented-small" role="radiogroup" aria-label={t('prop.stroke')}>
                  {(['solid', 'gradient'] as const).map((kind) => (
                    <button
                      key={kind}
                      type="button"
                      role="radio"
                      aria-checked={(stroke.gradient ? 'gradient' : 'solid') === kind}
                      className={(stroke.gradient ? 'gradient' : 'solid') === kind ? 'is-active' : ''}
                      onClick={() => switchStroke(kind)}
                    >
                      {t(FILL_LABELS[kind])}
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
          </div>
        </div>
      )}

      {stroke && hasClosedShape && (
        <div className="prop-row">
          <span className="prop-label">{t('prop.strokeAlign')}</span>
          <div className="prop-controls">
            <div className="segmented segmented-small" role="radiogroup" aria-label={t('prop.strokeAlign')}>
              {STROKE_ALIGNS.map((align) => (
                <button
                  key={align}
                  type="button"
                  role="radio"
                  aria-checked={(stroke.align ?? 'center') === align}
                  className={(stroke.align ?? 'center') === align ? 'is-active' : ''}
                  // 面板窄时按钮上的字会被截短，悬停时显示全名
                  title={
                    hasOpenPath && align !== 'center'
                      ? `${t(ALIGN_LABELS[align])}: ${t('prop.strokeAlignOpenHint')}`
                      : t(ALIGN_LABELS[align])
                  }
                  onClick={() => patchStroke({ align: align === 'center' ? undefined : align })}
                >
                  {t(ALIGN_LABELS[align])}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {stroke && (
        <div className="prop-row">
          <span className="prop-label">{t('prop.strokeStyle')}</span>
          <div className="prop-controls">
            <div className="segmented segmented-small" role="radiogroup" aria-label={t('prop.strokeStyle')}>
              {DASH_KINDS.map((option) => (
                <button
                  key={option}
                  type="button"
                  role="radio"
                  aria-checked={kind === option}
                  className={kind === option ? 'is-active' : ''}
                  onClick={() => patchStroke(dashPreset(option, stroke.width))}
                >
                  {t(`prop.${option}`)}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {stroke && kind !== 'solid' && (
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

      {stroke && (
        <div className="prop-row">
          <span className="prop-label">{t('prop.cap')}</span>
          <div className="prop-controls">
            <div className="segmented segmented-small" role="radiogroup" aria-label={t('prop.cap')}>
              {STROKE_CAPS.map((cap) => (
                <button
                  key={cap}
                  type="button"
                  role="radio"
                  aria-checked={(stroke.cap ?? 'butt') === cap}
                  className={(stroke.cap ?? 'butt') === cap ? 'is-active' : ''}
                  onClick={() => patchStroke({ cap: cap === 'butt' ? undefined : cap })}
                >
                  {t(CAP_LABELS[cap])}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {stroke && (
        <div className="prop-row">
          <span className="prop-label">{t('prop.join')}</span>
          <div className="prop-controls">
            <div className="segmented segmented-small" role="radiogroup" aria-label={t('prop.join')}>
              {STROKE_JOINS.map((join) => (
                <button
                  key={join}
                  type="button"
                  role="radio"
                  aria-checked={(stroke.join ?? 'miter') === join}
                  className={(stroke.join ?? 'miter') === join ? 'is-active' : ''}
                  onClick={() => patchStroke({ join: join === 'miter' ? undefined : join })}
                >
                  {t(JOIN_LABELS[join])}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {stroke && (stroke.join ?? 'miter') === 'miter' && (
        <div className="prop-row">
          <span className="prop-label">{t('prop.miterLimit')}</span>
          <div className="prop-controls field-grid">
            <NumberField
              label={t('prop.miterLimitShort')}
              value={miterLimitOf(stroke)}
              min={MIN_MITER_LIMIT}
              max={MAX_MITER_LIMIT}
              suffix="×"
              onCommit={(v) => patchStroke({ miterLimit: v === DEFAULT_MITER_LIMIT ? undefined : v })}
            />
          </div>
        </div>
      )}

      {stroke && hasOpenPath && (
        <div className="prop-row">
          <span className="prop-label">{t('prop.arrows')}</span>
          <div className="prop-controls arrow-controls">
            {(['arrowStart', 'arrowEnd'] as const).map((end) => (
              <select
                key={end}
                className="select"
                aria-label={t(`prop.${end}`)}
                title={t(`prop.${end}`)}
                value={stroke[end] ?? 'none'}
                onChange={(e) => {
                  const value = e.target.value;
                  patchStroke({ [end]: value === 'none' ? undefined : (value as ArrowHead) });
                }}
              >
                <option value="none">{t('prop.arrowNone')}</option>
                {ARROW_HEADS.map((head) => (
                  <option key={head} value={head}>
                    {t(`prop.arrow_${head}`)}
                  </option>
                ))}
              </select>
            ))}
          </div>
        </div>
      )}

      {stroke && hasOpenPath && (stroke.arrowStart || stroke.arrowEnd) && (
        <div className="prop-row">
          <span className="prop-label">{t('prop.arrowSize')}</span>
          <div className="prop-controls">
            {/* 箭头大小：按跟着线宽的默认大小的百分比，单独调 */}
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
          <select
            className="select"
            aria-label={t('prop.blendMode')}
            value={first.blendMode}
            onChange={(e) => {
              editor.updateSelection('blend', () => ({ blendMode: e.target.value as BlendMode }));
              seal();
            }}
          >
            {/* 按 Photoshop 的分组排；Photoshop 独有的几种导出 PDF、SVG 时连同下面的东西烤成图片 */}
            {BLEND_MODE_GROUPS.map((group, i) => (
              <optgroup key={i} label={t(`blendGroup.${i}`)}>
                {group.map((mode) => (
                  <option key={mode} value={mode}>
                    {t(`blend.${mode}`)}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        </div>
      </div>
    </div>
  );
}
