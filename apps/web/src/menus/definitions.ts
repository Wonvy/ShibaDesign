import {
  COLOR_ROLES,
  DEFAULT_TRANSITION,
  TEXT_ROLES,
  TRANSITION_EFFECTS,
  activeModeOf,
  aliasKey,
  colorStyles,
  components,
  findColorStyle,
  findTextStyle,
  hasShapeStyle,
  isComponent,
  isInstance,
  LAYOUT_SLOTS,
  defaultLayoutGrid,
  slideLayouts,
  slideSections,
  slides,
  textStyles,
  variableModes,
  type LayoutTexts,
  type NodeId,
  type SceneNode,
} from '@shiba/core';
import {
  exportAi,
  exportBySettings,
  exportOriginalImage,
  exportHtml,
  sendToPhone,
  exportImage,
  exportPdf,
  exportPptx,
  hasHiddenSlides,
  openDocument,
  openRecentFile,
  pickAndPlaceImages,
  pickImageFill,
  saveDocument,
  saveDocumentAs,
  supportsRecentFiles,
} from '../files';
import { i18n } from '../i18n';
import {
  canLinkImages,
  linkSelectedImage,
  placeLinkedImages,
  relinkImages,
  selectedLinkIds,
  updateLinks,
} from '../links/actions';
import { linkMonitorOf } from '../links/monitor';
import { historyName } from '../history';
import { displayName } from '../names';
import { openFileDialog } from '../components/FileMenu';
import { layerIcon } from '../components/layer-icon';
import { openAnchorRadiusDialog } from '../components/AnchorRadiusDialog';
import { openArrangeArtboardsDialog } from '../components/ArrangeArtboardsDialog';
import { openOffsetPathDialog } from '../components/OffsetPathDialog';
import { requestSectionRename, setSectionCollapsed, slidesForMenu } from '../components/SlideStrip';
import { openAnimationPreview, previewStep } from '../present/AnimationPreview';
import { DEFAULT_PASTE_STYLE_OPTIONS, PASTE_STYLE_KEYS, RULER_UNITS, type ViewToggle } from '@shiba/editor';
import {
  WORKSPACE_PRESETS,
  activateTab,
  closeTab,
  findTab,
  isTabVisible,
  moveTab,
  presetLayout,
  type DropTarget,
  type ZoneId,
} from '../dock/layout';
import { listDockPanels } from '../dock/registry';
import { sectionPanels } from '../dock/panels';
import { getStripLabel, setStripLabel } from '../dock/strip-label';
import { desktopBridge } from '../desktop/bridge';
import {
  applyWorkspace,
  deleteWorkspace,
  getLayout,
  resetLayout,
  savedWorkspaces,
  setLayout,
  showPanel,
} from '../dock/store';
import { openSaveWorkspace } from '../dock/SaveWorkspaceDialog';
import { labelKeyFor } from './labels';
import { registerMenu, type MenuContext, type MenuEntry, type MenuItemDef } from './model';
import { forgetRecentFile, recentFiles, recentThumbnailUrl } from '../storage/recent';
import { revealSection } from '../ui/controls';
import { requestAssetRename } from '../ui/rename';
import { toast } from '../ui/toast';

/**
 * 内置的菜单：右键菜单（画布上的对象、正在编辑的文字、画板、画布空白处、幻灯片缩略图、图层、资源）
 * 和顶部菜单栏的每一栏。命令的名字来自 labels.ts，所以菜单、命令面板、快捷键表里叫同一个名字
 */

/** 一个执行命令的菜单项，名字按命令查 */
function cmd(command: string, args?: unknown, extra: Partial<MenuItemDef> = {}): MenuItemDef {
  const id = args === undefined ? command : `${command}:${JSON.stringify(args)}`;
  return { id, labelKey: labelKeyFor(command, args) ?? command, command, args, ...extra };
}

function sub(id: string, labelKey: string, submenu: (ctx: MenuContext) => MenuEntry[]): MenuItemDef {
  return { id, labelKey, submenu };
}

const selected = (ctx: MenuContext): SceneNode[] => ctx.editor.selectedNodes();
const hasImage = (ctx: MenuContext): boolean =>
  selected(ctx).some((n) => 'fill' in n && (n.fill as { type?: string } | null)?.type === 'image');

// ───────────── 几组常用的项 ─────────────

function clipboardItems(ctx: MenuContext, here: boolean): MenuEntry[] {
  return [
    cmd('edit.cut', undefined, { shortcut: 'mod+x' }),
    cmd('edit.copy', undefined, { shortcut: 'mod+c' }),
    cmd('edit.paste', undefined, { shortcut: 'mod+v' }),
    ...(here ? [cmd('edit.pasteHere', ctx.info.world)] : []),
    cmd('edit.pasteInPlace'),
    sub('copyAs', 'menu.copyAs', () => [cmd('edit.copyAsPng'), cmd('edit.copyAsSvg'), cmd('edit.copyAsCss')]),
    cmd('edit.copyProperties'),
    cmd('edit.pasteProperties'),
    sub('pasteStyleOptions', 'pasteStyle.menu', () => {
      const current = ctx.editor.view.pasteStyle;
      const allChecked = PASTE_STYLE_KEYS.every((k) => current[k]);
      return [
        ...PASTE_STYLE_KEYS.map((key) => ({
          id: `pasteStyle.${key}`,
          labelKey: `pasteStyle.${key}`,
          checked: () => ctx.editor.view.pasteStyle[key],
          run: () => {
            const latest = ctx.editor.view.pasteStyle;
            ctx.editor.setView({ pasteStyle: { ...latest, [key]: !latest[key] } });
          },
        })),
        'separator',
        {
          id: 'pasteStyle.selectAll',
          labelKey: 'pasteStyle.selectAll',
          enabled: () => !allChecked,
          run: () => ctx.editor.setView({ pasteStyle: { ...DEFAULT_PASTE_STYLE_OPTIONS } }),
        },
      ];
    }),
  ];
}

function selectItems(): MenuItemDef {
  return sub('select', 'menu.select', () => [
    cmd('select.same', 'fill'),
    cmd('select.same', 'stroke'),
    cmd('select.same', 'font'),
    cmd('select.same', 'type'),
    cmd('select.same', 'instances'),
    'separator',
    cmd('select.inverse'),
  ]);
}

/** "选择图层"：鼠标下所有重叠的对象，悬停时画布上高亮 */
function layerStack(ctx: MenuContext): MenuItemDef | null {
  const { editor, info } = ctx;
  if (info.stack.length < 2) return null;
  return sub('selectLayer', 'menu.selectLayer', () =>
    info.stack.flatMap((id) => {
      const node = editor.store.get(id);
      if (!node) return [];
      return [
        {
          id: `layer:${id}`,
          labelKey: '',
          label: displayName(node, i18n.t.bind(i18n), editor.store),
          icon: layerIcon(editor, node),
          run: () => editor.select([id]),
          checked: () => editor.selection.includes(id),
          hoverNode: id,
        },
      ];
    }),
  );
}

