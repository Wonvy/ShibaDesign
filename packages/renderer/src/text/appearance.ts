import type { CanvasKit, Path, TextBlob, Typeface } from 'canvaskit-wasm';
import {
  GLYPH_PATH_ARITY,
  decodeGlyphLibrary,
  type AssetStore,
  type Color,
  type GlyphLibrary,
  type DocStore,
  type NodeId,
  type TextAppearance,
  type TextNode,
} from '@shiba/core';

/**
 * 文字保真外观的绘制：把字形库里的字形轮廓按记录的位置拼成一条路径。
 * 拼好的路径按节点缓存；字形库解开后也缓存，同一个字体的所有文字共用。
 */

/** 我们的路径命令码 → Skia 的路径动词：移动 0、直线 1、二次曲线 2、三次曲线 4、闭合 5 */
const SK_VERB = [0, 1, 4, 2, 5];
/** 每条命令带几个点 */
const POINTS = GLYPH_PATH_ARITY.map((n) => n / 2);

/** 同一种颜色的字形拼成的路径。color 为 null 的用节点的填充色 */
export interface AppearancePath {
  color: Color | null;
  path: Path;
}

/** 用原文件内嵌的字体画的一组字（同一种颜色）。color 为 null 的用节点的填充色 */
export interface AppearanceBlob {
  color: Color | null;
  blob: TextBlob;
}

interface Entry {
  appearance: TextAppearance;
  paths: AppearancePath[] | null;
  /** undefined：还没算过；null：不能用字体画（按路径画） */
  blobs?: AppearanceBlob[] | null;
}

/** 字体画出来的字形和字形库里的轮廓差多少（以字号为 1）还算同一个字 */
const SAME_GLYPH = 0.02;

export class TextAppearances {
  private readonly libraries = new Map<string, GlyphLibrary | null>();
  /** 内嵌字体文件做成的 Skia 字体，按资源 id */
  private readonly typefaces = new Map<string, Typeface | null>();
  /** 字形库 + 字体：字体里的字形和字形库的轮廓对不对得上，对得上时每个字形在字体里的编号 */
  private readonly glyphIds = new Map<string, Uint16Array | null>();
  private readonly entries = new Map<NodeId, Entry>();
  private readonly unsubscribe: (() => void)[];

  constructor(
    private readonly ck: CanvasKit,
    store: DocStore,
    private readonly assets: AssetStore,
  ) {
    this.unsubscribe = [
      store.subscribe((change) => {
        for (const patch of change.patches) if (!patch.after) this.drop(patch.id);
      }),
      // 资源库整体替换（打开了另一个文件）后，之前解开的字形库可能已经对不上了
      assets.subscribe(() => this.clear()),
    ];
  }

  /**
   * 节点保真外观的路径（本地坐标），按颜色分组：一行字中间换了颜色时有好几组。
   * 字形库缺失或损坏时返回 null，调用方改用正常排版
   */
  paths(node: TextNode): AppearancePath[] | null {
    const appearance = node.appearance;
    if (!appearance) return null;
    const cached = this.entries.get(node.id);
    if (cached?.appearance === appearance) return cached.paths;
    freeEntry(cached);
    const paths = this.build(appearance);
    this.entries.set(node.id, { appearance, paths });
    return paths;
  }

  /**
   * 用原文件内嵌的字体画：每组字一个字形块（Skia 有字形缓存，几十页的字同时出现在屏幕上也不卡），
   * 位置、大小、转角和按轮廓画一样。只有每组字都带着内嵌字体（GlyphRun.font）、字体里的字形和字形库的轮廓对得上、
   * 字只是旋转和等比缩放（没有斜切）时才这样画；不行时返回 null，调用方按路径画（paths）
   */
  blobs(node: TextNode): AppearanceBlob[] | null {
    const appearance = node.appearance;
    if (!appearance) return null;
    let entry = this.entries.get(node.id);
    if (entry?.appearance !== appearance) {
      this.paths(node);
      entry = this.entries.get(node.id);
    }
    if (!entry) return null;
    if (entry.blobs === undefined) entry.blobs = entry.paths ? this.buildBlobs(appearance) : null;
    return entry.blobs;
  }

