import type { AutoLayout, ItemLayoutSizing, LayoutLimits } from './auto-layout';
import type { Constraints } from './constraints';
import type { CornerStyle } from './corners';
import type { Effect } from './effects';
import type { ExportSetting } from './export-settings';
import type { Interaction } from './interactions';
import type { LayoutGrid } from './layout-grid';
import type { ArrowHead } from './stroke';
/**
 * 文档数据模型。
 *
 * 所有节点都是不可变的普通对象，存放在一张以 id 为键的表里；
 * 树结构靠 `parent` + `index`（分数索引）表达，方便以后接入协同。
 *
 * 扩展新的节点类型：在自己的模块里用声明合并往 `NodeTypeMap` 加一项，
 * 再到渲染器里注册对应的 NodeTypeDef 即可，不需要改这个文件。
 */

import type { SlideAnimation, SlideTransition } from './animation';
import type { ParagraphOverride } from './paragraphs';
import type { StrokeAlign, StrokeCap, StrokeJoin } from './stroke';
import type { ColorStyleDef, EffectStyleDef, GradientStyleDef, GridStyleDef, TextStyleDef } from './styles';
import type { DocumentFont } from './fonts';
import type { NumberTarget, NumberVariable, VariableMode } from './variables';

export type NodeId = string;

/** 2×3 仿射矩阵 [a, b, c, d, e, f]：x' = a·x + c·y + e，y' = b·x + d·y + f */
export type Matrix = readonly [number, number, number, number, number, number];

/** 颜色分量均为 0–1 */
export interface Color {
  r: number;
  g: number;
  b: number;
  a: number;
}

/** 16 种标准混合模式，与 CSS mix-blend-mode、PDF 混合模式一一对应 */
export const BLEND_MODES = [
  'normal',
  'multiply',
  'screen',
  'overlay',
  'darken',
  'lighten',
  'color-dodge',
  'color-burn',
  'hard-light',
  'soft-light',
  'difference',
  'exclusion',
  'hue',
  'saturation',
  'color',
  'luminosity',
] as const;
export type StandardBlendMode = (typeof BLEND_MODES)[number];

/**
 * Photoshop 独有的 11 种混合模式（溶解、线性加深、深色、线性减淡、浅色、亮光、线性光、点光、实色混合、减去、划分）。
 * 画布上用自定义的混合着色器做；PDF、SVG 里没有对应的写法，导出时连同下面的东西烤成图片。见渲染器的 blend.ts
 */
export const EXTRA_BLEND_MODES = [
  'dissolve',
  'linear-burn',
  'darker-color',
  'linear-dodge',
  'lighter-color',
  'vivid-light',
  'linear-light',
  'pin-light',
  'hard-mix',
  'subtract',
  'divide',
] as const;
export type ExtraBlendMode = (typeof EXTRA_BLEND_MODES)[number];
export type BlendMode = StandardBlendMode | ExtraBlendMode;

export function isExtraBlendMode(mode: BlendMode): mode is ExtraBlendMode {
  return (EXTRA_BLEND_MODES as readonly string[]).includes(mode);
}

/** 混合模式按 Photoshop 的分组排：正常、变暗、变亮、对比、反相、分量 */
export const BLEND_MODE_GROUPS: readonly (readonly BlendMode[])[] = [
  ['normal', 'dissolve'],
  ['darken', 'multiply', 'color-burn', 'linear-burn', 'darker-color'],
  ['lighten', 'screen', 'color-dodge', 'linear-dodge', 'lighter-color'],
  ['overlay', 'soft-light', 'hard-light', 'vivid-light', 'linear-light', 'pin-light', 'hard-mix'],
  ['difference', 'exclusion', 'subtract', 'divide'],
  ['hue', 'saturation', 'color', 'luminosity'],
];

export interface SolidFill {
  type: 'solid';
  color: Color;
  /** 链接的颜色样式的 id，见 styles.ts。color 始终是样式当前的颜色，改样式时跟着改。省略表示没有链接 */
  colorStyle?: string;
}

export const IMAGE_FITS = ['cover', 'contain', 'stretch'] as const;
/** cover：铺满并裁掉多余部分；contain：完整显示，可能留空；stretch：拉伸到正好填满 */
export type ImageFit = (typeof IMAGE_FITS)[number];

/**
 * 图片填充。图片不是单独的节点类型，而是形状的一种填充，
 * 所以任何形状（包括钢笔路径和布尔组）都天然是图片的蒙版。
 */
export interface ImageFill {
  type: 'image';
  /** 资源库里的图片 id，见 AssetStore */
  assetId: string;
  fit: ImageFit;
  /** 调色、模糊、锐化、高光阴影、暗角。省略表示不做任何调整 */
  adjust?: ImageAdjustments;
  /** 曲线，见 curves.ts。省略表示不调 */
  curves?: ImageCurves;
  /** HSL 分色调整（8 色系分别调色相/饱和度/明度），见 hsl.ts。省略表示不调 */
  hsl?: ImageHsl;
  /** 滤镜预设和它的强度，见 image-presets.ts。省略表示没有滤镜 */
  filter?: PresetFilter;
  /** 导入的 3D 查找表（.cube 文件）当滤镜，在预设之后，见 lut.ts。省略表示没有 */
  lut?: ImageLut;
  /** 去背景的蒙版，见 ImageMatte。省略表示没有 */
  matte?: ImageMatte;
  /** 无损修补层（仿制图章、修补工具、内容识别填充、打码画笔），叠在原图上面、调色与滤镜之前，见 ImageRetouch。省略表示没有 */
  retouch?: ImageRetouch;
  /** 基于羽化选区的无损局部调整列表（按顺序叠加在全局调色之后），见 ImageLocalAdjustment。省略表示没有 */
  localAdjustments?: readonly ImageLocalAdjustment[];
  /** 在形状里把图片再放大多少倍，最小为 1。省略表示 1 */
  zoom?: number;
  /** 图片在形状里的水平位置，-1 到 1：0 居中，1 表示把图片推到最右。省略表示 0 */
  panX?: number;
  /** 图片在形状里的垂直位置，-1 到 1：0 居中，1 表示把图片推到最下。省略表示 0 */
  panY?: number;
  /** 链接的原图（像 Illustrator 的"链接"）：原图在别处改了可以更新过来。省略表示只是嵌入的图片 */
  link?: ImageLink;
}

