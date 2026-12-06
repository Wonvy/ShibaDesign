import { ArrowDown, ArrowRight, Scan, SlidersHorizontal } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  DEFAULT_ITEM_SIZING,
  LAYOUT_ALIGN,
  LAYOUT_ALIGN_CONTENT,
  type AutoLayout,
  type FrameNode,
  type ItemLayoutSizing,
  type LayoutAlign,
  type LayoutLimits,
  type SceneNode,
} from '@shiba/core';
import type { Editor } from '@shiba/editor';
import { IconButton, NumberField } from '../ui/controls';
import { Select } from '../ui/Select';
import { NumberVarPicker } from './NumberVarPicker';

type LayoutFrame = FrameNode & { layout: AutoLayout };

/**
 * 最小、最大宽（或高）的一行。没设时显示"—"，填 0 去掉。改的是选中的每个对象自己的 layoutLimits 里的这一项
 */
function LimitRow({ editor, first, axis }: { editor: Editor; first: SceneNode; axis: 'h' | 'v' }): ReactNode {
  const { t } = useTranslation();
  const keys = axis === 'h' ? (['minW', 'maxW'] as const) : (['minH', 'maxH'] as const);
  const set = (key: keyof LayoutLimits, value: number): void => {
    editor.updateSelection('layout limits', (node) => {
      const next: LayoutLimits = { ...node.layoutLimits, [key]: value > 0 ? value : undefined };
      for (const k of Object.keys(next) as (keyof LayoutLimits)[]) if (next[k] === undefined) delete next[k];
      return { layoutLimits: Object.keys(next).length > 0 ? next : undefined };
    });
    editor.store.sealHistory();
  };
  return (
    <div className="layout-row" title={t('layout.limitHint')}>
      <span className="field-label layout-limit-label">
        {t(axis === 'h' ? 'layout.widthRange' : 'layout.heightRange')}
      </span>
      {keys.map((key) => {
        const value = first.layoutLimits?.[key];
        return (
          <NumberField
            key={key}
            label={t(key.startsWith('min') ? 'layout.min' : 'layout.max')}
            value={value ?? 0}
            mixed={value === undefined}
            min={0}
            onCommit={(v) => set(key, v)}
          />
        );
      })}
    </div>
  );
}

/**
 * 画框的自动布局：方向、间距、换行和行间距、内边距（左右、上下，可以四边分开）、3 × 3 的对齐小图和两端对齐、
 * 宽高的尺寸方式（包住内容时可以设最小最大）。几个画框一起选中时显示第一个的，改的是改动的那一项
 */
