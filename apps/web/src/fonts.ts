import arimoRanges from '@fontsource/arimo/unicode.json';
import cousineRanges from '@fontsource/cousine/unicode.json';
import interRanges from '@fontsource/inter/unicode.json';
import notoRanges from '@fontsource/noto-sans-sc/unicode.json';
import notoSerifRanges from '@fontsource/noto-serif-sc/unicode.json';
import emojiRanges from '@fontsource/noto-emoji/unicode.json';
import symbolsRanges from '@fontsource/noto-sans-symbols-2/unicode.json';
import tinosRanges from '@fontsource/tinos/unicode.json';
import { documentFontAsset, type AssetStore } from '@shiba/core';
import { familyCategory, isCjkFamily, parseSfnt, type FontCategory, type FontChoices } from '@shiba/io';
import { parseUnicodeRange, type FontFaceSource, type FontManager } from '@shiba/renderer';
import { browserColorEmoji } from './emoji';
import { FONT_ALIASES } from './font-names';

/**
 * 内置字体。字体文件来自 fontsource 的 npm 包，随应用一起发布，不依赖任何外部字体服务。
 * 每个家族按 Unicode 区间切成很多小文件，用到哪些字才下载哪些文件。
 *
 * 新增内置字体：安装对应的 @fontsource 包，仿照下面再登记一个家族。
 */

const WEIGHTS = [400, 700];

// 这里只是拿到每个字体文件的地址，文件本身在用到时才下载。
// 选项必须直接写成对象字面量：Vite 在构建时静态分析这些调用，不认变量
const interFiles = import.meta.glob<string>(
  '../../../node_modules/@fontsource/inter/files/inter-*-{400,700}-{normal,italic}.woff2',
  { query: '?url', import: 'default', eager: true },
);
const notoFiles = import.meta.glob<string>(
  [
    '../../../node_modules/@fontsource/noto-sans-sc/files/noto-sans-sc-*-{400,700}-normal.woff2',
    // 包里还有一个没切片的完整简体中文文件（每个字重 1MB 多），我们用不到，别打进发布包
    '!**/noto-sans-sc-chinese-simplified-*',
  ],
  { query: '?url', import: 'default', eager: true },
);
const notoSerifFiles = import.meta.glob<string>(
  [
    '../../../node_modules/@fontsource/noto-serif-sc/files/noto-serif-sc-*-{400,700}-normal.woff2',
    '!**/noto-serif-sc-chinese-simplified-*',
  ],
  { query: '?url', import: 'default', eager: true },
);
const arimoFiles = import.meta.glob<string>(
  '../../../node_modules/@fontsource/arimo/files/arimo-*-{400,700}-{normal,italic}.woff2',
  { query: '?url', import: 'default', eager: true },
);
const tinosFiles = import.meta.glob<string>(
  '../../../node_modules/@fontsource/tinos/files/tinos-*-{400,700}-{normal,italic}.woff2',
  { query: '?url', import: 'default', eager: true },
);
const cousineFiles = import.meta.glob<string>(
  '../../../node_modules/@fontsource/cousine/files/cousine-*-{400,700}-{normal,italic}.woff2',
  { query: '?url', import: 'default', eager: true },
);

// 后备字体：符号（箭头、几何形状、打勾、星号这类）和表情。表情用单色的 Noto Emoji：彩色的 Noto Color Emoji
// 是 COLRv1 格式，我们用的 CanvasKit 画不出颜色（实测只画出黑色的底形），单色的跟着文字颜色走，导出时也能照常嵌入
const symbolsFiles = import.meta.glob<string>(
  '../../../node_modules/@fontsource/noto-sans-symbols-2/files/noto-sans-symbols-2-*-400-normal.woff2',
  { query: '?url', import: 'default', eager: true },
);
const emojiFiles = import.meta.glob<string>(
  '../../../node_modules/@fontsource/noto-emoji/files/noto-emoji-*-{400,700}-normal.woff2',
  { query: '?url', import: 'default', eager: true },
);

