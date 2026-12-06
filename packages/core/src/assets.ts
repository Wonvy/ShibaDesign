import type { ImageLink, NodeId, SceneNode } from './model';
import type { DocStore } from './store';

/**
 * 资源库：文档引用的二进制资源——图片，以及从 PDF 导入的文字用到的字形库。
 *
 * 资源按内容寻址：id 是文件内容的 SHA-256，所以同一张图片导入多次只存一份，
 * 也不需要撤销重做——节点引用哪个 id 记在文档里，资源本身只增不改。
 * 保存文件时只写入文档实际引用到的资源。
 */

export interface AssetMeta {
  id: string;
  mime: string;
  width: number;
  height: number;
  /** 字节数 */
  size: number;
  /** 导入时的文件名，仅用于显示 */
  name?: string;
}

export interface Asset {
  meta: AssetMeta;
  bytes: Uint8Array;
}

export class AssetStore {
  private items = new Map<string, Asset>();
  private listeners = new Set<() => void>();

  /** 加入一个资源，返回它的元信息。内容相同的资源只保留一份 */
  async add(bytes: Uint8Array, info: Omit<AssetMeta, 'id' | 'size'>): Promise<AssetMeta> {
    const id = await hashBytes(bytes);
    const existing = this.items.get(id);
    if (existing) return existing.meta;
    const meta: AssetMeta = { ...info, id, size: bytes.byteLength };
    this.put({ meta, bytes });
    return meta;
  }

  /** 放入一个已知 id 的资源，打开文件时用 */
  put(asset: Asset): void {
    this.items.set(asset.meta.id, asset);
    for (const listener of [...this.listeners]) listener();
  }

  get(id: string): Uint8Array | undefined {
    return this.items.get(id)?.bytes;
  }

  meta(id: string): AssetMeta | undefined {
    return this.items.get(id)?.meta;
  }

  has(id: string): boolean {
    return this.items.has(id);
  }

  all(): Asset[] {
    return [...this.items.values()];
  }

  /**
   * 去掉几个资源（只去掉调用方确定没人再用的：比如修蒙版的画笔自己存的、文档和撤销历史里都不再引用的中间结果）。
   * 资源只增不改，去掉了的 id 不会再被别的内容用上（内容相同的会算出同一个 id，再加进来就又有了）
   */
  remove(ids: Iterable<string>): void {
    let changed = false;
    for (const id of ids) changed = this.items.delete(id) || changed;
    if (changed) for (const listener of [...this.listeners]) listener();
  }

  /** 整体替换，打开另一个文件时用 */
  replaceAll(assets: readonly Asset[]): void {
    this.items = new Map(assets.map((a) => [a.meta.id, a]));
    for (const listener of [...this.listeners]) listener();
  }

