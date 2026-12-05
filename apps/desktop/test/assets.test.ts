import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DESKTOP_ORIGIN, desktopFileUrl, desktopLinkUrl } from '../../web/src/desktop/bridge';
import {
  APP_ORIGIN,
  contentType,
  fileTokenOf,
  isAppUrl,
  linkTokenOf,
  resolveAsset,
  RESPONSE_HEADERS,
} from '../src/assets';

describe('app:// 网址对应到界面的文件', () => {
  const root = path.posix.resolve('/opt/ShibaDesign/resources/web');

  it('普通的文件、带查询的网址、目录', () => {
    expect(resolveAsset(root, 'app://shiba/assets/index-abc.js', path.posix)).toBe(`${root}/assets/index-abc.js`);
    expect(resolveAsset(root, 'app://shiba/assets/a.css?v=1#x', path.posix)).toBe(`${root}/assets/a.css`);
    expect(resolveAsset(root, 'app://shiba/', path.posix)).toBe(`${root}/index.html`);
    expect(resolveAsset(root, 'app://shiba/pdfjs/cmaps/', path.posix)).toBe(`${root}/pdfjs/cmaps/index.html`);
  });

  it('文件名里有空格、中文', () => {
    expect(resolveAsset(root, 'app://shiba/fonts/%E6%80%9D%E6%BA%90%20Sans.woff2', path.posix)).toBe(
      `${root}/fonts/思源 Sans.woff2`,
    );
  });

  it('想借 .. 跳到文件夹外面的都找不到', () => {
    for (const url of [
      'app://shiba/../../etc/passwd',
      'app://shiba/%2e%2e/%2e%2e/etc/passwd',
      'app://shiba/assets/..%2f..%2f..%2fetc/passwd',
      'app://shiba/%2e%2e%2f%2e%2e%2fsecret',
      'app://shiba/a/%00.js',
    ]) {
      const file = resolveAsset(root, url, path.posix);
      // 要么找不到，要么解析完还在文件夹里面（网址解析器自己把 .. 吃掉了）
      expect(file === null || file.startsWith(`${root}/`), url).toBe(true);
    }
    // 斜杠也编了码的，网址解析器不认得是 ..，要到解码以后才看得出来
    expect(resolveAsset(root, 'app://shiba/..%2f..%2fetc/passwd', path.posix)).toBeNull();
    expect(resolveAsset(root, 'app://shiba/assets/..%2f..%2f..%2fetc/passwd', path.posix)).toBeNull();
    expect(resolveAsset(root, 'app://shiba/a/%00.js', path.posix)).toBeNull();
  });

  it('Windows 上的反斜杠和盘符也跳不出去', () => {
    const winRoot = 'C:\\Program Files\\ShibaDesign\\resources\\web';
    expect(resolveAsset(winRoot, 'app://shiba/assets/index.js', path.win32)).toBe(`${winRoot}\\assets\\index.js`);
    expect(resolveAsset(winRoot, 'app://shiba/..%5C..%5C..%5CWindows%5Cwin.ini', path.win32)).toBeNull();
    expect(resolveAsset(winRoot, 'app://shiba/%5C%5Cserver%5Cshare%5Cx', path.win32)?.startsWith(`${winRoot}\\`)).toBe(
      true,
    );
    const drive = resolveAsset(winRoot, 'app://shiba/D:%5Csecret.txt', path.win32);
    expect(drive === null || drive.startsWith(`${winRoot}\\`)).toBe(true);
  });

  it('不是我们的网址、写得不对的网址', () => {
    expect(resolveAsset(root, 'app://other/index.html', path.posix)).toBeNull();
    expect(resolveAsset(root, 'https://shiba/index.html', path.posix)).toBeNull();
    expect(resolveAsset(root, 'file:///etc/passwd', path.posix)).toBeNull();
    expect(resolveAsset(root, 'not a url', path.posix)).toBeNull();
    expect(resolveAsset(root, 'app://shiba/%E0%A4%A', path.posix)).toBeNull();
  });
});

