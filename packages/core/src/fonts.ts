import type { CharacterStyle, NodePatch, PageNode, SceneNode, TextStyle } from './model';
import type { DocStore } from './store';

/**
 * 文档里带的字体：用户加进文档的字体文件（本机没装、随应用也没带的字体，比如打开的 PPTX 用的标题字体）。
 * 字体文件存在资源库里，跟着 .shiba 文件走，换一台电脑打开也是这个字体，导出 PDF、SVG 时照常嵌进去。
 *
 * 文字照旧按家族名引用字体（文本样式的 fontFamily），所以加进来以后，文档里写着这个名字的文字自动换成它；
 * 去掉以后又换回替代字体显示。一个家族可以有好几个文件（常规、粗体、斜体），每个文件一项。
 */
export interface DocumentFont {
  /** 家族名（字体文件里写的，已经并进了"Condensed"这类变体），文字里按它引用 */
  family: string;
  /** 资源库里的字体文件（TrueType / OpenType，字体集合已经拆成单个字体） */
  assetId: string;
  weight: number;
  italic: boolean;
  /** 字体文件里家族名的别的写法（中文名），文档里写的是它们时也认这个字体。省略表示没有 */
  aliases?: readonly string[];
  /**
   * 可变字体的粗细轴范围：这个文件能排这个范围里的任何字重（排版时设粗细轴，导出时实例化）。
   * 省略表示是普通字体，只有 weight 这一个字重
   */
  weightRange?: readonly [number, number];
}

/** 一份文档最多带多少个字体文件 */
export const MAX_DOCUMENT_FONTS = 256;
/** 字体名最长多少个字 */
export const MAX_FONT_NAME = 128;
/** 一个家族名最多带几个别名 */
export const MAX_FONT_ALIASES = 16;
/** 一个字体文件最大多少字节（中文字体十几兆，留足余量） */
export const MAX_FONT_BYTES = 64 * 1024 * 1024;

const isName = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= MAX_FONT_NAME;

function isWeightRange(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    value.every((v) => typeof v === 'number' && Number.isFinite(v) && v >= 1 && v <= 1000) &&
    (value[0] as number) <= (value[1] as number)
  );
}

/** 校验 PageNode.fonts（打开的文件按不可信输入处理） */
export function isDocumentFontList(value: unknown): boolean {
  if (!Array.isArray(value) || value.length > MAX_DOCUMENT_FONTS) return false;
  return value.every((font: unknown) => {
    if (typeof font !== 'object' || font === null) return false;
    const f = font as Record<string, unknown>;
    return (
      isName(f.family) &&
      typeof f.assetId === 'string' &&
      f.assetId.length > 0 &&
      f.assetId.length <= 64 &&
      typeof f.weight === 'number' &&
      Number.isFinite(f.weight) &&
      f.weight >= 1 &&
      f.weight <= 1000 &&
      typeof f.italic === 'boolean' &&
      (f.aliases === undefined ||
        (Array.isArray(f.aliases) && f.aliases.length <= MAX_FONT_ALIASES && f.aliases.every(isName))) &&
      (f.weightRange === undefined || isWeightRange(f.weightRange))
    );
  });
}

/** 一个字体在文档里的哪些地方用到了：多少个文本（含只有一部分字用了它的），多少个文字样式 */
export interface FontUsage {
  family: string;
  texts: number;
  styles: number;
  /** 用作西文字体、中文字体 */
  slots: Set<'latin' | 'cjk'>;
}

/**
 * 文档里用到的字体（文本的整段样式、按字设的样式、文字样式），按第一次出现的先后。
 * 字体菜单、"文档里的字体"对话框、打开文件后查缺了哪些字体都用它
 */
export function fontsInUse(store: DocStore): FontUsage[] {
  const out = new Map<string, FontUsage>();
  const use = (family: TextStyle['fontFamily'] | undefined, kind: 'texts' | 'styles', seen: Set<string>): void => {
    if (!family) return;
    for (const slot of ['latin', 'cjk'] as const) {
      const name = family[slot];
      if (!name) continue;
      let usage = out.get(name);
      if (!usage) out.set(name, (usage = { family: name, texts: 0, styles: 0, slots: new Set() }));
      usage.slots.add(slot);
      if (!seen.has(name)) {
        seen.add(name);
        usage[kind] += 1;
      }
    }
  };
  for (const node of store.all()) {
    if (node.type === 'text') {
      const seen = new Set<string>();
      use(node.style.fontFamily, 'texts', seen);
      for (const span of node.spans ?? []) use(span.style.fontFamily, 'texts', seen);
    } else if (node.type === 'page') {
      for (const def of node.textStyles ?? []) use(def.style.fontFamily, 'styles', new Set());
    }
  }
  return [...out.values()];
}

function replaceIn<T extends Partial<Pick<CharacterStyle, 'fontFamily'>>>(
  style: T,
  from: string,
  to: string,
): T | null {
  if (!style.fontFamily) return null;
  const { latin, cjk } = style.fontFamily;
  if (latin !== from && cjk !== from) return null;
  return { ...style, fontFamily: { latin: latin === from ? to : latin, cjk: cjk === from ? to : cjk } };
}

/**
 * 把文档里用到的某个字体整个换成另一个（缺的字体换成手里有的）：文本的整段样式、按字设的样式、文字样式。
 * 一步撤销。返回改了几个文本
 */
export function replaceFontFamily(store: DocStore, from: string, to: string): number {
  if (from === to) return 0;
  let texts = 0;
  const patches: { id: string; patch: Partial<SceneNode> }[] = [];
  for (const node of store.all()) {
    if (node.type === 'text') {
      const style = replaceIn(node.style, from, to);
      let changed = style !== null;
      const spans = node.spans?.map((span) => {
        const next = replaceIn(span.style, from, to);
        if (!next) return span;
        changed = true;
        return { ...span, style: next };
      });
      if (!changed) continue;
      texts += 1;
      patches.push({ id: node.id, patch: { ...(style ? { style } : {}), ...(spans ? { spans } : {}) } });
    } else if (node.type === 'page' && node.textStyles) {
      let changed = false;
      const textStyles = node.textStyles.map((def) => {
        const style = replaceIn(def.style, from, to);
        if (!style) return def;
        changed = true;
        return { ...def, style };
      });
      if (changed) patches.push({ id: node.id, patch: { textStyles } satisfies Partial<PageNode> });
    }
  }
  if (patches.length > 0) {
    store.transact('replace font', (tx) => {
      for (const { id, patch } of patches) tx.update(id, patch as NodePatch);
    });
  }
  return texts;
}
