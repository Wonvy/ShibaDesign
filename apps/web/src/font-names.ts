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
  '思源黑体 CN': ['Source Han Sans CN', 'Source Han Sans SC', 'Noto Sans SC'],
  'Source Han Sans': ['Source Han Sans SC', 'Noto Sans SC'],
  'Source Han Sans SC': ['Noto Sans SC'],
  'Source Han Sans CN': ['Source Han Sans SC', 'Noto Sans SC'],
  'Noto Sans CJK SC': ['Noto Sans SC'],
  'Noto Sans S Chinese': ['Noto Sans SC'],
  思源宋体: ['Source Han Serif SC', 'Noto Serif SC'],
  '思源宋体 CN': ['Source Han Serif CN', 'Source Han Serif SC', 'Noto Serif SC'],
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
  // 现代常见中文字体（本机或导入时常用中英文写法互查）
  阿里巴巴普惠体: ['Alibaba PuHuiTi', 'Alibaba PuHuiTi 2.0', 'Alibaba PuHuiTi 3.0'],
  'Alibaba PuHuiTi': ['阿里巴巴普惠体'],
  鸿蒙黑体: ['HarmonyOS Sans SC', 'HarmonyOS Sans'],
  小米兰亭: ['MiSans', 'MiLanProVF'],
  霞鹜文楷: ['LXGW WenKai', 'LXGW WenKai Screen'],
  得意黑: ['Smiley Sans'],
  站酷快乐体: ['ZCOOL KuaiLe'],
  站酷文艺体: ['ZCOOL XiaoWei'],
  更纱黑体: ['Sarasa Gothic SC', 'Sarasa UI SC'],
  文泉驿微米黑: ['WenQuanYi Micro Hei'],
  方正黑体: ['FZHei-B01', 'FZHei-B01S'],
  方正书宋: ['FZShuSong-Z01', 'FZShuSong-Z01S'],
  方正楷体: ['FZKai-Z03', 'FZKai-Z03S'],
  方正仿宋: ['FZFangSong-Z02', 'FZFangSong-Z02S'],
  汉仪旗黑: ['HYQiHei'],
  思源柔黑: ['GenJyuuGothic'],
};

const HAN_CHAR = /[\u3400-\u9fff]/;

const reverseAliases = new Map<string, string[]>();
for (const [alias, targets] of Object.entries(FONT_ALIASES)) {
  for (const target of targets) {
    const key = target.toLowerCase();
    let list = reverseAliases.get(key);
    if (!list) {
      list = [];
      reverseAliases.set(key, list);
    }
    if (!list.includes(alias)) list.push(alias);
  }
}

/**
 * 汇总指向同一个家族名的全部别名（来自静态别名表与字体文件自身携带的多语言名字），
 * 去重并排除与家族名本身大小写相同的项。
 */
export function aliasesForFamily(familyName: string, extraAliases?: readonly string[]): string[] {
  const lowerSelf = familyName.toLowerCase();
  const seen = new Set<string>([lowerSelf]);
  const out: string[] = [];
  const push = (item: string): void => {
    const clean = item.trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(clean);
  };
  for (const alias of extraAliases ?? []) push(alias);
  for (const alias of reverseAliases.get(lowerSelf) ?? []) push(alias);
  return out;
}

/**
 * 若家族主名不含汉字（例如 "Noto Sans SC"、"Microsoft YaHei"），返回它的第一个中文别名
 * （如 "思源黑体"、"微软雅黑"），用于中文界面下作为主/副展示名称。
 */
export function preferredChineseAlias(familyName: string, extraAliases?: readonly string[]): string | null {
  if (HAN_CHAR.test(familyName)) return null;
  for (const alias of aliasesForFamily(familyName, extraAliases)) {
    if (HAN_CHAR.test(alias)) return alias;
  }
  return null;
}

/** 按当前界面语言决定主/副显示名称 */
export function displayFontNames(
  name: string,
  label: string,
  zhUi: boolean,
  extraAliases?: readonly string[],
): { primary: string; secondary?: string; aliases: string[] } {
  const aliases = aliasesForFamily(name, extraAliases);
  if (zhUi) {
    const zhAlias = preferredChineseAlias(name, extraAliases);
    if (zhAlias) {
      return {
        primary: zhAlias,
        secondary: label,
        aliases,
      };
    }
  }
  return {
    primary: label,
    aliases,
  };
}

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
    // 末尾带字重/样式词（"Microsoft YaHei Light"、"PingFang SC Medium"）时去掉后再认家族
    const stripWeight = (text: string): string =>
      text
        .replace(
          /[\s_-]+(?:hairline|thin|extralight|ultralight|extra\s+light|ultra\s+light|semilight|demilight|light|book|regular|normal|medium|semibold|demibold|semi\s+bold|demi\s+bold|bold|extrabold|ultrabold|extra\s+bold|ultra\s+bold|heavy|black|italic|oblique|细体?|常规|中等|粗体?|特粗|极细)$/i,
          '',
        )
        .trim();
    for (const candidate of new Set([base, spaced, stripWeight(name), stripWeight(base), stripWeight(spaced)])) {
      if (!candidate) continue;
      const found = fonts.canonical(candidate);
      if (found) return found;
    }
    return null;
  };
}
