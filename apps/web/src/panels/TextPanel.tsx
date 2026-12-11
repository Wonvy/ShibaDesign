import {
  AlertTriangle,
  ArrowLeftRight,
  Bold,
  ChevronDown,
  Copy,
  Italic,
  Link2,
  List,
  ListIndentDecrease,
  ListIndentIncrease,
  ListOrdered,
  PanelRightOpen,
  Strikethrough,
  Subscript,
  Superscript,
  TextAlignCenter,
  TextAlignEnd,
  TextAlignJustify,
  TextAlignStart,
  Underline,
  Unlink,
  type LucideIcon,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Select } from '../ui/Select';
import {
  BULLET_CHOICES,
  DEFAULT_BULLETS,
  MAX_BULLET_LENGTH,
  cleanBullet,
  MAX_LINE_HEIGHT,
  MAX_LIST_LEVEL,
  MAX_LIST_START,
  MIN_LINE_HEIGHT,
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
import { copyFontName, FontList, useFontList } from '../components/FontPicker';
import { showPanel } from '../dock/store';
import { useEditorState } from '../editor/context';
import {
  collectWeightOptions,
  createFontPreviewSession,
  cssPreviewFont,
  describeActiveFont,
  type FontPreviewSession,
} from '../font-ui';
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
  const [fontListOpen, setFontListOpen] = useState(false);
  const fontTriggerRef = useRef<HTMLButtonElement>(null);
  const previewRef = useRef<FontPreviewSession | null>(null);
  const sealHistory = useCallback(() => editor.store.sealHistory(), [editor]);
  // 本机字体读到了、文档里加了字体时重画（字重的选项跟着变）
  useFontList(editor);
  useEffect(() => {
    return () => {
      previewRef.current?.cancel();
      previewRef.current = null;
    };
  }, []);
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

  // 当前字体摘要条：识别 PDF 内嵌子集与复合字体，避免把备用 cjk 错当主字体显示
  const fontMixed = mixed.has('fontFamily');
  const primarySlot: 'latin' | 'cjk' = zhUi ? 'cjk' : 'latin';
  const infos = editor.fonts.familyInfos();
  const fontSummary = describeActiveFont(editor, style.fontFamily, zhUi, infos);
  const primaryInfo = infos.find((f) => f.name === fontSummary.unifiedName);
  const triggerPreviewCss =
    !fontMixed && !fontSummary.embedded && !fontSummary.missing && fontSummary.unifiedName
      ? cssPreviewFont(fontSummary.unifiedName, fontSummary.primaryLabel, primaryInfo?.origin ?? 'local')
      : undefined;
  const fontSummaryTitle = fontMixed
    ? t('text.mixed')
    : fontSummary.embedded
      ? t('fonts.embeddedSubsetTitle', { name: fontSummary.primaryLabel })
      : fontSummary.composite && fontSummary.secondaryLabel
        ? `${fontSummary.primaryLabel} / ${fontSummary.secondaryLabel}`
        : fontSummary.secondaryLabel
          ? `${fontSummary.primaryLabel} · ${fontSummary.secondaryLabel}`
          : fontSummary.primaryLabel;

  const fontPatchFor = (name: string, weight?: number): Partial<CharacterStyle> => ({
    fontFamily: { latin: name, cjk: name },
    ...(weight !== undefined ? { fontWeight: weight } : {}),
  });

  const openFontList = (): void => {
    if (fontListOpen) {
      previewRef.current?.cancel();
      previewRef.current = null;
      setFontListOpen(false);
      return;
    }
    previewRef.current = createFontPreviewSession(editor);
    setFontListOpen(true);
  };

  const closeFontList = (): void => {
    previewRef.current?.cancel();
    previewRef.current = null;
    setFontListOpen(false);
  };

  // 字重：列出当前字体原生字重及真实英文样式名（如 "细 Light · 300"），区分原生字重与近似值
  const { options: weightOptions, weightRange } = collectWeightOptions(
    editor,
    fontMixed ? null : style.fontFamily,
    mixed.has('fontWeight') ? null : style.fontWeight,
    t,
    zhUi,
  );

  return (
    <div className="text-panel">
      {hasLiveAppearance(first) && <p className="menu-hint frozen-hint">{t('text.frozenHint')}</p>}

      <div
        className={`text-font-bar${fontListOpen ? ' is-open' : ''}${!fontMixed && fontSummary.missing ? ' is-missing' : ''}`}
      >
        <button
          ref={fontTriggerRef}
          type="button"
          className="text-font-bar-trigger"
          aria-label={t('text.changeFont')}
          aria-haspopup="listbox"
          aria-expanded={fontListOpen}
          title={fontSummaryTitle}
          onMouseDown={(event) => event.preventDefault()}
          onClick={openFontList}
        >
          {!fontMixed && fontSummary.missing && <AlertTriangle size={12} className="font-missing-icon" aria-hidden />}
          <span
            className="text-font-bar-name"
            style={triggerPreviewCss ? { fontFamily: triggerPreviewCss } : undefined}
          >
            {fontMixed ? t('text.mixed') : fontSummary.primaryLabel}
          </span>
          {!fontMixed && fontSummary.embedded ? (
            <span className="text-font-bar-tag">{t('fonts.embeddedSubsetBadge')}</span>
          ) : (
            !fontMixed &&
            fontSummary.secondaryLabel && <span className="text-font-bar-sub">{fontSummary.secondaryLabel}</span>
          )}
          <ChevronDown size={13} className="text-font-bar-caret" aria-hidden />
        </button>
        {!fontMixed && (
          <button
            type="button"
            className="font-copy-btn"
            title={t('fonts.copyName')}
            aria-label={t('fonts.copyName')}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => void copyFontName(fontSummary.primaryLabel)}
          >
            <Copy size={12} />
          </button>
        )}
        <button
          type="button"
          className="font-dock-open-btn"
          title={t('fonts.openPanel')}
          aria-label={t('fonts.openPanel')}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            closeFontList();
            showPanel('text');
          }}
        >
          <PanelRightOpen size={13} />
        </button>
      </div>

      {!fontMixed && fontSummary.embedded && (
        <div className="text-font-warning">
          <span>{t('fonts.embeddedSubsetHint')}</span>
          <button
            type="button"
            className="text-btn text-chip-btn"
            onClick={() => {
              const targetFont = fontSummary.secondaryRaw ?? 'Noto Sans SC';
              setChars({ fontFamily: { latin: targetFont, cjk: targetFont } }, { refocus: true });
            }}
          >
            {t('fonts.unifyWith', { name: fontSummary.secondaryLabel ?? t('fonts.defaultCjk') })}
          </button>
        </div>
      )}

      {!fontMixed && !fontSummary.embedded && fontSummary.latinOverridesCjk && (
        <div className="text-font-warning">
          <span>
            {t('fonts.latinOverridesCjkHint', { latin: fontSummary.secondaryLabel ?? style.fontFamily.latin })}
          </span>
          <button
            type="button"
            className="text-btn text-chip-btn"
            onClick={() =>
              setChars({ fontFamily: { latin: style.fontFamily.cjk, cjk: style.fontFamily.cjk } }, { refocus: true })
            }
          >
            {t('fonts.unifyFont')}
          </button>
        </div>
      )}

      {fontListOpen && fontTriggerRef.current && (
        <FontList
          anchor={fontTriggerRef.current.getBoundingClientRect()}
          triggerRef={fontTriggerRef}
          value={fontMixed ? null : fontSummary.unifiedName}
          slot={primarySlot}
          onPreview={(name, weight) => {
            previewRef.current ??= createFontPreviewSession(editor);
            previewRef.current.preview(fontPatchFor(name, weight));
          }}
          onPick={(name, weight) => {
            if (previewRef.current) {
              previewRef.current.commit(fontPatchFor(name, weight), true);
              previewRef.current = null;
            } else {
              setChars(fontPatchFor(name, weight), { refocus: true });
            }
            setFontListOpen(false);
          }}
          onCancel={() => {
            previewRef.current?.cancel();
            previewRef.current = null;
          }}
          onClose={() => setFontListOpen(false)}
          onEscape={() => {
            closeFontList();
            fontTriggerRef.current?.focus();
          }}
          onOpenDock={() => showPanel('text')}
        />
      )}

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
                <Select
                  ariaLabel={t('text.weight')}
                  value={mixed.has('fontWeight') ? '' : String(style.fontWeight)}
                  placeholder="—"
                  options={weightOptions.map((o) => ({ value: String(o.weight), label: o.label }))}
                  onChange={(v) => {
                    if (v) setChars({ fontWeight: Number(v) }, { refocus: true });
                  }}
                />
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
                  <Select
                    ariaLabel={t('text.bulletChar')}
                    value={paragraph.mixed.has('bullet') ? '' : (paragraph.style.bullet ?? 'auto')}
                    placeholder="—"
                    options={[
                      { value: 'auto', label: t('text.bulletAuto', { bullets: DEFAULT_BULLETS.join(' ') }) },
                      ...bullets.map((bullet) => ({ value: bullet, label: bullet })),
                    ]}
                    onChange={(value) => {
                      if (value) setParagraphs({ bullet: value === 'auto' ? null : value });
                    }}
                  />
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
