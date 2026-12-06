import type { Editor } from '../editor';
import {
  addAnimation,
  drawAnimationPath,
  copyAnimationTo,
  moveAnimation,
  removeAnimation,
  reverseAnimationPath,
  setTransition,
  setSlideAdvance,
  setPresentationLoop,
  setSlideSound,
  setSoundtrack,
  updateAnimation,
} from './animation';
import {
  alignSelection,
  distributeGapSelection,
  distributeSelection,
  keyObjectCommand,
  orderSelection,
} from './arrange';
import { addArtboard, deleteArtboard, duplicateActiveArtboard, placeFrame } from './artboard';
import { matchCornerRadius, matchRotation, matchSize, stepBlend, swapPosition, swapText } from './match';
import { createBoolean, releaseBoolean, setBooleanOp } from './boolean';
import {
  createComponent,
  detachInstances,
  goToMainComponent,
  placeInstance,
  resetInstances,
  swapInstances,
  setInstanceResizeMode,
} from './component';
import { addSlideFromMaster, makeMaster } from './master';
import {
  addComponentProp,
  addVariant,
  addVariantProperty,
  bindComponentProp,
  combineVariants,
  removeComponentProp,
  removeVariantProperty,
  renameVariantProperty,
  setComponentPropValue,
  setExposedInstance,
  setInstanceVariant,
  setVariantValue,
  updateComponentProp,
} from './variants';
import {
  addNumberVariable,
  addVariableMode,
  bindNumberVariable,
  removeNumberVariable,
  removeVariableMode,
  renameVariableMode,
  setVariableMode,
  updateNumberVariable,
  setBoardVariableMode,
  setColorAlias,
  setNumberAlias,
} from './variables';
import { importLibraryCommand } from './library';
import { addAutoLayout, createGroup, releaseGroup, removeAutoLayout, wrapInFrame } from './group';
import { insertIcon, replaceIcon } from './icon';
import {
  applySelectionToMatte,
  applySelectionToMatteAsync,
  clearImageRetouch,
  clearPixelSelection,
  contentAwareFillSelection,
  contentAwareFillSelectionAsync,
  copyImageAdjustments,
  createLocalAdjustmentFromSelection,
  createLocalAdjustmentFromSelectionAsync,
  embedImage,
  expandPixelSelection,
  extractSelectionToLayer,
  extractSelectionToLayerAsync,
  featherPixelSelection,
  invertLocalAdjustment,
  invertPixelSelection,
  pasteImageAdjustments,
  placeImage,
  refinePixelSelection,
  relinkImage,
  removeLocalAdjustment,
  setImageFill,
  setImageMatte,
  toggleImageRetouch,
  toggleLocalAdjustment,
  toggleQuickMask,
  updateImageLink,
} from './image';
import { createMask, releaseMask, setMaskMode, toggleMask } from './mask';
import {
  arrangeArtboards,
  fitArtboard,
  moveNodes,
  moveSlide,
  moveToSlide,
  reorderSlides,
  resetImageRatio,
  selectByStyle,
  setSlideSection,
  soloNode,
  toggleSkip,
  toggleSlide,
} from './organize';
import { divideShapes, flattenShapes, offsetPath, outlineStroke, outlineText, trimShapes } from './path';
import { copyProperties, pasteProperties } from './properties';
import {
  addColorStyle,
  addTextStyle,
  applyColorStyle,
  applyTextStyleCommand,
  detachColorStyle,
  detachTextStyle,
  redefineTextStyle,
  removeColorStyle,
  removeTextStyle,
  updateColorStyle,
  updateTextStyle,
  addEffectStyle,
  applyEffectStyle,
  detachEffectStyle,
  redefineEffectStyle,
  removeEffectStyle,
  updateEffectStyle,
  addGradientStyle,
  applyGradientStyle,
  detachGradientStyle,
  redefineGradientStyle,
  removeGradientStyle,
  updateGradientStyle,
  addGridStyle,
  applyGridStyle,
  detachGridStyle,
  redefineGridStyle,
  removeGridStyle,
  updateGridStyle,
  setStyleRole,
  moveStyle,
} from './style';
import { DEFAULT_REASONS } from './reasons';
import { flipTextPath, placeTextOnPath, releaseTextPath } from './text-path';
import { flipSelection, rotateSelection, scaleSelection } from './transform';
import {
  deleteSelection,
  deselect,
  duplicate,
  duplicateNudge,
  nudge,
  redo,
  resizeBy,
  selectAll,
  setTool,
  undo,
} from './edit';
import {
  selectChildren,
  selectInverse,
  selectNext,
  selectParent,
  selectPrevious,
  selectSame,
  showAll,
  toggleLock,
  toggleVisible,
  unlockAll,
} from './select';
import {
  clearAllGuides,
  clearGuides,
  removeGuide,
  setAlignReference,
  setGuide,
  setTransformOrigin,
  setViewMode,
  toggleView,
  setRulerUnit,
  zoom100,
  zoomIn,
  zoomOut,
  zoomToFit,
  zoomToSelection,
} from './view';

