import { X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { DEFAULT_JPEG_QUALITY } from '@shiba/core';
import { useEditor } from '../editor/context';
import { quickEstimateImage } from '../export-estimate';
import { formatBytes } from '../export-helpers';
import {
  estimateImageExport,
  exportAi,
  exportBySettings,
  exportDocumentSummary,
  exportHtml,
  exportImage,
  exportPptx,
  exportPsd,
  exportSvg,
  exportVideo,
  exportsToFolder,
  imageExportIds,
  psdExportTargets,
  sendToPhone,
  setExportsToFolder,
  supportsFolderExport,
  svgExportTargets,
  type PsdExportChoice,
  type SvgExportChoice,
} from '../files';
import { displayName } from '../names';
import {
  DEFAULT_VIDEO,
  GIF_FPS,
  GIF_SIZES,
  MP4_FPS,
  MP4_SIZES,
  canEncodeVideo,
  firstSlideSize,
  videoSize,
  type VideoFormat,
  type VideoSettings,
} from '../present/video-settings';
import { DialogOption } from '../ui/Dialog';
import { ExportTabIcon } from './export-icons';
import { ExportPdfTab } from './ExportPdfTab';

export type ExportTabId = 'pdf' | 'png' | 'jpeg' | 'svg' | 'psd' | 'ai' | 'pptx' | 'html' | 'video' | 'batch';

const TAB_STORAGE_KEY = 'shiba.exportTab';
const PNG_STORAGE_KEY = 'shiba.pngExport';
const JPEG_STORAGE_KEY = 'shiba.jpegExport';
const SVG_STORAGE_KEY = 'shiba.svgExport';
const PSD_STORAGE_KEY = 'shiba.psdExport';
const VIDEO_STORAGE_KEY = 'shiba.videoExport';

const VALID_TABS = new Set<ExportTabId>(['pdf', 'png', 'jpeg', 'svg', 'psd', 'ai', 'pptx', 'html', 'video', 'batch']);
const PNG_SCALES = [1, 2, 3, 4] as const;
const JPEG_SCALES = [1, 2, 3] as const;

/** 让浏览器先完成一次重绘，再执行可能耗时的精确渲染测算 */
const nextPaint = (): Promise<void> =>
  new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));

interface TabGroup {
  groupKey: string;
  tabs: readonly { id: ExportTabId; labelKey: string; ext?: string }[];
}

const TAB_GROUPS: readonly TabGroup[] = [
  {
    groupKey: 'exportDialog.groupCommon',
    tabs: [
      { id: 'pdf', labelKey: 'exportDialog.tab.pdf', ext: '.pdf' },
      { id: 'png', labelKey: 'exportDialog.tab.png', ext: '.png' },
      { id: 'jpeg', labelKey: 'exportDialog.tab.jpeg', ext: '.jpg' },
      { id: 'svg', labelKey: 'exportDialog.tab.svg', ext: '.svg' },
    ],
  },
  {
    groupKey: 'exportDialog.groupDesign',
    tabs: [
      { id: 'psd', labelKey: 'exportDialog.tab.psd', ext: '.psd' },
      { id: 'ai', labelKey: 'exportDialog.tab.ai', ext: '.ai' },
      { id: 'pptx', labelKey: 'exportDialog.tab.pptx', ext: '.pptx' },
    ],
  },
  {
    groupKey: 'exportDialog.groupPresent',
    tabs: [
      { id: 'html', labelKey: 'exportDialog.tab.html', ext: '.html' },
      { id: 'video', labelKey: 'exportDialog.tab.video', ext: 'MP4/GIF' },
      { id: 'batch', labelKey: 'exportDialog.tab.batch' },
    ],
  },
];

function loadTab(): ExportTabId {
  try {
    const saved = localStorage.getItem(TAB_STORAGE_KEY) as ExportTabId | null;
    if (saved && VALID_TABS.has(saved)) return saved;
  } catch {
    // 隐私模式
  }
  return 'pdf';
}

function saveTab(tab: ExportTabId): void {
  try {
    localStorage.setItem(TAB_STORAGE_KEY, tab);
  } catch {
    // 隐私模式
  }
}

/**
 * 统一的导出窗口：左侧按格式分组的选项卡，右侧对应格式的选项与导出按钮。
 * 标题栏导出按钮、文件菜单「导出…」和 ⇧⌘E 全部进入这里。
 */
