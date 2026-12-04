import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * Windows 资源管理器里 .shiba 文件的缩略图。
 *
 * .shiba 文件里本来就存着封面的缩略图（thumbnail.png），可资源管理器不认识这个格式，只显示图标。
 * 缩略图处理程序（thumbnail/ShibaThumbnail.cs，打包时编成 resources/thumbnail/ShibaThumbnail.dll）把它取出来交给资源管理器；
 * 这个文件负责把它登记到当前用户名下（HKCU，不用管理员权限）。程序每次启动时在后台查一下，
 * 没登记、登记的不是这一份时重新登记，再通知资源管理器文件类型的登记变了。
 *
 * 为什么不直接登记安装目录里的那一份：资源管理器用过处理程序以后，这个文件会被它的进程（dllhost.exe）占着一阵，
 * 而更新时安装程序要把安装目录整个挪走，挪不动就中止更新。所以复制一份到 %LOCALAPPDATA%\ShibaDesign\thumbnail，
 * 文件名带着内容的哈希：处理程序没变时一直是同一个文件，变了就换一个新名字，不用去覆盖被占着的旧文件；
 * 登记新的这一份，旧的没被占着时顺手删掉，占着的下次再删。卸载时（不是更新）由 build/installer.nsh 删掉登记和这个文件夹。
 * 免安装的压缩包不登记（它也没登记 .shiba 的图标和打开方式），见 main.ts。
 *
 * 这个文件不依赖 Electron，在 Node 里单测；跑 reg.exe、PowerShell 的办法由调用的地方给。
 */

/** 缩略图处理程序的 CLSID：自己生成的，固定不变。thumbnail/ShibaThumbnail.cs、build/installer.nsh 里是同一个，单元测试会查 */
export const THUMBNAIL_CLSID = '{D3D616F0-361F-4577-82B7-0048680ABE6D}';
/** IThumbnailProvider 的接口 id：资源管理器在 .shiba\ShellEx\<它> 下找缩略图处理程序 */
export const THUMBNAIL_PROVIDER_IID = '{E357FCCD-A995-4576-B01F-234630154E96}';

const CLASSES = 'HKEY_CURRENT_USER\\Software\\Classes';
export const CLSID_KEY = `${CLASSES}\\CLSID\\${THUMBNAIL_CLSID}`;
export const SHELLEX_KEY = `${CLASSES}\\.shiba\\ShellEx\\${THUMBNAIL_PROVIDER_IID}`;
/** 登记时顺便写在 CLSID 下面的一个值：这一份处理程序的哈希和位置。下次启动时对得上就不用再登记 */
const STAMP_NAME = 'ShibaDesignStamp';

/** 程序集的名字：编出来的是 ShibaThumbnail.dll（版本号写在 ShibaThumbnail.cs 里），复制出来的副本改了文件名，程序集还是这个 */
const ASSEMBLY = 'ShibaThumbnail, Version=1.0.0.0, Culture=neutral, PublicKeyToken=null';
const COPY_PATTERN = /^ShibaThumbnail-[0-9a-f]{16}\.dll$/;

export interface ThumbnailHandlerOptions {
  /** 安装包里的那一份（resources/thumbnail/ShibaThumbnail.dll） */
  source: string;
  /** 副本放在哪个文件夹（%LOCALAPPDATA%\ShibaDesign\thumbnail） */
  folder: string;
  /** 跑 reg.exe，返回它的标准输出；命令失败（比如要查的键不存在）时抛错 */
  reg(args: readonly string[]): Promise<string>;
  /** 登记完以后通知资源管理器（SHChangeNotify），给的是登记的那一份 */
  notify(dll: string): Promise<void>;
}

/** registered：这次登记了（第一次、处理程序换了、登记被删掉了）；unchanged：已经登记好了，什么也没做 */
export type ThumbnailHandlerResult = 'registered' | 'unchanged';

