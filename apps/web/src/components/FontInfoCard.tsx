import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import type { FontDetails, LocalizedName } from '@shiba/io';
import type { FontOrigin } from '@shiba/renderer';
import { useEditor } from '../editor/context';
import { fontSourcesOf } from '../font-sources';
import { displayFontNames } from '../font-names';
import { cssPreviewFont, formatWeightLabel } from '../font-ui';

/** 停在一行上这么久才显示（扫过列表时不闪） */
const SHOW_DELAY = 450;
const WIDTH = 280;
const MARGIN = 8;

interface Target {
  name: string;
  origin: FontOrigin | 'missing';
  rect: DOMRect;
}

/**
 * 字体列表里悬停一行时旁边弹出的信息卡：名字的几种写法、用这个字体写的样例、来源、有哪些字重、可变字体的粗细范围，
 * 以及字体文件里写的版本、厂商、设计师、版权（本机字体和文档里带的字体，读文件，见 FontSources.details）。
 * 字体菜单（FontPicker 的 FontList）和"字体"选项卡的列表都用它：行上 onMouseEnter 调 show，离开调 hide
 */
export function useFontInfoCard(): {
  show: (name: string, origin: FontOrigin | 'missing', element: HTMLElement) => void;
  hide: () => void;
  card: ReactNode;
} {
  const [target, setTarget] = useState<Target | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clear = (): void => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  };

  const show = useCallback((name: string, origin: FontOrigin | 'missing', element: HTMLElement): void => {
    clear();
    timer.current = setTimeout(() => {
      timer.current = null;
      if (element.isConnected) setTarget({ name, origin, rect: element.getBoundingClientRect() });
    }, SHOW_DELAY);
  }, []);

  const hide = useCallback((): void => {
    clear();
    setTarget(null);
  }, []);

  useEffect(() => clear, []);

  return { show, hide, card: target ? createPortal(<FontInfoCard target={target} />, document.body) : null };
}

function FontInfoCard({ target }: { target: Target }): ReactNode {
  const editor = useEditor();
  const { t, i18n } = useTranslation();
  const zhUi = i18n.language.startsWith('zh');
  const ref = useRef<HTMLDivElement>(null);
  const [details, setDetails] = useState<FontDetails | null | 'loading'>('loading');
  const [height, setHeight] = useState(0);
  const { name, origin, rect } = target;

  useEffect(() => {
    let alive = true;
    const sources = fontSourcesOf(editor);
    if (!sources || origin === 'missing' || origin === 'bundled') {
      setDetails(null);
      return;
    }
    setDetails('loading');
    void sources.details(name).then((result) => {
      if (alive) setDetails(result);
    });
    return () => {
      alive = false;
    };
  }, [editor, name, origin]);

  // 量出卡片的高度，好让它不超出窗口下沿
  useLayoutEffect(() => {
    setHeight(ref.current?.offsetHeight ?? 0);
  });

  const info = origin === 'missing' ? null : editor.fonts.familyInfos().find((f) => f.name === name);
  const display = displayFontNames(name, editor.fonts.label(name), zhUi, info?.aliases);
  const shown = new Set([display.primary, display.secondary].filter(Boolean).map((n) => n!.toLowerCase()));
  const others = display.aliases.filter((alias) => !shown.has(alias.toLowerCase())).slice(0, 4);
  const range = origin === 'missing' ? null : editor.fonts.weightRangeOf(name);
  const weights = info?.weights ?? [];
  // 有的字体用全角字母写（"Ｃｏｐｙｒｉｇｈｔ"），按 NFKC 换成普通的
  const pick = (value: LocalizedName | undefined): string | null =>
    (value ? (zhUi ? (value.chinese ?? value.english) : (value.english ?? value.chinese)) : null)?.normalize('NFKC') ??
    null;
  const file = details !== 'loading' ? details : null;

  // 列表在窗口右半边时放在左边，不然放右边；上下对着那一行，不出窗口
  const toLeft = rect.left + rect.width / 2 > window.innerWidth / 2;
  const left = toLeft
    ? Math.max(MARGIN, rect.left - WIDTH - MARGIN)
    : Math.min(window.innerWidth - WIDTH - MARGIN, rect.right + MARGIN);
  const top = Math.max(MARGIN, Math.min(rect.top - 8, window.innerHeight - height - MARGIN));

  const rows: [string, string][] = [];
  if (origin === 'missing') {
    rows.push([t('fonts.card.origin'), t('fonts.originMissing')]);
    const substitute = editor.fonts.substituteOf(name, 'latin');
    if (substitute) rows.push([t('fonts.card.shownAs'), editor.fonts.label(substitute)]);
  } else {
    rows.push([t('fonts.card.origin'), t(`fonts.origin.${origin}`)]);
  }
  if (weights.length > 0) {
    const names = weights.map((w) => formatWeightLabel(w, info?.weightStyles?.[w], t, zhUi).shortLabel);
    rows.push([
      t('fonts.card.weights'),
      t('fonts.card.weightList', {
        count: weights.length,
        italic: info?.italic ? t('fonts.card.withItalic') : '',
        names: names.join(t('pdf.separator')),
      }),
    ]);
  }
  if (range) rows.push([t('fonts.card.variable'), t('fonts.card.variableRange', { min: range[0], max: range[1] })]);
  else if (file?.variable) rows.push([t('fonts.card.variable'), t('fonts.card.yes')]);
  if (file?.version) rows.push([t('fonts.card.version'), file.version]);
  const manufacturer = pick(file?.manufacturer);
  if (manufacturer) rows.push([t('fonts.card.manufacturer'), manufacturer]);
  const designer = pick(file?.designer);
  if (designer) rows.push([t('fonts.card.designer'), designer]);
  if (others.length > 0) rows.push([t('fonts.card.otherNames'), others.join(t('pdf.separator'))]);
  const copyright = pick(file?.copyright);

  return (
    <div ref={ref} className="font-card" role="tooltip" style={{ left, top, width: WIDTH }}>
      <div className="font-card-names">
        <div className="font-card-primary">{display.primary}</div>
        {display.secondary && <div className="font-card-secondary">{display.secondary}</div>}
      </div>
      {origin !== 'missing' && (
        <div
          className="font-card-sample"
          style={
            cssPreviewFont(name, display.primary, origin)
              ? { fontFamily: cssPreviewFont(name, display.primary, origin) }
              : undefined
          }
        >
          {t('fonts.card.sample')}
        </div>
      )}
      <dl className="font-card-rows">
        {rows.map(([label, value]) => (
          <div key={label} className="font-card-row">
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      {copyright && <p className="font-card-copyright">{copyright}</p>}
      {details === 'loading' && <p className="font-card-loading">{t('fonts.card.reading')}</p>}
    </div>
  );
}
