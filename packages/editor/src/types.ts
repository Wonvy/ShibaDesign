import type { AnimationTime } from './keyframe-time';
import type {
  CharacterStyle,
  Color,
  NodeId,
  PixelBounds,
  PixelSelectionOp,
  Point,
  PoissonBlendMode,
} from '@shiba/core';
import type { FillEditing } from './fill-handles';

/** canvas：自由画布，所有画板可见；slides：一次只看一个画板 */
export type ViewMode = 'canvas' | 'slides';

/** 界面层订阅的编辑器状态。每次变化都会换成一个新对象 */
export interface EditorState {
  tool: string;
  selection: readonly NodeId[];
  viewMode: ViewMode;
  activeArtboardId: NodeId | null;
  zoom: number;
  canUndo: boolean;
  canRedo: boolean;
  /** 文档每变一次加一，界面可以用它判断是否需要重新读取文档 */
  docVersion: number;
  /** 字体或图片每到位一批加一。画面会随之变化，缩略图等需要跟着重画 */
  resourceEpoch: number;
  /** 正在编辑的文字和其中选中的范围；不在编辑文字时为 null */
  textEditing: TextEditing | null;
  /** 正在画布上调整填充（渐变的起点终点、图片在形状里的位置）的节点；没有时为 null。见 fill-handles.ts */
  fillEditing: FillEditing | null;
  /** 视图选项：标尺、辅助线、吸附等。界面层记在浏览器里 */
  view: ViewOptions;
  /** 锁住的工具：画完不回到选择工具。换工具时解开 */
  lockedTool: string | null;
  /**
   * 对齐基准（Illustrator 叫"关键对象"）：多选时选区里的某一个，对齐时它不动，别的向它对齐。
   * 只在选了两个以上、而且它还在选区里时有效，换了选区就自动去掉
   */
  keyObject: NodeId | null;
  /** 直接选择工具里选中了几个锚点（别的工具里是 0）。对齐面板靠它切换成对齐锚点 */
  pickedAnchors: number;
  /** 修去背景蒙版的画笔的设置，见 tools/matte-brush.ts */
  matteBrush: MatteBrush;
  /** 魔棒工具设置，见 tools/magic-wand.ts */
  magicWand: MagicWandSettings;
  /** 快速选择工具设置，见 tools/quick-select.ts */
  quickSelect: QuickSelectSettings;
  /** 仿制图章工具设置，见 tools/clone-stamp.ts */
  cloneStamp: CloneStampSettings;
  /** 修补工具设置，见 tools/patch.ts */
  patchTool: PatchToolSettings;
  /** 污点修复画笔设置，见 tools/spot-healing.ts */
  spotHealing: SpotHealingSettings;
  /** 马赛克 / 模糊打码画笔设置，见 tools/mosaic-brush.ts */
  mosaicBrush: MosaicBrushSettings;
  /** 当前图片的临时像素选区摘要（完整掩码存在 editor.pixelSelection 里）；没有选区时为 null */
  pixelSelection: PixelSelectionSummary | null;
  /** 快速蒙版红膜预览（Q 键）：用半透明红色直观显示选区及羽化边缘 */
  quickMask: boolean;
  /** 属性面板当前正在编辑哪一条局部调整的 id；null 表示调整整张图片 */
  activeLocalAdjustmentId: string | null;
  /** 修补工具或内容识别填充是否正在后台计算 */
  patchBusy: boolean;
  /**
   * 画布底部的一句提示（"已转成路径"这类，内核只给 id，界面翻译成 notice.<id>）；seq 每次加一，
   * 同一句提示再出现时界面也知道要重新显示。没有时 null
   */
  notice: { id: string; seq: number } | null;
  /** 铅笔拟合允许偏离多远，屏幕像素：越大越平滑、锚点越少 */
  pencilTolerance: number;
  /**
   * 时间轴上看着的时刻（#199）：画布上这一页按那个时刻的动画样子画，拖关键帧动画的对象记成关键帧。
   * 没在看时 null。见 keyframe-time.ts
   */
  animationTime: AnimationTime | null;
}

