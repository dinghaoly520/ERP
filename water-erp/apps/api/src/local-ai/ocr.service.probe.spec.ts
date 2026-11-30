import { OcrService } from './ocr.service';

function mkService(urls: string) {
  // 只对 OCR_SERVICE_URL 给副本地址串，其余键返回调用方传入的默认值（=「未设」）。此前每个旋钮都读到
  // 地址串、各打一条「非法，回落默认」的 WARN——每次构造 13 条，是与断言无关的噪音
  return new OcrService({
    get: (key: string, def?: string) => (key === 'OCR_SERVICE_URL' ? urls : def),
  } as any);
}

describe('OcrService.probeReplicas', () => {
  it('逐副本返回可用性与延迟；失败副本 ok=false', async () => {
    const svc = mkService('http://a:8100,http://b:8100');
    const spy = jest.spyOn(global, 'fetch').mockImplementation(async (input: any) => {
      if (String(input).startsWith('http://a')) return { ok: true } as any;
      throw new Error('down');
    });
    const r = await svc.probeReplicas();
    spy.mockRestore();
    expect(r).toHaveLength(2);
    expect(r[0]).toMatchObject({ url: 'http://a:8100', ok: true });
    expect(r[0].latencyMs).toBeGreaterThanOrEqual(0);
    expect(r[1]).toMatchObject({ url: 'http://b:8100', ok: false });
  });

  it('携带 health 响应体的 online 段（ok 副本）', async () => {
    const svc = mkService('http://a:8100');
    const online = { enabled: true, level: 'degraded', concurrency: 8 };
    const spy = jest.spyOn(global, 'fetch').mockImplementation(async () => ({
      ok: true,
      json: async () => ({ online }),
      text: async () => '{}',
    } as any));
    const r = await svc.probeReplicas();
    spy.mockRestore();
    expect(r[0].online).toEqual(online);
  });

  it('health 体不可解析 / 缺 online 段 / 非 ok 副本 → online 省略、不抛错', async () => {
    const svc = mkService('http://a:8100,http://b:8100,http://c:8100');
    let n = 0;
    const spy = jest.spyOn(global, 'fetch').mockImplementation(async () => {
      n += 1;
      if (n === 1) return { ok: true, json: async () => { throw new Error('bad json'); } } as any; // 非 JSON 文本
      if (n === 2) return { ok: true, json: async () => ({}) } as any; // 缺 online 字段的 JSON
      return { ok: false, status: 500, json: async () => ({ online: { enabled: true, level: 'full', concurrency: 12 } }) } as any; // HTTP 500
    });
    const r = await svc.probeReplicas();
    spy.mockRestore();
    expect(r).toHaveLength(3);
    expect(r[0]).toMatchObject({ ok: true });
    expect(r[0].online).toBeUndefined();
    expect(r[1]).toMatchObject({ ok: true });
    expect(r[1].online).toBeUndefined();
    expect(r[2]).toMatchObject({ ok: false });
    expect(r[2].online).toBeUndefined();
  });
});