/** 对齐基准：右键点中多选里的某一个时设它；已经设了基准时可以取消 */
function keyObjectItems(ctx: MenuContext): MenuEntry[] {
  const { editor, info } = ctx;
  const hit = info.target.kind === 'object' ? info.target.hit : undefined;
  if (hit && editor.selection.length >= 2) {
    const on = editor.keyObject === hit;
    return [
      'separator',
      cmd('arrange.keyObject', hit, { labelKey: on ? 'align.keyObjectClear' : 'align.keyObjectSet' }),
    ];
  }
  return editor.keyObject ? ['separator', cmd('arrange.keyObject', null)] : [];
}

function arrangeItems(ctx: MenuContext): MenuEntry[] {
  const multi = selected(ctx).length >= 2;
  return [
    sub('order', 'panel.order', () => [
      cmd('arrange.order', 'front'),
      cmd('arrange.order', 'forward'),
      cmd('arrange.order', 'backward'),
      cmd('arrange.order', 'back'),
    ]),
    sub('align', 'panel.align', () => [
      cmd('arrange.align', 'left'),
      cmd('arrange.align', 'hcenter'),
      cmd('arrange.align', 'right'),
      'separator',
      cmd('arrange.align', 'top'),
      cmd('arrange.align', 'vcenter'),
      cmd('arrange.align', 'bottom'),
      'separator',
      cmd('arrange.align', 'center'),
      ...(multi
        ? ([
            'separator',
            cmd('arrange.distribute', 'hspacing'),
            cmd('arrange.distribute', 'vspacing'),
            'separator',
            cmd('arrange.matchSize', 'width'),
            cmd('arrange.matchSize', 'height'),
            cmd('arrange.matchSize', 'both'),
            cmd('arrange.matchRotation'),
            cmd('arrange.matchCornerRadius'),
            cmd('arrange.stepBlend'),
            'separator',
            cmd('arrange.swapPosition'),
            cmd('arrange.swapText'),
          ] as MenuEntry[])
        : []),
      ...keyObjectItems(ctx),
    ]),
    sub('transform', 'menu.transform', () => [
      cmd('arrange.flip', 'horizontal'),
      cmd('arrange.flip', 'vertical'),
      'separator',
      cmd('arrange.rotate', 90),
      cmd('arrange.rotate', -90),
    ]),
  ];
}

function structureItems(ctx: MenuContext): MenuEntry[] {
  const nodes = selected(ctx);
  const shapes = nodes.filter(hasShapeStyle).length;
  const isMask = nodes.some((n) => n.type === 'group' && n.mask);
  return [
    cmd('group.create'),
    cmd('group.release'),
    cmd('frame.wrap'),
    cmd('frame.autoLayout'),
    cmd('frame.removeAutoLayout'),
    cmd('mask.toggle', undefined, { labelKey: isMask ? 'mask.release' : 'mask.create' }),
    ...(shapes >= 1
      ? [
          sub('boolean', 'panel.boolean', () => [
            cmd('boolean.create', 'union'),
            cmd('boolean.create', 'subtract'),
            cmd('boolean.create', 'intersect'),
            cmd('boolean.create', 'exclude'),
            'separator',
            cmd('boolean.divide'),
            cmd('boolean.trim'),
            'separator',
            cmd('path.flatten'),
          ]),
        ]
      : []),
    sub('path', 'panel.path', () => [
      cmd('path.outlineStroke'),
      cmd('path.offset', undefined, { run: () => openOffsetPathDialog(true) }),
      cmd('text.outline'),
      cmd('path.flatten'),
    ]),
  ];
}

/** 换主组件 ▸：列出能换成的主组件（选中的有实例时才有） */
function swapItems(ctx: MenuContext): MenuEntry[] {
  const { editor } = ctx;
  const choices = components(editor.store).filter((c) => editor.commands.canRun('component.swap', c.id));
  if (choices.length === 0) return [];
  return [
    sub('component.swap', 'component.swap', () =>
      choices.map((c) =>
        cmd('component.swap', c.id, { labelKey: '', label: displayName(c, i18n.t.bind(i18n), editor.store) }),
      ),
    ),
  ];
}

function componentItems(ctx: MenuContext): MenuEntry[] {
  const nodes = selected(ctx);
  const related = nodes.some((n) => isComponent(n) || isInstance(n) || n.source !== undefined);
  return [
    related
      ? sub('component', 'panel.component', () => [
          cmd('component.create'),
          cmd('component.goToMain'),
          ...swapItems(ctx),
          cmd('component.reset'),
          cmd('component.detach'),
        ])
      : cmd('component.create'),
  ];
}

function imageItems(ctx: MenuContext): MenuEntry[] {
  if (!hasImage(ctx)) return [];
  const node = selected(ctx)[0]!;
  return [
    sub('image', 'menu.image', () => [
      {
        id: 'image.position',
        labelKey: 'menu.adjustImagePosition',
        run: () => ctx.editor.setFillEditing({ id: node.id, kind: 'image' }),
        enabled: () => selected(ctx).length === 1,
      },
      { id: 'image.replace', labelKey: 'image.replace', run: () => void pickImageFill(ctx.editor) },
      cmd('image.resetRatio'),
      'separator',
      // 链接的原图（links/actions.ts）
      {
        id: 'image.linkFile',
        labelKey: 'links.linkSelected',
        run: () => void linkSelectedImage(ctx.editor),
        enabled: () => canLinkImages(),
      },
      {
        id: 'image.updateLink',
        labelKey: 'links.update',
        run: () => void updateLinks(ctx.editor, selectedLinkIds(ctx.editor)),
        enabled: () => selectedLinkIds(ctx.editor).some((id) => linkMonitorOf(ctx.editor)?.state(id) === 'modified'),
      },
      {
        id: 'image.relink',
        labelKey: 'links.relink',
        run: () => void relinkImages(ctx.editor, selectedLinkIds(ctx.editor)[0]!),
        enabled: () => canLinkImages() && selectedLinkIds(ctx.editor).length === 1,
      },
      cmd('image.embed'),
      { id: 'image.links', labelKey: 'links.showPanel', run: () => showPanel('links') },
      'separator',
      cmd('tool.set', 'magic-wand'),
      cmd('tool.set', 'quick-select'),
      cmd('tool.set', 'clone-stamp'),
      cmd('tool.set', 'patch'),
      cmd('tool.set', 'spot-healing'),
      cmd('tool.set', 'mosaic-brush'),
      cmd('image.retouch.toggle'),
      cmd('image.retouch.clear'),
      'separator',
      cmd('image.copyAdjustments'),
      cmd('image.pasteAdjustments'),
      'separator',
      {
        id: 'image.exportOriginal',
        labelKey: 'image.exportOriginal',
        run: () => void exportOriginalImage(ctx.editor, node),
        enabled: () => selected(ctx).length === 1,
      },
    ]),
  ];
}

function slideItems(ctx: MenuContext): MenuEntry[] {
  const deck = slides(ctx.editor.store);
  if (deck.length < 2) return [];
  return [
    sub('moveToSlide', 'menu.moveToSlide', () =>
      deck.map((slide, i) =>
        cmd('arrange.moveToSlide', slide.id, { labelKey: 'menu.slideN', labelArgs: { n: i + 1 } }),
      ),
    ),
  ];
}