export function FrameLayoutFields({ editor, frames }: { editor: Editor; frames: readonly LayoutFrame[] }): ReactNode {
  const { t } = useTranslation();
  const first = frames[0]!;
  const layout = first.layout;
  const [separate, setSeparate] = useState(() => {
    const [top, right, bottom, left] = layout.padding;
    return top !== bottom || left !== right;
  });
  const hasAdvanced = Boolean(
    layout.wrap ||
    layout.firstOnTop ||
    layout.baseline ||
    first.layoutLimits?.minW ||
    first.layoutLimits?.maxW ||
    first.layoutLimits?.minH ||
    first.layoutLimits?.maxH,
  );
  const [showAdvanced, setShowAdvanced] = useState(hasAdvanced);
  const update = (label: string, patch: (layout: AutoLayout) => Partial<AutoLayout>): void => {
    editor.updateSelection(label, (node) =>
      node.type === 'frame' && node.layout ? { layout: { ...node.layout, ...patch(node.layout) } } : null,
    );
    editor.store.sealHistory();
  };
  const [top, right, bottom, left] = layout.padding;
  const horizontal = layout.direction === 'horizontal';
  // 排的方向（主轴）、换行的方向（交叉轴）上画框是不是包住内容：主轴包住时不换行，交叉轴包住时行和行之间没有空余
  const mainHug = (horizontal ? layout.sizing.h : layout.sizing.v) === 'hug';
  const crossHug = (horizontal ? layout.sizing.v : layout.sizing.h) === 'hug';
  // 对齐小图：横排时列是主轴，竖排时行是主轴
  const cellOf = (col: LayoutAlign, row: LayoutAlign) =>
    horizontal ? { justify: col, align: row } : { justify: row, align: col };
  const isOn = (col: LayoutAlign, row: LayoutAlign) => {
    const cell = cellOf(col, row);
    const main = layout.justify === 'spaceBetween' ? null : layout.justify;
    return cell.align === layout.align && (main === null || cell.justify === main);
  };

  return (
    <div className="layout-fields">
      <div className="layout-row">
        <div className="segmented segmented-small" role="radiogroup" aria-label={t('layout.direction')}>
          {(['horizontal', 'vertical'] as const).map((d) => (
            <button
              key={d}
              type="button"
              role="radio"
              aria-checked={layout.direction === d}
              className={layout.direction === d ? 'is-active' : ''}
              title={t(`layout.${d}`)}
              onClick={() => update('layout direction', () => ({ direction: d }))}
            >
              {d === 'horizontal' ? <ArrowRight size={14} /> : <ArrowDown size={14} />}
            </button>
          ))}
        </div>
        <NumberField
          label={t('layout.gap')}
          value={layout.gap}
          min={-10000}
          onCommit={(v) => update('layout gap', () => ({ gap: v }))}
        />
        <NumberVarPicker editor={editor} nodes={frames} target="gap" />
        <IconButton
          title={t('layout.moreOptions')}
          active={showAdvanced}
          className={hasAdvanced && !showAdvanced ? 'has-dot' : undefined}
          onClick={() => setShowAdvanced((open) => !open)}
        >
          <SlidersHorizontal size={13} />
        </IconButton>
      </div>
      <div className="layout-row">
        <div className="layout-align" role="group" aria-label={t('layout.align')}>
          {LAYOUT_ALIGN.map((row) =>
            LAYOUT_ALIGN.map((col) => (
              <button
                key={`${col}-${row}`}
                type="button"
                className={`layout-cell${isOn(col, row) ? ' is-on' : ''}`}
                title={t('layout.alignCell', { pos: t(`layout.pos_${col}_${row}`) })}
                onClick={() =>
                  update('layout align', (current) => {
                    const cell = cellOf(col, row);
                    return current.justify === 'spaceBetween' ? { align: cell.align } : cell;
                  })
                }
              />
            )),
          )}
        </div>
        <label className="check-row">
          <input
            type="checkbox"
            checked={layout.justify === 'spaceBetween'}
            onChange={(event) =>
              update('layout justify', () => ({ justify: event.target.checked ? 'spaceBetween' : 'start' }))
            }
          />
          {t('layout.spaceBetween')}
        </label>
      </div>
      <div className="layout-row">
        {separate ? (
          <div className="corner-grid">
            {(['paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft'] as const).map((key, i) => (
              <NumberField
                key={key}
                label={t(`layout.${key}`)}
                value={layout.padding[i]!}
                min={0}
                onCommit={(v) =>
                  update('layout padding', (current) => {
                    const next = [...current.padding] as [number, number, number, number];
                    next[i] = v;
                    return { padding: next };
                  })
                }
              />
            ))}
          </div>
        ) : (
          <>
            <NumberField
              label={t('layout.paddingH')}
              value={left}
              mixed={left !== right}
              min={0}
              onCommit={(v) => update('layout padding', (c) => ({ padding: [c.padding[0], v, c.padding[2], v] }))}
            />
            <NumberField
              label={t('layout.paddingV')}
              value={top}
              mixed={top !== bottom}
              min={0}
              onCommit={(v) => update('layout padding', (c) => ({ padding: [v, c.padding[1], v, c.padding[3]] }))}
            />
            <NumberVarPicker editor={editor} nodes={frames} target="padding" />
          </>
        )}
        <IconButton title={t('layout.paddingSeparate')} active={separate} onClick={() => setSeparate((on) => !on)}>
          <Scan size={14} />
        </IconButton>
      </div>
      <div className="layout-row">
        {(['h', 'v'] as const).map((axis) => (
          <div className="layout-sizing-item" key={axis}>
            <span className="field-label">{t(axis === 'h' ? 'layout.width' : 'layout.height')}</span>
            <Select
              ariaLabel={t(axis === 'h' ? 'layout.width' : 'layout.height')}
              value={layout.sizing[axis]}
              options={[
                { value: 'fixed', label: t('layout.fixed') },
                { value: 'hug', label: t('layout.hug') },
              ]}
              onChange={(v) =>
                update('layout sizing', (c) => ({
                  sizing: { ...c.sizing, [axis]: v as 'fixed' | 'hug' },
                }))
              }
            />
          </div>
        ))}
      </div>
      {showAdvanced && (
        <div className="layout-advanced">
          <div className="layout-row">
            <label
              className="check-row"
              title={mainHug ? t(horizontal ? 'layout.wrapHugHint' : 'layout.wrapColumnsHugHint') : undefined}
            >
              <input
                type="checkbox"
                checked={layout.wrap === true}
                onChange={(event) => update('layout wrap', () => ({ wrap: event.target.checked ? true : undefined }))}
              />
              {t(horizontal ? 'layout.wrap' : 'layout.wrapColumns')}
            </label>
            {layout.wrap && (
              <NumberField
                label={t(horizontal ? 'layout.rowGap' : 'layout.columnGap')}
                value={layout.rowGap ?? layout.gap}
                min={0}
                onCommit={(v) => update('layout row gap', () => ({ rowGap: v }))}
              />
            )}
          </div>
          {layout.wrap && mainHug && (
            <p className="menu-hint">{t(horizontal ? 'layout.wrapHugHint' : 'layout.wrapColumnsHugHint')}</p>
          )}
          {layout.wrap && !mainHug && !crossHug && (
            <div className="layout-row">
              <div className="layout-sizing-item">
                <span className="field-label">{t(horizontal ? 'layout.alignRows' : 'layout.alignColumns')}</span>
                <Select
                  ariaLabel={t(horizontal ? 'layout.alignRows' : 'layout.alignColumns')}
                  value={layout.alignContent ?? 'auto'}
                  options={[
                    { value: 'auto', label: t('layout.content_auto') },
                    ...LAYOUT_ALIGN_CONTENT.map((value) => ({ value, label: t(`layout.content_${value}`) })),
                  ]}
                  onChange={(value) =>
                    update('layout align content', () => ({
                      alignContent: value === 'auto' ? undefined : (value as AutoLayout['alignContent']),
                    }))
                  }
                />
              </div>
            </div>
          )}
          <div className="layout-row layout-advanced-checks">
            <label className="check-row" title={t('layout.firstOnTopHint')}>
              <input
                type="checkbox"
                checked={layout.firstOnTop === true}
                onChange={(event) =>
                  update('layout stacking', () => ({ firstOnTop: event.target.checked ? true : undefined }))
                }
              />
              {t('layout.firstOnTop')}
            </label>
            {layout.direction === 'horizontal' && (
              <label className="check-row" title={t('layout.baselineHint')}>
                <input
                  type="checkbox"
                  checked={layout.baseline === true}
                  onChange={(event) =>
                    update('layout baseline', () => ({ baseline: event.target.checked ? true : undefined }))
                  }
                />
                {t('layout.baseline')}
              </label>
            )}
          </div>
          {layout.sizing.h === 'hug' && <LimitRow editor={editor} first={first} axis="h" />}
          {layout.sizing.v === 'hug' && <LimitRow editor={editor} first={first} axis="v" />}
        </div>
      )}
    </div>
  );
}

