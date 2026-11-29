import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useEditorState } from '../editor/context';

/** 提示停留多久，毫秒 */
const NOTICE_MS = 2600;

/**
 * 画布底部的一句提示（编辑器的 notice，比如直接选择工具里拖矩形的锚点时"已转成路径"）：出来一会儿自己消失。
 * 和拖动时的修饰键提示在同一个位置，拖动时修饰键提示盖在上面
 */
export function CanvasNotice(): ReactNode {
  const { t } = useTranslation();
  const notice = useEditorState((s) => s.notice);
  const [shown, setShown] = useState<string | null>(null);
  useEffect(() => {
    if (!notice) return;
    setShown(notice.id);
    const timer = setTimeout(() => setShown(null), NOTICE_MS);
    return () => clearTimeout(timer);
  }, [notice]);
  if (!shown) return null;
  return (
    <div className="canvas-notice" role="status">
      {t(`notice.${shown}`)}
    </div>
  );
}
