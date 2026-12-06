import {
  Bandage,
  ChevronDown,
  ChevronRight,
  ClipboardPaste,
  Contrast,
  Copy,
  Eye,
  EyeOff,
  Grid2x2,
  LassoSelect,
  Link2,
  Link2Off,
  RefreshCw,
  Replace,
  RotateCcw,
  Sparkles,
  Stamp,
  Wand2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  HSL_BANDS,
  LutError,
  MAX_ALT_TEXT,
  MAX_LUT_BYTES,
  NO_ADJUSTMENTS,
  NO_HSL_BAND,
  cleanAdjustments,
  cleanHsl,
  parseCubeLut,
  imageSectionChanged,
  resetImageSection,
  type HslBand,
  type HslBandAdjust,
  type ImageAdjustments,
  type ImageCurves,
  type ImageFill,
  type ImageHsl,
  type ImageLocalAdjustment,
  type ImageSection,
  type PixelSelectionOp,
  type PoissonBlendMode,
  type SceneNode,
} from '@shiba/core';
import { MATTE_BRUSH_SIZES, hasCopiedImageAdjustments, hasMatteBrushTarget, type Editor } from '@shiba/editor';
import { pickFiles } from '../files';
import { mattingStatus, removeBackground, startManualMatte, subscribeMatting } from '../matting';
import { IconButton, NumberField } from '../ui/controls';
import { toast } from '../ui/toast';
import { useEditorState } from '../editor/context';
import { LinkBadge, useLinkState } from '../components/LinksPanel';
import { canLinkImages, embedImages, linkSelectedImage, relinkImages, updateLinks } from '../links/actions';
import { CurveEditor } from './CurveEditor';
import { FilterPresets } from './FilterPresets';
import type { PanelProps } from './registry';

type FrameKey = 'zoom' | 'panX' | 'panY';

/** 资源库里查找表文件的类型 */
const LUT_MIME = 'application/x-cube-lut';
type SliderKey = keyof ImageAdjustments;

interface SliderSpec {
  key: SliderKey;
  min: number;
  max: number;
  /** 默认值（双击滑块回到它；等于它的可选项不存进文档） */
  fallback: number;
  step?: number;
}

const COLOR: SliderSpec[] = [
  { key: 'brightness', min: -100, max: 100, fallback: 0 },
  { key: 'contrast', min: -100, max: 100, fallback: 0 },
  { key: 'saturation', min: -100, max: 100, fallback: 0 },
  { key: 'temperature', min: -100, max: 100, fallback: 0 },
  { key: 'tint', min: -100, max: 100, fallback: 0 },
  { key: 'hue', min: -180, max: 180, fallback: 0 },
];

const TONE: SliderSpec[] = [
  { key: 'highlights', min: -100, max: 100, fallback: 0 },
  { key: 'shadows', min: -100, max: 100, fallback: 0 },
  { key: 'whites', min: -100, max: 100, fallback: 0 },
  { key: 'blacks', min: -100, max: 100, fallback: 0 },
];

const DETAIL: SliderSpec[] = [
  { key: 'sharpen', min: 0, max: 200, fallback: 0 },
  { key: 'sharpenRadius', min: 0.1, max: 10, fallback: 1, step: 0.1 },
  { key: 'blur', min: 0, max: 100, fallback: 0 },
  { key: 'vignette', min: -100, max: 100, fallback: 0 },
];

const HSL_SWATCH_COLORS: Record<HslBand, string> = {
  red: '#ef4444',
  orange: '#f97316',
  yellow: '#eab308',
  green: '#22c55e',
  aqua: '#06b6d4',
  blue: '#3b82f6',
  purple: '#8b5cf6',
  magenta: '#ec4899',
};

const HSL_SLIDERS: { key: keyof HslBandAdjust; labelKey: string }[] = [
  { key: 'hue', labelKey: 'hsl.hue' },
  { key: 'saturation', labelKey: 'hsl.saturation' },
  { key: 'lightness', labelKey: 'hsl.lightness' },
];

function localAsFill(fill: ImageFill, item: ImageLocalAdjustment): ImageFill {
  return {
    type: 'image',
    assetId: fill.assetId,
    fit: fill.fit,
    ...(item.adjust ? { adjust: item.adjust } : {}),
    ...(item.curves ? { curves: item.curves } : {}),
    ...(item.hsl ? { hsl: item.hsl } : {}),
    ...(item.filter ? { filter: item.filter } : {}),
    ...(item.lut ? { lut: item.lut } : {}),
  };
}

function applyFillToLocal(item: ImageLocalAdjustment, next: ImageFill): ImageLocalAdjustment {
  return {
    id: item.id,
    ...(item.name ? { name: item.name } : {}),
    maskAssetId: item.maskAssetId,
    ...(item.invert ? { invert: true } : {}),
    ...(item.hidden ? { hidden: true } : {}),
    ...(next.adjust ? { adjust: next.adjust } : {}),
    ...(next.curves ? { curves: next.curves } : {}),
    ...(next.hsl ? { hsl: next.hsl } : {}),
    ...(next.filter ? { filter: next.filter } : {}),
    ...(next.lut ? { lut: next.lut } : {}),
  };
}

/** 画面内的缩放和位置。界面上用百分比，文档里存的是倍数和 -1 到 1 的比例 */
const FRAME: { key: FrameKey; min: number; max: number; fallback: number }[] = [
  { key: 'zoom', min: 100, max: 400, fallback: 100 },
  { key: 'panX', min: -100, max: 100, fallback: 0 },
  { key: 'panY', min: -100, max: 100, fallback: 0 },
];

function imageFillOf(node: SceneNode): ImageFill | null {
  return 'fill' in node && node.fill?.type === 'image' ? node.fill : null;
}

/** 一行：名称、滑块、数值。拖滑块时连续更新，松手后才算一步撤销 */
function SliderRow(props: {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  fallback: number;
  disabled?: boolean;
  onChange: (value: number, dragging: boolean) => void;
  onCommit: () => void;
}): ReactNode {
  const step = props.step ?? 1;
  const round = (v: number): number => Math.round(v / step) * step;
  return (
    <div className="prop-row">
      <span className="prop-label">{props.label}</span>
      <div className="prop-controls">
        <input
          type="range"
          className="slider"
          aria-label={props.label}
          min={props.min}
          max={props.max}
          step={step}
          value={props.value}
          disabled={props.disabled}
          onChange={(e) => props.onChange(Number(e.target.value), true)}
          onPointerUp={props.onCommit}
          onKeyUp={props.onCommit}
          onBlur={props.onCommit}
          onDoubleClick={() => {
            // 双击滑块回到默认值
            props.onChange(props.fallback, false);
            props.onCommit();
          }}
        />
        <NumberField
          label=""
          value={props.value}
          min={props.min}
          max={props.max}
          disabled={props.disabled}
          onCommit={(v) => {
            props.onChange(round(v), false);
            props.onCommit();
          }}
        />
      </div>
    </div>
  );
}