/**
 * 链接的图片记着原图在哪：图片本身照样在资源库里存一份（assetId），文件换台电脑打开、原图找不到时照样显示；
 * 原图改过了（内容的指纹对不上）可以更新成新的那张，也可以重新链接到别的文件、或者嵌入（去掉链接）。
 *
 * 原图的位置不写进文档：桌面版里是主进程发的令牌（主进程记着令牌对应的路径，界面拿不到路径），
 * 浏览器里是存在浏览器里的文件句柄的编号。换台电脑、换个浏览器打开就认不出原图了，要重新链接
 */
export interface ImageLink {
  /** 原图的编号（令牌或者文件句柄的编号），只有字母、数字、下划线和减号 */
  id: string;
  /** 原图的文件名，显示用 */
  name: string;
  /** 链接、更新时原图内容的指纹（和资源 id 的算法一样，见 contentHash）；原图改过就对不上 */
  hash: string;
}

/**
 * 图片的非破坏性调整：只是一组参数，原图不动，随时可以改回去。
 * 亮度、对比度、饱和度、色相的算法与 CSS 滤镜的定义一致，
 * 这样以后导出成网页时可以直接用 CSS 实现同样的效果。
 */
export interface ImageAdjustments {
  /** 亮度，-100 到 100，0 为不变 */
  brightness: number;
  /** 对比度，-100 到 100 */
  contrast: number;
  /** 饱和度，-100 到 100；-100 是黑白 */
  saturation: number;
  /** 色温，-100（冷，偏蓝）到 100（暖，偏黄） */
  temperature: number;
  /** 色调，-100（偏绿）到 100（偏洋红） */
  tint: number;
  /** 色相旋转，-180 到 180 度 */
  hue: number;
  /** 模糊半径，0 到 100，单位与文档坐标相同 */
  blur: number;
  /** 锐化强度，0 到 200（百分比）：100 表示把细节的反差加一倍。省略表示不锐化 */
  sharpen?: number;
  /** 锐化的半径，单位与文档坐标相同，0.1 到 10。省略表示 1 */
  sharpenRadius?: number;
  /** 高光，-100（压暗找回细节）到 100（提亮高光）。省略表示 0 */
  highlights?: number;
  /** 阴影，-100（压暗暗部）到 100（提亮暗部细节）。省略表示 0 */
  shadows?: number;
  /** 白色色阶，-100 到 100。省略表示 0 */
  whites?: number;
  /** 黑色色阶，-100 到 100。省略表示 0 */
  blacks?: number;
  /** 暗角，-100（四周变暗）到 100（四周变亮）。省略表示 0 */
  vignette?: number;
}

export const HSL_BANDS = ['red', 'orange', 'yellow', 'green', 'aqua', 'blue', 'purple', 'magenta'] as const;
export type HslBand = (typeof HSL_BANDS)[number];

/** 单个色系的色相、饱和度、明度微调，均为 -100 到 100 */
export interface HslBandAdjust {
  hue: number;
  saturation: number;
  lightness: number;
}

/** HSL 分色调整：只存改过的色系，未改过的省略 */
export type ImageHsl = Partial<Record<HslBand, HslBandAdjust>>;

/** 单张图片最多挂载多少条局部调整（校验不可信文件时限制上限，避免恶意文件构造海量着色器层） */
export const MAX_LOCAL_ADJUSTMENTS = 16;

/**
 * 基于羽化选区的无损局部调整（类似 PS 调整图层蒙版 / Lightroom 局部蒙版）：
 * 每条记录绑定一张灰度蒙版 PNG（格式同 ImageMatte：白色、alpha 为选区与羽化权重），
 * 里面的调色、光影、曲线、HSL、滤镜、查找表、模糊只按蒙版权重平滑作用于对应区域。
 * 原图和修补层不动，可建多条、随时修改曲线或隐藏/删除恢复原图。
 */
export interface ImageLocalAdjustment {
  id: string;
  /** 显示名称（可选） */
  name?: string;
  /** 资源库里的灰度蒙版 PNG id */
  maskAssetId: string;
  /** 暂时隐藏这条局部调整 */
  hidden?: boolean;
  /** 反选作用范围（改为调整蒙版外的区域） */
  invert?: boolean;
  adjust?: ImageAdjustments;
  curves?: ImageCurves;
  hsl?: ImageHsl;
  filter?: PresetFilter;
  lut?: ImageLut;
}

/** 曲线上的一个控制点：输入、输出都在 0 到 1 */
export interface CurvePoint {
  x: number;
  y: number;
}

/**
 * 曲线：总曲线作用于红绿蓝三个通道，另外每个通道可以有自己的曲线（先过通道自己的，再过总曲线）。
 * 每条曲线是按 x 从小到大的控制点，至少两个；省略的那条是不变的直线。见 curves.ts
 */
export interface ImageCurves {
  rgb?: readonly CurvePoint[];
  red?: readonly CurvePoint[];
  green?: readonly CurvePoint[];
  blue?: readonly CurvePoint[];
}

/** 导入的 3D 查找表：资源库里的 .cube 文件、强度、显示用的名字 */
export interface ImageLut {
  assetId: string;
  /** 强度，0 到 100 */
  amount: number;
  /** 导入时的文件名（不带扩展名），只用于显示 */
  name?: string;
}

