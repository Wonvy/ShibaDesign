import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { DocStore, createNode, rgba, solid, type SceneNode } from '@shiba/core';
import {
  PdfString,
  PdfWriter,
  embedShibaInSvg,
  extractShibaFromPdf,
  extractShibaFromPptx,
  extractShibaFromPsd,
  extractShibaFromSvg,
  importPptx,
  importPsd,
  importSvg,
  packShiba,
  pdfDate,
  pdfName,
  unpackShiba,
  writePptx,
  writePsd,
} from '../src';

function sampleShiba(): Uint8Array {
  const store = DocStore.create();
  const add = <T extends SceneNode>(node: T): T => store.transact('add', (tx) => tx.create(node)) as T;
  const on = (parent: string) => ({ parent, index: store.indexOnTop(parent), seq: 1 });
  const board = add(
    createNode('artboard', {
      ...on(store.root.id),
      name: '主画板',
      size: [600, 400],
      fill: solid(rgba(1, 1, 1)),
      deck: null,
    }),
  );
  const frame = add(
    createNode('frame', {
      ...on(board.id),
      name: '自动布局卡片',
      size: [240, 120],
      clip: true,
      fill: solid(rgba(1, 1, 1)),
      stroke: null,
      cornerRadius: 12,
      layout: {
        direction: 'horizontal',
        gap: 12,
        padding: [16, 16, 16, 16],
        align: 'center',
        justify: 'start',
        sizing: { h: 'fixed', v: 'fixed' },
      },
    }),
  );
  add(
    createNode('rect', {
      ...on(frame.id),
      name: '圆角按钮',
      size: [100, 40],
      cornerRadius: 12,
      fill: solid(rgba(0.2, 0.5, 1)),
      stroke: null,
    }),
  );
  return packShiba({ document: store.toJSON(), assets: [] });
}