export function ExportDialog(props: { initialTab?: ExportTabId; onClose: () => void }): ReactNode {
  const editor = useEditor();
  const { t } = useTranslation();
  const { onClose } = props;
  const summary = useMemo(() => exportDocumentSummary(editor), [editor]);
  const [tab, setTab] = useState<ExportTabId>(() => props.initialTab ?? loadTab());

  const selectTab = (next: ExportTabId): void => {
    setTab(next);
    saveTab(next);
  };

  return (
    <div
      className="dialog-backdrop"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="dialog export-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t('exportDialog.title')}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === 'Escape') onClose();
        }}
      >
        <div className="export-dialog-head">
          <h2 className="dialog-title">{t('exportDialog.title')}</h2>
          <button
            type="button"
            className="icon-btn export-dialog-close"
            title={t('exportDialog.close')}
            aria-label={t('exportDialog.close')}
            onClick={onClose}
          >
            <X size={15} />
          </button>
        </div>

        <div className="export-dialog-main">
          <nav className="export-tabs" role="tablist" aria-label={t('exportDialog.formats')}>
            {TAB_GROUPS.map((group) => (
              <div className="export-tab-group" key={group.groupKey}>
                <div className="export-tab-group-label">{t(group.groupKey)}</div>
                {group.tabs.map((item) => {
                  const active = tab === item.id;
                  const badge = item.id === 'batch' && summary.batchJobs > 0 ? String(summary.batchJobs) : item.ext;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      className={`export-tab${active ? ' is-active' : ''}`}
                      onClick={() => selectTab(item.id)}
                    >
                      <span className="export-tab-lead">
                        <ExportTabIcon tab={item.id} />
                        <span className="export-tab-name">{t(item.labelKey)}</span>
                      </span>
                      {badge && <span className="export-tab-meta">{badge}</span>}
                    </button>
                  );
                })}
              </div>
            ))}
          </nav>

          <div className="export-panel-wrap" role="tabpanel">
            {tab === 'pdf' && <ExportPdfTab onClose={onClose} />}
            {tab === 'png' && <ExportPngTab onClose={onClose} />}
            {tab === 'jpeg' && <ExportJpegTab onClose={onClose} />}
            {tab === 'svg' && <ExportSvgTab onClose={onClose} />}
            {tab === 'psd' && <ExportPsdTab onClose={onClose} />}
            {tab === 'ai' && <ExportSimpleFormatTab format="ai" count={summary.artboards} onClose={onClose} />}
            {tab === 'pptx' && <ExportSimpleFormatTab format="pptx" count={summary.artboards} onClose={onClose} />}
            {tab === 'html' && <ExportHtmlTab slides={summary.slides} onClose={onClose} />}
            {tab === 'video' && <ExportVideoTab onClose={onClose} />}
            {tab === 'batch' && (
              <ExportBatchTab nodes={summary.batchNodes} jobs={summary.batchJobs} onClose={onClose} />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

// ───────────── PNG / JPEG 选项卡 ─────────────

type ExactImageEstimate =
  | { key: string; status: 'pending' | 'error' }
  | { key: string; status: 'ready'; width: number; height: number; bytes: number };

function useImageTarget(): { ids: readonly string[]; hasTarget: boolean; label: string } {
  const editor = useEditor();
  const { t } = useTranslation();
  return useMemo(() => {
    const ids = imageExportIds(editor);
    if (ids.length === 0) return { ids, hasTarget: false, label: t('jpegExport.nothing') };
    if (ids.length > 1) return { ids, hasTarget: true, label: t('jpegExport.selection', { count: ids.length }) };
    const first = editor.store.get(ids[0]!);
    return { ids, hasTarget: true, label: first ? displayName(first, t) : t('jpegExport.nothing') };
  }, [editor, t]);
}

/**
 * PNG / JPEG 瞬时尺寸与体积估算 + 按需点击精确测算：
 * 平时纯元数据零渲染，切 1x–4x 和拖 JPEG 质量滑块完全不卡顿。
 */
function useImageEstimate(
  ids: readonly string[],
  format: 'png' | 'jpeg',
  scale: number,
  quality: number,
): {
  quick: ReturnType<typeof quickEstimateImage>;
  exact: ExactImageEstimate | null;
  measure: () => Promise<void>;
} {
  const editor = useEditor();
  const [exact, setExact] = useState<ExactImageEstimate | null>(null);
  const seqRef = useRef(0);
  useEffect(
    () => () => {
      seqRef.current++;
    },
    [],
  );

  const key = `${ids.join(',')}|${format}|${scale}|${format === 'jpeg' ? quality : ''}`;
  const quick = useMemo(
    () => quickEstimateImage(editor, ids, format, scale, quality),
    [editor, ids, format, scale, quality],
  );
  const activeExact = exact && exact.key === key ? exact : null;

  const measure = async (): Promise<void> => {
    if (!quick || 'overflow' in quick) return;
    const seq = ++seqRef.current;
    setExact({ key, status: 'pending' });
    await nextPaint();
    if (seqRef.current !== seq) return;
    try {
      const result = await estimateImageExport(editor, format, scale, quality);
      if (seqRef.current !== seq) return;
      if (!result) setExact({ key, status: 'error' });
      else setExact({ key, status: 'ready', ...result });
    } catch {
      if (seqRef.current === seq) setExact({ key, status: 'error' });
    }
  };

  return { quick, exact: activeExact, measure };
}

function loadPngScale(): number {
  try {
    const saved = JSON.parse(localStorage.getItem(PNG_STORAGE_KEY) ?? 'null') as { scale?: number } | null;
    if (PNG_SCALES.includes(saved?.scale as 1)) return saved!.scale!;
  } catch {
    // 隐私模式
  }
  return 1;
}

function ExportPngTab(props: { onClose: () => void }): ReactNode {
  const editor = useEditor();
  const { t } = useTranslation();
  const { onClose } = props;
  const [scale, setScale] = useState<number>(loadPngScale);
  const target = useImageTarget();
  const { quick, exact, measure } = useImageEstimate(target.ids, 'png', scale, DEFAULT_JPEG_QUALITY);
  const overflow = Boolean(quick && 'overflow' in quick);
  const canExport = target.hasTarget && !overflow;

  const footerText = (): string => {
    if (!target.hasTarget) return t('exportDialog.nothingToExport');
    if (overflow) return t('exportDialog.sizeOverflow');
    if (exact?.status === 'pending') return t('export.measuring');
    if (exact?.status === 'ready') return `${exact.width} × ${exact.height} · ${formatBytes(exact.bytes)}`;
    if (quick && !('overflow' in quick)) {
      return `${quick.width} × ${quick.height} · ${t('exportDialog.approxSize', { size: formatBytes(quick.bytes) })}`;
    }
    return '';
  };

  return (
    <form
      className="export-pane"
      onSubmit={(event) => {
        event.preventDefault();
        if (!canExport) return;
        try {
          localStorage.setItem(PNG_STORAGE_KEY, JSON.stringify({ scale }));
        } catch {
          // 隐私模式
        }
        onClose();
        void exportImage(editor, 'png', scale);
      }}
    >
      <div className="export-pane-body pdf-dialog-body">
        <section className="pdf-section">
          <h3 className="pdf-section-title">{t('exportDialog.targetSection')}</h3>
          <p className="dialog-hint pdf-inline-hint">
            {target.hasTarget ? t('jpegExport.target', { name: target.label }) : target.label}
          </p>
          <p className="dialog-hint pdf-inline-hint">{t('exportDialog.pngHint')}</p>
        </section>

        <section className="pdf-section">
          <h3 className="pdf-section-title">{t('export.scale')}</h3>
          <div className="pdf-row">
            <span className="pdf-label">{t('export.scale')}</span>
            <div className="segmented segmented-small" role="radiogroup" aria-label={t('export.scale')}>
              {PNG_SCALES.map((item) => (
                <button
                  key={item}
                  type="button"
                  role="radio"
                  aria-checked={scale === item}
                  className={scale === item ? 'is-active' : ''}
                  onClick={() => setScale(item)}
                >
                  {item}x
                </button>
              ))}
            </div>
          </div>
        </section>
      </div>

      <div className="export-pane-foot">
        <div className="export-estimate-wrap">
          <span className="pdf-estimate" aria-live="polite">
            {footerText()}
          </span>
          {canExport && exact?.status !== 'ready' && (
            <button
              type="button"
              className="export-measure-btn"
              disabled={exact?.status === 'pending'}
              onClick={() => void measure()}
            >
              {t('exportDialog.measureExact')}
            </button>
          )}
        </div>
        <div className="dialog-actions">
          <button type="button" className="text-btn" onClick={onClose}>
            {t('exportDialog.cancel')}
          </button>
          <button type="submit" className="text-btn is-primary" disabled={!canExport}>
            {t('exportDialog.exportPng')}
          </button>
        </div>
      </div>
    </form>
  );
}

interface JpegChoice {
  scale: number;
  quality: number;
}

function loadJpeg(): JpegChoice {
  try {
    const saved = JSON.parse(localStorage.getItem(JPEG_STORAGE_KEY) ?? 'null') as Partial<JpegChoice> | null;
    const quality = saved?.quality;
    return {
      scale: JPEG_SCALES.includes(saved?.scale as 1) ? saved!.scale! : 1,
      quality:
        typeof quality === 'number' && Number.isInteger(quality) && quality >= 1 && quality <= 100
          ? quality
          : DEFAULT_JPEG_QUALITY,
    };
  } catch {
    return { scale: 1, quality: DEFAULT_JPEG_QUALITY };
  }
}

function ExportJpegTab(props: { onClose: () => void }): ReactNode {
  const editor = useEditor();
  const { t } = useTranslation();
  const { onClose } = props;
  const [choice, setChoice] = useState<JpegChoice>(loadJpeg);
  const [draft, setDraft] = useState(String(choice.quality));
  const target = useImageTarget();
  const { quick, exact, measure } = useImageEstimate(target.ids, 'jpeg', choice.scale, choice.quality);
  const overflow = Boolean(quick && 'overflow' in quick);
  const canExport = target.hasTarget && !overflow;

  const setQuality = (value: number): void => {
    if (!Number.isFinite(value)) return;
    const quality = Math.min(100, Math.max(1, Math.round(value)));
    setChoice((c) => ({ ...c, quality }));
    setDraft(String(quality));
  };

  const footerText = (): string => {
    if (!target.hasTarget) return t('exportDialog.nothingToExport');
    if (overflow) return t('exportDialog.sizeOverflow');
    if (exact?.status === 'pending') return t('export.measuring');
    if (exact?.status === 'ready') return `${exact.width} × ${exact.height} · ${formatBytes(exact.bytes)}`;
    if (quick && !('overflow' in quick)) {
      return `${quick.width} × ${quick.height} · ${t('exportDialog.approxSize', { size: formatBytes(quick.bytes) })}`;
    }
    return '';
  };

  return (
    <form
      className="export-pane"
      onSubmit={(event) => {
        event.preventDefault();
        if (!canExport) return;
        try {
          localStorage.setItem(JPEG_STORAGE_KEY, JSON.stringify(choice));
        } catch {
          // 隐私模式
        }
        onClose();
        void exportImage(editor, 'jpeg', choice.scale, choice.quality);
      }}
    >
      <div className="export-pane-body pdf-dialog-body">
        <section className="pdf-section">
          <h3 className="pdf-section-title">{t('exportDialog.targetSection')}</h3>
          <p className="dialog-hint pdf-inline-hint">
            {target.hasTarget ? t('jpegExport.target', { name: target.label }) : target.label}
          </p>
        </section>

        <section className="pdf-section">
          <h3 className="pdf-section-title">{t('exportDialog.imageSettings')}</h3>
          <div className="pdf-row">
            <span className="pdf-label">{t('export.scale')}</span>
            <div className="segmented segmented-small" role="radiogroup" aria-label={t('export.scale')}>
              {JPEG_SCALES.map((scale) => (
                <button
                  key={scale}
                  type="button"
                  role="radio"
                  aria-checked={choice.scale === scale}
                  className={choice.scale === scale ? 'is-active' : ''}
                  onClick={() => setChoice((c) => ({ ...c, scale }))}
                >
                  {scale}x
                </button>
              ))}
            </div>
          </div>

          <div className="pdf-row">
            <span className="pdf-label">{t('export.quality')}</span>
            <span className="dialog-quality">
              <input
                type="range"
                className="slider"
                aria-label={t('export.quality')}
                min={1}
                max={100}
                step={1}
                value={choice.quality}
                onChange={(event) => setQuality(event.target.valueAsNumber)}
              />
              <span className="field dialog-number-small">
                <input
                  className="field-input"
                  type="number"
                  min={1}
                  max={100}
                  step={1}
                  value={draft}
                  aria-label={t('export.quality')}
                  onChange={(event) => {
                    setDraft(event.target.value);
                    const value = event.target.valueAsNumber;
                    if (Number.isFinite(value) && value >= 1 && value <= 100) {
                      setChoice((c) => ({ ...c, quality: Math.round(value) }));
                    }
                  }}
                  onBlur={() => setDraft(String(choice.quality))}
                />
              </span>
            </span>
          </div>
          <p className="dialog-hint pdf-inline-hint">{t('jpegExport.qualityHint')}</p>
        </section>
      </div>

      <div className="export-pane-foot">
        <div className="export-estimate-wrap">
          <span className="pdf-estimate" aria-live="polite">
            {footerText()}
          </span>
          {canExport && exact?.status !== 'ready' && (
            <button
              type="button"
              className="export-measure-btn"
              disabled={exact?.status === 'pending'}
              onClick={() => void measure()}
            >
              {t('exportDialog.measureExact')}
            </button>
          )}
        </div>
        <div className="dialog-actions">
          <button type="button" className="text-btn" onClick={onClose}>
            {t('jpegExport.cancel')}
          </button>
          <button type="submit" className="text-btn is-primary" disabled={!canExport}>
            {t('exportDialog.exportJpeg')}
          </button>
        </div>
      </div>
    </form>
  );
}

// ───────────── SVG 选项卡 ─────────────

function loadSvgChoice(): SvgExportChoice {
  const fallback: SvgExportChoice = { scope: 'current', text: 'text' };
  try {
    const saved = JSON.parse(localStorage.getItem(SVG_STORAGE_KEY) ?? 'null') as Partial<SvgExportChoice> | null;
    return {
      scope: saved?.scope === 'all' ? 'all' : fallback.scope,
      text: saved?.text === 'outline' ? 'outline' : fallback.text,
    };
  } catch {
    return fallback;
  }
}

function ExportSvgTab(props: { onClose: () => void }): ReactNode {
  const editor = useEditor();
  const { t } = useTranslation();
  const { onClose } = props;
  const targets = useMemo(() => svgExportTargets(editor), [editor]);
  const [choice, setChoice] = useState<SvgExportChoice>(() => {
    const saved = loadSvgChoice();
    if (targets.selection > 0) return { ...saved, scope: 'selection' };
    if (!targets.current) return { ...saved, scope: 'all' };
    if (targets.all <= 1) return { ...saved, scope: 'current' };
    return saved;
  });
  const set = (patch: Partial<SvgExportChoice>): void => setChoice((c) => ({ ...c, ...patch }));
  const canExport =
    (choice.scope === 'selection' && targets.selection > 0) ||
    (choice.scope === 'current' && !!targets.current) ||
    (choice.scope === 'all' && targets.all > 0);

  return (
    <form
      className="export-pane"
      onSubmit={(event) => {
        event.preventDefault();
        if (!canExport) return;
        try {
          const previous = loadSvgChoice();
          const scope = choice.scope === 'selection' ? previous.scope : choice.scope;
          localStorage.setItem(SVG_STORAGE_KEY, JSON.stringify({ ...choice, scope }));
        } catch {
          // 隐私模式
        }
        onClose();
        void exportSvg(editor, choice);
      }}
    >
      <div className="export-pane-body pdf-dialog-body">
        <section className="pdf-section">
          <h3 className="pdf-section-title">{t('svgExport.scope')}</h3>
          <DialogOption
            name="svg-scope"
            checked={choice.scope === 'selection'}
            onSelect={() => set({ scope: 'selection' })}
            label={
              targets.selection > 0
                ? t('svgExport.selection', { count: targets.selection })
                : t('svgExport.noSelection')
            }
            hint={t('svgExport.selectionHint')}
            disabled={targets.selection === 0}
          />
          <DialogOption
            name="svg-scope"
            checked={choice.scope === 'current'}
            onSelect={() => set({ scope: 'current' })}
            label={targets.current ? t('svgExport.current', { name: targets.current }) : t('svgExport.noCurrent')}
            disabled={!targets.current}
          />
          <DialogOption
            name="svg-scope"
            checked={choice.scope === 'all'}
            onSelect={() => set({ scope: 'all' })}
            label={t('svgExport.all', { count: targets.all })}
            hint={t('svgExport.allHint')}
            disabled={targets.all === 0}
          />
        </section>

        <section className="pdf-section">
          <h3 className="pdf-section-title">{t('svgExport.text')}</h3>
          <DialogOption
            name="svg-text"
            checked={choice.text === 'text'}
            onSelect={() => set({ text: 'text' })}
            label={t('svgExport.asText')}
            hint={t('svgExport.asTextHint')}
          />
          <DialogOption
            name="svg-text"
            checked={choice.text === 'outline'}
            onSelect={() => set({ text: 'outline' })}
            label={t('svgExport.outline')}
            hint={t('svgExport.outlineHint')}
          />
        </section>
      </div>

      <div className="export-pane-foot">
        <span className="pdf-estimate">{!canExport ? t('exportDialog.nothingToExport') : ''}</span>
        <div className="dialog-actions">
          <button type="button" className="text-btn" onClick={onClose}>
            {t('svgExport.cancel')}
          </button>
          <button type="submit" className="text-btn is-primary" disabled={!canExport}>
            {t('exportDialog.exportSvg')}
          </button>
        </div>
      </div>
    </form>
  );
}

// ───────────── PSD 选项卡 ─────────────

function loadPsdChoice(): PsdExportChoice {
  const fallback: PsdExportChoice = { scope: 'current', scale: 1 };
  try {
    const saved = JSON.parse(localStorage.getItem(PSD_STORAGE_KEY) ?? 'null') as Partial<PsdExportChoice> | null;
    return {
      scope: saved?.scope === 'all' ? 'all' : fallback.scope,
      scale: saved?.scale === 2 ? 2 : fallback.scale,
    };
  } catch {
    return fallback;
  }
}

function ExportPsdTab(props: { onClose: () => void }): ReactNode {
  const editor = useEditor();
  const { t } = useTranslation();
  const { onClose } = props;
  const targets = useMemo(() => psdExportTargets(editor), [editor]);
  const [choice, setChoice] = useState<PsdExportChoice>(() => {
    const saved = loadPsdChoice();
    if (!targets.current) return { ...saved, scope: 'all' };
    if (targets.all <= 1) return { ...saved, scope: 'current' };
    return saved;
  });
  const set = (patch: Partial<PsdExportChoice>): void => setChoice((c) => ({ ...c, ...patch }));
  const canExport = (choice.scope === 'current' && !!targets.current) || (choice.scope === 'all' && targets.all > 0);

  return (
    <form
      className="export-pane"
      onSubmit={(event) => {
        event.preventDefault();
        if (!canExport) return;
        try {
          localStorage.setItem(PSD_STORAGE_KEY, JSON.stringify(choice));
        } catch {
          // 隐私模式
        }
        onClose();
        void exportPsd(editor, choice);
      }}
    >
      <div className="export-pane-body pdf-dialog-body">
        <section className="pdf-section">
          <h3 className="pdf-section-title">{t('psdExport.scope')}</h3>
          <DialogOption
            name="psd-scope"
            checked={choice.scope === 'current'}
            onSelect={() => set({ scope: 'current' })}
            label={targets.current ? t('psdExport.current', { name: targets.current }) : t('psdExport.noCurrent')}
            disabled={!targets.current}
          />
          <DialogOption
            name="psd-scope"
            checked={choice.scope === 'all'}
            onSelect={() => set({ scope: 'all' })}
            label={t('psdExport.all', { count: targets.all })}
            hint={t('psdExport.allHint')}
            disabled={targets.all === 0}
          />
        </section>

        <section className="pdf-section">
          <h3 className="pdf-section-title">{t('psdExport.scale')}</h3>
          <DialogOption
            name="psd-scale"
            checked={choice.scale === 1}
            onSelect={() => set({ scale: 1 })}
            label="1x"
            hint={t('psdExport.scale1Hint')}
          />
          <DialogOption
            name="psd-scale"
            checked={choice.scale === 2}
            onSelect={() => set({ scale: 2 })}
            label="2x"
            hint={t('psdExport.scale2Hint')}
          />
        </section>
      </div>

      <div className="export-pane-foot">
        <span className="pdf-estimate">{!canExport ? t('exportDialog.nothingToExport') : ''}</span>
        <div className="dialog-actions">
          <button type="button" className="text-btn" onClick={onClose}>
            {t('psdExport.cancel')}
          </button>
          <button type="submit" className="text-btn is-primary" disabled={!canExport}>
            {t('exportDialog.exportPsd')}
          </button>
        </div>
      </div>
    </form>
  );
}

// ───────────── AI / PPTX 选项卡 ─────────────

function ExportSimpleFormatTab(props: { format: 'ai' | 'pptx'; count: number; onClose: () => void }): ReactNode {
  const editor = useEditor();
  const { t } = useTranslation();
  const { format, count, onClose } = props;
  const canExport = count > 0;

  return (
    <form
      className="export-pane"
      onSubmit={(event) => {
        event.preventDefault();
        if (!canExport) return;
        onClose();
        if (format === 'ai') void exportAi(editor);
        else void exportPptx(editor);
      }}
    >
      <div className="export-pane-body pdf-dialog-body">
        <section className="pdf-section">
          <h3 className="pdf-section-title">{t(`exportDialog.${format}Title`)}</h3>
          <p className="dialog-hint pdf-inline-hint">{t(`exportDialog.${format}Desc`)}</p>
          <p className="dialog-hint pdf-inline-hint">
            {canExport ? t('exportDialog.artboardCount', { count }) : t('file.noArtboards')}
          </p>
        </section>
      </div>

      <div className="export-pane-foot">
        <span className="pdf-estimate">{canExport ? t('pdfExport.pageCountOnly', { count }) : ''}</span>
        <div className="dialog-actions">
          <button type="button" className="text-btn" onClick={onClose}>
            {t('exportDialog.cancel')}
          </button>
          <button type="submit" className="text-btn is-primary" disabled={!canExport}>
            {t(`exportDialog.export${format === 'ai' ? 'Ai' : 'Pptx'}`)}
          </button>
        </div>
      </div>
    </form>
  );
}

// ───────────── HTML 选项卡 ─────────────

function ExportHtmlTab(props: { slides: number; onClose: () => void }): ReactNode {
  const editor = useEditor();
  const { t } = useTranslation();
  const { slides, onClose } = props;
  const canExport = slides > 0;

  return (
    <form
      className="export-pane"
      onSubmit={(event) => {
        event.preventDefault();
        if (!canExport) return;
        onClose();
        void exportHtml(editor);
      }}
    >
      <div className="export-pane-body pdf-dialog-body">
        <section className="pdf-section">
          <h3 className="pdf-section-title">{t('exportDialog.htmlTitle')}</h3>
          <p className="dialog-hint pdf-inline-hint">{t('exportDialog.htmlDesc')}</p>
          <p className="dialog-hint pdf-inline-hint">
            {canExport ? t('exportDialog.slideCount', { count: slides }) : t('present.empty')}
          </p>
        </section>

        <section className="pdf-section">
          <h3 className="pdf-section-title">{t('exportDialog.phoneTitle')}</h3>
          <p className="dialog-hint pdf-inline-hint">{t('exportDialog.phoneDesc')}</p>
          <div>
            <button
              type="button"
              className="text-btn"
              disabled={!canExport}
              onClick={() => {
                onClose();
                void sendToPhone(editor);
              }}
            >
              {t('file.sendToPhone')}
            </button>
          </div>
        </section>
      </div>

      <div className="export-pane-foot">
        <span className="pdf-estimate">{canExport ? t('exportDialog.slideCount', { count: slides }) : ''}</span>
        <div className="dialog-actions">
          <button type="button" className="text-btn" onClick={onClose}>
            {t('exportDialog.cancel')}
          </button>
          <button type="submit" className="text-btn is-primary" disabled={!canExport}>
            {t('exportDialog.exportHtml')}
          </button>
        </div>
      </div>
    </form>
  );
}

// ───────────── 视频 / GIF 选项卡 ─────────────

const videoChoices = (format: VideoFormat): { sizes: number[]; fps: number[] } =>
  format === 'mp4' ? { sizes: MP4_SIZES, fps: MP4_FPS } : { sizes: GIF_SIZES, fps: GIF_FPS };

function normalizeVideo(settings: VideoSettings): VideoSettings {
  const { sizes, fps } = videoChoices(settings.format);
  const seconds = (value: number, fallback: number, max: number): number =>
    Number.isFinite(value) ? Math.min(max, Math.max(0, value)) : fallback;
  return {
    format: settings.format,
    size: sizes.includes(settings.size) ? settings.size : sizes[0]!,
    fps: fps.includes(settings.fps) ? settings.fps : fps[0]!,
    dwell: seconds(settings.dwell, DEFAULT_VIDEO.dwell, 60),
    clickDelay: seconds(settings.clickDelay, DEFAULT_VIDEO.clickDelay, 30),
  };
}

function loadVideo(): VideoSettings {
  let saved: Partial<VideoSettings> | null = null;
  try {
    saved = JSON.parse(localStorage.getItem(VIDEO_STORAGE_KEY) ?? 'null') as Partial<VideoSettings> | null;
  } catch {
    saved = null;
  }
  const format: VideoFormat = saved?.format === 'gif' || !canEncodeVideo() ? 'gif' : 'mp4';
  return normalizeVideo({ ...DEFAULT_VIDEO, ...saved, format });
}

function ExportVideoTab(props: { onClose: () => void }): ReactNode {
  const editor = useEditor();
  const { t } = useTranslation();
  const { onClose } = props;
  const slide = useMemo(() => firstSlideSize(editor), [editor]);
  const [settings, setSettings] = useState<VideoSettings>(loadVideo);
  const set = (patch: Partial<VideoSettings>): void => setSettings((s) => normalizeVideo({ ...s, ...patch }));
  const encoder = canEncodeVideo();
  const { sizes, fps } = videoChoices(settings.format);
  const canExport = slide !== null;

  const sizeLabel = (size: number): string => {
    if (!slide) return String(size);
    const { width, height } = videoSize(slide, settings.format, size);
    return `${width} × ${height}`;
  };

  const secondsField = (key: 'dwell' | 'clickDelay', max: number): ReactNode => (
    <label className="pdf-row">
      <span className="dialog-option-text">
        <span className="pdf-label">{t(`videoExport.${key}`)}</span>
        <span className="dialog-hint">{t(`videoExport.${key}Hint`)}</span>
      </span>
      <span className="field dialog-number">
        <input
          className="field-input"
          type="number"
          min={0}
          max={max}
          step={0.5}
          value={settings[key]}
          onChange={(event) => {
            const value = event.target.valueAsNumber;
            if (Number.isFinite(value)) set({ [key]: value });
          }}
        />
        <span className="field-suffix">{t('videoExport.seconds')}</span>
      </span>
    </label>
  );

  return (
    <form
      className="export-pane"
      onSubmit={(event) => {
        event.preventDefault();
        if (!canExport) return;
        try {
          localStorage.setItem(VIDEO_STORAGE_KEY, JSON.stringify(settings));
        } catch {
          // 隐私模式
        }
        onClose();
        void exportVideo(editor, settings);
      }}
    >
      <div className="export-pane-body pdf-dialog-body">
        <section className="pdf-section">
          <h3 className="pdf-section-title">{t('videoExport.format')}</h3>
          <DialogOption
            name="video-format"
            checked={settings.format === 'mp4'}
            onSelect={() => set({ format: 'mp4' })}
            label={t('videoExport.mp4')}
            hint={encoder ? t('videoExport.mp4Hint') : t('videoExport.noEncoder')}
            disabled={!encoder}
          />
          <DialogOption
            name="video-format"
            checked={settings.format === 'gif'}
            onSelect={() => set({ format: 'gif' })}
            label={t('videoExport.gif')}
            hint={t('videoExport.gifHint')}
          />
        </section>

        <section className="pdf-section">
          <h3 className="pdf-section-title">{t('videoExport.size')}</h3>
          <div className="pdf-row">
            <span className="pdf-label">{t('videoExport.size')}</span>
            <div className="segmented segmented-small" role="radiogroup" aria-label={t('videoExport.size')}>
              {sizes.map((size) => (
                <button
                  key={size}
                  type="button"
                  role="radio"
                  aria-checked={settings.size === size}
                  className={settings.size === size ? 'is-active' : ''}
                  onClick={() => set({ size })}
                >
                  {sizeLabel(size)}
                </button>
              ))}
            </div>
          </div>
          <div className="pdf-row">
            <span className="pdf-label">{t('videoExport.fps')}</span>
            <div className="segmented segmented-small" role="radiogroup" aria-label={t('videoExport.fps')}>
              {fps.map((value) => (
                <button
                  key={value}
                  type="button"
                  role="radio"
                  aria-checked={settings.fps === value}
                  className={settings.fps === value ? 'is-active' : ''}
                  onClick={() => set({ fps: value })}
                >
                  {t('videoExport.fpsValue', { fps: value })}
                </button>
              ))}
            </div>
          </div>
        </section>

        <section className="pdf-section">
          <h3 className="pdf-section-title">{t('videoExport.timing')}</h3>
          {secondsField('dwell', 60)}
          {secondsField('clickDelay', 30)}
        </section>
      </div>

      <div className="export-pane-foot">
        <span className="pdf-estimate">{!canExport ? t('present.empty') : sizeLabel(settings.size)}</span>
        <div className="dialog-actions">
          <button type="button" className="text-btn" onClick={onClose}>
            {t('videoExport.cancel')}
          </button>
          <button type="submit" className="text-btn is-primary" disabled={!canExport}>
            {t('exportDialog.exportVideo')}
          </button>
        </div>
      </div>
    </form>
  );
}

// ───────────── 批量导出（按属性面板的导出设置） ─────────────

function ExportBatchTab(props: { nodes: number; jobs: number; onClose: () => void }): ReactNode {
  const editor = useEditor();
  const { t } = useTranslation();
  const { nodes, jobs, onClose } = props;
  const [toFolder, setToFolder] = useState(exportsToFolder);
  const canExport = jobs > 0;

  return (
    <form
      className="export-pane"
      onSubmit={(event) => {
        event.preventDefault();
        if (!canExport) return;
        onClose();
        void exportBySettings(editor);
      }}
    >
      <div className="export-pane-body pdf-dialog-body">
        <section className="pdf-section">
          <h3 className="pdf-section-title">{t('exportDialog.batchTitle')}</h3>
          <p className="dialog-hint pdf-inline-hint">{t('exportDialog.batchDesc')}</p>
          <p className="dialog-hint pdf-inline-hint">
            {canExport ? t('exportDialog.batchSummary', { nodes, count: jobs }) : t('export.none')}
          </p>
          {canExport && supportsFolderExport() && (
            <label className="check-row pdf-check" title={t('export.toFolderHint')}>
              <input
                type="checkbox"
                checked={toFolder}
                onChange={(event) => {
                  setExportsToFolder(event.target.checked);
                  setToFolder(event.target.checked);
                }}
              />
              <span>{t('export.toFolder')}</span>
            </label>
          )}
        </section>
      </div>

      <div className="export-pane-foot">
        <span className="pdf-estimate">{canExport ? t('exportDialog.batchCount', { count: jobs }) : ''}</span>
        <div className="dialog-actions">
          <button type="button" className="text-btn" onClick={onClose}>
            {t('exportDialog.cancel')}
          </button>
          <button type="submit" className="text-btn is-primary" disabled={!canExport}>
            {t('export.all')}
          </button>
        </div>
      </div>
    </form>
  );
}
