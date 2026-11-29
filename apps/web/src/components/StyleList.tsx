import { ChevronDown, ChevronRight } from 'lucide-react';
import { useState, type DragEvent, type ReactNode } from 'react';
import type { Editor, StyleKind } from '@shiba/editor';

/** 拖样式调整顺序时 dataTransfer 里用的类型 */
const STYLE_DRAG_TYPE = 'application/x-shiba-style';

/** 样式名按最后一个"/"分成组名和自己的名字（"品牌/主色" → 组"品牌"、名字"主色"），和 Figma 一样 */
export function splitStyleName(name: string): { group: string | null; label: string } {
  const at = name.lastIndexOf('/');
  if (at <= 0 || at === name.length - 1) return { group: null, label: name };
  return { group: name.slice(0, at).trim(), label: name.slice(at + 1).trim() };
}

/** 改了组里一个样式的名字：没写"/"时留在原来的组里，写了就按写的来（可以换组、移出组） */
export function joinStyleName(group: string | null, typed: string): string {
  return group && !typed.includes('/') ? `${group}/${typed}` : typed;
}

/**
 * 资源面板里的一种样式列表：名字里带"/"的按组放在一起（组可以折叠），每一行可以拖到别的行前面调整顺序，
 * 拖到列表最后的空白处放到最后。row 画一行，label 是去掉组名的名字，rename 按组名拼回完整的名字再改
 */
export function StyleList<T extends { id: string; name: string }>(props: {
  editor: Editor;
  kind: StyleKind;
  items: readonly T[];
  row: (item: T, label: string, rename: (typed: string) => string) => ReactNode;
}): ReactNode {
  const { editor, kind, items } = props;
  const [over, setOver] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());

  // 按组放在一起，组的顺序按组里第一个样式出现的位置
  const groups: { name: string | null; items: T[] }[] = [];
  for (const item of items) {
    const { group } = splitStyleName(item.name);
    const found = groups.find((g) => g.name === group);
    if (found) found.items.push(item);
    else groups.push({ name: group, items: [item] });
  }

  const dragged = (event: DragEvent): string | null =>
    event.dataTransfer.types.includes(STYLE_DRAG_TYPE) ? event.dataTransfer.getData(STYLE_DRAG_TYPE) || '' : null;
  const drop = (event: DragEvent, before: string | null): void => {
    const id = dragged(event);
    setOver(null);
    if (id === null) return;
    event.preventDefault();
    event.stopPropagation();
    if (id) editor.commands.run('style.move', { kind, id, before });
  };
  const allowDrop = (event: DragEvent, id: string | null): void => {
    if (!event.dataTransfer.types.includes(STYLE_DRAG_TYPE)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    setOver(id);
  };
  const toggle = (name: string): void =>
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });

  return (
    <div
      className="style-list"
      onDragOver={(event) => allowDrop(event, '')}
      onDragLeave={() => setOver(null)}
      onDrop={(event) => drop(event, null)}
    >
      {groups.map((group) => {
        const closed = group.name !== null && collapsed.has(group.name);
        return (
          <div key={group.name ?? ''} className={group.name ? 'style-group' : undefined}>
            {group.name !== null && (
              <button
                type="button"
                className="style-group-head"
                aria-expanded={!closed}
                onClick={() => toggle(group.name!)}
              >
                {closed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
                <span className="style-group-name">{group.name}</span>
                <span className="asset-meta">{group.items.length}</span>
              </button>
            )}
            {!closed &&
              group.items.map((item) => {
                const { label } = splitStyleName(item.name);
                return (
                  <div
                    key={item.id}
                    className={`style-item${over === item.id ? ' is-drop-before' : ''}`}
                    draggable
                    onDragStart={(event) => {
                      event.dataTransfer.setData(STYLE_DRAG_TYPE, item.id);
                      event.dataTransfer.effectAllowed = 'move';
                    }}
                    onDragOver={(event) => {
                      event.stopPropagation();
                      allowDrop(event, item.id);
                    }}
                    onDrop={(event) => drop(event, item.id)}
                  >
                    {props.row(item, label, (typed) => joinStyleName(group.name, typed))}
                  </div>
                );
              })}
          </div>
        );
      })}
      {over === '' && <div className="style-drop-end" />}
    </div>
  );
}