/**
 * 去背景的蒙版：资源库里的一张 PNG，透明度就是蒙版（不透明 = 留下，透明 = 去掉），颜色不用。
 * 它和图片的宽高比一样、盖住整张图片（不随形状里的缩放、位置变），分辨率可以比图片低，画的时候拉伸到图片大小。
 * 原图不动，随时可以隐藏或去掉蒙版改回去。
 */
export interface ImageMatte {
  assetId: string;
  /** 暂时不用蒙版（看原图），蒙版留着。省略表示用 */
  hidden?: boolean;
}

/**
 * 图片的无损修补层：资源库里的一张透明底 RGBA PNG（仿制图章、修补工具画出来的内容），
 * 叠在原图上面（在锐化、滤镜、调色、曲线之前）；盖住整张图片，画的时候拉伸到图片大小。
 * 原图不动，随时可以隐藏对比，或者去掉修补层恢复原图。
 */
export interface ImageRetouch {
  assetId: string;
  /** 暂时隐藏修补层（看原图对比），修补内容留着。省略表示显示 */
  hidden?: boolean;
}

/** 滤镜预设：用哪一个、强度多少。预设的定义在 image-presets.ts，发布之后不再改，不认识的预设当作没有 */
export interface PresetFilter {
  preset: string;
  /** 强度，0 到 100 */
  amount: number;
}

export const NO_ADJUSTMENTS: ImageAdjustments = {
  brightness: 0,
  contrast: 0,
  saturation: 0,
  temperature: 0,
  tint: 0,
  hue: 0,
  blur: 0,
};

export const GRADIENT_KINDS = ['linear', 'radial', 'angular'] as const;
/** linear：线性渐变；radial：径向渐变 */
export type GradientKind = (typeof GRADIENT_KINDS)[number];

export interface GradientStop {
  /** 位置，0 到 1 */
  offset: number;
  color: Color;
}

/**
 * 渐变填充。起点终点按节点外框的相对位置记（0 到 1，可以超出），形状缩放时渐变跟着缩放；
 * 但渐变本身在节点的本地坐标里画：线性渐变的色带总是垂直于起点到终点的连线，径向渐变总是正圆。
 * 这和 PDF、SVG 的渐变一一对应，导入导出时不失真。见 gradient.ts
 */
export interface GradientFill {
  type: 'gradient';
  kind: GradientKind;
  /** 链接的渐变样式（见 styles.ts），渐变照常存着样式当前的样子。省略表示没有链接 */
  gradientStyle?: string;
  /** 线性：起点；径向、角度：圆心 */
  start: { x: number; y: number };
  /**
   * 线性：终点；径向：圆周上的一点，到圆心的距离就是半径；
   * 角度（锥形）：从圆心指向它的方向是位置 0（色标绕圆心顺时针转一圈到 1），离圆心多远不影响画出来的样子
   */
  end: { x: number; y: number };
  /**
   * 径向渐变压扁成椭圆：垂直于圆心到 end 方向的半径，是 end 方向半径的多少倍。省略表示 1，正圆。
   * 设计软件里常把径向渐变拉成椭圆，导入 PDF 时用得上
   */
  aspect?: number;
  /** 色标，至少两个，按位置从小到大。颜色在相邻色标之间直线过渡，透明度和颜色分开过渡 */
  stops: readonly GradientStop[];
}

export type Fill = SolidFill | ImageFill | GradientFill;

/** 描边，居中画在轮廓上。端点、拐角、虚线见 stroke.ts，省略时是平头、尖角、实线 */
export interface Stroke {
  color: Color;
  width: number;
  /** 虚线：实线段和空白交替的长度，文档单位。省略或空数组是实线 */
  dash?: readonly number[];
  /** 虚线从路径起点往后错开多少 */
  dashOffset?: number;
  cap?: StrokeCap;
  join?: StrokeJoin;
  /**
   * 尖角的斜接限制：拐角尖出去的长度超过线宽的这么多倍时改成斜角。省略是 4（Skia、SVG 的默认值；PDF 的默认值是 10，
   * 打开 PDF 时照原文件的值写进来）。只对尖角拐角起作用。见 stroke.ts 的 miterLimitOf
   */
  miterLimit?: number;
  /** 描边的位置：居中、内侧、外侧。省略是居中。开放路径总是居中，见 stroke.ts 的 strokeAlignOf */
  align?: StrokeAlign;
  /** 描边颜色链接的颜色样式，和 SolidFill.colorStyle 一样 */
  colorStyle?: string;
  /** 开放路径起点、终点的箭头。省略表示没有。见 stroke.ts */
  arrowStart?: ArrowHead;
  arrowEnd?: ArrowHead;
  /** 箭头的大小，按跟着线宽的默认大小乘这个倍数（0.25～5）。省略是 1 */
  arrowScale?: number;
  /**
   * 渐变描边：有它时描边按这个渐变上色（相对位置按节点的外框算，和填充的渐变一样），color 留着当退路
   * （CSS、代码这类写不了渐变描边的地方用它）。省略是纯色描边
   */
  gradient?: GradientFill;
}