function stateItems(ctx: MenuContext): MenuEntry[] {
  const nodes = selected(ctx);
  const allLocked = nodes.length > 0 && nodes.every((n) => n.locked);
  const allHidden = nodes.length > 0 && nodes.every((n) => !n.visible);
  return [
    cmd('node.toggleLock', undefined, { labelKey: allLocked ? 'menu.unlock' : 'menu.lock' }),
    cmd('node.toggleVisible', undefined, { labelKey: allHidden ? 'menu.show' : 'menu.hide' }),
  ];
}

/** 画布上的对象、图层面板的一行共用的那些项 */
function objectItems(ctx: MenuContext, here: boolean): MenuEntry[] {
  const stack = here ? layerStack(ctx) : null;
  return [
    ...clipboardItems(ctx, here),
    'separator',
    cmd('edit.duplicate'),
    cmd('edit.delete'),
    cmd('node.rename'),
    'separator',
    ...(stack ? [stack] : []),
    selectItems(),
    'separator',
    ...arrangeItems(ctx),
    'separator',
    ...structureItems(ctx),
    'separator',
    ...componentItems(ctx),
    ...imageItems(ctx),
    ...slideItems(ctx),
    'separator',
    ...stateItems(ctx),
    'separator',
    { id: 'export', labelKey: 'menu.exportSelection', run: () => void exportImage(ctx.editor, 'png', 2) },
  ];
}

/** 撤销、重做菜单项的文字：带上要撤销（重做）的那一步的名字 */
function undoLabel(ctx: MenuContext, which: 'undo' | 'redo'): Partial<MenuItemDef> {
  const name = historyName(which === 'undo' ? ctx.editor.store.undoLabel : ctx.editor.store.redoLabel);
  return name ? { label: i18n.t(which === 'undo' ? 'menu.undoAction' : 'menu.redoAction', { action: name }) } : {};
}

/** 一个打勾的视图选项 */
function toggle(key: ViewToggle): MenuItemDef {
  return cmd('view.toggle', key, { checked: (ctx) => ctx.editor.view[key] });
}

function showItems(): MenuItemDef {
  return sub('show', 'menu.show', () => [
    toggle('rulers'),
    toggle('guides'),
    toggle('pixelGrid'),
    toggle('layoutGrids'),
    toggle('sizeLabel'),
  ]);
}

/** 标尺的单位：文档单位、毫米、厘米、英寸（打勾的是现在用的） */
function rulerUnitItems(): MenuItemDef {
  return sub('rulerUnit', 'ruler.unitMenu', () =>
    RULER_UNITS.map((unit) =>
      cmd('view.rulerUnit', unit, {
        labelKey: `ruler.unit.${unit}`,
        checked: (ctx) => ctx.editor.view.rulerUnit === unit,
      }),
    ),
  );
}

function snapItems(): MenuItemDef {
  return sub('snap', 'menu.snap', () => [toggle('snapObjects'), toggle('snapGuides'), toggle('snapPixels')]);
}

// ───────────── 右键菜单 ─────────────

