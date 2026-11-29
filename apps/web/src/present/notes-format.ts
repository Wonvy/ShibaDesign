/**
 * 演讲者备注的简单格式，借 Markdown 的一小部分：**粗体**、*斜体*、~~删除线~~，
 * 以"- "或"* "开头的行是项目列表，以"1. "这样开头的是编号列表，以"# "开头的是小标题。
 * 备注照旧存成纯文字（旧文件不用改，别的地方照样能读），只在演讲者视图里按格式显示。
 * 只认这几样，别的字照原样显示；文字从来不当 HTML 用，备注里写什么都不会变成网页里的代码
 */

export interface NoteSpan {
  text: string;
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
}

export type NoteBlock =
  | { type: 'p'; lines: string[] }
  | { type: 'h'; text: string }
  | { type: 'ul'; items: string[] }
  | { type: 'ol'; items: string[]; start: number };

const BULLET = /^\s*[-*•]\s+(.*)$/;
const NUMBERED = /^\s*(\d{1,4})[.)、]\s+(.*)$/;
const HEADING = /^\s*#{1,3}\s+(.*)$/;

/** 按行分成段落、小标题、列表。空行分开段落；列表接着的几行是同一个列表 */
export function parseNotes(text: string): NoteBlock[] {
  const blocks: NoteBlock[] = [];
  let last: NoteBlock | undefined;
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    const heading = HEADING.exec(line);
    const bullet = BULLET.exec(line);
    const numbered = NUMBERED.exec(line);
    if (heading) {
      last = { type: 'h', text: heading[1]! };
      blocks.push(last);
    } else if (bullet) {
      if (last?.type === 'ul') last.items.push(bullet[1]!);
      else {
        last = { type: 'ul', items: [bullet[1]!] };
        blocks.push(last);
      }
    } else if (numbered) {
      if (last?.type === 'ol') last.items.push(numbered[2]!);
      else {
        last = { type: 'ol', items: [numbered[2]!], start: Number(numbered[1]) };
        blocks.push(last);
      }
    } else if (line.trim() === '') {
      last = undefined;
    } else if (last?.type === 'p') {
      last.lines.push(line);
    } else {
      last = { type: 'p', lines: [line] };
      blocks.push(last);
    }
  }
  return blocks;
}

const MARKS: { open: string; key: 'bold' | 'italic' | 'strike' }[] = [
  { open: '**', key: 'bold' },
  { open: '~~', key: 'strike' },
  { open: '*', key: 'italic' },
];

/** 一行里的粗体、斜体、删除线（可以套着用，比如 **粗体里的 *斜体***）。没配上对的标记照原样留着 */
export function parseInline(text: string, style: Omit<NoteSpan, 'text'> = {}): NoteSpan[] {
  const out: NoteSpan[] = [];
  let rest = text;
  while (rest.length > 0) {
    // 找最早出现、后面有配对的标记
    let best: { at: number; end: number; mark: (typeof MARKS)[number] } | null = null;
    for (const mark of MARKS) {
      let at = rest.indexOf(mark.open);
      while (at >= 0) {
        // 单个 * 不能是 ** 的一半
        const double = mark.open === '*' && (rest[at + 1] === '*' || rest[at - 1] === '*');
        let end = double ? -1 : rest.indexOf(mark.open, at + mark.open.length + 1);
        // "***"：粗体在最后两个星号处收尾，前面那个留给里面的斜体
        while (mark.open === '**' && end > 0 && rest[end + 2] === '*') end += 1;
        const validEnd =
          end > at + mark.open.length && !(mark.open === '*' && (rest[end + 1] === '*' || rest[end - 1] === '*'));
        if (!double && validEnd) {
          if (!best || at < best.at) best = { at, end, mark };
          break;
        }
        at = rest.indexOf(mark.open, at + 1);
      }
    }
    if (!best) {
      out.push({ text: rest, ...style });
      break;
    }
    if (best.at > 0) out.push({ text: rest.slice(0, best.at), ...style });
    const inner = rest.slice(best.at + best.mark.open.length, best.end);
    out.push(...parseInline(inner, { ...style, [best.mark.key]: true }));
    rest = rest.slice(best.end + best.mark.open.length);
  }
  return out;
}

/** 编辑时的格式按钮：给选中的字两头加上标记（已经加着时去掉），返回新的文字和选区 */
export function toggleWrap(
  text: string,
  start: number,
  end: number,
  marker: string,
): { text: string; start: number; end: number } {
  const before = text.slice(0, start);
  const selected = text.slice(start, end);
  const after = text.slice(end);
  if (before.endsWith(marker) && after.startsWith(marker)) {
    return {
      text: before.slice(0, -marker.length) + selected + after.slice(marker.length),
      start: start - marker.length,
      end: end - marker.length,
    };
  }
  return { text: before + marker + selected + marker + after, start: start + marker.length, end: end + marker.length };
}

/** 编辑时的列表按钮：选中的几行（没选时是光标所在的行）开头加上"- "或者"1. "这样的编号，都已经是这种列表时去掉 */
export function toggleList(
  text: string,
  start: number,
  end: number,
  kind: 'ul' | 'ol',
): { text: string; start: number; end: number } {
  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  const nextBreak = text.indexOf('\n', Math.max(end - (end > start && text[end - 1] === '\n' ? 1 : 0), start));
  const lineEnd = nextBreak < 0 ? text.length : nextBreak;
  const lines = text.slice(lineStart, lineEnd).split('\n');
  const pattern = kind === 'ul' ? BULLET : NUMBERED;
  const all = lines.every((line) => pattern.test(line));
  const changed = lines.map((line, i) => {
    const plain = line.replace(BULLET, '$1').replace(NUMBERED, '$2');
    if (all) return plain;
    return kind === 'ul' ? `- ${plain}` : `${i + 1}. ${plain}`;
  });
  const block = changed.join('\n');
  return {
    text: text.slice(0, lineStart) + block + text.slice(lineEnd),
    start: lineStart,
    end: lineStart + block.length,
  };
}