  clear(): void {
    for (const entry of this.entries.values()) freeEntry(entry);
    this.entries.clear();
    this.libraries.clear();
    for (const typeface of this.typefaces.values()) typeface?.delete();
    this.typefaces.clear();
    this.glyphIds.clear();
  }

  dispose(): void {
    for (const unsubscribe of this.unsubscribe) unsubscribe();
    this.clear();
  }

  private drop(id: NodeId): void {
    freeEntry(this.entries.get(id));
    this.entries.delete(id);
  }

  private typeface(id: string): Typeface | null {
    if (!this.typefaces.has(id)) {
      const bytes = this.assets.get(id);
      this.typefaces.set(id, bytes ? this.ck.Typeface.MakeTypefaceFromData(bytes.slice().buffer) : null);
    }
    return this.typefaces.get(id) ?? null;
  }

  /**
   * 字形库里每个字形在内嵌字体里的编号。字体里找不到、或者挑几个字形一比和轮廓的范围对不上（字体矩阵特殊之类），
   * 返回 null：这个字体不能直接画
   */
  private idsOf(libraryId: string, fontId: string): Uint16Array | null {
    const key = `${libraryId}|${fontId}`;
    if (this.glyphIds.has(key)) return this.glyphIds.get(key) ?? null;
    let ids: Uint16Array | null = null;
    const library = this.library(libraryId);
    const typeface = this.typeface(fontId);
    if (library?.chars && typeface) {
      const found = new Uint16Array(library.chars.length);
      let ok = true;
      for (let i = 0; i < library.chars.length && ok; i++) {
        const char = library.chars[i]!;
        const id = char ? (typeface.getGlyphIDs(char)[0] ?? 0) : 0;
        if (!id && library.glyphs[i]!.length > 0) ok = false;
        else found[i] = id;
      }
      // 挑最多 16 个有轮廓的字形，比一比范围（字形库的 y 向上，Skia 的 y 向下）。Skia 给的范围按像素取整，
      // 所以按 1000 号字量，再除回来
      const font = new this.ck.Font(typeface, 1000);
      let checked = 0;
      for (let i = 0; i < found.length && checked < 16 && ok; i++) {
        const outline = library.glyphs[i]!;
        if (outline.length === 0) continue;
        const box = outlineBounds(outline);
        const skia = font.getGlyphBounds([found[i]!]);
        const expected = [box[0], -box[3], box[2], -box[1]];
        if (expected.some((v, k) => Math.abs(v - skia[k]! / 1000) > SAME_GLYPH)) ok = false;
        checked++;
      }
      font.delete();
      if (ok) ids = found;
    }
    this.glyphIds.set(key, ids);
    return ids;
  }

  private buildBlobs(appearance: TextAppearance): AppearanceBlob[] | null {
    const out: AppearanceBlob[] = [];
    for (const run of appearance.runs) {
      if (!run.font) return freeBlobs(out);
      const ids = this.idsOf(run.library, run.font);
      const typeface = this.typeface(run.font);
      if (!ids || !typeface) return freeBlobs(out);
      // 字形库（y 向上）到本地坐标是 [a b c d]；Skia 的字形 y 向下，换过来是 [a −c; b −d]，要是旋转加等比缩放
      const [a, b, c, d] = run.matrix;
      const scale = Math.hypot(a, b);
      if (!(scale > 0) || Math.abs(a + d) > 1e-3 * scale || Math.abs(b - c) > 1e-3 * scale) return freeBlobs(out);
      const count = run.glyphs.length / 3;
      const glyphs = new Uint16Array(count);
      const xforms = new Float32Array(count * 4);
      for (let k = 0; k < count; k++) {
        glyphs[k] = ids[run.glyphs[k * 3]!] ?? 0;
        xforms[k * 4] = a;
        xforms[k * 4 + 1] = b;
        xforms[k * 4 + 2] = run.glyphs[k * 3 + 1]!;
        xforms[k * 4 + 3] = run.glyphs[k * 3 + 2]!;
      }
      const font = new this.ck.Font(typeface, 1);
      font.setHinting(this.ck.FontHinting.None);
      font.setSubpixel(true);
      font.setLinearMetrics(true);
      const blob = this.ck.TextBlob.MakeFromRSXformGlyphs(glyphs, xforms, font);
      font.delete();
      if (!blob) return freeBlobs(out);
      out.push({ color: run.color ?? null, blob });
    }
    return out;
  }

