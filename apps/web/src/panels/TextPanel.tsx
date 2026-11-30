import {
  ArrowLeftRight,
  Bold,
  Italic,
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
  Underline,
  Unlink,
  type LucideIcon,
} from 'lucide-react';
import { useCallback, type ReactNode } from 'react';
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
import type { TextToggle } from '@shiba/editor';
import { useEditorState } from '../editor/context';
import { ColorField, IconButton, NumberField } from '../ui/controls';
import { formatShortcut } from '../ui/shortcut';
import type { PanelProps } from './registry';
import { ColorStyleField, TextStyleRow } from './StylePickers';
import { toast } from '../ui/toast';
import { GradientEditor } from './GradientEditor';
import { NumberVarPicker } from './NumberVarPicker';
import { FontPicker, useFontList } from '../components/FontPicker';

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
 * 文本属性。
 * 字体、字号、粗细、斜体、下划线、删除线、颜色、字距可以按字设置：编辑文字时改的是选中的那几个字
 * （没选中时是接下来要打的字），没在编辑时改选中文本的全部文字。
 * 行高、对齐、列表、缩进、段距按段落设置：编辑时改选区碰到的那几段（没选中时是光标所在的一段），没在编辑时改全部段落。
 * 宽度模式是整个文本的。范围里不一致的项显示为空白。多选时显示第一个文本的值，修改作用于选中的全部文本。
 */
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

