import { describe, expect, it } from 'vitest';
import { FontFormatError, buildSfnt, parseSfnt, subsetTrueType } from '../src/font/sfnt';
import {
  instanceCoordinates,
  instanceVariableFont,
  variationInfo,
  weightRange,
  withWeightClass,
} from '../src/font/variation';
import { compatible, glyphPoints, interStatic, variableInter } from './variable-fixture';

const regular = parseSfnt(interStatic(400));
const bold = parseSfnt(interStatic(700));

/** 结构一样的字形（可变字体里写了变化量的那些） */
const varied = Array.from({ length: regular.numGlyphs }, (_, g) => g).filter((g) =>
  compatible(glyphPoints(regular, g), glyphPoints(bold, g)),
);

function sameAs(font: ReturnType<typeof parseSfnt>, target: ReturnType<typeof parseSfnt>): void {
  for (const g of varied) {
    const a = glyphPoints(font, g);
    const b = glyphPoints(target, g);
    expect([g, a.xs, a.ys], `glyph ${g}`).toEqual([g, b.xs, b.ys]);
    expect(font.advance(g), `advance ${g}`).toBe(target.advance(g));
  }
}

describe('可变字体', () => {
  it('读出轴和命名的样子；粗细轴的范围；普通字体是 null', () => {
    const font = variableInter();
    expect(variationInfo(font)).toEqual({
      axes: [{ tag: 'wght', min: 400, default: 400, max: 700 }],
      instances: [
        { subfamilyNameId: 2, name: 'Regular', postscriptName: 'Inter-Regular', coordinates: [400] },
        { subfamilyNameId: 257, name: 'Bold', postscriptName: 'Inter-Bold', coordinates: [700] },
      ],
    });
    expect(weightRange(font)).toEqual([400, 700]);
    // 系统把命名的样子分开列（同一个文件）：按 PostScript 名、样式名对上它的轴值
    expect(instanceCoordinates(font, { postscriptName: 'Inter-Bold' })).toEqual({ wght: 700 });
    expect(instanceCoordinates(font, { style: 'bold' })).toEqual({ wght: 700 });
    expect(instanceCoordinates(font, { postscriptName: 'Inter-Black', style: 'Black' })).toBeNull();
    expect(variationInfo(interStatic(400))).toBeNull();
    expect(weightRange(interStatic(700))).toBeNull();
  });

  it('实例化到 700：和粗体文件逐点一样、字宽一样（字宽按幻影点）；变化用的表去掉了，字重写成 700', () => {
    expect(varied.length).toBeGreaterThan(450);
    const instance = parseSfnt(instanceVariableFont(variableInter(), { wght: 700 }));
    sameAs(instance, bold);
    expect(instance.tables.has('fvar')).toBe(false);
    expect(instance.tables.has('gvar')).toBe(false);
    expect(instance.weight).toBe(700);
    // PostScript 名换成这个样子的：正好是命名实例的用它的名字，别的按粗细起名
    expect(instance.postscriptName).toBe('Inter-Bold');
    expect(parseSfnt(instanceVariableFont(variableInter(), { wght: 650 })).postscriptName).toBe('Inter-W650');
    expect(parseSfnt(instanceVariableFont(variableInter(), { wght: 500 })).postscriptName).toBe('Inter-Medium');
    // 子集照常能做
    expect(() => subsetTrueType(instance, [36, 37, 38])).not.toThrow();
  });

  it('字宽写在 HVAR 里、点号列出来几个字形共用：照样和粗体一样', () => {
    sameAs(parseSfnt(instanceVariableFont(variableInter({ hvar: true }), { wght: 700 })), bold);
    sameAs(parseSfnt(instanceVariableFont(variableInter({ sharedPoints: true }), { wght: 700 })), bold);
  });

  it('400（默认）和常规一样；550 正好一半（取整差不到 1）；超出范围的取边上', () => {
    const font = variableInter();
    sameAs(parseSfnt(instanceVariableFont(font, { wght: 400 })), regular);
    sameAs(parseSfnt(instanceVariableFont(font, { wght: 900 })), bold);
    const half = parseSfnt(instanceVariableFont(font, { wght: 550 }));
    for (const g of varied.slice(0, 80)) {
      const a = glyphPoints(regular, g);
      const b = glyphPoints(bold, g);
      const h = glyphPoints(half, g);
      h.xs.forEach((x, i) => expect(Math.abs(x - (a.xs[i]! + b.xs[i]!) / 2)).toBeLessThanOrEqual(0.5));
      expect(Math.abs(half.advance(g) - (regular.advance(g) + bold.advance(g)) / 2)).toBeLessThanOrEqual(0.5);
    }
  });

  it('改文件里写的字重：排版引擎按它认样子', () => {
    expect(parseSfnt(withWeightClass(variableInter(), 600)).weight).toBe(600);
  });

  it('CFF2 的可变字体实例化不了：抛 FontFormatError', () => {
    const font = parseSfnt(variableInter());
    const tables = [...font.tables]
      .filter(([tag]) => tag !== 'glyf' && tag !== 'loca')
      .map(([tag, t]) => ({ tag, data: font.bytes.slice(t.offset, t.offset + t.length) }));
    const cff2 = buildSfnt(0x4f54544f, [...tables, { tag: 'CFF2', data: new Uint8Array(16) }]);
    expect(() => instanceVariableFont(cff2, { wght: 700 })).toThrow(FontFormatError);
  });
});
