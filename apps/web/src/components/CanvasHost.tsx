import { useEffect, useRef, type DragEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ancestors, canSwapInstance, isInstance, type Point, type SceneNode } from '@shiba/core';
import { iconDropTarget, photoDropTarget, type Editor } from '@shiba/editor';
import { useEditor } from '../editor/context';
import { isDocumentFile, isImageFile, openDroppedDocument, pickImageFill, placeImageFiles } from '../files';
import { PHOTO_DRAG_TYPE, insertPhoto, photoFromDrag } from '../photos/insert';
import { toast } from '../ui/toast';
import { COMPONENT_DRAG_TYPE, ICON_DRAG_TYPE } from './AssetsPanel';
import { CanvasNotice } from './CanvasNotice';
import { FloatingToolbar } from './FloatingToolbar';
import { ModifierHints } from './ModifierHints';
import { SelectionToolbar } from './SelectionToolbar';

/** 鼠标下面最里层的那个组件实例（嵌套在实例里的也算），能换成 componentId 时才返回 */
function instanceUnder(editor: Editor, world: Point, componentId: string | null): SceneNode | null {
  const hit = editor.pickDeep(world);
  if (!hit) return null;
  for (const node of [hit, ...ancestors(editor.store, hit.id)]) {
    if (!isInstance(node)) continue;
    return componentId === null || canSwapInstance(editor.store, node.id, componentId) ? node : null;
  }
  return null;
}

/** 拖进来的系统文件是不是单张位图（这种情况下拖到形状上也能高亮并填进形状） */
function isSingleBitmapDrag(dataTransfer: DataTransfer): boolean {
  const items = [...dataTransfer.items].filter((item) => item.kind === 'file');
  if (items.length !== 1) return false;
  const type = items[0]!.type;
  return type.startsWith('image/') && type !== 'image/svg+xml';
}

/**
 * 按拖出方声明的 effectAllowed 安全地设置 dropEffect：
 * Chromium 会严格校验 dropEffect 是否在 effectAllowed 允许的集合内，不兼容时直接拒绝放置（不触发 drop）。
 * 想要显示替换图标（link）时，只有源允许 link 才设 link，否则退回 copy
 */
function applyDropEffect(dataTransfer: DataTransfer, preferred: 'copy' | 'link'): void {
  if (preferred === 'link') {
    const allowed = dataTransfer.effectAllowed;
    if (
      allowed === 'all' ||
      allowed === 'uninitialized' ||
      allowed === 'link' ||
      allowed === 'copyLink' ||
      allowed === 'linkMove'
    ) {
      dataTransfer.dropEffect = 'link';
      return;
    }
  }
  dataTransfer.dropEffect = 'copy';
}