async function fetchBytes(url: string): Promise<ArrayBuffer> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.arrayBuffer();
}

function buildFaces(prefix: string, ranges: Record<string, string>, files: Record<string, string>): FontFaceSource[] {
  const urls = new Map(Object.entries(files).map(([path, url]) => [path.slice(path.lastIndexOf('/') + 1), url]));
  const faces: FontFaceSource[] = [];
  for (const [key, range] of Object.entries(ranges)) {
    // fontsource 用 "[119]" 这样的键表示编号分片，文件名里是不带括号的 119
    const chunk = key.replace(/[[\]]/g, '');
    for (const weight of WEIGHTS) {
      for (const italic of [false, true]) {
        const file = `${prefix}-${chunk}-${weight}-${italic ? 'italic' : 'normal'}`;
        const url = urls.get(`${file}.woff2`);
        // 中文字体没有斜体文件，设成斜体时按正体显示
        if (!url) continue;
        faces.push({
          chunk,
          weight,
          italic,
          ranges: parseUnicodeRange(range),
          // 导出 PDF、SVG 时嵌入的也是这个 WOFF2，导出时解开（见 renderer 的 text/embed.ts）。
          // 以前另外带一份 WOFF 给导出用，十几兆，现在不带了
          load: () => fetchBytes(url),
        });
      }
    }
  }
  return faces;
}

export const DEFAULT_FONTS = { latin: 'Inter', cjk: 'Noto Sans SC' };

/**
 * 打开 PDF 时，原文件的字体按类别换成这些。西文用和最常见的字体等宽的替代品：
 * Arimo 和 Arial / Helvetica 等宽，Tinos 和 Times 等宽，Cousine 和 Courier 等宽。
 * 字宽一样，换过去之后每行的长度不变，改字时折行也和原来一致。
 */
export const PDF_FONTS: FontChoices = {
  sans: { latin: 'Arimo', cjk: 'Noto Sans SC' },
  serif: { latin: 'Tinos', cjk: 'Noto Serif SC' },
  mono: { latin: 'Cousine', cjk: 'Noto Sans SC' },
};

/**
 * 打开 PDF 时猜"原文件没写是什么字"的字形用的参考字体（见 io 的 glyph-guess.ts）：这一类的中文字体和西文字体，
 * 各取拉丁字母那一个分片（几十 KB）。中文字体排在前面：中文 PDF 里漏了 ToUnicode 的多半是思源黑体、思源宋体，
 * 和 Noto Sans SC、Noto Serif SC 是同一套字形
 */
export function referenceFontUrls(category: FontCategory, bold: boolean): string[] {
  const weight = bold ? 700 : 400;
  const pick = (files: Record<string, string>, name: string): string | undefined =>
    Object.entries(files).find(([path]) => path.endsWith(`/${name}`))?.[1];
  const urls =
    category === 'serif'
      ? [
          pick(notoSerifFiles, `noto-serif-sc-latin-${weight}-normal.woff2`),
          pick(tinosFiles, `tinos-latin-${weight}-normal.woff2`),
        ]
      : category === 'mono'
        ? [pick(cousineFiles, `cousine-latin-${weight}-normal.woff2`)]
        : [
            pick(notoFiles, `noto-sans-sc-latin-${weight}-normal.woff2`),
            pick(arimoFiles, `arimo-latin-${weight}-normal.woff2`),
          ];
  return urls.filter((url): url is string => url !== undefined);
}

/** 随应用带的字体家族：打开 SVG 时写的正好是其中之一（比如自己导出的 Inter）就直接用，不换成替代字体 */
export const BUNDLED_FAMILIES = ['Inter', 'Noto Sans SC', 'Noto Serif SC', 'Arimo', 'Tinos', 'Cousine'];

