import type { FontLookup } from '@shiba/io';

/**
 * 字体名的别的写法。系统给的本机字体只有英文的家族名（"Microsoft YaHei"），中文的文件里常写中文名（"微软雅黑"）；
 * 随应用带的思源黑体在我们这里叫 Noto Sans SC，别人的文件里可能写 "Source Han Sans SC" 或者"思源黑体"。
 * 这张表让这些写法都认到同一个字体上（FontManager.setAliases），按先后试，第一个我们有的就用它。
 *
 * 字体文件自己带的本地化名字（用户加进文档的字体）不用写在这里，读文件时已经拿到了。
 */
export const FONT_ALIASES: Readonly<Record<string, readonly string[]>> = {
  // 简体中文：Windows
  微软雅黑: ['Microsoft YaHei'],
  'Microsoft YaHei UI': ['Microsoft YaHei'],
  宋体: ['SimSun', 'Songti SC', 'STSong'],
  新宋体: ['NSimSun', 'SimSun'],
  黑体: ['SimHei', 'Heiti SC', 'STHeiti'],
  楷体: ['KaiTi', 'Kaiti SC', 'STKaiti'],
  楷体_GB2312: ['KaiTi_GB2312', 'KaiTi', 'Kaiti SC'],
  仿宋: ['FangSong', 'STFangsong'],
  仿宋_GB2312: ['FangSong_GB2312', 'FangSong', 'STFangsong'],
  等线: ['DengXian'],
  '等线 Light': ['DengXian Light', 'DengXian'],
  幼圆: ['YouYuan'],
  隶书: ['LiSu'],
  // 简体中文：Mac
  苹方: ['PingFang SC'],
  '苹方-简': ['PingFang SC'],
  '苹方-繁': ['PingFang TC'],
  '苹方-港': ['PingFang HK'],
  华文黑体: ['STHeiti', 'Heiti SC'],
  华文细黑: ['STXihei', 'STHeiti', 'Heiti SC'],
  华文宋体: ['STSong', 'Songti SC'],
  华文楷体: ['STKaiti', 'Kaiti SC'],
  华文仿宋: ['STFangsong'],
  华文中宋: ['STZhongsong', 'Songti SC'],
  冬青黑体简体中文: ['Hiragino Sans GB'],
  '黑体-简': ['Heiti SC'],
  '宋体-简': ['Songti SC'],
  '楷体-简': ['Kaiti SC'],
  // 繁体中文
  微软正黑体: ['Microsoft JhengHei'],
  微軟正黑體: ['Microsoft JhengHei'],
  新細明體: ['PMingLiU'],
  細明體: ['MingLiU'],
  標楷體: ['DFKai-SB', 'BiauKai'],
  // 思源：随应用带的 Noto Sans SC / Noto Serif SC 就是思源黑体、思源宋体的简体中文版
  思源黑体: ['Source Han Sans SC', 'Noto Sans SC'],
  'Source Han Sans': ['Source Han Sans SC', 'Noto Sans SC'],
  'Source Han Sans SC': ['Noto Sans SC'],
  'Source Han Sans CN': ['Source Han Sans SC', 'Noto Sans SC'],
  'Noto Sans CJK SC': ['Noto Sans SC'],
  'Noto Sans S Chinese': ['Noto Sans SC'],
  思源宋体: ['Source Han Serif SC', 'Noto Serif SC'],
  'Source Han Serif': ['Source Han Serif SC', 'Noto Serif SC'],
  'Source Han Serif SC': ['Noto Serif SC'],
  'Source Han Serif CN': ['Source Han Serif SC', 'Noto Serif SC'],
  'Noto Serif CJK SC': ['Noto Serif SC'],
  // 日文、韩文
  'ＭＳ ゴシック': ['MS Gothic'],
  'ＭＳ Ｐゴシック': ['MS PGothic'],
  'ＭＳ 明朝': ['MS Mincho'],
  'ＭＳ Ｐ明朝': ['MS PMincho'],
  メイリオ: ['Meiryo'],
  游ゴシック: ['Yu Gothic'],
  游明朝: ['Yu Mincho'],
  ヒラギノ角ゴシック: ['Hiragino Sans'],
  'ヒラギノ明朝 ProN': ['Hiragino Mincho ProN'],
  '맑은 고딕': ['Malgun Gothic'],
  굴림: ['Gulim'],
  바탕: ['Batang'],
};

/** 能按名字找字体的东西（FontManager） */
export interface FontNames {
  canonical(name: string): string | null;
}

/**
 * 打开别的文件（PDF、PPTX、SVG）时按字体名找我们有没有：家族名（大小写、别名都算）、本机字体的 PostScript 名，
 * 再试着从 PostScript 名里拆出家族名（"Helvetica-Bold" → Helvetica，"TimesNewRomanPSMT" → Times New Roman，
 * "Arial,Bold" → Arial）。有就返回我们这边的家族名
 */
export function fontLookup(fonts: FontNames, postscript: (name: string) => string | null = () => null): FontLookup {
  return (raw) => {
    const name = raw.trim();
    if (!name || name.startsWith('.')) return null;
    const direct = fonts.canonical(name) ?? postscript(name);
    if (direct) return direct;
    const base = name.split(/[-,]/)[0]!.replace(/(PS)?MT$|PS$/, '');
    if (!base) return null;
    // 驼峰拆开："TimesNewRoman" → "Times New Roman"
    const spaced = base.replace(/([a-z])([A-Z])/g, '$1 $2');
    for (const candidate of new Set([base, spaced])) {
      const found = fonts.canonical(candidate);
      if (found) return found;
    }
    return null;
  };
}
