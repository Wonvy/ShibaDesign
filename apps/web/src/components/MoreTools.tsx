import {
  AlignCenterHorizontal,
  AlignCenterVertical,
  AlignEndHorizontal,
  AlignEndVertical,
  AlignHorizontalDistributeCenter,
  AlignStartHorizontal,
  AlignStartVertical,
  AlignVerticalDistributeCenter,
  ArrowLeftRight,
  CaseSensitive,
  Component,
  Ellipsis,
  Expand,
  FlipHorizontal2,
  FlipVertical2,
  Group,
  ImagePlus,
  MoveHorizontal,
  MoveVertical,
  Replace,
  Spline,
  SquareDashed,
  SquarePlus,
  SquaresExclude,
  SquaresIntersect,
  SquaresSubtract,
  SquaresUnite,
  Ungroup,
  type LucideIcon,
} from 'lucide-react';
import { useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useEditor, useEditorState } from '../editor/context';
import { labelKeyFor } from '../menus/labels';
import { toolbarItems } from '../toolbar';
import { useHoverPopup } from '../ui/hover-popup';
import { formatShortcut } from '../ui/shortcut';

/** 面板里的一格：一个命令（带参数），图标和名字 */
interface MoreItem {
  command: string;
  args?: unknown;
  icon: LucideIcon;
  /** 名字的语言包键；不给时按命令查（menus/labels.ts） */
  labelKey?: string;
}

/** 插入和对象：放图片、新建画板、编组、组件、蒙版、布尔、轮廓、翻转 */
const OBJECT_ITEMS: readonly MoreItem[] = [
  { command: 'image.pick', icon: ImagePlus },
  { command: 'artboard.add', icon: SquarePlus, labelKey: 'menu.newArtboard' },
  { command: 'group.create', icon: Group },
  { command: 'group.release', icon: Ungroup },
  { command: 'component.create', icon: Component },
  { command: 'mask.create', icon: SquareDashed },
  { command: 'boolean.create', args: 'union', icon: SquaresUnite },
  { command: 'boolean.create', args: 'subtract', icon: SquaresSubtract },
  { command: 'boolean.create', args: 'intersect', icon: SquaresIntersect },
  { command: 'boolean.create', args: 'exclude', icon: SquaresExclude },
  { command: 'path.outlineStroke', icon: Spline },
  { command: 'text.outline', icon: CaseSensitive },
  { command: 'arrange.flip', args: 'horizontal', icon: FlipHorizontal2 },
  { command: 'arrange.flip', args: 'vertical', icon: FlipVertical2 },
  { command: 'arrange.matchSize', args: 'width', icon: MoveHorizontal },
  { command: 'arrange.matchSize', args: 'height', icon: MoveVertical },
  { command: 'arrange.matchSize', args: 'both', icon: Expand },
  { command: 'arrange.swapPosition', icon: ArrowLeftRight },
  { command: 'arrange.swapText', icon: Replace },
];

/** 对齐和分布 */
const ALIGN_ITEMS: readonly MoreItem[] = [
  { command: 'arrange.align', args: 'left', icon: AlignStartVertical },
  { command: 'arrange.align', args: 'hcenter', icon: AlignCenterVertical },
  { command: 'arrange.align', args: 'right', icon: AlignEndVertical },
  { command: 'arrange.align', args: 'top', icon: AlignStartHorizontal },
  { command: 'arrange.align', args: 'vcenter', icon: AlignCenterHorizontal },
  { command: 'arrange.align', args: 'bottom', icon: AlignEndHorizontal },
  { command: 'arrange.distribute', args: 'hspacing', icon: AlignHorizontalDistributeCenter },
  { command: 'arrange.distribute', args: 'vspacing', icon: AlignVerticalDistributeCenter },
];

/**
 * 工具栏最后的"更多"：鼠标停上去弹出一个大面板（离开一会儿收回去，点一下也能开，ui/hover-popup.ts），
 * 一格一格排着：全部的绘图工具（工具栏上同一组的只显示一个，这里全摆出来）、插入和对象的操作、对齐和分布。
 * 现在用不了的（比如没选中东西时的对齐）变灰；名字和快捷键在按钮的提示里。面板朝画布里面展开（见 styles.css）
 */
export function MoreTools(): ReactNode {
  const { t } = useTranslation();
  const rootRef = useRef<HTMLDivElement>(null);
  const popup = useHoverPopup(rootRef);

  return (
    <div className="more-tools" ref={rootRef} {...popup.hoverProps}>
      <button
        type="button"
        className={`icon-btn${popup.open ? ' is-active' : ''}`}
        title={t('toolbar.more')}
        aria-label={t('toolbar.more')}
        aria-haspopup="dialog"
        aria-expanded={popup.open}
        onClick={popup.onTriggerClick}
      >
        <Ellipsis size={16} />
      </button>
      {popup.open && <MoreToolsPanel onDone={popup.close} focusFirst={popup.viaKeyboard} />}
    </div>
  );
}

function MoreToolsPanel(props: { onDone: () => void; focusFirst: boolean }): ReactNode {
  const { t } = useTranslation();
  const editor = useEditor();
  const tool = useEditorState((s) => s.tool);
  // 选区变了，哪些能用跟着变
  useEditorState((s) => s.selection);
  useEditorState((s) => s.docVersion);

  const titleOf = (label: string, shortcut: string | undefined): string =>
    shortcut ? `${label} (${formatShortcut(shortcut)})` : label;

  const tile = (key: string, Icon: LucideIcon, label: string, title: string, run: () => void, extra = {}) => (
    <button
      key={key}
      type="button"
      className="more-tools-item"
      title={title}
      onClick={() => {
        run();
        props.onDone();
      }}
      {...extra}
    >
      <Icon size={18} />
      <span>{label}</span>
    </button>
  );

  const commandTiles = (items: readonly MoreItem[]): ReactNode[] =>
    items.map((item) => {
      const label = t(item.labelKey ?? labelKeyFor(item.command, item.args) ?? item.command);
      return tile(
        `${item.command}:${JSON.stringify(item.args)}`,
        item.icon,
        label,
        titleOf(label, editor.keymap.keyFor(item.command, item.args)),
        () => editor.commands.run(item.command, item.args),
        { disabled: !editor.commands.canRun(item.command, item.args) },
      );
    });

  return (
    <div
      className="more-tools-panel"
      role="dialog"
      aria-label={t('toolbar.more')}
      ref={(element) => {
        if (element && props.focusFirst) element.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
      }}
    >
      <h3 className="more-tools-heading">{t('toolbar.sectionTools')}</h3>
      <div className="more-tools-grid">
        {toolbarItems.map((item) => {
          const label = t(item.labelKey);
          return tile(
            item.tool,
            item.icon,
            label,
            titleOf(label, editor.keymap.keyFor('tool.set', item.tool)),
            () => editor.commands.run('tool.set', item.tool),
            {
              className: `more-tools-item${tool === item.tool ? ' is-active' : ''}`,
              'aria-pressed': tool === item.tool,
            },
          );
        })}
      </div>
      <h3 className="more-tools-heading">{t('toolbar.sectionObject')}</h3>
      <div className="more-tools-grid">{commandTiles(OBJECT_ITEMS)}</div>
      <h3 className="more-tools-heading">{t('toolbar.sectionAlign')}</h3>
      <div className="more-tools-grid">{commandTiles(ALIGN_ITEMS)}</div>
    </div>
  );
}
