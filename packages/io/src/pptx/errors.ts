/**
 * 打开 PPTX 的错误：单独放一个小文件，网页的主脚本只引用它（判断是哪种错误），导入器本身用到时才加载
 */

/** invalid：不是 PPTX；empty：没有幻灯片；encrypted：有密码；tooLarge：解压出来太大 */
export type PptxImportErrorReason = 'invalid' | 'empty' | 'encrypted' | 'tooLarge';

export class PptxImportError extends Error {
  constructor(
    readonly reason: PptxImportErrorReason,
    detail = '',
  ) {
    super(detail || reason);
  }
}
