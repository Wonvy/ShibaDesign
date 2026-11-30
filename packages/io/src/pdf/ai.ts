import type { DocumentData } from '@shiba/core';

/**
 * Illustrator 的 .ai 文件。Illustrator CS 以后存的 .ai 默认勾着"创建 PDF 兼容文件"，这样的文件本身就是一份 PDF：
 * 每个画板一页，Illustrator 自己的数据（图层、可以再编辑的效果这些）另外存在 PDF 里不画出来的地方（AIPrivateData），
 * 所以直接交给 PDF 导入，得到的是和在 Acrobat 里看到的一样的画面，变成能改的对象。
 *
 * 另外两种打不开，要给用户说清楚怎么办：
 * - 老的 .ai（Illustrator 8 以前，或者存成"Illustrator 8""Illustrator 3"这些旧版本）是 PostScript 写的，不是 PDF；
 * - 存的时候没勾"PDF 兼容"：外面还是一份 PDF，但只有一页，上面印着一段话，说这个文件存的时候没带 PDF 内容、
 *   要回 Illustrator 勾上这一项重存。真正的图在 Illustrator 私有的压缩数据里，格式没有公开，读不了。
 *
 * 这个文件很小，网页的主脚本直接引用（先判断是哪一种，再决定要不要加载 PDF 的解析库）。
 */

/** pdf：可以按 PDF 打开；postscript：老的 PostScript 格式；unknown：都不是（坏了，或者只是扩展名叫 .ai） */
export type AiFileKind = 'pdf' | 'postscript' | 'unknown';

/** PDF 规范允许文件头前面有别的字节，pdf.js 也只在前 1024 个字节里找 */
const HEADER_WINDOW = 1024;
/** DOS 下的 EPS 文件开头的四个字节（后面跟着 PostScript 和预览图的位置），老的 .ai 有时是这样存的 */
const EPS_BINARY_HEADER = [0xc5, 0xd0, 0xd3, 0xc6];

/** 看文件开头判断是哪一种 .ai。只看前 1024 个字节，不解析 */
export function sniffAiFile(bytes: Uint8Array): AiFileKind {
  const head = String.fromCharCode(...bytes.subarray(0, HEADER_WINDOW));
  if (head.startsWith('%!PS-Adobe') || EPS_BINARY_HEADER.every((byte, i) => bytes[i] === byte)) return 'postscript';
  if (head.includes('%PDF-')) return 'pdf';
  return 'unknown';
}

/**
 * 转出来的文档是不是没勾"PDF 兼容"的 .ai 里那一页说明：只有一个画板，上面除了编组只有文字，
 * 文字里同时说到 Illustrator 和 PDF。各个语言版本的 Illustrator 印的话不一样，但这两个词都是原样写的。
 * 画板上有图形、图片的不算（真的设计稿几乎不会只有提到这两个词的几行字）
 */
export function isAiPlaceholder(document: DocumentData): boolean {
  let boards = 0;
  let text = '';
  for (const node of Object.values(document.nodes)) {
    if (node.type === 'artboard') boards++;
    else if (node.type === 'text') text += ` ${node.text}`;
    else if (node.type !== 'page' && node.type !== 'group') return false;
  }
  return boards === 1 && /illustrator/i.test(text) && /\bPDF\b/.test(text);
}