export function registerBuiltinMenus(): void {
  registerMenu('canvas.object', (ctx) => objectItems(ctx, true));

  registerMenu('canvas.text', (ctx) => {
    const target = () => ctx.editor.keyboardTarget as HTMLTextAreaElement | null;
    return [
      { id: 'text.cut', labelKey: 'menu.cut', shortcut: 'mod+x', run: () => textareaCommand(target(), 'cut') },
      { id: 'text.copy', labelKey: 'menu.copy', shortcut: 'mod+c', run: () => textareaCommand(target(), 'copy') },
      { id: 'text.paste', labelKey: 'menu.paste', shortcut: 'mod+v', run: () => void pasteIntoTextarea(target()) },
      // 只要字，不带别处复制来的字体、颜色这些样式：插进去的字用光标处的样式
      { id: 'text.pastePlain', labelKey: 'menu.pastePlain', run: () => void pasteIntoTextarea(target(), true) },
      { id: 'text.selectAll', labelKey: 'menu.selectAll', shortcut: 'mod+a', run: () => selectAllText(target()) },
      'separator',
      cmd('text.toggle', 'bold'),
      cmd('text.toggle', 'italic'),
      cmd('text.toggle', 'underline'),
      cmd('text.toggle', 'strikethrough'),
      'separator',
      sub('textStyle', 'style.textStyle', () => textStyleItems(ctx)),
      'separator',
      cmd('text.fontStep', 1),
      cmd('text.fontStep', -1),
      'separator',
      {
        id: 'text.finish',
        labelKey: 'menu.finishEditing',
        shortcut: 'escape',
        run: () => ctx.editor.setTool('select'),
      },
    ];
  });

  registerMenu('canvas.artboard', (ctx) => {
    const target = ctx.info.target;
    const id = target.kind === 'artboard' ? target.id : (ctx.editor.activeArtboard?.id ?? '');
    const board = ctx.editor.store.get(id);
    const isSlide = board?.type === 'artboard' && board.deck !== null;
    return [
      cmd('edit.paste', undefined, { shortcut: 'mod+v' }),
      cmd('edit.pasteHere', ctx.info.world),
      'separator',
      { id: 'artboard.select', labelKey: 'menu.selectArtboard', run: () => ctx.editor.select([id]) },
      {
        id: 'artboard.rename',
        labelKey: 'menu.rename',
        run: () => {
          ctx.editor.select([id]);
          ctx.editor.commands.run('node.rename');
        },
      },
      'separator',
      cmd('artboard.duplicate', id, { labelKey: isSlide ? 'slide.duplicate' : 'menu.duplicateArtboard' }),
      cmd('artboard.delete', id, { labelKey: isSlide ? 'slide.delete' : 'menu.deleteArtboard' }),
      'separator',
      cmd('artboard.toggleSlide', id, { labelKey: isSlide ? 'menu.unmakeSlide' : 'menu.makeSlide' }),
      cmd('artboard.fitContent', id, { labelKey: 'menu.fitContent' }),
      cmd('artboard.arrange', undefined, { run: () => openArrangeArtboardsDialog(true) }),
      'separator',
      {
        id: 'artboard.background',
        labelKey: 'menu.artboardBackground',
        run: () => revealInInspector(ctx, id, 'appearance'),
      },
      {
        id: 'artboard.layoutGrids',
        labelKey: 'menu.artboardGrids',
        run: () => {
          const { editor } = ctx;
          const node = editor.store.get(id);
          if (node?.type !== 'artboard') return;
          // 还没有网格时先加一组列，并打开网格的显示，不然点了看不出变化
          if (!node.layoutGrids?.length) {
            editor.store.transact('layout grids', (tx) =>
              tx.update(id, { layoutGrids: [defaultLayoutGrid('columns')] }),
            );
            editor.store.sealHistory();
          }
          if (!editor.view.layoutGrids) editor.commands.run('view.toggle', 'layoutGrids');
          revealInInspector(ctx, id, 'layoutGrids');
        },
      },
      cmd('guides.clear', id),
      'separator',
      cmd('edit.selectAll'),
      cmd('node.showAll'),
      cmd('node.unlockAll'),
      'separator',
      {
        id: 'artboard.export',
        labelKey: 'menu.exportArtboard',
        run: () => {
          ctx.editor.select([id]);
          void exportImage(ctx.editor, 'png', 2);
        },
      },
    ];
  });

  registerMenu('canvas.empty', (ctx) => [
    cmd('edit.paste', undefined, { shortcut: 'mod+v' }),
    cmd('edit.pasteHere', ctx.info.world),
    cmd('edit.selectAll'),
    'separator',
    cmd('artboard.add', undefined, { labelKey: 'menu.newArtboard' }),
    cmd('artboard.arrange', undefined, { run: () => openArrangeArtboardsDialog(true) }),
    'separator',
    sub('zoom', 'menu.zoom', () => [
      cmd('view.zoomIn'),
      cmd('view.zoomOut'),
      cmd('view.zoomToFit'),
      cmd('view.zoom100'),
    ]),
    showItems(),
    snapItems(),
    cmd('guides.clearAll'),
    'separator',
    cmd('node.showAll'),
    cmd('node.unlockAll'),
  ]);

  // 直接选择工具里在锚点上右键
  registerMenu('canvas.anchor', (ctx) => [
    cmd('anchor.corner'),
    cmd('anchor.smooth'),
    {
      id: 'anchor.radiusDialog',
      labelKey: 'anchor.radiusMenu',
      enabled: () => ctx.editor.commands.canRun('anchor.radius', 0),
      run: () => openAnchorRadiusDialog(true),
    },
    'separator',
    cmd('anchor.break'),
    cmd('anchor.join'),
    cmd('anchor.close'),
    'separator',
    cmd('anchor.delete'),
  ]);

  registerMenu('canvas.guide', (ctx) => {
    const target = ctx.info.target;
    if (target.kind !== 'guide') return [];
    const guide = { container: target.container, id: target.id };
    return [
      { id: 'guide.position', labelKey: 'menu.setGuidePosition', run: () => ctx.editor.guideEditHandler?.(guide) },
      cmd('guides.remove', guide),
      'separator',
      toggle('guidesLocked'),
      cmd('guides.clearAll'),
    ];
  });

  registerMenu('canvas.ruler', () => [
    toggle('rulers'),
    rulerUnitItems(),
    'separator',
    toggle('guidesLocked'),
    cmd('guides.clearAll'),
  ]);

  registerMenu('slide.thumb', (ctx) => {
    const id = ctx.subject ?? '';
    const { editor } = ctx;
    // 点在多选里时对整个多选操作
    const targets = slidesForMenu(id);
    const focus = (): void => {
      editor.setActiveArtboard(id);
      editor.select([...targets]);
    };
    const skipped = targets.every((t) => (editor.store.get(t) as { deck?: { skip?: boolean } | null })?.deck?.skip);
    return [
      {
        id: 'slide.addAfter',
        labelKey: 'menu.newSlideAfter',
        run: () => {
          editor.setActiveArtboard(id);
          editor.commands.run('artboard.add');
        },
      },
      // 按版式新建：标题、正文这些文字框按版式摆好，文字是语言包里的示例
      sub('slide.addLayout', 'menu.newSlideWithLayout', () =>
        slideLayouts().map((layout): MenuItemDef => ({
          id: `slide.layout:${layout.id}`,
          labelKey: `layout.${layout.id}`,
          run: () => {
            editor.setActiveArtboard(id);
            editor.commands.run('artboard.add', { layout: layout.id, texts: layoutTexts(), placeholders: true });
          },
        })),
      ),
      {
        id: 'slide.duplicate',
        labelKey: 'slide.duplicate',
        run: () => targets.forEach((t) => editor.commands.run('artboard.duplicate', t)),
      },
      {
        id: 'slide.delete',
        labelKey: 'slide.delete',
        run: () => targets.forEach((t) => editor.commands.run('artboard.delete', t)),
      },
      cmd('artboard.toggleSkip', targets, { labelKey: skipped ? 'menu.showSlide' : 'menu.hideSlide' }),
      // 分节：从这一页开始一个新的节；已经是一节的开头时去掉这一节（并进上一节）
      (editor.store.get(id) as { deck?: { section?: string } | null } | undefined)?.deck?.section !== undefined
        ? cmd('slide.setSection', { slideId: id, name: null }, { labelKey: 'slide.removeSection' })
        : {
            id: 'slide.addSection',
            labelKey: 'slide.addSection',
            run: () => {
              const count = slides(editor.store).filter((s) => s.deck?.section !== undefined).length;
              editor.commands.run('slide.setSection', {
                slideId: id,
                name: i18n.t('slide.sectionName', { n: count + 1 }),
              });
              requestSectionRename(id);
            },
          },
      'separator',
      {
        id: 'slide.copy',
        labelKey: 'menu.copy',
        run: () => {
          focus();
          editor.commands.run('edit.copy');
        },
      },
      {
        id: 'slide.cut',
        labelKey: 'menu.cut',
        run: () => {
          focus();
          editor.commands.run('edit.cut');
        },
      },
      {
        id: 'slide.paste',
        labelKey: 'menu.paste',
        run: () => {
          editor.setActiveArtboard(id);
          editor.select([]);
          editor.commands.run('edit.paste');
        },
      },
      'separator',
      sub('transition', 'transition.label', () =>
        TRANSITION_EFFECTS.map((effect) => ({
          id: `transition:${effect}`,
          labelKey: `transition.${effect}`,
          // 点在多选里时这几页一起设成一样的（时长、方向照点的那一页的）
          run: () =>
            editor.commands.run('slide.setTransition', {
              slideIds: targets,
              transition: { ...DEFAULT_TRANSITION, ...currentTransition(ctx, id), effect },
            }),
          checked: () => (currentTransition(ctx, id)?.effect ?? 'none') === effect,
        })),
      ),
      sub('slideMove', 'menu.slideMove', () => [
        cmd('artboard.move', { id, to: 'up' }, { labelKey: 'menu.moveUp' }),
        cmd('artboard.move', { id, to: 'down' }, { labelKey: 'menu.moveDown' }),
        cmd('artboard.move', { id, to: 'start' }, { labelKey: 'menu.moveToStart' }),
        cmd('artboard.move', { id, to: 'end' }, { labelKey: 'menu.moveToEnd' }),
      ]),
      'separator',
      {
        id: 'slide.play',
        labelKey: 'present.play',
        run: () => {
          editor.setActiveArtboard(id);
          editor.commands.run('present.play');
        },
      },
      {
        id: 'slide.export',
        labelKey: 'menu.exportArtboard',
        run: () => {
          focus();
          void exportImage(editor, 'png', 2);
        },
      },
    ];
  });

  // 幻灯片条里一节的标题；subject 是这一节开头那一页的 id（默认节是空字符串）
  registerMenu('slide.section', (ctx) => {
    const id = ctx.subject ?? '';
    const sections = slideSections(slides(ctx.editor.store));
    const keys = sections.map((s) => (s.name === null ? '' : s.start));
    return [
      ...(id
        ? [
            { id: 'section.rename', labelKey: 'slide.renameSection', run: () => requestSectionRename(id) },
            cmd('slide.setSection', { slideId: id, name: null }, { labelKey: 'slide.removeSection' }),
            'separator' as const,
          ]
        : []),
      { id: 'section.collapseAll', labelKey: 'slide.collapseAll', run: () => setSectionCollapsed(null, true, keys) },
      { id: 'section.expandAll', labelKey: 'slide.expandAll', run: () => setSectionCollapsed(null, false, keys) },
    ];
  });

  registerMenu('slide.empty', () => [
    cmd('artboard.add', undefined, { labelKey: 'slide.add' }),
    'separator',
    cmd('edit.paste', undefined, { shortcut: 'mod+v' }),
  ]);

  registerMenu('layer.row', (ctx) => {
    const id = ctx.subject ?? '';
    return [
      {
        id: 'layer.reveal',
        labelKey: 'menu.revealOnCanvas',
        run: () => {
          ctx.editor.reveal(id);
          ctx.editor.commands.run('view.zoomToSelection');
        },
      },
      cmd('node.solo', id, { labelKey: 'menu.solo' }),
      'separator',
      ...objectItems(ctx, false),
    ];
  });

  registerMenu('asset.component', (ctx) => {
    const id = ctx.subject ?? '';
    return [
      cmd('component.place', { componentId: id }, { labelKey: 'component.place' }),
      'separator',
      renameAsset(id),
      'separator',
      {
        id: 'component.goTo',
        labelKey: 'component.goToMain',
        run: () => {
          ctx.editor.select([id]);
          ctx.editor.commands.run('component.goToMain');
        },
      },
      {
        id: 'component.instances',
        labelKey: 'menu.selectInstances',
        run: () => {
          ctx.editor.select([id]);
          ctx.editor.commands.run('select.same', 'instances');
        },
      },
    ];
  });

  // 动画面板里的一条动画；subject 是 {"slideId", "id"} 的 JSON
  registerMenu('animation.item', (ctx) => {
    const { slideId, id } = JSON.parse(ctx.subject ?? '{}') as { slideId: NodeId; id: string };
    const step = previewStep(ctx.editor, slideId, id);
    return [
      {
        id: 'animation.preview',
        labelKey: 'animation.preview',
        run: () => openAnimationPreview(slideId, id),
        enabled: () => step !== null,
      },
      'separator',
      cmd('animation.move', { slideId, id, delta: -1 }, { labelKey: 'animation.moveUp' }),
      cmd('animation.move', { slideId, id, delta: 1 }, { labelKey: 'animation.moveDown' }),
      cmd('animation.copyTo', { slideId, id }, { labelKey: 'animation.copyTo' }),
      'separator',
      cmd('animation.remove', { slideId, id }, { labelKey: 'animation.remove' }),
    ];
  });

  /** 样式的用途（幻灯片版式按用途取样式）：一种用途只给一个样式 */
  const roleMenu = (kind: 'color' | 'text', id: string): MenuItemDef =>
    sub(`styleRole:${id}`, 'style.role', () => {
      const current = (c: MenuContext): string | undefined =>
        (kind === 'color' ? findColorStyle(c.editor.store, id) : findTextStyle(c.editor.store, id))?.role;
      const roles: readonly string[] = kind === 'color' ? COLOR_ROLES : TEXT_ROLES;
      return [
        {
          id: `role:${id}:none`,
          labelKey: 'style.roleNone',
          checked: (c) => current(c) === undefined,
          run: (c) => c.editor.commands.run('style.role', { kind, id, role: null }),
        },
        'separator',
        ...roles.map((role): MenuItemDef => ({
          id: `role:${id}:${role}`,
          labelKey: `style.${kind}Role.${role}`,
          checked: (c) => current(c) === role,
          run: (c) => c.editor.commands.run('style.role', { kind, id, role }),
        })),
      ];
    });

  // 颜色样式引用别的颜色样式（有模式时只管当前模式）：被引用的变了，它跟着变；改它自己的颜色就断开
  const aliasMenu = (ctx: MenuContext, id: string): MenuItemDef => {
    const root = ctx.editor.store.root;
    const page = root.type === 'page' ? root : undefined;
    const mode = variableModes(page).find((m) => m.id === activeModeOf(page));
    const current = (c: MenuContext): string | undefined => {
      const at = c.editor.store.root;
      if (at.type !== 'page') return undefined;
      return findColorStyle(c.editor.store, id)?.aliases?.[aliasKey(at, activeModeOf(at))];
    };
    return {
      id: `styleAlias:${id}`,
      labelKey: mode ? 'style.aliasInMode' : 'style.alias',
      labelArgs: mode ? { mode: mode.name } : undefined,
      submenu: (c) => [
        {
          id: `alias:${id}:none`,
          labelKey: 'style.aliasNone',
          checked: (cc) => current(cc) === undefined,
          run: (cc) => cc.editor.commands.run('style.color.alias', { id, targetId: null }),
        },
        'separator',
        ...colorStyles(c.editor.store)
          .filter((s) => s.id !== id)
          .map((s): MenuItemDef => ({
            id: `alias:${id}:${s.id}`,
            labelKey: '',
            label: s.name,
            checked: (cc) => current(cc) === s.id,
            run: (cc) => cc.editor.commands.run('style.color.alias', { id, targetId: s.id }),
          })),
      ],
    };
  };

  registerMenu('asset.colorStyle', (ctx) => {
    const id = ctx.subject ?? '';
    return [
      cmd('style.color.apply', { id, target: 'fill' }, { labelKey: 'menu.applyToFill' }),
      cmd('style.color.apply', { id, target: 'stroke' }, { labelKey: 'menu.applyToStroke' }),
      'separator',
      aliasMenu(ctx, id),
      roleMenu('color', id),
      renameAsset(id),
      cmd('select.byStyle', id, { labelKey: 'menu.selectUsers' }),
      'separator',
      cmd('style.color.remove', { id }, { labelKey: 'style.delete' }),
    ];
  });

  registerMenu('asset.gradientStyle', (ctx) => {
    const id = ctx.subject ?? '';
    return [
      cmd('style.gradient.apply', { id }, { labelKey: 'menu.applyEffectStyle' }),
      cmd('style.gradient.redefine', { id }, { labelKey: 'style.redefineGradient' }),
      'separator',
      renameAsset(id),
      'separator',
      cmd('style.gradient.remove', { id }, { labelKey: 'style.delete' }),
    ];
  });

  registerMenu('asset.effectStyle', (ctx) => {
    const id = ctx.subject ?? '';
    return [
      cmd('style.effect.apply', { id }, { labelKey: 'menu.applyEffectStyle' }),
      cmd('style.effect.redefine', { id }, { labelKey: 'style.redefineEffect' }),
      'separator',
      renameAsset(id),
      'separator',
      cmd('style.effect.remove', { id }, { labelKey: 'style.delete' }),
    ];
  });

  registerMenu('asset.gridStyle', (ctx) => {
    const id = ctx.subject ?? '';
    return [
      cmd('style.grid.apply', { id }, { labelKey: 'menu.applyGridStyle' }),
      cmd('style.grid.redefine', { id }, { labelKey: 'style.redefineGrid' }),
      'separator',
      renameAsset(id),
      'separator',
      cmd('style.grid.remove', { id }, { labelKey: 'style.delete' }),
    ];
  });

  registerMenu('asset.textStyle', (ctx) => {
    const id = ctx.subject ?? '';
    return [
      cmd('style.text.apply', { id }, { labelKey: 'menu.applyStyle' }),
      cmd('style.text.redefine', { id }, { labelKey: 'style.redefine' }),
      'separator',
      roleMenu('text', id),
      renameAsset(id),
      cmd('select.byStyle', id, { labelKey: 'menu.selectUsers' }),
      'separator',
      cmd('style.text.remove', { id }, { labelKey: 'style.delete' }),
    ];
  });

  // ───────────── 顶部菜单栏 ─────────────

  /** 导出的那些项：文件菜单里有，标题栏最右边的导出按钮（components/ExportMenu.tsx）弹出的也是这些 */
  // 导出菜单（导出按钮和文件菜单共用）：按导出成什么分组——PDF、给别的设计软件的、图片、网页和视频、按导出设置
  const exportEntries = (ctx: MenuContext): MenuEntry[] => [
    { id: 'file.exportPdf', labelKey: 'file.exportPdf', run: (c: MenuContext) => void exportPdf(c.editor) },
    // 有隐藏的幻灯片时：也可以不带它们，和演示时一样
    ...(hasHiddenSlides(ctx.editor.store)
      ? [
          {
            id: 'file.exportPdfPlayable',
            labelKey: 'file.exportPdfPlayable',
            run: (c: MenuContext) => void exportPdf(c.editor, true),
          },
        ]
      : []),
    // 符合标准的 PDF：长期存档（PDF/A-2b）、印刷（PDF/X-4，按 SWOP 的印刷条件）
    {
      id: 'file.exportPdfA',
      labelKey: 'file.exportPdfA',
      run: (c: MenuContext) => void exportPdf(c.editor, false, 'pdfa-2b'),
    },
    {
      id: 'file.exportPdfX',
      labelKey: 'file.exportPdfX',
      run: (c: MenuContext) => void exportPdf(c.editor, false, 'pdfx-4'),
    },
    'separator',
    { id: 'file.exportAi', labelKey: 'file.exportAi', run: (c: MenuContext) => void exportAi(c.editor) },
    { id: 'file.exportPptx', labelKey: 'file.exportPptx', run: (c: MenuContext) => void exportPptx(c.editor) },
    { id: 'file.exportPsd', labelKey: 'file.exportPsd', run: () => openFileDialog('psd') },
    { id: 'file.exportSvg', labelKey: 'file.exportSvg', run: () => openFileDialog('svg') },
    'separator',
    {
      id: 'file.exportPng',
      labelKey: 'file.exportPng',
      shortcut: 'mod+shift+e',
      run: (c: MenuContext) => void exportImage(c.editor, 'png', 1),
    },
    {
      id: 'file.exportPng2x',
      labelKey: 'file.exportPng2x',
      run: (c: MenuContext) => void exportImage(c.editor, 'png', 2),
    },
    { id: 'file.exportJpeg', labelKey: 'file.exportJpeg', run: () => openFileDialog('jpeg') },
    'separator',
    { id: 'file.exportHtml', labelKey: 'file.exportHtml', run: (c: MenuContext) => void exportHtml(c.editor) },
    { id: 'file.sendToPhone', labelKey: 'file.sendToPhone', run: (c: MenuContext) => void sendToPhone(c.editor) },
    { id: 'file.exportVideo', labelKey: 'file.exportVideo', run: () => openFileDialog('video') },
    'separator',
    { id: 'file.exportAll', labelKey: 'export.all', run: (c: MenuContext) => void exportBySettings(c.editor) },
  ];

  registerMenu('bar.export', (ctx) => exportEntries(ctx));

  registerMenu('bar.file', (ctx) => [
    { id: 'file.new', labelKey: 'file.new', run: () => openFileDialog('new') },
    { id: 'file.newTab', labelKey: 'tab.newTab', shortcut: 'mod+t', command: 'file.newTab' },
    // 桌面版才有（命令在 desktop/install.ts 里注册）：再开一个窗口，各自一份文档（#214）
    ...(desktopBridge() ? [{ id: 'file.newWindow', labelKey: 'desktop.newWindow', command: 'file.newWindow' }] : []),
    { id: 'file.open', labelKey: 'file.open', shortcut: 'mod+o', run: (c) => void openDocument(c.editor) },
    ...(supportsRecentFiles() ? [sub('file.recent', 'file.openRecent', recentItems)] : []),
    { id: 'file.placeImage', labelKey: 'image.place', command: 'image.pick' },
    {
      id: 'file.placeLinked',
      labelKey: 'links.place',
      run: (c) => void placeLinkedImages(c.editor),
      enabled: () => canLinkImages(),
    },
    'separator',
    { id: 'file.save', labelKey: 'file.save', shortcut: 'mod+s', run: (c) => void saveDocument(c.editor) },
    { id: 'file.saveAs', labelKey: 'file.saveAs', shortcut: 'mod+shift+s', run: (c) => void saveDocumentAs(c.editor) },
    { id: 'file.saveAsTemplate', labelKey: 'file.saveAsTemplate', run: () => openFileDialog('template') },
    { id: 'file.closeTab', labelKey: 'tab.closeTab', shortcut: 'mod+w', command: 'file.closeTab' },
    'separator',
    ...exportEntries(ctx),
    'separator',
    // 主题、界面语言（以前是标题栏右边的两个按钮）
    cmd('app.settings', undefined, { shortcut: 'mod+,' }),
  ]);

  registerMenu('bar.edit', (ctx) => [
    // 撤销、重做显示要撤销的是什么（"撤销 移动"）；不认识的事务名只显示"撤销"
    cmd('edit.undo', undefined, undoLabel(ctx, 'undo')),
    cmd('edit.redo', undefined, undoLabel(ctx, 'redo')),
    'separator',
    ...clipboardItems(ctx, false),
    'separator',
    cmd('edit.duplicate'),
    cmd('edit.delete'),
    cmd('node.rename'),
    'separator',
    cmd('edit.selectAll'),
    cmd('edit.deselect'),
    cmd('select.parent'),
    cmd('select.children'),
    cmd('select.next'),
    cmd('select.previous'),
    selectItems(),
  ]);

  registerMenu('bar.object', (ctx) => [
    ...arrangeItems(ctx),
    cmd('artboard.arrange', undefined, { run: () => openArrangeArtboardsDialog(true) }),
    'separator',
    ...structureItems(ctx),
    'separator',
    cmd('component.create'),
    cmd('component.goToMain'),
    cmd('component.reset'),
    cmd('component.detach'),
    'separator',
    ...imageItems(ctx),
    ...slideItems(ctx),
    'separator',
    ...stateItems(ctx),
    cmd('node.unlockAll'),
    cmd('node.showAll'),
  ]);

  registerMenu('bar.text', (ctx) => [
    cmd('text.toggle', 'bold'),
    cmd('text.toggle', 'italic'),
    cmd('text.toggle', 'underline'),
    cmd('text.toggle', 'strikethrough'),
    'separator',
    cmd('text.fontStep', 1),
    cmd('text.fontStep', -1),
    'separator',
    cmd('text.paragraph', { patch: { align: 'left' } }),
    cmd('text.paragraph', { patch: { align: 'center' } }),
    cmd('text.paragraph', { patch: { align: 'right' } }),
    cmd('text.paragraph', { patch: { align: 'justify' } }),
    'separator',
    cmd('text.list', 'bullet'),
    cmd('text.list', 'number'),
    'separator',
    cmd('text.vertical', undefined, {
      checked: () => {
        const texts = ctx.editor.selectedNodes().filter((n) => n.type === 'text');
        return texts.length > 0 && texts.every((n) => n.type === 'text' && n.vertical === true);
      },
    }),
    cmd('text.onPath'),
    cmd('text.releasePath'),
    cmd('text.flipPath'),
    'separator',
    cmd('text.outline'),
    'separator',
    cmd('text.addFonts'),
    cmd('text.documentFonts'),
  ]);

  registerMenu('bar.view', (ctx) => [
    cmd('view.setMode', 'canvas', { checked: () => ctx.editor.viewMode === 'canvas' }),
    cmd('view.setMode', 'slides', { checked: () => ctx.editor.viewMode === 'slides' }),
    'separator',
    cmd('view.zoomIn'),
    cmd('view.zoomOut'),
    cmd('view.zoomToFit'),
    cmd('view.zoom100'),
    cmd('view.zoomToSelection'),
    'separator',
    toggle('rulers'),
    rulerUnitItems(),
    toggle('guides'),
    toggle('guidesLocked'),
    toggle('pixelGrid'),
    toggle('layoutGrids'),
    toggle('sizeLabel'),
    toggle('cornerHandles'),
    toggle('modifierHints'),
    toggle('selectionToolbar'),
    toggle('marqueeContain'),
    snapItems(),
    cmd('guides.clearAll'),
    'separator',
    cmd('present.play'),
    cmd('present.playFromStart'),
    cmd('present.loop', undefined, {
      checked: () => ctx.editor.store.root.type === 'page' && ctx.editor.store.root.loop === true,
    }),
  ]);

  registerMenu('dock.tab', (ctx) => {
    const tab = ctx.subject ?? '';
    const move = (target: DropTarget): void => setLayout((current) => moveTab(current, tab, target));
    const firstGroup = (zone: ZoneId): DropTarget => {
      const group = getLayout().zones[zone].groups[0];
      return group ? { kind: 'tabs', group: group.id, index: group.tabs.length } : { kind: 'split', zone, index: 0 };
    };
    const where = findTab(getLayout(), tab);
    return [
      { id: 'tab.close', labelKey: 'dock.close', run: () => setLayout((current) => closeTab(current, tab)) },
      {
        id: 'tab.float',
        labelKey: 'dock.float',
        enabled: () => where?.kind !== 'float',
        run: () => move({ kind: 'float', x: Math.max(16, window.innerWidth - 640), y: 100, w: 300, h: 460 }),
      },
      'separator',
      {
        id: 'tab.left',
        labelKey: 'dock.toLeft',
        enabled: () => !(where?.kind === 'zone' && where.zone === 'left'),
        run: () => move(firstGroup('left')),
      },
      {
        id: 'tab.right',
        labelKey: 'dock.toRight',
        enabled: () => !(where?.kind === 'zone' && where.zone === 'right'),
        run: () => move(firstGroup('right')),
      },
      {
        id: 'tab.bottom',
        labelKey: 'dock.toBottom',
        enabled: () => !(where?.kind === 'zone' && where.zone === 'bottom'),
        run: () => move(firstGroup('bottom')),
      },
      'separator',
      { id: 'tab.reset', labelKey: 'dock.reset', run: resetLayout },
    ];
  });

  // 收起的停靠区那条细边上右键：显示小图标、大图标还是名字；点到某个面板时可以把整个停靠区展开
  registerMenu('dock.strip', (ctx) => {
    const tab = ctx.subject;
    return [
      {
        id: 'strip.icons',
        labelKey: 'dock.stripIcons',
        checked: () => getStripLabel() === 'icon',
        run: () => setStripLabel('icon'),
      },
      {
        id: 'strip.large',
        labelKey: 'dock.stripLarge',
        checked: () => getStripLabel() === 'large',
        run: () => setStripLabel('large'),
      },
      {
        id: 'strip.text',
        labelKey: 'dock.stripText',
        checked: () => getStripLabel() === 'text',
        run: () => setStripLabel('text'),
      },
      ...(tab
        ? [
            'separator' as const,
            {
              id: 'strip.expand',
              labelKey: 'dock.expandZone',
              run: () => setLayout(activateTab(getLayout(), tab)),
            },
          ]
        : []),
    ];
  });

  registerMenu('bar.window', () => [
    ...listDockPanels().map((panel): MenuItemDef => ({
      id: `panel:${panel.id}`,
      labelKey: panel.titleKey,
      command: 'dock.toggle',
      args: panel.id,
      checked: () => isTabVisible(getLayout(), panel.id),
    })),
    // 属性栏里的每一节都可以单独开成一个选项卡（图片调整、效果、导出……），停到右栏
    sub('sections', 'dock.sections', () =>
      sectionPanels().map((panel) => ({
        id: `section:${panel.id}`,
        labelKey: panel.titleKey,
        command: 'dock.toggle',
        args: panel.id,
        checked: () => isTabVisible(getLayout(), panel.id),
      })),
    ),
    'separator',
    sub('workspace', 'dock.workspace', () => {
      const saved = savedWorkspaces();
      return [
        ...WORKSPACE_PRESETS.map((preset) => ({
          id: `workspace:${preset}`,
          labelKey: `dock.preset.${preset}`,
          run: () => setLayout(presetLayout(preset, { width: window.innerWidth, height: window.innerHeight })),
        })),
        'separator',
        // 自己存的工作区
        ...saved.map((w): MenuItemDef => ({
          id: `workspace.saved:${w.name}`,
          labelKey: '',
          label: w.name,
          run: () => applyWorkspace(w.name),
        })),
        'separator',
        { id: 'workspace.save', labelKey: 'dock.saveWorkspace', run: () => openSaveWorkspace(true) },
        ...(saved.length > 0
          ? [
              sub('workspace.delete', 'dock.deleteWorkspace', () =>
                saved.map((w): MenuItemDef => ({
                  id: `workspace.delete:${w.name}`,
                  labelKey: '',
                  label: w.name,
                  run: () => deleteWorkspace(w.name),
                })),
              ),
            ]
          : []),
      ];
    }),
    { id: 'dock.reset', labelKey: 'dock.reset', run: resetLayout },
    cmd('dock.toggleSidebars', undefined, {
      checked: () => Boolean(getLayout().sidebarsHidden || getLayout().hidden),
    }),
    cmd('dock.toggleHidden', undefined, { checked: () => getLayout().hidden }),
  ]);

  registerMenu('bar.help', () => [
    { id: 'help.commandPalette', labelKey: 'menu.commandPalette', command: 'help.commandPalette' },
    { id: 'help.shortcuts', labelKey: 'menu.shortcuts', command: 'help.shortcuts' },
    'separator',
    // 桌面版才有（命令在 desktop/install.ts 里注册）
    ...(desktopBridge()
      ? [{ id: 'help.checkForUpdates', labelKey: 'desktop.checkForUpdates', command: 'help.checkForUpdates' }]
      : []),
    { id: 'help.about', labelKey: 'about.menu', command: 'help.about' },
  ]);
}