export interface BaseNode {
  id: NodeId;
  type: string;
  /** 复制幻灯片时保留，平滑切换靠它在前后两页之间配对 */
  lineageId: string;
  /** 同类型内的序号，用来生成"矩形 3"这样的默认名 */
  seq: number;
  /** 用户起的名字；为空时界面按当前语言显示默认名 */
  name?: string;
  parent: NodeId | null;
  /** 同级排序用的分数索引，字典序越大越靠上 */
  index: string;
  /** 本地坐标 → 父节点坐标 */
  transform: Matrix;
  /** 本地坐标系里的盒子大小，盒子左上角在原点 */
  size: readonly [number, number];
  opacity: number;
  blendMode: BlendMode;
  visible: boolean;
  locked: boolean;
  /**
   * 组件实例里的副本：对应主组件（或嵌套的那一层）里的哪个节点。内容由那个节点决定，同步时照它改。
   * 省略表示不是实例里的副本。见 components.ts
   */
  source?: NodeId;
  /** 实例里的副本上改过的属性名：同步时保留自己的值，不跟主组件走。省略表示没改过 */
  overrides?: readonly string[];
  /** 在画框、画板里时：容器改大小时自己怎么跟着变。省略是靠左靠上（不动）。见 constraints.ts */
  constraints?: Constraints;
  /** 投影、内阴影、模糊，按列表的顺序叠。省略表示没有。页面不画。见 effects.ts */
  effects?: readonly Effect[];
  /** 链接的效果样式的 id，见 styles.ts。effects 始终是样式当前的值，改样式时跟着改。省略表示没有链接 */
  effectStyle?: string;
  /** 在自动布局的画框里时：宽高固定还是填满剩下的空间。省略是都固定。见 auto-layout.ts */
  layoutSizing?: ItemLayoutSizing;
  /** 在自动布局的画框里时不参与排列，照常按自己的位置放。省略表示参与 */
  layoutIgnore?: boolean;
  /**
   * 最小、最大宽高：在自动布局的画框里"填满"时不小于、不大于多少；自己是包住内容的自动布局画框时，自己的大小也按它夹住。
   * 省略表示不限。见 auto-layout.ts
   */
  layoutLimits?: LayoutLimits;
  /** 导出设置（倍率、格式、后缀），"导出全部"时按它导出。省略表示没有。见 export-settings.ts */
  exports?: readonly ExportSetting[];
  /** 原型的交互：演示时点它跳到别的页、弹窗、换样子等。省略表示没有。见 interactions.ts */
  interactions?: readonly Interaction[];
  /** 在会滚动的画框（FrameNode.scroll）里时，滚动时不动（比如固定在顶部的导航栏）。省略表示跟着滚 */
  scrollFixed?: boolean;
  /**
   * 版式的占位提示（PPT 的占位框）：文本是空的时在画布上用灰字显示这句话，打了字就不显示；
   * 图形是图片占位框，还没放图片时画布上显示这句提示，双击选一张图片。只在编辑时的画布上画，导出、演示时都不出现。
   * 省略表示不是占位框
   */
  placeholder?: string;
  /**
   * 从组件库导入的（主组件、放主组件的画板）：库的名字（库文件的文件名）。再导入同一个库时按它找到对应的东西更新。
   * 省略表示是这份文档自己的
   */
  library?: string;
  /**
   * 替代文字：图片（填了图片的形状）给看不见的人念的说明。导出 PDF 时是插图的替代文字（没写时用名字），
   * 导出 SVG 时是这个元素的 aria-label。省略表示没写
   */
  alt?: string;
  /**
   * 主组件里的对象绑定到组件属性（见 component-props.ts）：visible 是布尔属性的 id，实例里它显示不显示跟着属性的值；
   * text 是文字属性的 id，实例里文本的内容跟着属性的值。省略表示没绑定
   */
  propRefs?: PropRefs;
  /** 绑定到数字变量的属性（属性 → 变量 id），见 variables.ts。手动改了那一项就断开。省略表示没有 */
  numberVars?: Partial<Record<NumberTarget, string>>;
}

/** 绑定到组件属性：哪一项跟着哪个属性（属性的 id） */
export interface PropRefs {
  /** 显示不显示跟着布尔属性 */
  visible?: string;
  /** 文本的内容跟着文字属性 */
  text?: string;
  /** 嵌套的实例换成哪个组件跟着"换组件"属性 */
  swap?: string;
  /** 数值（圆角、描边粗细、间距、内边距、字号这些，同数字变量能绑的）跟着数字属性：哪一项 → 属性 id */
  numbers?: Partial<Record<NumberTarget, string>>;
}

/**
 * 组件属性的种类：布尔（管显示隐藏）、文字（管文本的内容）、换组件（管嵌套的实例是哪个组件，Figma 的 instance swap）、
 * 数字（管圆角、字号这类数值）
 */
export const COMPONENT_PROP_TYPES = ['boolean', 'text', 'instance', 'number'] as const;
export type ComponentPropType = (typeof COMPONENT_PROP_TYPES)[number];

/**
 * 组件属性（Figma 的 component properties）：布尔属性控制绑定的图层显示不显示，文字属性控制绑定的文本的内容。
 * 定义在主组件上（在变体集里时定义在变体集上，几个变体共用），实例在 GroupNode.propValues 里记自己的值
 */
export interface ComponentProp {
  id: string;
  name: string;
  type: ComponentPropType;
  /**
   * 默认值：布尔属性是 true / false（主组件里绑定的图层就按它显示）；数字属性是数（省略时取主组件里绑定的那一项
   * 自己的值）。文字属性的默认值是主组件里那段文本自己的内容，换组件属性的默认值是主组件里那个嵌套实例自己的组件
   */
  default?: boolean | number;
}

/** 占位提示最长几个字 */
export const MAX_PLACEHOLDER = 200;
/** 替代文字最长几个字 */
export const MAX_ALT_TEXT = 1000;

export interface ShapeStyle {
  fill: Fill | null;
  stroke: Stroke | null;
}

/**
 * 页面。文档的根节点是一个页面，文档级的数据也记在它上面：颜色样式和文字样式（见 styles.ts）。
 */
/**
 * 辅助线：竖线（axis 'x'，在 x = offset 处）或横线（axis 'y'）。画板上的辅助线坐标相对画板、只画在画板里、
 * 跟着画板移动，复制这一页时一起复制；页面上的辅助线画满整个画布。导出时不画
 */