/** 修蒙版的画笔：擦掉（去掉更多）还是补回，笔刷直径（屏幕像素），硬度、不透明度（0 到 1），是不是智能画笔 */
export interface MatteBrush {
  mode: 'erase' | 'restore';
  size: number;
  /** 1 是硬边，0 是从中心就开始变软 */
  hardness: number;
  /** 一笔最多改多少（来回涂也不超过） */
  opacity: number;
  /** 只改和下笔处颜色相近的像素（贴着主体的边擦背景） */
  smart: boolean;
}

export const DEFAULT_MATTE_BRUSH: MatteBrush = { mode: 'erase', size: 40, hardness: 0.8, opacity: 1, smart: false };

/** 笔刷直径的范围，屏幕像素 */
export const MATTE_BRUSH_SIZES = { min: 2, max: 500 } as const;

/** 魔棒工具设置 */
export interface MagicWandSettings {
  mode: PixelSelectionOp;
  /** 颜色容差（0 到 255） */
  tolerance: number;
  /** 仅选择与点击处相邻的区域 */
  contiguous: boolean;
  /** 选区边缘平滑抗锯齿 */
  antiAlias: boolean;
}

export const DEFAULT_MAGIC_WAND: MagicWandSettings = {
  mode: 'replace',
  tolerance: 32,
  contiguous: true,
  antiAlias: true,
};

/** 快速选择工具设置 */
export interface QuickSelectSettings {
  mode: 'add' | 'subtract';
  /** 画笔直径，屏幕像素 */
  size: number;
  /** 灵敏度（1 到 100）：越高越容易跨过柔和纹理 */
  sensitivity: number;
  /** 松手后自动按原图边缘做引导滤波细化 */
  autoEnhance: boolean;
}

export const DEFAULT_QUICK_SELECT: QuickSelectSettings = {
  mode: 'add',
  size: 36,
  sensitivity: 35,
  autoEnhance: true,
};

/** 仿制图章工具设置 */
export interface CloneStampSettings {
  /** 画笔直径，屏幕像素 */
  size: number;
  /** 硬度（0 到 1） */
  hardness: number;
  /** 不透明度（0 到 1） */
  opacity: number;
  /** 对齐模式：多笔之间保持同一个相对偏移；关闭时每笔从取样点重新开始 */
  aligned: boolean;
}

export const DEFAULT_CLONE_STAMP: CloneStampSettings = {
  size: 48,
  hardness: 0.7,
  opacity: 1,
  aligned: true,
};

/** 修补工具设置 */
export interface PatchToolSettings {
  /** source：选瑕疵拖向干净区域来修补；destination：选纹理拖到新位置无缝粘贴 */
  mode: 'source' | 'destination';
  /** 泊松融合方式：normal 标准无缝克隆 / mixed 混合梯度保留底纹 */
  blend: PoissonBlendMode;
  /** 融合平滑度（1 到 7） */
  diffusion: number;
}

export const DEFAULT_PATCH_TOOL: PatchToolSettings = {
  mode: 'source',
  blend: 'normal',
  diffusion: 4,
};

/** 污点修复画笔设置 */
export interface SpotHealingSettings {
  /** 画笔直径，屏幕像素 */
  size: number;
  /** 边缘羽化平滑（0 到 1，1 为硬边） */
  hardness: number;
}

export const DEFAULT_SPOT_HEALING: SpotHealingSettings = {
  size: 36,
  hardness: 0.7,
};

/** 马赛克 / 局部模糊打码画笔设置 */
export interface MosaicBrushSettings {
  mode: 'mosaic' | 'blur';
  /** 画笔直径，屏幕像素 */
  size: number;
  /** 硬度（0 到 1） */
  hardness: number;
  /** 不透明度（0 到 1） */
  opacity: number;
  /** 马赛克方块像素大小（4 到 64） */
  blockSize: number;
  /** 模糊半径，图片像素（2 到 40） */
  blurRadius: number;
}

export const DEFAULT_MOSAIC_BRUSH: MosaicBrushSettings = {
  mode: 'mosaic',
  size: 48,
  hardness: 0.85,
  opacity: 1,
  blockSize: 12,
  blurRadius: 10,
};

/** 界面订阅用的像素选区摘要（不把几兆的 Uint8Array 放进每次状态快照里） */
export interface PixelSelectionSummary {
  nodeId: NodeId;
  width: number;
  height: number;
  bounds: PixelBounds;
  version: number;
}

