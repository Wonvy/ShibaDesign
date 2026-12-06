import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cleanTranslatedQuery,
  clearTranslateCache,
  hasChinese,
  hasLatin,
  probeTranslator,
  translateSearchTerm,
  translateToEnglish,
  type BrowserTranslatorStatic,
} from '../src/ui/translate';

describe('浏览器原生搜索词翻译', () => {
  beforeEach(() => clearTranslateCache());

  it('判断中英文与清洗翻译后的搜索词', () => {
    expect(hasChinese('星空')).toBe(true);
    expect(hasChinese('cyber 赛博')).toBe(true);
    expect(hasChinese('mountain sunset')).toBe(false);
    expect(hasLatin('rocket')).toBe(true);
    expect(hasLatin('1234')).toBe(false);
    expect(cleanTranslatedQuery('  "Starry sky."  ')).toBe('Starry sky');
    expect(cleanTranslatedQuery('ocean   waves!')).toBe('ocean waves');
  });

  it('双向翻译搜索词：中文翻英文、英文翻中文，按方向复用实例并缓存结果', async () => {
    const zhToEn = vi.fn(async (input: string) => (input === '火箭' ? 'Rocket.' : 'Ocean view.'));
    const enToZh = vi.fn(async (input: string) => (input === 'rocket' ? '火箭。' : '日落'));
    const api: BrowserTranslatorStatic = {
      availability: vi.fn(async () => 'available' as const),
      create: vi.fn(async ({ sourceLanguage }) => ({
        translate: sourceLanguage === 'zh' ? zhToEn : enToZh,
      })),
    };

    expect(await probeTranslator('zh', 'en', api)).toBe('available');
    expect(await probeTranslator('zh', 'en', null)).toBe('unsupported');

    // 中文 → 英文候选词
    expect(await translateSearchTerm('火箭', { api })).toEqual({ kind: 'ok', text: 'Rocket', from: 'zh', to: 'en' });
    // 命中缓存，不重复调 translate
    expect(await translateSearchTerm('火箭', { api })).toEqual({ kind: 'ok', text: 'Rocket', from: 'zh', to: 'en' });
    expect(zhToEn).toHaveBeenCalledTimes(1);

    // 英文 → 中文候选词
    expect(await translateSearchTerm('rocket', { api })).toEqual({ kind: 'ok', text: '火箭', from: 'en', to: 'zh' });
    expect(enToZh).toHaveBeenCalledTimes(1);

    // 仅翻英文接口：纯英文跳过
    expect(await translateToEnglish('rocket', api)).toBeNull();
    expect(await translateToEnglish('海景', api)).toBe('Ocean view');

    // 两个方向各只创建一次翻译器实例
    expect(api.create).toHaveBeenCalledTimes(2);
  });

  it('downloadable 状态：自动触发时提示需要用户手势下载，允许下载时才调用 create', async () => {
    const api: BrowserTranslatorStatic = {
      availability: vi.fn(async () => 'downloadable' as const),
      create: vi.fn(async () => ({ translate: async () => 'Rocket' })),
    };

    expect(await translateSearchTerm('火箭', { api, allowDownload: false })).toEqual({
      kind: 'needsDownload',
      from: 'zh',
      to: 'en',
    });
    expect(api.create).not.toHaveBeenCalled();

    expect(await translateSearchTerm('火箭', { api, allowDownload: true })).toEqual({
      kind: 'ok',
      text: 'Rocket',
      from: 'zh',
      to: 'en',
    });
    expect(api.create).toHaveBeenCalledTimes(1);
  });

  it('纯数字、不支持、模型不可用或翻译失败时静默返回 unavailable', async () => {
    expect(await translateSearchTerm('12345', { api: null })).toEqual({ kind: 'unavailable' });
    expect(await translateSearchTerm('火箭', { api: null })).toEqual({ kind: 'unavailable' });

    const unavailable: BrowserTranslatorStatic = {
      availability: vi.fn(async () => 'unavailable' as const),
      create: vi.fn(),
    };
    expect(await translateSearchTerm('火箭', { api: unavailable })).toEqual({ kind: 'unavailable' });
    expect(unavailable.create).not.toHaveBeenCalled();

    // WebView 中 availability 永久挂起时，超时安全降级而不卡死搜索
    const hanging: BrowserTranslatorStatic = {
      availability: () => new Promise(() => {}),
      create: vi.fn(),
    };
    expect(await probeTranslator('zh', 'en', hanging, 20)).toBe('unavailable');
  });
});
