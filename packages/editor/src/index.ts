import { registerBuiltinCommands } from './commands';
import { Editor, type EditorOptions } from './editor';
import { registerBuiltinTools } from './tools';

/** 创建一个装好全部内置工具和命令的编辑器 */
export function createEditor(options: EditorOptions): Editor {
  const editor = new Editor(options);
  registerBuiltinTools(editor);
  registerBuiltinCommands(editor);
  return editor;
}

export { Editor } from './editor';
export type { EditorOptions, LayoutDragPreview, SelectionFrame } from './editor';
export type { AlignGuideLine, AlignPreview } from './align-preview';
export * from './types';
export * from './registry';
export * from './keymap';
export * from './commands';
export * from './tools';
export * from './resize';
export { flowChildren, layoutFrame, layoutFrames, layoutOrder, relayoutAll } from './auto-layout';
export * from './ops';
export * from './pixel-selection';
export * from './fill-handles';
export * from './motion-handles';
export { isImagePlaceholder, showsPlaceholder } from './placeholders';
export * from './clipboard';
export {
  canReplaceWithIcon,
  iconDropTarget,
  photoDropTarget,
  selectedIconTargets,
  selectedPhotoTargets,
} from './drop-target';
export * from './snap';
export { RULER_SIZE, rulerStep } from './guides';
export type { GuideHit } from './guides';
export * from './corner-handles';
export * from './polygon-handles';
export * from './text-path-handles';
export * from './prototype-handles';
export * from './layout-handles';
export * from './spacing-handles';
export { scaleUniform, scaledParams } from './scale';
export { fitCurve } from './curve-fit';
export { MAX_TEXT_PARTS, textAnimationParts, textAnimationSplittable, type TextPart } from './text-parts';
export {
  expressionContextOf,
  keyframeTarget,
  keyframeTargets,
  patchAnimation,
  positionInSpan,
  slideAnimationTimeline,
  slideLayerNames,
  slideLayerOrder,
  writeTracks,
  type AnimationScene,
  type AnimationTime,
  type KeyframeTarget,
} from './keyframe-time';
