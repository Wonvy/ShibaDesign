import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CLSID_KEY,
  codeBaseOf,
  encodeRegFile,
  ensureThumbnailHandler,
  notifyArguments,
  registryFile,
  SHELLEX_KEY,
  THUMBNAIL_CLSID,
  THUMBNAIL_PROVIDER_IID,
} from '../src/thumbnail-handler';

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('登记缩略图处理程序的注册表文件', () => {
  const dll = 'C:\\Users\\李 雷\\AppData\\Local\\ShibaDesign\\thumbnail\\ShibaThumbnail-0123456789abcdef.dll';
  const text = registryFile(dll, 'stamp1234');
  const lines = text.split('\r\n');

  it('先整个删掉这个 CLSID（以前登记的旧值不留），再写', () => {
    expect(lines[0]).toBe('Windows Registry Editor Version 5.00');
    expect(lines.indexOf(`[-${CLSID_KEY}]`)).toBeGreaterThan(0);
    expect(lines.indexOf(`[-${CLSID_KEY}]`)).toBeLessThan(lines.indexOf(`[${CLSID_KEY}]`));
    expect(CLSID_KEY).toBe(`HKEY_CURRENT_USER\\Software\\Classes\\CLSID\\${THUMBNAIL_CLSID}`);
  });

  it('InprocServer32 交给 mscoree.dll 按程序集加载，位置是复制出来的那一份', () => {
    const server = lines.indexOf(`[${CLSID_KEY}\\InprocServer32]`);
    expect(server).toBeGreaterThan(0);
    const values = lines.slice(server + 1, lines.indexOf('', server));
    expect(values).toEqual([
      '@="mscoree.dll"',
      '"ThreadingModel"="Both"',
      '"Class"="ShibaDesign.ThumbnailProvider"',
      '"Assembly"="ShibaThumbnail, Version=1.0.0.0, Culture=neutral, PublicKeyToken=null"',
      '"RuntimeVersion"="v4.0.30319"',
      '"CodeBase"="file:///C:/Users/李 雷/AppData/Local/ShibaDesign/thumbnail/ShibaThumbnail-0123456789abcdef.dll"',
    ]);
    // 带版本号的那一份（regasm 也写）
    expect(lines).toContain(`[${CLSID_KEY}\\InprocServer32\\1.0.0.0]`);
    expect(lines).toContain('"ShibaDesignStamp"="stamp1234"');
  });

  it('.shiba 的 ShellEx 下挂上这个 CLSID', () => {
    expect(SHELLEX_KEY).toBe(`HKEY_CURRENT_USER\\Software\\Classes\\.shiba\\ShellEx\\${THUMBNAIL_PROVIDER_IID}`);
    const shellEx = lines.indexOf(`[${SHELLEX_KEY}]`);
    expect(lines[shellEx + 1]).toBe(`@="${THUMBNAIL_CLSID}"`);
  });

  it('值里的反斜杠和引号要转义', () => {
    const odd = registryFile('D:\\a "b"\\x.dll', 's');
    expect(odd).toContain('"CodeBase"="file:///D:/a \\"b\\"/x.dll"');
    expect(odd).toContain(`[${CLSID_KEY}]`);
  });

  it('用 UTF-16 带 BOM 写：中文路径不乱', () => {
    const bytes = encodeRegFile(text);
    expect([...bytes.subarray(0, 2)]).toEqual([0xff, 0xfe]);
    expect(bytes.subarray(2).toString('utf16le')).toBe(text);
  });

  it('程序集位置写成 file:/// 网址', () => {
    expect(codeBaseOf('C:\\Program Files\\x.dll')).toBe('file:///C:/Program Files/x.dll');
    expect(codeBaseOf('/tmp/x.dll')).toBe('file:///tmp/x.dll');
  });

  it('通知资源管理器：PowerShell 加载登记的那一份调 NotifyAssociationsChanged，路径里的单引号转义', () => {
    const args = notifyArguments("C:\\Users\\O'Neil\\x.dll");
    expect(args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-EncodedCommand']);
    const script = Buffer.from(args[3]!, 'base64').toString('utf16le');
    expect(script).toBe(
      "[void][Reflection.Assembly]::LoadFrom('C:\\Users\\O''Neil\\x.dll'); [ShibaDesign.Thumbnail]::NotifyAssociationsChanged()",
    );
  });
});

describe('启动时登记', () => {
  let work: string;
  let source: string;
  let folder: string;
  /** 假的注册表：reg query 按这里有没有回答，reg import 把导入的文件内容记下来 */
  let registry: { stamp: string | null; shellEx: string | null };
  let calls: string[][];
  let imported: string[];
  let notified: string[];

  const reg = async (args: readonly string[]): Promise<string> => {
    calls.push([...args]);
    if (args[0] === 'query' && args[1] === CLSID_KEY) {
      if (registry.stamp === null) throw new Error('not found');
      return `\r\n${CLSID_KEY}\r\n    ShibaDesignStamp    REG_SZ    ${registry.stamp}\r\n`;
    }
    if (args[0] === 'query' && args[1] === SHELLEX_KEY) {
      if (registry.shellEx === null) throw new Error('not found');
      return `\r\n${SHELLEX_KEY}\r\n    (默认)    REG_SZ    ${registry.shellEx}\r\n`;
    }
    if (args[0] === 'import') {
      const bytes = await readFile(args[1]!);
      const text = bytes.subarray(2).toString('utf16le');
      imported.push(text);
      registry.stamp = /"ShibaDesignStamp"="([0-9a-f]+)"/.exec(text)![1]!;
      registry.shellEx = THUMBNAIL_CLSID.toLowerCase();
      return '';
    }
    throw new Error(`unexpected ${args.join(' ')}`);
  };
  const run = () =>
    ensureThumbnailHandler({
      source,
      folder,
      reg,
      notify: async (dll) => {
        notified.push(dll);
      },
    });

  beforeEach(async () => {
    work = await mkdtemp(path.join(os.tmpdir(), 'shiba-thumb-'));
    source = path.join(work, 'resources', 'ShibaThumbnail.dll');
    folder = path.join(work, 'local', 'ShibaDesign', 'thumbnail');
    await mkdir(path.dirname(source), { recursive: true });
    await writeFile(source, 'version one');
    registry = { stamp: null, shellEx: null };
    calls = [];
    imported = [];
    notified = [];
  });

  afterEach(async () => {
    await rm(work, { recursive: true, force: true });
  });

  it('第一次：复制一份带哈希的副本，登记它，通知资源管理器', async () => {
    expect(await run()).toBe('registered');
    const files = await readdir(folder);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^ShibaThumbnail-[0-9a-f]{16}\.dll$/);
    const copy = path.join(folder, files[0]!);
    expect(await readFile(copy, 'utf8')).toBe('version one');
    expect(imported).toHaveLength(1);
    expect(imported[0]).toContain(`"CodeBase"=${JSON.stringify(codeBaseOf(copy)).replace(/\\/g, '\\\\')}`);
    expect(notified).toEqual([copy]);
  });

  it('已经登记好了：只查一下，不写注册表、不通知', async () => {
    await run();
    calls = [];
    expect(await run()).toBe('unchanged');
    expect(calls.map((c) => c[0])).toEqual(['query', 'query']);
    expect(notified).toHaveLength(1);
  });

  it('.shiba 的 ShellEx 被删了（别的程序改了）：重新登记', async () => {
    await run();
    registry.shellEx = null;
    expect(await run()).toBe('registered');
    expect(imported).toHaveLength(2);
  });

  it('更新换了处理程序：换一个新副本、重新登记，旧的副本删掉', async () => {
    await run();
    const [first] = await readdir(folder);
    await writeFile(source, 'version two');
    expect(await run()).toBe('registered');
    const files = await readdir(folder);
    expect(files).toHaveLength(1);
    expect(files[0]).not.toBe(first);
    expect(await readFile(path.join(folder, files[0]!), 'utf8')).toBe('version two');
    expect(notified).toEqual([path.join(folder, first!), path.join(folder, files[0]!)]);
  });

  it('旧副本删不掉（资源管理器还占着）：不影响登记，下次再删', async () => {
    // 用一个同名的文件夹顶替被占着的文件：rm 删不掉它
    const stuck = path.join(folder, 'ShibaThumbnail-aaaaaaaaaaaaaaaa.dll');
    await mkdir(stuck, { recursive: true });
    await writeFile(path.join(folder, 'notes.txt'), '别的文件不碰');
    expect(await run()).toBe('registered');
    const files = await readdir(folder);
    expect(files).toContain('ShibaThumbnail-aaaaaaaaaaaaaaaa.dll');
    expect(files).toContain('notes.txt');
    expect(files.filter((f) => f.endsWith('.reg'))).toEqual([]);
  });

  it('副本被删掉了：重新复制', async () => {
    await run();
    const [first] = await readdir(folder);
    await rm(path.join(folder, first!));
    expect(await run()).toBe('unchanged');
    expect(await readdir(folder)).toEqual([first]);
  });

  it('安装包里没有处理程序：报错，不登记', async () => {
    await rm(source);
    await expect(run()).rejects.toThrow();
    expect(calls).toEqual([]);
  });
});

