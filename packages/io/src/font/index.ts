export {
  FontFormatError,
  buildSfnt,
  isWoff2,
  parseSfnt,
  subsetTrueType,
  toSfnt,
  type SfntFont,
  type SfntTable,
  type SubsetOptions,
} from './sfnt';
export { toWoff } from './woff';
export { addUnicodeMappings, buildCmap, readCmap } from './cmap';
export { GlyphOutlines } from './glyf';
export { CffOutlines } from './cff';
export {
  extractFace,
  findFaceIndex,
  outlineFormat,
  parseFontStyle,
  readFontFaces,
  type FontFaceInfo,
  type FontStyle,
} from './info';
export {
  instanceCoordinates,
  instanceVariableFont,
  variationInfo,
  weightRange,
  withWeightClass,
  type NamedInstance,
  type VariationAxis,
  type VariationInfo,
} from './variation';
export { chineseFamilyName, readFontDetails, type FontDetails, type LocalizedName } from './details';
export { woff2ToSfnt } from './woff2';
