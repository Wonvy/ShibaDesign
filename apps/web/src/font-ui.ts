import { documentFontAsset, type CharacterStyle } from '@shiba/core';
import type { Editor } from '@shiba/editor';
import { isCjkFamily } from '@shiba/io';
import type { FontFamilyInfo, FontOrigin } from '@shiba/renderer';
import { displayFontNames } from './font-names';

/**
 * 字体界面的共享辅助：
 * - 统一识别 PDF/AI 导入的内嵌子集字体（"asset:..."），避免中文界面误把备用的 cjk 槽位当成主字体显示；
 * - 统一生成字重显示名（中文界面同时展示中文粗细与真实英文样式名，如 "细 Light · 300"），让用户一眼认出 Light / Medium / Bold；
 * - 统一构建列表预览 CSS font-family 以及无痕实时预览会话（预览用同一 mergeKey，取消时 abandon 零污染）。
 */

const STANDARD_ENGLISH_WEIGHT: Readonly<Record<number, string>> = {
  100: 'Thin',
  200: 'ExtraLight',
  300: 'Light',
  350: 'SemiLight',
  400: 'Regular',
  500: 'Medium',
  600: 'SemiBold',
  700: 'Bold',
  800: 'ExtraBold',
  900: 'Black',
};

/** 判断是否为 PDF/AI 导入的文档内嵌子集字体（家族名为 "asset:<资源id>"） */
export function isEmbeddedAssetFont(name: string): boolean {
  return documentFontAsset(name) !== null;
}

