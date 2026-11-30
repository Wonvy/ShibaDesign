import { Link2, Trash2, Unlink2 } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  COMPOUND_PROPERTIES,
  ExpressionEvaluator,
  MAX_EXPRESSION_LENGTH,
  activeExpressions,
  compoundOf,
  trackPropertyValue,
  tracksSource,
  type CompoundProperty,
  type ExpressionContext,
  type ExpressionError,
  type ExpressionProperty,
  type KeyframeExpressions,
  type KeyframeTracks,
  type NodeId,
  type TrackProperty,
} from '@shiba/core';
import type { Editor } from '@shiba/editor';
import { completionsAt, highlightExpression, type Completion } from './expression-hints';

/**
 * 属性的表达式（After Effects 式，见 core 的 keyframe-expression.ts）：轨道左边的"="打开，下面一个输入框写表达式，
 * 离开输入框或者按 ⌘↵ 改进文档（一步撤销），Esc 放弃这次改的。写错了下面一行红字说哪里错（这时属性照关键帧走），
 * 有表达式的轨道上画出算出来的值的走向。
 *
 * #204：输入框里按语法上色（底下垫一层上了色的字，输入框的字透明）；打字时下面列出能接着写的名字（函数、属性、
 * thisComp.layer("…") 里这一页上的对象名字），↑↓ 选、Tab 或 ↵ 填进去；X、Y 这种两个值的属性可以一起写一个表达式
 */

/** 表达式输入框最高多少像素 */
const MAX_EDITOR_HEIGHT = 200;

/** 常用的写法，选了就换成它 */
export const EXPRESSION_SNIPPETS = [
  { id: 'wiggle', code: 'wiggle(2, 20)' },
  { id: 'sine', code: 'value + Math.sin(time * 2 * Math.PI) * 20' },
  { id: 'spin', code: 'value + time * 90' },
  { id: 'loopCycle', code: 'loopOut("cycle")' },
  { id: 'loopPingpong', code: 'loopOut("pingpong")' },
  { id: 'bounce', code: 'value + Math.sin(time * 12) * 30 * Math.exp(-time * 4)' },
  { id: 'stagger', code: 'valueAtTime(time - (index - 1) * 0.1)' },
  { id: 'random', code: 'seedRandom(index, true);\nrandom(-30, 30)' },
  { id: 'follow', code: 'thisComp.layer(index - 1).transform.rotation.valueAtTime(time - 0.1)' },
] as const;

/**
 * 先解析，再在开头、中间、结尾各算一次，有错时返回第一个错。expressions 是这条动画所有的表达式（用到自己的别的属性时
 * 按它们算，互相引用报出来），source 换掉 property 的那一个
 */
export function checkExpression(
  source: string,
  tracks: KeyframeTracks,
  property: ExpressionProperty,
  duration: number,
  context: ExpressionContext,
  expressions: KeyframeExpressions = {},
): ExpressionError | null {
  const evaluator = new ExpressionEvaluator(
    tracksSource(tracks),
    { ...expressions, [property]: source },
    duration,
    context,
  );
  const seconds = Math.max(0, duration) / 1000;
  for (const at of [0, 0.5, 1]) {
    const error = evaluator.error(property, at * seconds, at);
    if (error) return error;
  }
  return null;
}

/** 表达式算出来的值，沿着这条动画均匀取 count + 1 个点（轨道上画走向用） */
export function expressionSamples(
  tracks: KeyframeTracks,
  expressions: KeyframeExpressions,
  property: TrackProperty,
  duration: number,
  context: ExpressionContext,
  count = 48,
): number[] {
  return Array.from({ length: count + 1 }, (_, i) =>
    trackPropertyValue(tracks, expressions, property, i / count, duration, context),
  );
}