describe('三处写的是同一个 CLSID', () => {
  it('C# 的处理程序、卸载时删登记的安装脚本', async () => {
    const guid = THUMBNAIL_CLSID.slice(1, -1);
    const cs = await readFile(path.join(desktop, 'thumbnail', 'ShibaThumbnail.cs'), 'utf8');
    expect(cs).toContain(`[Guid("${guid}")]`);
    expect(cs).toContain('[Guid("e357fccd-a995-4576-b01f-234630154e96")]');
    expect(THUMBNAIL_PROVIDER_IID.toLowerCase()).toBe('{e357fccd-a995-4576-b01f-234630154e96}');
    const nsh = await readFile(path.join(desktop, 'build', 'installer.nsh'), 'utf8');
    expect(nsh).toContain(`!define SHIBA_THUMBNAIL_CLSID "${THUMBNAIL_CLSID}"`);
    expect(nsh).toContain(`!define SHIBA_THUMBNAIL_PROVIDER "${THUMBNAIL_PROVIDER_IID}"`);
  });

  it('程序集的名字和版本：登记里写的和 C# 里写的对得上', async () => {
    const cs = await readFile(path.join(desktop, 'thumbnail', 'ShibaThumbnail.cs'), 'utf8');
    expect(cs).toContain('[assembly: AssemblyVersion("1.0.0.0")]');
    expect(cs).toContain('public sealed class ThumbnailProvider');
    expect(cs).toContain('namespace ShibaDesign');
    const build = await readFile(path.join(desktop, 'scripts', 'build.mjs'), 'utf8');
    expect(build).toContain("'ShibaThumbnail.dll'");
  });
});