/** 顶部菜单栏的几栏，按顺序 */
export const MENU_BAR: readonly { id: string; labelKey: string }[] = [
  { id: 'bar.file', labelKey: 'menu.file' },
  { id: 'bar.edit', labelKey: 'menu.edit' },
  { id: 'bar.object', labelKey: 'menu.object' },
  { id: 'bar.text', labelKey: 'menu.text' },
  { id: 'bar.view', labelKey: 'menu.view' },
  { id: 'bar.window', labelKey: 'menu.window' },
  { id: 'bar.help', labelKey: 'menu.help' },
];

/** 右键点到的东西对应哪个菜单 */
export function contextMenuId(kind: 'text' | 'object' | 'artboard' | 'canvas' | 'guide' | 'ruler' | 'anchor'): string {
  return {
    text: 'canvas.text',
    anchor: 'canvas.anchor',
    object: 'canvas.object',
    artboard: 'canvas.artboard',
    canvas: 'canvas.empty',
    guide: 'canvas.guide',
    ruler: 'canvas.ruler',
  }[kind];
}

function currentTransition(ctx: MenuContext, id: NodeId) {
  const board = ctx.editor.store.get(id);
  return board?.type === 'artboard' ? board.deck?.transition : undefined;
}

// ───────────── 编辑文字时的剪贴板 ─────────────

