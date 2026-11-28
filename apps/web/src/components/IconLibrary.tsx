import { DynamicIcon, dynamicIconImports, iconNames, type IconName } from 'lucide-react/dynamic';
import { useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { Point } from '@shiba/core';
import type { Editor, IconNode } from '@shiba/editor';
import { useEditor } from '../editor/context';
import {
  ICON_CATEGORIES,
  ICON_SIZES,
  ICON_STROKES,
  iconCategory,
  iconSettings,
  pushRecentIcon,
  recentIcons,
  saveIconSettings,
  searchIcons,
  type IconCategory,
  type IconSettings,
} from '../icons/catalog';
import { ICON_DRAG_TYPE } from './AssetsPanel';

/** 一次最多列出多少个图标（全部有两千多个，搜索后再缩小范围） */
const MAX_SHOWN = 120;

/**
 * 按名字取一个图标的数据，放到画布上（点图标放在中间，拖到画布上放在松手处）。
 * 大小和粗细用图标库里选好的（记在浏览器里），放完记进最近用过
 */
export async function insertIconByName(editor: Editor, name: string, at?: Point): Promise<void> {
  if (!(name in dynamicIconImports)) return;
  const module = (await dynamicIconImports[name as IconName]()) as { __iconData?: { node: IconNode } };
  const node = module.__iconData?.node;
  if (!node) return;
  const { size, stroke } = iconSettings();
  editor.commands.run('icon.insert', { name, node, size, strokeWidth: stroke, ...(at ? { at } : {}) });
  pushRecentIcon(name);
}

/** 每个类别的图标（按名字排），算一次 */
let byCategory: Map<IconCategory, string[]> | null = null;
function categoryIcons(category: IconCategory): string[] {
  if (!byCategory) {
    byCategory = new Map(ICON_CATEGORIES.map((c) => [c, [] as string[]]));
    for (const name of iconNames) byCategory.get(iconCategory(name))!.push(name);
  }
  return byCategory.get(category)!;
}

/**
 * 资源面板里的图标库（lucide，ISC 许可，可以商用）：搜索框（英文名或中文）、类别、放之前的大小和粗细，
 * 没搜索时最上面一行是最近用过的；点一下放到画布中间，拖到画布上放在松手的地方，放上去的是普通的钢笔路径。
 * 格子里的图标按选好的粗细画。图标的数据用到时才加载
 */
export default function IconLibrary(): ReactNode {
  const editor = useEditor();
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<IconCategory | 'all'>('all');
  const [settings, setSettings] = useState<IconSettings>(iconSettings);
  // 放过图标以后刷新一下"最近用过"
  const [recentVersion, setRecentVersion] = useState(0);
  const matches = useMemo(
    () => searchIcons(category === 'all' ? iconNames : categoryIcons(category), query),
    [query, category],
  );
  const recent = useMemo(
    () => recentIcons().filter((name) => name in dynamicIconImports),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [recentVersion],
  );
  const shown = matches.slice(0, MAX_SHOWN);
  const change = (patch: Partial<IconSettings>): void => {
    const next = { ...settings, ...patch };
    setSettings(next);
    saveIconSettings(next);
  };
  const place = (name: string): void => {
    void insertIconByName(editor, name).then(() => setRecentVersion((v) => v + 1));
  };

  const cell = (name: string): ReactNode => (
    <button
      key={name}
      type="button"
      className="icon-cell"
      title={name}
      aria-label={name}
      draggable
      onDragStart={(event) => {
        event.dataTransfer.setData(ICON_DRAG_TYPE, name);
        event.dataTransfer.effectAllowed = 'copy';
      }}
      onDragEnd={() => setRecentVersion((v) => v + 1)}
      onClick={() => place(name)}
    >
      <DynamicIcon name={name as IconName} size={18} strokeWidth={settings.stroke} />
    </button>
  );

  return (
    <div className="icon-library">
      <input
        className="field-input icon-search"
        type="search"
        placeholder={t('icons.search')}
        aria-label={t('icons.search')}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />
      <div className="icon-options">
        <select
          className="select"
          aria-label={t('icons.category')}
          value={category}
          onChange={(event) => setCategory(event.target.value as IconCategory | 'all')}
        >
          <option value="all">{t('icons.all')}</option>
          {ICON_CATEGORIES.map((c) => (
            <option key={c} value={c}>
              {t(`icons.categories.${c}`)}
            </option>
          ))}
        </select>
        <select
          className="select"
          aria-label={t('icons.size')}
          title={t('icons.size')}
          value={settings.size}
          onChange={(event) => change({ size: Number(event.target.value) })}
        >
          {ICON_SIZES.map((size) => (
            <option key={size} value={size}>
              {t('icons.sizeValue', { value: size })}
            </option>
          ))}
        </select>
        <select
          className="select"
          aria-label={t('icons.stroke')}
          title={t('icons.stroke')}
          value={settings.stroke}
          onChange={(event) => change({ stroke: Number(event.target.value) })}
        >
          {ICON_STROKES.map((stroke) => (
            <option key={stroke} value={stroke}>
              {t('icons.strokeValue', { value: stroke })}
            </option>
          ))}
        </select>
      </div>
      {recent.length > 0 && !query && category === 'all' && (
        <>
          <span className="palette-title">{t('icons.recent')}</span>
          <div className="icon-grid">{recent.map(cell)}</div>
          <span className="palette-title">{t('icons.all')}</span>
        </>
      )}
      <div className="icon-grid">{shown.map(cell)}</div>
      {matches.length === 0 && <p className="empty-note">{t('icons.none')}</p>}
      {matches.length > MAX_SHOWN && (
        <p className="panel-hint">{t('icons.more', { shown: MAX_SHOWN, count: matches.length })}</p>
      )}
    </div>
  );
}
