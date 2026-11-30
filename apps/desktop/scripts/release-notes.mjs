import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// Node 22.18 以后能直接跑不带特殊语法的 TypeScript 文件，不用先编译
import { releaseNotes } from '../src/release-notes.ts';

/**
 * 把发布说明打到标准输出。发布流程里用：
 *   node apps/desktop/scripts/release-notes.mjs 0.2.0 installers > notes.md
 * 第一个参数是版本号（不带 v），第二个是放着安装包的文件夹。内容怎么拼的见 src/release-notes.ts
 */
const [version, directory] = process.argv.slice(2);
if (!version || !directory) {
  console.error('用法：node release-notes.mjs <版本号> <放安装包的文件夹>');
  process.exit(2);
}
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const changelog = readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8');
process.stdout.write(releaseNotes(changelog, version, readdirSync(directory)));
