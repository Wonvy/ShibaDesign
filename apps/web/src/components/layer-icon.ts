import {
  Circle,
  Component,
  Crop,
  Diamond,
  Frame,
  Group,
  Hash,
  Image,
  Pentagon,
  Spline,
  Square,
  SquareDashed,
  SquaresUnite,
  Star,
  Type,
  type LucideIcon,
} from 'lucide-react';
import { isComponent, isInstance, type SceneNode } from '@shiba/core';
import { isMaskNode, type Editor } from '@shiba/editor';

const ICONS: Record<string, LucideIcon> = {
  artboard: Frame,
  frame: Hash,
  rect: Square,
  ellipse: Circle,
  polygon: Pentagon,
  path: Spline,
  boolean: SquaresUnite,
  text: Type,
  group: Group,
};

/**
 * 一个对象在图层面板、"选择图层"菜单里的图标：按类型，蒙版组和组里当蒙版的那个对象、主组件、实例、
 * 带图片的形状、星形各有自己的，一眼看出是什么
 */
export function layerIcon(editor: Editor, node: SceneNode): LucideIcon {
  if (isMaskNode(editor, node)) return SquareDashed;
  if (isComponent(node)) return Component;
  if (isInstance(node)) return Diamond;
  if (node.type === 'group' && node.mask) return Crop;
  if ('fill' in node && node.fill?.type === 'image') return Image;
  if (node.type === 'polygon' && node.innerRatio !== undefined) return Star;
  return ICONS[node.type] ?? Square;
}
