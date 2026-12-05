import { useEffect, useRef, type DragEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ancestors, canSwapInstance, isInstance, type Point, type SceneNode } from '@shiba/core';
import type { Editor } from '@shiba/editor';
import { useEditor } from '../editor/context';
import { isDocumentFile, isImageFile, openDroppedDocument, pickImageFill, placeImageFiles } from '../files';
import { PHOTO_DRAG_TYPE, insertPhoto, photoFromDrag } from '../photos/insert';
import { toast } from '../ui/toast';
import { COMPONENT_DRAG_TYPE, ICON_DRAG_TYPE } from './AssetsPanel';
import { CanvasNotice } from './CanvasNotice';
import { FloatingToolbar } from './FloatingToolbar';
import { ModifierHints } from './ModifierHints';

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
    event.dataTransfer.dropEffect = 'copy';
    // 按住 Alt 拖组件：停在实例上时描出那个实例，松手就把它换成这个组件（拖的时候读不到拖的是哪个组件，只看下面是不是实例）
    if (types.includes(COMPONENT_DRAG_TYPE)) {
      const target = event.altKey ? instanceUnder(editor, worldAt(event), null) : null;
      editor.setHover(target?.id ?? null);
      if (target) event.dataTransfer.dropEffect = 'link';
    }
  };

  /** 拖进来的图片放在松手的位置；拖进来的 .shiba 或 PDF 文件直接打开；从资源里拖来的组件在松手处放一个实例、图标放在松手处 */
  const onDrop = (event: DragEvent<HTMLDivElement>): void => {
    const icon = event.dataTransfer.getData(ICON_DRAG_TYPE);
    if (icon) {
      event.preventDefault();
      const box = event.currentTarget.getBoundingClientRect();
      const at = editor.screenToWorld(event.clientX - box.left, event.clientY - box.top);
      void import('./IconLibrary').then((m) => m.insertIconByName(editor, icon, at));
      return;
    }
    const photo = photoFromDrag(event.dataTransfer.getData(PHOTO_DRAG_TYPE));
    if (photo) {
      event.preventDefault();
      const at = worldAt(event);
      void insertPhoto(editor, photo, at).catch(() => toast(t('photos.insertFailed'), 'error'));
      return;
    }
    const componentId = event.dataTransfer.getData(COMPONENT_DRAG_TYPE);
    if (componentId) {
      event.preventDefault();
      const at = worldAt(event);
      editor.setHover(null);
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
    const box = event.currentTarget.getBoundingClientRect();
    const at = editor.screenToWorld(event.clientX - box.left, event.clientY - box.top);
    void placeImageFiles(editor, files.filter(isImageFile), at);
  };

  return (
    <div
      className="canvas-host"
      ref={ref}
      onDragOver={onDragOver}
      onDragLeave={() => editor.setHover(null)}
      onDrop={onDrop}
    >
      <CanvasNotice />
      <ModifierHints editor={editor} host={ref} />
      <FloatingToolbar />
    </div>
  );
}