export interface Guide {
  id: string;
  axis: 'x' | 'y';
  offset: number;
}

export interface PageNode extends BaseNode {
  type: 'page';
  /** 页面上的辅助线（不在任何画板里的）。省略表示没有 */
  guides?: readonly Guide[];
  /** 颜色样式，按显示顺序。省略表示没有 */
  colorStyles?: readonly ColorStyleDef[];
  /** 文字样式，按显示顺序。省略表示没有 */
  textStyles?: readonly TextStyleDef[];
  /** 效果样式（一套阴影、模糊），按显示顺序。省略表示没有 */
  effectStyles?: readonly EffectStyleDef[];
  /** 渐变样式，见 styles.ts */
  gradientStyles?: readonly GradientStyleDef[];
  /** 网格样式（一套版面网格，比如"12 列桌面"），见 styles.ts */
  gridStyles?: readonly GridStyleDef[];
  /** 演示时循环播放：播完最后一页回到第一页（展台、自动放映用，和每页的自动翻页一起用）。省略表示不循环 */
  loop?: boolean;
  /** 变量的模式（亮色、暗色），见 variables.ts。省略表示没有模式 */
  variableModes?: readonly VariableMode[];
  /** 当前模式的 id */
  activeMode?: string;
  /** 数字变量，按显示顺序，见 variables.ts */
  numberVariables?: readonly NumberVariable[];
  /** 背景音乐：演示、导出的网页和视频里从头放到尾，放完了从头再来。省略表示没有 */
  soundtrack?: SoundRef; /** 文档里带的字体文件（用户加进文档的），见 fonts.ts。省略表示没有 */
  fonts?: readonly DocumentFont[];
}

/** 一段声音：资源库里的一个音频文件，按这个音量放，可以剪掉头尾、淡入淡出（见 sound.ts） */
export interface SoundRef {
  assetId: string;
  /** 音量 0–1，省略是 1 */
  volume?: number;
  /** 剪辑：从音频的第几毫秒开始放，省略是从头 */
  start?: number;
  /** 剪辑：放到音频的第几毫秒为止，省略是放到完 */
  end?: number;
  /** 开头淡入、结尾淡出各多少毫秒，省略是不淡（背景音乐循环时只在第一遍淡入） */
  fadeIn?: number;
  fadeOut?: number;
}

/** 一页的声音：另外可以晚一点放、连着放几页 */
export interface SlideSound extends SoundRef {
  /** 这一页出现以后等多少毫秒再放，省略是马上 */
  delay?: number;
  /** 连着放几页（含这一页），省略是 1；翻到后面某一页有自己的声音、或者往回翻时停 */
  across?: number;
  /**
   * 循环播放，直到停止（PPT 的同名选项，#206）：剪辑的那一段放完了从头再放，一直到这段声音该停的时候
   * （翻出连着放的那几页、后面某一页有自己的声音、往回翻、演示结束）。只在第一遍淡入，不淡出。省略是放一遍
   */
  loop?: boolean;
}

export interface SlideDeck {
  /** 幻灯片顺序的分数索引 */
  order: string;
  /** 演讲者备注 */
  notes: string;
  /** 进入这一页时的切换效果。省略表示没有效果 */
  transition?: SlideTransition;
  /** 这一页的动画，按播放顺序排列。省略表示没有动画 */
  animations?: readonly SlideAnimation[];
  /** 隐藏幻灯片：演示、导出网页和视频时跳过，编辑时照常显示。省略表示不隐藏 */
  skip?: boolean;
  /**
   * 自动翻页：这一页的动画都播完以后，停这么多毫秒自动翻到下一页（导出视频时也是这一页停留的时间）。
   * 单击才开始的动画照样要单击。省略表示不自动翻页（导出视频时用统一的停留时间）
   */
  advance?: number;
  /**
   * 分节（PowerPoint 的"节"）：从这一页开始是一个新的节，这是节的名字。节只用来在幻灯片条里分组、折叠，
   * 不影响播放。省略表示接着上一节；第一个有名字的节前面的几页算"默认节"
   */
  section?: string;
  /** 这一页的声音（旁白、音效）：这一页出现时（或者等 delay）放一遍，翻走时停（设了 across 时连着放几页）。省略表示没有 */
  sound?: SlideSound;
}

/** 节的名字最长多少个字 */
export const MAX_SECTION_NAME = 100;

/** 自动翻页时间的上限，毫秒（一小时） */
export const MAX_SLIDE_ADVANCE = 3600_000;

export interface ArtboardNode extends BaseNode {
  type: 'artboard';
  /** 背景：纯色或渐变 */
  fill: SolidFill | GradientFill | null;
  /** 有这个字段就是一页幻灯片；order 是幻灯片顺序的分数索引 */
  deck: SlideDeck | null;
  /** 画板上的辅助线，坐标相对画板。省略表示没有 */
  guides?: readonly Guide[];
  /** 版面网格（列、行、方格），只在编辑时画。省略表示没有。见 layout-grid.ts */
  layoutGrids?: readonly LayoutGrid[];
  /** 链接的网格样式（PageNode.gridStyles 里的 id）：layoutGrids 跟着样式变，手动改了断开。省略表示没链接 */
  gridStyle?: string;
  /**
   * 这张画板单独用的变量模式（PageNode.variableModes 里的 id）：画板里链接颜色样式、绑定数字变量的对象按这个模式取值，
   * 切换文档的模式时它不跟着变。省略表示跟着文档的当前模式。见 variables.ts
   */
  variableMode?: string;
}

