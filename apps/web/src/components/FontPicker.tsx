import { AlertTriangle, ChevronDown } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { Editor } from '@shiba/editor';
import type { FontOrigin } from '@shiba/renderer';
import { useEditor } from '../editor/context';
import { addFontFiles, FONT_FILE_ACCEPT, fontSourcesOf, type FontSources } from '../font-sources';
import { i18n } from '../i18n';
import { openOverlay } from '../menus/overlays';
import { toast } from '../ui/toast';

/** 行高（像素）：列表只画看得见的那几行，本机字体可能有上千个 */
const ROW = 28;
const LIST_HEIGHT = 320;
const ORIGINS: readonly FontOrigin[] = ['document', 'bundled', 'local'];

type Row = { kind: 'header'; label: string } | { kind: 'font'; name: string; origin: FontOrigin | 'missing' };

/** 字体清单变了（本机字体读到了、文档里的字体增删了）时重画 */
export function useFontList(editor: Editor): number {
  const subscribe = useCallback(
    (listener: () => void): (() => void) => {
      const sources = fontSourcesOf(editor);
      const offs = [sources?.subscribe(listener), sources?.local.subscribe(listener), editor.fonts.onChange(listener)];
      return () => offs.forEach((off) => off?.());
    },
    [editor],
  );
  return useSyncExternalStore(subscribe, () => editor.fonts.epoch * 100000 + editor.fonts.revision);
}

/**
 * 文字面板的字体选择：按钮上是现在的字体（缺的字体带一个警告的小图标，悬停说用什么代替显示），
 * 点开是一个可以搜索的列表，按"文档里带的、随应用带的、本机的"分组，本机字体的名字用它自己的字体画。
 * 底下是本机字体的状态（浏览器里没允许时一个"使用本机字体"的按钮）、"添加字体文件"和"文档里的字体"
 */
export function FontPicker(props: {
  /** 现在的字体；选中的几段字不一样时是 null */
  value: string | null;
  slot: 'latin' | 'cjk';
  label: string;
  onPick: (name: string) => void;
}): ReactNode {
  const editor = useEditor();
  const { t } = useTranslation();
  useFontList(editor);
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const { value, slot } = props;
  const missing = value !== null && editor.fonts.isMissing(value);
  const substitute = missing ? editor.fonts.substituteOf(value, slot) : null;
  const shown = value === null ? '—' : editor.fonts.label(value);
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className={`select font-picker-trigger${missing ? ' is-missing' : ''}`}
        aria-label={props.label}
        aria-haspopup="listbox"
        aria-expanded={open}
        title={missing ? t('fonts.missingHint', { name: shown, substitute: substitute ?? '' }) : shown}
        onClick={() => setOpen((v) => !v)}
      >
        {missing && <AlertTriangle size={13} className="font-missing-icon" aria-hidden />}
        <span className="font-picker-name">{shown}</span>
        <ChevronDown size={13} aria-hidden />
      </button>
      {open && trigger.current && (
        <FontList
          anchor={trigger.current.getBoundingClientRect()}
          value={value}
          onPick={(name) => {
            setOpen(false);
            props.onPick(name);
          }}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

const ORIGIN_LABELS: Record<FontOrigin | 'missing', string> = {
  document: 'fonts.originDocument',
  bundled: 'fonts.originBundled',
  local: 'fonts.originLocal',
  missing: 'fonts.originMissing',
};

/** 弹出来的字体列表。也给"文档里的字体"对话框的"替换为"用 */
export function FontList(props: {
  anchor: DOMRect;
  value: string | null;
  onPick: (name: string) => void;
  onClose: () => void;
  /** 底下的本机字体状态和按钮；"文档里的字体"对话框自己有，不要 */
  footer?: boolean;
}): ReactNode {
  const editor = useEditor();
  const { t } = useTranslation();
  const epoch = useFontList(editor);
  const sources = fontSourcesOf(editor);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [scroll, setScroll] = useState(0);
  const ref = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const { onClose } = props;

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matches = (name: string): boolean => !q || name.toLowerCase().includes(q);
    const infos = editor.fonts.familyInfos();
    const out: Row[] = [];
    // 现在用的字体我们没有：放在最上面，看得出它缺
    if (props.value !== null && editor.fonts.isMissing(props.value) && matches(props.value)) {
      out.push({ kind: 'header', label: t(ORIGIN_LABELS.missing) });
      out.push({ kind: 'font', name: props.value, origin: 'missing' });
    }
    for (const origin of ORIGINS) {
      const names = infos.filter((f) => f.origin === origin && matches(f.name)).map((f) => f.name);
      if (names.length === 0) continue;
      out.push({ kind: 'header', label: t(ORIGIN_LABELS[origin]) });
      for (const name of names) out.push({ kind: 'font', name, origin });
    }
    return out;
    // epoch：字体清单变了要重新列
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, query, props.value, epoch, t]);
  const fonts = rows.filter((r): r is Extract<Row, { kind: 'font' }> => r.kind === 'font');

  // 打开时滚到现在的字体
  useEffect(() => {
    const index = rows.findIndex((r) => r.kind === 'font' && r.name === props.value);
    if (index > 0 && listRef.current) listRef.current.scrollTop = Math.max(0, index * ROW - LIST_HEIGHT / 2);
    setActive(
      Math.max(
        0,
        fonts.findIndex((r) => r.name === props.value),
      ),
    );
    // 只在打开时
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent): void => {
      if (!ref.current?.contains(event.target as Node)) onClose();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [onClose]);

  const moveActive = (delta: number): void => {
    const next = Math.max(0, Math.min(fonts.length - 1, active + delta));
    setActive(next);
    const index = rows.indexOf(fonts[next]!);
    const list = listRef.current;
    if (!list || index < 0) return;
    if (index * ROW < list.scrollTop) list.scrollTop = index * ROW;
    else if ((index + 1) * ROW > list.scrollTop + LIST_HEIGHT) list.scrollTop = (index + 1) * ROW - LIST_HEIGHT;
  };

  const first = Math.max(0, Math.floor(scroll / ROW) - 4);
  const last = Math.min(rows.length, Math.ceil((scroll + LIST_HEIGHT) / ROW) + 4);
  const width = 280;
  const left = Math.max(8, Math.min(props.anchor.left, window.innerWidth - width - 8));
  const below = props.anchor.bottom + 4;
  // 搜出来的少时列表跟着变矮
  const listHeight = Math.min(LIST_HEIGHT, Math.max(2, rows.length) * ROW);
  const height = listHeight + (props.footer === false ? 50 : 150);
  const top = below + height > window.innerHeight - 8 ? Math.max(8, props.anchor.top - height - 4) : below;

  return (
    <div
      ref={ref}
      className="font-list"
      style={{ left, top, width }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === 'Escape') onClose();
        else if (event.key === 'ArrowDown') {
          event.preventDefault();
          moveActive(1);
        } else if (event.key === 'ArrowUp') {
          event.preventDefault();
          moveActive(-1);
        } else if (event.key === 'Enter' && fonts[active]) {
          event.preventDefault();
          props.onPick(fonts[active].name);
        }
      }}
    >
      <input
        className="field-input font-list-search"
        autoFocus
        placeholder={t('fonts.search')}
        aria-label={t('fonts.search')}
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setActive(0);
          if (listRef.current) listRef.current.scrollTop = 0;
        }}
      />
      <div
        ref={listRef}
        className="font-list-rows"
        role="listbox"
        style={{ height: listHeight }}
        onScroll={(e) => setScroll(e.currentTarget.scrollTop)}
      >
        <div style={{ height: rows.length * ROW, position: 'relative' }}>
          {rows.slice(first, last).map((row, i) => {
            const index = first + i;
            const style = { top: index * ROW, height: ROW };
            if (row.kind === 'header') {
              return (
                <div key={`h${index}`} className="font-list-header" style={style}>
                  {row.label}
                </div>
              );
            }
            const selected = row.name === props.value;
            return (
              <button
                key={`f${row.origin}${row.name}`}
                type="button"
                role="option"
                aria-selected={selected}
                className={`font-list-row${fonts[active] === row ? ' is-active' : ''}${selected ? ' is-selected' : ''}`}
                style={{
                  ...style,
                  // 本机字体的名字用它自己画（浏览器认得装在系统里的字体）；认不出时落到界面的字体
                  ...(row.origin === 'local' ? { fontFamily: `"${row.name.replace(/"/g, '')}", inherit` } : {}),
                }}
                onClick={() => props.onPick(row.name)}
              >
                {row.origin === 'missing' && <AlertTriangle size={13} className="font-missing-icon" aria-hidden />}
                {editor.fonts.label(row.name)}
              </button>
            );
          })}
        </div>
        {fonts.length === 0 && <p className="menu-hint">{t('fonts.noMatch')}</p>}
      </div>
      {props.footer !== false && <FontSourceFooter editor={editor} sources={sources} onDone={onClose} />}
    </div>
  );
}

