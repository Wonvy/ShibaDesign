import { describe, expect, it } from 'vitest';
import {
  DESKTOP_STRING_KEYS,
  desktopBridge,
  desktopFileUrl,
  type DesktopBridge,
  type DesktopStrings,
} from '../src/desktop/bridge';
import { desktopHandle, fromStoredHandle, isDesktopHandle, toStoredHandle } from '../src/desktop/handle';
import { desktopStrings } from '../src/desktop/strings';
import en from '../src/i18n/locales/en.json';
import zh from '../src/i18n/locales/zh-CN.json';
import { flatten, type StringTree } from '../src/i18n/packs';

const TOKEN = '0b8f1c5e-9a51-4d0c-8a53-0c6f3f1f7a11';

/** 假的主进程：记下写了什么 */
function fakeBridge(written: { token: string; bytes: Uint8Array }[]): DesktopBridge {
  return {
    writeFile: async (token: string, bytes: Uint8Array) => {
      written.push({ token, bytes });
    },
  } as unknown as DesktopBridge;
}

describe('桌面版的文件句柄', () => {
  it('在浏览器里（没有 shibaDesktop）不是桌面版', () => {
    expect(desktopBridge()).toBeNull();
  });

  it('按令牌读：网址带着令牌，读回来的是带文件名的 File', async () => {
    const urls: string[] = [];
    const handle = desktopHandle(
      { token: TOKEN, name: '海报.shiba' },
      () => null,
      async (url) => {
        urls.push(url);
        return new Response(Uint8Array.of(1, 2, 3));
      },
    );
    const file = await handle.getFile();
    expect(urls).toEqual([desktopFileUrl(TOKEN)]);
    expect(urls[0]).toBe(`app://shiba/.file/${TOKEN}`);
    expect(file.name).toBe('海报.shiba');
    expect([...new Uint8Array(await file.arrayBuffer())]).toEqual([1, 2, 3]);
  });

  it('文件不在了：和浏览器的文件句柄一样报找不到', async () => {
    const handle = desktopHandle(
      { token: TOKEN, name: 'a.shiba' },
      () => null,
      async () => new Response(null, { status: 404 }),
    );
    await expect(handle.getFile()).rejects.toMatchObject({ name: 'NotFoundError' });
  });

  it('写：关上的时候把内容整个交给主进程，分几次写的拼起来', async () => {
    const written: { token: string; bytes: Uint8Array }[] = [];
    const handle = desktopHandle({ token: TOKEN, name: 'a.shiba' }, () => fakeBridge(written));
    const one = await handle.createWritable();
    await one.write(Uint8Array.of(9, 8, 7));
    expect(written).toHaveLength(0);
    await one.close();
    expect(written).toHaveLength(1);
    expect(written[0]!.token).toBe(TOKEN);
    expect([...written[0]!.bytes]).toEqual([9, 8, 7]);

    const many = await handle.createWritable();
    await many.write(Uint8Array.of(1, 2));
    await many.write(Uint8Array.of(3));
    await many.write(new Uint8Array(0));
    await many.close();
    expect([...written[1]!.bytes]).toEqual([1, 2, 3]);

    const empty = await handle.createWritable();
    await empty.close();
    expect(written[2]!.bytes).toHaveLength(0);
  });

  it('不在桌面版里时写不了', async () => {
    const handle = desktopHandle({ token: TOKEN, name: 'a.shiba' }, () => null);
    const writable = await handle.createWritable();
    await writable.write(Uint8Array.of(1));
    await expect(writable.close()).rejects.toMatchObject({ name: 'InvalidStateError' });
  });

  it('同一个令牌就是同一个文件', async () => {
    const a = desktopHandle({ token: TOKEN, name: 'a.shiba' });
    const again = desktopHandle({ token: TOKEN, name: 'a.shiba' });
    const b = desktopHandle({ token: 'ffffffff-9a51-4d0c-8a53-0c6f3f1f7a11', name: 'a.shiba' });
    expect(await a.isSameEntry(again)).toBe(true);
    expect(await a.isSameEntry(b)).toBe(false);
    // 浏览器给的句柄、别的东西都不是
    expect(await a.isSameEntry({ name: 'a.shiba' })).toBe(false);
    expect(await a.isSameEntry(null)).toBe(false);
  });
});

describe('"打开最近"里存桌面版的句柄', () => {
  it('存的时候换成一条不带函数的记录，读出来变回句柄', async () => {
    const handle = desktopHandle({ token: TOKEN, name: '海报.shiba' });
    const stored = toStoredHandle(handle);
    expect(stored).toEqual({ kind: 'shiba-desktop-file', token: TOKEN, name: '海报.shiba' });
    // 能原样存进 IndexedDB（结构化克隆不收函数）
    expect(structuredClone(stored)).toEqual(stored);
    const revived = fromStoredHandle(structuredClone(stored));
    expect(isDesktopHandle(revived)).toBe(true);
    expect((revived as { name: string }).name).toBe('海报.shiba');
    expect(await handle.isSameEntry(revived)).toBe(true);
  });

  it('浏览器给的句柄原样存、原样读', () => {
    const browserHandle = { name: 'a.shiba', kind: 'file' };
    expect(toStoredHandle(browserHandle)).toBe(browserHandle);
    expect(fromStoredHandle(browserHandle)).toBe(browserHandle);
    expect(fromStoredHandle(undefined)).toBeUndefined();
    expect(fromStoredHandle('x')).toBe('x');
  });

  it('存坏了的记录读出来是没有句柄', () => {
    expect(fromStoredHandle({ kind: 'shiba-desktop-file' })).toBeNull();
    expect(fromStoredHandle({ kind: 'shiba-desktop-file', token: 5, name: 'a.shiba' })).toBeNull();
    expect(fromStoredHandle({ kind: 'shiba-desktop-file', token: TOKEN, name: '' })).toBeNull();
  });
});

describe('交给主进程显示的文字', () => {
  const packs: [string, StringTree][] = [
    ['zh-CN', zh.strings],
    ['en', en.strings],
  ];

  for (const [code, strings] of packs) {
    it(`${code}：每一项都有译文，文件名放进了询问里`, () => {
      const table = new Map(flatten(strings));
      const missing: string[] = [];
      const t = (key: string, options: Record<string, unknown> = {}): string => {
        const text = table.get(key);
        if (text === undefined) {
          missing.push(key);
          return key;
        }
        return text.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => String(options[name] ?? `{{${name}}}`));
      };
      const out: DesktopStrings = desktopStrings(t, '海报.shiba');
      expect(missing).toEqual([]);
      expect(Object.keys(out).sort()).toEqual([...DESKTOP_STRING_KEYS].sort());
      for (const key of DESKTOP_STRING_KEYS) {
        expect(out[key].length, key).toBeGreaterThan(0);
        expect(out[key], key).not.toContain('{{');
      }
      expect(out.closeMessage).toContain('海报.shiba');
    });
  }

  it('语言包里 desktop 一组两种语言的条目一样', () => {
    expect(Object.keys(zh.strings.desktop).sort()).toEqual(Object.keys(en.strings.desktop).sort());
  });
});