/**
 * 图片调整：滤镜预设、调色、曲线、锐化和模糊，以及图片在形状里的缩放和位置。
 * 全部是非破坏性的——改的只是一组参数，原图不动。多选时显示第一张图片的值，修改作用于全部图片。
 */
/**
 * 替代文字：给看不见的人念的说明（导出 PDF 时是插图的替代文字，导出 SVG 时是 aria-label）。
 * 几张图一起选中时显示第一张的，改了都改；清空就去掉
 */
/**
 * 图片链接的原图（像 Illustrator 的"链接"）：链接着时显示原图的文件名和状态，后面是更新、重新链接、嵌入；
 * 嵌入的图片有一个"链接到原图…"（能链接的浏览器和桌面版）
 */
function ImageLinkRow({ editor, fill }: { editor: Editor; fill: ImageFill }): ReactNode {
  const { t } = useTranslation();
  const link = fill.link;
  const state = useLinkState(editor, link?.id);
  const supported = canLinkImages();
  if (!link) {
    if (!supported) return null;
    return (
      <button
        type="button"
        className="text-btn text-btn-small image-link-add"
        title={t('links.linkSelectedHint')}
        onClick={() => void linkSelectedImage(editor)}
      >
        <Link2 size={12} />
        {t('links.linkSelected')}
      </button>
    );
  }
  return (
    <div className="image-link-row">
      <span className="image-link-name" title={link.name}>
        {link.name}
      </span>
      <LinkBadge state={state} />
      <span className="image-link-tools">
        {state === 'modified' && (
          <IconButton title={t('links.update')} onClick={() => void updateLinks(editor, [link.id])}>
            <RefreshCw size={13} />
          </IconButton>
        )}
        <IconButton title={t('links.relink')} disabled={!supported} onClick={() => void relinkImages(editor, link.id)}>
          <Replace size={13} />
        </IconButton>
        <IconButton title={t('links.embed')} onClick={() => embedImages(editor, link.id)}>
          <Link2Off size={13} />
        </IconButton>
      </span>
    </div>
  );
}

function AltTextField({ editor, nodes }: { editor: Editor; nodes: readonly SceneNode[] }): ReactNode {
  const { t } = useTranslation();
  const value = nodes[0]?.alt ?? '';
  return (
    <label className="field image-alt" title={t('image.altHint')}>
      <span className="field-label">{t('image.alt')}</span>
      <textarea
        className="field-input"
        rows={2}
        maxLength={MAX_ALT_TEXT}
        placeholder={t('image.altPlaceholder')}
        defaultValue={value}
        key={`${nodes.map((n) => n.id).join(',')}|${value}`}
        onBlur={(event) => {
          const text = event.target.value.trim();
          if (text === value) return;
          editor.store.transact('alt text', (tx) => {
            for (const node of nodes) tx.update(node.id, { alt: text || undefined });
          });
          editor.store.sealHistory();
        }}
      />
    </label>
  );
}

const IMAGE_GROUPS_KEY = 'shiba.image.openGroups';
type ImageGroupId = 'cutout' | 'filter' | 'color' | 'tone' | 'hsl' | 'curves' | 'detail' | 'frame';
const IMAGE_GROUP_IDS: readonly ImageGroupId[] = [
  'cutout',
  'filter',
  'color',
  'tone',
  'hsl',
  'curves',
  'detail',
  'frame',
];

/** 读取上次展开的单个手风琴分组（兼容旧版多选布尔表格式） */
function loadOpenImageGroup(): ImageGroupId | null {
  try {
    const raw = localStorage.getItem(IMAGE_GROUPS_KEY);
    if (!raw) return 'color';
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null) return null;
    if (typeof parsed === 'string' && (IMAGE_GROUP_IDS as readonly string[]).includes(parsed)) {
      return parsed as ImageGroupId;
    }
    if (parsed && typeof parsed === 'object') {
      const map = parsed as Record<string, unknown>;
      for (const key of IMAGE_GROUP_IDS) {
        if (map[key] === true) return key;
      }
      return null;
    }
    return 'color';
  } catch {
    return 'color';
  }
}

function saveOpenImageGroup(id: ImageGroupId | null): void {
  try {
    localStorage.setItem(IMAGE_GROUPS_KEY, JSON.stringify(id));
  } catch {
    // 隐私模式下忽略
  }
}

const IMAGE_RETOUCH_TOOLS = new Set([
  'matte-brush',
  'magic-wand',
  'quick-select',
  'clone-stamp',
  'patch',
  'spot-healing',
  'mosaic-brush',
]);

/** 选区运算图示（替换 / 加选 / 减选 / 交叉），参考 Photoshop / Illustrator 选区工具图标 */
function SelectionOpIcon({ mode }: { mode: PixelSelectionOp }): ReactNode {
  const common = {
    width: 14,
    height: 14,
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.4,
    'aria-hidden': true as const,
  };
  switch (mode) {
    case 'replace':
      return (
        <svg {...common}>
          <rect x="3.5" y="3.5" width="9" height="9" rx="1.5" fill="currentColor" fillOpacity="0.22" />
        </svg>
      );
    case 'add':
      return (
        <svg {...common}>
          <rect x="2.2" y="2.2" width="7.2" height="7.2" rx="1.2" fill="currentColor" fillOpacity="0.28" />
          <rect x="6.6" y="6.6" width="7.2" height="7.2" rx="1.2" fill="currentColor" fillOpacity="0.28" />
        </svg>
      );
    case 'subtract':
      return (
        <svg {...common}>
          <rect x="2.2" y="2.2" width="7.2" height="7.2" rx="1.2" fill="currentColor" fillOpacity="0.32" />
          <rect x="6.6" y="6.6" width="7.2" height="7.2" rx="1.2" strokeDasharray="2 1.5" />
        </svg>
      );
    case 'intersect':
      return (
        <svg {...common}>
          <rect x="2.2" y="2.2" width="7.2" height="7.2" rx="1.2" strokeOpacity="0.55" />
          <rect x="6.6" y="6.6" width="7.2" height="7.2" rx="1.2" strokeOpacity="0.55" />
          <rect x="6.6" y="6.6" width="2.8" height="2.8" fill="currentColor" stroke="none" />
        </svg>
      );
  }
}

/** 可折叠的图片调整手风琴分组：平时仅露标题与修改状态点，避免几十条滑块一次性铺开 */
function ImageAccordion(props: {
  title: string;
  open: boolean;
  onToggle: () => void;
  changed?: boolean;
  onReset?: () => void;
  resetTitle?: string;
  children: ReactNode;
}): ReactNode {
  return (
    <div className={`img-group${props.open ? ' is-open' : ''}`}>
      <div className="img-group-head">
        <button type="button" className="img-group-toggle" aria-expanded={props.open} onClick={props.onToggle}>
          {props.open ? (
            <ChevronDown size={13} className="img-group-caret" />
          ) : (
            <ChevronRight size={13} className="img-group-caret" />
          )}
          <span className="img-group-title">{props.title}</span>
          {props.changed && <span className="img-group-dot" aria-hidden="true" />}
        </button>
        {props.changed && props.onReset && (
          <IconButton title={props.resetTitle ?? ''} onClick={props.onReset}>
            <RotateCcw size={12} />
          </IconButton>
        )}
      </div>
      {props.open && <div className="img-group-body">{props.children}</div>}
    </div>
  );
}