/** 编辑器画布的容器。编辑器自己在里面创建和管理 canvas 元素 */
export function CanvasHost(): ReactNode {
  const editor = useEditor();
  const { t } = useTranslation();
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!ref.current) return;
    editor.mount(ref.current);
    return () => editor.unmount();
  }, [editor]);

  // 双击图片占位框：选一张图片放进去（占位框已经被选中，和属性面板里"用图片填充"一样）
  useEffect(() => {
    editor.imagePlaceholderHandler = () => void pickImageFill(editor);
    return () => {
      editor.imagePlaceholderHandler = null;
    };
  }, [editor]);

  // 拖动在窗口别处取消或结束时清掉画布上的拖放高亮
  useEffect(() => {
    const clear = (): void => {
      editor.setDropTarget(null);
      editor.setHover(null);
    };
    window.addEventListener('dragend', clear);
    return () => window.removeEventListener('dragend', clear);
  }, [editor]);

  const worldAt = (event: DragEvent<HTMLDivElement>): Point => {
    const box = event.currentTarget.getBoundingClientRect();
    return editor.screenToWorld(event.clientX - box.left, event.clientY - box.top);
  };

  const onDragOver = (event: DragEvent<HTMLDivElement>): void => {
    const types = event.dataTransfer.types;
    if (
      !types.includes('Files') &&
      !types.includes(COMPONENT_DRAG_TYPE) &&
      !types.includes(ICON_DRAG_TYPE) &&
      !types.includes(PHOTO_DRAG_TYPE)
    )
      return;
    event.preventDefault();
    applyDropEffect(event.dataTransfer, 'copy');
    const world = worldAt(event);
    // 拖图片（图片面板或单张本地位图）：停在形状或已有图片上时高亮该形状，松手直接填进去/替换图片
    if (types.includes(PHOTO_DRAG_TYPE) || (types.includes('Files') && isSingleBitmapDrag(event.dataTransfer))) {
      const target = photoDropTarget(editor, world);
      editor.setHover(null);
      editor.setDropTarget(target?.id ?? null);
      if (target) applyDropEffect(event.dataTransfer, 'link');
      return;
    }
    // 拖图标：停在目标图形或原图标上时高亮，松手等比替换并自动继承原轮廓
    if (types.includes(ICON_DRAG_TYPE)) {
      const target = iconDropTarget(editor, world);
      editor.setHover(null);
      editor.setDropTarget(target?.id ?? null);
      if (target) applyDropEffect(event.dataTransfer, 'link');
      return;
    }
    // 按住 Alt 拖组件：停在实例上时描出那个实例，松手就把它换成这个组件（拖的时候读不到拖的是哪个组件，只看下面是不是实例）
    if (types.includes(COMPONENT_DRAG_TYPE)) {
      const target = event.altKey ? instanceUnder(editor, world, null) : null;
      editor.setDropTarget(null);
      editor.setHover(target?.id ?? null);
      if (target) applyDropEffect(event.dataTransfer, 'link');
      return;
    }
    editor.setDropTarget(null);
  };

  /** 拖进来的图片拖到形状上直接填进形状/替换图片，拖到空白处插入；拖进来的图标拖到图形上等比替换并继承轮廓，空白处插入；.shiba 或 PDF 文件直接打开 */
  const onDrop = (event: DragEvent<HTMLDivElement>): void => {
    editor.setDropTarget(null);
    editor.setHover(null);
    const icon = event.dataTransfer.getData(ICON_DRAG_TYPE);
    if (icon) {
      event.preventDefault();
      const at = worldAt(event);
      const target = iconDropTarget(editor, at);
      void import('./IconLibrary')
        .then((m) => m.insertIconByName(editor, icon, at, target?.id))
        .catch(() => toast(t('icons.insertFailed'), 'error'));
      return;
    }
    const photo = photoFromDrag(event.dataTransfer.getData(PHOTO_DRAG_TYPE));
    if (photo) {
      event.preventDefault();
      const at = worldAt(event);
      const target = photoDropTarget(editor, at);
      void insertPhoto(editor, photo, at, target?.id).catch(() => toast(t('photos.insertFailed'), 'error'));
      return;
    }
    const componentId = event.dataTransfer.getData(COMPONENT_DRAG_TYPE);
    if (componentId) {
      event.preventDefault();
      const at = worldAt(event);
      // 按住 Alt 松在实例上：把那个实例换成这个组件（Figma 的做法），嵌套在实例里的实例也行
      const target = event.altKey ? instanceUnder(editor, at, componentId) : null;
      if (target) {
        editor.select([target.id]);
        editor.commands.run('component.swap', componentId);
        return;
      }
      editor.commands.run('component.place', { componentId, at });
      return;
    }
    const files = [...event.dataTransfer.files];
    if (files.length === 0) return;
    event.preventDefault();
    const document = files.find(isDocumentFile);
    if (document) {
      void openDroppedDocument(editor, document);
      return;
    }
    const at = worldAt(event);
    const imageFiles = files.filter(isImageFile);
    const target = imageFiles.length === 1 ? photoDropTarget(editor, at) : null;
    void placeImageFiles(editor, imageFiles, at, target?.id);
  };

  return (
    <div
      className="canvas-host"
      ref={ref}
      onDragOver={onDragOver}
      onDragLeave={(event) => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
        editor.setHover(null);
        editor.setDropTarget(null);
      }}
      onDrop={onDrop}
    >
      <CanvasNotice />
      <ModifierHints editor={editor} host={ref} />
      <SelectionToolbar editor={editor} host={ref} />
      <FloatingToolbar />
    </div>
  );
}
