// 下载去背景用的模型文件到 apps/web/public/models/（太大，不进仓库），按 SHA-256 校验，对不上就不要。
// 已经下好、校验通过的不再下载。用法：npm run fetch-models
//
// 模型：ISNet（DIS，Qin 等人 2022，通用分割的权重，Apache-2.0），
// 由 IMG.LY 转成 ONNX（imgly/isnet-general-onnx，MIT），再由 xrds 量化成 int8（xrds/isnet-general-onnx-int8，MIT）。

import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const directory = path.join(root, 'apps/web/public/models');

const MODELS = [
  {
    file: 'isnet-general-use-int8.onnx',
    url: 'https://huggingface.co/xrds/isnet-general-onnx-int8/resolve/main/onnx/model_quantized.onnx',
    sha256: '3b21a6706dc8d6e4ba9f5b31ebc6940f6c785b58862e27bb25daa9dd4424b87f',
    size: 44229662,
  },
];

function hashFile(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    createReadStream(file)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')))
      .on('error', reject);
  });
}

await mkdir(directory, { recursive: true });
for (const model of MODELS) {
  const target = path.join(directory, model.file);
  if (existsSync(target) && (await hashFile(target)) === model.sha256) {
    console.log(`${model.file}：已经有了`);
    continue;
  }
  console.log(`${model.file}：下载中（${(model.size / 1024 / 1024).toFixed(1)} MB）…`);
  const response = await fetch(model.url);
  if (!response.ok) throw new Error(`${model.file}：下载失败，HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== model.sha256) {
    throw new Error(`${model.file}：校验和对不上（${actual}），文件可能被换过，没有保存`);
  }
  const partial = `${target}.part`;
  await writeFile(partial, bytes);
  await rm(target, { force: true });
  await rename(partial, target);
  console.log(`${model.file}：好了`);
}