function textareaCommand(textarea: HTMLTextAreaElement | null, command: 'cut' | 'copy'): void {
  if (!textarea) return;
  textarea.focus({ preventScroll: true });
  // execCommand 已经不推荐，但在用户点击里对输入框的复制、剪切三个浏览器都还支持，而且不用权限
  document.execCommand(command);
}

/**
 * 右键菜单里的"粘贴"：浏览器不让网页直接触发真正的粘贴，用异步剪贴板读出来。剪贴板里有 HTML 时（别的软件、
 * 我们自己复制的都有）做一个带着 HTML 和纯文字的粘贴事件交给文字工具，按 ⌘V 的同样规矩带着样式插进来；
 * 读不到 HTML（浏览器不支持读、或者只有纯文字）时按纯文字插
 */
/** 资源面板里一项（组件、样式）的"重命名"：切到资源页，那一项的名字进入改名状态 */
function renameAsset(id: string): MenuItemDef {
  return {
    id: 'asset.rename',
    labelKey: 'menu.rename',
    run: () => {
      showPanel('assets');
      requestAssetRename(id);
    },
  };
}

/** 打开最近：每个文件一项（最近的在前，带封面的缩略图），最后是清除记录；没有时一项灰的说明 */
function recentItems(): MenuEntry[] {
  const files = recentFiles();
  if (files.length === 0) return [{ id: 'recent.none', labelKey: 'file.noRecent' }];
  return [
    ...files.map((file, index): MenuItemDef => ({
      id: `recent:${index}`,
      labelKey: '',
      label: file.name,
      image: recentThumbnailUrl(file) ?? '',
      run: (c) => void openRecentFile(c.editor, file),
    })),
    'separator',
    { id: 'recent.clear', labelKey: 'file.clearRecent', run: () => void forgetRecentFile() },
  ];
}

