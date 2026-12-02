import {
  AlertTriangle,
  ArrowLeftRight,
  Bold,
  ChevronRight,
  Copy,
  Italic,
  Link2,
  List,
  ListIndentDecrease,
  ListIndentIncrease,
  ListOrdered,
  Strikethrough,
  Subscript,
  Superscript,
  TextAlignCenter,
  TextAlignEnd,
  TextAlignJustify,
  TextAlignStart,
  Type,
  Underline,
  Unlink,
  type LucideIcon,
} from 'lucide-react';
import { useCallback, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  BULLET_CHOICES,
  DEFAULT_BULLETS,
  MAX_BULLET_LENGTH,
  cleanBullet,
  MAX_LINE_HEIGHT,
  MAX_LIST_LEVEL,
  MAX_LIST_START,
  MIN_LINE_HEIGHT,
  fontsInUse,
  hasLiveAppearance,
  listNumbers,
  normalizeLinkUrl,
  paragraphIndexAt,
  paragraphStyles,
  rangeParagraphStyle,
  rangeStyle,
  sameStyleValue,
  CHARACTER_STYLE_KEYS,
  defaultGradient,
  rgba,
  type CharacterStyle,
  type GradientFill,
  type Rect,
  type ListKind,
  type ParagraphOverride,
  type TextAlign,
  type TextNode,
} from '@shiba/core';
import type { Editor, TextToggle } from '@shiba/editor';
import { copyFontName, displayFontNames, useFontList } from '../components/FontPicker';
import { showPanel } from '../dock/store';
import { useEditorState } from '../editor/context';
import { loadRecentFonts, recordRecentFont } from '../font-search';
import { Menu, MenuItem } from '../ui/Menu';
import { IconButton, NumberField } from '../ui/controls';
import { formatShortcut } from '../ui/shortcut';
import { toast } from '../ui/toast';
import { GradientEditor } from './GradientEditor';
import { NumberVarPicker } from './NumberVarPicker';
import { ColorStyleField, TextStyleRow } from './StylePickers';
import type { PanelProps } from './registry';

const ALIGN: { align: TextAlign; icon: LucideIcon; labelKey: string }[] = [
  { align: 'left', icon: TextAlignStart, labelKey: 'text.alignLeft' },
  { align: 'center', icon: TextAlignCenter, labelKey: 'text.alignCenter' },
  { align: 'right', icon: TextAlignEnd, labelKey: 'text.alignRight' },
  { align: 'justify', icon: TextAlignJustify, labelKey: 'text.alignJustify' },
];

/** 快捷键在当前系统上的写法 */
function shortcut(key: string, shift = false): string {
  return formatShortcut(`mod+${shift ? 'shift+' : ''}${key.toLowerCase()}`);
}

const SCRIPTS: { script: 'super' | 'sub'; icon: LucideIcon; labelKey: string }[] = [
  { script: 'super', icon: Superscript, labelKey: 'text.superscript' },
  { script: 'sub', icon: Subscript, labelKey: 'text.subscript' },
];

const TOGGLES: { key: TextToggle; icon: LucideIcon; labelKey: string; shortcut: string }[] = [
  { key: 'bold', icon: Bold, labelKey: 'text.bold', shortcut: shortcut('B') },
  { key: 'italic', icon: Italic, labelKey: 'text.italic', shortcut: shortcut('I') },
  { key: 'underline', icon: Underline, labelKey: 'text.underline', shortcut: shortcut('U') },
  { key: 'strikethrough', icon: Strikethrough, labelKey: 'text.strikethrough', shortcut: shortcut('X', true) },
];

const LISTS: { kind: ListKind; icon: LucideIcon; labelKey: string }[] = [
  { kind: 'bullet', icon: List, labelKey: 'text.bullets' },
  { kind: 'number', icon: ListOrdered, labelKey: 'text.numbering' },
];

const SIZING: TextNode['sizing'][] = ['auto', 'fixed'];
const MIXED = '';

/**
 * 选中的几个文本（没在编辑时）的字符样式：显示第一个的，哪一项在任何一个文本里不一样就算"混合"，
 * 这样字号框显示空白，拖标签、方向键按各自的字号加减
 */