export function ImagePanel({ editor, nodes }: PanelProps): ReactNode {
  const { t } = useTranslation();
  const { store } = editor;
  const seal = useCallback(() => store.sealHistory(), [store]);
  const fillEditing = useEditorState((s) => s.fillEditing);
  const activeLocalId = useEditorState((s) => s.activeLocalAdjustmentId);
  const quickMask = useEditorState((s) => s.quickMask);
  const activeTool = useEditorState((s) => s.tool);
  const pixelSelection = useEditorState((s) => s.pixelSelection);
  // 复制调整记在编辑器里（不会让面板重画），复制以后自己刷新一下，"粘贴调整"才亮起来
  const [, refresh] = useState(0);
  const [hslBand, setHslBand] = useState<HslBand>('red');
  const [openGroup, setOpenGroup] = useState<ImageGroupId | null>(loadOpenImageGroup);
  const first = nodes.map(imageFillOf).find((fill) => fill !== null);
  const ids = nodes.map((n) => n.id);
  const cutoutActive =
    IMAGE_RETOUCH_TOOLS.has(activeTool) || (pixelSelection !== null && ids.includes(pixelSelection.nodeId));
  const prevCutoutActive = useRef(cutoutActive);
  // 刚切到抠图/修补工具或刚产生像素选区时自动切开该组，之后仍可点任意其他组互斥折叠
  useEffect(() => {
    if (cutoutActive && !prevCutoutActive.current) {
      setOpenGroup('cutout');
      saveOpenImageGroup('cutout');
    }
    prevCutoutActive.current = cutoutActive;
  }, [cutoutActive]);
  if (!first) return null;

  /** 手风琴互斥展开：点击一个组时展开它并自动折叠其他所有组；再次点击已展开的组则收起 */
  const toggleGroup = (id: ImageGroupId): void => {
    setOpenGroup((prev) => {
      const next = prev === id ? null : id;
      saveOpenImageGroup(next);
      return next;
    });
  };

  const localList = first.localAdjustments ?? [];
  const activeLocal = activeLocalId ? (localList.find((it) => it.id === activeLocalId) ?? null) : null;
  const activeLocalIndex = activeLocal ? localList.indexOf(activeLocal) : -1;
  // 选中某条局部调整时，下面的滤镜/LUT/调色/光影/HSL/曲线/细节全部无缝编辑该局部区域
  const targetFill = activeLocal ? localAsFill(first, activeLocal) : first;
  const adjust = targetFill.adjust ?? NO_ADJUSTMENTS;

  // 改的是面板显示的这几个对象（属性栏里就是选中的；浮动的图片调整面板钉住时是钉住的那张图）
  const update = (label: string, change: (fill: ImageFill) => ImageFill, mergeKey?: string): void =>
    store.transact(
      label,
      (tx) => {
        for (const { id } of nodes) {
          const node = tx.get(id);
          const fill = node ? imageFillOf(node) : null;
          if (fill) tx.update(id, { fill: change(fill) });
        }
      },
      mergeKey ? { mergeKey } : {},
    );

  /** 根据当前在调"整张图片"还是"某条局部调整"，把外观修改写到对应位置 */
  const updateLook = (label: string, change: (fill: ImageFill) => ImageFill, mergeKey?: string): void => {
    if (!activeLocal) {
      update(label, change, mergeKey);
      return;
    }
    const localId = activeLocal.id;
    update(
      label,
      (fill) => {
        if (!fill.localAdjustments) return fill;
        let touched = false;
        const nextList = fill.localAdjustments.map((item) => {
          if (item.id !== localId) return item;
          touched = true;
          return applyFillToLocal(item, change(localAsFill(fill, item)));
        });
        return touched ? { ...fill, localAdjustments: nextList } : fill;
      },
      mergeKey ? `local:${localId}:${mergeKey}` : undefined,
    );
  };

  /** 把 fill 上的一个可选字段设成 value；value 是 undefined 时去掉这个字段 */
  const withField = <K extends 'adjust' | 'curves' | 'hsl' | 'filter'>(
    fill: ImageFill,
    key: K,
    value: ImageFill[K] | undefined,
  ): ImageFill => {
    const { [key]: _previous, ...rest } = fill;
    return (value === undefined ? rest : { ...rest, [key]: value }) as ImageFill;
  };

  const setAdjust = (key: SliderKey, value: number, dragging: boolean): void =>
    updateLook(
      'adjust image',
      (fill) => withField(fill, 'adjust', cleanAdjustments({ ...NO_ADJUSTMENTS, ...fill.adjust, [key]: value })),
      dragging ? `adjust:${key}` : undefined,
    );

  const setHsl = (band: HslBand, key: keyof HslBandAdjust, value: number, dragging: boolean): void =>
    updateLook(
      'image hsl',
      (fill) => {
        const nextHsl: ImageHsl = {
          ...fill.hsl,
          [band]: { ...NO_HSL_BAND, ...fill.hsl?.[band], [key]: value },
        };
        return withField(fill, 'hsl', cleanHsl(nextHsl));
      },
      dragging ? `hsl:${band}:${key}` : undefined,
    );

  const setCurves = (curves: ImageCurves | undefined, dragging: boolean): void =>
    updateLook('image curves', (fill) => withField(fill, 'curves', curves), dragging ? 'curves' : undefined);

  const setFilter = (preset: string | null): void => {
    // 换预设时沿用现在的强度，第一次选时是 100
    const amount = targetFill.filter?.amount ?? 100;
    updateLook('image filter', (fill) => withField(fill, 'filter', preset ? { preset, amount } : undefined));
    seal();
  };

  /** 导入一个 .cube 文件当查找表：按不可信输入读，读不出来时提示原因 */
  const importLut = async (): Promise<void> => {
    const [file] = await pickFiles('.cube', false);
    if (!file) return;
    const name = file.name.replace(/\.cube$/i, '');
    const bytes = new Uint8Array(await file.arrayBuffer());
    let size: number;
    try {
      if (bytes.byteLength > MAX_LUT_BYTES) throw new LutError('tooLarge');
      size = parseCubeLut(new TextDecoder().decode(bytes)).size;
    } catch (error) {
      const reason = error instanceof LutError ? error.reason : 'badNumber';
      toast(t('adjust.lutFailed', { name, reason: t(`adjust.lutReason.${reason}`) }), 'error');
      return;
    }
    const meta = await editor.assets.add(bytes, { mime: LUT_MIME, width: size, height: size, name });
    const amount = targetFill.lut?.amount ?? 100;
    updateLook('image lut', (fill) => ({ ...fill, lut: { assetId: meta.id, amount, name } }));
    seal();
  };

  const removeLut = (): void => {
    updateLook('image lut', ({ lut: _lut, ...rest }) => rest);
    seal();
  };

  const setLutAmount = (amount: number, dragging: boolean): void =>
    updateLook(
      'image lut',
      (fill) => (fill.lut ? { ...fill, lut: { ...fill.lut, amount } } : fill),
      dragging ? 'lut:amount' : undefined,
    );

  const setFilterAmount = (amount: number, dragging: boolean): void =>
    updateLook(
      'image filter',
      (fill) => (fill.filter ? withField(fill, 'filter', { ...fill.filter, amount }) : fill),
      dragging ? 'filter:amount' : undefined,
    );

  const setFrame = (key: FrameKey, percent: number, fallback: number, dragging: boolean): void =>
    update(
      'frame image',
      (fill) => {
        const { [key]: _previous, ...rest } = fill;
        return percent === fallback ? rest : { ...rest, [key]: percent / 100 };
      },
      dragging ? `frame:${key}` : undefined,
    );

  // 重置的是调整；去背景的蒙版、无损修补层、链接的原图、局部调整列表留着（各自有独立的隐藏/删除按钮）
  const reset = (): void => {
    if (activeLocal) {
      updateLook('reset local adjustment', ({ type, assetId, fit }) => ({ type, assetId, fit }));
      seal();
      return;
    }
    update('reset image', ({ type, assetId, fit, matte, retouch, localAdjustments, link }) => ({
      type,
      assetId,
      fit,
      ...(matte ? { matte } : {}),
      ...(retouch ? { retouch } : {}),
      ...(localAdjustments ? { localAdjustments } : {}),
      ...(link ? { link } : {}),
    }));
    seal();
  };

  const resetSection = (section: ImageSection) => () => {
    updateLook('reset image section', (fill) => resetImageSection(fill, section));
    seal();
  };
  const cutoutChanged = Boolean(first.matte || first.retouch);
  const frameInfoChanged = Boolean(imageSectionChanged(first, 'frame') || first.link || nodes[0]?.alt);

  const changed = activeLocal
    ? (['filter', 'color', 'tone', 'hsl', 'curves', 'detail'] as const).some((s) => imageSectionChanged(targetFill, s))
    : (['filter', 'color', 'tone', 'hsl', 'curves', 'detail', 'frame'] as const).some((s) =>
        imageSectionChanged(first, s),
      );
  const onCanvas = fillEditing?.kind === 'image' && fillEditing.id === nodes[0]?.id;

  const slider = ({ key, min, max, fallback, step }: SliderSpec, disabled = false): ReactNode => (
    <SliderRow
      key={key}
      label={t(`adjust.${key}`)}
      value={adjust[key] ?? fallback}
      min={min}
      max={max}
      step={step}
      fallback={fallback}
      disabled={disabled}
      onChange={(value, dragging) => setAdjust(key, value, dragging)}
      onCommit={seal}
    />
  );

  const bandAdjust = targetFill.hsl?.[hslBand];

  return (
    <div className="image-panel">
      {localList.length > 0 && (
        <div className="local-adjust-section">
          <h4 className="image-subtitle">
            <span>{t('localAdjust.title')}</span>
          </h4>
          <div className="local-adjust-bar" role="tablist" aria-label={t('localAdjust.title')}>
            <button
              type="button"
              role="tab"
              aria-selected={activeLocal === null}
              className={`text-btn text-btn-small local-adjust-chip${activeLocal === null ? ' is-active' : ''}`}
              onClick={() => editor.setActiveLocalAdjustment(null)}
            >
              {t('localAdjust.whole')}
            </button>
            {localList.map((item, idx) => {
              const selected = activeLocal?.id === item.id;
              const label = item.name || t('localAdjust.item', { n: idx + 1 });
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  className={`text-btn text-btn-small local-adjust-chip${selected ? ' is-active' : ''}${item.hidden ? ' is-hidden' : ''}`}
                  onClick={() => editor.setActiveLocalAdjustment(item.id)}
                >
                  {label}
                </button>
              );
            })}
          </div>
          {activeLocal && (
            <div className="local-adjust-active-bar">
              <span className="local-adjust-badge">
                {t('localAdjust.editing', {
                  name: activeLocal.name || t('localAdjust.item', { n: activeLocalIndex + 1 }),
                })}
                {activeLocal.invert ? ` · ${t('localAdjust.inverted')}` : ''}
              </span>
              <span className="retouch-header-actions">
                <IconButton
                  title={t('retouch.quickMaskHint')}
                  active={quickMask}
                  onClick={() => editor.commands.run('image.selection.quickMask')}
                >
                  <Sparkles size={12} />
                </IconButton>
                <IconButton
                  title={t('localAdjust.invert')}
                  active={Boolean(activeLocal.invert)}
                  onClick={() => editor.commands.run('image.localAdjustment.invert', { ids, id: activeLocal.id })}
                >
                  <Contrast size={12} />
                </IconButton>
                <IconButton
                  title={activeLocal.hidden ? t('localAdjust.show') : t('localAdjust.hide')}
                  active={Boolean(activeLocal.hidden)}
                  onClick={() => editor.commands.run('image.localAdjustment.toggle', { ids, id: activeLocal.id })}
                >
                  {activeLocal.hidden ? <EyeOff size={12} /> : <Eye size={12} />}
                </IconButton>
                <IconButton
                  title={t('localAdjust.remove')}
                  onClick={() => editor.commands.run('image.localAdjustment.remove', { ids, id: activeLocal.id })}
                >
                  <X size={12} />
                </IconButton>
              </span>
            </div>
          )}
        </div>
      )}

      <div className="img-accordion">
        <ImageAccordion
          title={t('adjust.groupCutout')}
          open={openGroup === 'cutout'}
          onToggle={() => toggleGroup('cutout')}
          changed={cutoutChanged}
        >
          <MatteSection editor={editor} nodes={nodes} first={first} update={update} />
          <RetouchSection editor={editor} nodes={nodes} first={first} />
        </ImageAccordion>

        <ImageAccordion
          title={t('adjust.filter')}
          open={openGroup === 'filter'}
          onToggle={() => toggleGroup('filter')}
          changed={imageSectionChanged(targetFill, 'filter')}
          onReset={resetSection('filter')}
          resetTitle={t('adjust.resetSection', { section: t('adjust.filter') })}
        >
          <FilterPresets editor={editor} fill={targetFill} onSelect={setFilter} />
          {targetFill.filter && (
            <div className="appearance">
              <SliderRow
                label={t('adjust.filterAmount')}
                value={targetFill.filter.amount}
                min={0}
                max={100}
                fallback={100}
                onChange={setFilterAmount}
                onCommit={seal}
              />
            </div>
          )}
          <div className="image-lut">
            {targetFill.lut ? (
              <>
                <div className="image-lut-row">
                  <span className="image-lut-name" title={t('adjust.lut')}>
                    {targetFill.lut.name || t('adjust.lut')}
                  </span>
                  <IconButton title={t('adjust.lutRemove')} onClick={removeLut}>
                    <X size={14} />
                  </IconButton>
                </div>
                <div className="appearance">
                  <SliderRow
                    label={t('adjust.filterAmount')}
                    value={targetFill.lut.amount}
                    min={0}
                    max={100}
                    fallback={100}
                    onChange={setLutAmount}
                    onCommit={seal}
                  />
                </div>
              </>
            ) : (
              <button
                type="button"
                className="text-btn text-btn-small"
                title={t('adjust.lutImportHint')}
                onClick={() => void importLut()}
              >
                {t('adjust.lutImport')}
              </button>
            )}
          </div>
        </ImageAccordion>

        <ImageAccordion
          title={t('adjust.color')}
          open={openGroup === 'color'}
          onToggle={() => toggleGroup('color')}
          changed={imageSectionChanged(targetFill, 'color')}
          onReset={resetSection('color')}
          resetTitle={t('adjust.resetSection', { section: t('adjust.color') })}
        >
          <div className="appearance">{COLOR.map((spec) => slider(spec))}</div>
        </ImageAccordion>

        <ImageAccordion
          title={t('adjust.tone')}
          open={openGroup === 'tone'}
          onToggle={() => toggleGroup('tone')}
          changed={imageSectionChanged(targetFill, 'tone')}
          onReset={resetSection('tone')}
          resetTitle={t('adjust.resetSection', { section: t('adjust.tone') })}
        >
          <div className="appearance">{TONE.map((spec) => slider(spec))}</div>
        </ImageAccordion>

        <ImageAccordion
          title={t('adjust.hsl')}
          open={openGroup === 'hsl'}
          onToggle={() => toggleGroup('hsl')}
          changed={imageSectionChanged(targetFill, 'hsl')}
          onReset={resetSection('hsl')}
          resetTitle={t('adjust.resetSection', { section: t('adjust.hsl') })}
        >
          <div className="hsl-swatches" role="radiogroup" aria-label={t('adjust.hsl')}>
            {HSL_BANDS.map((band) => {
              const b = targetFill.hsl?.[band];
              const edited = Boolean(b && (b.hue || b.saturation || b.lightness));
              return (
                <button
                  key={band}
                  type="button"
                  role="radio"
                  aria-checked={hslBand === band}
                  aria-label={t(`hsl.band.${band}`)}
                  title={t(`hsl.band.${band}`)}
                  className={`hsl-swatch${hslBand === band ? ' is-active' : ''}${edited ? ' has-edit' : ''}`}
                  onClick={() => setHslBand(band)}
                >
                  <span className="hsl-swatch-dot" style={{ background: HSL_SWATCH_COLORS[band] }} />
                </button>
              );
            })}
          </div>
          <div className="appearance">
            {HSL_SLIDERS.map(({ key, labelKey }) => (
              <SliderRow
                key={key}
                label={t(labelKey)}
                value={bandAdjust?.[key] ?? 0}
                min={-100}
                max={100}
                fallback={0}
                onChange={(value, dragging) => setHsl(hslBand, key, value, dragging)}
                onCommit={seal}
              />
            ))}
          </div>
        </ImageAccordion>

        <ImageAccordion
          title={t('adjust.curves')}
          open={openGroup === 'curves'}
          onToggle={() => toggleGroup('curves')}
          changed={imageSectionChanged(targetFill, 'curves')}
        >
          <CurveEditor
            curves={targetFill.curves}
            histogram={editor.imageHistogram(first, activeLocal?.id)}
            onChange={setCurves}
            onCommit={seal}
          />
        </ImageAccordion>

        <ImageAccordion
          title={t('adjust.detail')}
          open={openGroup === 'detail'}
          onToggle={() => toggleGroup('detail')}
          changed={imageSectionChanged(targetFill, 'detail')}
          onReset={resetSection('detail')}
          resetTitle={t('adjust.resetSection', { section: t('adjust.detail') })}
        >
          <div className="appearance">
            {DETAIL.map((spec) => slider(spec, spec.key === 'sharpenRadius' && !adjust.sharpen))}
          </div>
        </ImageAccordion>

        {!activeLocal && (
          <ImageAccordion
            title={t('adjust.groupFrameInfo')}
            open={openGroup === 'frame'}
            onToggle={() => toggleGroup('frame')}
            changed={frameInfoChanged}
            onReset={imageSectionChanged(first, 'frame') ? resetSection('frame') : undefined}
            resetTitle={t('adjust.resetSection', { section: t('adjust.frame') })}
          >
            <div className="appearance">
              {FRAME.map(({ key, min, max, fallback }) => (
                <SliderRow
                  key={key}
                  label={t(`adjust.${key}`)}
                  value={Math.round((first[key] ?? fallback / 100) * 100)}
                  min={min}
                  max={max}
                  fallback={fallback}
                  onChange={(value, dragging) => setFrame(key, value, fallback, dragging)}
                  onCommit={seal}
                />
              ))}
            </div>
            {nodes.length === 1 && (
              <button
                type="button"
                className={`text-btn text-btn-small image-oncanvas-btn${onCanvas ? ' is-active' : ''}`}
                onClick={() => editor.setFillEditing(onCanvas ? null : { id: nodes[0]!.id, kind: 'image' })}
              >
                {t('adjust.onCanvas')}
              </button>
            )}
            <ImageLinkRow editor={editor} fill={first} />
            <AltTextField editor={editor} nodes={nodes} />
          </ImageAccordion>
        )}
      </div>

      <div className="button-row image-actions">
        <button type="button" className="text-btn reset-btn" disabled={!changed} onClick={reset}>
          {activeLocal ? t('localAdjust.reset') : t('adjust.reset')}
        </button>
        <span className="image-actions-gap" />
        <IconButton
          title={t('menu.copyAdjustments')}
          onClick={() => {
            editor.commands.run('image.copyAdjustments', { ids });
            refresh((n) => n + 1);
          }}
        >
          <Copy size={14} />
        </IconButton>
        <IconButton
          title={t('menu.pasteAdjustments')}
          disabled={!hasCopiedImageAdjustments(editor)}
          onClick={() => editor.commands.run('image.pasteAdjustments', { ids })}
        >
          <ClipboardPaste size={14} />
        </IconButton>
      </div>
    </div>
  );
}