  /** 有资源加入或被替换时通知 */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

/** 一个节点用到的资源 id：图片填充的图片、查找表和去背景的蒙版，文字保真外观的字形库，背景音乐、幻灯片的声音、动画的声音 */
export function assetIdsOf(node: SceneNode): string[] {
  const ids: string[] = [];
  if (node.type === 'page' && node.soundtrack) ids.push(node.soundtrack.assetId);
  // 文档里带的字体文件
  if (node.type === 'page') for (const font of node.fonts ?? []) ids.push(font.assetId);
  if (node.type === 'artboard' && node.deck?.sound) ids.push(node.deck.sound.assetId);
  // 动画开始时放的声音
  if (node.type === 'artboard') for (const a of node.deck?.animations ?? []) if (a.sound) ids.push(a.sound.assetId);
  if ('fill' in node && node.fill?.type === 'image') {
    ids.push(node.fill.assetId);
    if (node.fill.lut) ids.push(node.fill.lut.assetId);
    if (node.fill.matte) ids.push(node.fill.matte.assetId);
    if (node.fill.retouch) ids.push(node.fill.retouch.assetId);
    for (const local of node.fill.localAdjustments ?? []) {
      ids.push(local.maskAssetId);
      if (local.lut) ids.push(local.lut.assetId);
    }
  }
  if (node.type === 'text' && node.appearance) {
    for (const run of node.appearance.runs) {
      ids.push(run.library);
      if (run.font) ids.push(run.font);
    }
  }
  if (node.type === 'text') {
    // 字体是文档里的资源（打开 PDF 时带来的内嵌字体）
    const families = [node.style.fontFamily, ...(node.spans ?? []).map((span) => span.style.fontFamily)];
    for (const family of families) {
      for (const name of family ? [family.latin, family.cjk] : []) {
        const id = documentFontAsset(name);
        if (id) ids.push(id);
      }
    }
  }
  return ids;
}

/**
 * 文档里自带的字体（资源库里的一个字体文件，比如打开 PDF 时带来的内嵌字体）当字体家族用时的名字：
 * "asset:" 加资源 id。排版时由宿主按这个名字从资源库里取字体文件（见 renderer 的 FontManager.setResolver）
 */
export const DOCUMENT_FONT_PREFIX = 'asset:';

/** 文档自带的字体文件在资源库里的类型（OpenType 的 CFF 轮廓、TrueType 轮廓）；文件、剪贴板只认这几种 */
export const FONT_ASSET_MIMES: readonly string[] = ['font/otf', 'font/ttf'];

/**
 * 声音（背景音乐、幻灯片的旁白）在资源库里的类型和存成文件时的扩展名；导入、打开文件只认这几种。
 * 浏览器都能解（录音是 webm 里的 Opus；Safari 解不了 webm 和 ogg 时那一段放不出来）
 */
export const AUDIO_ASSET_TYPES: Readonly<Record<string, string>> = {
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
  'audio/wav': 'wav',
  'audio/ogg': 'ogg',
  'audio/webm': 'weba',
};

/** 一段声音最大多少字节（一首歌的 MP3 几兆，录音更小） */
export const MAX_AUDIO_BYTES = 64 * 1024 * 1024;

/** 字体家族名是文档里自带的字体时，返回它的资源 id */
export function documentFontAsset(family: string | undefined): string | null {
  return family?.startsWith(DOCUMENT_FONT_PREFIX) ? family.slice(DOCUMENT_FONT_PREFIX.length) || null : null;
}

/** 文档里链接的原图：编号 → 链接（几处用到同一个原图时取第一个）和用到它的对象 */
export function linkedImages(store: DocStore): Map<string, { link: ImageLink; nodes: NodeId[] }> {
  const out = new Map<string, { link: ImageLink; nodes: NodeId[] }>();
  for (const node of store.all()) {
    const link = 'fill' in node && node.fill?.type === 'image' ? node.fill.link : undefined;
    if (!link) continue;
    const entry = out.get(link.id);
    if (entry) entry.nodes.push(node.id);
    else out.set(link.id, { link, nodes: [node.id] });
  }
  return out;
}

/** 文档里实际用到的资源 id */
export function referencedAssetIds(store: DocStore): Set<string> {
  const ids = new Set<string>();
  for (const node of store.all()) for (const id of assetIdsOf(node)) ids.add(id);
  return ids;
}

/** 内容的指纹：SHA-256 的前 40 位十六进制。资源 id 就是它；链接的图片拿它看原图改过没有 */
export function contentHash(bytes: Uint8Array): Promise<string> {
  return hashBytes(bytes);
}

async function hashBytes(bytes: Uint8Array): Promise<string> {
  // 拷一份，保证传给 digest 的是独立的 ArrayBuffer（传进来的可能是某个大缓冲区的一段视图）
  const digest = await crypto.subtle.digest('SHA-256', bytes.slice().buffer);
  let hex = '';
  for (const byte of new Uint8Array(digest)) hex += byte.toString(16).padStart(2, '0');
  return hex.slice(0, 40);
}