/** 轨道上的走向：一条折线，按最大最小值撑满轨道的高度 */
export function ExpressionSparkline(props: { values: readonly number[]; left: (at: number) => number }): ReactNode {
  const { values, left } = props;
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  const span = hi - lo || 1;
  const n = values.length - 1;
  const points = values
    .map((v, i) => `${left(i / n).toFixed(2)},${(90 - ((v - lo) / span) * 80).toFixed(2)}`)
    .join(' ');
  return (
    <svg className="kf-spark" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
      <polyline points={points} vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

/** 这一页上的对象名字（表达式里 thisComp.layer("…") 的提示），和图层面板里显示的一样 */
export function layerNamesOf(editor: Editor, slideId: NodeId): string[] {
  return editor.store.children(slideId).map((node) => editor.labelOf(node));
}

/** 某个属性现在由哪个表达式管：它所在的两个值的属性写了就是那个，否则是它自己（没写时返回 null） */
export function expressionOwner(expressions: KeyframeExpressions, property: TrackProperty): ExpressionProperty | null {
  const active = activeExpressions(expressions);
  const compound = compoundOf(property);
  if (compound && active[compound.compound] !== undefined) return compound.compound;
  return active[property] !== undefined ? property : null;
}

/**
 * 两个值一起写：去掉这两个属性各自的表达式，换成一个两个值的表达式（从 value 开始写，原来的撤销就回来）。
 * 返回新的表达式和要打开的那个
 */
export function linkExpression(
  expressions: KeyframeExpressions,
  property: TrackProperty,
): { expressions: KeyframeExpressions; open: ExpressionProperty } | null {
  const compound = compoundOf(property);
  if (!compound) return null;
  const next: Record<string, string> = { ...expressions };
  for (const part of COMPOUND_PROPERTIES[compound.compound]) delete next[part];
  next[compound.compound] = 'value';
  return { expressions: next, open: compound.compound };
}

/** 分开写：去掉两个值的表达式，property 自己从 value 开始写 */
export function unlinkExpression(
  expressions: KeyframeExpressions,
  compound: CompoundProperty,
  property: TrackProperty,
): KeyframeExpressions {
  const { [compound]: _old, ...rest } = expressions;
  return { ...rest, [property]: 'value' };
}

export function ExpressionField(props: {
  property: ExpressionProperty;
  source: string;
  tracks: KeyframeTracks;
  duration: number;
  context: ExpressionContext;
  onChange: (source: string | undefined) => void;
  /** 这条动画所有的表达式（检查互相引用用） */
  expressions?: KeyframeExpressions;
  /** 两个值的属性能一起写时：现在是不是一起写的、点了怎么切换 */
  link?: { linked: boolean; onToggle: () => void };
  /** 这一页上的对象名字（thisComp.layer("…") 的提示） */
  layerNames?: readonly string[];
}): ReactNode {
  const { property, source, tracks, duration, context, onChange, link } = props;
  const { t } = useTranslation();
  const [draft, setDraft] = useState(source);
  const [caret, setCaret] = useState<number | null>(null);
  const [choice, setChoice] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const shade = useRef<HTMLPreElement>(null);
  // 文档里的表达式变了（撤销、别处改了）时跟着变
  useEffect(() => setDraft(source), [source]);
  // 输入框跟着字长高（折行的也算），最高 MAX_EDITOR_HEIGHT，再多就滚
  useLayoutEffect(() => {
    const area = input.current;
    if (!area) return;
    area.style.height = 'auto';
    area.style.height = `${Math.min(MAX_EDITOR_HEIGHT, area.scrollHeight + 2)}px`;
  }, [draft]);
  const commit = (): void => {
    const next = draft.slice(0, MAX_EXPRESSION_LENGTH);
    if (next !== source) onChange(next.trim() === '' ? undefined : next);
  };
  const error = checkExpression(draft, tracks, property, duration, context, props.expressions);
  const completions = useMemo(
    () => (caret === null || dismissed ? [] : completionsAt(draft, caret, props.layerNames ?? [])),
    [draft, caret, dismissed, props.layerNames],
  );
  const active = completions.length > 0 ? Math.min(choice, completions.length - 1) : -1;
  const label = t(`keyframes.props.${property}`);

  const accept = (completion: Completion): void => {
    const area = input.current;
    if (!area || caret === null) return;
    const before = draft.slice(0, caret - completion.replace);
    const after = draft.slice(caret);
    const next = (before + completion.insert + after).slice(0, MAX_EXPRESSION_LENGTH);
    const position = before.length + completion.insert.length - (completion.back ?? 0);
    setDraft(next);
    setCaret(position);
    setChoice(0);
    requestAnimationFrame(() => {
      area.focus();
      area.setSelectionRange(position, position);
    });
  };
  const track = (area: HTMLTextAreaElement): void => {
    setCaret(area.selectionStart === area.selectionEnd ? area.selectionStart : null);
  };

  return (
    <div className="kf-expr">
      <div className="kf-expr-editor">
        <pre className="kf-expr-shade" ref={shade} aria-hidden="true">
          {highlightExpression(draft).map((token, i) => (
            <span key={i} className={token.kind === 'plain' ? undefined : `kf-tok-${token.kind}`}>
              {token.text}
            </span>
          ))}
          {/* 最后一行是空行时 pre 不撑高，补一个空格 */}
          {'\n '}
        </pre>
        <textarea
          ref={input}
          className="kf-expr-input"
          aria-label={t('expression.label', { property: label })}
          aria-autocomplete="list"
          aria-expanded={completions.length > 0}
          spellCheck={false}
          autoCapitalize="off"
          autoComplete="off"
          rows={2}
          maxLength={MAX_EXPRESSION_LENGTH}
          placeholder={t('expression.placeholder')}
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value);
            setDismissed(false);
            setChoice(0);
            track(e.currentTarget);
          }}
          onSelect={(e) => track(e.currentTarget)}
          onScroll={(e) => {
            if (shade.current) shade.current.scrollTop = e.currentTarget.scrollTop;
          }}
          onBlur={() => {
            setCaret(null);
            commit();
          }}
          onKeyDown={(e) => {
            // 不传给编辑器（方向键、删除键这些在这里是改字）
            e.stopPropagation();
            if (completions.length > 0 && active >= 0) {
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                const step = e.key === 'ArrowDown' ? 1 : -1;
                setChoice((active + step + completions.length) % completions.length);
                return;
              }
              if ((e.key === 'Tab' || e.key === 'Enter') && !e.metaKey && !e.ctrlKey && !e.shiftKey) {
                e.preventDefault();
                accept(completions[active]!);
                return;
              }
              if (e.key === 'Escape') {
                e.preventDefault();
                setDismissed(true);
                return;
              }
            }
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              commit();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              setDraft(source);
              e.currentTarget.blur();
            }
          }}
        />
        {completions.length > 0 && (
          <ul className="kf-expr-hints" role="listbox" aria-label={t('expression.hints')}>
            {completions.map((completion, i) => (
              <li
                key={completion.label}
                role="option"
                aria-selected={i === active}
                className={i === active ? 'is-active' : undefined}
                // 按下时不让输入框失去焦点
                onMouseDown={(e) => {
                  e.preventDefault();
                  accept(completion);
                }}
              >
                <span className="kf-expr-hint-name">{completion.label}</span>
                {completion.detail && <span className="kf-expr-hint-detail">{completion.detail}</span>}
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="kf-expr-bar">
        <span className={`kf-expr-status${error ? ' is-error' : ''}`} role="status">
          {error
            ? t(`expression.errors.${error.code}`, {
                detail: error.detail || t('expression.end'),
                at: (error.at ?? 0) + 1,
              })
            : t('expression.ok')}
        </span>
        {link && (
          <button
            type="button"
            className={`icon-btn${link.linked ? ' is-active' : ''}`}
            aria-pressed={link.linked}
            title={link.linked ? t('expression.unlink') : t('expression.link')}
            aria-label={link.linked ? t('expression.unlink') : t('expression.link')}
            onClick={link.onToggle}
          >
            {link.linked ? <Unlink2 size={13} /> : <Link2 size={13} />}
          </button>
        )}
        <select
          className="select kf-expr-snippets"
          aria-label={t('expression.snippets')}
          title={t('expression.snippets')}
          value=""
          onChange={(e) => {
            const snippet = EXPRESSION_SNIPPETS.find((s) => s.id === e.target.value);
            if (!snippet) return;
            setDraft(snippet.code);
            onChange(snippet.code);
          }}
        >
          <option value="">{t('expression.snippets')}</option>
          {EXPRESSION_SNIPPETS.map((s) => (
            <option key={s.id} value={s.id}>
              {t(`expression.snippet.${s.id}`)}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="icon-btn"
          title={t('expression.remove')}
          aria-label={t('expression.remove')}
          onClick={() => onChange(undefined)}
        >
          <Trash2 size={13} />
        </button>
      </div>
    </div>
  );
}
