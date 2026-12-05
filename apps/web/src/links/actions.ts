import { contentHash, linkedImages, type ImageLink, type Point } from '@shiba/core';
import type { Editor } from '@shiba/editor';
import { importImageFile } from '../files';
import { i18n } from '../i18n';
import { showPanel } from '../dock/store';
import { toast } from '../ui/toast';
import { linkHost, type PickedImage } from './host';
import { linkMonitorOf, type LinkReport } from './monitor';

/**
 * 链接的图片的几个操作（文件菜单、链接面板、属性栏里的图片一节都用）：置入链接的图片、更新、重新链接、嵌入、
 * 把嵌入的图片链接到原图、浏览器里允许读原图。原图怎么读见 host.ts，状态见 monitor.ts。
 * 每张图照样放进资源库（importImageFile：太大的缩小、浏览器画不了的格式转成 PNG），文档里另记一个链接
 */

const MIME_BY_EXTENSION: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
  avif: 'image/avif',
};

/** 选好的原图放进资源库，返回资源 id 和链接；读不出来时 null（importImageFile 已经提示过了） */
async function importPicked(editor: Editor, picked: PickedImage): Promise<{ assetId: string; link: ImageLink } | null> {
  const name = (picked.name || 'image').slice(0, 256);
  const extension = name.split('.').pop()?.toLowerCase() ?? '';
  const file = new File([picked.bytes.slice()], name, { type: MIME_BY_EXTENSION[extension] ?? '' });
  const assetId = await importImageFile(editor, file);
  if (!assetId) return null;
  return { assetId, link: { id: picked.id, name, hash: await contentHash(picked.bytes) } };
}

/** 这个浏览器能不能链接图片（桌面版、Chrome、Edge 可以） */
export function canLinkImages(): boolean {
  return linkHost() !== null;
}

function unsupported(): void {
  toast(i18n.t('links.unsupported'), 'warning');
}

/** 文件菜单的"置入链接的图片…"：选几张图，放到画布上（at 省略时放在当前画板中央），每张记着原图 */
export async function placeLinkedImages(editor: Editor, at?: Point): Promise<void> {
  const host = linkHost();
  if (!host) return unsupported();
  const picked = await host.pick(true, i18n.t('links.pickerTypes'));
  let offset = 0;
  for (const image of picked) {
    const imported = await importPicked(editor, image);
    if (!imported) continue;
    editor.commands.run('image.place', {
      ...imported,
      at: at ? { x: at.x + offset, y: at.y + offset } : undefined,
    });
    linkMonitorOf(editor)?.set(image.id, 'ok');
    offset += 24;
  }
}

/** 把选中的图片换成一张链接的图片（嵌入的图片链接到原图、或者换一张） */
export async function linkSelectedImage(editor: Editor): Promise<void> {
  const host = linkHost();
  if (!host) return unsupported();
  const [image] = await host.pick(false, i18n.t('links.pickerTypes'));
  if (!image) return;
  const imported = await importPicked(editor, image);
  if (!imported) return;
  editor.commands.run('image.setFill', imported);
  linkMonitorOf(editor)?.set(image.id, 'ok');
}

/** 原图改过了：读新的原图换上（几处链接同一个原图的一起换）。原图读不出来时提示 */
export async function updateLinks(editor: Editor, ids: readonly string[]): Promise<void> {
  const host = linkHost();
  if (!host) return unsupported();
  const monitor = linkMonitorOf(editor);
  let failed = 0;
  for (const id of ids) {
    const read = await host.read(id);
    if (read.state !== 'ok') {
      monitor?.set(id, read.state);
      failed += 1;
      continue;
    }
    const entry = linkedImages(editor.store).get(id);
    if (!entry) continue;
    const imported = await importPicked(editor, { id, name: entry.link.name, bytes: read.bytes });
    if (!imported) {
      failed += 1;
      continue;
    }
    editor.commands.run('image.updateLink', { linkId: id, assetId: imported.assetId, hash: imported.link.hash });
    monitor?.set(id, 'ok');
  }
  if (failed > 0) toast(i18n.t('links.updateFailed', { count: failed }), 'warning');
}

/** 重新链接：选另一个文件，链接到原来那个原图的图片都换成它 */
export async function relinkImages(editor: Editor, id: string): Promise<void> {
  const host = linkHost();
  if (!host) return unsupported();
  const [image] = await host.pick(false, i18n.t('links.pickerTypes'));
  if (!image) return;
  const imported = await importPicked(editor, image);
  if (!imported) return;
  editor.commands.run('image.relink', { linkId: id, ...imported });
  linkMonitorOf(editor)?.set(image.id, 'ok');
}

/** 嵌入：去掉链接，以后原图怎么改都不管了 */
export function embedImages(editor: Editor, id: string): void {
  editor.commands.run('image.embed', { linkId: id });
}

/** 浏览器重启以后读原图要用户允许：在点击里问，问完再查一遍 */
export async function allowLinks(editor: Editor, ids: readonly string[]): Promise<void> {
  const host = linkHost();
  if (!host) return;
  await host.requestAccess(ids);
  await linkMonitorOf(editor)?.check(ids, false);
}

/** 选中的图片链接到的原图（去重） */
export function selectedLinkIds(editor: Editor): string[] {
  const ids = new Set<string>();
  for (const node of editor.selectedNodes()) {
    const link = 'fill' in node && node.fill?.type === 'image' ? node.fill.link : undefined;
    if (link) ids.add(link.id);
  }
  return [...ids];
}

/** 打开文档、切回窗口时发现的情况，提示一句（bootstrap.ts 接到 LinkMonitor 上） */
export function reportLinks(editor: Editor, report: LinkReport): void {
  const { t } = i18n;
  if (report.modified.length > 0) {
    const ids = report.modified;
    toast(
      t(ids.length === 1 ? 'links.modifiedOne' : 'links.modifiedMany', {
        count: ids.length,
        name: nameOf(editor, ids[0]!),
      }),
      'info',
      {
        label: t('links.update'),
        run: () => void updateLinks(editor, ids),
      },
    );
  }
  if (report.denied.length > 0) {
    const ids = report.denied;
    toast(t('links.deniedToast', { count: ids.length }), 'info', {
      label: t('links.allow'),
      run: () => void allowLinks(editor, ids),
    });
  }
  if (report.missing.length > 0) {
    const missing = report.missing;
    toast(
      t(missing.length === 1 ? 'links.missingOne' : 'links.missingMany', {
        count: missing.length,
        name: nameOf(editor, missing[0]!),
      }),
      'warning',
      {
        label: t('links.review'),
        run: () => showPanel('links'),
      },
    );
  }
}

function nameOf(editor: Editor, id: string): string {
  return linkedImages(editor.store).get(id)?.link.name ?? '';
}
