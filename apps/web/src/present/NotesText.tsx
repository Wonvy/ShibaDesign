import type { ReactNode } from 'react';
import { parseInline, parseNotes } from './notes-format';

/** 一行带格式的字：粗体、斜体、删除线 */
function Inline({ text }: { text: string }): ReactNode {
  return parseInline(text).map((span, i) => {
    let node: ReactNode = span.text;
    if (span.strike) node = <s>{node}</s>;
    if (span.italic) node = <em>{node}</em>;
    if (span.bold) node = <strong>{node}</strong>;
    return <span key={i}>{node}</span>;
  });
}

/** 按简单格式显示的备注（见 notes-format.ts）：段落、小标题、项目列表、编号列表 */
export function NotesText({ text }: { text: string }): ReactNode {
  return parseNotes(text).map((block, i) => {
    if (block.type === 'h') {
      return (
        <h4 key={i} className="notes-heading">
          <Inline text={block.text} />
        </h4>
      );
    }
    if (block.type === 'ul' || block.type === 'ol') {
      const items = block.items.map((item, k) => (
        <li key={k}>
          <Inline text={item} />
        </li>
      ));
      return block.type === 'ul' ? (
        <ul key={i} className="notes-list">
          {items}
        </ul>
      ) : (
        <ol key={i} className="notes-list" start={block.start}>
          {items}
        </ol>
      );
    }
    return (
      <p key={i} className="notes-paragraph">
        {block.lines.map((line, k) => (
          <span key={k}>
            {k > 0 && <br />}
            <Inline text={line} />
          </span>
        ))}
      </p>
    );
  });
}
