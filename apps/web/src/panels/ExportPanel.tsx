import { Download, Minus, Plus } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { DEFAULT_JPEG_QUALITY, EXPORT_FORMATS, EXPORT_SCALES, type ExportSetting, type SceneNode } from '@shiba/core';
import type { Editor } from '@shiba/editor';
import { useEditorState } from '../editor/context';
import { exportBySettings, exportPreview, exportsToFolder, setExportsToFolder, supportsFolderExport } from '../files';
import { formatBytes } from '../export-helpers';
import { bitmapToPng } from '../templates/preview';
import { IconButton, NumberField } from '../ui/controls';
import type { PanelProps } from './registry';

/** 预览的缩略图最大多大（CSS 像素的两倍，高分屏上也清楚） */
const PREVIEW_SIZE = 240;
/** 改了以后等这么久再算预览：拖滑块、连续改的时候不用每一下都导出一遍 */
const PREVIEW_DELAY = 400;

type PreviewSize = { bytes: number; width?: number; height?: number } | null | 'pending';

/**
 * 导出的预览：对象的缩略图，每条设置导出来多大（像素、文件大小）。真的按这条设置导出一遍量出来的，
 * 文档改了、设置改了以后停一会儿再算
 */
function usePreview(
  editor: Editor,
  node: SceneNode,
  settings: readonly ExportSetting[],
): { thumb: string | null; sizes: PreviewSize[] } {
  const version = useEditorState((s) => s.docVersion);
  const [thumb, setThumb] = useState<string | null>(null);
  const [sizes, setSizes] = useState<PreviewSize[]>([]);
  const key = JSON.stringify(settings);
  useEffect(() => {
    let cancelled = false;
    let url: string | null = null;
    setSizes(settings.map(() => 'pending'));
    const timer = setTimeout(() => {
      void (async () => {
        await editor.fontsReady(node.id);
        const bitmap = editor.renderThumbnail(node.id, PREVIEW_SIZE, PREVIEW_SIZE);
        const blob = bitmap ? await bitmapToPng(bitmap) : null;
        if (cancelled) return;
        if (blob) {
          url = URL.createObjectURL(blob);
          setThumb(url);
        }
        const next: PreviewSize[] = [];
        for (const setting of settings) {
          if (cancelled) return;
          try {
            next.push(await exportPreview(editor, node, setting));
          } catch {
            next.push(null);
          }
        }
        if (!cancelled) setSizes(next);
      })();
    }, PREVIEW_DELAY);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      if (url) URL.revokeObjectURL(url);
    };
    // 设置按内容比（key），文档每改一次重算一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, node.id, key, version]);
  return { thumb, sizes };
}

/**
 * 导出设置：一个对象上记几条"导出成什么"（倍率、格式、后缀），存进文档；"导出"按钮马上按这几条导出选中的对象，
 * 文件菜单的"导出全部"导出文档里所有设置了的。几个对象一起选中时显示第一个的，改了统一成这一套。PDF 对画板
 * 按画板的大小开页，对别的对象按它画出来的范围开页
 */
export function ExportPanel({ editor, nodes }: PanelProps): ReactNode {
  const { t } = useTranslation();
  const first = nodes[0];
  if (!first) return null;
  return <ExportFields editor={editor} first={first} />;
}

function ExportFields({ editor, first }: { editor: Editor; first: SceneNode }): ReactNode {
  const { t } = useTranslation();
  const settings = first.exports ?? [];
  const preview = usePreview(editor, first, settings);
  const [toFolder, setToFolder] = useState(exportsToFolder);
  const write = (next: readonly ExportSetting[]): void => {
    editor.updateSelection('export settings', () => ({ exports: next.length > 0 ? next : undefined }));
    editor.store.sealHistory();
  };
  const update = (index: number, patch: Partial<ExportSetting>): void =>
    write(settings.map((s, i) => (i === index ? { ...s, ...patch } : s)));

  return (
    <div className="export-settings">
      {settings.length > 0 && preview.thumb && (
        <div className="export-preview">
          <img src={preview.thumb} alt={t('export.previewAlt')} />
        </div>
      )}
      {settings.map((setting, index) => (
        <div className="export-item" key={index}>
          <div className="export-row">
            <select
              className="select"
              aria-label={t('export.scale')}
              value={setting.scale}
              disabled={setting.format === 'svg' || setting.format === 'pdf'}
              onChange={(event) => update(index, { scale: Number(event.target.value) })}
            >
              {EXPORT_SCALES.map((scale) => (
                <option key={scale} value={scale}>
                  {scale}x
                </option>
              ))}
            </select>
            <input
              className="field-input export-suffix"
              aria-label={t('export.suffix')}
              title={t('export.suffixHint')}
              placeholder={t('export.suffix')}
              defaultValue={setting.suffix ?? ''}
              key={`${index}-${setting.suffix ?? ''}`}
              onBlur={(event) => {
                const text = event.target.value;
                const { suffix: _old, ...rest } = setting;
                write(settings.map((s, i) => (i === index ? (text ? { ...setting, suffix: text } : rest) : s)));
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') event.currentTarget.blur();
              }}
            />
            <select
              className="select"
              aria-label={t('export.format')}
              value={setting.format}
              onChange={(event) => {
                const format = event.target.value as ExportSetting['format'];
                // 质量只对 JPEG 有用，换成别的格式时去掉
                const { quality: _quality, ...rest } = setting;
                write(settings.map((s, i) => (i === index ? { ...(format === 'jpeg' ? setting : rest), format } : s)));
              }}
            >
              {EXPORT_FORMATS.map((format) => (
                <option key={format} value={format}>
                  {format.toUpperCase()}
                </option>
              ))}
            </select>
            <IconButton title={t('prop.remove')} onClick={() => write(settings.filter((_, i) => i !== index))}>
              <Minus size={14} />
            </IconButton>
          </div>
          <p className="export-size" aria-live="polite">
            {(() => {
              const size = preview.sizes[index];
              if (size === 'pending' || size === undefined) return t('export.measuring');
              if (size === null) return t('export.sizeUnknown');
              const pixels = size.width && size.height ? `${size.width} × ${size.height} · ` : '';
              return `${pixels}${formatBytes(size.bytes)}`;
            })()}
          </p>
          {setting.format === 'jpeg' && (
            <div className="export-quality" title={t('export.qualityHint')}>
              <NumberField
                label={t('export.quality')}
                value={setting.quality ?? DEFAULT_JPEG_QUALITY}
                min={1}
                max={100}
                onCommit={(value) => update(index, { quality: Math.round(value) })}
              />
            </div>
          )}
        </div>
      ))}
      <div className="export-actions">
        <button
          type="button"
          className="effect-add"
          onClick={() => {
            // 再加一条时倍率往上加一档（1x → 2x → 3x），和设计软件一样
            const last = settings.at(-1);
            const scale = !last ? 1 : last.scale < 1 ? 1 : Math.min(4, Math.floor(last.scale) + 1);
            write([...settings, { scale, format: last?.format ?? 'png' }]);
          }}
        >
          <Plus size={14} />
          {t('export.add')}
        </button>
        {settings.length > 0 && (
          <button type="button" className="text-btn" onClick={() => void exportBySettings(editor, editor.selection)}>
            <Download size={14} />
            {t('export.run')}
          </button>
        )}
      </div>
      {settings.length > 0 && supportsFolderExport() && (
        <label className="check-row export-folder" title={t('export.toFolderHint')}>
          <input
            type="checkbox"
            checked={toFolder}
            onChange={(event) => {
              setExportsToFolder(event.target.checked);
              setToFolder(event.target.checked);
            }}
          />
          {t('export.toFolder')}
        </label>
      )}
    </div>
  );
}
