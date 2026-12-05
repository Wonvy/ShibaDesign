import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { buildSfnt, parseSfnt, toSfnt } from '@shiba/io';
import { LocalFontNames, representativeFace } from '../src/local-font-names';
import type { LocalFamily } from '../src/local-fonts';

const require = createRequire(import.meta.url);

/** 拿 Inter 改一个名字表：Windows 平台的英文家族名，有中文名时再加一条简体中文的 */
function fontNamed(english: string, chinese?: string): Uint8Array {
  const records = [{ language: 0x409, text: english }, ...(chinese ? [{ language: 0x804, text: chinese }] : [])];
  const encoded = records.map((r) => [...r.text].flatMap((ch) => [ch.charCodeAt(0) >> 8, ch.charCodeAt(0) & 0xff]));
  const header = 6 + records.length * 12;
  const name = new Uint8Array(header + encoded.reduce((sum, e) => sum + e.length, 0));
  const view = new DataView(name.buffer);
  view.setUint16(2, records.length);
  view.setUint16(4, header);
  let offset = 0;
  records.forEach((r, i) => {
    const at = 6 + i * 12;
    view.setUint16(at, 3);
    view.setUint16(at + 2, 1);
    view.setUint16(at + 4, r.language);
    view.setUint16(at + 6, 1);
    view.setUint16(at + 8, encoded[i]!.length);
    view.setUint16(at + 10, offset);
    name.set(encoded[i]!, header + offset);
    offset += encoded[i]!.length;
  });
  const sfnt = toSfnt(
    new Uint8Array(readFileSync(require.resolve('@fontsource/inter/files/inter-latin-400-normal.woff'))),
  );
  const tables = [...parseSfnt(sfnt).tables].map(([tag, t]) => ({
    tag,
    data: tag === 'name' ? name : sfnt.slice(t.offset, t.offset + t.length),
  }));
  return buildSfnt(new DataView(sfnt.buffer, sfnt.byteOffset).getUint32(0), tables);
}

function family(name: string, ...faces: [string, number, boolean?][]): LocalFamily {
  return {
    name,
    faces: faces.map(([postscriptName, weight, italic]) => ({ postscriptName, weight, italic: !!italic, style: '' })),
  };
}

function memoryStorage(): Pick<Storage, 'getItem' | 'setItem'> & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (key) => data.get(key) ?? null, setItem: (key, value) => void data.set(key, value) };
}

describe('本机字体的中文名', () => {
  const shuti = family('FZShuTi', ['FZShuTi', 400]);
  const arial = family('Arial', ['Arial-BoldMT', 700], ['ArialMT', 400], ['Arial-ItalicMT', 400, true]);
  const files: Record<string, Uint8Array> = {
    FZShuTi: fontNamed('FZShuTi', '方正舒体'),
    ArialMT: fontNamed('Arial'),
  };

  it('每个家族读最接近常规的那一个字体', () => {
    expect(representativeFace(arial)!.postscriptName).toBe('ArialMT');
    expect(representativeFace(family('Empty'))).toBeNull();
  });

  it('读出中文名，记在浏览器里；下次打开不再读；读不出文件的下次再试', async () => {
    const storage = memoryStorage();
    const names = new LocalFontNames(storage);
    let notified = 0;
    names.subscribe(() => notified++);
    const read: string[] = [];
    let failing = true;
    const broken = family('Broken', ['Broken-Regular', 400]);
    await names.scan([shuti, arial, broken], async (ps) => {
      read.push(ps);
      if (ps === 'Broken-Regular' && failing) throw new Error('gone');
      return files[ps] ?? fontNamed('Broken');
    });
    expect(read).toEqual(['FZShuTi', 'ArialMT', 'Broken-Regular']);
    expect(names.get(shuti)).toBe('方正舒体');
    expect(names.get(arial)).toBeNull();
    expect(notified).toBeGreaterThan(0);

    const again = new LocalFontNames(storage);
    expect(again.get(shuti)).toBe('方正舒体');
    const reread: string[] = [];
    failing = false;
    await again.scan([shuti, arial, broken], async (ps) => {
      reread.push(ps);
      return fontNamed('Broken');
    });
    // 读过的（有没有中文名都算）不再读；上次读不出文件的再试一次
    expect(reread).toEqual(['Broken-Regular']);
  });

  it('卸载了的字体不再记着；存的东西坏了当没存', async () => {
    const storage = memoryStorage();
    const names = new LocalFontNames(storage);
    await names.scan([shuti, arial], async (ps) => files[ps]!);
    await names.scan([arial], async (ps) => files[ps]!);
    expect(Object.keys(JSON.parse(storage.data.get('shiba.localFontNames.v1')!))).toEqual(['Arial\nArialMT']);
    storage.setItem('shiba.localFontNames.v1', '{"FZShuTi\nFZShuTi": 5, "x": "' + 'y'.repeat(200) + '"}');
    expect(new LocalFontNames(storage).get(shuti)).toBeNull();
    storage.setItem('shiba.localFontNames.v1', 'not json');
    expect(new LocalFontNames(storage).get(shuti)).toBeNull();
  });
});
