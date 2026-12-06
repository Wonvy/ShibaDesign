import type { Editor } from '../editor';
import { createAnchorPointTool } from './anchor-point';
import { createCloneStampTool } from './clone-stamp';
import { registerDirectSelectTool } from './direct-select';
import { createEyedropperTool } from './eyedropper';
import { createHandTool } from './hand';
import { createLineTool } from './line';
import { createMagicWandTool } from './magic-wand';
import { createMatteBrushTool } from './matte-brush';
import { createMosaicBrushTool } from './mosaic-brush';
import { createPatchTool } from './patch';
import { createPencilTool } from './pencil';
import { createQuickSelectTool } from './quick-select';
import { createScaleTool } from './scale';
import { createSpotHealingTool } from './spot-healing';
import { createZoomTool } from './zoom';
import { createMotionPathTool } from './motion-path';
import { createPenTool } from './pen';
import { createSelectTool } from './select';
import { createShapeTool } from './shape';
import { registerTextTool } from './text';

/** 注册所有内置工具 */
export function registerBuiltinTools(editor: Editor): void {
  editor.tools
    .register(createSelectTool())
    .register(createHandTool())
    .register(createShapeTool('rect'))
    .register(createShapeTool('ellipse'))
    .register(createShapeTool('polygon'))
    .register(createShapeTool('star'))
    .register(createShapeTool('frame'))
    .register(createLineTool('line'))
    .register(createLineTool('arrow'))
    .register(createPencilTool())
    .register(createEyedropperTool())
    .register(createZoomTool())
    .register(createScaleTool())
    .register(createPenTool())
    .register(createAnchorPointTool())
    .register(createMotionPathTool())
    .register(createMatteBrushTool())
    .register(createMagicWandTool())
    .register(createQuickSelectTool())
    .register(createCloneStampTool())
    .register(createPatchTool())
    .register(createSpotHealingTool())
    .register(createMosaicBrushTool());
  registerTextTool(editor);
  registerDirectSelectTool(editor);
}

export type { DragHint, Tool } from './tool';
export {
  ANCHOR_POINT_CURSOR,
  EYEDROPPER_CURSOR,
  PATH_RESHAPE_CURSOR,
  PENCIL_CURSOR,
  PEN_ADD_CURSOR,
  PEN_CLOSE_CURSOR,
  PEN_CONTINUE_CURSOR,
  PEN_CONVERT_CURSOR,
  PEN_CURSOR,
  PEN_REMOVE_CURSOR,
  PEN_START_CURSOR,
  PRECISE_CURSOR,
  preciseCursor,
} from './cursors';
export type { TextToggle } from './text';
export { dragRect } from './shape';
export { scaleOrigin } from './scale';
export { hasMatteBrushTarget, matteBrushTarget } from './matte-brush';
export {
  imageCoordMapping,
  imageTargetOf,
  pickImageToolTarget,
  readComposedPixels,
  sharedRetouchCollector,
  type ImageCoordMapping,
  type ImageToolTarget,
  type InpaintSolver,
  type PoissonSolver,
} from './image-retouch';
export { steppedFontSize } from './text';
export { DEFAULT_PENCIL_TOLERANCE, MAX_PENCIL_TOLERANCE, MIN_PENCIL_TOLERANCE, pencilAnchors } from './pencil';