  /** 解开的字形库，缓存起来，同一个字体的所有文字共用。资源缺失或损坏时返回 null */
  library(id: string): GlyphLibrary | null {
    if (!this.libraries.has(id)) {
      const bytes = this.assets.get(id);
      this.libraries.set(id, bytes ? decodeGlyphLibrary(bytes) : null);
    }
    return this.libraries.get(id) ?? null;
  }

  private build(appearance: TextAppearance): AppearancePath[] | null {
    const groups = new Map<string, { color: Color | null; runs: TextAppearance['runs'][number][] }>();
    for (const run of appearance.runs) {
      if (!this.library(run.library)) return null;
      const color = run.color ?? null;
      const key = color ? `${color.r},${color.g},${color.b},${color.a}` : '';
      let group = groups.get(key);
      if (!group) groups.set(key, (group = { color, runs: [] }));
      group.runs.push(run);
    }
    const out: AppearancePath[] = [];
    for (const group of groups.values()) {
      const path = this.buildPath(group.runs);
      if (!path) {
        free(out);
        return null;
      }
      out.push({ color: group.color, path });
    }
    return out;
  }

  private buildPath(runs: readonly TextAppearance['runs'][number][]): Path | null {
    // 先数一遍需要多少空间，再一次性把所有字形写进两个数组，最后整体交给 Skia：
    // 一页文字有几千个字，逐条命令调用 Skia 会慢很多
    let verbCount = 0;
    let pointCount = 0;
    for (const run of runs) {
      const library = this.library(run.library)!.glyphs;
      for (let i = 0; i < run.glyphs.length; i += 3) {
        const outline = library[run.glyphs[i]!];
        if (!outline) return null;
        for (let k = 0; k < outline.length; k += 1 + GLYPH_PATH_ARITY[outline[k]!]!) {
          verbCount++;
          pointCount += POINTS[outline[k]!]!;
        }
      }
    }

    const verbs = new Uint8Array(verbCount);
    const points = new Float32Array(pointCount * 2);
    let v = 0;
    let p = 0;
    for (const run of runs) {
      const library = this.library(run.library)!.glyphs;
      const [a, b, c, d] = run.matrix;
      for (let i = 0; i < run.glyphs.length; i += 3) {
        const outline = library[run.glyphs[i]!]!;
        const e = run.glyphs[i + 1]!;
        const f = run.glyphs[i + 2]!;
        for (let k = 0; k < outline.length;) {
          const command = outline[k++]!;
          verbs[v++] = SK_VERB[command]!;
          for (let n = POINTS[command]!; n > 0; n--) {
            const x = outline[k++]!;
            const y = outline[k++]!;
            points[p++] = a * x + c * y + e;
            points[p++] = b * x + d * y + f;
          }
        }
      }
    }

    const builder = new this.ck.PathBuilder();
    if (verbCount > 0) builder.addVerbsPointsWeights(verbs, points);
    const path = builder.detach();
    builder.delete();
    return path;
  }
}

function free(paths: readonly AppearancePath[] | null | undefined): void {
  for (const { path } of paths ?? []) path.delete();
}

function freeBlobs(blobs: readonly AppearanceBlob[]): null {
  for (const { blob } of blobs) blob.delete();
  return null;
}

function freeEntry(entry: Entry | undefined): void {
  free(entry?.paths);
  if (entry?.blobs) freeBlobs(entry.blobs);
}

/** 一个字形轮廓的范围 [x0, y0, x1, y1]（按控制点算，和 Skia 的 getGlyphBounds 一样是紧的话会略大，但端点范围一般一样） */
function outlineBounds(outline: readonly number[]): [number, number, number, number] {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (let k = 0; k < outline.length;) {
    const command = outline[k++]!;
    for (let n = POINTS[command]!; n > 0; n--) {
      const x = outline[k++]!;
      const y = outline[k++]!;
      x0 = Math.min(x0, x);
      y0 = Math.min(y0, y);
      x1 = Math.max(x1, x);
      y1 = Math.max(y1, y);
    }
  }
  return [x0, y0, x1, y1];
}