/** 构造在列表中展示真实字形预览的 CSS font-family */
export function cssPreviewFont(name: string, primary: string, origin: FontOrigin | 'missing'): string | undefined {
  if (origin === 'missing' || isEmbeddedAssetFont(name)) return undefined;
  const cleanName = name.replace(/"/g, '');
  const cleanPrimary = primary.replace(/"/g, '');
  return cleanPrimary && cleanPrimary !== cleanName
    ? `"${cleanName}", "${cleanPrimary}", sans-serif`
    : `"${cleanName}", sans-serif`;
}

export interface ActiveFontSummary {
  /** 实际生效的主字体原始名（若 latin 是 PDF 内嵌子集字体，则主字体就是它而非备用 cjk） */
  primaryRaw: string;
  /** 副字体原始名（复合字体或内嵌子集的备用字体） */
  secondaryRaw: string | null;
  primaryLabel: string;
  secondaryLabel: string | null;
  /** 是否为 PDF/AI 导入的内嵌子集字体（修改文字可能出现新字回退到备用字体导致混体） */
  embedded: boolean;
  /** 是否处于中/西文不同字体的复合状态（不含内嵌子集） */
  composite: boolean;
  /** 当非内嵌且 latin 是中文字体、并与 cjk 不同时为 true（此时 latin 会抢先渲染汉字，导致 cjk 槽位失效） */
  latinOverridesCjk: boolean;
  /** 若中/西文已统一为同一非内嵌字体，返回其规范名；否则 null（避免列表误打勾） */
  unifiedName: string | null;
  missing: boolean;
}

/**
 * 解析当前文本的 fontFamily 展示信息：
 * - 普通单字体（latin === cjk）：显示主名 + 英文原名；
 * - PDF 内嵌子集（latin 是 "asset:..."）：主显示原内嵌字体名，标记 embedded，不误显示备用 cjk；
 * - 复合字体（latin !== cjk）：显示主槽位和副槽位；若 latin 本身是中文字体且与 cjk 不同，给出提醒标记。
 */
export function describeActiveFont(
  editor: Editor,
  fontFamily: CharacterStyle['fontFamily'],
  zhUi: boolean,
  infos: readonly FontFamilyInfo[] = editor.fonts.familyInfos(),
): ActiveFontSummary {
  const resolveDisp = (raw: string) => {
    const canonical = editor.fonts.canonical(raw);
    const info = infos.find((f) => f.name === raw || (canonical !== null && f.name === canonical));
    return displayFontNames(raw, editor.fonts.label(raw), zhUi, info?.aliases);
  };

  const latinEmbedded = isEmbeddedAssetFont(fontFamily.latin);
  const cjkEmbedded = isEmbeddedAssetFont(fontFamily.cjk);
  if (latinEmbedded || cjkEmbedded) {
    const raw = latinEmbedded ? fontFamily.latin : fontFamily.cjk;
    const fallback = latinEmbedded ? fontFamily.cjk : fontFamily.latin;
    const disp = resolveDisp(raw);
    const fbDisp = fallback !== raw ? resolveDisp(fallback) : null;
    return {
      primaryRaw: raw,
      secondaryRaw: fallback !== raw ? fallback : null,
      primaryLabel: disp.primary,
      secondaryLabel: fbDisp?.primary ?? null,
      embedded: true,
      composite: false,
      latinOverridesCjk: false,
      unifiedName: null,
      missing: editor.fonts.isMissing(raw),
    };
  }

  const primarySlot: 'latin' | 'cjk' = zhUi ? 'cjk' : 'latin';
  const secondarySlot: 'latin' | 'cjk' = primarySlot === 'cjk' ? 'latin' : 'cjk';
  const primaryRaw = fontFamily[primarySlot];
  const secondaryRaw = fontFamily[secondarySlot];
  const primaryCanon = editor.fonts.canonical(primaryRaw) ?? primaryRaw;
  const secondaryCanon = editor.fonts.canonical(secondaryRaw) ?? secondaryRaw;
  const unified = primaryCanon === secondaryCanon;
  const primaryDisp = resolveDisp(primaryRaw);
  const secondaryDisp = !unified ? resolveDisp(secondaryRaw) : null;

  // 若 latin 槽位放了中文字体且和 cjk 不同，排版时 latin 排在前面会抢走汉字
  const latinCanon = editor.fonts.canonical(fontFamily.latin) ?? fontFamily.latin;
  const latinOverridesCjk = !unified && isCjkFamily(latinCanon);

  return {
    primaryRaw,
    secondaryRaw: unified ? null : secondaryRaw,
    primaryLabel: primaryDisp.primary,
    secondaryLabel: unified ? (primaryDisp.secondary ?? null) : (secondaryDisp?.primary ?? null),
    embedded: false,
    composite: !unified,
    latinOverridesCjk,
    unifiedName: unified ? primaryCanon : null,
    missing: editor.fonts.isMissing(primaryRaw),
  };
}

export interface WeightOption {
  weight: number;
  /** 下拉框展示名（紧凑不截断，如 "细 Light"、"常规 Regular"、"粗 Bold"；非整百附数字） */
  label: string;
  /** 完整说明（含字重数字，供 tooltip 用，如 "细 Light · 300"） */
  fullLabel: string;
  /** 紧凑短标签（用于字体选项卡里的药丸按钮，如 "细 Light"） */
  shortLabel: string;
  /** 是否为当前字体原生包含的字重 */
  native: boolean;
}

/** 格式化字重展示名：中文界面同时带上英文样式名（如 "细 Light"），非整百字重附数字，避免窄下拉框截断 */
export function formatWeightLabel(
  weight: number,
  styleName: string | undefined,
  t: (key: string) => string,
  zhUi: boolean,
): { label: string; fullLabel: string; shortLabel: string } {
  const stdEn = STANDARD_ENGLISH_WEIGHT[weight];
  const enName = styleName?.trim() || stdEn;
  const isRound = weight % 100 === 0 && weight >= 100 && weight <= 900;
  const zhKey = isRound ? `text.weightName.${weight}` : null;
  const zhName = zhKey ? t(zhKey) : weight === 350 ? t('text.weightName.300') : null;

  if (zhUi) {
    if (zhName && enName) {
      const shortLabel = `${zhName} ${enName}`;
      const fullLabel = `${shortLabel} · ${weight}`;
      return { label: isRound ? shortLabel : fullLabel, fullLabel, shortLabel };
    }
    if (enName) {
      const fullLabel = `${enName} · ${weight}`;
      return { label: isRound ? enName : fullLabel, fullLabel, shortLabel: enName };
    }
    return { label: String(weight), fullLabel: String(weight), shortLabel: String(weight) };
  }
  if (enName) {
    const fullLabel = `${enName} · ${weight}`;
    return { label: isRound ? enName : fullLabel, fullLabel, shortLabel: enName };
  }
  return { label: String(weight), fullLabel: String(weight), shortLabel: String(weight) };
}

/** 汇总当前字体（或中/西文双槽位）的可选字重与可变轴范围，区分原生字重与非原生当前值 */
export function collectWeightOptions(
  editor: Editor,
  fontFamily: CharacterStyle['fontFamily'] | null,
  currentWeight: number | null,
  t: (key: string) => string,
  zhUi: boolean,
): { options: WeightOption[]; weightRange: [number, number] | null; hasNativeCurrent: boolean } {
  const nativeSet = new Set<number>();
  const styles: Record<number, string> = {};
  let weightRange: [number, number] | null = null;

  if (fontFamily) {
    // 优先以主槽位的样式名为准，再合并另一槽位
    const order: readonly ('latin' | 'cjk')[] = zhUi ? ['cjk', 'latin'] : ['latin', 'cjk'];
    for (const s of order) {
      const name = fontFamily[s];
      if (!name || isEmbeddedAssetFont(name)) continue;
      const actual = editor.fonts.isMissing(name) ? editor.fonts.substituteOf(name, s) : name;
      if (!actual) continue;
      for (const w of editor.fonts.weightsOf(actual)) nativeSet.add(w);
      const ws = editor.fonts.weightStylesOf(actual);
      for (const [k, v] of Object.entries(ws)) {
        const num = Number(k);
        if (!styles[num]) styles[num] = v;
      }
      const range = editor.fonts.weightRangeOf(actual);
      if (range) {
        weightRange = weightRange
          ? [Math.min(weightRange[0], range[0]), Math.max(weightRange[1], range[1])]
          : [range[0], range[1]];
      }
    }
  }

  const all = new Set<number>(nativeSet);
  // 至少保证有常规(400)和粗体(700)可选（无原生 700 时 Skia 支持模拟加粗）
  all.add(400);
  all.add(700);
  const isNative = (w: number): boolean =>
    nativeSet.has(w) || (weightRange !== null && w >= weightRange[0] && w <= weightRange[1]);

  if (currentWeight !== null) all.add(currentWeight);

  const options = [...all]
    .sort((a, b) => a - b)
    .map((weight): WeightOption => {
      const native = nativeSet.size === 0 ? true : isNative(weight);
      const base = formatWeightLabel(weight, styles[weight], t, zhUi);
      const suffix = !native && weight !== 400 && weight !== 700 ? ` (${t('fonts.approxWeight')})` : '';
      return {
        weight,
        label: `${base.label}${suffix}`,
        fullLabel: `${base.fullLabel}${suffix}`,
        shortLabel: base.shortLabel,
        native,
      };
    });

  const hasNativeCurrent = currentWeight === null || nativeSet.size === 0 || isNative(currentWeight);
  return { options, weightRange, hasNativeCurrent };
}

let previewSeq = 0;

/**
 * 字体实时预览控制器：
 * - 在列表里用方向键或悬停浏览字体时，通过同一个 mergeKey 应用预览样式；
 * - 确认选字时先无痕撤回预览，再正常执行一次 text.style（留下干净的 1 步撤销）；
 * - 按 Esc 或点击外部取消时调用 abandon(mergeKey)，彻底还原且不污染撤销/重做栈。
 */
export interface FontPreviewSession {
  preview(patch: Partial<CharacterStyle>): void;
  commit(patch: Partial<CharacterStyle>, refocus?: boolean): void;
  cancel(): void;
}

export function createFontPreviewSession(editor: Editor): FontPreviewSession {
  const mergeKey = `font-preview:${++previewSeq}`;
  let previewed = false;

  const canPreview = (): boolean => {
    const editing = editor.getState().textEditing;
    if (editing) {
      const node = editor.store.get(editing.nodeId);
      // 编辑态光标未选中字且非空文本时，text.style 只改 typing 状态不走 store，跳过预览免得残留 typing
      if (node?.type === 'text' && editing.start === editing.end && node.text.length > 0) return false;
      return true;
    }
    return editor.selectedNodes().some((n) => n.type === 'text');
  };

  return {
    preview(patch) {
      if (!canPreview()) return;
      editor.commands.run('text.style', { patch, mergeKey, refocus: false });
      previewed = true;
    },
    commit(patch, refocus = true) {
      if (previewed) {
        editor.store.abandon(mergeKey);
        previewed = false;
      }
      editor.commands.run('text.style', { patch, refocus });
    },
    cancel() {
      if (!previewed) return;
      editor.store.abandon(mergeKey);
      previewed = false;
    },
  };
}
