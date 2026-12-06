import { hasShapeStyle, isComponent, isInstance, type SceneNode } from '@shiba/core';
import type { TextEditing } from '@shiba/editor';

/**
 * 选中浮动工具栏的上下文类型：按当前选中的单个或多个元素自动决定呈现哪一套高频工具。
 * 拆成纯函数模块，方便在 Node 单元测试里核对单选、多选、文本编辑、锁定等所有组合。
 */
export type SelectionToolbarKind =
  | 'locked'
  | 'text-editing'
  | 'single-text'
  | 'single-image'
  | 'single-line'
  | 'single-shape'
  | 'single-frame'
  | 'single-group'
  | 'single-artboard'
  | 'multi-text'
  | 'multi-image'
  | 'multi-shape'
  | 'multi-mixed';

/** 浮动工具栏里按功能分组的区块标识，渲染层按这个顺序排按钮和分隔线 */
export type SelectionToolbarSection =
  | 'count'
  | 'text-font'
  | 'text-format'
  | 'fill'
  | 'stroke'
  | 'line-style'
  | 'corner'
  | 'image-actions'
  | 'frame-actions'
  | 'group-actions'
  | 'artboard-actions'
  | 'path-actions'
  | 'boolean'
  | 'align'
  | 'multi-structure'
  | 'transform'
  | 'opacity'
  | 'order'
  | 'common'
  | 'locked-actions';

export interface SelectionToolbarDescriptor {
  kind: SelectionToolbarKind;
  count: number;
  sections: SelectionToolbarSection[];
  isMask: boolean;
  isComponent: boolean;
  isInstance: boolean;
  isBoolean: boolean;
  isPath: boolean;
  hasAutoLayout: boolean;
  canSwapText: boolean;
  canSwapPosition: boolean;
  canDistribute: boolean;
  /** 选中对象里是否有能旋转/带上方旋转手柄的节点（决定弹出高度是否避开旋转手柄） */
  hasRotateHandle: boolean;
}

/** 节点是不是带图片填充的形状 */
export function isImageNode(node: SceneNode): boolean {
  return (hasShapeStyle(node) || isVectorShapeNode(node)) && 'fill' in node && node.fill?.type === 'image';
}

/** 节点是不是矢量形状类（矩形、椭圆、路径、布尔组，不含画框/画板） */
export function isVectorShapeNode(node: SceneNode): boolean {
  return node.type === 'rect' || node.type === 'ellipse' || node.type === 'path' || node.type === 'boolean';
}

/** 节点是不是开放路径（直线、箭头、没闭合的钢笔/铅笔路径） */
export function isOpenPathNode(node: SceneNode): boolean {
  return node.type === 'path' && node.subpaths.some((sub) => !sub.closed);
}

/** 哪些工具下才应该弹出选中浮动工具栏：选择工具，或文本工具且正在编辑文字 */
export function isSelectionToolbarTool(tool: string, textEditing: TextEditing | null): boolean {
  if (tool === 'select') return true;
  if (tool === 'text' && textEditing !== null) return true;
  return false;
}

/**
 * 按选中的节点和文本编辑状态，解析浮动工具栏的上下文类型与要展示的工具分区。
 * 没有任何有效选中节点时返回 null。
 */
