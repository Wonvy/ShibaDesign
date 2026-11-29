/**
 * 打开 PDF 的错误：单独放一个小文件，网页的主脚本只引用它（判断是哪种错误），导入器本身用到时才加载
 */

/**
 * password：有密码保护（没给密码）；wrongPassword：给了密码但不对；invalid：不是有效的 PDF；empty：没有页；
 * failed：其他原因
 */
export type PdfImportErrorReason = 'password' | 'wrongPassword' | 'invalid' | 'empty' | 'failed';

export class PdfImportError extends Error {
  constructor(
    readonly reason: PdfImportErrorReason,
    detail = '',
  ) {
    super(detail ? `${reason}: ${detail}` : reason);
  }
}
