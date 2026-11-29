/**
 * 打开 SVG 的错误：单独放一个小文件，网页的主脚本只引用它（判断是哪种错误），导入器本身用到时才加载
 */

/** invalid：不是 SVG；empty：没有能画出来的东西；tooLarge：文件太大或者东西太多 */
export type SvgImportErrorReason = 'invalid' | 'empty' | 'tooLarge';

export class SvgImportError extends Error {
  constructor(
    readonly reason: SvgImportErrorReason,
    detail = '',
  ) {
    super(detail || reason);
  }
}
