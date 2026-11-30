/** brotli 包（Google 的 Brotli 解码参考实现的 JS 移植）没带类型声明：只用它的解压 */
declare module 'brotli/decompress.js' {
  /** 解压 Brotli 数据；outputSize 是解压后的大小（知道的话给，省得它估） */
  export default function decompress(input: Uint8Array, outputSize?: number): Uint8Array;
}