/** 选中的对象都直接放在自动布局画框里 */
export function inAutoLayout(editor: Editor, nodes: readonly SceneNode[]): boolean {
  return (
    nodes.length > 0 &&
    nodes.every((n) => {
      const parent = n.parent ? editor.store.get(n.parent) : undefined;
      return parent?.type === 'frame' && !!parent.layout;
    })
  );
}

/** 自动布局画框里的子对象：宽高固定还是填满，参不参与排列 */
export function ItemLayoutFields({ editor, nodes }: { editor: Editor; nodes: readonly SceneNode[] }): ReactNode {
  const { t } = useTranslation();
  const first = nodes[0]!;
  const sizing = first.layoutSizing ?? DEFAULT_ITEM_SIZING;
  const ignored = nodes.every((n) => n.layoutIgnore);
  const set = (label: string, patch: (node: SceneNode) => Partial<SceneNode>): void => {
    editor.updateSelection(label, (node) => patch(node));
    editor.store.sealHistory();
  };
  const setSizing = (axis: 'h' | 'v', value: 'fixed' | 'fill'): void =>
    set('layout sizing', (node) => {
      const next: ItemLayoutSizing = { ...(node.layoutSizing ?? DEFAULT_ITEM_SIZING), [axis]: value };
      return { layoutSizing: next.h === 'fixed' && next.v === 'fixed' ? undefined : next };
    });

  return (
    <div className="layout-fields">
      {!ignored && (
        <div className="layout-row">
          {(['h', 'v'] as const).map((axis) => (
            <div className="layout-sizing-item" key={axis}>
              <span className="field-label">{t(axis === 'h' ? 'layout.width' : 'layout.height')}</span>
              <Select
                ariaLabel={t(axis === 'h' ? 'layout.width' : 'layout.height')}
                value={
                  nodes.some((n) => (n.layoutSizing ?? DEFAULT_ITEM_SIZING)[axis] !== sizing[axis]) ? '' : sizing[axis]
                }
                placeholder="—"
                options={[
                  { value: 'fixed', label: t('layout.fixed') },
                  { value: 'fill', label: t('layout.fill') },
                ]}
                onChange={(v) => setSizing(axis, v as 'fixed' | 'fill')}
              />
            </div>
          ))}
        </div>
      )}
      {!ignored && sizing.h === 'fill' && <LimitRow editor={editor} first={first} axis="h" />}
      {!ignored && sizing.v === 'fill' && <LimitRow editor={editor} first={first} axis="v" />}
      <label className="check-row">
        <input
          type="checkbox"
          checked={ignored}
          onChange={(event) => set('layout ignore', () => ({ layoutIgnore: event.target.checked ? true : undefined }))}
        />
        {t('layout.ignore')}
      </label>
    </div>
  );
}
