import { ChevronRight } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { PdfOutputIntent } from '@shiba/renderer/pdf';
import { useEditor } from '../editor/context';
import { quickEstimatePdf } from '../export-estimate';
import { formatBytes } from '../export-helpers';
import { estimatePdfBytes, exportPdf, pdfExportTargets, pickPdfIccProfile, resolvePdfPages } from '../files';
import {
  DEFAULT_PDF_CHOICE,
  PDF_DPI_OPTIONS,
  PDF_PAPER_SPECS,
  PDF_RASTER_SCALES,
  applyPdfPreset,
  fromPoints,
  matchPdfPreset,
  normalizePdfChoice,
  parsePageRange,
  toPoints,
  type PdfCompression,
  type PdfExportChoice,
  type PdfFitMode,
  type PdfOrientation,
  type PdfPaperPreset,
  type PdfQuickPreset,
  type PdfScope,
  type PdfStandardChoice,
  type PdfUnit,
} from '../pdf-export';
import { Select, type SelectOption } from '../ui/Select';

/** 上次的导出 PDF 设置记在浏览器里，下次打开沿用 */
const STORAGE_KEY = 'shiba.pdfExport';

/** 让浏览器先完成一次重绘（把“正在计算…”画出来），再执行同步重计算 */
const nextPaint = (): Promise<void> =>
  new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));

const QUICK_PRESETS: readonly PdfQuickPreset[] = ['standard', 'small', 'print', 'archive', 'pdfx'];
const UNITS: readonly PdfUnit[] = ['mm', 'pt', 'in'];
const ORIENTATIONS: readonly PdfOrientation[] = ['auto', 'portrait', 'landscape'];
const FITS: readonly PdfFitMode[] = ['contain', 'cover', 'center'];
const COMPRESSIONS: readonly PdfCompression[] = ['auto', 'jpeg', 'lossless'];

function loadChoice(): PdfExportChoice {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null') as Partial<PdfExportChoice> | null;
    const normalized = normalizePdfChoice(saved);
    const scope: PdfScope = normalized.scope === 'current' ? 'current' : 'all';
    return { ...normalized, scope, pageRange: '' };
  } catch {
    return DEFAULT_PDF_CHOICE;
  }
}

function saveChoice(choice: PdfExportChoice): void {
  try {
    const previous = loadChoice();
    const scope: PdfScope = choice.scope === 'selection' || choice.scope === 'range' ? previous.scope : choice.scope;
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...choice, scope, pageRange: '' }));
  } catch {
    // 隐私模式下存不了，下次用默认值
  }
}

type ExactEstimate =
  { key: string; status: 'pending' | 'error' } | { key: string; status: 'ready'; pages: number; bytes: number };

