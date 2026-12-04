import { Crosshair, LayoutGrid as GridIcon, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { Suspense, lazy, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import {
  activeModeOf,
  aliasKey,
  colorStyles,
  componentSetOf,
  components,
  variantsOf,
  effectStyles,
  gradientCss,
  gradientStyles,
  gridStyles,
  type LayoutGrid,
  rgba,
  textStyles,
  toHex,
  type ColorStyleDef,
  type Effect,
  type GroupNode,
  type SceneNode,
  type TextStyleDef,
} from '@shiba/core';
import { libraryNames, selectionColor, type Editor } from '@shiba/editor';
import { importLibraryFile } from '../files';
import { useEditor, useEditorState, useSelectedNodes } from '../editor/context';
import { openPanelMenu } from '../menus/context';
import { ColorSwatch } from '../ui/controls';
import { onAssetRenameRequest } from '../ui/rename';
import { displayName } from '../names';
import { nextStyleName as nextName } from '../panels/StylePickers';
import { StyleList } from './StyleList';
import { ModeSwatches, VariablesSection } from './VariablesSection';
import { putBitmap, queueThumbnail, subtreeStamp, useNearViewport } from '../ui/thumbnails';

/** 拖组件到画布上时 dataTransfer 里用的类型，CanvasHost 认这个 */
export const COMPONENT_DRAG_TYPE = 'application/x-shiba-component';
/** 从图标库拖到画布上的图标名 */
export const ICON_DRAG_TYPE = 'application/x-shiba-icon';

/** 图标库用到时才加载（两千多个图标的索引不放进主包） */
const IconLibrary = lazy(() => import('./IconLibrary'));

const THUMB_SIZE = 72;
const THUMB_DELAY = 150;

/**
 * 主组件的小缩略图：只在这个组件里的东西改了时重画（subtreeStamp），滚到附近才画，排队空闲时画（ui/thumbnails.ts）
 */
function ComponentThumb({ id }: { id: string }): ReactNode {
  const editor = useEditor();
  const version = useEditorState((s) => s.docVersion);
  const resourceEpoch = useEditorState((s) => s.resourceEpoch);
  const ref = useRef<HTMLCanvasElement>(null);
  const boxRef = useRef<HTMLSpanElement>(null);
  const near = useNearViewport(boxRef);
  const drawn = useRef<string | null>(null);
  const stamp = useMemo(() => subtreeStamp(editor.store, id), [editor, id, version]);
  useEffect(() => {
    if (!near) return;
    const key = `${stamp}|${resourceEpoch}`;
    if (drawn.current === key) return;
    return queueThumbnail(
      `component:${id}`,
      () => {
        const canvas = ref.current;
        if (!canvas) return;
        putBitmap(canvas, editor.renderThumbnail(id, THUMB_SIZE, THUMB_SIZE));
        drawn.current = key;
      },
      { delay: drawn.current === null ? 0 : THUMB_DELAY, visible: () => near },
    );
  }, [editor, id, stamp, resourceEpoch, near]);
  return (
    <span className="asset-thumb-box" ref={boxRef}>
      <canvas ref={ref} />
    </span>
  );
}

/** 可以双击改名的名字；右键菜单的"重命名"按 id 发请求（requestAssetRename），也进入改名状态 */
function EditableName(props: {
  id: string;
  value: string;
  title: string;
  onClick?: () => void;
  onRename: (name: string) => void;
}): ReactNode {
  const [editing, setEditing] = useState(false);
  const { id } = props;
  useEffect(() => onAssetRenameRequest(id, () => setEditing(true)), [id]);
  if (editing) {
    return (
      <input
        className="field-input layer-rename"
        defaultValue={props.value}
        autoFocus
        aria-label={props.title}
        onFocus={(e) => e.target.select()}
        onBlur={(e) => {
          setEditing(false);
          const name = e.target.value.trim();
          if (name && name !== props.value) props.onRename(name);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur();
          if (e.key === 'Escape') setEditing(false);
        }}
      />
    );
  }
  return (
    <button
      type="button"
      className="layer-main"
      title={props.title}
      onClick={props.onClick}
      onDoubleClick={() => setEditing(true)}
    >
      <span className="layer-name">{props.value}</span>
    </button>
  );
}

/** 色块：点开颜色选择器改颜色样式（能改透明度）。拖动的整个过程是一步撤销 */
function StyleSwatch({ editor, style }: { editor: Editor; style: ColorStyleDef }): ReactNode {
  const { t } = useTranslation();
  const [mergeKey] = useState(() => editor.newMergeKey('color-style'));
  return (
    <ColorSwatch
      className="style-swatch"
      label={`${t('style.editColor')}: ${style.name}`}
      value={style.color}
      alpha
      onChange={(color) => editor.commands.run('style.color.update', { id: style.id, color, mergeKey })}
      onCommit={() => editor.store.sealHistory()}
    />
  );
}

/** 文字样式的一行说明：字体、字号/行高 */
function textMeta(style: TextStyleDef['style']): string {
  return `${style.fontFamily.latin} · ${style.fontSize}/${style.lineHeight}`;
}

/**
 * 资源：文档里的主组件、颜色样式、文字样式。
 * 单击组件放一个实例到画布中间，也可以拖到画布上；单击样式套用到选中的对象；双击名字改名。
 */
export function AssetsPanel(): ReactNode {
  const editor = useEditor();
  const { t } = useTranslation();
  const version = useEditorState((s) => s.docVersion);
  const selected = useSelectedNodes();
  const { store } = editor;
  // 变体集只列一行（名字是集的名字，放的是第一个变体）
  const mains = useMemo(() => {
    const out: { main: GroupNode; set: SceneNode | null; count: number }[] = [];
    const seen = new Set<string>();
    for (const main of components(store)) {
      const set = componentSetOf(store, main);
      if (!set) out.push({ main, set: null, count: 0 });
      else if (!seen.has(set.id)) {
        seen.add(set.id);
        out.push({ main, set, count: variantsOf(store, set.id).length });
      }
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store, version]);
  const colors = colorStyles(store);
  // 当前模式下引用了别的样式的，名字后面写"→ 被引用的"
  const aliasOf = (style: ColorStyleDef): string | undefined => {
    const root = store.root;
    if (root.type !== 'page' || !style.aliases) return undefined;
    const target = style.aliases[aliasKey(root, activeModeOf(root))];
    return colors.find((s) => s.id === target)?.name;
  };
  const texts = textStyles(store);
  const fx = effectStyles(store);
  const gradients = gradientStyles(store);
  const grids = gridStyles(store);
  const libraries = libraryNames(editor);
  const hasGradient = selected.some((n) => n.type !== 'text' && 'fill' in n && n.fill?.type === 'gradient');
  const hasEffects = selected.some((n) => (n.effects?.length ?? 0) > 0);
  const hasGrids = selected.some(
    (n) => (n.type === 'artboard' || n.type === 'frame') && (n.layoutGrids?.length ?? 0) > 0,
  );
  const gridHost = selected.some((n) => n.type === 'artboard' || n.type === 'frame');
  const hasSelection = selected.length > 0;
  const hasText = selected.some((n) => n.type === 'text');

  const rename = (node: SceneNode, name: string): void => {
    store.transact('rename', (tx) => tx.update(node.id, { name }));
    store.sealHistory();
  };

  const addColor = (): void => {
    const name = nextName(colors, (n) => t('style.colorName', { n }));
    const color = selectionColor(editor, 'fill');
    editor.commands.run('style.color.add', {
      name,
      color: color ?? rgba(0.15, 0.39, 0.92),
      link: color ? 'fill' : undefined,
    });
  };

  const addEffect = (): void => {
    editor.commands.run('style.effect.add', { name: nextName(fx, (n) => t('style.effectName', { n })) });
  };

  const addGrid = (): void => {
    editor.commands.run('style.grid.add', { name: nextName(grids, (n) => t('style.gridName', { n })) });
  };

  const addGradient = (): void => {
    editor.commands.run('style.gradient.add', { name: nextName(gradients, (n) => t('style.gradientName', { n })) });
  };

  const addText = (): void => {
    editor.commands.run('style.text.add', { name: nextName(texts, (n) => t('style.textName', { n })), link: true });
  };

  return (
    <div className="panel-body assets" role="tabpanel">
      <section className="asset-section">
        <h3 className="asset-heading">
          {t('component.title')}
          <button
            type="button"
            className="icon-btn"
            title={t('component.create')}
            aria-label={t('component.create')}
            disabled={!editor.commands.canRun('component.create')}
            onClick={() => editor.commands.run('component.create')}
          >
            <Plus size={14} />
          </button>
        </h3>
        {mains.length === 0 && <p className="empty-note">{t('component.empty')}</p>}
        {mains.map(({ main, set, count }) => {
          const named = set ?? main;
          const name = displayName(named, t);
          return (
            <div
              key={named.id}
              className="layer-row asset-row is-component"
              onContextMenu={(event) => openPanelMenu(event, editor, 'asset.component', main.id)}
              draggable
              title={t('component.placeHint')}
              onDragStart={(e) => {
                e.dataTransfer.setData(COMPONENT_DRAG_TYPE, main.id);
                e.dataTransfer.effectAllowed = 'copy';
              }}
            >
              <ComponentThumb id={main.id} />
              <EditableName
                id={named.id}
                value={name}
                title={
                  set ? `${t('component.variants', { count })} · ${t('component.placeHint')}` : t('component.placeHint')
                }
                onClick={() => editor.commands.run('component.place', { componentId: main.id })}
                onRename={(value) => rename(named, value)}
              />
              <button
                type="button"
                className="layer-eye"
                title={t('component.goToMain')}
                aria-label={`${t('component.goToMain')}: ${name}`}
                onClick={() => editor.reveal(named.id)}
              >
                <Crosshair size={14} />
              </button>
            </div>
          );
        })}
      </section>

      <VariablesSection editor={editor} />

      <section className="asset-section">
        <h3 className="asset-heading">
          {t('style.colors')}
          <button
            type="button"
            className="icon-btn"
            title={t('style.addColor')}
            aria-label={t('style.addColor')}
            onClick={addColor}
          >
            <Plus size={14} />
          </button>
        </h3>
        {colors.length === 0 && <p className="empty-note">{t('style.noColors')}</p>}
        <StyleList
          editor={editor}
          kind="color"
          items={colors}
          row={(style, label, rename) => (
            <div
              key={style.id}
              className="layer-row asset-row"
              onContextMenu={(event) => openPanelMenu(event, editor, 'asset.colorStyle', style.id)}
            >
              <StyleSwatch editor={editor} style={style} />
              <ModeSwatches editor={editor} style={style} />
              <EditableName
                id={style.id}
                value={label}
                title={hasSelection ? t('style.applyHint') : t('style.renameHint')}
                onClick={() =>
                  hasSelection && editor.commands.run('style.color.apply', { id: style.id, target: 'fill' })
                }
                onRename={(name) => editor.commands.run('style.color.update', { id: style.id, name: rename(name) })}
              />
              <span className="asset-meta">
                {style.role && <span className="style-role">{t(`style.colorRole.${style.role}`)}</span>}
                {/* 引用了别的样式时写被引用的名字（颜色就是它的），不写色值 */}
                {aliasOf(style) ? (
                  <span title={t('style.aliasHint')}>→ {aliasOf(style)}</span>
                ) : (
                  <>
                    {toHex(style.color).slice(1).toUpperCase()}
                    {style.color.a < 1 && ` ${Math.round(style.color.a * 100)}%`}
                  </>
                )}
              </span>
              <button
                type="button"
                className="layer-eye"
                title={t('style.delete')}
                aria-label={`${t('style.delete')}: ${style.name}`}
                onClick={() => editor.commands.run('style.color.remove', { id: style.id })}
              >
                <Trash2 size={13} />
              </button>
            </div>
          )}
        />
      </section>

      <section className="asset-section">
        <h3 className="asset-heading">
          {t('style.texts')}
          <button
            type="button"
            className="icon-btn"
            title={hasText ? t('style.addText') : t('style.addTextHint')}
            aria-label={t('style.addText')}
            disabled={!hasText}
            onClick={addText}
          >
            <Plus size={14} />
          </button>
        </h3>
        {texts.length === 0 && <p className="empty-note">{t('style.noTexts')}</p>}
        <StyleList
          editor={editor}
          kind="text"
          items={texts}
          row={(style, label, rename) => (
            <div
              key={style.id}
              className="layer-row asset-row text-style-row"
              onContextMenu={(event) => openPanelMenu(event, editor, 'asset.textStyle', style.id)}
            >
              <span
                className="text-style-sample"
                aria-hidden="true"
                style={{
                  fontWeight: style.style.fontWeight,
                  fontStyle: style.style.italic ? 'italic' : undefined,
                }}
              >
                Aa
              </span>
              <EditableName
                id={style.id}
                value={label}
                title={hasText ? t('style.applyHint') : t('style.renameHint')}
                onClick={() => hasText && editor.commands.run('style.text.apply', { id: style.id })}
                onRename={(name) => editor.commands.run('style.text.update', { id: style.id, name: rename(name) })}
              />
              <span className="asset-meta">
                {style.role && <span className="style-role">{t(`style.textRole.${style.role}`)}</span>}
                {textMeta(style.style)}
              </span>
              <button
                type="button"
                className="layer-eye"
                title={t('style.redefine')}
                aria-label={`${t('style.redefine')}: ${style.name}`}
                disabled={!hasText}
                onClick={() => editor.commands.run('style.text.redefine', { id: style.id })}
              >
                <RefreshCw size={13} />
              </button>
              <button
                type="button"
                className="layer-eye"
                title={t('style.delete')}
                aria-label={`${t('style.delete')}: ${style.name}`}
                onClick={() => editor.commands.run('style.text.remove', { id: style.id })}
              >
                <Trash2 size={13} />
              </button>
            </div>
          )}
        />
      </section>
      <section className="asset-section">
        <h3 className="asset-heading">
          {t('style.gradients')}
          <button
            type="button"
            className="icon-btn"
            title={hasGradient ? t('style.addGradient') : t('style.addGradientHint')}
            aria-label={t('style.addGradient')}
            disabled={!hasGradient}
            onClick={addGradient}
          >
            <Plus size={14} />
          </button>
        </h3>
        {gradients.length === 0 && <p className="empty-note">{t('style.noGradients')}</p>}
        <StyleList
          editor={editor}
          kind="gradient"
          items={gradients}
          row={(style, label, rename) => (
            <div
              className="layer-row asset-row"
              onContextMenu={(event) => openPanelMenu(event, editor, 'asset.gradientStyle', style.id)}
            >
              <span
                className="gradient-style-sample"
                aria-hidden="true"
                style={{ background: gradientCss(style.gradient, 18, 18) }}
              />
              <EditableName
                id={style.id}
                value={label}
                title={hasSelection ? t('style.applyHint') : t('style.renameHint')}
                onClick={() => hasSelection && editor.commands.run('style.gradient.apply', { id: style.id })}
                onRename={(name) => editor.commands.run('style.gradient.update', { id: style.id, name: rename(name) })}
              />
              <span className="asset-meta">{t(`gradient.${style.gradient.kind}`)}</span>
              <button
                type="button"
                className="layer-eye"
                title={t('style.redefineGradient')}
                aria-label={`${t('style.redefineGradient')}: ${style.name}`}
                disabled={!hasGradient}
                onClick={() => editor.commands.run('style.gradient.redefine', { id: style.id })}
              >
                <RefreshCw size={13} />
              </button>
              <button
                type="button"
                className="layer-eye"
                title={t('style.delete')}
                aria-label={`${t('style.delete')}: ${style.name}`}
                onClick={() => editor.commands.run('style.gradient.remove', { id: style.id })}
              >
                <Trash2 size={13} />
              </button>
            </div>
          )}
        />
      </section>
      <section className="asset-section">
        <h3 className="asset-heading">
          {t('style.effects')}
          <button
            type="button"
            className="icon-btn"
            title={hasEffects ? t('style.addEffect') : t('style.addEffectHint')}
            aria-label={t('style.addEffect')}
            disabled={!hasEffects}
            onClick={addEffect}
          >
            <Plus size={14} />
          </button>
        </h3>
        {fx.length === 0 && <p className="empty-note">{t('style.noEffects')}</p>}
        <StyleList
          editor={editor}
          kind="effect"
          items={fx}
          row={(style, label, rename) => (
            <div
              key={style.id}
              className="layer-row asset-row"
              onContextMenu={(event) => openPanelMenu(event, editor, 'asset.effectStyle', style.id)}
            >
              <span
                className="effect-style-sample"
                aria-hidden="true"
                style={{ boxShadow: effectsCss(style.effects) }}
              />
              <EditableName
                id={style.id}
                value={label}
                title={hasSelection ? t('style.applyHint') : t('style.renameHint')}
                onClick={() => hasSelection && editor.commands.run('style.effect.apply', { id: style.id })}
                onRename={(name) => editor.commands.run('style.effect.update', { id: style.id, name: rename(name) })}
              />
              <span className="asset-meta">{t('style.effectCount', { count: style.effects.length })}</span>
              <button
                type="button"
                className="layer-eye"
                title={t('style.redefineEffect')}
                aria-label={`${t('style.redefineEffect')}: ${style.name}`}
                disabled={!hasSelection}
                onClick={() => editor.commands.run('style.effect.redefine', { id: style.id })}
              >
                <RefreshCw size={13} />
              </button>
              <button
                type="button"
                className="layer-eye"
                title={t('style.delete')}
                aria-label={`${t('style.delete')}: ${style.name}`}
                onClick={() => editor.commands.run('style.effect.remove', { id: style.id })}
              >
                <Trash2 size={13} />
              </button>
            </div>
          )}
        />
      </section>
      <section className="asset-section">
        <h3 className="asset-heading">
          {t('style.grids')}
          <button
            type="button"
            className="icon-btn"
            title={hasGrids ? t('style.addGrid') : t('style.addGridHint')}
            aria-label={t('style.addGrid')}
            disabled={!hasGrids}
            onClick={addGrid}
          >
            <Plus size={14} />
          </button>
        </h3>
        {grids.length === 0 && <p className="empty-note">{t('style.noGrids')}</p>}
        <StyleList
          editor={editor}
          kind="grid"
          items={grids}
          row={(style, label, rename) => (
            <div
              key={style.id}
              className="layer-row asset-row"
              onContextMenu={(event) => openPanelMenu(event, editor, 'asset.gridStyle', style.id)}
            >
              <GridIcon size={14} className="grid-style-sample" aria-hidden="true" />
              <EditableName
                id={style.id}
                value={label}
                title={gridHost ? t('style.applyGridHint') : t('style.renameHint')}
                onClick={() => gridHost && editor.commands.run('style.grid.apply', { id: style.id })}
                onRename={(name) => editor.commands.run('style.grid.update', { id: style.id, name: rename(name) })}
              />
              <span className="asset-meta">{gridSummary(style.grids, t)}</span>
              <button
                type="button"
                className="layer-eye"
                title={t('style.redefineGrid')}
                aria-label={`${t('style.redefineGrid')}: ${style.name}`}
                disabled={!gridHost}
                onClick={() => editor.commands.run('style.grid.redefine', { id: style.id })}
              >
                <RefreshCw size={13} />
              </button>
              <button
                type="button"
                className="layer-eye"
                title={t('style.delete')}
                aria-label={`${t('style.delete')}: ${style.name}`}
                onClick={() => editor.commands.run('style.grid.remove', { id: style.id })}
              >
                <Trash2 size={13} />
              </button>
            </div>
          )}
        />
      </section>
      <section className="asset-section">
        <h3 className="asset-heading">
          {t('library.title')}
          <button
            type="button"
            className="icon-btn"
            title={t('library.import')}
            aria-label={t('library.import')}
            onClick={() => void importLibraryFile(editor)}
          >
            <Plus size={14} />
          </button>
        </h3>
        {libraries.length === 0 && <p className="empty-note">{t('library.none')}</p>}
        {libraries.map((name) => (
          <div key={name} className="layer-row asset-row">
            <span className="layer-main">
              <span className="layer-name">{name}</span>
            </span>
            <button
              type="button"
              className="layer-eye"
              title={t('library.update')}
              aria-label={`${t('library.update')}: ${name}`}
              onClick={() => void importLibraryFile(editor)}
            >
              <RefreshCw size={13} />
            </button>
          </div>
        ))}
        <p className="panel-hint">{t('library.hint')}</p>
      </section>
      <section className="asset-section">
        <h3 className="asset-heading">{t('icons.title')}</h3>
        <Suspense fallback={<p className="empty-note">{t('icons.loading')}</p>}>
          <IconLibrary />
        </Suspense>
      </section>
    </div>
  );
}

/** 网格样式在列表里的说明：几列、几行、多大的方格 */
function gridSummary(grids: readonly LayoutGrid[], t: TFunction): string {
  return grids
    .map((g) =>
      g.type === 'grid'
        ? t('style.gridSquare', { size: g.size })
        : t(g.type === 'columns' ? 'style.gridColumns' : 'style.gridRows', { count: g.count }),
    )
    .join(' · ');
}

/** 效果样式在列表里的小样：阴影写成 CSS 的 box-shadow（模糊在小样里看不出来，不画） */
function effectsCss(effects: readonly Effect[]): string | undefined {
  const shadows = effects
    .filter((e) => !e.hidden && (e.type === 'dropShadow' || e.type === 'innerShadow'))
    .map((e) => {
      if (e.type !== 'dropShadow' && e.type !== 'innerShadow') return '';
      const scale = 0.4;
      const { r, g, b, a } = e.color;
      const color = `rgba(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)}, ${a})`;
      return `${e.type === 'innerShadow' ? 'inset ' : ''}${e.x * scale}px ${e.y * scale}px ${e.blur * scale}px ${e.spread * scale}px ${color}`;
    })
    .filter(Boolean);
  return shadows.length > 0 ? shadows.join(', ') : undefined;
}
