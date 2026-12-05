import { ClipboardPaste, Copy, Eye, EyeOff, Link2, Link2Off, RefreshCw, Replace, RotateCcw, X } from 'lucide-react';
import { useCallback, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  LutError,
  MAX_ALT_TEXT,
  MAX_LUT_BYTES,
  NO_ADJUSTMENTS,
  cleanAdjustments,
  parseCubeLut,
  imageSectionChanged,
  resetImageSection,
  type ImageAdjustments,
  type ImageCurves,
  type ImageFill,
  type ImageSection,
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

const DETAIL: SliderSpec[] = [
  { key: 'sharpen', min: 0, max: 200, fallback: 0 },
  { key: 'sharpenRadius', min: 0.1, max: 10, fallback: 1, step: 0.1 },
  { key: 'blur', min: 0, max: 100, fallback: 0 },
];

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

export function ImagePanel({ editor, nodes }: PanelProps): ReactNode {
  const { t } = useTranslation();
  const { store } = editor;
  const seal = useCallback(() => store.sealHistory(), [store]);
  const fillEditing = useEditorState((s) => s.fillEditing);
  // 复制调整记在编辑器里（不会让面板重画），复制以后自己刷新一下，"粘贴调整"才亮起来
  const [, refresh] = useState(0);
  const first = nodes.map(imageFillOf).find((fill) => fill !== null);
  if (!first) return null;
  const adjust = first.adjust ?? NO_ADJUSTMENTS;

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

  /** 把 fill 上的一个可选字段设成 value；value 是 undefined 时去掉这个字段 */
  const withField = <K extends 'adjust' | 'curves' | 'filter'>(
    fill: ImageFill,
    key: K,
    value: ImageFill[K] | undefined,
  ): ImageFill => {
    const { [key]: _previous, ...rest } = fill;
    return (value === undefined ? rest : { ...rest, [key]: value }) as ImageFill;
  };

  const setAdjust = (key: SliderKey, value: number, dragging: boolean): void =>
    update(
      'adjust image',
      (fill) => withField(fill, 'adjust', cleanAdjustments({ ...NO_ADJUSTMENTS, ...fill.adjust, [key]: value })),
      dragging ? `adjust:${key}` : undefined,
    );

  const setCurves = (curves: ImageCurves | undefined, dragging: boolean): void =>
    update('image curves', (fill) => withField(fill, 'curves', curves), dragging ? 'curves' : undefined);

  const setFilter = (preset: string | null): void => {
    // 换预设时沿用现在的强度，第一次选时是 100
    const amount = first.filter?.amount ?? 100;
    update('image filter', (fill) => withField(fill, 'filter', preset ? { preset, amount } : undefined));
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
    const amount = first.lut?.amount ?? 100;
    update('image lut', (fill) => ({ ...fill, lut: { assetId: meta.id, amount, name } }));
    seal();
  };

  const removeLut = (): void => {
    update('image lut', ({ lut: _lut, ...rest }) => rest);
    seal();
  };

  const setLutAmount = (amount: number, dragging: boolean): void =>
    update(
      'image lut',
      (fill) => (fill.lut ? { ...fill, lut: { ...fill.lut, amount } } : fill),
      dragging ? 'lut:amount' : undefined,
    );

  const setFilterAmount = (amount: number, dragging: boolean): void =>
    update(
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

  // 重置的是调整；去背景的蒙版、链接的原图不算调整，留着（它们有自己的按钮）
  const reset = (): void => {
    update('reset image', ({ type, assetId, fit, matte, link }) => ({
      type,
      assetId,
      fit,
      ...(matte ? { matte } : {}),
      ...(link ? { link } : {}),
    }));
    seal();
  };

  /** 每一节标题右边的"重置这一节"，这一节改过时才显示（曲线自己的工具条上有重置） */
  const title = (section: ImageSection, labelKey: string): ReactNode => (
    <h4 className="image-subtitle">
      <span>{t(labelKey)}</span>
      {imageSectionChanged(first, section) && (
        <IconButton
          title={t('adjust.resetSection', { section: t(labelKey) })}
          onClick={() => {
            update('reset image section', (fill) => resetImageSection(fill, section));
            seal();
          }}
        >
          <RotateCcw size={12} />
        </IconButton>
      )}
    </h4>
  );
  const ids = nodes.map((n) => n.id);

  const changed =
    first.adjust !== undefined ||
    first.curves !== undefined ||
    first.filter !== undefined ||
    FRAME.some(({ key }) => first[key] !== undefined);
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

  return (
    <div className="image-panel">
      <ImageLinkRow editor={editor} fill={first} />
      <AltTextField editor={editor} nodes={nodes} />
      <MatteSection editor={editor} nodes={nodes} first={first} update={update} />
      {title('filter', 'adjust.filter')}
      <FilterPresets editor={editor} fill={first} onSelect={setFilter} />
      {first.filter && (
        <div className="appearance">
          <SliderRow
            label={t('adjust.filterAmount')}
            value={first.filter.amount}
            min={0}
            max={100}
            fallback={100}
            onChange={setFilterAmount}
            onCommit={seal}
          />
        </div>
      )}
      <div className="image-lut">
        {first.lut ? (
          <>
            <div className="image-lut-row">
              <span className="image-lut-name" title={t('adjust.lut')}>
                {first.lut.name || t('adjust.lut')}
              </span>
              <IconButton title={t('adjust.lutRemove')} onClick={removeLut}>
                <X size={14} />
              </IconButton>
            </div>
            <div className="appearance">
              <SliderRow
                label={t('adjust.filterAmount')}
                value={first.lut.amount}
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

      {title('color', 'adjust.color')}
      <div className="appearance">{COLOR.map((spec) => slider(spec))}</div>

      <h4 className="image-subtitle">{t('adjust.curves')}</h4>
      <CurveEditor
        curves={first.curves}
        histogram={editor.imageHistogram(first)}
        onChange={setCurves}
        onCommit={seal}
      />

      {title('detail', 'adjust.detail')}
      <div className="appearance">
        {DETAIL.map((spec) => slider(spec, spec.key === 'sharpenRadius' && !adjust.sharpen))}
      </div>

      {title('frame', 'adjust.frame')}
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
      <div className="button-row image-actions">
        {nodes.length === 1 && (
          <button
            type="button"
            className={`text-btn reset-btn${onCanvas ? ' is-primary' : ''}`}
            onClick={() => editor.setFillEditing(onCanvas ? null : { id: nodes[0]!.id, kind: 'image' })}
          >
            {t('adjust.onCanvas')}
          </button>
        )}
        <button type="button" className="text-btn reset-btn" disabled={!changed} onClick={reset}>
          {t('adjust.reset')}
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
          className={`text-btn text-btn-small${matte ? '' : ' is-primary'}`}
          disabled={status.busy}
          title={t('matte.runHint')}
          onClick={() => void removeBackground(editor, ids)}
        >
          {status.busy ? busyLabel : matte ? t('matte.rerun') : t('matte.run')}
        </button>
        {canBrush && (
          <button
            type="button"
            className={`text-btn text-btn-small${brushing ? ' is-primary' : ''}`}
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
        <span className="image-actions-gap" />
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
