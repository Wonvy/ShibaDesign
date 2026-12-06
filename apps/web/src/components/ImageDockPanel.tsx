import { Pin, PinOff, RotateCcw } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  IMAGE_FITS,
  imageSectionChanged,
  type ImageFill,
  type ImageFit,
  type NodeId,
  type SceneNode,
} from '@shiba/core';
import { useEditor, useEditorState, useSelectedNodes } from '../editor/context';
import { ImagePanel } from '../panels/ImagePanel';
import { IconButton } from '../ui/controls';

const FIT_LABELS: Record<ImageFit, string> = {
  cover: 'image.fitCover',
  contain: 'image.fitContain',
  stretch: 'image.fitStretch',
};

function imageFillOf(node: SceneNode | undefined): ImageFill | null {
  return node && 'fill' in node && node.fill?.type === 'image' ? node.fill : null;
}

/**
 * 右栏的"图片"选项卡（和"字体"选项卡一样是独立的一个面板，不是属性栏那一节换个地方放）：
 *
 * - 最上面一行是现在在调哪张图：缩略图、名字、原始尺寸，右边是图钉和"按住看原图"；
 * - 中间是全部调整（去背景、滤镜、调色、曲线、细节、画面），占满剩下的高度，自己滚；
 * - 底下的状态栏里是铺放方式和"重置调整"。
 *
 * 跟着选区走，选中的不是图片时显示一句提示，不自动关掉（Photoshop 的属性面板也是这样）。
 * 图钉按下后固定在这张图片上，选别的东西也不变。按住"看原图"（或者按住 \ 键）时画布上这张图片
 * 暂时不带调色、曲线、滤镜：用一个合并键临时改掉，松开时整个放弃，不进撤销历史
 */
export function ImageDockPanel(): ReactNode {
  const editor = useEditor();
  const { t } = useTranslation();
  const selected = useSelectedNodes();
  useEditorState((s) => s.docVersion);
  const [pinned, setPinned] = useState<NodeId | null>(null);
  const preview = useRef<string | null>(null);

  const pinnedNode = pinned ? editor.store.get(pinned) : undefined;
  const nodes = pinnedNode && imageFillOf(pinnedNode) ? [pinnedNode] : selected.filter((n) => imageFillOf(n));
  const first = nodes[0];
  const fill = imageFillOf(first);

  /** 按住"原图"：用一个合并键临时去掉调整，松开时整个放弃（不进撤销历史） */
  const showOriginal = (): void => {
    if (preview.current) return;
    const key = editor.newMergeKey('original');
    preview.current = key;
    editor.store.transact(
      'preview original',
      (tx) => {
        for (const node of nodes) {
          const current = imageFillOf(tx.get(node.id));
          if (!current) continue;
          const {
            adjust: _a,
            curves: _c,
            hsl: _h,
            filter: _f,
            lut: _l,
            retouch: _r,
            localAdjustments: _la,
            ...plain
          } = current;
          tx.update(node.id, { fill: plain });
        }
      },
      { mergeKey: key },
    );
  };
  const hideOriginal = (): void => {
    const key = preview.current;
    preview.current = null;
    if (key) editor.store.abandon(key);
  };

  // 按住 \ 键也是看原图（Photoshop 的习惯）；输入框里打字时不管，⌘\ 是隐藏界面
  const showRef = useRef(showOriginal);
  const hideRef = useRef(hideOriginal);
  showRef.current = showOriginal;
  hideRef.current = hideOriginal;
  useEffect(() => {
    const typing = (target: EventTarget | null): boolean =>
      target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
    const down = (event: KeyboardEvent): void => {
      if (event.code !== 'Backslash' || event.metaKey || event.ctrlKey || event.altKey || typing(event.target)) return;
      event.preventDefault();
      showRef.current();
    };
    const up = (event: KeyboardEvent): void => {
      if (event.code === 'Backslash') hideRef.current();
    };
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
    };
  }, []);

  if (!first || !fill) {
    return <p className="empty-note dock-empty">{t('dock.imageEmpty')}</p>;
  }

  const meta = editor.assets.meta(fill.assetId);
  const name = first.name || meta?.name || t('panel.image');
  const changed = (['filter', 'color', 'tone', 'hsl', 'curves', 'detail', 'frame'] as const).some((section) =>
    imageSectionChanged(fill, section),
  );
  const setFit = (fit: ImageFit): void => {
    editor.store.transact('image fit', (tx) => {
      for (const node of nodes) {
        const current = imageFillOf(tx.get(node.id));
        if (current) tx.update(node.id, { fill: { ...current, fit } });
      }
    });
    editor.store.sealHistory();
  };
  const reset = (): void => {
    editor.store.transact('reset image', (tx) => {
      for (const node of nodes) {
        const current = imageFillOf(tx.get(node.id));
        if (!current) continue;
        const { type, assetId, fit, matte, retouch, localAdjustments, link } = current;
        tx.update(node.id, {
          fill: {
            type,
            assetId,
            fit,
            ...(matte ? { matte } : {}),
            ...(retouch ? { retouch } : {}),
            ...(localAdjustments ? { localAdjustments } : {}),
            ...(link ? { link } : {}),
          },
        });
      }
    });
    editor.store.sealHistory();
  };

  return (
    <div className="image-dock">
      <div className="image-dock-head">
        <AssetThumb editor={editor} assetId={fill.assetId} />
        <span className="image-dock-name">
          <span className="image-dock-title" title={name}>
            {name}
          </span>
          <span className="image-dock-size">
            {meta ? `${meta.width} × ${meta.height}` : ''}
            {nodes.length > 1 ? ` · ${t('image.manySelected', { count: nodes.length })}` : ''}
          </span>
        </span>
        <IconButton
          title={t(pinned ? 'dock.unpin' : 'dock.pin')}
          active={Boolean(pinned)}
          onClick={() => setPinned(pinned ? null : (first.id ?? null))}
        >
          {pinned ? <PinOff size={14} /> : <Pin size={14} />}
        </IconButton>
        <button
          type="button"
          className="text-btn image-dock-original"
          onPointerDown={showOriginal}
          onPointerUp={hideOriginal}
          onPointerLeave={hideOriginal}
          onBlur={hideOriginal}
        >
          {t('dock.original')}
        </button>
      </div>

      <div className="image-dock-body">
        <ImagePanel editor={editor} nodes={nodes} />
      </div>

      <div className="browse-bar image-dock-bar">
        <select
          className="select image-dock-fit"
          aria-label={t('image.fit')}
          title={t('image.fit')}
          value={fill.fit}
          onChange={(event) => setFit(event.target.value as ImageFit)}
        >
          {IMAGE_FITS.map((fit) => (
            <option key={fit} value={fit}>
              {t(FIT_LABELS[fit])}
            </option>
          ))}
        </select>
        <span className="browse-info" />
        <button type="button" className="text-btn" disabled={!changed} onClick={reset}>
          <RotateCcw size={12} />
          {t('adjust.reset')}
        </button>
      </div>
    </div>
  );
}

/** 这张图片的小预览 */
function AssetThumb({ editor, assetId }: { editor: ReturnType<typeof useEditor>; assetId: string }): ReactNode {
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
  return <span className="image-dock-thumb" style={url ? { backgroundImage: `url("${url}")` } : undefined} />;
}
