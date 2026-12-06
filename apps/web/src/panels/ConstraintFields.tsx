import { ChevronDown, ChevronRight } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  DEFAULT_CONSTRAINTS,
  H_CONSTRAINTS,
  V_CONSTRAINTS,
  type Constraints,
  type HConstraint,
  type SceneNode,
  type VConstraint,
} from '@shiba/core';
import type { Editor } from '@shiba/editor';
import { Select } from '../ui/Select';

/** 选中的对象都直接放在画框或画板里时才有约束可设 */
export function constrainable(editor: Editor, nodes: readonly SceneNode[]): boolean {
  return (
    nodes.length > 0 &&
    nodes.every((n) => {
      const parent = n.parent ? editor.store.get(n.parent) : undefined;
      return n.type !== 'artboard' && (parent?.type === 'frame' || parent?.type === 'artboard');
    })
  );
}

const constraintsOf = (node: SceneNode): Constraints => node.constraints ?? DEFAULT_CONSTRAINTS;

/**
 * 约束：一个小图（方框，四条边和中间的十字可以点）加两个下拉框。
 * 点左边是靠左，按住 Shift 再点右边是左右都靠；点中间的竖线是水平居中。上下同理。
 * 几个对象不一样时下拉框显示空白；小图上所有对象都是这样的那一条亮，只有一部分是的半亮（点的时候按第一个算）
 */
export function ConstraintFields({ editor, nodes }: { editor: Editor; nodes: readonly SceneNode[] }): ReactNode {
  const { t } = useTranslation();
  const first = constraintsOf(nodes[0]!);
  const hMixed = nodes.some((n) => constraintsOf(n).h !== first.h);
  const vMixed = nodes.some((n) => constraintsOf(n).v !== first.v);
  const hasCustom = nodes.some((n) => {
    const c = constraintsOf(n);
    return c.h !== 'left' || c.v !== 'top';
  });
  const inFrame = nodes.some((n) => {
    const parent = n.parent ? editor.store.get(n.parent) : undefined;
    return parent?.type === 'frame';
  });
  const [open, setOpen] = useState(hasCustom || inFrame);

  const hOptions = H_CONSTRAINTS.map((c) => ({ value: c, label: t(`prop.constraint_${c}`) }));
  const vOptions = V_CONSTRAINTS.map((c) => ({ value: c, label: t(`prop.constraint_${c}`) }));
  const summary = `${hMixed ? '—' : t(`prop.constraint_${first.h}`)} · ${vMixed ? '—' : t(`prop.constraint_${first.v}`)}`;

  const set = (patch: Partial<Constraints>): void => {
    editor.updateSelection('constraints', (node) => {
      const next = { ...constraintsOf(node), ...patch };
      // 靠左靠上就是默认，不写进文件
      return { constraints: next.h === 'left' && next.v === 'top' ? undefined : next };
    });
    editor.store.sealHistory();
  };

  /** 点小图上的一条边：按住 Shift 时和对边合成"两头都靠" */
  const pickH = (side: 'left' | 'right' | 'center', shift: boolean): void => {
    if (shift && side !== 'center' && (first.h === 'left' || first.h === 'right') && first.h !== side) {
      set({ h: 'leftRight' });
    } else set({ h: side });
  };
  const pickV = (side: 'top' | 'bottom' | 'center', shift: boolean): void => {
    if (shift && side !== 'center' && (first.v === 'top' || first.v === 'bottom') && first.v !== side) {
      set({ v: 'topBottom' });
    } else set({ v: side });
  };

  /** 小图上每一条：亮不亮（只算一个对象） */
  const lit = (c: Constraints) => ({
    left: c.h === 'left' || c.h === 'leftRight',
    right: c.h === 'right' || c.h === 'leftRight',
    hCenter: c.h === 'center',
    top: c.v === 'top' || c.v === 'topBottom',
    bottom: c.v === 'bottom' || c.v === 'topBottom',
    vCenter: c.v === 'center',
  });
  const on = lit(first);
  // 多选时：全都是这样的亮，有的是有的不是的半亮
  const each = nodes.map((n) => lit(constraintsOf(n)));
  const state = (key: keyof typeof on): '' | ' is-on' | ' is-some' => {
    const count = each.filter((l) => l[key]).length;
    return count === each.length ? ' is-on' : count > 0 ? ' is-some' : '';
  };
  const bar = (key: keyof typeof on, x: number, y: number, w: number, h: number, onPick: (shift: boolean) => void) => (
    <rect
      key={key}
      className={`constraint-bar${state(key)}`}
      x={x}
      y={y}
      width={w}
      height={h}
      rx={1}
      onClick={(event) => onPick(event.shiftKey)}
    />
  );

  return (
    <div className="constraint-block">
      <button type="button" className="constraint-head" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <span className="constraint-title">{t('prop.constraints')}</span>
        <span className={`constraint-summary${hasCustom ? ' is-custom' : ''}`}>{summary}</span>
        {open ? (
          <ChevronDown size={13} className="constraint-caret" />
        ) : (
          <ChevronRight size={13} className="constraint-caret" />
        )}
      </button>
      {open && (
        <div className="constraint-fields">
          <svg className="constraint-diagram" viewBox="0 0 56 56" role="group" aria-label={t('prop.constraints')}>
            <rect className="constraint-frame" x={1} y={1} width={54} height={54} rx={4} />
            <rect className="constraint-box" x={18} y={18} width={20} height={20} rx={2} />
            {/* 点中的范围比画出来的线粗一些 */}
            {bar('left', 4, 25, 12, 6, (s) => pickH('left', s))}
            {bar('right', 40, 25, 12, 6, (s) => pickH('right', s))}
            {bar('top', 25, 4, 6, 12, (s) => pickV('top', s))}
            {bar('bottom', 25, 40, 6, 12, (s) => pickV('bottom', s))}
            {bar('hCenter', 26, 20, 4, 16, () => set({ h: 'center' }))}
            {bar('vCenter', 20, 26, 16, 4, () => set({ v: 'center' }))}
          </svg>
          <div className="constraint-selects">
            <Select
              ariaLabel={t('prop.constraintH')}
              value={hMixed ? '' : first.h}
              placeholder="—"
              options={hOptions}
              onChange={(v) => set({ h: v as HConstraint })}
            />
            <Select
              ariaLabel={t('prop.constraintV')}
              value={vMixed ? '' : first.v}
              placeholder="—"
              options={vOptions}
              onChange={(v) => set({ v: v as VConstraint })}
            />
          </div>
        </div>
      )}
    </div>
  );
}