/** 注册所有内置命令 */
export function registerBuiltinCommands(editor: Editor): void {
  editor.commands
    .register(undo)
    .register(redo)
    .register(placeTextOnPath)
    .register(releaseTextPath)
    .register(flipTextPath)
    .register(deleteSelection)
    .register(duplicate)
    .register(selectAll)
    .register(deselect)
    .register(nudge)
    .register(setTool)
    .register(alignSelection)
    .register(keyObjectCommand)
    .register(distributeSelection)
    .register(distributeGapSelection)
    .register(orderSelection)
    .register(matchSize)
    .register(matchRotation)
    .register(matchCornerRadius)
    .register(stepBlend)
    .register(swapPosition)
    .register(swapText)
    .register(createBoolean)
    .register(releaseBoolean)
    .register(setBooleanOp)
    .register(addArtboard)
    .register(duplicateActiveArtboard)
    .register(deleteArtboard)
    .register(zoomIn)
    .register(zoomOut)
    .register(zoomToFit)
    .register(zoom100)
    .register(setViewMode)
    .register(placeImage)
    .register(setImageFill)
    .register(updateImageLink)
    .register(relinkImage)
    .register(embedImage)
    .register(copyImageAdjustments)
    .register(pasteImageAdjustments)
    .register(setImageMatte)
    .register(toggleImageRetouch)
    .register(clearImageRetouch)
    .register(clearPixelSelection)
    .register(invertPixelSelection)
    .register(featherPixelSelection)
    .register(expandPixelSelection)
    .register(refinePixelSelection)
    .register(applySelectionToMatte)
    .register(extractSelectionToLayer)
    .register(toggleQuickMask)
    .register(contentAwareFillSelection)
    .register(createLocalAdjustmentFromSelection)
    .register(toggleLocalAdjustment)
    .register(invertLocalAdjustment)
    .register(removeLocalAdjustment)
    .register(createGroup)
    .register(releaseGroup)
    .register(wrapInFrame)
    .register(addAutoLayout)
    .register(removeAutoLayout)
    .register(insertIcon)
    .register(replaceIcon)
    .register(placeFrame)
    .register(createMask)
    .register(releaseMask)
    .register(setMaskMode)
    .register(rotateSelection)
    .register(flipSelection)
    .register(addAnimation)
    .register(updateAnimation)
    .register(removeAnimation)
    .register(moveAnimation)
    .register(copyAnimationTo)
    .register(setTransition)
    .register(setSlideAdvance)
    .register(setPresentationLoop)
    .register(setSlideSound)
    .register(setSoundtrack)
    .register(reverseAnimationPath)
    .register(drawAnimationPath)
    .register(outlineStroke)
    .register(offsetPath)
    .register(outlineText)
    .register(createComponent)
    .register(placeInstance)
    .register(detachInstances)
    .register(resetInstances)
    .register(swapInstances)
    .register(setInstanceResizeMode)
    .register(combineVariants)
    .register(addVariant)
    .register(setVariantValue)
    .register(renameVariantProperty)
    .register(addVariantProperty)
    .register(removeVariantProperty)
    .register(setInstanceVariant)
    .register(addComponentProp)
    .register(updateComponentProp)
    .register(removeComponentProp)
    .register(bindComponentProp)
    .register(setComponentPropValue)
    .register(setExposedInstance)
    .register(addVariableMode)
    .register(setVariableMode)
    .register(renameVariableMode)
    .register(removeVariableMode)
    .register(addNumberVariable)
    .register(updateNumberVariable)
    .register(removeNumberVariable)
    .register(bindNumberVariable)
    .register(setBoardVariableMode)
    .register(setColorAlias)
    .register(setNumberAlias)
    .register(makeMaster)
    .register(addSlideFromMaster)
    .register(importLibraryCommand)
    .register(goToMainComponent)
    .register(addColorStyle)
    .register(updateColorStyle)
    .register(removeColorStyle)
    .register(applyColorStyle)
    .register(detachColorStyle)
    .register(addTextStyle)
    .register(updateTextStyle)
    .register(redefineTextStyle)
    .register(removeTextStyle)
    .register(applyTextStyleCommand)
    .register(detachTextStyle)
    .register(copyProperties)
    .register(pasteProperties)
    .register(duplicateNudge)
    .register(resizeBy)
    .register(zoomToSelection)
    .register(toggleMask)
    .register(flattenShapes)
    .register(divideShapes)
    .register(trimShapes)
    .register(selectParent)
    .register(selectChildren)
    .register(selectNext)
    .register(selectPrevious)
    .register(selectInverse)
    .register(selectSame)
    .register(toggleLock)
    .register(toggleVisible)
    .register(unlockAll)
    .register(showAll)
    .register(moveToSlide)
    .register(moveSlide)
    .register(toggleSlide)
    .register(fitArtboard)
    .register(soloNode)
    .register(selectByStyle)
    .register(resetImageRatio)
    .register(moveNodes)
    .register(reorderSlides)
    .register(toggleSkip)
    .register(setSlideSection)
    .register(arrangeArtboards)
    .register(addEffectStyle)
    .register(applyEffectStyle)
    .register(updateEffectStyle)
    .register(redefineEffectStyle)
    .register(removeEffectStyle)
    .register(detachEffectStyle)
    .register(addGradientStyle)
    .register(applyGradientStyle)
    .register(updateGradientStyle)
    .register(redefineGradientStyle)
    .register(removeGradientStyle)
    .register(detachGradientStyle)
    .register(addGridStyle)
    .register(applyGridStyle)
    .register(updateGridStyle)
    .register(redefineGridStyle)
    .register(removeGridStyle)
    .register(detachGridStyle)
    .register(setStyleRole)
    .register(moveStyle)
    .register(scaleSelection)
    .register(toggleView)
    .register(setRulerUnit)
    .register(setAlignReference)
    .register(setTransformOrigin)
    .register(clearGuides)
    .register(clearAllGuides)
    .register(setGuide)
    .register(removeGuide);
  for (const [id, reason] of Object.entries(DEFAULT_REASONS)) editor.commands.setReason(id, reason);
}