export async function ensureThumbnailHandler(options: ThumbnailHandlerOptions): Promise<ThumbnailHandlerResult> {
  const { folder, reg } = options;
  const bytes = await readFile(options.source);
  const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
  const dll = path.join(folder, `ShibaThumbnail-${hash}.dll`);
  await mkdir(folder, { recursive: true });
  if (!(await hasCopy(dll, bytes.length))) {
    // 先写到临时文件再改名：写到一半断了的话不会留下一个名字对、内容不全的副本
    const partial = `${dll}.${process.pid}.tmp`;
    await writeFile(partial, bytes);
    await rename(partial, dll);
  }

  const stamp = stampOf(hash, dll);
  const [registered, shellEx] = await Promise.all([
    query(reg, ['query', CLSID_KEY, '/v', STAMP_NAME]),
    query(reg, ['query', SHELLEX_KEY, '/ve']),
  ]);
  let result: ThumbnailHandlerResult = 'unchanged';
  if (!registered.includes(stamp) || !shellEx.toUpperCase().includes(THUMBNAIL_CLSID)) {
    const file = path.join(folder, `register-${process.pid}.reg`);
    await writeFile(file, encodeRegFile(registryFile(dll, stamp)));
    try {
      await reg(['import', file]);
    } finally {
      await rm(file, { force: true });
    }
    await options.notify(dll);
    result = 'registered';
  }
  await removeOldCopies(folder, path.basename(dll));
  return result;
}

/**
 * 要导入的注册表文件（.reg）的内容：先整个删掉这个 CLSID（去掉以前登记的旧值），再写一遍。
 * InprocServer32 指向 mscoree.dll，由它按 Class、Assembly、CodeBase 加载我们的 .NET 程序集（和 regasm /codebase 写的一样）
 */
export function registryFile(dll: string, stamp: string): string {
  const server = `${CLSID_KEY}\\InprocServer32`;
  const managed: [string, string][] = [
    ['Class', 'ShibaDesign.ThumbnailProvider'],
    ['Assembly', ASSEMBLY],
    ['RuntimeVersion', 'v4.0.30319'],
    ['CodeBase', codeBaseOf(dll)],
  ];
  const keys: [string, [string, string][]][] = [
    [
      CLSID_KEY,
      [
        ['', 'ShibaDesign Thumbnail Provider'],
        [STAMP_NAME, stamp],
      ],
    ],
    [server, [['', 'mscoree.dll'], ['ThreadingModel', 'Both'], ...managed]],
    [`${server}\\1.0.0.0`, managed],
    [SHELLEX_KEY, [['', THUMBNAIL_CLSID]]],
  ];
  const lines = ['Windows Registry Editor Version 5.00', '', `[-${CLSID_KEY}]`, ''];
  for (const [key, values] of keys) {
    lines.push(`[${key}]`);
    for (const [name, value] of values) lines.push(`${name ? quote(name) : '@'}=${quote(value)}`);
    lines.push('');
  }
  return lines.join('\r\n');
}

/** .reg 文件用 UTF-16（带 BOM）：路径里有中文（用户名是中文）时也不会乱 */
export function encodeRegFile(text: string): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
}

/** .NET 认的程序集位置：file:///C:/Users/... 这样（regasm 也是这么写的，不转义空格和中文） */
export function codeBaseOf(dll: string): string {
  return `file:///${dll.replace(/\\/g, '/').replace(/^\/+/, '')}`;
}

/** 处理程序的哈希加上副本的位置：换了处理程序或者换了地方（%LOCALAPPDATA% 变了）都要重新登记 */
export function stampOf(hash: string, dll: string): string {
  return createHash('sha256').update(`${hash}\n${dll.toLowerCase()}`).digest('hex').slice(0, 32);
}

/**
 * 通知资源管理器的 PowerShell 参数：加载登记的那一份程序集，调它的 NotifyAssociationsChanged（SHChangeNotify）。
 * 这样不用另外编一个小程序；只在登记变了的时候跑一次
 */
export function notifyArguments(dll: string): string[] {
  const script = `[void][Reflection.Assembly]::LoadFrom('${dll.replace(/'/g, "''")}'); [ShibaDesign.Thumbnail]::NotifyAssociationsChanged()`;
  return ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
}

function quote(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

async function hasCopy(file: string, size: number): Promise<boolean> {
  try {
    const info = await stat(file);
    return info.isFile() && info.size === size;
  } catch {
    return false;
  }
}

/** 查注册表；键不存在时 reg.exe 以非零退出，当成什么也没有 */
async function query(reg: ThumbnailHandlerOptions['reg'], args: string[]): Promise<string> {
  try {
    return await reg(args);
  } catch {
    return '';
  }
}

/** 删掉以前的副本和没写完的临时文件。资源管理器还占着的删不掉，下次启动再删 */
async function removeOldCopies(folder: string, keep: string): Promise<void> {
  let names: string[];
  try {
    names = await readdir(folder);
  } catch {
    return;
  }
  for (const name of names) {
    if (name === keep) continue;
    if (!COPY_PATTERN.test(name) && !/^ShibaThumbnail-[0-9a-f]{16}\.dll\.\d+\.tmp$/.test(name)) continue;
    try {
      await rm(path.join(folder, name));
    } catch {
      // 还被占着
    }
  }
}