export interface RectNode extends BaseNode, ShapeStyle {
  type: 'rect';
  cornerRadius: number;
  /** 四个角分别的半径：左上、右上、右下、左下。省略表示四个角都是 cornerRadius。见 corners.ts */
  cornerRadii?: readonly [number, number, number, number];
  /** 圆角样式：圆角、反向圆角、倒角。省略是圆角 */
  cornerStyle?: CornerStyle;
  /** 平滑度 0 到 1（像 iOS 图标那样连续的圆角）。省略是 0 */
  cornerSmoothing?: number;
}

export interface EllipseNode extends BaseNode, ShapeStyle {
  type: 'ellipse';
}

/**
 * 画框：做界面用的容器，一屏里面套着卡片、卡片里套着按钮，每层都是一个画框。
 * 和编组不同，它有自己的大小、填充、描边、圆角，默认裁掉超出范围的内容；和画板不同，它不是幻灯片，
 * 可以放在画板里，也可以互相嵌套。圆角的几项和矩形一样（见 corners.ts）
 */
export interface FrameNode extends BaseNode, ShapeStyle {
  type: 'frame';
  cornerRadius: number;
  cornerRadii?: readonly [number, number, number, number];
  cornerStyle?: CornerStyle;
  cornerSmoothing?: number;
  /** 裁掉超出画框的内容 */
  clip: boolean;
  /** 自动布局：里面的东西按方向自动排列。省略表示没有。见 auto-layout.ts */
  layout?: AutoLayout;
  /** 版面网格，同画板 */
  layoutGrids?: readonly LayoutGrid[];
  /** 链接的网格样式，同画板 */
  gridStyle?: string;
  /** 这个画框单独用的变量模式，同画板（里面的对象、画框自己按它取值，套在画板里时以画框的为准）。省略表示跟着外面 */
  variableMode?: string;
  /**
   * 原型里内容超出画框时可以滚动：vertical 上下、horizontal 左右、both 都行。只在裁剪内容的画框、
   * 演示和导出的网页里起作用（画框要是幻灯片的直接子对象、没有转过角度）。省略表示不滚动
   */
  scroll?: FrameScroll;
  /**
   * 变体集：里面的主组件是同一个组件的几种变体（GroupNode.variant），放在一起管理。
   * 只在编辑时的画布上画虚线框，导出、演示时就是一个普通的空画框。省略表示不是
   */
  componentSet?: boolean;
  /** 变体集共用的组件属性。省略表示没有 */
  componentProps?: readonly ComponentProp[];
}

export const FRAME_SCROLLS = ['vertical', 'horizontal', 'both'] as const;
export type FrameScroll = (typeof FRAME_SCROLLS)[number];

/** 多边形（sides 条边）或星形（有 innerRatio 时，sides 个角）。画在外框里，见 polygon.ts */
export interface PolygonNode extends BaseNode, ShapeStyle {
  type: 'polygon';
  sides: number;
  /** 星形内顶点到中心的距离是外顶点的几倍（0 到 1）。省略表示多边形 */
  innerRatio?: number;
  /** 每个顶点一样的圆角，以及样式和平滑度，同矩形 */
  cornerRadius: number;
  cornerStyle?: CornerStyle;
  cornerSmoothing?: number;
}

/** 贝塞尔锚点。控制柄用本地绝对坐标；没有控制柄时与锚点重合 */
export interface Anchor {
  x: number;
  y: number;
  inX: number;
  inY: number;
  outX: number;
  outY: number;
  /** 这个尖角的圆角半径（两边都是直线时才起作用）。省略表示不圆。见 corners.ts */
  radius?: number;
}

export interface Subpath {
  closed: boolean;
  anchors: readonly Anchor[];
}

export interface PathNode extends BaseNode, ShapeStyle {
  type: 'path';
  subpaths: readonly Subpath[];
  fillRule: 'nonzero' | 'evenodd';
  /** 锚点圆角的样式和平滑度，同矩形。省略是圆角、不平滑 */
  cornerStyle?: CornerStyle;
  cornerSmoothing?: number;
}

export const BOOLEAN_OPS = ['union', 'subtract', 'intersect', 'exclude'] as const;
export type BooleanOp = (typeof BOOLEAN_OPS)[number];

/** 非破坏性布尔组：子节点是运算对象，结果路径由渲染器实时计算 */
export interface BooleanNode extends BaseNode, ShapeStyle {
  type: 'boolean';
  op: BooleanOp;
}

export const TEXT_ALIGNS = ['left', 'center', 'right', 'justify'] as const;
export type TextAlign = (typeof TEXT_ALIGNS)[number];

export interface TextStyle {
  /** 西文和中文分别指定字体，排版时按字符自动切换 */
  fontFamily: { latin: string; cjk: string };
  fontSize: number;
  /** 字重，400 是常规，700 是粗体 */
  fontWeight: number;
  /** 行高，字号的倍数 */
  lineHeight: number;
  /** 字距，单位与字号相同 */
  letterSpacing: number;
  /** 斜体。省略表示正体 */
  italic?: boolean;
  /** 下划线。省略表示没有 */
  underline?: boolean;
  /** 删除线。省略表示没有 */
  strikethrough?: boolean;
  /** 上标、下标。省略表示正常。见 text-spans.ts 的 scriptShift */
  script?: 'super' | 'sub';
}

/** 上标、下标：normal 正常，super 上标，sub 下标 */
export const TEXT_SCRIPTS = ['normal', 'super', 'sub'] as const;
export type TextScript = (typeof TEXT_SCRIPTS)[number];