export type { Command } from './command';
export { CommandRegistry } from './command';
export { REASON_IDS, type ReasonId } from './reasons';
export type { AlignArgs, AlignCommandArg, AlignTargetMode, DistributeGapArgs, OrderMode } from './arrange';
export { alignBoxesOf, effectiveAlignReference, previewAlign, previewDistribute } from './arrange';
export type {
  MatchAxis,
  MatchCornerArgs,
  MatchRotationArgs,
  MatchSizeArgs,
  MatchSizeCommandArg,
  StepBlendArgs,
  SwapPositionArgs,
} from './match';
export {
  matchReference,
  previewAnchorOrigin,
  previewMatchSize,
  previewStepBlend,
  previewSwapPosition,
  resizeAroundOrigin,
  worldAnchorOf,
} from './match';
export type { SameKind } from './select';
export type { ArrangeArtboardsArgs, MoveNodesArgs, ReorderSlidesArgs, SlideMove } from './organize';
export { playableSlides } from './organize';
export type { ViewToggle } from './view';
export { cloneNodes } from './edit';
export type { OffsetPathArgs } from './path';
export type { AddArtboardArgs, PlaceFrameArgs } from './artboard';
export {
  applyIconStyleToTree,
  extractTargetStyle,
  fitScale,
  iconPathData,
  insertIconNode,
  replaceIconNode,
  replaceIconNodes,
  type IconNode,
  type IconTargetStyle,
  type InsertIconArgs,
  type ReplaceIconArgs,
} from './icon';
export {
  animationTargetOf,
  isAnimationTarget,
  pruneAnimations,
  setAnimationPath,
  setSlideNotes,
  slideLayerOf,
  slideTransformOf,
} from './animation';
export { isMaskNode } from './mask';
export { mainOf } from './component';
export { masterOfSlide, slideMasters, slidesUsingMaster } from './master';
export { importLibrary, libraryId, libraryNames } from './library';
export type { ImportLibraryArgs, ImportLibraryResult } from './library';
export type { MakeMasterArgs } from './master';
export type { PlaceInstanceArgs } from './component';
export { selectionColor } from './style';
export { hasCopiedProperties } from './properties';
export {
  applySelectionToMatteAsync,
  canHoldImage,
  contentAwareFillSelectionAsync,
  createLocalAdjustmentFromSelectionAsync,
  extractSelectionToLayerAsync,
  hasCopiedImageAdjustments,
} from './image';
export type {
  AddColorStyleArgs,
  AddEffectStyleArgs,
  AddGradientStyleArgs,
  AddTextStyleArgs,
  ColorTarget,
  StyleKind,
  UpdateColorStyleArgs,
  UpdateTextStyleArgs,
} from './style';