export function registerFonts(fonts: FontManager): void {
  fonts.addFamily({ name: 'Inter', faces: buildFaces('inter', interRanges, interFiles) });
  fonts.addFamily({ name: 'Noto Sans SC', faces: buildFaces('noto-sans-sc', notoRanges, notoFiles) });
  fonts.addFamily({ name: 'Noto Serif SC', faces: buildFaces('noto-serif-sc', notoSerifRanges, notoSerifFiles) });
  fonts.addFamily({ name: 'Arimo', faces: buildFaces('arimo', arimoRanges, arimoFiles) });
  fonts.addFamily({ name: 'Tinos', faces: buildFaces('tinos', tinosRanges, tinosFiles) });
  fonts.addFamily({ name: 'Cousine', faces: buildFaces('cousine', cousineRanges, cousineFiles) });
  fonts.addFamily({
    name: 'Noto Sans Symbols 2',
    faces: buildFaces('noto-sans-symbols-2', symbolsRanges, symbolsFiles),
  });
  fonts.addFamily({ name: 'Noto Emoji', faces: buildFaces('noto-emoji', emojiRanges, emojiFiles) });
  fonts.setFallbacks(FALLBACK_FONTS);
  // 文档里写的字体名的别的写法（"微软雅黑"、"Source Han Sans SC"），见 font-names.ts
  fonts.setAliases(FONT_ALIASES);
  // 文档里写的字体我们没有（别人电脑上的字体、打开的 PPTX 用的字体）：按无衬线、衬线、等宽换成我们有的显示，
  // 字体名不变，装上了或者加进文档以后自动换回来
  fonts.setSubstitute(substituteFont);
  // 中文那一格选了没有中文字的字体（本机的西文字体）时，中文字最后由思源黑体画，不画成方框
  fonts.setLastResort([DEFAULT_FONTS.cjk]);
  // 表情画成彩色的（用浏览器自带的彩色表情字体画的位图，见 emoji.ts）；排版还是按单色的 Noto Emoji
  const emoji = browserColorEmoji();
  if (emoji) fonts.setColorEmoji(emoji);
}

/**
 * 文档里自带的字体（打开 PDF 时带来的内嵌字体，家族名是 "asset:资源 id"，见 core 的 documentFontAsset）：
 * 排版用到时从资源库里取字体文件。字重、斜体、显示的名字从字体文件里读（PDF 里的粗体字体按它本来的粗细登记，
 * 不会再被模拟加粗一遍）；去掉子集前缀"ABCDEF+"
 */
export function registerDocumentFonts(fonts: FontManager, assets: AssetStore): void {
  fonts.setResolver((name) => {
    const id = documentFontAsset(name);
    const bytes = id ? assets.get(id) : undefined;
    if (!bytes) return null;
    let weight = 400;
    let italic = false;
    let label = name;
    try {
      const font = parseSfnt(bytes);
      weight = font.weight;
      italic = font.italicAngle !== 0;
      // 读出来的名字去掉了"+"：开头 6 个大写字母后面紧跟一个正常的名字（大写加小写）时是子集前缀
      label = font.postscriptName.replace(/^[A-Z]{6}\+?(?=[A-Z][a-z])/, '') || name;
    } catch {
      return null;
    }
    return {
      name,
      label,
      faces: [{ chunk: 'all', weight, italic, load: async () => bytes.slice().buffer as ArrayBuffer }],
    };
  });
}

/**
 * 缺的字体换成哪个显示：按名字猜无衬线、衬线还是等宽，西文那一格用和常见字体等宽的替代字体（同打开 PDF），
 * 中文那一格、名字看起来是中文字体的用思源黑体或思源宋体
 */
export function substituteFont(name: string, slot: 'latin' | 'cjk'): string {
  const pair = PDF_FONTS[familyCategory(name)];
  return slot === 'cjk' || isCjkFamily(name) ? pair.cjk : pair.latin;
}

/** 后备字体的家族名，见 FontManager.setFallbacks */
export const FALLBACK_FONTS = ['Noto Sans Symbols 2', 'Noto Emoji'];
