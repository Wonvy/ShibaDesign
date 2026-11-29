import i18next from 'i18next';
import { describe, expect, it } from 'vitest';
import en from '../src/i18n/locales/en.json';
import zh from '../src/i18n/locales/zh-CN.json';
import { flatten, type StringTree } from '../src/i18n/packs';

/**
 * 英文的单复数：数量是 1 时 i18next 先找"键_one"，没有再用"键"本身（当作复数）。
 * 中文没有单复数，只有"键"。
 */
describe('英文的单复数', () => {
  const enKeys = flatten(en.strings as StringTree);
  const zhKeys = flatten(zh.strings as StringTree);

  it('每个 _one 都有对应的普通键，两个语言包里都有', () => {
    const singular = [...enKeys.keys()].filter((key) => key.endsWith('_one'));
    expect(singular.length).toBeGreaterThan(3);
    for (const key of singular) {
      const base = key.slice(0, -'_one'.length);
      expect(enKeys.has(base), base).toBe(true);
      expect(zhKeys.has(base), base).toBe(true);
      // 单数的那句也要用上数量以外的同一组参数
      const params = (text: string): string[] =>
        [...text.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]!).filter((p) => p !== 'count');
      expect(params(enKeys.get(key)!).sort()).toEqual(params(enKeys.get(base)!).sort());
    }
  });

  it('数量是 1 时用单数，别的用复数；中文不受影响', async () => {
    const i18n = i18next.createInstance();
    await i18n.init({
      resources: { en: { translation: en.strings }, 'zh-CN': { translation: zh.strings } },
      lng: 'en',
      fallbackLng: 'en',
      interpolation: { escapeValue: false },
    });
    expect(i18n.t('export.exporting', { count: 1 })).toBe('Exporting 1 file…');
    expect(i18n.t('export.exporting', { count: 3 })).toBe('Exporting 3 files…');
    expect(i18n.t('export.exporting', { count: 0 })).toBe('Exporting 0 files…');
    expect(i18n.t('style.effectCount', { count: 1 })).toBe('1 effect');
    expect(i18n.t('style.effectCount', { count: 2 })).toBe('2 effects');
    await i18n.changeLanguage('zh-CN');
    expect(i18n.t('export.exporting', { count: 1 })).toBe(zh.strings.export.exporting.replace('{{count}}', '1'));
  });
});
