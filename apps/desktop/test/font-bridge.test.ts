import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseApplyPayload, startFontBridge, type ExternalFontApplyPayload } from '../src/font-bridge';

describe('font-bridge', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('校验并规范化外部字体应用请求', () => {
    expect(parseApplyPayload(null)).toBeNull();
    expect(parseApplyPayload({})).toBeNull();
    expect(parseApplyPayload({ familyEn: '   ' })).toBeNull();
    expect(
      parseApplyPayload({
        familyEn: 'Source Han Sans CN',
        familyZh: '思源黑体 CN',
        postscriptName: 'SourceHanSansCN-Bold',
        weight: 700,
        italic: false,
        filePath: 'C:\\Fonts\\SourceHanSansCN-Bold.otf',
      }),
    ).toEqual({
      familyEn: 'Source Han Sans CN',
      familyZh: '思源黑体 CN',
      postscriptName: 'SourceHanSansCN-Bold',
      weight: 700,
      italic: false,
      filePath: 'C:\\Fonts\\SourceHanSansCN-Bold.otf',
    });
  });

  it('要求正确令牌，支持健康检查、应用字体与读取文档字体，关闭后清理信息文件', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'shiba-font-bridge-'));
    dirs.push(dir);
    const infoFile = path.join(dir, 'font-bridge.json');
    const received: ExternalFontApplyPayload[] = [];

    const bridge = await startFontBridge({
      infoFile,
      applyFont: async (payload) => {
        received.push(payload);
        return { ok: true, code: 'applied', appliedFamily: payload.familyEn };
      },
      getDocumentFonts: async () => ({
        ok: true,
        documentName: 'demo.shiba',
        fonts: [{ family: 'Inter', styles: [] }],
      }),
    });

    try {
      expect(existsSync(infoFile)).toBe(true);
      const info = JSON.parse(readFileSync(infoFile, 'utf8')) as { port: number; token: string };
      expect(info.port).toBe(bridge.port);
      expect(info.token).toBe(bridge.token);

      const base = `http://127.0.0.1:${bridge.port}`;

      // 未带令牌拒绝
      const unauth = await fetch(`${base}/health`);
      expect(unauth.status).toBe(401);

      // 健康检查
      const health = await fetch(`${base}/health`, { headers: { 'X-Shiba-Token': bridge.token } });
      expect(health.status).toBe(200);
      expect(await health.json()).toEqual({ ok: true, app: 'ShibaDesign', version: 1 });

      // 应用字体
      const apply = await fetch(`${base}/apply-font`, {
        method: 'POST',
        headers: { 'X-Shiba-Token': bridge.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ familyEn: 'Noto Sans SC', weight: 700, italic: false }),
      });
      expect(apply.status).toBe(200);
      expect(await apply.json()).toEqual({ ok: true, code: 'applied', appliedFamily: 'Noto Sans SC' });
      expect(received).toHaveLength(1);
      expect(received[0]?.familyEn).toBe('Noto Sans SC');

      // 无效请求体返回 400
      const bad = await fetch(`${base}/apply-font`, {
        method: 'POST',
        headers: { 'X-Shiba-Token': bridge.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(bad.status).toBe(400);

      // 读取文档字体
      const docFonts = await fetch(`${base}/document-fonts`, { headers: { 'X-Shiba-Token': bridge.token } });
      expect(docFonts.status).toBe(200);
      expect(await docFonts.json()).toEqual({
        ok: true,
        documentName: 'demo.shiba',
        fonts: [{ family: 'Inter', styles: [] }],
      });
    } finally {
      await bridge.close();
    }
    expect(existsSync(infoFile)).toBe(false);
  });
});
