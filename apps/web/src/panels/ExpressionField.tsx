import { Trash2 } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  MAX_EXPRESSION_LENGTH,
  compileExpression,
  evaluateExpression,
  expressionEnv,
  tidyTrack,
  trackPropertyValue,
  type ExpressionContext,
  type ExpressionError,
  type KeyframeExpressions,
  type KeyframeTracks,
  type TrackProperty,
} from '@shiba/core';

/**
 * 属性的表达式（After Effects 式，见 core 的 keyframe-expression.ts）：轨道左边的"="打开，下面一个输入框写表达式，
 * 离开输入框或者按 ⌘↵ 改进文档（一步撤销），Esc 放弃这次改的。写错了下面一行红字说哪里错（这时属性照关键帧走），
 * 有表达式的轨道上画出算出来的值的走向
 */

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
] as const;

/** 先解析，再在开头、中间、结尾各算一次，有错时返回第一个错 */
export function checkExpression(
  source: string,
  tracks: KeyframeTracks,
  property: TrackProperty,
  duration: number,
  context: ExpressionContext,
): ExpressionError | null {
  const compiled = compileExpression(source);
  if (!compiled.ok) return compiled.error;
  const keys = tidyTrack(tracks[property]);
  for (const at of [0, 0.5, 1]) {
    const result = evaluateExpression(compiled.program, expressionEnv(keys, property, at, duration, context));
    if (!result.ok) return result.error;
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

export function ExpressionField(props: {
  property: TrackProperty;
  source: string;
  tracks: KeyframeTracks;
  duration: number;
  context: ExpressionContext;
  onChange: (source: string | undefined) => void;
}): ReactNode {
  const { property, source, tracks, duration, context, onChange } = props;
  const { t } = useTranslation();
  const [draft, setDraft] = useState(source);
  // 文档里的表达式变了（撤销、别处改了）时跟着变
  useEffect(() => setDraft(source), [source]);
  const commit = (): void => {
    const next = draft.slice(0, MAX_EXPRESSION_LENGTH);
    if (next !== source) onChange(next.trim() === '' ? undefined : next);
  };
  const error = checkExpression(draft, tracks, property, duration, context);
  return (
    <div className="kf-expr">
      <textarea
        className="kf-expr-input"
        aria-label={t('expression.label', { property: t(`keyframes.props.${property}`) })}
        spellCheck={false}
        autoCapitalize="off"
        autoComplete="off"
        rows={Math.min(8, Math.max(2, draft.split('\n').length))}
        maxLength={MAX_EXPRESSION_LENGTH}
        placeholder={t('expression.placeholder')}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          // 不传给编辑器（方向键、删除键这些在这里是改字）
          e.stopPropagation();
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
      <div className="kf-expr-bar">
        <span className={`kf-expr-status${error ? ' is-error' : ''}`} role="status">
          {error
            ? t(`expression.errors.${error.code}`, {
                detail: error.detail || t('expression.end'),
                at: (error.at ?? 0) + 1,
              })
            : t('expression.ok')}
        </span>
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
