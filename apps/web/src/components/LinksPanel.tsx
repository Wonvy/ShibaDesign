import { Link2, Link2Off, RefreshCw, Replace } from 'lucide-react';
import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { linkedImages, type ImageLink, type NodeId } from '@shiba/core';
import type { Editor } from '@shiba/editor';
import { useEditor, useEditorState } from '../editor/context';
import { allowLinks, canLinkImages, embedImages, placeLinkedImages, relinkImages, updateLinks } from '../links/actions';
import { linkMonitorOf, type LinkState } from '../links/monitor';
import { IconButton } from '../ui/controls';

/** 链接的状态变了时重画 */
export function useLinkStates(editor: Editor): number {
  const [version, setVersion] = useState(0);
  useEffect(() => linkMonitorOf(editor)?.subscribe(() => setVersion((v) => v + 1)), [editor]);
  return version;
}

/**
 * "链接"面板（像 Illustrator 的链接面板）：文档里链接的原图，每个一行：缩略图、文件名、几处用到、状态
 * （正常、已修改、找不到、要允许），点一下选中用到它的对象；右边是更新、重新链接、嵌入。
 * 上面是"置入链接的图片…"和"全部更新"
 */
export function LinksPanel(): ReactNode {
  const editor = useEditor();
  const { t } = useTranslation();
  useEditorState((s) => s.docVersion);
  useLinkStates(editor);
  const monitor = linkMonitorOf(editor);
  const links = [...linkedImages(editor.store)];
  const stateOf = (id: string): LinkState | undefined => monitor?.state(id);
  const modified = links.filter(([id]) => stateOf(id) === 'modified').map(([id]) => id);
  const denied = links.filter(([id]) => stateOf(id) === 'denied').map(([id]) => id);
  const supported = canLinkImages();

  return (
    <div className="panel-body links-panel">
      <div className="links-actions">
        <button type="button" className="text-btn" disabled={!supported} onClick={() => void placeLinkedImages(editor)}>
          {t('links.place')}
        </button>
        {modified.length > 0 && (
          <button type="button" className="text-btn" onClick={() => void updateLinks(editor, modified)}>
            {t('links.updateAll', { count: modified.length })}
          </button>
        )}
        {denied.length > 0 && (
          <button type="button" className="text-btn" onClick={() => void allowLinks(editor, denied)}>
            {t('links.allowAll', { count: denied.length })}
          </button>
        )}
      </div>
      {!supported && <p className="panel-hint">{t('links.unsupported')}</p>}
      {links.length === 0 ? (
        <p className="panel-hint">{t('links.empty')}</p>
      ) : (
        <ul className="links-list">
          {links.map(([id, entry]) => (
            <LinkRow key={id} editor={editor} link={entry.link} nodes={entry.nodes} state={stateOf(id)} />
          ))}
        </ul>
      )}
      <p className="panel-hint links-hint">{t('links.hint')}</p>
    </div>
  );
}

function LinkRow(props: { editor: Editor; link: ImageLink; nodes: NodeId[]; state: LinkState | undefined }): ReactNode {
  const { t } = useTranslation();
  const { editor, link, nodes, state } = props;
  const first = editor.store.get(nodes[0]!);
  const assetId = first && 'fill' in first && first.fill?.type === 'image' ? first.fill.assetId : null;
  const supported = canLinkImages();
  return (
    <li className="links-row">
      <button
        type="button"
        className="links-row-main"
        title={t('links.selectUses')}
        onClick={() => {
          editor.select(nodes);
        }}
      >
        {assetId ? <AssetThumb editor={editor} assetId={assetId} /> : <span className="links-thumb" />}
        <span className="links-row-text">
          <span className="links-name">{link.name}</span>
          <span className="links-meta">
            <LinkBadge state={state} />
            {nodes.length > 1 && <span>{t('links.uses', { count: nodes.length })}</span>}
          </span>
        </span>
      </button>
      <span className="links-row-tools">
        <IconButton
          title={t('links.update')}
          disabled={!supported || state !== 'modified'}
          onClick={() => void updateLinks(editor, [link.id])}
        >
          <RefreshCw size={13} />
        </IconButton>
        <IconButton title={t('links.relink')} disabled={!supported} onClick={() => void relinkImages(editor, link.id)}>
          <Replace size={13} />
        </IconButton>
        <IconButton title={t('links.embed')} onClick={() => embedImages(editor, link.id)}>
          <Link2Off size={13} />
        </IconButton>
      </span>
    </li>
  );
}

/** 状态的小标签：正常的只是一个链接图标 */
export function LinkBadge({ state }: { state: LinkState | undefined }): ReactNode {
  const { t } = useTranslation();
  const shown = state ?? 'checking';
  return (
    <span className={`link-badge is-${shown}`}>
      {shown === 'ok' && <Link2 size={11} aria-hidden="true" />}
      {t(`links.state.${shown}`)}
    </span>
  );
}

/** 资源库里一张图片的小预览 */
function AssetThumb({ editor, assetId }: { editor: Editor; assetId: string }): ReactNode {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    const bytes = editor.assets.get(assetId);
    if (!bytes) {
      setUrl(null);
      return;
    }
    const created = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: editor.assets.meta(assetId)?.mime }));
    setUrl(created);
    return () => URL.revokeObjectURL(created);
  }, [editor, assetId]);
  return <span className="links-thumb" style={url ? { backgroundImage: `url("${url}")` } : undefined} />;
}

/** 等 useSyncExternalStore 这类钩子用：没有链接监视的编辑器（模板预览）给个空的订阅 */
export function useLinkState(editor: Editor, id: string | undefined): LinkState | undefined {
  return useSyncExternalStore(
    (listener) => linkMonitorOf(editor)?.subscribe(listener) ?? (() => {}),
    () => (id ? linkMonitorOf(editor)?.state(id) : undefined),
  );
}
