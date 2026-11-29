import {
  finestTextUnit,
  groupOf,
  hasLiveAppearance,
  textSegments,
  type Rect,
  type SlideAnimation,
  type TextNode,
  type TextUnit,
} from '@shiba/core';
import type { Editor } from './editor';

/**
 * 文本动画（SlideAnimation.textUnit）要把文本拆成几部分，每部分是播放器里的一个小图层。
 * 这里算每部分的字符范围、在节点本地坐标里的外框，以及它属于第几段、第几个词（按粗一些的单位播的动画把同一组的一起播）。
 */

export interface TextPart {
  start: number;
  end: number;
  /** 节点本地坐标里的外框：这几个字选中时的范围，四周再留一点（斜体、带下伸部分的字可能超出选区） */
  box: Rect;
  paragraph: number;
  word: number;
}

/** 最多拆成这么多部分。再多（很长的一段字逐字播）播放器里的元素太多，这时整体播放 */
export const MAX_TEXT_PARTS = 400;

/** 拆不了（没有字、太多）时返回 null */
export function textAnimationParts(editor: Editor, node: TextNode, unit: TextUnit): TextPart[] | null {
  const ranges = textSegments(node.text, unit);
  if (ranges.length === 0 || ranges.length > MAX_TEXT_PARTS) return null;
  const paragraphs = groupOf(ranges, textSegments(node.text, 'paragraph'));
  const words =
    unit === 'char'
      ? groupOf(ranges, textSegments(node.text, 'word'))
      : unit === 'word'
        ? ranges.map((_, i) => i)
        : paragraphs;
  const parts: TextPart[] = [];
  ranges.forEach((range, i) => {
    const shapes = editor.textLayouts.selectionShapes(node, range.start, range.end);
    const points = shapes.flat();
    if (points.length === 0) return;
    const xs = points.map((p) => p.x);
    const ys = points.map((p) => p.y);
    const x = Math.min(...xs);
    const y = Math.min(...ys);
    const w = Math.max(...xs) - x;
    const h = Math.max(...ys) - y;
    // 留的边按一行的粗细（横排是行高，竖排是列宽）算：第一行的外框里短的那一边
    const first = shapes[0]!;
    const thickness = Math.min(
      Math.max(...first.map((p) => p.x)) - Math.min(...first.map((p) => p.x)),
      Math.max(...first.map((p) => p.y)) - Math.min(...first.map((p) => p.y)),
    );
    const pad = Math.max(1, thickness * 0.3);
    parts.push({
      start: range.start,
      end: range.end,
      box: { x: x - pad, y: y - pad, w: w + pad * 2, h: h + pad * 2 },
      paragraph: paragraphs[i]!,
      word: words[i]!,
    });
  });
  return parts.length > 0 ? parts : null;
}

/**
 * 一个文本在这一页的文本动画里拆不拆得开，和编译演示稿时一样：没有要拆的动画、没有字、拆出来太多时整体播放；
 * 按原文件字形显示的文字（打开 PDF 后没改过、字形库都在，同渲染器的 TextShaper.frozen）写不成拆开的部分，也整体播放。
 * 字体文件嵌不进去、只能画成图片的文字要到编译时才知道，这里不算
 */
export function textAnimationSplittable(
  editor: Editor,
  node: TextNode,
  animations: readonly SlideAnimation[],
): boolean {
  const unit = finestTextUnit(animations, node.id);
  if (!unit) return false;
  if (
    hasLiveAppearance(node) &&
    node.appearance!.runs.every((run) => editor.textAppearances.library(run.library) !== null)
  ) {
    return false;
  }
  const count = textSegments(node.text, unit).length;
  return count > 0 && count <= MAX_TEXT_PARTS;
}