/** 可以按字符单独设置的样式项。整段的默认值来自文本节点的 style 和 fill */
export interface CharacterStyle {
  fontFamily: { latin: string; cjk: string };
  fontSize: number;
  fontWeight: number;
  italic: boolean;
  underline: boolean;
  strikethrough: boolean;
  letterSpacing: number;
  /** 文字颜色；null 表示不画 */
  color: Color | null;
  /** 文字颜色链接的颜色样式（一部分字自己的颜色也能链接样式）。省略表示没有链接 */
  colorStyle?: string;
  /** 上标、下标：字号缩小、基线抬高或降低，字的位置照常往后排 */
  script: TextScript;
  /**
   * 超链接：这几个字链到一个网址（http、https、mailto、tel）。不改字的样子（要下划线、换颜色自己设），
   * 导出 PDF 时是链接注释，导出 SVG 时包在 <a> 里，演示和导出的网页里能点。只在一部分字的样式里出现，省略表示没有
   */
  link?: string;
  /**
   * 纵中横：竖排时这几个字横着排成一个字的样子（"2024年"里的 2024、"OK"）。两位的数字不设也会自动这样排；
   * 三位以上按字数缩小，整组不超过一个字宽。横排时不起作用。省略表示没有
   */
  tcy?: boolean;
}

/**
 * 一段文字自己的样式。start、end 是字符串下标（UTF-16），左闭右开；
 * style 只记和整段默认样式不同的那几项。见 text-spans.ts
 */
export interface TextSpan {
  start: number;
  end: number;
  style: Partial<CharacterStyle>;
}

/**
 * 文本。style 和 fill 是整段的默认样式；其中一部分字可以有自己的样式，按区间记在 spans 里。
 * align 是默认的对齐方式，每一段还可以有自己的段落样式（paragraphs）。行高和宽度模式是整个文本共用的。
 */
export interface TextNode extends BaseNode {
  type: 'text';
  /** 内容，段落之间用 \n 分隔 */
  text: string;
  style: TextStyle;
  align: TextAlign;
  /**
   * auto：宽度随内容，只在换行符处折行；
   * fixed：宽度固定为 size[0]，自动折行。
   * 两种情况下高度都由排版结果决定，size[1] 不使用。
   */
  sizing: 'auto' | 'fixed';
  fill: SolidFill | null;
  /**
   * 文字的渐变：有它时整段字（包括单独设了颜色的字、下划线）都按这个渐变上色，相对位置按文本框算。
   * fill 的颜色留着当退路（写不了渐变文字的地方用它），改回纯色时也回到它。省略是纯色
   */
  fillGradient?: GradientFill;
  /** 和默认样式不同的那些字，按位置排好、互不重叠。省略表示整段都是默认样式 */
  spans?: readonly TextSpan[];
  /**
   * 每一段（用换行分开）自己的段落样式：对齐、段前段后距、缩进、列表。按段落序号排，
   * 每项只记和默认值不同的那几项，没有不同的是 null。省略表示每段都用默认值。见 paragraphs.ts
   */
  paragraphs?: readonly (ParagraphOverride | null)[];
  /**
   * 保真外观：从别的文件（比如 PDF）导入的文字，在被改动之前按原文件的字形显示，看起来和原来一模一样。
   * 文字或排版参数一旦改动就不再使用它，改按上面的样式正常排版。见 text-appearance.ts。
   * 有保真外观时，size 就是原文件里这段文字占的范围（自动宽度也一样）。
   */
  appearance?: TextAppearance;
  /** 链接的文字样式的 id，见 styles.ts。style 始终是样式当前的值，改样式时跟着改。省略表示没有链接 */
  textStyle?: string;
  /** 中英文之间自动加空隙（汉字和西文字母、数字之间留四分之一个字宽）。省略表示不加。见 autospace.ts */
  autoSpace?: boolean;
  /** 标点挤压：连着的两个全角标点（"。」""，「"）挤掉半个字。省略表示不挤。见 cjk-punctuation.ts */
  squeezePunctuation?: boolean;
  /**
   * 竖排：字从上往下排成一列一列，列从右往左。汉字、假名、全角标点立着（标点换成竖排的字形），西文、数字横过来。
   * 本地坐标的原点是文本框的右上角，列往左排（x 是负的），所以多出来的列往左长，第一列不动；
   * 固定宽度时 size[1] 是一列的长度（折列的地方），列数由排版决定。省略表示横排。见 vertical.ts
   */
  vertical?: boolean;
  /**
   * 沿路径排列：字的基线沿着这条路径走，每个字跟着路径的方向转。不折行，有几行就沿着路径平行地排几行；
   * 排到路径末尾以外的字不画。有它时 vertical、sizing、size 都不起作用。省略表示不沿路径
   */
  onPath?: TextPath;
}

/** 文字沿着排的路径 */
export interface TextPath {
  /** 路径，文本节点的本地坐标。只用第一条子路径 */
  subpaths: readonly Subpath[];
  /** 第一个字从路径起点往后多远开始；省略是 0。翻到另一侧时从路径的终点往前量 */
  offset?: number;
  /**
   * 字翻到路径的另一侧：从路径的终点往起点读，字站在路径原来的另一边（圆上的字从外圈翻到内圈）。
   * 省略表示不翻
   */
  flip?: boolean;
}

/**
 * 一组用同一个字形库、同样大小和方向的字形。
 * 字形库是资源库里的一份字形轮廓（见 text-appearance.ts），同一个字体的所有字形只存一份。
 */
export interface GlyphRun {
  /** 字形库的资源 id */
  library: string;
  /** 把字形从字形库的坐标（以字号为 1 个单位，y 向上）放到节点本地坐标的线性部分 [a, b, c, d] */
  matrix: readonly [number, number, number, number];
  /** 每 3 个数一组：字形在字形库里的序号、字形原点在节点本地坐标里的 x、y */
  glyphs: readonly number[];
  /** 这组字自己的颜色（原文件里一行字中间换了颜色）。省略表示用节点的填充色 */
  color?: Color;
  /**
   * 原文件内嵌的字体文件（解析库转换好的 OpenType / TrueType，资源 id）。有它、字形库里也记着每个字形对应的字符时，
   * 画布上直接用这个字体画字（比按轮廓画快得多）；没有时按轮廓画。导出时照旧用轮廓
   */
  font?: string;
}