/** 视图选项。都是只和这台电脑、这个人有关的偏好，不进文档 */
/**
 * 标尺的单位：文档单位（导出图片时一个单位是一个像素、导出 PDF 时是一点），或者毫米、厘米、英寸
 * （按导出 PDF 时的尺寸换算：一个文档单位是一点，1/72 英寸）
 */
export const RULER_UNITS = ['document', 'mm', 'cm', 'in'] as const;
export type RulerUnit = (typeof RULER_UNITS)[number];

/** 一个单位是多少文档单位 */
export function rulerUnitSize(unit: RulerUnit): number {
  switch (unit) {
    case 'mm':
      return 72 / 25.4;
    case 'cm':
      return 720 / 25.4;
    case 'in':
      return 72;
    default:
      return 1;
  }
}

/** 九宫格参考点：左上到右下，用于统一尺寸、交换位置、属性面板缩放固定锚点 */
export const ANCHOR_POINTS = ['tl', 'tc', 'tr', 'ml', 'mc', 'mr', 'bl', 'bc', 'br'] as const;
export type AnchorPoint = (typeof ANCHOR_POINTS)[number];

/** 九宫格参考点在外框上的相对坐标（0、0.5、1） */
export function anchorCoords(origin: AnchorPoint): { x: number; y: number } {
  return {
    x: origin[1] === 'l' ? 0 : origin[1] === 'r' ? 1 : 0.5,
    y: origin[0] === 't' ? 0 : origin[0] === 'b' ? 1 : 0.5,
  };
}

/** 对齐参照对象：选择范围、先选、后选、画板/画框、最近参考线 */
export const ALIGN_REFERENCES = ['selection', 'first', 'last', 'container', 'guide'] as const;
export type AlignReference = (typeof ALIGN_REFERENCES)[number];

export interface ViewOptions {
  /** 画布上边和左边的标尺 */
  rulers: boolean;
  /** 显示辅助线 */
  guides: boolean;
  /** 锁定辅助线：点不中、拖不动，不会碰歪 */
  guidesLocked: boolean;
  /** 放大到 800% 以上时画出像素格 */
  pixelGrid: boolean;
  /** 显示画框和画板上的版面网格（显示时也吸附到列和行的边） */
  layoutGrids: boolean;
  /** 选区框下面的"宽 × 高"标签 */
  sizeLabel: boolean;
  /** 吸附到对象和画板 */
  snapObjects: boolean;
  /** 吸附到辅助线 */
  snapGuides: boolean;
  /** 位置和大小取整到像素 */
  snapPixels: boolean;
  /** 多选对齐时对齐到所在的画框或画板，而不是选区整体（与 alignReference === 'container' 联动） */
  alignToContainer: boolean;
  /** 对齐与调整用的参照对象：选择范围、先选、后选、画板/画框、参考线 */
  alignReference: AlignReference;
  /** 九宫格参考点（调整大小、统一宽/高/大小、交换位置时以此点为基准） */
  transformOrigin: AnchorPoint;
  /** 交换位置时同时交换两个对象的大小（默认关闭，可在交换位置按钮右键菜单切换） */
  swapSize: boolean;
  /** 对齐、分布时按看得见的范围算（连同描边、投影、模糊），而不是几何外框（Illustrator 的"使用预览边界"） */
  alignVisual: boolean;
  /** 框选时对象整个在框里才选（否则框到一部分就选） */
  marqueeContain: boolean;
  /**
   * 等比缩放（K、"等比缩放"命令）画框、画板时，里面的东西按约束跟着变（自己的描边、字号不变），
   * 而不是整体按比例缩放
   */
  scaleByConstraints: boolean;
  /** 选中矩形、画框、路径时画布上的圆角控件（拖它改圆角） */
  cornerHandles: boolean;
  /** 拖动时画布底部的修饰键提示（"⇧ 锁定角度 · ⌥ 复制"） */
  modifierHints: boolean;
  /** 选中元素时在鼠标附近弹出动态浮动工具栏 */
  selectionToolbar: boolean;
  /** 粘贴图层样式（Ctrl+Shift+V）时要套用哪些属性；图片内容本身永不被替换 */
  pasteStyle: PasteStyleOptions;
  /** 标尺上的单位（辅助线的位置也按它显示和输入） */
  rulerUnit: RulerUnit;
}

