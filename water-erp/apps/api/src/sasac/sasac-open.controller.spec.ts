import type { Request } from 'express';
import { SasacOpenController } from './sasac-open.controller';
import type { SasacSnapshotView } from './sasac.service';

const BASE = '/api/sasac/open/v1';

/** 最小请求桩：只提供控制器读的 method / path / ip / header */
function fakeReq(path: string): Request {
  return { method: 'GET', path, ip: '10.0.0.1', header: (n: string) => ({ 'x-app-key': 'k1' })[n] } as unknown as Request;
}

const SNAP: SasacSnapshotView = {
  version: 7,
  publishedAt: '2026-11-30T14:02:11+08:00',
  projects: [{ name: '钻机采购' }],
  suppliers: [{ name: '某公司' }, { name: '另一家公司' }],
  orgTree: [{ creditCode: '915100000000000001' }],
};

const VERSION_NOT_FOUND = { status: 404, response: expect.objectContaining({ code: 'SASAC_VERSION_NOT_FOUND' }) };

describe('SasacOpenController', () => {
  let ctl: SasacOpenController;
  const sasac = { getSnapshot: jest.fn(), listVersions: jest.fn(), recordAccess: jest.fn() };
  beforeEach(() => {
    ctl = new SasacOpenController(sasac as never);
    sasac.getSnapshot.mockReset().mockResolvedValue(null);
    sasac.listVersions.mockReset().mockResolvedValue({ versions: [] });
    sasac.recordAccess.mockReset().mockResolvedValue(undefined);
  });

  it.each(['abc', '01', '2147483648', '99999999999', '1.0', '+1', '1e3', '0x10'])(
    'byVersion(%j)：格式/越界 → 404 SASAC_VERSION_NOT_FOUND，不查库、落一条 404 访问日志',
    async (raw) => {
      await expect(ctl.byVersion(fakeReq(`${BASE}/versions/${raw}`), raw, undefined)).rejects.toMatchObject(VERSION_NOT_FOUND);
      expect(sasac.getSnapshot).not.toHaveBeenCalled();
      expect(sasac.recordAccess).toHaveBeenCalledTimes(1);
      expect(sasac.recordAccess.mock.calls[0][0]).toMatchObject({
        appKey: 'k1', ip: '10.0.0.1', method: 'GET', path: `${BASE}/versions/${raw}`, statusCode: 404, durationMs: expect.any(Number),
      });
    },
  );

  it('byVersion：格式合法但查无此版 → 404 SASAC_VERSION_NOT_FOUND + 404 访问日志', async () => {
    await expect(ctl.byVersion(fakeReq(`${BASE}/versions/7`), '7', 'co-1')).rejects.toMatchObject(VERSION_NOT_FOUND);
    expect(sasac.getSnapshot).toHaveBeenCalledWith('co-1', 7);
    expect(sasac.recordAccess).toHaveBeenCalledTimes(1);
    expect(sasac.recordAccess.mock.calls[0][0]).toMatchObject({ path: `${BASE}/versions/7`, statusCode: 404 });
  });

  it('byVersion：命中 → 只回 { version, publishedAt, projects, suppliers, orgTree }，落 200 日志（version + rowCount=三表总行数）', async () => {
    sasac.getSnapshot.mockResolvedValue(SNAP);
    const r = await ctl.byVersion(fakeReq(`${BASE}/versions/7`), '7', undefined);
    expect(r).toEqual(SNAP);
    expect(Object.keys(r).sort()).toEqual(['orgTree', 'projects', 'publishedAt', 'suppliers', 'version']);
    expect(sasac.getSnapshot).toHaveBeenCalledWith(undefined, 7);
    expect(sasac.recordAccess).toHaveBeenCalledTimes(1);
    expect(sasac.recordAccess.mock.calls[0][0]).toMatchObject({
      appKey: 'k1', ip: '10.0.0.1', path: `${BASE}/versions/7`, version: 7, rowCount: 4, statusCode: 200, durationMs: expect.any(Number),
    });
  });

  it('extract：尚未发布 → 404 SASAC_NOT_PUBLISHED + 404 访问日志', async () => {
    await expect(ctl.extract(fakeReq(`${BASE}/extract`), undefined)).rejects.toMatchObject({
      status: 404, response: expect.objectContaining({ code: 'SASAC_NOT_PUBLISHED' }),
    });
    expect(sasac.getSnapshot).toHaveBeenCalledWith(undefined, undefined);
    expect(sasac.recordAccess).toHaveBeenCalledTimes(1);
    expect(sasac.recordAccess.mock.calls[0][0]).toMatchObject({ appKey: 'k1', ip: '10.0.0.1', path: `${BASE}/extract`, statusCode: 404 });
  });

  it('versions：回版本列表并落 200 日志（version=最新版，rowCount=版本数）', async () => {
    sasac.listVersions.mockResolvedValue({ versions: [{ version: 3, publishedAt: 'x', counts: {} }, { version: 2, publishedAt: 'y', counts: {} }] });
    const r = await ctl.versions(fakeReq(`${BASE}/versions`), 'co-1');
    expect(r.versions).toHaveLength(2);
    expect(sasac.listVersions).toHaveBeenCalledWith('co-1');
    expect(sasac.recordAccess).toHaveBeenCalledTimes(1);
    expect(sasac.recordAccess.mock.calls[0][0]).toMatchObject({
      appKey: 'k1', ip: '10.0.0.1', path: `${BASE}/versions`, version: 3, rowCount: 2, statusCode: 200, durationMs: expect.any(Number),
    });
  });

  it('companyId 重复出现（?companyId=a&companyId=b → Express 解析为数组）→ 只取首个，不把数组透传给服务层', async () => {
    sasac.getSnapshot.mockResolvedValue(SNAP);
    await ctl.extract(fakeReq(`${BASE}/extract`), ['co-a', 'co-b']);
    await ctl.versions(fakeReq(`${BASE}/versions`), ['co-a', 'co-b']);
    await ctl.byVersion(fakeReq(`${BASE}/versions/7`), '7', ['co-a', 'co-b']);
    expect(sasac.getSnapshot.mock.calls.map((c) => c[0])).toEqual(['co-a', 'co-a']);
    expect(sasac.listVersions).toHaveBeenCalledWith('co-a');
    // 单值 / 缺省不受影响
    await ctl.extract(fakeReq(`${BASE}/extract`), 'co-1');
    await ctl.extract(fakeReq(`${BASE}/extract`), undefined);
    expect(sasac.getSnapshot.mock.calls.slice(2).map((c) => c[0])).toEqual(['co-1', undefined]);
  });
});
