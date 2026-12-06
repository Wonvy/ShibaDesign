import {
  ALIGN_REFERENCES,
  ANCHOR_POINTS,
  DEFAULT_PASTE_STYLE_OPTIONS,
  DEFAULT_VIEW_OPTIONS,
  PASTE_STYLE_KEYS,
  RULER_UNITS,
  type AlignReference,
  type AnchorPoint,
  type Editor,
  type PasteStyleOptions,
  type RulerUnit,
  type ViewOptions,
} from '@shiba/editor';

/**
 * 视图选项（标尺、辅助线、吸附……）记在浏览器里，下次打开还是这样。只和这台电脑、这个人有关，不进文档
 */
const KEY = 'shiba.view';

function load(): Partial<ViewOptions> {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return {};
    const data = JSON.parse(raw) as Record<string, unknown>;
    const out: Partial<ViewOptions> = {};
    for (const key of Object.keys(DEFAULT_VIEW_OPTIONS) as (keyof ViewOptions)[]) {
      if (typeof DEFAULT_VIEW_OPTIONS[key] === 'boolean' && typeof data[key] === 'boolean') {
        (out as Record<string, boolean>)[key] = data[key] as boolean;
      }
    }
    if (RULER_UNITS.includes(data.rulerUnit as RulerUnit)) out.rulerUnit = data.rulerUnit as RulerUnit;
    if (ALIGN_REFERENCES.includes(data.alignReference as AlignReference)) {
      out.alignReference = data.alignReference as AlignReference;
    } else if (out.alignToContainer) {
      out.alignReference = 'container';
    }
    if (ANCHOR_POINTS.includes(data.transformOrigin as AnchorPoint)) {
      out.transformOrigin = data.transformOrigin as AnchorPoint;
    }
    if (data.pasteStyle && typeof data.pasteStyle === 'object') {
      const saved = data.pasteStyle as Record<string, unknown>;
      const pasteStyle: PasteStyleOptions = { ...DEFAULT_PASTE_STYLE_OPTIONS };
      for (const k of PASTE_STYLE_KEYS) {
        if (typeof saved[k] === 'boolean') pasteStyle[k] = saved[k];
      }
      out.pasteStyle = pasteStyle;
    }
    return out;
  } catch {
    return {};
  }
}

/** 恢复上次的视图选项，之后每次改了都存下来。返回取消订阅的函数 */
export function persistViewOptions(editor: Editor): () => void {
  editor.setView(load());
  let last = editor.view;
  return editor.subscribe(() => {
    const view = editor.view;
    if (view === last) return;
    last = view;
    try {
      localStorage.setItem(KEY, JSON.stringify(view));
    } catch {
      // 存不了（隐私模式等）就只在这次打开里有效
    }
  });
}