describe('兼容格式内嵌 .shiba 源数据', () => {
  it('SVG：嵌入后可无损还原，且原 SVG 仍能正常解析；外部修改 SVG 后自动退回常规解析', async () => {
    const shiba = sampleShiba();
    const rawSvg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="50" height="50" fill="#ff0000"/></svg>';
    const embedded = embedShibaInSvg(rawSvg, shiba);
    const bytes = strToU8(embedded);

    // 未改动：能提取出完全一致的 .shiba
    const extracted = extractShibaFromSvg(bytes);
    expect(extracted).not.toBeNull();
    const unpacked = unpackShiba(extracted!);
    expect(Object.values(unpacked.document.nodes).some((n) => n.name === '自动布局卡片')).toBe(true);

    // 换行符转成 CRLF（常见于跨系统传输）仍能提取
    const crlfBytes = strToU8(embedded.replace(/\n/g, '\r\n'));
    expect(extractShibaFromSvg(crlfBytes)).not.toBeNull();

    // 标准 SVG 导入器仍能正常解析，不报错
    const imported = await importSvg(bytes);
    expect(imported.report.objects).toBeGreaterThanOrEqual(1);

    // 外部工具改了 SVG 里的颜色：指纹不再匹配，必须返回 null（让外部改动生效）
    const edited = strToU8(embedded.replace('#ff0000', '#00ff00'));
    expect(extractShibaFromSvg(edited)).toBeNull();
  });

  it('PDF / AI：Catalog /PieceInfo /ShibaDesign 往返无损，外部修改 ID 或增量追加后自动失效', () => {
    const shiba = sampleShiba();
    const writer = new PdfWriter();
    const pagesRef = writer.add({ Type: pdfName('Pages'), Kids: [], Count: 0 });
    const docId = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
    const dataRef = writer.stream(
      { Type: pdfName('EmbeddedFile'), Subtype: pdfName('application/vnd.shibadesign') },
      shiba,
      { compress: false },
    );
    const catalogRef = writer.add({
      Type: pdfName('Catalog'),
      Pages: pagesRef,
      PieceInfo: {
        ShibaDesign: {
          LastModified: pdfDate(new Date('2026-12-07T00:00:00Z')),
          Private: {
            Version: 1,
            DocId: new PdfString(docId),
            Data: dataRef,
          },
        },
      },
    });
    const pdfBytes = writer.finish(catalogRef, undefined, docId);

    const extracted = extractShibaFromPdf(pdfBytes);
    expect(extracted).not.toBeNull();
    expect(Object.values(unpackShiba(extracted!).document.nodes).some((n) => n.name === '自动布局卡片')).toBe(true);

    // 模拟外部工具改写了 trailer 的第二个 ID：必须拒绝旧源数据
    const text = Array.from(pdfBytes, (b) => String.fromCharCode(b)).join('');
    const idHex = '0102030405060708090a0b0c0d0e0f10';
    const modifiedIdText = text.replace(`<${idHex}> <${idHex}>`, `<${idHex}> <ffffffffffffffffffffffffffffffff>`);
    expect(modifiedIdText).not.toBe(text);
    expect(extractShibaFromPdf(Uint8Array.from(modifiedIdText, (c) => c.charCodeAt(0)))).toBeNull();

    // 模拟外部工具追加了带 /Prev 的增量更新：必须拒绝旧源数据
    const incremental = Uint8Array.from(
      `${text}xref\n0 1\n0000000000 65535 f \ntrailer\n<</Size 1 /Root ${catalogRef.id} 0 R /Prev 10 /ID [<${idHex}> <${idHex}>]>>\nstartxref\n${pdfBytes.length}\n%%EOF\n`,
      (c) => c.charCodeAt(0),
    );
    expect(extractShibaFromPdf(incremental)).toBeNull();
  });

  it('PPTX：包内嵌入源数据符合 OPC 关系与 Content_Types，可无损还原；改过幻灯片 XML 后自动失效', async () => {
    const shiba = sampleShiba();
    const pptxBytes = writePptx({
      title: '演示稿',
      width: 960,
      height: 540,
      slides: [
        {
          name: '第 1 页',
          elements: [
            {
              kind: 'shape',
              name: '标题框',
              xfrm: { x: 40, y: 40, w: 300, h: 80 },
              geometry: { kind: 'rect' },
              fill: { kind: 'solid', color: rgba(0.1, 0.3, 0.8) },
            },
          ],
        },
      ],
      shibaSource: shiba,
    });

    // 检查 OPC 登记
    const entries = unzipSync(pptxBytes);
    expect(strFromU8(entries['[Content_Types].xml']!)).toContain('/ppt/shiba/document.shiba');
    expect(strFromU8(entries['ppt/_rels/presentation.xml.rels']!)).toContain('shiba/document.shiba');

    // 未改动：无损还原
    const extracted = extractShibaFromPptx(pptxBytes);
    expect(extracted).not.toBeNull();
    expect(Object.values(unpackShiba(extracted!).document.nodes).some((n) => n.name === '自动布局卡片')).toBe(true);

    // 常规 PPTX 导入仍正常
    const imported = await importPptx(pptxBytes);
    expect(imported.report.slides).toBe(1);

    // 模拟 PowerPoint 修改了 slide1.xml：指纹失效，返回 null
    const editedEntries = { ...entries };
    editedEntries['ppt/slides/slide1.xml'] = strToU8(`${strFromU8(entries['ppt/slides/slide1.xml']!)} `);
    expect(extractShibaFromPptx(zipSync(editedEntries))).toBeNull();
  });

  it('PSD：写入图像资源块 4050 可无损还原且不破坏分层解析；外部改动图层/像素后自动失效', async () => {
    const shiba = sampleShiba();
    const w = 16;
    const h = 16;
    const rgbaPixels = new Uint8Array(w * h * 4);
    rgbaPixels.fill(255);

    const psdBytes = writePsd({
      width: w,
      height: h,
      mergedRgba: rgbaPixels,
      layers: [
        {
          name: '背景方块',
          top: 0,
          left: 0,
          bottom: h,
          right: w,
          rgba: rgbaPixels,
          blendMode: 'normal',
          opacity: 1,
        },
      ],
      shibaSource: shiba,
    });

    const extracted = extractShibaFromPsd(psdBytes);
    expect(extracted).not.toBeNull();
    expect(Object.values(unpackShiba(extracted!).document.nodes).some((n) => n.name === '自动布局卡片')).toBe(true);

    // 常规 PSD 导入仍正常
    const imported = await importPsd(psdBytes);
    expect(imported.report.layers).toBeGreaterThanOrEqual(1);

    // 外部修改 PSD 像素区最后 1 个字节：指纹失效，返回 null
    const tampered = psdBytes.slice();
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0xff;
    expect(extractShibaFromPsd(tampered)).toBeNull();
  });

  it('不可信或损坏输入一律返回 null，不抛错', () => {
    const junk = [new Uint8Array(0), strToU8('not a valid file'), new Uint8Array(128).fill(0xaa)];
    for (const data of junk) {
      expect(extractShibaFromPdf(data)).toBeNull();
      expect(extractShibaFromSvg(data)).toBeNull();
      expect(extractShibaFromPptx(data)).toBeNull();
      expect(extractShibaFromPsd(data)).toBeNull();
    }
  });
});