export function TextPanel({ editor, nodes }: PanelProps): ReactNode {
  const { t } = useTranslation();
  const editing = useEditorState((s) => s.textEditing);
  const sealHistory = useCallback(() => editor.store.sealHistory(), [editor]);
  // 本机字体读到了、文档里加了字体时重画（字重的选项跟着变）
  useFontList(editor);
  const first = nodes.find((n): n is TextNode => n.type === 'text');
  if (!first) return null;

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

  const fontSelect = (slot: 'latin' | 'cjk', label: string): ReactNode => (
    <div className="prop-row">
      <span className="prop-label">{label}</span>
      <div className="prop-controls">
        <FontPicker
          label={label}
          slot={slot}
          value={mixed.has('fontFamily') ? null : style.fontFamily[slot]}
          onPick={(name) => setChars({ fontFamily: { ...style.fontFamily, [slot]: name } }, { refocus: true })}
        />
      </div>
    </div>
  );

  // 字重：两个字体实际有的粗细合在一起（缺的字体按替代它的字体算），加上常规、粗体和现在的值。
  // 可变字体的粗细轴范围里任何字重都排得出来：下拉框只列 100 一档，旁边多一个数值框可以输 650 这种
  const weights = new Set<number>([400, 700]);
  let weightRange: [number, number] | null = null;
  if (!mixed.has('fontFamily')) {
    for (const slot of ['latin', 'cjk'] as const) {
      const name = style.fontFamily[slot];
      const actual = editor.fonts.isMissing(name) ? editor.fonts.substituteOf(name, slot) : name;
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
    <div className="appearance">
      {hasLiveAppearance(first) && <p className="menu-hint frozen-hint">{t('text.frozenHint')}</p>}
      {target && (
        <p className="menu-hint text-scope">
          {t(target.start < target.end ? 'text.scopeSelection' : caret ? 'text.scopeCaret' : 'text.scopeAll')}
        </p>
      )}
      <TextStyleRow editor={editor} node={first} />
      {fontSelect('latin', t('text.fontLatin'))}
      {fontSelect('cjk', t('text.fontCjk'))}

      <div className="prop-row">
        <span className="prop-label">{t('text.weight')}</span>
        <div className="prop-controls">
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
            <span className="weight-exact" title={t('text.weightExact', { min: weightRange[0], max: weightRange[1] })}>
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
      </div>

      <div className="prop-row">
        <span className="prop-label">{t('text.size')}</span>
        <div className="prop-controls">
          <NumberField
            label=""
            value={style.fontSize}
            mixed={mixed.has('fontSize')}
            min={1}
            max={2000}
            onCommit={(v) => setChars({ fontSize: v })}
            onCommitBy={(next) => editor.commands.run('text.style', { map: { key: 'fontSize', next } })}
          />
          <NumberVarPicker editor={editor} nodes={nodes} target="fontSize" />
        </div>
      </div>

      <div className="prop-row">
        <span className="prop-label">{t('text.decoration')}</span>
        <div className="prop-controls button-row">
          {TOGGLES.map(({ key, icon: Icon, labelKey, shortcut: keys }) => (
            <IconButton
              key={key}
              title={`${t(labelKey)} (${keys})`}
              active={active(key)}
              onClick={() => editor.commands.run('text.toggle', key)}
            >
              <Icon size={15} />
            </IconButton>
          ))}
          <span className="row-divider" />
          {/* 上标、下标：再点一次回到正常 */}
          {SCRIPTS.map(({ script, icon: Icon, labelKey }) => (
            <IconButton
              key={script}
              title={t(labelKey)}
              active={!mixed.has('script') && style.script === script}
              onClick={() => setChars({ script: style.script === script ? 'normal' : script }, { refocus: true })}
            >
              <Icon size={15} />
            </IconButton>
          ))}
          {/* 纵中横：竖排时选中的几个字横着排成一个字的样子 */}
          {first.vertical && (
            <IconButton
              title={t('text.tcy')}
              active={!mixed.has('tcy') && style.tcy === true}
              onClick={() => setChars({ tcy: !(style.tcy === true && !mixed.has('tcy')) }, { refocus: true })}
            >
              <ArrowLeftRight size={15} />
            </IconButton>
          )}
        </div>
      </div>

      {/* 超链接：编辑时链的是选中的几个字，没在编辑时是整段 */}
      <div className="prop-row">
        <span className="prop-label">{t('text.link')}</span>
        <div className="prop-controls">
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
          {(style.link !== undefined || mixed.has('link')) && (
            <IconButton title={t('text.unlink')} onClick={() => setChars({ link: undefined }, { refocus: true })}>
              <Unlink size={14} />
            </IconButton>
          )}
        </div>
      </div>

      {/* 渐变文字是整个文本的：没在改一部分字时才能换 */}
      {!target && (
        <div className="prop-row">
          <span className="prop-label">{t('text.color')}</span>
          <div className="prop-controls">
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
        </div>
      )}

      {!target && first.fillGradient && (
        <div className="prop-row">
          <span className="prop-label" />
          <GradientEditor
            fill={first.fillGradient}
            bounds={editor.geometry.localBounds(first)}
            update={updateTextGradient}
            seal={sealHistory}
          />
        </div>
      )}

      {/* 渐变文字时纯色的颜色框不显示（改一部分字时照常显示，那是这几个字自己的颜色） */}
      {(target || !first.fillGradient) && (
        <div className="prop-row">
          <span className="prop-label">{target ? t('text.color') : ''}</span>
          <div className="prop-controls">
            <ColorStyleField
              editor={editor}
              target="fill"
              label={t('text.color')}
              value={style.color ?? rgba(0, 0, 0)}
              alpha
              // 整个文本：链接的是整段的颜色；改一部分字时：这几个字自己的颜色也能链接样式
              linked={target ? (mixed.has('colorStyle') ? undefined : style.colorStyle) : first.fill?.colorStyle}
              onChange={(color) => setChars({ color }, { mergeKey: 'text-color' })}
              onCommit={sealHistory}
              apply={target ? (def) => setChars({ color: def.color, colorStyle: def.id }) : undefined}
              // 空的 id 对不上任何样式，整理器顺手把链接去掉（区间的样式里 undefined 表示"不改这一项"）
              detach={target ? () => setChars({ colorStyle: '' }) : undefined}
            />
            {mixed.has('color') && <span className="field-note">{t('text.mixed')}</span>}
          </div>
        </div>
      )}

      <div className="prop-row">
        <span className="prop-label">{t('text.letterSpacing')}</span>
        <div className="prop-controls">
          <NumberField
            label=""
            value={style.letterSpacing}
            mixed={mixed.has('letterSpacing')}
            min={-100}
            max={500}
            onCommit={(v) => setChars({ letterSpacing: v })}
            onCommitBy={(next) => editor.commands.run('text.style', { map: { key: 'letterSpacing', next } })}
          />
          <NumberVarPicker editor={editor} nodes={nodes} target="letterSpacing" />
        </div>
      </div>

      <p className="menu-hint text-scope">
        {t(
          target
            ? target.start < target.end
              ? 'text.paragraphScopeSelection'
              : 'text.paragraphScopeCaret'
            : 'text.paragraphScopeAll',
        )}
      </p>

      <div className="prop-row">
        <span className="prop-label">{t('text.lineHeight')}</span>
        <div className="prop-controls">
          <NumberField
            label=""
            value={paragraph.style.lineHeight}
            mixed={paragraph.mixed.has('lineHeight')}
            min={MIN_LINE_HEIGHT}
            max={MAX_LINE_HEIGHT}
            onCommit={(v) => editor.commands.run('text.paragraph', { patch: { lineHeight: v } })}
          />
          <NumberVarPicker editor={editor} nodes={nodes} target="lineHeight" />
        </div>
      </div>

      <div className="prop-row">
        <span className="prop-label">{t('text.align')}</span>
        <div className="prop-controls button-row">
          {ALIGN.map(({ align, icon: Icon, labelKey }) => (
            <IconButton
              key={align}
              title={t(labelKey)}
              active={paragraph.style.align === align && !paragraph.mixed.has('align')}
              onClick={() => setParagraphs({ align })}
            >
              <Icon size={15} />
            </IconButton>
          ))}
        </div>
      </div>

      <div className="prop-row">
        <span className="prop-label">{t('text.list')}</span>
        <div className="prop-controls button-row">
          {LISTS.map(({ kind, icon: Icon, labelKey }) => (
            <IconButton
              key={kind}
              title={t(labelKey)}
              active={listOn(kind)}
              onClick={() => editor.commands.run('text.list', kind)}
            >
              <Icon size={15} />
            </IconButton>
          ))}
          <span className="row-divider" />
          <IconButton
            title={`${t('text.outdent')} (⇧Tab)`}
            disabled={!inList || paragraph.style.level <= 0}
            onClick={() => editor.commands.run('text.listLevel', -1)}
          >
            <ListIndentDecrease size={15} />
          </IconButton>
          <IconButton
            title={`${t('text.indentMore')} (Tab)`}
            disabled={!inList || paragraph.style.level >= MAX_LIST_LEVEL}
            onClick={() => editor.commands.run('text.listLevel', 1)}
          >
            <ListIndentIncrease size={15} />
          </IconButton>
        </div>
      </div>

      {listKind === 'number' && (
        <div className="prop-row">
          <span className="prop-label">{t('text.listStart')}</span>
          <div className="prop-controls">
            <NumberField
              label=""
              value={shownNumber}
              mixed={paragraph.mixed.has('listStart')}
              min={1}
              max={MAX_LIST_START}
              // 输入框里按回车提交：不把焦点交回文字，否则这个回车会被当成换行打进去
              onCommit={(v) => editor.commands.run('text.paragraph', { patch: { listStart: Math.round(v) } })}
            />
            {paragraph.style.listStart !== null && !paragraph.mixed.has('listStart') && (
              <button
                type="button"
                className="text-btn text-btn-small"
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
        <div className="prop-row">
          <span className="prop-label">{t('text.bulletChar')}</span>
          <div className="prop-controls">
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
                // 输入框里回车、离开时提交；不把焦点交回文字（回车会被当成换行打进去）
                const value = cleanBullet(event.currentTarget.value);
                if (value !== paragraph.style.bullet) {
                  editor.commands.run('text.paragraph', { patch: { bullet: value } });
                }
              }}
            />
          </div>
        </div>
      )}

      {bulletMissing && <p className="menu-hint">{t('text.bulletMissing', { bullet: paragraph.style.bullet })}</p>}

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

      <div className="prop-row">
        <span className="prop-label">{t('text.indent')}</span>
        <div className="prop-controls field-grid">
          {lengthField('indent', 'text.indentLeft')}
          {lengthField('indentRight', 'text.indentRight')}
        </div>
      </div>
      <div className="prop-row">
        <span className="prop-label">{t('text.firstLineRow')}</span>
        <div className="prop-controls">{lengthField('firstLine', null, inList)}</div>
      </div>
      {!inList && (
        <div className="prop-row">
          <span className="prop-label" />
          <div className="prop-controls">
            <button
              type="button"
              className="text-btn text-btn-small"
              onClick={() => setParagraphs({ firstLine: style.fontSize * 2 })}
            >
              {t('text.firstLineTwo')}
            </button>
            <button
              type="button"
              className="text-btn text-btn-small"
              title={t('text.hangingHint')}
              onClick={() => setParagraphs({ indent: style.fontSize * 2, firstLine: -style.fontSize * 2 })}
            >
              {t('text.hanging')}
            </button>
          </div>
        </div>
      )}

      <div className="prop-row">
        <span className="prop-label">{t('text.spacing')}</span>
        <div className="prop-controls field-grid">
          {lengthField('spaceBefore', 'text.spaceBefore')}
          {lengthField('spaceAfter', 'text.spaceAfter')}
        </div>
      </div>

      <div className="prop-row">
        <span className="prop-label">{t('text.sizing')}</span>
        <div className="prop-controls">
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
      </div>

      <div className="prop-row">
        <span className="prop-label" />
        <div className="prop-controls">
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
        </div>
      </div>
      <div className="prop-row">
        <span className="prop-label" />
        <div className="prop-controls">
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
        </div>
      </div>
      <div className="prop-row">
        <span className="prop-label" />
        <div className="prop-controls">
          <label className="check-row" title={t('text.verticalHint')}>
            <input
              type="checkbox"
              checked={nodes.every((n) => n.type !== 'text' || n.vertical === true)}
              onChange={(event) => editor.commands.run('text.vertical', event.target.checked)}
            />
            {t('text.vertical')}
          </label>
        </div>
      </div>
      {first.onPath && (
        <div className="prop-row">
          <span className="prop-label">{t('text.onPathRow')}</span>
          <div className="prop-controls">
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
              className="text-btn text-btn-small"
              title={t('text.flipPathHint')}
              onClick={() => editor.commands.run('text.flipPath')}
            >
              {t('text.flipPath')}
            </button>
            <button
              type="button"
              className="text-btn text-btn-small"
              onClick={() => editor.commands.run('text.releasePath')}
            >
              {t('text.releasePath')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
