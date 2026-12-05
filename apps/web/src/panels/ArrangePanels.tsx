import {
  AlignCenterHorizontal,
  ArrowLeftRight,
  Expand,
  MoveHorizontal,
  MoveVertical,
  Replace,
  AlignCenterVertical,
  AlignEndHorizontal,
  AlignEndVertical,
  AlignHorizontalSpaceAround,
  AlignHorizontalSpaceBetween,
  AlignStartHorizontal,
  AlignStartVertical,
  AlignVerticalSpaceAround,
  AlignVerticalSpaceBetween,
  ArrowDown,
  ArrowUp,
  BringToFront,
  Crop,
  Frame,
  Group,
  Hash,
  Scissors,
  SendToBack,
  SquareSplitHorizontal,
  SquaresExclude,
  SquaresIntersect,
  SquaresSubtract,
  SquaresUnite,
  SquareDashed,
  Ungroup,
  type LucideIcon,
} from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { MASK_MODES, type AlignMode, type BooleanOp, type DistributeMode } from '@shiba/core';
import type { OrderMode } from '@shiba/editor';
import { IconButton, NumberField } from '../ui/controls';
import { formatShortcut } from '../ui/shortcut';
import { useEditorState } from '../editor/context';
import { displayName } from '../names';
import type { PanelProps } from './registry';

const ALIGN: { mode: AlignMode; icon: LucideIcon }[] = [
  { mode: 'left', icon: AlignStartVertical },
  { mode: 'hcenter', icon: AlignCenterVertical },
  { mode: 'right', icon: AlignEndVertical },
  { mode: 'top', icon: AlignStartHorizontal },
  { mode: 'vcenter', icon: AlignCenterHorizontal },
  { mode: 'bottom', icon: AlignEndHorizontal },
];

const DISTRIBUTE: { mode: DistributeMode; icon: LucideIcon }[] = [
  { mode: 'hspacing', icon: AlignHorizontalSpaceAround },
  { mode: 'vspacing', icon: AlignVerticalSpaceAround },
];

const DISTRIBUTE_GAP: { axis: 'x' | 'y'; icon: LucideIcon }[] = [
  { axis: 'x', icon: AlignHorizontalSpaceBetween },
  { axis: 'y', icon: AlignVerticalSpaceBetween },
];

/** 按固定间距分布用的间距：只在这次打开里记着（和 Illustrator 的对齐面板一样，不进文档） */
let lastGap = 0;

const ORDER: { mode: OrderMode; icon: LucideIcon }[] = [
  { mode: 'front', icon: BringToFront },
  { mode: 'forward', icon: ArrowUp },
  { mode: 'backward', icon: ArrowDown },
  { mode: 'back', icon: SendToBack },
];

const BOOLEAN: { op: BooleanOp; icon: LucideIcon }[] = [
  { op: 'union', icon: SquaresUnite },
  { op: 'subtract', icon: SquaresSubtract },
  { op: 'intersect', icon: SquaresIntersect },
  { op: 'exclude', icon: SquaresExclude },
];

/** 统一大小、交换的按钮 */
const MATCH: { command: string; args?: unknown; labelKey: string; icon: LucideIcon }[] = [
  { command: 'arrange.matchSize', args: 'width', labelKey: 'arrange.matchWidth', icon: MoveHorizontal },
  { command: 'arrange.matchSize', args: 'height', labelKey: 'arrange.matchHeight', icon: MoveVertical },
  { command: 'arrange.matchSize', args: 'both', labelKey: 'arrange.matchSize', icon: Expand },
];

const SWAP: { command: string; labelKey: string; icon: LucideIcon }[] = [
  { command: 'arrange.swapPosition', labelKey: 'arrange.swapPosition', icon: ArrowLeftRight },
  { command: 'arrange.swapText', labelKey: 'arrange.swapText', icon: Replace },
];

/**
 * 属性栏最上面的"排列"：一行一类，左边写着这一行是什么。
 * - 对齐：六个方向；后面两个开关是"对齐到画框"和"按视觉边界"
 * - 分布：等间距分布（三个以上），按固定间距分布（填间距）
 * - 统一与交换：统一宽度、高度、大小（以第一个选中的或对齐基准为准），交换两个对象的位置、两个文本的字
 * - 层序：置顶到置底，编组、取消编组、用画框包起来（以前是单独收起来的"层序"一节）
 * 选一个对象时只有对齐和层序；最后一行是对齐基准、锚点对齐的提示
 */