/**
 * 去背景：用模型认出主体、生成蒙版（原图不动），可以隐藏蒙版看原图、用画笔擦掉或补回、去掉蒙版。
 * 模型在 Worker 里跑，见 matting.ts；画笔是编辑器的 matte-brush 工具。多选时一起去背景，画笔画在下笔处的那一张上
 */
function MatteSection(props: {
  editor: Editor;
  nodes: readonly SceneNode[];
  first: ImageFill;
  update: (label: string, change: (fill: ImageFill) => ImageFill) => void;
}): ReactNode {
  const { editor, nodes, first, update } = props;
  const { t } = useTranslation();
  const status = useSyncExternalStore(subscribeMatting, mattingStatus);
  const tool = useEditorState((s) => s.tool);
  const brush = useEditorState((s) => s.matteBrush);
  const single = nodes.length === 1 ? nodes[0]! : null;
  const matte = first.matte;
  const brushing = tool === 'matte-brush';
  // 修蒙版：选了一张（没有蒙版时先配一张全部留下的），或者选了好几张、其中有能修的
  const canBrush = single !== null || hasMatteBrushTarget(editor);
  const ids = nodes.map((n) => n.id);

  const busyLabel =
    status.stage === 'download'
      ? status.progress === null
        ? t('matte.loading')
        : t('matte.downloading', { percent: Math.round(status.progress * 100) })
      : status.stage === 'run'
        ? t('matte.running')
        : t('matte.preparing');

  const toggleHidden = (): void => {
    const hide = !matte?.hidden;
    update(hide ? 'hide matte' : 'show matte', (fill) => {
      if (!fill.matte) return fill;
      const { hidden: _hidden, ...rest } = fill.matte;
      return { ...fill, matte: hide ? { ...rest, hidden: true } : rest };
    });
    editor.store.sealHistory();
    if (hide && brushing) editor.setTool('select');
  };

  const removeMatte = (): void => {
    if (brushing) editor.setTool('select');
    update('remove matte', ({ matte: _matte, ...rest }) => rest);
    editor.store.sealHistory();
  };

  return (
    <>
      <h4 className="image-subtitle">
        <span>{t('matte.title')}</span>
        {matte && (
          <IconButton title={t('matte.remove')} onClick={removeMatte}>
            <X size={12} />
          </IconButton>
        )}
      </h4>
      <div className="button-row matte-actions">
        <button
          type="button"
          className="text-btn text-btn-small"
          disabled={status.busy}
          title={t('matte.runHint')}
          onClick={() => void removeBackground(editor, ids)}
        >
          {status.busy ? busyLabel : matte ? t('matte.rerun') : t('matte.run')}
        </button>
        {canBrush && (
          <button
            type="button"
            className={`text-btn text-btn-small${brushing ? ' is-active' : ''}`}
            disabled={status.busy}
            onClick={() =>
              brushing
                ? editor.setTool('select')
                : single
                  ? void startManualMatte(editor, single.id)
                  : editor.setTool('matte-brush')
            }
          >
            {brushing ? t('matte.brushDone') : matte ? t('matte.brush') : t('matte.manual')}
          </button>
        )}
        {matte && (
          <IconButton
            title={matte.hidden ? t('matte.show') : t('matte.hide')}
            active={matte.hidden}
            onClick={toggleHidden}
          >
            {matte.hidden ? <EyeOff size={14} /> : <Eye size={14} />}
          </IconButton>
        )}
      </div>
      {brushing && hasMatteBrushTarget(editor) && (
        <>
          <div className="appearance matte-brush">
            <div className="prop-row">
              <span className="prop-label">{t('matte.mode')}</span>
              <div className="prop-controls">
                <div className="segmented segmented-small" role="radiogroup" aria-label={t('matte.mode')}>
                  {(['erase', 'restore'] as const).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      role="radio"
                      aria-checked={brush.mode === mode}
                      className={brush.mode === mode ? 'is-active' : ''}
                      onClick={() => editor.setMatteBrush({ mode })}
                    >
                      {t(`matte.${mode}`)}
                    </button>
                  ))}
                </div>
              </div>
            </div>
            <SliderRow
              label={t('matte.size')}
              value={brush.size}
              min={MATTE_BRUSH_SIZES.min}
              max={200}
              fallback={40}
              onChange={(size) => editor.setMatteBrush({ size })}
              onCommit={() => undefined}
            />
            <SliderRow
              label={t('matte.hardness')}
              value={Math.round(brush.hardness * 100)}
              min={0}
              max={100}
              fallback={80}
              onChange={(value) => editor.setMatteBrush({ hardness: value / 100 })}
              onCommit={() => undefined}
            />
            <SliderRow
              label={t('matte.opacity')}
              value={Math.round(brush.opacity * 100)}
              min={5}
              max={100}
              fallback={100}
              onChange={(value) => editor.setMatteBrush({ opacity: value / 100 })}
              onCommit={() => undefined}
            />
            <label className="check-row" title={t('matte.smartHint')}>
              <input
                type="checkbox"
                checked={brush.smart}
                onChange={(event) => editor.setMatteBrush({ smart: event.target.checked })}
              />
              {t('matte.smart')}
            </label>
          </div>
          <p className="panel-hint">{t('matte.brushHint')}</p>
        </>
      )}
    </>
  );
}

