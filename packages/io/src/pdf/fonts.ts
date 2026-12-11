import type { PdfTextFont } from './ir';

/**
 * 字体匹配：PDF 里用的字体我们通常没有，按字体名猜它属于哪一类、多粗，
 * 换成我们手里同一类的字体。宿主可以给每一类指定一组西文和中文字体；
 * 西文最好用和常见字体等宽的替代品（比如和 Arial 等宽的 Arimo），这样换过去之后每行的长度不变，折行也不变。
 */

export type FontCategory = 'sans' | 'serif' | 'mono';

export interface FontPair {
  latin: string;
  cjk: string;
}

export type FontChoices = Record<FontCategory, FontPair>;

/**
 * 打开文件时原文件里写的字体名，宿主（网页）看看手里有没有：本机装了、随应用带了、文档里带了。
 * 有就返回它在我们这边的家族名（大小写、写法以我们这边为准），原样用这个字体；没有时 null
 */
export type FontLookup = (name: string) => string | null;

/** 字体名看起来是中文、日文、韩文字体（放进文本样式的中文字体那一格） */
export function isCjkFamily(name: string): boolean {
  return /\b(sc|tc|jp|kr|hk|cjk|gb)\b|han|hei|song|kai|ming|gothic|mincho|yahei|pingfang|simsun|fangsong|dengxian|hiragino|[　-鿿가-힯]/i.test(
    name,
  );
}

/** 去掉子集前缀（"ABCDEF+"），转成小写，去掉分隔符 */
function normalize(name: string): string {
  return name
    .replace(/^[A-Z]{6}\+/, '')
    .toLowerCase()
    .replace(/[\s_\-,.]+/g, '');
}

// TeX 文档常用的 Computer Modern、Latin Modern 等字体名比较隐晦，单独列出来
const MONO = /mono|courier|consol|menlo|monaco|code|fixed|typewriter|^cmtt|^sftt|lmmono/;
/** 名字里明确说了是无衬线的 */
const SANS =
  /sans|gothic|hei|yahei|pingfang|arial|helvetica|verdana|tahoma|segoe|roboto|inter|grotesk|futura|avenir|gill|myriad|frutiger|univers|dengxian|calibri|lato|opensans|sfpro|^cmss|^sfss|lmsans|nimbussan|fzht|fzlth|fzltxh|fzltzh|lanting|hyqh|hyqihei|misans|puhuiti|harmonyos|黑|兰亭|旗黑|雅黑/;
const SERIF =
  /serif|times|roman|georgia|garamond|baskerville|cambria|palatino|minion|caslon|bodoni|didot|antiqua|century|song|ming|mincho|fangsong|kai|simsun|fzss|fzbs|fzxbs|fzfs|fzkt|^cm[a-z]*\d|^sf[a-z]{2}\d|lmroman|nimbusrom|utopia|charter|stix|libertine|宋|楷|明朝|仿宋/;

/** 只看字体名猜类别（打开 PPTX、SVG 时只有名字），同 fontCategory */
export function familyCategory(name: string): FontCategory {
  return fontCategory({ name, serif: false, monospace: false } as PdfTextFont);
}

export function fontCategory(font: PdfTextFont): FontCategory {
  const name = normalize(font.name);
  if (MONO.test(name)) return 'mono';
  if (SANS.test(name)) return 'sans';
  if (SERIF.test(name)) return 'serif';
  // 名字看不出来时，用解析库从字体描述里读到的标志
  if (font.monospace && !font.serif) return 'mono';
  if (font.serif) return 'serif';
  return 'sans';
}

/** 名字里的字重词 → 粗细；没有字重词时 null */
function weightWord(text: string): number | null {
  const name = normalize(text);
  if (/hairline|thin/.test(name)) return 100;
  if (/extralight|ultralight/.test(name)) return 200;
  if (/semilight|light/.test(name)) return 300;
  if (/extrabold|ultrabold/.test(name)) return 800;
  if (/black|heavy/.test(name)) return 900;
  if (/semibold|demibold|demi/.test(name)) return 600;
  if (/bold|粗/.test(name)) return 700;
  if (/medium/.test(name)) return 500;
  if (/regular|book|roman|normal/.test(name)) return 400;
  return null;
}

/**
 * 按字体名里的字重词猜粗细，100 到 900。先看连字符（或逗号）后面的样式部分（"NotoSansSCThin-Bold" 是粗体，
 * 家族名里的 Thin 不算），没有再看整个名字
 */
export function fontWeight(font: PdfTextFont): number {
  const raw = font.name.replace(/^[A-Z]{6}\+/, '');
  // 日文字体常用 W3、W6 这样的写法
  const numbered = /(?:^|[-_ ,])W([1-9])(?:$|[-_ ,])/i.exec(raw);
  if (numbered) return Number(numbered[1]) * 100;
  const style = /[-,]([^-,]+)$/.exec(raw)?.[1];
  const fromStyle = style ? weightWord(style) : null;
  if (fromStyle !== null) return fromStyle;
  const whole = weightWord(raw);
  return whole !== null && whole !== 400 ? whole : font.bold ? 700 : 400;
}

/**
 * 是不是斜体：先看字体名（Times-Italic、Helvetica-Oblique、Arial-ItalicMT、MinionPro-It、
 * TeX 的 cmti 斜体和 cmsl 倾斜体），再看解析库读到的标志。解析库常常不给这个标志，所以名字更可靠
 */
export function fontItalic(font: PdfTextFont): boolean {
  const raw = font.name.replace(/^[A-Z]{6}\+/, '');
  if (/italic|oblique|斜/i.test(raw)) return true;
  if (/[-_ ,](?:bold|semibold|light|medium|black)?it$/i.test(raw)) return true;
  if (/^(?:cmti|cmsl|cmbxti|cmbxsl|sfti|sfsl|lmroman\d*-italic)/i.test(raw)) return true;
  return font.italic;
}

/**
 * PDF 里的标准字体名（Helvetica、Times、Courier、Arial、Times New Roman、Courier New、Symbol、ZapfDingbats 和它们的
 * 粗斜体写法，和 pdf.js 的标准字体表一致）。这些字体 PDF 里常常不嵌入，pdf.js 会给一个它自带的替代字体文件
 */
const STANDARD_FONT =
  /^(Times(-Roman|-Bold|-Italic|-BoldItalic|NewRoman(PS)?(MT)?([-,]?(Bold|Italic|BoldItalic)(MT)?)?)?|Helvetica(LTStd)?([-,]?(Bold|Oblique|BoldOblique|Italic|BoldItalic))?|Courier(NewPS|New)?(MT)?([-,]?(Bold|Oblique|BoldOblique|Italic|BoldItalic)(MT)?)?|Symbol([-,]?(Bold|Italic|BoldItalic))?|ZapfDingbats|Arial(MT|Narrow|Black|UnicodeMS|-Black)?([-,]?(Bold|Italic|BoldItalic)(MT)?)*)$/i;

/**
 * 这个字体是不是真的嵌在 PDF 里：名字带子集前缀（"ABCDEF+"）的一定是；没有前缀的，名字不是标准字体名就算是
 * （有的软件把整个字体原样嵌进去，不加前缀）。标准字体名又没有前缀的多半没嵌入，pdf.js 给的是它自带的替代文件，
 * 不是原来的字体（真的整个嵌了 Helvetica 的少见，当成没嵌入只是改字时换成替代字体）
 */
export function reallyEmbedded(name: string): boolean {
  if (/^[A-Z]{6}\+/.test(name)) return true;
  const plain = name.replace(/[\s_]/g, '');
  return plain.length > 0 && !STANDARD_FONT.test(plain);
}