/** 粘贴图层样式时可以单独开关的各项属性 */
export const PASTE_STYLE_KEYS = ['fill', 'stroke', 'opacity', 'corners', 'effects', 'text', 'imageAdjust'] as const;

export type PasteStyleKey = (typeof PASTE_STYLE_KEYS)[number];

export type PasteStyleOptions = Record<PasteStyleKey, boolean>;

export const DEFAULT_PASTE_STYLE_OPTIONS: PasteStyleOptions = {
  fill: true,
  stroke: true,
  opacity: true,
  corners: true,
  effects: true,
  text: true,
  imageAdjust: true,
};

export const DEFAULT_VIEW_OPTIONS: ViewOptions = {
  rulers: false,
  guides: true,
  guidesLocked: false,
  pixelGrid: true,
  layoutGrids: true,
  sizeLabel: true,
  snapObjects: true,
  snapGuides: true,
  snapPixels: false,
  alignToContainer: false,
  alignReference: 'selection',
  transformOrigin: 'mc',
  swapSize: false,
  alignVisual: false,
  marqueeContain: false,
  scaleByConstraints: false,
  cornerHandles: true,
  modifierHints: true,
  selectionToolbar: true,
  pasteStyle: { ...DEFAULT_PASTE_STYLE_OPTIONS },
  rulerUnit: 'document',
};

/** 正在编辑的文字。属性面板按它显示和修改选中那几个字的样式 */
export interface TextEditing {
  nodeId: NodeId;
  /** 选中的范围；没选中时两者相等，就是光标位置 */
  start: number;
  end: number;
  /** 光标处刚换了样式、还没打字时，接下来打的字用的样式 */
  typing: CharacterStyle | null;
}

/** 画布区域用到的颜色，由界面主题提供 */
export interface CanvasTheme {
  /** 画板之外的底色 */
  background: Color;
  /** 选区、控制柄、钢笔预览的颜色（CSS 颜色） */
  accent: string;
  /** 画板名称的颜色 */
  label: string;
  /** 控制柄的填充色 */
  handleFill: string;
  /** 选中主组件、实例时选区框的颜色，以及画布上主组件的名字。省略时用紫色 */
  component?: string;
  /** 智能参考线、测距的颜色。省略时用洋红色 */
  snap?: string;
  /** 辅助线的颜色。省略时用青色 */
  guide?: string;
  /** 标尺的底色、刻度线的颜色。省略时用画布的底色和画板名的颜色 */
  rulerFill?: string;
  rulerLine?: string;
}

export interface PointerInfo {
  /** 相对画布左上角的 CSS 像素坐标 */
  x: number;
  y: number;
  world: Point;
  shift: boolean;
  alt: boolean;
  /** macOS 上是 ⌘，其他系统是 Ctrl */
  mod: boolean;
  button: number;
  /** 当前是否有按键按住（拖动中） */
  down: boolean;
  /** 按着空格：拖动中按住空格时，挪动的是正在画的东西（形状、选框），而不是继续改大小 */
  space?: boolean;
}

/** 右键点到了什么。界面层按它决定弹哪个菜单 */
export type ContextTarget =
  /** 正在编辑的文字 */
  | { kind: 'text'; id: NodeId }
  /** 直接选择工具里的锚点：路径和选中的锚点（"子路径:锚点"） */
  | { kind: 'anchor'; id: NodeId; keys: readonly string[] }
  /** 对象：右键之后的选区；hit 是右键点中的那一个（在选区里时） */
  | { kind: 'object'; ids: readonly NodeId[]; hit?: NodeId }
  /** 画板的空白处或画板名 */
  | { kind: 'artboard'; id: NodeId }
  /** 画板外的空白处 */
  | { kind: 'canvas' }
  /** 辅助线 */
  | { kind: 'guide'; container: NodeId; id: string }
  /** 标尺 */
  | { kind: 'ruler' };

export interface ContextInfo {
  target: ContextTarget;
  /** 右键位置的世界坐标（"粘贴到这里"用） */
  world: Point;
  /** 鼠标下所有的对象，从上到下（"选择图层"子菜单用） */
  stack: readonly NodeId[];
}
