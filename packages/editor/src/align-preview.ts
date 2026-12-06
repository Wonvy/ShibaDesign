import type { Point, Rect } from '@shiba/core';

/**
 * 画布上对齐与调整的坐标可视化预览（只在覆盖层绘制，不进文档、不改选区）：
 * 悬停对齐按钮、九宫格参考点或调整按钮时，画出参考坐标线、坐标数值胶囊、参考点标记和目标预览框。
 */

export interface AlignGuideLine {
  axis: 'x' | 'y';
  /** 世界坐标 */
  value: number;
  /** 可选的起止范围（世界坐标）；省略时贯通视口 */
  from?: number;
  to?: number;
  /** 相对当前画板/页面原点的坐标值（文档单位，绘制时按标尺单位换算显示） */
  coord: number;
  axisLabel: 'X' | 'Y';
}

export interface AlignPreview {
  /** align: 常规对齐（洋红/强调）；shift: 整体偏移（紫）；stretch: 延伸对齐（蓝）；adjust: 调整与参考点（橙/强调） */
  tone: 'align' | 'shift' | 'stretch' | 'adjust';
  /** 目标坐标参考线 */
  lines: readonly AlignGuideLine[];
  /** 对象操作后的目标外框预览（世界坐标） */
  ghostBoxes: readonly Rect[];
  /** 参照对象或容器的高亮框 */
  referenceBox?: Rect;
  /** 对象的九宫格参考点位置（世界坐标） */
  anchorPoints?: readonly Point[];
  /** 交换位置时的双向连线（世界坐标） */
  swapLine?: { a: Point; b: Point };
  /** 双向居中时的交点坐标标签 */
  centerLabel?: { at: Point; x: number; y: number };
}