/**
 * 修补与选区：魔棒、快速选择、仿制图章、修补工具，以及像素选区快捷操作和无损修补层的隐藏对比/一键恢复原图。
 */
function RetouchSection(props: { editor: Editor; nodes: readonly SceneNode[]; first: ImageFill }): ReactNode {
  const { editor, nodes, first } = props;
  const { t } = useTranslation();
  const tool = useEditorState((s) => s.tool);
  const magicWand = useEditorState((s) => s.magicWand);
  const quickSelect = useEditorState((s) => s.quickSelect);
  const cloneStamp = useEditorState((s) => s.cloneStamp);
  const patchTool = useEditorState((s) => s.patchTool);
  const spotHealing = useEditorState((s) => s.spotHealing);
  const mosaicBrush = useEditorState((s) => s.mosaicBrush);
  const pixelSelection = useEditorState((s) => s.pixelSelection);
  const quickMask = useEditorState((s) => s.quickMask);
  const patchBusy = useEditorState((s) => s.patchBusy);
  const [featherRadius, setFeatherRadius] = useState(4);

  const ids = nodes.map((n) => n.id);
  const retouch = first.retouch;
  const hasSelectionHere = pixelSelection !== null && ids.includes(pixelSelection.nodeId);

  const toggleTool = (id: string): void => {
    editor.setTool(tool === id ? 'select' : id);
  };

  const tools = [
    { id: 'magic-wand', icon: Wand2, label: t('retouch.magicWand') },
    { id: 'quick-select', icon: LassoSelect, label: t('retouch.quickSelect') },
    { id: 'clone-stamp', icon: Stamp, label: t('retouch.cloneStamp') },
    { id: 'patch', icon: Bandage, label: t('retouch.patch') },
    { id: 'spot-healing', icon: Sparkles, label: t('retouch.spotHealing') },
    { id: 'mosaic-brush', icon: Grid2x2, label: t('retouch.mosaicBrush') },
  ] as const;

  return (
    <>
      <h4 className="image-subtitle">
        <span>{t('retouch.title')}</span>
        {retouch && (
          <span className="retouch-header-actions">
            <IconButton
              title={retouch.hidden ? t('retouch.show') : t('retouch.hide')}
              active={retouch.hidden}
              onClick={() => editor.commands.run('image.retouch.toggle', { ids })}
            >
              {retouch.hidden ? <EyeOff size={13} /> : <Eye size={13} />}
            </IconButton>
            <IconButton
              title={t('retouch.clearHint')}
              onClick={() => editor.commands.run('image.retouch.clear', { ids })}
            >
              <RotateCcw size={12} />
            </IconButton>
          </span>
        )}
      </h4>

      <div className="retouch-icon-bar" role="toolbar" aria-label={t('retouch.title')}>
        {tools.map(({ id, icon: Icon, label }) => (
          <button
            key={id}
            type="button"
            className={`design-btn${tool === id ? ' is-active' : ''}`}
            title={label}
            aria-label={label}
            aria-pressed={tool === id}
            disabled={patchBusy}
            onClick={() => toggleTool(id)}
          >
            <Icon size={14} />
          </button>
        ))}
      </div>

      {patchBusy && <p className="panel-hint">{t('retouch.patchRunning')}</p>}

      {tool === 'magic-wand' && (
        <>
          <div className="appearance retouch-options">
            <div className="prop-row">
              <span className="prop-label">{t('retouch.selectionMode')}</span>
              <div className="prop-controls">
                <div
                  className="segmented segmented-small segmented-icons"
                  role="radiogroup"
                  aria-label={t('retouch.selectionMode')}
                >
                  {(['replace', 'add', 'subtract', 'intersect'] as const satisfies readonly PixelSelectionOp[]).map(
                    (mode) => (
                      <button
                        key={mode}
                        type="button"
                        role="radio"
                        aria-checked={magicWand.mode === mode}
                        aria-label={t(`retouch.op.${mode}`)}
                        title={t(`retouch.op.${mode}`)}
                        className={magicWand.mode === mode ? 'is-active' : ''}
                        onClick={() => editor.setMagicWand({ mode })}
                      >
                        <SelectionOpIcon mode={mode} />
                      </button>
                    ),
                  )}
                </div>
              </div>
            </div>
            <SliderRow
              label={t('retouch.tolerance')}
              value={magicWand.tolerance}
              min={0}
              max={255}
              fallback={32}
              onChange={(tolerance) => editor.setMagicWand({ tolerance })}
              onCommit={() => undefined}
            />
            <label className="check-row">
              <input
                type="checkbox"
                checked={magicWand.contiguous}
                onChange={(e) => editor.setMagicWand({ contiguous: e.target.checked })}
              />
              {t('retouch.contiguous')}
            </label>
            <label className="check-row">
              <input
                type="checkbox"
                checked={magicWand.antiAlias}
                onChange={(e) => editor.setMagicWand({ antiAlias: e.target.checked })}
              />
              {t('retouch.antiAlias')}
            </label>
          </div>
          <p className="panel-hint">{t('retouch.magicWandHint')}</p>
        </>
      )}

      {tool === 'quick-select' && (
        <>
          <div className="appearance retouch-options">
            <div className="prop-row">
              <span className="prop-label">{t('matte.mode')}</span>
              <div className="prop-controls">
                <div className="segmented segmented-small" role="radiogroup" aria-label={t('matte.mode')}>
                  {(['add', 'subtract'] as const).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      role="radio"
                      aria-checked={quickSelect.mode === mode}
                      className={quickSelect.mode === mode ? 'is-active' : ''}
                      onClick={() => editor.setQuickSelect({ mode })}
                    >
                      {t(`retouch.op.${mode}`)}
                    </button>
                  ))}
                </div>
              </div>
            </div>
            <SliderRow
              label={t('matte.size')}
              value={quickSelect.size}
              min={MATTE_BRUSH_SIZES.min}
              max={200}
              fallback={36}
              onChange={(size) => editor.setQuickSelect({ size })}
              onCommit={() => undefined}
            />
            <SliderRow
              label={t('retouch.sensitivity')}
              value={quickSelect.sensitivity}
              min={1}
              max={100}
              fallback={35}
              onChange={(sensitivity) => editor.setQuickSelect({ sensitivity })}
              onCommit={() => undefined}
            />
            <label className="check-row">
              <input
                type="checkbox"
                checked={quickSelect.autoEnhance}
                onChange={(e) => editor.setQuickSelect({ autoEnhance: e.target.checked })}
              />
              {t('retouch.autoEnhance')}
            </label>
          </div>
          <p className="panel-hint">{t('retouch.quickSelectHint')}</p>
        </>
      )}

      {tool === 'clone-stamp' && (
        <>
          <div className="appearance retouch-options">
            <SliderRow
              label={t('matte.size')}
              value={cloneStamp.size}
              min={MATTE_BRUSH_SIZES.min}
              max={200}
              fallback={48}
              onChange={(size) => editor.setCloneStamp({ size })}
              onCommit={() => undefined}
            />
            <SliderRow
              label={t('matte.hardness')}
              value={Math.round(cloneStamp.hardness * 100)}
              min={0}
              max={100}
              fallback={70}
              onChange={(v) => editor.setCloneStamp({ hardness: v / 100 })}
              onCommit={() => undefined}
            />
            <SliderRow
              label={t('matte.opacity')}
              value={Math.round(cloneStamp.opacity * 100)}
              min={5}
              max={100}
              fallback={100}
              onChange={(v) => editor.setCloneStamp({ opacity: v / 100 })}
              onCommit={() => undefined}
            />
            <label className="check-row">
              <input
                type="checkbox"
                checked={cloneStamp.aligned}
                onChange={(e) => editor.setCloneStamp({ aligned: e.target.checked })}
              />
              {t('retouch.aligned')}
            </label>
          </div>
          <p className="panel-hint">{t('retouch.cloneStampHint')}</p>
        </>
      )}

      {tool === 'patch' && (
        <>
          <div className="appearance retouch-options">
            <div className="prop-row">
              <span className="prop-label">{t('retouch.patchMode')}</span>
              <div className="prop-controls">
                <div className="segmented segmented-small" role="radiogroup" aria-label={t('retouch.patchMode')}>
                  {(['source', 'destination'] as const).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      role="radio"
                      aria-checked={patchTool.mode === mode}
                      className={patchTool.mode === mode ? 'is-active' : ''}
                      onClick={() => editor.setPatchTool({ mode })}
                    >
                      {t(`retouch.patch_${mode}`)}
                    </button>
                  ))}
                </div>
              </div>
            </div>
            <div className="prop-row">
              <span className="prop-label">{t('retouch.blendMode')}</span>
              <div className="prop-controls">
                <div className="segmented segmented-small" role="radiogroup" aria-label={t('retouch.blendMode')}>
                  {(['normal', 'mixed'] as const satisfies readonly PoissonBlendMode[]).map((blend) => (
                    <button
                      key={blend}
                      type="button"
                      role="radio"
                      aria-checked={patchTool.blend === blend}
                      className={patchTool.blend === blend ? 'is-active' : ''}
                      onClick={() => editor.setPatchTool({ blend })}
                    >
                      {t(`retouch.blend_${blend}`)}
                    </button>
                  ))}
                </div>
              </div>
            </div>
            <SliderRow
              label={t('retouch.diffusion')}
              value={patchTool.diffusion}
              min={1}
              max={7}
              fallback={4}
              onChange={(diffusion) => editor.setPatchTool({ diffusion })}
              onCommit={() => undefined}
            />
          </div>
          <p className="panel-hint">{t('retouch.patchHint')}</p>
        </>
      )}

      {tool === 'spot-healing' && (
        <>
          <div className="appearance retouch-options">
            <SliderRow
              label={t('matte.size')}
              value={spotHealing.size}
              min={MATTE_BRUSH_SIZES.min}
              max={200}
              fallback={36}
              onChange={(size) => editor.setSpotHealing({ size })}
              onCommit={() => undefined}
            />
            <SliderRow
              label={t('matte.hardness')}
              value={Math.round(spotHealing.hardness * 100)}
              min={0}
              max={100}
              fallback={75}
              onChange={(v) => editor.setSpotHealing({ hardness: v / 100 })}
              onCommit={() => undefined}
            />
          </div>
          <p className="panel-hint">{t('retouch.spotHealingHint')}</p>
        </>
      )}

      {tool === 'mosaic-brush' && (
        <>
          <div className="appearance retouch-options">
            <div className="prop-row">
              <span className="prop-label">{t('matte.mode')}</span>
              <div className="prop-controls">
                <div className="segmented segmented-small" role="radiogroup" aria-label={t('matte.mode')}>
                  {(['mosaic', 'blur'] as const).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      role="radio"
                      aria-checked={mosaicBrush.mode === mode}
                      className={mosaicBrush.mode === mode ? 'is-active' : ''}
                      onClick={() => editor.setMosaicBrush({ mode })}
                    >
                      {t(`retouch.mosaic_${mode}`)}
                    </button>
                  ))}
                </div>
              </div>
            </div>
            <SliderRow
              label={t('matte.size')}
              value={mosaicBrush.size}
              min={MATTE_BRUSH_SIZES.min}
              max={200}
              fallback={44}
              onChange={(size) => editor.setMosaicBrush({ size })}
              onCommit={() => undefined}
            />
            {mosaicBrush.mode === 'mosaic' ? (
              <SliderRow
                label={t('retouch.blockSize')}
                value={mosaicBrush.blockSize}
                min={4}
                max={64}
                fallback={16}
                onChange={(blockSize) => editor.setMosaicBrush({ blockSize })}
                onCommit={() => undefined}
              />
            ) : (
              <SliderRow
                label={t('retouch.blurRadius')}
                value={mosaicBrush.blurRadius}
                min={2}
                max={40}
                fallback={12}
                onChange={(blurRadius) => editor.setMosaicBrush({ blurRadius })}
                onCommit={() => undefined}
              />
            )}
            <SliderRow
              label={t('matte.hardness')}
              value={Math.round(mosaicBrush.hardness * 100)}
              min={0}
              max={100}
              fallback={75}
              onChange={(v) => editor.setMosaicBrush({ hardness: v / 100 })}
              onCommit={() => undefined}
            />
            <SliderRow
              label={t('matte.opacity')}
              value={Math.round(mosaicBrush.opacity * 100)}
              min={5}
              max={100}
              fallback={100}
              onChange={(v) => editor.setMosaicBrush({ opacity: v / 100 })}
              onCommit={() => undefined}
            />
          </div>
          <p className="panel-hint">{t('retouch.mosaicBrushHint')}</p>
        </>
      )}

      {hasSelectionHere && (
        <div className="retouch-selection-box">
          <div className="retouch-selection-head">
            <span>{t('retouch.selectionTitle')}</span>
            <span className="retouch-header-actions">
              <button
                type="button"
                className={`text-btn text-btn-small${quickMask ? ' is-active' : ''}`}
                title={t('retouch.quickMaskHint')}
                onClick={() => editor.commands.run('image.selection.quickMask')}
              >
                {t('retouch.quickMaskShort')}
              </button>
              <button
                type="button"
                className="text-btn text-btn-small"
                title="Ctrl+D / Esc"
                onClick={() => editor.commands.run('image.selection.clear')}
              >
                {t('retouch.selectionClear')}
              </button>
            </span>
          </div>
          <div className="retouch-selection-primary">
            <button
              type="button"
              className="text-btn text-btn-small"
              disabled={patchBusy}
              title={t('retouch.contentAwareFillHint')}
              onClick={() => editor.commands.run('image.selection.contentAwareFill')}
            >
              {t('retouch.contentAwareFill')}
            </button>
            <button
              type="button"
              className="text-btn text-btn-small"
              disabled={patchBusy}
              title={t('retouch.toLocalAdjustHint')}
              onClick={() => editor.commands.run('image.selection.toLocalAdjustment')}
            >
              {t('retouch.toLocalAdjust')}
            </button>
          </div>
          <div className="retouch-selection-actions">
            <button
              type="button"
              className="text-btn text-btn-small"
              onClick={() => editor.commands.run('image.selection.toMatte', { mode: 'keep' })}
            >
              {t('retouch.selectionKeep')}
            </button>
            <button
              type="button"
              className="text-btn text-btn-small"
              onClick={() => editor.commands.run('image.selection.toMatte', { mode: 'erase' })}
            >
              {t('retouch.selectionErase')}
            </button>
            <button
              type="button"
              className="text-btn text-btn-small"
              onClick={() => editor.commands.run('image.selection.extract')}
            >
              {t('retouch.selectionExtract')}
            </button>
            <button
              type="button"
              className="text-btn text-btn-small"
              onClick={() => editor.commands.run('image.selection.invert')}
            >
              {t('retouch.selectionInvert')}
            </button>
            <button
              type="button"
              className="text-btn text-btn-small"
              onClick={() => editor.commands.run('image.selection.refine')}
            >
              {t('retouch.selectionRefine')}
            </button>
            <button
              type="button"
              className="text-btn text-btn-small"
              onClick={() => editor.commands.run('image.selection.expand', { delta: 2 })}
            >
              {t('retouch.selectionExpand')}
            </button>
            <button
              type="button"
              className="text-btn text-btn-small"
              onClick={() => editor.commands.run('image.selection.expand', { delta: -2 })}
            >
              {t('retouch.selectionContract')}
            </button>
          </div>
          <div className="retouch-feather-row">
            <span className="prop-label">{t('retouch.feather')}</span>
            <NumberField
              label=""
              value={featherRadius}
              min={1}
              max={64}
              onCommit={(v) => setFeatherRadius(Math.round(Math.min(64, Math.max(1, v))))}
            />
            <button
              type="button"
              className="text-btn text-btn-small"
              onClick={() => editor.commands.run('image.selection.feather', { radius: featherRadius })}
            >
              {t('retouch.applyFeather')}
            </button>
          </div>
        </div>
      )}
    </>
  );
}
