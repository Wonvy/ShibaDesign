import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PDF_CHOICE,
  MM_TO_PT,
  applyPdfPreset,
  buildPdfExportOptions,
  fromPoints,
  matchPdfPreset,
  normalizePdfChoice,
  parseIccProfile,
  parsePageRange,
  resolvePdfPageSize,
  toPoints,
} from '../src/pdf-export';

describe('PDF 导出配置与纯函数工具', () => {
  it('页码范围解析：支持单页、区间、倒序、去重和中文标点，并拦截非法输入', () => {
    expect(parsePageRange('1, 3-5, 2, 4', 6)).toEqual({ ok: true, indices: [0, 2, 3, 4, 1] });
    expect(parsePageRange('4-2，6', 6)).toEqual({ ok: true, indices: [3, 2, 1, 5] });
    expect(parsePageRange('1~2、5', 5)).toEqual({ ok: true, indices: [0, 1, 4] });
    expect(parsePageRange('   ', 5)).toEqual({ ok: false, error: 'empty' });
    expect(parsePageRange('1-a', 5)).toEqual({ ok: false, error: 'syntax' });
    expect(parsePageRange('0, 2', 5)).toEqual({ ok: false, error: 'outOfRange' });
    expect(parsePageRange('1-8', 5)).toEqual({ ok: false, error: 'outOfRange' });
  });

  it('单位换算（mm / pt / in）精度正确', () => {
    expect(toPoints(210, 'mm')).toBeCloseTo(595.28, 1);
    expect(toPoints(8.5, 'in')).toBe(612);
    expect(toPoints(300, 'pt')).toBe(300);
    expect(fromPoints(toPoints(210, 'mm'), 'mm')).toBe(210);
    expect(fromPoints(792, 'in')).toBe(11);
  });

  it('快捷预设切换保留范围与纸张，且能准确反推当前匹配的预设', () => {
    const base = { ...DEFAULT_PDF_CHOICE, scope: 'current' as const, paper: 'a4' as const };
    expect(matchPdfPreset(base)).toBe('standard');

    const small = applyPdfPreset(base, 'small');
    expect(small.scope).toBe('current');
    expect(small.paper).toBe('a4');
    expect(small.compression).toBe('jpeg');
    expect(small.maxDpi).toBe(150);
    expect(matchPdfPreset(small)).toBe('small');

    const pdfx = applyPdfPreset(base, 'pdfx');
    expect(pdfx.standard).toBe('pdfx-4');
    expect(pdfx.bleedMm).toBe(3);
    expect(pdfx.cropMarks).toBe(true);
    expect(pdfx.outlineText).toBe(true);
    expect(matchPdfPreset(pdfx)).toBe('pdfx');

    // 微调一项后不再归属任何预设
    expect(matchPdfPreset({ ...small, jpegQuality: 60 })).toBeNull();
  });

  it('规范化持久化配置：非法枚举和越界数字安全回退', () => {
    const clean = normalizePdfChoice({
      scope: 'bogus' as never,
      standard: 'pdfa-99' as never,
      paper: 'unknown' as never,
      jpegQuality: 999,
      bleedMm: -5,
      maxDpi: 123 as never,
      rasterScale: 9 as never,
    });
    expect(clean.scope).toBe(DEFAULT_PDF_CHOICE.scope);
    expect(clean.standard).toBe('standard');
    expect(clean.paper).toBe('artboard');
    expect(clean.jpegQuality).toBe(100);
    expect(clean.bleedMm).toBe(0);
    expect(clean.maxDpi).toBe(0);
    expect(clean.rasterScale).toBe(2);
  });

  it('ICC 配置文件校验：接受 prtr 输出设备配置，拒绝显示器类或截断数据', () => {
    const makeIcc = (deviceClass: string, colorSpace: string): Uint8Array => {
      const buf = new Uint8Array(140);
      const write = (at: number, text: string) => {
        for (let i = 0; i < text.length; i++) buf[at + i] = text.charCodeAt(i);
      };
      write(12, deviceClass);
      write(16, colorSpace);
      write(36, 'acsp');
      return buf;
    };
    const ok = parseIccProfile(makeIcc('prtr', 'CMYK'), 'CoatedFOGRA39.icc');
    expect(ok).toMatchObject({ components: 4, condition: 'Custom', info: 'CoatedFOGRA39' });
    expect(parseIccProfile(makeIcc('mntr', 'RGB '), 'srgb.icc')).toBeNull();
    expect(parseIccProfile(new Uint8Array(50), 'short.icc')).toBeNull();
  });

  it('纸张尺寸解析与构建 PdfExportOptions：PDF/A 与 PDF/X 自动屏蔽私有源文件嵌入', () => {
    expect(resolvePdfPageSize(DEFAULT_PDF_CHOICE)).toBeUndefined();

    const a4Landscape = resolvePdfPageSize({
      ...DEFAULT_PDF_CHOICE,
      paper: 'a4',
      orientation: 'landscape',
      marginMm: 10,
    });
    expect(a4Landscape?.width).toBeCloseTo(297 * MM_TO_PT, 2);
    expect(a4Landscape?.height).toBeCloseTo(210 * MM_TO_PT, 2);
    expect(a4Landscape?.margin).toBeCloseTo(10 * MM_TO_PT, 2);
    expect(a4Landscape?.autoOrientation).toBe(false);

    const a4Auto = resolvePdfPageSize({ ...DEFAULT_PDF_CHOICE, paper: 'a4', orientation: 'auto' });
    expect(a4Auto?.autoOrientation).toBe(true);

    const shibaSource = new Uint8Array([1, 2, 3]);
    const stdOpts = buildPdfExportOptions(
      { ...DEFAULT_PDF_CHOICE, embedSource: true, bleedMm: 3, cropMarks: true, links: false },
      { title: '测试', shibaSource },
    );
    expect(stdOpts.shibaSource).toBe(shibaSource);
    expect(stdOpts.bleed).toBeCloseTo(3 * MM_TO_PT, 2);
    expect(stdOpts.cropMarks).toBe(true);
    expect(stdOpts.includeLinks).toBe(false);

    const pdfaOpts = buildPdfExportOptions(
      { ...DEFAULT_PDF_CHOICE, standard: 'pdfa-2b', embedSource: true },
      { title: '存档', shibaSource },
    );
    expect(pdfaOpts.standard).toBe('pdfa-2b');
    expect(pdfaOpts.shibaSource).toBeUndefined();
  });
});
