import { describe, expect, it } from 'vitest';
import { validateDocument, type SceneNode } from '@shiba/core';
import { importPdf, isAiPlaceholder, sniffAiFile } from '../src';
import { environment, makePdf, stream, type PageSpec } from './pdf-fixtures';

/**
 * 打开 Illustrator 的 .ai 文件。手边没有 Illustrator，测试用的文件照着 Illustrator 存的样子手写：
 * 页面字典里挂着 /PieceInfo /Illustrator，私有数据（AIPrivateData）是一段画不出来的二进制，每个画板一页。
 */

const encoder = new TextEncoder();

function bytesOf(...parts: (string | number[])[]): Uint8Array {
  const chunks = parts.map((part) => (typeof part === 'string' ? encoder.encode(part) : new Uint8Array(part)));
  const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

const helvetica = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';

/** Illustrator 存进 PDF 里的私有数据：PDF 阅读器不画它，我们也不该被它绊倒 */
const ILLUSTRATOR_OBJECTS: Record<string, string | Uint8Array> = {
  helvetica,
  aiInfo: "<< /LastModified (D:20261130120000+08'00') /Private {aiPrivate} >>",
  aiPrivate:
    '<< /AIMetaData {aiMeta} /AIPrivateData1 {aiData} /ContainerVersion 12 /CreatorVersion 28 ' +
    '/NumBlock 1 /RoundtripStreamType 2 /RoundtripVersion 24 >>',
  aiMeta: stream('', '%!PS-Adobe-3.0\n%%Creator: Adobe Illustrator(R) 24.0\n%%AI8_CreatorVersion: 28.0.0\n'),
  aiData: stream('', bytesOf('%AI24_ZStandard_Data', [0x28, 0xb5, 0x2f, 0xfd, 0, 0x58, 0xff, 0x00, 0x13, 0x37])),
};

const PIECE_INFO = "/PieceInfo << /Illustrator {aiInfo} >> /LastModified (D:20261130120000+08'00')";

/** Illustrator 印在没带 PDF 内容的文件里的那段话（英文版），一行一句 */
const PLACEHOLDER_LINES = [
  'This is an Adobe\\256 Illustrator\\256 File that was',
  'saved without PDF Content.',
  'To place or open this file in other',
  'applications, it should be re-saved from',
  'Adobe Illustrator with the "Create PDF',
  'Compatible File" option turned on. This',
  'option is in the Illustrator Native Format',
  'Options dialog box, which appears when',
  'saving an Adobe Illustrator file using the',
  'Save As command.',
];

function textPage(lines: string[], extra = ''): string {
  const shown = lines.map((line, i) => `1 0 0 1 36 ${560 - i * 16} Tm (${line}) Tj`).join('\n');
  return `BT /F1 12 Tf\n${shown}\nET${extra}`;
}

async function convert(pages: PageSpec[]) {
  const result = await importPdf(environment, makePdf(pages, ILLUSTRATOR_OBJECTS));
  validateDocument(result.document);
  const nodes = Object.values(result.document.nodes);
  const childrenOf = (id: string): SceneNode[] =>
    nodes.filter((n) => n.parent === id).sort((a, b) => (a.index < b.index ? -1 : 1));
  return { ...result, nodes, boards: childrenOf(result.document.rootId), childrenOf };
}

describe('.ai 文件：看文件头', () => {
  it('PDF 兼容的 .ai 按 PDF 打开，文件头前面有几个别的字节也认', () => {
    expect(sniffAiFile(bytesOf('%PDF-1.6\n%\xe2\xe3\xcf\xd3\n1 0 obj'))).toBe('pdf');
    expect(sniffAiFile(bytesOf('\n\n   %PDF-1.4\n'))).toBe('pdf');
    // 超出前 1024 个字节的不算（pdf.js 也不认）
    expect(sniffAiFile(bytesOf(' '.repeat(1100), '%PDF-1.4\n'))).toBe('unknown');
  });

  it('老的 PostScript 格式：文本开头的和 DOS 下的 EPS 二进制头', () => {
    expect(sniffAiFile(bytesOf('%!PS-Adobe-3.0 \n%%Creator: Adobe Illustrator(R) 8.0\n'))).toBe('postscript');
    expect(sniffAiFile(bytesOf('%!PS-Adobe-2.0 EPSF-1.2\n%%Creator:Adobe Illustrator(TM) 1.0b2-\n'))).toBe(
      'postscript',
    );
    expect(sniffAiFile(bytesOf([0xc5, 0xd0, 0xd3, 0xc6, 0x1e, 0, 0, 0], '%!PS-Adobe-3.1 EPSF-3.0\n'))).toBe(
      'postscript',
    );
  });

  it('都不是的：空文件、改了扩展名的图片、太短的', () => {
    expect(sniffAiFile(new Uint8Array(0))).toBe('unknown');
    expect(sniffAiFile(bytesOf([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe('unknown');
    expect(sniffAiFile(bytesOf([0xc5, 0xd0]))).toBe('unknown');
    expect(sniffAiFile(bytesOf('%!PS'))).toBe('unknown');
  });
});

describe('.ai 文件：按 PDF 打开', () => {
  it('每个画板一页，变成画板和能改的对象，私有数据不影响', async () => {
    const result = await convert([
      { content: '1 0 0 rg 20 20 100 60 re f', size: [400, 300], extra: PIECE_INFO },
      {
        content: textPage(['Second artboard']) + '\n0 0 1 RG 4 w 10 10 m 190 90 l S',
        resources: '/Font << /F1 {helvetica} >>',
        size: [200, 100],
        extra: PIECE_INFO,
      },
    ]);
    expect(result.report.pages).toBe(2);
    expect(result.boards.map((board) => board.type)).toEqual(['artboard', 'artboard']);
    expect(result.boards.map((board) => [...board.size])).toEqual([
      [400, 300],
      [200, 100],
    ]);
    const first = result.childrenOf(result.boards[0]!.id);
    expect(first).toHaveLength(1);
    expect(first[0]!.type).toBe('rect');
    const second = result.childrenOf(result.boards[1]!.id);
    expect(second.map((node) => node.type).sort()).toEqual(['path', 'text']);
    expect(isAiPlaceholder(result.document)).toBe(false);
  });

  it('没勾"PDF 兼容"存的：认得出只有那一页说明', async () => {
    const result = await convert([
      {
        content: textPage(PLACEHOLDER_LINES),
        resources: '/Font << /F1 {helvetica} >>',
        size: [612, 792],
        extra: PIECE_INFO,
      },
    ]);
    const texts = result.nodes.filter((node) => node.type === 'text');
    expect(texts.length).toBeGreaterThan(0);
    expect(isAiPlaceholder(result.document)).toBe(true);
  });

  it('只有字、但同时说到 Illustrator 和 PDF 才算；有图形、有两个画板的不算', async () => {
    const resources = '/Font << /F1 {helvetica} >>';
    const onlyIllustrator = await convert([{ content: textPage(['Made with Adobe Illustrator']), resources }]);
    expect(isAiPlaceholder(onlyIllustrator.document)).toBe(false);

    const withShape = await convert([
      { content: textPage(PLACEHOLDER_LINES, '\n0 g 0 0 50 50 re f'), resources, size: [612, 792] },
    ]);
    expect(isAiPlaceholder(withShape.document)).toBe(false);

    const twoBoards = await convert([
      { content: textPage(PLACEHOLDER_LINES), resources, size: [612, 792] },
      { content: textPage(PLACEHOLDER_LINES), resources, size: [612, 792] },
    ]);
    expect(isAiPlaceholder(twoBoards.document)).toBe(false);
  });
});