export function resolveSelectionToolbar(
  nodes: readonly SceneNode[],
  textEditing: TextEditing | null,
): SelectionToolbarDescriptor | null {
  if (nodes.length === 0) return null;

  const base = {
    count: nodes.length,
    isMask: false,
    isComponent: false,
    isInstance: false,
    isBoolean: false,
    isPath: false,
    hasAutoLayout: false,
    canSwapText: false,
    canSwapPosition: false,
    canDistribute: nodes.length >= 3,
    hasRotateHandle: nodes.some((n) => n.type !== 'artboard'),
  };

  // 1. 正在编辑文字：紧贴鼠标/选区只放字符和段落高频工具，不放删除/层序等干扰编辑的项
  if (textEditing) {
    const editingNode = nodes.find((n) => n.id === textEditing.nodeId && n.type === 'text');
    if (editingNode) {
      return {
        ...base,
        kind: 'text-editing',
        count: 1,
        sections: ['text-font', 'text-format'],
        hasRotateHandle: false,
      };
    }
  }

  // 2. 全部锁定：只显示解锁和基础查看操作，避免一整排灰掉的按钮
  if (nodes.every((n) => n.locked)) {
    return {
      ...base,
      kind: 'locked',
      sections: nodes.length > 1 ? ['count', 'locked-actions'] : ['locked-actions'],
      hasRotateHandle: false,
    };
  }

  // 3. 单选
  if (nodes.length === 1) {
    const node = nodes[0]!;
    if (node.type === 'text') {
      return {
        ...base,
        kind: 'single-text',
        sections: ['text-font', 'text-format', 'opacity', 'order', 'common'],
      };
    }
    if (isImageNode(node)) {
      const sections: SelectionToolbarSection[] = ['image-actions'];
      if (node.type === 'rect') sections.push('corner');
      sections.push('stroke', 'opacity', 'transform', 'order', 'common');
      return {
        ...base,
        kind: 'single-image',
        sections,
      };
    }
    if (isOpenPathNode(node)) {
      return {
        ...base,
        kind: 'single-line',
        isPath: true,
        sections: ['stroke', 'line-style', 'path-actions', 'opacity', 'order', 'common'],
      };
    }
    if (node.type === 'frame') {
      return {
        ...base,
        kind: 'single-frame',
        hasAutoLayout: node.layout !== undefined,
        sections: ['fill', 'stroke', 'corner', 'frame-actions', 'opacity', 'order', 'common'],
      };
    }
    if (isVectorShapeNode(node)) {
      const isBoolean = node.type === 'boolean';
      const isPath = node.type === 'path';
      const sections: SelectionToolbarSection[] = ['fill', 'stroke'];
      if (node.type === 'rect') sections.push('corner');
      if (isPath || isBoolean) sections.push('path-actions');
      sections.push('opacity', 'transform', 'order', 'common');
      return {
        ...base,
        kind: 'single-shape',
        isBoolean,
        isPath,
        sections,
      };
    }
    if (node.type === 'group') {
      return {
        ...base,
        kind: 'single-group',
        isMask: Boolean(node.mask),
        isComponent: isComponent(node),
        isInstance: isInstance(node),
        sections: ['group-actions', 'opacity', 'transform', 'order', 'common'],
      };
    }
    if (node.type === 'artboard') {
      return {
        ...base,
        kind: 'single-artboard',
        hasRotateHandle: false,
        sections: ['fill', 'artboard-actions', 'common'],
      };
    }
  }

  // 4. 多选：自动按同类型（全文字 / 全图片 / 全形状）或混合选区呈现对应的高频工具
  const active = nodes.filter((n) => !n.locked);
  const effective = active.length > 0 ? active : nodes;
  const allText = effective.every((n) => n.type === 'text');
  const allImages = effective.every(isImageNode);
  const allShapes = effective.every(isVectorShapeNode) && !allImages;
  const canSwapPosition = effective.length === 2 && effective.every((n) => n.type !== 'artboard');
  const canSwapText = effective.length === 2 && allText;

  if (allText) {
    return {
      ...base,
      kind: 'multi-text',
      canSwapText,
      canSwapPosition,
      sections: ['count', 'text-font', 'text-format', 'align', 'multi-structure', 'common'],
    };
  }

  if (allImages) {
    return {
      ...base,
      kind: 'multi-image',
      canSwapPosition,
      sections: ['count', 'align', 'multi-structure', 'opacity', 'order', 'common'],
    };
  }

  if (allShapes) {
    return {
      ...base,
      kind: 'multi-shape',
      canSwapPosition,
      sections: ['count', 'fill', 'stroke', 'boolean', 'align', 'multi-structure', 'order', 'common'],
    };
  }

  return {
    ...base,
    kind: 'multi-mixed',
    canSwapPosition,
    sections: ['count', 'align', 'multi-structure', 'opacity', 'order', 'common'],
  };
}

/**
 * 根据鼠标滚轮方向计算下一个参数值：向上滚（deltaY < 0）增大，向下滚减小；
 * 按住 Shift 用大步长，结果按 min/max 夹紧并保留一位小数避免浮点尾数。
 * deltaY 为 0（例如纯横向滚动）时返回 null 表示不处理。
 */
export function stepValueByWheel(
  current: number,
  deltaY: number,
  options: { min?: number; max?: number; step?: number; shiftStep?: number; shiftKey?: boolean } = {},
): number | null {
  if (deltaY === 0 || !Number.isFinite(deltaY)) return null;
  const step = options.shiftKey ? (options.shiftStep ?? 10) : (options.step ?? 1);
  const direction = deltaY < 0 ? 1 : -1;
  let next = Math.round((current + step * direction) * 10) / 10;
  if (options.min !== undefined) next = Math.max(options.min, next);
  if (options.max !== undefined) next = Math.min(options.max, next);
  return next;
}
