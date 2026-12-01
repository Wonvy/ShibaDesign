import { Palette, Plus, Unlink } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  colorStyles,
  findColorStyle,
  gradientStyles,
  newStyleId,
  textStyles,
  toCssColor,
  type Color,
  type ColorStyleDef,
  type TextNode,
} from '@shiba/core';
import type { ColorTarget, Editor } from '@shiba/editor';
import { ColorField, IconButton } from '../ui/controls';
import { Menu, MenuItem } from '../ui/Menu';

/** 列表里第一个没被用过的名字，比如"颜色 3" */
export function nextStyleName(existing: readonly { name: string }[], make: (n: number) => string): string {
  const names = new Set(existing.map((s) => s.name));
  for (let n = existing.length + 1; ; n++) if (!names.has(make(n))) return make(n);
}

/** 选颜色样式的下拉菜单：套用某个样式，或者用当前的颜色新建一个并链接上 */
function ColorStyleMenu(props: {
  editor: Editor;
  target: ColorTarget;
  linked?: string;
  color: Color;
  apply?: (style: ColorStyleDef) => void;
}): ReactNode {
  const { t } = useTranslation();
  const { editor, target } = props;
  const styles = colorStyles(editor.store);
  return (
    <Menu label={t('style.pickColor')} trigger={<Palette size={14} />}>
      {(close) => (
        <>
          {styles.length === 0 && <p className="menu-hint">{t('style.noColors')}</p>}
          {styles.map((style) => (
            <MenuItem
              key={style.id}
              checked={props.linked === style.id}
              onClick={() => {
                close();
                if (props.apply) props.apply(style);
                else editor.commands.run('style.color.apply', { id: style.id, target });
              }}
            >
              <span className="menu-swatch" style={{ background: toCssColor(style.color) }} />
              {style.name}
            </MenuItem>
          ))}
          <div className="menu-separator" />
          <button
            type="button"
            className="menu-item"
            role="menuitem"
            onClick={() => {
              close();
              const name = nextStyleName(styles, (n) => t('style.colorName', { n }));
              if (props.apply) {
                // 自己处理套用的（一部分字的颜色）：先建样式，再套上
                const id = newStyleId();
                editor.commands.run('style.color.add', { id, name, color: props.color });
                props.apply({ id, name, color: props.color });
              } else editor.commands.run('style.color.add', { name, color: props.color, link: target });
            }}
          >
            <span className="menu-check">
              <Plus size={12} />
            </span>
            <span className="menu-text">{t('style.newFromColor')}</span>
          </button>
        </>
      )}
    </Menu>
  );
}

/**
 * 颜色输入，带颜色样式：链接了样式时显示样式的名字和断开按钮，没链接时是普通的颜色输入。
 * 两种情况都可以从菜单里换一个样式或者新建样式。
 */
export function ColorStyleField(props: {
  editor: Editor;
  target: ColorTarget;
  label: string;
  value: Color;
  /** 链接的样式 id */
  linked?: string;
  /** 能不能在颜色框里改透明度 */
  alpha?: boolean;
  onChange: (color: Color) => void;
  onCommit: () => void;
  /** 自己处理套用、断开（一部分字的颜色链接样式时）；不给时按 target 套在选中对象的填充、描边上 */
  apply?: (style: ColorStyleDef) => void;
  detach?: () => void;
}): ReactNode {
  const { t } = useTranslation();
  const { editor, target } = props;
  const style = findColorStyle(editor.store, props.linked);
  if (style) {
    return (
      <>
        <span className="style-chip" title={t('style.linkedTo', { name: style.name })}>
          <span className="menu-swatch" style={{ background: toCssColor(style.color) }} />
          <span className="style-chip-name">{style.name}</span>
        </span>
        <ColorStyleMenu editor={editor} target={target} linked={style.id} color={style.color} apply={props.apply} />
        <IconButton
          title={t('style.detach')}
          onClick={() => (props.detach ? props.detach() : editor.commands.run('style.color.detach', { target }))}
        >
          <Unlink size={14} />
        </IconButton>
      </>
    );
  }
  return (
    <>
      <ColorField
        label={props.label}
        value={props.value}
        alpha={props.alpha}
        onChange={props.onChange}
        onCommit={props.onCommit}
      />
      <ColorStyleMenu editor={editor} target={target} color={props.value} apply={props.apply} />
    </>
  );
}

/** 文本面板顶上的文字样式：选一个套用（选"无"断开），或者用这段文字新建一个 */
export function TextStyleRow({
  editor,
  node,
  compact,
}: {
  editor: Editor;
  node: TextNode;
  compact?: boolean;
}): ReactNode {
  const { t } = useTranslation();
  const styles = textStyles(editor.store);
  const linked = styles.some((s) => s.id === node.textStyle) ? node.textStyle! : '';
  const select = (
    <select
      className="select"
      aria-label={t('style.textStyle')}
      value={linked}
      onChange={(e) => {
        if (e.target.value) editor.commands.run('style.text.apply', { id: e.target.value });
        else editor.commands.run('style.text.detach');
      }}
    >
      <option value="">{t('style.none')}</option>
      {styles.map((style) => (
        <option key={style.id} value={style.id}>
          {style.name}
        </option>
      ))}
    </select>
  );
  const createBtn = (
    <IconButton
      title={t('style.newFromText')}
      onClick={() =>
        editor.commands.run('style.text.add', {
          name: nextStyleName(styles, (n) => t('style.textName', { n })),
          link: true,
        })
      }
    >
      <Plus size={14} />
    </IconButton>
  );
  if (compact) {
    return (
      <div className="text-inline-row">
        <span className="text-row-label">{t('text.styleShort')}</span>
        <div className="text-style-compact">
          {select}
          {createBtn}
        </div>
      </div>
    );
  }
  return (
    <div className="prop-row">
      <span className="prop-label">{t('style.textStyle')}</span>
      <div className="prop-controls">
        {select}
        {createBtn}
      </div>
    </div>
  );
}

/** 渐变填充上面的渐变样式：选一个套用（选"无"断开），或者用现在的渐变新建一个 */
export function GradientStyleRow({ editor, linked }: { editor: Editor; linked?: string }): ReactNode {
  const { t } = useTranslation();
  const styles = gradientStyles(editor.store);
  const value = styles.some((s) => s.id === linked) ? linked! : '';
  return (
    <div className="prop-row">
      <span className="prop-label">{t('style.gradientStyle')}</span>
      <div className="prop-controls">
        <select
          className="select"
          aria-label={t('style.gradientStyle')}
          value={value}
          onChange={(e) => {
            if (e.target.value) editor.commands.run('style.gradient.apply', { id: e.target.value });
            else editor.commands.run('style.gradient.detach');
          }}
        >
          <option value="">{t('style.none')}</option>
          {styles.map((style) => (
            <option key={style.id} value={style.id}>
              {style.name}
            </option>
          ))}
        </select>
        <IconButton
          title={t('style.newFromGradient')}
          onClick={() =>
            editor.commands.run('style.gradient.add', {
              name: nextStyleName(styles, (n) => t('style.gradientName', { n })),
            })
          }
        >
          <Plus size={14} />
        </IconButton>
      </div>
    </div>
  );
}