export function ArrangePanel({ editor, nodes }: PanelProps): ReactNode {
  const { t } = useTranslation();
  const toContainer = useEditorState((s) => s.view.alignToContainer);
  const visual = useEditorState((s) => s.view.alignVisual);
  const keyId = useEditorState((s) => s.keyObject);
  // 直接选择工具里选中了两个以上的锚点时，对齐按钮对齐的是锚点
  const anchors = useEditorState((s) => (s.tool === 'direct' ? s.pickedAnchors : 0));
  const [gap, setGap] = useState(lastGap);
  const key = keyId ? editor.store.get(keyId) : undefined;
  const many = nodes.length > 1;
  const orderable = nodes.some((n) => n.type !== 'artboard');
  const run = (command: string, args?: unknown) => () => editor.commands.run(command, args);
  const can = (command: string, args?: unknown) => editor.commands.canRun(command, args);

  return (
    <div className="arrange-grid">
      <span className="arrange-label">{t('arrange.rowAlign')}</span>
      <div className="button-row align-row">
        {ALIGN.map(({ mode, icon: Icon }) => (
          <IconButton
            key={mode}
            title={t(`align.${mode}`)}
            disabled={!can('arrange.align', mode)}
            onClick={run('arrange.align', mode)}
          >
            <Icon size={16} />
          </IconButton>
        ))}
        <span className="row-divider" />
        <IconButton
          title={t(toContainer ? 'align.toContainerOn' : 'align.toContainerOff')}
          active={toContainer}
          onClick={run('view.toggle', 'alignToContainer')}
        >
          <Frame size={16} />
        </IconButton>
        <IconButton
          title={t(visual ? 'align.visualOn' : 'align.visualOff')}
          active={visual}
          onClick={run('view.toggle', 'alignVisual')}
        >
          <SquareDashed size={16} />
        </IconButton>
      </div>

      {(many || anchors >= 2) && (
        <>
          <span className="arrange-label">{t('arrange.rowDistribute')}</span>
          <div className="button-row align-row">
            {DISTRIBUTE.map(({ mode, icon: Icon }) => (
              <IconButton
                key={mode}
                title={t(`distribute.${mode}`)}
                disabled={!can('arrange.distribute', mode)}
                onClick={run('arrange.distribute', mode)}
              >
                <Icon size={16} />
              </IconButton>
            ))}
            {many && (
              <>
                <span className="row-divider" />
                <span className="arrange-gap">
                  <NumberField
                    label={t('distribute.gap')}
                    value={gap}
                    onCommit={(value) => {
                      lastGap = value;
                      setGap(value);
                    }}
                  />
                </span>
                {DISTRIBUTE_GAP.map(({ axis, icon: Icon }) => (
                  <IconButton
                    key={axis}
                    title={t(axis === 'x' ? 'distribute.hgap' : 'distribute.vgap')}
                    disabled={!can('arrange.distributeGap', { axis, gap })}
                    onClick={run('arrange.distributeGap', { axis, gap })}
                  >
                    <Icon size={16} />
                  </IconButton>
                ))}
              </>
            )}
          </div>
        </>
      )}

      {many && (
        <>
          <span className="arrange-label">{t('arrange.rowMatch')}</span>
          <div className="button-row align-row">
            {MATCH.map(({ command, args, labelKey, icon: Icon }) => (
              <IconButton
                key={labelKey}
                title={`${t(labelKey)} · ${t('arrange.matchHint')}`}
                disabled={!can(command, args)}
                onClick={run(command, args)}
              >
                <Icon size={16} />
              </IconButton>
            ))}
            <span className="row-divider" />
            {SWAP.map(({ command, labelKey, icon: Icon }) => (
              <IconButton key={command} title={t(labelKey)} disabled={!can(command)} onClick={run(command)}>
                <Icon size={16} />
              </IconButton>
            ))}
          </div>
        </>
      )}

      {orderable && (
        <>
          <span className="arrange-label">{t('arrange.rowOrder')}</span>
          <div className="button-row align-row">
            {ORDER.map(({ mode, icon: Icon }) => (
              <IconButton
                key={mode}
                title={withKey(editor, t(`order.${mode}`), 'arrange.order', mode)}
                disabled={!can('arrange.order', mode)}
                onClick={run('arrange.order', mode)}
              >
                <Icon size={16} />
              </IconButton>
            ))}
            <span className="row-divider" />
            <IconButton
              title={withKey(editor, t('group.create'), 'group.create')}
              disabled={!can('group.create')}
              onClick={run('group.create')}
            >
              <Group size={16} />
            </IconButton>
            <IconButton
              title={withKey(editor, t('group.release'), 'group.release')}
              disabled={!can('group.release')}
              onClick={run('group.release')}
            >
              <Ungroup size={16} />
            </IconButton>
            <IconButton
              title={withKey(editor, t('frame.wrap'), 'frame.wrap')}
              disabled={!can('frame.wrap')}
              onClick={run('frame.wrap')}
            >
              <Hash size={16} />
            </IconButton>
          </div>
        </>
      )}

      {anchors >= 2 ? (
        <p className="menu-hint key-object-hint arrange-hint">{t('align.anchors', { count: anchors })}</p>
      ) : key ? (
        <p className="menu-hint key-object-hint arrange-hint">
          {t('align.keyObjectIs', { name: displayName(key, t, editor.store) })}{' '}
          <button type="button" className="text-btn text-btn-small" onClick={() => editor.setKeyObject(null)}>
            {t('align.keyObjectClearShort')}
          </button>
        </p>
      ) : (
        many && <p className="menu-hint key-object-hint arrange-hint">{t('align.keyObjectHint')}</p>
      )}
    </div>
  );
}