/** 本机字体的状态（还没允许时一个按钮），加字体文件、打开"文档里的字体" */
export function FontSourceFooter(props: {
  editor: Editor;
  sources: FontSources | null;
  onDone?: () => void;
  /** 在"文档里的字体"对话框里：不要再放打开它自己的按钮 */
  inDialog?: boolean;
}): ReactNode {
  const { t } = useTranslation();
  const { editor, sources } = props;
  const state = sources?.local.state ?? 'unsupported';
  const file = useRef<HTMLInputElement>(null);
  return (
    <div className="font-list-footer">
      {state === 'prompt' ? (
        <button type="button" className="text-btn" onClick={() => void sources?.local.request()}>
          {t('fonts.allowLocal')}
        </button>
      ) : (
        <p className="menu-hint">{t(`fonts.local.${state}`, { count: sources?.local.families.length ?? 0 })}</p>
      )}
      <div className="font-list-actions">
        <button type="button" className="text-btn" onClick={() => file.current?.click()}>
          {t('fonts.addFiles')}
        </button>
        {!props.inDialog && (
          <button
            type="button"
            className="text-btn"
            onClick={() => {
              props.onDone?.();
              openOverlay('fonts');
            }}
          >
            {t('fonts.documentFonts')}
          </button>
        )}
      </div>
      <input
        ref={file}
        type="file"
        hidden
        multiple
        accept={FONT_FILE_ACCEPT}
        onChange={(event) => {
          const files = [...(event.target.files ?? [])];
          event.target.value = '';
          if (files.length > 0) void addFontsWithReport(editor, files);
        }}
      />
    </div>
  );
}

/** 加字体文件，加完说一句加了哪些、哪些读不了 */
export async function addFontsWithReport(editor: Editor, files: readonly File[]): Promise<void> {
  try {
    const result = await addFontFiles(editor, files);
    if (result.families.length > 0) {
      toast(
        i18n.t('fonts.added', { count: result.families.length, names: result.families.join(i18n.t('pdf.separator')) }),
      );
    }
    for (const failure of result.failed) {
      toast(
        i18n.t('fonts.addFailed', { name: failure.file, reason: i18n.t(`fonts.reason.${failure.reason}`) }),
        'error',
      );
    }
  } catch (error) {
    console.error(error);
    toast(i18n.t('fonts.addFailed', { name: files.map((f) => f.name).join(', '), reason: '' }), 'error');
  }
}