describe('内容类型和响应头', () => {
  it('脚本、样式、WASM、字体的类型对得上', () => {
    expect(contentType('index.html')).toBe('text/html; charset=utf-8');
    expect(contentType('assets/index-abc.JS')).toBe('text/javascript; charset=utf-8');
    expect(contentType('worker.mjs')).toBe('text/javascript; charset=utf-8');
    expect(contentType('canvaskit-abc.wasm')).toBe('application/wasm');
    expect(contentType('noto.woff2')).toBe('font/woff2');
    expect(contentType('a.svg')).toBe('image/svg+xml');
  });

  it('不认识的按二进制数据发', () => {
    expect(contentType('models/isnet.onnx')).toBe('application/octet-stream');
    expect(contentType('pdfjs/cmaps/UniGB-UCS2-H.bcmap')).toBe('application/octet-stream');
    expect(contentType('noext')).toBe('application/octet-stream');
  });

  it('带着跨源隔离的两个头', () => {
    expect(RESPONSE_HEADERS['Cross-Origin-Opener-Policy']).toBe('same-origin');
    expect(RESPONSE_HEADERS['Cross-Origin-Embedder-Policy']).toBe('require-corp');
  });
});

describe('是不是我们自己的页面', () => {
  it('app://shiba 是，别的不是', () => {
    expect(isAppUrl('app://shiba/')).toBe(true);
    expect(isAppUrl('app://shiba/index.html#x')).toBe(true);
    expect(isAppUrl('app://shiba')).toBe(true);
    expect(isAppUrl('app://evil/')).toBe(false);
    expect(isAppUrl('https://shiba/')).toBe(false);
    expect(isAppUrl('about:blank')).toBe(false);
    expect(isAppUrl('')).toBe(false);
  });

  it('开发时开发服务器也算，只认那一个来源', () => {
    expect(isAppUrl('http://localhost:5173/', 'http://localhost:5173')).toBe(true);
    expect(isAppUrl('http://localhost:5173/src/main.tsx', 'http://localhost:5173')).toBe(true);
    expect(isAppUrl('http://localhost:5174/', 'http://localhost:5173')).toBe(false);
    expect(isAppUrl('http://localhost:5173/')).toBe(false);
  });

  it('界面那边写的来源和这边是同一个', () => {
    expect(DESKTOP_ORIGIN).toBe(APP_ORIGIN);
  });
});

describe('读文件的网址里的令牌', () => {
  it('界面拼出来的网址能认回令牌', () => {
    const token = '0b8f1c5e-9a51-4d0c-8a53-0c6f3f1f7a11';
    expect(fileTokenOf(desktopFileUrl(token))).toBe(token);
  });

  it('不是读文件的网址、令牌长得不对的都不认', () => {
    expect(fileTokenOf('app://shiba/assets/index.js')).toBeNull();
    expect(fileTokenOf('app://shiba/.file/')).toBeNull();
    expect(fileTokenOf('app://shiba/.file/short')).toBeNull();
    expect(fileTokenOf('app://shiba/.file/..%2F..%2Fetc%2Fpasswd')).toBeNull();
    expect(fileTokenOf('app://shiba/.file/aaaaaaaa/bbbbbbbb')).toBeNull();
    expect(fileTokenOf('app://other/.file/0b8f1c5e-9a51-4d0c-8a53-0c6f3f1f7a11')).toBeNull();
    expect(fileTokenOf('nope')).toBeNull();
  });

  it('链接的图片走另一条路，两边的令牌不混用', () => {
    const token = '0b8f1c5e-9a51-4d0c-8a53-0c6f3f1f7a11';
    expect(linkTokenOf(desktopLinkUrl(token))).toBe(token);
    expect(fileTokenOf(desktopLinkUrl(token))).toBeNull();
    expect(linkTokenOf(desktopFileUrl(token))).toBeNull();
    expect(linkTokenOf('app://shiba/.link/..%2Fsecret')).toBeNull();
  });
});
