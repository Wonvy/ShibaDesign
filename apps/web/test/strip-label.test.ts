import { describe, expect, it } from 'vitest';
import { DEFAULT_STRIP_LABEL, parseStripLabel } from '../src/dock/strip-label';

describe('收起的停靠区那条细边显示什么', () => {
  it('没选过（没记）时默认大图标', () => {
    expect(DEFAULT_STRIP_LABEL).toBe('large');
    expect(parseStripLabel(null)).toBe('large');
  });

  it('自己选过的照旧：小图标、大图标、只显示文字', () => {
    expect(parseStripLabel('icon')).toBe('icon');
    expect(parseStripLabel('large')).toBe('large');
    expect(parseStripLabel('text')).toBe('text');
  });

  it('不认识的值按默认', () => {
    expect(parseStripLabel('huge')).toBe('large');
    expect(parseStripLabel('')).toBe('large');
  });
});