/** 版式里的示例文字（标题、正文……），按当前语言 */
function layoutTexts(): LayoutTexts {
  return Object.fromEntries(LAYOUT_SLOTS.map((slot) => [slot, i18n.t(`layoutText.${slot}`)])) as LayoutTexts;
}

/** 选中一个对象，切到属性栏，露出其中的一节（背景在"外观"，网格在"版面网格"） */
function revealInInspector(ctx: MenuContext, id: NodeId, section: string): void {
  ctx.editor.select([id]);
  showPanel('properties');
  // 属性栏还没换成这个对象的各节时，那一节出来以后自己露出来
  revealSection(section);
}

/** 套用文字样式的子菜单：每个样式一项（用着的打勾），最后是断开；没有样式时一项灰的说明 */
function textStyleItems(ctx: MenuContext): MenuEntry[] {
  const styles = textStyles(ctx.editor.store);
  const linked = (id: string): boolean =>
    ctx.editor.selectedNodes().some((n) => n.type === 'text' && n.textStyle === id);
  if (styles.length === 0) return [{ id: 'textStyle.none', labelKey: 'style.noTexts' }];
  return [
    ...styles.map((style): MenuItemDef => ({
      id: `textStyle:${style.id}`,
      labelKey: '',
      label: style.name,
      command: 'style.text.apply',
      args: { id: style.id },
      checked: () => linked(style.id),
    })),
    'separator',
    cmd('style.text.detach', undefined, { labelKey: 'style.detach' }),
  ];
}

