import { hasShapeStyle, isInstanceCopy } from '@shiba/core';
import { animationTargetOf, slideLayerOf } from '@shiba/editor';
import { AnimationPanel } from './AnimationPanel';
import { AppearancePanel } from './AppearancePanel';
import { AlignPanel, BooleanPanel, MaskPanel, OrderPanel } from './ArrangePanels';
import { ComponentPanel, showComponentPanel } from './ComponentPanel';
import { EffectsPanel } from './EffectsPanel';
import { ExportPanel } from './ExportPanel';
import { FramePanel } from './FramePanel';
import { ImagePanel } from './ImagePanel';
import { LayoutGridPanel } from './LayoutGridPanel';
import { PathPanel } from './PathPanel';
import { PolygonPanel } from './PolygonPanel';
import { PrototypePanel } from './PrototypePanel';
import { TextPanel } from './TextPanel';
import { TransformPanel } from './TransformPanel';
import { VariableModePanel, showVariableModePanel } from './VariableModePanel';
import { registerPanel, type PanelProps } from './registry';

function hasNodeAnimation({ editor, nodes }: PanelProps): boolean {
  return nodes.some((node) => {
    const hit = animationTargetOf(editor.store, node.id);
    return Boolean(hit?.slide.deck?.animations?.some((a) => a.target === hit.target.id));
  });
}

/** 注册内置的属性面板。顺序由 order 决定：高频编辑置顶，低频或未启用的属性默认折叠 */
export function registerBuiltinPanels(): void {
  registerPanel({ id: 'align', titleKey: 'panel.align', order: 10, component: AlignPanel });
  registerPanel({ id: 'transform', titleKey: 'panel.transform', order: 20, component: TransformPanel });
  registerPanel({
    id: 'frame',
    titleKey: 'panel.frame',
    order: 22,
    when: ({ nodes }) => nodes.every((n) => n.type === 'frame'),
    component: FramePanel,
  });
  registerPanel({
    id: 'polygon',
    titleKey: 'panel.polygon',
    order: 24,
    when: ({ nodes }) => nodes.every((n) => n.type === 'polygon'),
    component: PolygonPanel,
  });
  registerPanel({
    id: 'text',
    titleKey: 'panel.text',
    order: 26,
    when: ({ nodes }) => nodes.some((n) => n.type === 'text'),
    component: TextPanel,
  });
  registerPanel({ id: 'appearance', titleKey: 'panel.appearance', order: 30, component: AppearancePanel });
  registerPanel({
    id: 'image',
    titleKey: 'panel.image',
    order: 35,
    when: ({ nodes }) => nodes.some((n) => 'fill' in n && n.fill?.type === 'image'),
    component: ImagePanel,
  });
  registerPanel({
    id: 'effects',
    titleKey: 'panel.effects',
    order: 40,
    defaultCollapsed: ({ nodes }) => !nodes.some((n) => (n.effects?.length ?? 0) > 0),
    component: EffectsPanel,
  });
  registerPanel({
    id: 'component',
    titleKey: 'panel.component',
    order: 45,
    when: ({ editor, nodes }) => showComponentPanel(editor, nodes),
    component: ComponentPanel,
  });
  registerPanel({
    id: 'variableMode',
    titleKey: 'panel.variableMode',
    order: 48,
    when: showVariableModePanel,
    component: VariableModePanel,
  });
  registerPanel({
    id: 'layoutGrids',
    titleKey: 'panel.layoutGrids',
    order: 50,
    when: ({ nodes }) => nodes.every((n) => n.type === 'frame' || n.type === 'artboard'),
    defaultCollapsed: ({ nodes }) => !nodes.some((n) => 'layoutGrids' in n && (n.layoutGrids?.length ?? 0) > 0),
    component: LayoutGridPanel,
  });
  registerPanel({
    id: 'order',
    titleKey: 'panel.order',
    order: 60,
    when: ({ nodes }) => nodes.some((n) => n.type !== 'artboard'),
    defaultCollapsed: true,
    component: OrderPanel,
  });
  registerPanel({
    id: 'path',
    titleKey: 'panel.path',
    order: 62,
    // 实例里的对象不能改结构（轮廓化、偏移路径都会换掉节点），按钮全是灰的，干脆不显示
    when: ({ nodes }) => nodes.some((n) => (n.type === 'text' || hasShapeStyle(n)) && !isInstanceCopy(n)),
    defaultCollapsed: true,
    component: PathPanel,
  });
  registerPanel({
    id: 'boolean',
    titleKey: 'panel.boolean',
    order: 64,
    when: ({ nodes }) => nodes.some((n) => n.type === 'boolean') || nodes.filter(hasShapeStyle).length >= 2,
    defaultCollapsed: ({ nodes }) => !nodes.some((n) => n.type === 'boolean'),
    component: BooleanPanel,
  });
  registerPanel({
    id: 'mask',
    titleKey: 'panel.mask',
    order: 66,
    when: ({ nodes }) =>
      nodes.filter((n) => n.type !== 'artboard').length >= 2 ||
      (nodes.length === 1 && nodes[0]!.type === 'group' && !!nodes[0]!.mask),
    defaultCollapsed: ({ nodes }) => !nodes.some((n) => n.type === 'group' && Boolean(n.mask)),
    component: MaskPanel,
  });
  registerPanel({
    id: 'export',
    titleKey: 'panel.export',
    order: 70,
    defaultCollapsed: ({ nodes }) => !nodes.some((n) => (n.exports?.length ?? 0) > 0),
    component: ExportPanel,
  });
  registerPanel({
    id: 'prototype',
    titleKey: 'panel.prototype',
    order: 75,
    when: ({ nodes }) => nodes.every((n) => n.type !== 'artboard'),
    defaultCollapsed: ({ nodes }) => !nodes.some((n) => (n.interactions?.length ?? 0) > 0),
    component: PrototypePanel,
  });
  registerPanel({
    id: 'animation',
    titleKey: 'panel.animation',
    order: 80,
    when: ({ editor, nodes }) => nodes.some((n) => slideLayerOf(editor.store, n.id) !== null),
    defaultCollapsed: (props) => !hasNodeAnimation(props),
    component: AnimationPanel,
  });
}

export { SlidePanel } from './AnimationPanel';
export { listPanels, registerPanel } from './registry';
export type { PanelDef, PanelProps } from './registry';