/** 在提示文字后面附上快捷键 */
function withKey(editor: PanelProps['editor'], label: string, command: string, args?: unknown): string {
  const key = editor.keymap.keyFor(command, args);
  return key ? `${label} (${formatShortcut(key)})` : label;
}

/**
 * 布尔运算。选中多个形状时，按钮把它们编成布尔组；
 * 选中一个已有的布尔组时，按钮切换它的运算类型，当前类型高亮。
 */
export function BooleanPanel({ editor, nodes }: PanelProps): ReactNode {
  const { t } = useTranslation();
  const only = nodes.length === 1 ? nodes[0] : undefined;
  const existing = only?.type === 'boolean' ? only : null;
  const command = existing ? 'boolean.setOp' : 'boolean.create';
  return (
    <div className="button-row">
      {BOOLEAN.map(({ op, icon: Icon }) => (
        <IconButton
          key={op}
          title={t(`boolean.${op}`)}
          active={existing?.op === op}
          disabled={!editor.commands.canRun(command, op)}
          onClick={() => editor.commands.run(command, op)}
        >
          <Icon size={16} />
        </IconButton>
      ))}
      <span className="row-divider" />
      {/* 分割、修边：换成一块块钢笔路径（不能再改回去），所以和上面四个非破坏的运算分开放 */}
      <IconButton
        title={t('boolean.divideHint')}
        disabled={!editor.commands.canRun('boolean.divide')}
        onClick={() => editor.commands.run('boolean.divide')}
      >
        <SquareSplitHorizontal size={16} />
      </IconButton>
      <IconButton
        title={t('boolean.trimHint')}
        disabled={!editor.commands.canRun('boolean.trim')}
        onClick={() => editor.commands.run('boolean.trim')}
      >
        <Scissors size={16} />
      </IconButton>
      <span className="row-divider" />
      <IconButton
        title={t('boolean.release')}
        disabled={!editor.commands.canRun('boolean.release')}
        onClick={() => editor.commands.run('boolean.release')}
      >
        <Ungroup size={16} />
      </IconButton>
    </div>
  );
}

/**
 * 蒙版：选了两个以上的对象时可以创建（最上面的那个当蒙版）；选中蒙版组时可以换模式或者释放
 */
export function MaskPanel({ editor, nodes }: PanelProps): ReactNode {
  const { t } = useTranslation();
  const only = nodes.length === 1 ? nodes[0] : undefined;
  const group = only?.type === 'group' && only.mask ? only : null;
  if (!group) {
    return (
      <div className="mask-panel">
        <button
          type="button"
          className="text-btn mask-create"
          disabled={!editor.commands.canRun('mask.create')}
          onClick={() => editor.commands.run('mask.create')}
        >
          <Crop size={14} />
          {t('mask.create')}
        </button>
        <p className="menu-hint">{t('mask.createHint')}</p>
      </div>
    );
  }
  return (
    <div className="mask-panel">
      <div className="button-row align-row">
        <div className="segmented segmented-small" role="radiogroup" aria-label={t('panel.mask')}>
          {MASK_MODES.map((mode) => (
            <button
              key={mode}
              type="button"
              role="radio"
              aria-checked={group.mask === mode}
              className={group.mask === mode ? 'is-active' : ''}
              title={t(`mask.${mode}Hint`)}
              onClick={() => editor.commands.run('mask.setMode', mode)}
            >
              {t(`mask.${mode}`)}
            </button>
          ))}
        </div>
        <span className="row-divider" />
        <IconButton title={t('mask.release')} onClick={() => editor.commands.run('mask.release')}>
          <Ungroup size={16} />
        </IconButton>
      </div>
      <p className="menu-hint">{t(`mask.${group.mask}Hint`)}</p>
    </div>
  );
}