/** 统一导出窗口内的 PDF 选项卡面板 */
export function ExportPdfTab(props: { onClose: () => void }): ReactNode {
  const editor = useEditor();
  const { t } = useTranslation();
  const { onClose } = props;
  const targets = useMemo(() => pdfExportTargets(editor), [editor]);
  const submitRef = useRef<HTMLButtonElement>(null);

  const [choice, setChoice] = useState<PdfExportChoice>(() => {
    const saved = loadChoice();
    if (targets.all === 0 && targets.selection > 0) return { ...saved, scope: 'selection' };
    if (saved.scope === 'current' && !targets.current) return { ...saved, scope: 'all' };
    return saved;
  });
  const [qualityDraft, setQualityDraft] = useState(String(choice.jpegQuality));
  const [customIntent, setCustomIntent] = useState<{ intent: PdfOutputIntent; fileName: string } | null>(null);
  const [iccError, setIccError] = useState<string | null>(null);
  const [exact, setExact] = useState<ExactEstimate | null>(null);
  const exactSeq = useRef(0);
  const [paperExpanded, setPaperExpanded] = useState(() => choice.paper !== 'artboard');

  useEffect(
    () => () => {
      exactSeq.current++;
    },
    [],
  );

  const set = (patch: Partial<PdfExportChoice>): void => {
    setChoice((prev) => {
      const next = { ...prev, ...patch };
      if (patch.jpegQuality !== undefined) setQualityDraft(String(next.jpegQuality));
      return next;
    });
  };

  const activePreset = useMemo(() => matchPdfPreset(choice), [choice]);

  const rangeCheck = useMemo(() => {
    if (choice.scope !== 'range') return null;
    return parsePageRange(choice.pageRange, targets.all);
  }, [choice.scope, choice.pageRange, targets.all]);

  const pageCount = useMemo(() => {
    if (choice.scope === 'all') return choice.skipHidden ? targets.playable : targets.all;
    if (choice.scope === 'current') return targets.current ? 1 : 0;
    if (choice.scope === 'selection') return targets.selection;
    return rangeCheck?.ok ? rangeCheck.indices.length : 0;
  }, [choice.scope, choice.skipHidden, targets, rangeCheck]);

  const canExport = pageCount > 0;
  const isStandardPdf = choice.standard === 'standard';

  const activeIntent = choice.standard === 'pdfx-4' ? customIntent?.intent : undefined;
  const estimateKey = `${JSON.stringify(choice)}|${customIntent?.fileName ?? ''}`;

  // 毫秒级纯元数据即时估算：绝不解码原图或执行完整导出，切换选项和拖动滑块零卡顿
  const quickEstimate = useMemo(() => {
    if (!canExport) return null;
    const pages = resolvePdfPages(editor, choice);
    return quickEstimatePdf(editor, pages, choice, activeIntent);
  }, [editor, choice, activeIntent, canExport]);

  const activeExact = exact && exact.key === estimateKey ? exact : null;

  const runExactMeasure = async (): Promise<void> => {
    if (!canExport) return;
    const seq = ++exactSeq.current;
    const key = estimateKey;
    setExact({ key, status: 'pending' });
    await nextPaint();
    if (exactSeq.current !== seq) return;
    try {
      const result = await estimatePdfBytes(editor, choice, activeIntent);
      if (exactSeq.current !== seq) return;
      if (!result) setExact({ key, status: 'error' });
      else setExact({ key, status: 'ready', pages: result.pages, bytes: result.bytes });
    } catch {
      if (exactSeq.current === seq) setExact({ key, status: 'error' });
    }
  };

  const standardOptions: SelectOption[] = useMemo(
    () => [
      { value: 'standard', label: t('pdfExport.stdStandard'), meta: t('pdfExport.stdStandardMeta') },
      { value: 'pdfa-2b', label: 'PDF/A-2b', meta: t('pdfExport.stdPdfaMeta') },
      { value: 'pdfx-4', label: 'PDF/X-4', meta: t('pdfExport.stdPdfxMeta') },
    ],
    [t],
  );

  const paperOptions: SelectOption[] = useMemo(
    () => [
      { value: 'artboard', label: t('pdfExport.paperArtboard') },
      ...PDF_PAPER_SPECS.map((spec) => ({
        value: spec.id,
        label: t(`pdfExport.paper.${spec.id}`),
        meta: spec.dimLabel,
      })),
      { value: 'custom', label: t('pdfExport.paperCustom') },
    ],
    [t],
  );

  const unitOptions: SelectOption[] = useMemo(() => UNITS.map((u) => ({ value: u, label: u })), []);

  const changeUnit = (nextUnit: PdfUnit): void => {
    if (nextUnit === choice.customUnit) return;
    const wPt = toPoints(choice.customWidth, choice.customUnit);
    const hPt = toPoints(choice.customHeight, choice.customUnit);
    set({
      customUnit: nextUnit,
      customWidth: Math.max(1, fromPoints(wPt, nextUnit)),
      customHeight: Math.max(1, fromPoints(hPt, nextUnit)),
    });
  };

  const setQuality = (value: number): void => {
    if (!Number.isFinite(value)) return;
    const clamped = Math.min(100, Math.max(1, Math.round(value)));
    set({ jpegQuality: clamped });
    setQualityDraft(String(clamped));
  };

  const handlePickIcc = async (): Promise<void> => {
    setIccError(null);
    const result = await pickPdfIccProfile();
    if (result.status === 'ok') {
      setCustomIntent({ intent: result.intent, fileName: result.fileName });
    } else if (result.status === 'invalid') {
      setIccError(t('file.iccInvalid'));
    }
  };

  const handleSubmit = (): void => {
    if (!canExport) return;
    saveChoice(choice);
    onClose();
    // 保存位置的对话框只能在用户刚点过按钮时弹出，所以直接在这一下里开始导出
    void exportPdf(editor, choice, choice.standard === 'pdfx-4' ? customIntent?.intent : undefined);
  };

  const estimateLabel = (): string => {
    if (!canExport) return t('pdfExport.nothingToExport');
    if (activeExact?.status === 'pending') return t('pdfExport.estimating', { count: pageCount });
    if (activeExact?.status === 'ready') {
      return t('pdfExport.exactReady', { count: activeExact.pages, size: formatBytes(activeExact.bytes) });
    }
    if (quickEstimate) {
      return t('pdfExport.estimateReady', { count: quickEstimate.pages, size: formatBytes(quickEstimate.bytes) });
    }
    return t('pdfExport.pageCountOnly', { count: pageCount });
  };

  const paperSummary = useMemo(() => {
    if (choice.paper === 'artboard') return t('pdfExport.paperArtboard');
    if (choice.paper === 'custom') {
      return `${choice.customWidth} × ${choice.customHeight} ${choice.customUnit}`;
    }
    return `${t(`pdfExport.paper.${choice.paper}`)} · ${t(`pdfExport.ori.${choice.orientation}`)}`;
  }, [choice.paper, choice.customWidth, choice.customHeight, choice.customUnit, choice.orientation, t]);

  return (
    <form
      className="export-pane"
      onSubmit={(event) => {
        event.preventDefault();
        handleSubmit();
      }}
    >
      <div className="export-pane-top">
        <div className="pdf-presets" role="group" aria-label={t('pdfExport.presets')}>
          {QUICK_PRESETS.map((preset) => (
            <button
              key={preset}
              type="button"
              className={`text-btn pdf-preset-btn${activePreset === preset ? ' is-active' : ''}`}
              onClick={() => {
                const next = applyPdfPreset(choice, preset);
                setChoice(next);
                setQualityDraft(String(next.jpegQuality));
              }}
            >
              {t(`pdfExport.preset.${preset}`)}
            </button>
          ))}
        </div>
      </div>

      <div className="export-pane-body pdf-dialog-body">
        {/* 范围 */}
        <section className="pdf-section">
          <h3 className="pdf-section-title">{t('pdfExport.scope')}</h3>
          <div className="segmented segmented-small pdf-seg-full" role="radiogroup" aria-label={t('pdfExport.scope')}>
            <button
              type="button"
              role="radio"
              aria-checked={choice.scope === 'all'}
              className={choice.scope === 'all' ? 'is-active' : ''}
              disabled={targets.all === 0}
              onClick={() => set({ scope: 'all' })}
            >
              {t('pdfExport.scopeAll', { count: targets.all })}
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={choice.scope === 'current'}
              className={choice.scope === 'current' ? 'is-active' : ''}
              disabled={!targets.current}
              onClick={() => set({ scope: 'current' })}
            >
              {t('pdfExport.scopeCurrent')}
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={choice.scope === 'selection'}
              className={choice.scope === 'selection' ? 'is-active' : ''}
              disabled={targets.selection === 0}
              onClick={() => set({ scope: 'selection' })}
            >
              {t('pdfExport.scopeSelection', { count: targets.selection })}
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={choice.scope === 'range'}
              className={choice.scope === 'range' ? 'is-active' : ''}
              disabled={targets.all <= 1}
              onClick={() =>
                set({
                  scope: 'range',
                  pageRange: choice.pageRange || `1-${targets.all}`,
                })
              }
            >
              {t('pdfExport.scopeRange')}
            </button>
          </div>

          {choice.scope === 'current' && targets.current && (
            <p className="dialog-hint pdf-inline-hint">{t('pdfExport.currentName', { name: targets.current })}</p>
          )}
          {choice.scope === 'all' && targets.hasHidden && (
            <label className="check-row pdf-check">
              <input
                type="checkbox"
                checked={choice.skipHidden}
                onChange={(event) => set({ skipHidden: event.target.checked })}
              />
              <span>{t('pdfExport.skipHidden')}</span>
            </label>
          )}
          {choice.scope === 'range' && (
            <div className="pdf-range-row">
              <input
                className="field-input pdf-range-input"
                type="text"
                value={choice.pageRange}
                aria-label={t('pdfExport.scopeRange')}
                placeholder={t('pdfExport.rangePlaceholder', { max: targets.all })}
                onChange={(event) => set({ pageRange: event.target.value })}
              />
              {rangeCheck && !rangeCheck.ok && (
                <span className="dialog-error">
                  {t(`pdfExport.rangeError.${rangeCheck.error}`, { max: targets.all })}
                </span>
              )}
            </div>
          )}
        </section>

        {/* 格式与标准 */}
        <section className="pdf-section">
          <h3 className="pdf-section-title">{t('pdfExport.formatSection')}</h3>
          <div className="pdf-row">
            <span className="pdf-label">{t('pdfExport.standard')}</span>
            <Select
              ariaLabel={t('pdfExport.standard')}
              value={choice.standard}
              options={standardOptions}
              onChange={(value) => {
                const standard = value as PdfStandardChoice;
                set({ standard, ...(standard !== 'standard' ? { embedSource: false } : {}) });
                setIccError(null);
              }}
            />
          </div>
          {choice.standard === 'pdfa-2b' && <p className="dialog-hint pdf-inline-hint">{t('pdfExport.pdfaHint')}</p>}
          {choice.standard === 'pdfx-4' && (
            <div className="pdf-icc-box">
              <div className="pdf-row">
                <span className="pdf-label">{t('pdfExport.iccProfile')}</span>
                <div className="pdf-icc-actions">
                  <span className="pdf-icc-name" title={customIntent?.fileName ?? 'sRGB IEC61966-2.1'}>
                    {customIntent ? customIntent.fileName : t('pdfExport.iccDefault')}
                  </span>
                  <button type="button" className="text-btn" onClick={() => void handlePickIcc()}>
                    {t('pdfExport.iccChoose')}
                  </button>
                  {customIntent && (
                    <button
                      type="button"
                      className="text-btn"
                      onClick={() => {
                        setCustomIntent(null);
                        setIccError(null);
                      }}
                    >
                      {t('pdfExport.iccReset')}
                    </button>
                  )}
                </div>
              </div>
              {iccError && <p className="dialog-error">{iccError}</p>}
            </div>
          )}
        </section>

        {/* 印刷与页面 */}
        <section className="pdf-section">
          <h3 className="pdf-section-title">{t('pdfExport.printSection')}</h3>
          <div className="pdf-row">
            <span className="pdf-label">{t('pdfExport.bleed')}</span>
            <div className="pdf-bleed-controls">
              <span className="field dialog-number">
                <input
                  className="field-input"
                  type="number"
                  min={0}
                  max={50}
                  step={0.5}
                  aria-label={t('pdfExport.bleed')}
                  value={choice.bleedMm}
                  onChange={(event) => {
                    const v = event.target.valueAsNumber;
                    if (Number.isFinite(v) && v >= 0 && v <= 50) set({ bleedMm: v });
                  }}
                />
                <span className="field-suffix">mm</span>
              </span>
              <label className="check-row pdf-check-inline">
                <input
                  type="checkbox"
                  checked={choice.cropMarks}
                  onChange={(event) => set({ cropMarks: event.target.checked })}
                />
                <span>{t('pdfExport.cropMarks')}</span>
              </label>
            </div>
          </div>

          <button
            type="button"
            className={`pdf-collapse-btn${paperExpanded ? ' is-open' : ''}`}
            aria-expanded={paperExpanded}
            onClick={() => setPaperExpanded((v) => !v)}
          >
            <ChevronRight size={13} className="pdf-collapse-arrow" aria-hidden="true" />
            <span className="pdf-collapse-title">{t('pdfExport.scaleToPaper')}</span>
            <span className="pdf-collapse-summary">{paperSummary}</span>
          </button>

          {paperExpanded && (
            <div className="pdf-collapse-body">
              <div className="pdf-row">
                <span className="pdf-label">{t('pdfExport.paperSize')}</span>
                <Select
                  ariaLabel={t('pdfExport.paperSize')}
                  value={choice.paper}
                  options={paperOptions}
                  onChange={(value) => set({ paper: value as PdfPaperPreset })}
                />
              </div>

              {choice.paper !== 'artboard' && choice.paper !== 'custom' && (
                <div className="pdf-row">
                  <span className="pdf-label">{t('pdfExport.orientation')}</span>
                  <div className="segmented segmented-small" role="radiogroup" aria-label={t('pdfExport.orientation')}>
                    {ORIENTATIONS.map((ori) => (
                      <button
                        key={ori}
                        type="button"
                        role="radio"
                        aria-checked={choice.orientation === ori}
                        className={choice.orientation === ori ? 'is-active' : ''}
                        onClick={() => set({ orientation: ori })}
                      >
                        {t(`pdfExport.ori.${ori}`)}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {choice.paper === 'custom' && (
                <div className="pdf-row">
                  <span className="pdf-label">{t('pdfExport.customSize')}</span>
                  <div className="pdf-custom-size">
                    <span className="field pdf-num-field">
                      <span className="field-prefix">W</span>
                      <input
                        className="field-input"
                        type="number"
                        min={1}
                        max={50000}
                        step="any"
                        aria-label={t('pdfExport.width')}
                        value={choice.customWidth}
                        onChange={(event) => {
                          const v = event.target.valueAsNumber;
                          if (Number.isFinite(v) && v > 0) set({ customWidth: v });
                        }}
                      />
                    </span>
                    <span className="pdf-times">×</span>
                    <span className="field pdf-num-field">
                      <span className="field-prefix">H</span>
                      <input
                        className="field-input"
                        type="number"
                        min={1}
                        max={50000}
                        step="any"
                        aria-label={t('pdfExport.height')}
                        value={choice.customHeight}
                        onChange={(event) => {
                          const v = event.target.valueAsNumber;
                          if (Number.isFinite(v) && v > 0) set({ customHeight: v });
                        }}
                      />
                    </span>
                    <Select
                      ariaLabel={t('pdfExport.unit')}
                      value={choice.customUnit}
                      options={unitOptions}
                      className="pdf-unit-select"
                      onChange={(value) => changeUnit(value as PdfUnit)}
                    />
                  </div>
                </div>
              )}

              {choice.paper !== 'artboard' && (
                <>
                  <div className="pdf-row">
                    <span className="pdf-label">{t('pdfExport.fitMode')}</span>
                    <div className="segmented segmented-small" role="radiogroup" aria-label={t('pdfExport.fitMode')}>
                      {FITS.map((fit) => (
                        <button
                          key={fit}
                          type="button"
                          role="radio"
                          aria-checked={choice.fit === fit}
                          className={choice.fit === fit ? 'is-active' : ''}
                          onClick={() => set({ fit })}
                        >
                          {t(`pdfExport.fit.${fit}`)}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="pdf-row">
                    <span className="pdf-label">{t('pdfExport.margin')}</span>
                    <span className="field dialog-number">
                      <input
                        className="field-input"
                        type="number"
                        min={0}
                        max={200}
                        step={1}
                        aria-label={t('pdfExport.margin')}
                        value={choice.marginMm}
                        onChange={(event) => {
                          const v = event.target.valueAsNumber;
                          if (Number.isFinite(v) && v >= 0 && v <= 200) set({ marginMm: v });
                        }}
                      />
                      <span className="field-suffix">mm</span>
                    </span>
                  </div>
                </>
              )}
            </div>
          )}
        </section>

        {/* 文件大小与压缩 */}
        <section className="pdf-section">
          <h3 className="pdf-section-title">{t('pdfExport.sizeSection')}</h3>
          <div className="pdf-row">
            <span className="pdf-label">{t('pdfExport.compression')}</span>
            <div className="segmented segmented-small" role="radiogroup" aria-label={t('pdfExport.compression')}>
              {COMPRESSIONS.map((mode) => (
                <button
                  key={mode}
                  type="button"
                  role="radio"
                  aria-checked={choice.compression === mode}
                  className={choice.compression === mode ? 'is-active' : ''}
                  onClick={() => set({ compression: mode })}
                >
                  {t(`pdfExport.comp.${mode}`)}
                </button>
              ))}
            </div>
          </div>

          {choice.compression === 'jpeg' && (
            <div className="pdf-row">
              <span className="pdf-label">{t('pdfExport.jpegQuality')}</span>
              <span className="dialog-quality">
                <input
                  type="range"
                  className="slider"
                  aria-label={t('pdfExport.jpegQuality')}
                  min={1}
                  max={100}
                  step={1}
                  value={choice.jpegQuality}
                  onChange={(event) => setQuality(event.target.valueAsNumber)}
                />
                <span className="field dialog-number-small">
                  <input
                    className="field-input"
                    type="number"
                    min={1}
                    max={100}
                    step={1}
                    aria-label={t('pdfExport.jpegQuality')}
                    value={qualityDraft}
                    onChange={(event) => {
                      setQualityDraft(event.target.value);
                      const v = event.target.valueAsNumber;
                      if (Number.isFinite(v) && v >= 1 && v <= 100) set({ jpegQuality: Math.round(v) });
                    }}
                    onBlur={() => setQualityDraft(String(choice.jpegQuality))}
                  />
                </span>
              </span>
            </div>
          )}

          <div className="pdf-row">
            <span className="pdf-label">{t('pdfExport.maxDpi')}</span>
            <div className="segmented segmented-small" role="radiogroup" aria-label={t('pdfExport.maxDpi')}>
              {PDF_DPI_OPTIONS.map((dpi) => (
                <button
                  key={dpi}
                  type="button"
                  role="radio"
                  aria-checked={choice.maxDpi === dpi}
                  className={choice.maxDpi === dpi ? 'is-active' : ''}
                  onClick={() => set({ maxDpi: dpi })}
                >
                  {dpi === 0 ? t('pdfExport.dpiOriginal') : `${dpi} DPI`}
                </button>
              ))}
            </div>
          </div>

          <div className="pdf-row">
            <span className="pdf-label" title={t('pdfExport.rasterScaleHint')}>
              {t('pdfExport.rasterScale')}
            </span>
            <div className="segmented segmented-small" role="radiogroup" aria-label={t('pdfExport.rasterScale')}>
              {PDF_RASTER_SCALES.map((scale) => (
                <button
                  key={scale}
                  type="button"
                  role="radio"
                  aria-checked={choice.rasterScale === scale}
                  className={choice.rasterScale === scale ? 'is-active' : ''}
                  onClick={() => set({ rasterScale: scale })}
                >
                  {scale}x
                </button>
              ))}
            </div>
          </div>
        </section>

        {/* 文字与附加内容 */}
        <section className="pdf-section">
          <h3 className="pdf-section-title">{t('pdfExport.contentSection')}</h3>
          <div className="pdf-check-grid">
            <label className="check-row pdf-check" title={t('pdfExport.outlineTextHint')}>
              <input
                type="checkbox"
                checked={choice.outlineText}
                onChange={(event) => set({ outlineText: event.target.checked })}
              />
              <span>{t('pdfExport.outlineText')}</span>
            </label>
            <label className="check-row pdf-check">
              <input
                type="checkbox"
                checked={choice.bookmarks}
                onChange={(event) => set({ bookmarks: event.target.checked })}
              />
              <span>{t('pdfExport.bookmarks')}</span>
            </label>
            <label className="check-row pdf-check">
              <input
                type="checkbox"
                checked={choice.links}
                onChange={(event) => set({ links: event.target.checked })}
              />
              <span>{t('pdfExport.links')}</span>
            </label>
            <label className="check-row pdf-check">
              <input
                type="checkbox"
                checked={choice.tagged}
                onChange={(event) => set({ tagged: event.target.checked })}
              />
              <span>{t('pdfExport.tagged')}</span>
            </label>
            <label
              className={`check-row pdf-check pdf-check-wide${!isStandardPdf ? ' is-disabled' : ''}`}
              title={isStandardPdf ? t('pdfExport.embedSourceHint') : t('pdfExport.embedSourceDisabledHint')}
            >
              <input
                type="checkbox"
                checked={isStandardPdf && choice.embedSource}
                disabled={!isStandardPdf}
                onChange={(event) => set({ embedSource: event.target.checked })}
              />
              <span>{t('pdfExport.embedSource')}</span>
            </label>
          </div>
          {choice.outlineText && <p className="dialog-hint pdf-inline-hint">{t('pdfExport.outlineTextHint')}</p>}
        </section>
      </div>

      <div className="export-pane-foot">
        <div className="export-estimate-wrap">
          <span className="pdf-estimate" aria-live="polite">
            {estimateLabel()}
          </span>
          {canExport && activeExact?.status !== 'ready' && (
            <button
              type="button"
              className="export-measure-btn"
              disabled={activeExact?.status === 'pending'}
              onClick={() => void runExactMeasure()}
            >
              {t('exportDialog.measureExact')}
            </button>
          )}
        </div>
        <div className="dialog-actions">
          <button type="button" className="text-btn" onClick={onClose}>
            {t('pdfExport.cancel')}
          </button>
          <button type="submit" className="text-btn is-primary" disabled={!canExport} ref={submitRef}>
            {t('pdfExport.export')}
          </button>
        </div>
      </div>
    </form>
  );
}