export interface TextAppearance {
  runs: readonly GlyphRun[];
  /** 生成外观时文字和排版参数的指纹。和节点当前的对不上，说明改过了 */
  basis: string;
  /** 原文件里第一行基线的位置（本地坐标的 y）。换成正常排版时按它对齐，文字不会上下跳 */
  baseline: number;
}

export const MASK_MODES = ['shape', 'alpha', 'luminance'] as const;
/**
 * 蒙版怎么遮：
 * shape 按蒙版的轮廓裁剪（只看形状，不看颜色）；
 * alpha 按蒙版画出来的不透明程度遮（半透明、渐变、文字都可以当蒙版）；
 * luminance 按蒙版画出来的亮度遮，越亮越不透明
 */
export type MaskMode = (typeof MASK_MODES)[number];

/**
 * 编组：把几个对象当成一个整体来选择、移动、旋转和缩放。
 * 组自己没有外观；给组设置不透明度或混合模式时，子节点先合成再整体应用。
 * 设了 mask 就是蒙版组：组里最上面的对象当蒙版，按 mask 指定的方式遮住其余的对象，蒙版自己不画出来。
 */
export interface GroupNode extends BaseNode {
  type: 'group';
  /** 省略表示普通编组 */
  mask?: MaskMode;
  /**
   * 主组件：子节点就是组件的内容，所有实例照着它显示。见 components.ts。
   * 组件和实例都是编组，渲染、导出、选中、缩放这些按编组处理的地方不用另外认它们
   */
  component?: boolean;
  /** 主组件是幻灯片的母版（见 editor 的 commands/master.ts）。省略表示普通组件 */
  slideMaster?: boolean;
  /** 组件实例：主组件的 id。子节点是主组件内容的副本（带 source），主组件改了跟着同步 */
  instanceOf?: NodeId;
  /**
   * 按约束改大小的实例（最外层实例才有）：里面的东西按这个宽高摆，主组件里每个对象按自己的约束跟着变
   * （按钮的底板拉宽、文字不变），主组件内容外框的左上角对齐。省略表示改大小时整体缩放。见 components.ts
   */
  instanceBox?: readonly [number, number];
  /**
   * 变体：主组件在变体集（FrameNode.componentSet）里时，它在各个变体属性上的取值（属性名 → 值，
   * 比如 { 类型: '主要', 状态: '禁用' }）。实例可以按这些属性换成同一个集里的别的变体。省略表示不是变体
   */
  variant?: Readonly<Record<string, string>>;
  /** 主组件的组件属性（不在变体集里时；在变体集里时定义在集上）。省略表示没有 */
  componentProps?: readonly ComponentProp[];
  /** 实例的组件属性取值（属性 id → 布尔、文字、数字，换组件属性是组件的 id）。没写的用默认值 */
  propValues?: Readonly<Record<string, boolean | string | number>>;
  /**
   * 主组件里嵌套的实例：它的组件属性、变体在外层实例的组件面板里直接列出来改（Figma 的"暴露嵌套实例"），
   * 不用深选进去。省略表示不列
   */
  exposed?: boolean;
}

/** 节点类型表。其他模块可以通过声明合并扩展它 */
export interface NodeTypeMap {
  page: PageNode;
  artboard: ArtboardNode;
  rect: RectNode;
  ellipse: EllipseNode;
  polygon: PolygonNode;
  path: PathNode;
  boolean: BooleanNode;
  text: TextNode;
  group: GroupNode;
  frame: FrameNode;
}

export type NodeType = keyof NodeTypeMap;
export type SceneNode = NodeTypeMap[NodeType];

type UnionKeys<T> = T extends unknown ? keyof T : never;
type PatchableKeys = Exclude<UnionKeys<SceneNode>, 'id' | 'type'>;

/** 对任意节点的局部修改：键取所有节点类型的并集 */
export type NodePatch = {
  [K in PatchableKeys]?: Extract<SceneNode, Partial<Record<K, unknown>>>[K];
};

export interface DocumentData {
  /** 文件格式版本，用于以后做迁移 */
  version: number;
  rootId: NodeId;
  nodes: Record<NodeId, SceneNode>;
}

export const DOCUMENT_VERSION = 1;

export const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

export function rgba(r: number, g: number, b: number, a = 1): Color {
  return { r, g, b, a };
}

export function solid(color: Color): SolidFill {
  return { type: 'solid', color };
}

/** 生成 12 位随机 id */
export function createId(): string {
  const bytes = new Uint8Array(9);
  crypto.getRandomValues(bytes);
  let out = '';
  for (const b of bytes) out += b.toString(36).padStart(2, '0').slice(-2);
  return out.slice(0, 12);
}

type CreateProps<T extends SceneNode> = Omit<
  T,
  'id' | 'type' | 'lineageId' | 'opacity' | 'blendMode' | 'visible' | 'locked' | 'transform' | 'size'
> &
  Partial<Pick<BaseNode, 'id' | 'lineageId' | 'opacity' | 'blendMode' | 'visible' | 'locked' | 'transform' | 'size'>>;

/** 用默认值补全公共字段，创建一个节点 */
export function createNode<K extends NodeType>(type: K, props: CreateProps<NodeTypeMap[K]>): NodeTypeMap[K] {
  return {
    id: createId(),
    lineageId: createId(),
    opacity: 1,
    blendMode: 'normal',
    visible: true,
    locked: false,
    transform: IDENTITY,
    size: [0, 0],
    ...props,
    type,
  } as unknown as NodeTypeMap[K];
}

export function hasShapeStyle(node: SceneNode): node is Extract<SceneNode, ShapeStyle> {
  return 'stroke' in node;
}