function selectionStyle(texts: readonly TextNode[]): ReturnType<typeof rangeStyle> {
  const [head, ...rest] = texts;
  const result = rangeStyle(head!, 0, head!.text.length);
  for (const node of rest) {
    const other = rangeStyle(node, 0, node.text.length);
    for (const key of CHARACTER_STYLE_KEYS) {
      if (other.mixed.has(key) || !sameStyleValue(key, other.style[key], result.style[key])) result.mixed.add(key);
    }
  }
  return result;
}

/** 文字转轮廓（共享给路径面板等），失败时提示 */
export async function outlineSelectedText(editor: Editor, failed: string): Promise<void> {
  const ids = editor
    .selectedNodes()
    .filter((node) => node.type === 'text' && !node.locked && node.fill)
    .map((node) => node.id);
  try {
    const done = await editor.outlineText(ids);
    if (done.length < ids.length) toast(failed, 'error');
  } catch (error) {
    console.error(error);
    toast(failed, 'error');
  }
}

/**
 * 属性栏里的紧凑文本面板：
 * - 顶部单行当前字体条，可直选/一键复制字体名，并一键切到右侧「字体」选项卡；
 * - 下方用「字符 / 段落 / 排版」三个子选项卡与紧凑分组排版收起长表单。
 */
export function TextPanel({ editor, nodes }: PanelProps): ReactNode {
  const { t, i18n } = useTranslation();
  const editing = useEditorState((s) => s.textEditing);
  const [tab, setTab] = useState<'char' | 'paragraph' | 'layout'>('char');
  const sealHistory = useCallback(() => editor.store.sealHistory(), [editor]);
  // 本机字体读到了、文档里加了字体时重画（字重的选项跟着变）
  useFontList(editor);
  const first = nodes.find((n): n is TextNode => n.type === 'text');
  if (!first) return null;

  const zhUi = i18n.language.startsWith('zh');
  const target = editing?.nodeId === first.id ? editing : null;
  const caret = target !== null && target.start === target.end && first.text.length > 0;
  const { style, mixed } =
    target?.typing && caret
      ? { style: target.typing, mixed: new Set<keyof CharacterStyle>() }
      : target
        ? rangeStyle(first, target.start, target.end)
        : selectionStyle(nodes.filter((n): n is TextNode => n.type === 'text'));
  const paragraph = target
    ? rangeParagraphStyle(first, target.start, target.end)
    : rangeParagraphStyle(first, 0, first.text.length);
  const setParagraphs = (patch: ParagraphOverride): void => {
    editor.commands.run('text.paragraph', { patch, refocus: true });
  };
  const listOn = (kind: ListKind): boolean => paragraph.style.list === kind && !paragraph.mixed.has('list');
  const inList = paragraph.style.list !== null && !paragraph.mixed.has('list');
  const lengthField = (
    key: 'indent' | 'indentRight' | 'firstLine' | 'spaceBefore' | 'spaceAfter',
    labelKey: string | null,
    disabled = false,
  ): ReactNode => (
    <NumberField
      label={labelKey ? t(labelKey) : ''}
      value={paragraph.style[key]}
      mixed={paragraph.mixed.has(key)}
      // 首行缩进可以是负的：悬挂缩进，第一行往左伸出去（不超过左缩进）
      min={key === 'firstLine' ? -10000 : 0}
      max={10000}
      disabled={disabled}
      onCommit={(v) => editor.commands.run('text.paragraph', { patch: { [key]: v } })}
    />
  );

  /** 文字换成渐变（从文字的颜色生成）或者换回纯色（回到原来的颜色） */
  const switchTextFill = (kind: 'solid' | 'gradient'): void => {
    editor.updateSelection('text color', (node) => {
      if (node.type !== 'text') return null;
      if (kind === 'solid') return node.fillGradient ? { fillGradient: undefined } : null;
      if (node.fillGradient) return null;
      const bounds = editor.geometry.localBounds(node);
      return { fillGradient: defaultGradient(node.fill?.color ?? rgba(0, 0, 0), 'linear', bounds.w, bounds.h) };
    });
    sealHistory();
  };
  /** 选中的每个文本按自己的文本框算出新的渐变 */
  const updateTextGradient = (next: (fill: GradientFill, bounds: Rect) => GradientFill, mergeKey?: string): void =>
    editor.updateSelection(
      'text color',
      (node) =>
        node.type === 'text' && node.fillGradient
          ? { fillGradient: next(node.fillGradient, editor.geometry.localBounds(node)) }
          : null,
      mergeKey,
    );

  const setChars = (patch: Partial<CharacterStyle>, options: { mergeKey?: string; refocus?: boolean } = {}): void => {
    editor.commands.run('text.style', { patch, ...options });
  };
  const update = (label: string, patch: (node: TextNode) => Partial<TextNode>): void => {
    editor.updateSelection(label, (node) => (node.type === 'text' ? patch(node) : null));
    editor.store.sealHistory();
  };
  const listKind = inList ? paragraph.style.list : null;
  // 选区第一段实际排到的编号（没设起始编号时是接着数出来的），起始编号框里显示它
  const firstIndex = paragraphIndexAt(first.text, target ? Math.min(target.start, target.end) : 0);
  const shownNumber = listKind === 'number' ? (listNumbers(paragraphStyles(first))[firstIndex] ?? 1) : 1;
  // 自己输入的符号字体里可能没有（会画成方框）：排好以后看列表符号有没有找不到字形的字
  const layout = listKind === 'bullet' && paragraph.style.bullet ? editor.textLayouts.get(first) : null;
  const bulletMissing =
    layout !== null &&
    !layout.pending &&
    (layout.blocks[firstIndex]?.marker?.paragraph.unresolvedCodepoints().length ?? 0) > 0;
  const bullets =
    paragraph.style.bullet && !BULLET_CHOICES.includes(paragraph.style.bullet)
      ? [...BULLET_CHOICES, paragraph.style.bullet]
      : BULLET_CHOICES;

  const active = (key: TextToggle): boolean => {
    if (key === 'bold') return style.fontWeight >= 600 && !mixed.has('fontWeight');
    return style[key] && !mixed.has(key);
  };

  // 当前字体摘要条：单字体直接显示友好名，复合字体时展示主字体并在副标题标出另一槽位
  const fontMixed = mixed.has('fontFamily');
  const primarySlot: 'latin' | 'cjk' = zhUi ? 'cjk' : 'latin';
  const secondarySlot: 'latin' | 'cjk' = primarySlot === 'cjk' ? 'latin' : 'cjk';
  const infos = editor.fonts.familyInfos();
  const infoMap = new Map(infos.map((f) => [f.name, f]));
  const resolveDisp = (raw: string) => {
    const info = infos.find((f) => f.name === raw || f.name === editor.fonts.canonical(raw));
    return displayFontNames(raw, editor.fonts.label(raw), zhUi, info?.aliases);
  };
  const primaryRaw = style.fontFamily[primarySlot];
  const secondaryRaw = style.fontFamily[secondarySlot];
  const primaryMissing = !fontMixed && editor.fonts.isMissing(primaryRaw);
  const primaryDisp = resolveDisp(primaryRaw);
  const secondaryDisp = secondaryRaw !== primaryRaw ? resolveDisp(secondaryRaw) : null;
  const fontSummaryTitle = fontMixed
    ? t('text.mixed')
    : secondaryDisp
      ? `${primaryDisp.primary} / ${secondaryDisp.primary}`
      : primaryDisp.secondary
        ? `${primaryDisp.primary} · ${primaryDisp.secondary}`
        : primaryDisp.primary;

  // 快捷菜单里的文档字体：只列当前文档实际用到或嵌入的字体，按名字去重
  const quickDocNames: string[] = [];
  const pushDocFont = (name: string): void => {
    if (infoMap.has(name) && !quickDocNames.includes(name)) quickDocNames.push(name);
  };
  for (const u of fontsInUse(editor.store)) pushDocFont(editor.fonts.canonical(u.family) ?? u.family);
  for (const info of infos) if (info.origin === 'document') pushDocFont(info.name);

  const applyQuickFont = (name: string, close: () => void): void => {
    close();
    recordRecentFont(name);
    setChars({ fontFamily: { latin: name, cjk: name } }, { refocus: true });
  };

  // 字重：两个字体实际有的粗细合在一起（缺的字体按替代它的字体算），加上常规、粗体和现在的值
  const weights = new Set<number>([400, 700]);
  let weightRange: [number, number] | null = null;
  if (!fontMixed) {
    for (const s of ['latin', 'cjk'] as const) {
      const name = style.fontFamily[s];
      const actual = editor.fonts.isMissing(name) ? editor.fonts.substituteOf(name, s) : name;
      for (const w of actual ? editor.fonts.weightsOf(actual) : []) weights.add(w);
      const range = actual ? editor.fonts.weightRangeOf(actual) : null;
      if (range)
        weightRange = weightRange
          ? [Math.min(weightRange[0], range[0]), Math.max(weightRange[1], range[1])]
          : [range[0], range[1]];
    }
  }
  if (!mixed.has('fontWeight')) weights.add(style.fontWeight);
  const weightLabel = (w: number): string =>
    w % 100 === 0 && w >= 100 && w <= 900 ? `${t(`text.weightName.${w}`)} ${w}` : String(w);

  return (
    <div className="text-panel">
      {hasLiveAppearance(first) && <p className="menu-hint frozen-hint">{t('text.frozenHint')}</p>}

      <div className="text-font-bar">
        <div className="text-font-bar-info" title={fontSummaryTitle}>
          {primaryMissing && <AlertTriangle size={12} className="font-missing-icon" aria-hidden />}
          <span className="text-font-bar-name">{fontMixed ? t('text.mixed') : primaryDisp.primary}</span>
          {!fontMixed && (secondaryDisp?.primary ?? primaryDisp.secondary) && (
            <span className="text-font-bar-sub">{secondaryDisp ? secondaryDisp.primary : primaryDisp.secondary}</span>
          )}
        </div>
        {!fontMixed && (
          <button
            type="button"
            className="font-copy-btn"
            title={t('fonts.copyName')}
            aria-label={t('fonts.copyName')}
            onClick={() => void copyFontName(primaryDisp.primary)}
          >
            <Copy size={12} />
          </button>
        )}
        <Menu
          label={t('text.changeFont')}
          trigger={<Type size={13} />}
          align="right"
          popoverClassName="text-font-quick-menu"
        >
          {(close) => {
            const recentList = loadRecentFonts().filter((n) => infoMap.has(n));
            const renderFontItem = (name: string, prefix: string) => {
              const label = resolveDisp(name).primary;
              const checked = !fontMixed && style.fontFamily[primarySlot] === name;
              return (
                <MenuItem key={`${prefix}:${name}`} checked={checked} onClick={() => applyQuickFont(name, close)}>
                  <span style={{ fontFamily: `"${name.replace(/"/g, '')}", sans-serif` }}>{label}</span>
                </MenuItem>
              );
            };
            return (
              <>
                <div className="text-font-quick-heading">{t('fonts.quickDocument')}</div>
                {quickDocNames.length === 0 ? (
                  <p className="menu-hint">{t('fonts.noDocFonts')}</p>
                ) : (
                  quickDocNames.map((name) => renderFontItem(name, 'doc'))
                )}
                {recentList.length > 0 && (
                  <>
                    <div className="menu-separator" />
                    <div className="text-font-quick-heading">{t('fonts.originRecent')}</div>
                    {recentList.map((name) => renderFontItem(name, 'recent'))}
                  </>
                )}
                <div className="menu-separator" />
                <button
                  type="button"
                  className="menu-item"
                  role="menuitem"
                  onClick={() => {
                    close();
                    showPanel('text');
                  }}
                >
                  <span className="text-font-quick-more">
                    <span>{t('fonts.more')}</span>
                    <ChevronRight size={13} aria-hidden />
                  </span>
                </button>
              </>
            );
          }}
        </Menu>
      </div>

      <div className="text-subtabs" role="tablist" aria-label={t('text.subtabsLabel')}>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'char'}
          className={tab === 'char' ? 'is-active' : undefined}
          onClick={() => setTab('char')}
        >
          {t('text.tabChar')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'paragraph'}
          className={tab === 'paragraph' ? 'is-active' : undefined}
          onClick={() => setTab('paragraph')}
        >
          {t('text.tabParagraph')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'layout'}
          className={tab === 'layout' ? 'is-active' : undefined}
          onClick={() => setTab('layout')}
        >
          <span>{t('text.tabLayout')}</span>
          {(first.vertical || first.onPath) && <span className="text-subtab-dot" aria-hidden />}
        </button>
      </div>

      <div className="text-compact-body">
        {tab === 'char' && (
          <>
            {target && (
              <p className="menu-hint text-scope">
                {t(target.start < target.end ? 'text.scopeSelection' : caret ? 'text.scopeCaret' : 'text.scopeAll')}
              </p>
            )}

            <div className="text-grid-2">
              <div className="text-cell">
                <select
                  className="select"
                  aria-label={t('text.weight')}
                  value={mixed.has('fontWeight') ? MIXED : String(style.fontWeight)}
                  onChange={(e) => {
                    if (e.target.value !== MIXED) setChars({ fontWeight: Number(e.target.value) }, { refocus: true });
                  }}
                >
                  {mixed.has('fontWeight') && <option value={MIXED}>—</option>}
                  {[...weights]
                    .sort((a, b) => a - b)
                    .map((w) => (
                      <option key={w} value={String(w)}>
                        {weightLabel(w)}
                      </option>
                    ))}
                </select>
                {weightRange && (
                  <span
                    className="weight-exact"
                    title={t('text.weightExact', { min: weightRange[0], max: weightRange[1] })}
                  >
                    <NumberField
                      label=""
                      value={style.fontWeight}
                      mixed={mixed.has('fontWeight')}
                      min={weightRange[0]}
                      max={weightRange[1]}
                      onCommit={(value) => setChars({ fontWeight: Math.round(value) }, { refocus: true })}
                    />
                  </span>
                )}
              </div>
              <div className="text-cell">
                <NumberField
                  label={t('text.size')}
                  value={style.fontSize}
                  mixed={mixed.has('fontSize')}
                  min={1}
                  max={2000}
                  onCommit={(v) => setChars({ fontSize: v })}
                  onCommitBy={(next) => editor.commands.run('text.style', { map: { key: 'fontSize', next } })}
                />
                <NumberVarPicker editor={editor} nodes={nodes} target="fontSize" label={t('text.size')} />
              </div>
            </div>

            <div className="text-cell">
              <NumberField
                label={t('text.letterSpacing')}
                value={style.letterSpacing}
                mixed={mixed.has('letterSpacing')}
                min={-100}
                max={500}
                onCommit={(v) => setChars({ letterSpacing: v })}
                onCommitBy={(next) => editor.commands.run('text.style', { map: { key: 'letterSpacing', next } })}
              />
              <NumberVarPicker editor={editor} nodes={nodes} target="letterSpacing" label={t('text.letterSpacing')} />
            </div>

            <div className="text-icon-strip">
              {TOGGLES.map(({ key, icon: Icon, labelKey, shortcut: keys }) => (
                <IconButton
                  key={key}
                  title={`${t(labelKey)} (${keys})`}
                  active={active(key)}
                  onClick={() => editor.commands.run('text.toggle', key)}
                >
                  <Icon size={14} />
                </IconButton>
              ))}
              <span className="row-divider" />
              {SCRIPTS.map(({ script, icon: Icon, labelKey }) => (
                <IconButton
                  key={script}
                  title={t(labelKey)}
                  active={!mixed.has('script') && style.script === script}
                  onClick={() => setChars({ script: style.script === script ? 'normal' : script }, { refocus: true })}
                >
                  <Icon size={14} />
                </IconButton>
              ))}
              {first.vertical && (
                <IconButton
                  title={t('text.tcy')}
                  active={!mixed.has('tcy') && style.tcy === true}
                  onClick={() => setChars({ tcy: !(style.tcy === true && !mixed.has('tcy')) }, { refocus: true })}
                >
                  <ArrowLeftRight size={14} />
                </IconButton>
              )}
            </div>

            <div className="text-color-block">
              {!target && (
                <div className="text-subhead">
                  <span>{t('text.color')}</span>
                  <div className="segmented segmented-small" role="radiogroup" aria-label={t('text.color')}>
                    {(['solid', 'gradient'] as const).map((kind) => (
                      <button
                        key={kind}
                        type="button"
                        role="radio"
                        aria-checked={(first.fillGradient ? 'gradient' : 'solid') === kind}
                        className={(first.fillGradient ? 'gradient' : 'solid') === kind ? 'is-active' : ''}
                        onClick={() => switchTextFill(kind)}
                      >
                        {t(kind === 'solid' ? 'prop.fillSolid' : 'prop.fillGradient')}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {!target && first.fillGradient && (
                <GradientEditor
                  fill={first.fillGradient}
                  bounds={editor.geometry.localBounds(first)}
                  update={updateTextGradient}
                  seal={sealHistory}
                />
              )}

              {(target || !first.fillGradient) && (
                <div className="text-cell">
                  <ColorStyleField
                    editor={editor}
                    target="fill"
                    label={t('text.color')}
                    value={style.color ?? rgba(0, 0, 0)}
                    alpha
                    linked={target ? (mixed.has('colorStyle') ? undefined : style.colorStyle) : first.fill?.colorStyle}
                    onChange={(color) => setChars({ color }, { mergeKey: 'text-color' })}
                    onCommit={sealHistory}
                    apply={target ? (def) => setChars({ color: def.color, colorStyle: def.id }) : undefined}
                    detach={target ? () => setChars({ colorStyle: '' }) : undefined}
                  />
                  {mixed.has('color') && <span className="field-note">{t('text.mixed')}</span>}
                </div>
              )}
            </div>

            <div className="text-link-row">
              <div className="field text-link-field">
                <Link2 size={13} className="text-field-icon" aria-hidden />
                <input
                  className="field-input text-link"
                  aria-label={t('text.link')}
                  title={t('text.linkHint')}
                  placeholder={mixed.has('link') ? t('text.linkMixed') : t('text.linkPlaceholder')}
                  defaultValue={mixed.has('link') ? '' : (style.link ?? '')}
                  key={`${first.id}|${mixed.has('link') ? '*' : (style.link ?? '')}`}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') event.currentTarget.blur();
                  }}
                  onBlur={(event) => {
                    const text = event.target.value.trim();
                    const current = mixed.has('link') ? '' : (style.link ?? '');
                    if (text === current) return;
                    if (!text) {
                      if (current) setChars({ link: undefined });
                      return;
                    }
                    const url = normalizeLinkUrl(text);
                    if (!url) {
                      toast(t('prototype.badUrl'), 'error');
                      event.target.value = current;
                      return;
                    }
                    setChars({ link: url });
                  }}
                />
              </div>
              {(style.link !== undefined || mixed.has('link')) && (
                <IconButton title={t('text.unlink')} onClick={() => setChars({ link: undefined }, { refocus: true })}>
                  <Unlink size={14} />
                </IconButton>
              )}
            </div>

            <TextStyleRow editor={editor} node={first} compact />
          </>
        )}

        {tab === 'paragraph' && (
          <>
            {target && (
              <p className="menu-hint text-scope">
                {t(target.start < target.end ? 'text.paragraphScopeSelection' : 'text.paragraphScopeCaret')}
              </p>
            )}

            <div className="text-grid-2">
              <div className="text-cell">
                <NumberField
                  label={t('text.lineHeight')}
                  value={paragraph.style.lineHeight}
                  mixed={paragraph.mixed.has('lineHeight')}
                  min={MIN_LINE_HEIGHT}
                  max={MAX_LINE_HEIGHT}
                  onCommit={(v) => editor.commands.run('text.paragraph', { patch: { lineHeight: v } })}
                />
                <NumberVarPicker editor={editor} nodes={nodes} target="lineHeight" label={t('text.lineHeight')} />
              </div>
              <div className="text-icon-strip">
                {ALIGN.map(({ align, icon: Icon, labelKey }) => (
                  <IconButton
                    key={align}
                    title={t(labelKey)}
                    active={paragraph.style.align === align && !paragraph.mixed.has('align')}
                    onClick={() => setParagraphs({ align })}
                  >
                    <Icon size={14} />
                  </IconButton>
                ))}
              </div>
            </div>

            <div className="text-inline-row">
              <span className="text-row-label">{t('text.list')}</span>
              <div className="text-icon-strip">
                {LISTS.map(({ kind, icon: Icon, labelKey }) => (
                  <IconButton
                    key={kind}
                    title={t(labelKey)}
                    active={listOn(kind)}
                    onClick={() => editor.commands.run('text.list', kind)}
                  >
                    <Icon size={14} />
                  </IconButton>
                ))}
                <span className="row-divider" />
                <IconButton
                  title={`${t('text.outdent')} (⇧Tab)`}
                  disabled={!inList || paragraph.style.level <= 0}
                  onClick={() => editor.commands.run('text.listLevel', -1)}
                >
                  <ListIndentDecrease size={14} />
                </IconButton>
                <IconButton
                  title={`${t('text.indentMore')} (Tab)`}
                  disabled={!inList || paragraph.style.level >= MAX_LIST_LEVEL}
                  onClick={() => editor.commands.run('text.listLevel', 1)}
                >
                  <ListIndentIncrease size={14} />
                </IconButton>
              </div>
            </div>

            {listKind === 'number' && (
              <div className="text-inline-row">
                <span className="text-row-label">{t('text.listStart')}</span>
                <div className="text-cell">
                  <NumberField
                    label=""
                    value={shownNumber}
                    mixed={paragraph.mixed.has('listStart')}
                    min={1}
                    max={MAX_LIST_START}
                    onCommit={(v) => editor.commands.run('text.paragraph', { patch: { listStart: Math.round(v) } })}
                  />
                  {paragraph.style.listStart !== null && !paragraph.mixed.has('listStart') && (
                    <button
                      type="button"
                      className="text-btn text-chip-btn"
                      title={t('text.listContinueHint')}
                      onClick={() => setParagraphs({ listStart: null })}
                    >
                      {t('text.listContinue')}
                    </button>
                  )}
                </div>
              </div>
            )}

            {listKind === 'bullet' && (
              <div className="text-inline-row">
                <span className="text-row-label">{t('text.bulletChar')}</span>
                <div className="text-cell">
                  <select
                    className="select"
                    aria-label={t('text.bulletChar')}
                    value={paragraph.mixed.has('bullet') ? MIXED : (paragraph.style.bullet ?? 'auto')}
                    onChange={(e) => {
                      const value = e.target.value;
                      if (value) setParagraphs({ bullet: value === 'auto' ? null : value });
                    }}
                  >
                    {paragraph.mixed.has('bullet') && <option value={MIXED}>—</option>}
                    <option value="auto">{t('text.bulletAuto', { bullets: DEFAULT_BULLETS.join(' ') })}</option>
                    {bullets.map((bullet) => (
                      <option key={bullet} value={bullet}>
                        {bullet}
                      </option>
                    ))}
                  </select>
                  <input
                    key={paragraph.style.bullet ?? ''}
                    className="field-input bullet-input"
                    aria-label={t('text.bulletCustom')}
                    title={t('text.bulletCustomHint')}
                    placeholder={t('text.bulletCustom')}
                    maxLength={MAX_BULLET_LENGTH}
                    defaultValue={paragraph.mixed.has('bullet') ? '' : (paragraph.style.bullet ?? '')}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') event.currentTarget.blur();
                    }}
                    onBlur={(event) => {
                      const value = cleanBullet(event.currentTarget.value);
                      if (value !== paragraph.style.bullet) {
                        editor.commands.run('text.paragraph', { patch: { bullet: value } });
                      }
                    }}
                  />
                </div>
              </div>
            )}

            {bulletMissing && (
              <p className="menu-hint">{t('text.bulletMissing', { bullet: paragraph.style.bullet })}</p>
            )}

            {inList && (
              <label className="check-row" title={t('text.listWrapHint')}>
                <input
                  type="checkbox"
                  checked={paragraph.style.listWrap === 'marker'}
                  ref={(el) => {
                    if (el) el.indeterminate = paragraph.mixed.has('listWrap');
                  }}
                  onChange={(event) => setParagraphs({ listWrap: event.target.checked ? 'marker' : 'text' })}
                />
                {t('text.listWrap')}
              </label>
            )}

            <div className="text-inline-row">
              <span className="text-row-label">{t('text.indent')}</span>
              <div className="field-grid">
                {lengthField('indent', 'text.indentLeft')}
                {lengthField('indentRight', 'text.indentRight')}
              </div>
            </div>

            <div className="text-inline-row">
              <span className="text-row-label">{t('text.firstLine')}</span>
              <div className="text-firstline-controls">
                {lengthField('firstLine', null, inList)}
                {!inList && (
                  <>
                    <button
                      type="button"
                      className="text-btn text-chip-btn"
                      title={t('text.firstLineTwo')}
                      onClick={() => setParagraphs({ firstLine: style.fontSize * 2 })}
                    >
                      {t('text.firstLineShort')}
                    </button>
                    <button
                      type="button"
                      className="text-btn text-chip-btn"
                      title={t('text.hangingHint')}
                      onClick={() => setParagraphs({ indent: style.fontSize * 2, firstLine: -style.fontSize * 2 })}
                    >
                      {t('text.hangingShort')}
                    </button>
                  </>
                )}
              </div>
            </div>

            <div className="text-inline-row">
              <span className="text-row-label">{t('text.spacing')}</span>
              <div className="field-grid">
                {lengthField('spaceBefore', 'text.spaceBefore')}
                {lengthField('spaceAfter', 'text.spaceAfter')}
              </div>
            </div>
          </>
        )}

        {tab === 'layout' && (
          <>
            <div className="text-inline-row">
              <span className="text-row-label">{t('text.sizing')}</span>
              <div className="segmented segmented-small" role="radiogroup" aria-label={t('text.sizing')}>
                {SIZING.map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    role="radio"
                    aria-checked={first.sizing === mode}
                    className={first.sizing === mode ? 'is-active' : ''}
                    onClick={() =>
                      update('text sizing', (node) => ({
                        sizing: mode,
                        // 从自动宽度切到固定宽度时，以当前排出来的宽度作为起始宽度，画面不会跳
                        size: mode === 'fixed' ? [editor.textLayouts.get(node).width, 0] : node.size,
                      }))
                    }
                  >
                    {t(mode === 'auto' ? 'text.autoWidth' : 'text.fixedWidth')}
                  </button>
                ))}
              </div>
            </div>

            <div className="text-layout-options">
              <label className="check-row" title={t('text.autoSpaceHint')}>
                <input
                  type="checkbox"
                  checked={nodes.every((n) => n.type !== 'text' || n.autoSpace === true)}
                  onChange={(event) =>
                    update('text auto space', () => ({ autoSpace: event.target.checked ? true : undefined }))
                  }
                />
                {t('text.autoSpace')}
              </label>
              <label className="check-row" title={t('text.squeezeHint')}>
                <input
                  type="checkbox"
                  checked={nodes.every((n) => n.type !== 'text' || n.squeezePunctuation === true)}
                  onChange={(event) =>
                    update('text squeeze', () => ({ squeezePunctuation: event.target.checked ? true : undefined }))
                  }
                />
                {t('text.squeeze')}
              </label>
              <label className="check-row" title={t('text.verticalHint')}>
                <input
                  type="checkbox"
                  checked={nodes.every((n) => n.type !== 'text' || n.vertical === true)}
                  onChange={(event) => editor.commands.run('text.vertical', event.target.checked)}
                />
                {t('text.vertical')}
              </label>
            </div>

            {first.onPath && (
              <div className="text-inline-row">
                <span className="text-row-label">{t('text.onPathRow')}</span>
                <div className="text-cell prop-controls-wrap">
                  <NumberField
                    label={t('text.onPathOffset')}
                    value={first.onPath.offset ?? 0}
                    min={-100000}
                    max={100000}
                    onCommit={(v) =>
                      update('text path offset', (node) =>
                        node.onPath ? { onPath: { ...node.onPath, offset: v === 0 ? undefined : v } } : {},
                      )
                    }
                  />
                  <button
                    type="button"
                    className="text-btn text-chip-btn"
                    title={t('text.flipPathHint')}
                    onClick={() => editor.commands.run('text.flipPath')}
                  >
                    {t('text.flipPath')}
                  </button>
                  <button
                    type="button"
                    className="text-btn text-chip-btn"
                    onClick={() => editor.commands.run('text.releasePath')}
                  >
                    {t('text.releasePath')}
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