/**
 * 把剪贴板里的东西插进正在编辑的文字。别处复制来的带格式的文字（HTML）交给文字工具，按格式插；
 * plain 为 true 时（粘贴为纯文字）只要字，插进去的字用光标处的样式
 */
async function pasteIntoTextarea(textarea: HTMLTextAreaElement | null, plain = false): Promise<void> {
  if (!textarea) return;
  try {
    let html = '';
    let text: string | null = null;
    try {
      if (plain) throw new Error('plain');
      for (const item of await navigator.clipboard.read()) {
        if (item.types.includes('text/html')) html ||= await (await item.getType('text/html')).text();
        if (item.types.includes('text/plain')) text ??= await (await item.getType('text/plain')).text();
      }
    } catch {
      // 不支持 read() 的浏览器：只读纯文字
    }
    text ??= await navigator.clipboard.readText();
    textarea.focus({ preventScroll: true });
    if (html) {
      const data = new DataTransfer();
      data.setData('text/html', html);
      data.setData('text/plain', text);
      const event = new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true });
      // 文字工具认出来就会取消默认处理；没认出来（比如读不出字）时照纯文字插
      if (!textarea.dispatchEvent(event)) return;
    }
    textarea.setRangeText(text, textarea.selectionStart, textarea.selectionEnd, 'end');
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  } catch {
    toast(i18n.t('clipboard.readDenied'), 'error');
  }
}

function selectAllText(textarea: HTMLTextAreaElement | null): void {
  if (!textarea) return;
  textarea.focus({ preventScroll: true });
  textarea.select();
  textarea.dispatchEvent(new Event('select', { bubbles: true }));
}
