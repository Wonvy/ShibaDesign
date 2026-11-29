/**
 * 打开 PSD 的错误：单独放一个小文件，网页的主脚本只引用它（判断是哪种错误），导入器本身用到时才加载
 */

/** invalid：不是 PSD；unsupported：位深、颜色模式不支持；tooLarge：画布或者图层太大 */
export type PsdImportErrorReason = 'invalid' | 'unsupported' | 'tooLarge';

export class PsdImportError extends Error {
  constructor(
    readonly reason: PsdImportErrorReason,
    detail = '',
  ) {
    super(detail || reason);
  }
}
