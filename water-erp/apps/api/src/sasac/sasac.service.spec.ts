import { Test } from '@nestjs/testing';
import { PrismaService } from '../prisma/prisma.service';
import { SASAC_ALL_SCOPE, SasacService, toBeijingIso } from './sasac.service';

const completeProject = {
  name: '钻机采购', purchaserName: '四川水发建设有限公司', purchaserCode: '915101002068004920',
  contact: '张三', category: '货物', method: '询比采购', publishForm: '公告公示',
  budgetAmount: 1000000, awardAmount: 900000, procurementDate: '2026-11-01', awardDate: '2026-11-20',
  centralized: '是', salePeriodOk: '是', salePeriodNote: '无', publicityPeriodOk: '是', publicityPeriodNote: '无',
  wonSupplierName: '某公司', wonSupplierCode: '915100000000000001', stage: '合同',
};
const none = { suppliers: [], orgTree: [] };
const ADMIN = { sub: 'u1', username: 'admin', name: '管理员' };

describe('SasacService 发布', () => {
  let service: SasacService;
  const prisma = {
    sasacPublishedSnapshot: { create: jest.fn(), findFirst: jest.fn(), findMany: jest.fn(), aggregate: jest.fn() },
    sasacOpenCredential: { findFirst: jest.fn(), findUnique: jest.fn(), create: jest.fn(), deleteMany: jest.fn(), update: jest.fn() },
    sasacOpenAccessLog: { create: jest.fn().mockResolvedValue({}), findMany: jest.fn(), deleteMany: jest.fn() },
  };
  beforeEach(async () => {
    const mod = await Test.createTestingModule({
      providers: [SasacService, { provide: PrismaService, useValue: prisma }],
    }).compile();
    service = mod.get(SasacService);
    Object.values(prisma).forEach((g) => Object.values(g as Record<string, jest.Mock>).forEach((m) => m.mockReset()));
    prisma.sasacOpenAccessLog.create.mockResolvedValue({});
  });

  it('publish：未完备且未确认 → 400 SASAC_INCOMPLETE，不落库', async () => {
    await expect(service.publish({ ...none, projects: [{ ...completeProject, awardDate: '' }] }, ADMIN))
      .rejects.toMatchObject({ status: 400, response: expect.objectContaining({ code: 'SASAC_INCOMPLETE' }) });
    expect(prisma.sasacPublishedSnapshot.create).not.toHaveBeenCalled();
  });

  it('publish：确认后落库，版本=同范围 max+1，操作人取显示名，时间转北京 ISO', async () => {
    prisma.sasacPublishedSnapshot.aggregate.mockResolvedValue({ _max: { version: 2 } });
    prisma.sasacPublishedSnapshot.create.mockImplementation(async ({ data }: any) => ({ id: 's1', ...data, publishedAt: new Date('2026-11-30T06:02:11Z') }));
    const r = await service.publish({ ...none, projects: [completeProject], confirmIncomplete: true }, ADMIN);
    expect(r).toEqual({ version: 3, publishedAt: '2026-11-30T14:02:11+08:00', incompleteCount: 0 });
    const data = prisma.sasacPublishedSnapshot.create.mock.calls[0][0].data;
    expect(data.scopeKey).toBe(SASAC_ALL_SCOPE);
    expect(data.publishedByName).toBe('管理员');
    expect((data.projects as unknown[]).slice(0, 1)[0]).not.toHaveProperty('id');
  });

  it('publish：公司范围与 ALL 的 scopeKey 隔离', async () => {
    prisma.sasacPublishedSnapshot.aggregate.mockResolvedValue({ _max: { version: null } });
    prisma.sasacPublishedSnapshot.create.mockImplementation(async ({ data }: any) => ({ id: 's2', ...data, publishedAt: new Date() }));
    await service.publish({ companyId: 'co-x', ...none, projects: [] }, ADMIN);
    expect(prisma.sasacPublishedSnapshot.aggregate).toHaveBeenCalledWith({ where: { scopeKey: 'co-x' }, _max: { version: true } });
    expect(prisma.sasacPublishedSnapshot.create.mock.calls[0][0].data).toMatchObject({ scopeKey: 'co-x', version: 1 });
  });

  it('publish：版本唯一冲突（P2002）重试一次', async () => {
    prisma.sasacPublishedSnapshot.aggregate
      .mockResolvedValueOnce({ _max: { version: 1 } })
      .mockResolvedValueOnce({ _max: { version: 2 } });
    prisma.sasacPublishedSnapshot.create
      .mockRejectedValueOnce(Object.assign(new Error('dup'), { code: 'P2002' }))
      .mockImplementation(async ({ data }: any) => ({ id: 's3', ...data, publishedAt: new Date() }));
    const r = await service.publish({ ...none, projects: [] }, ADMIN);
    expect(r.version).toBe(3);
    expect(prisma.sasacPublishedSnapshot.create).toHaveBeenCalledTimes(2);
  });

  it('latest / getSnapshot / listVersions：无数据 → null；有数据带行数统计', async () => {
    prisma.sasacPublishedSnapshot.findFirst.mockResolvedValue(null);
    expect(await service.latest()).toBeNull();
    expect(await service.getSnapshot(undefined)).toBeNull();

    const row = {
      id: 's4', scopeKey: SASAC_ALL_SCOPE, version: 1, publishedAt: new Date('2026-11-30T06:02:11Z'),
      publishedByName: '管理员', incompleteCount: 2,
      projects: [{ name: 'A' }], suppliers: [{ name: 'S1' }, { name: 'S2' }], orgTree: [],
    };
    prisma.sasacPublishedSnapshot.findFirst.mockResolvedValue(row);
    prisma.sasacPublishedSnapshot.findMany.mockResolvedValue([row]);
    expect(await service.latest()).toEqual({
      version: 1, publishedAt: '2026-11-30T14:02:11+08:00', publishedByName: '管理员', incompleteCount: 2,
      counts: { projects: 1, suppliers: 2, orgTree: 0 },
    });
    expect(await service.getSnapshot(undefined, 1)).toMatchObject({ version: 1, projects: [{ name: 'A' }] });
    expect(await service.listVersions()).toEqual({ versions: [{ version: 1, publishedAt: '2026-11-30T14:02:11+08:00', counts: { projects: 1, suppliers: 2, orgTree: 0 } }] });
  });

  it('check：incomplete 最多返回 500 条，counts 按行数', async () => {
    const projects = Array.from({ length: 600 }, () => ({ ...completeProject, awardDate: '' }));
    const r = await service.check({ ...none, projects });
    expect(r.incompleteCount).toBe(600);
    expect(r.incomplete).toHaveLength(500);
    expect(r.counts).toEqual({ projects: 600, suppliers: 0, orgTree: 0 });
  });

  it('accessLogs：limit 夹在 1..100，时间转北京 ISO；config 读 env', async () => {
    prisma.sasacOpenAccessLog.findMany.mockResolvedValue([
      { at: 0, ip: '10.0.0.1', method: 'GET', path: '/api/sasac/open/v1/extract', version: 1, rowCount: 3, statusCode: 200, durationMs: 12, createdAt: new Date('2026-11-30T06:02:11Z') },
    ]);
    await service.accessLogs(999);
    expect(prisma.sasacOpenAccessLog.findMany).toHaveBeenCalledWith({ orderBy: { createdAt: 'desc' }, take: 100 });
    await service.accessLogs(0);
    expect(prisma.sasacOpenAccessLog.findMany).toHaveBeenLastCalledWith({ orderBy: { createdAt: 'desc' }, take: 1 });
    expect((await service.accessLogs(20))[0]).toMatchObject({ at: '2026-11-30T14:02:11+08:00', rowCount: 3 });

    delete process.env.SASAC_OPEN_BASE_URL;
    expect(service.config()).toEqual({ baseUrl: '/api/sasac/open/v1' });
    process.env.SASAC_OPEN_BASE_URL = 'https://ssyc.scsfjt.com/api/sasac/open/v1';
    expect(service.config()).toEqual({ baseUrl: 'https://ssyc.scsfjt.com/api/sasac/open/v1' });
    delete process.env.SASAC_OPEN_BASE_URL;
  });

  it('recordAccess：写入失败不抛，warn 留痕', async () => {
    const warn = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
    prisma.sasacOpenAccessLog.create.mockRejectedValue(new Error('db down'));
    await expect(service.recordAccess({ appKey: 'k', method: 'GET', path: '/api/sasac/open/v1/extract', statusCode: 200, durationMs: 1 })).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith('国资监管访问日志写入失败: db down');
  });

  it('purgeAccessLogs：清理失败不抛，warn 留痕', async () => {
    const warn = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
    prisma.sasacOpenAccessLog.deleteMany.mockRejectedValue(new Error('db down'));
    await expect(service.purgeAccessLogs()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith('国资监管访问日志清理失败: db down');
  });

  it('purgeAccessLogs：按截止时间删除，有删除时记录条数', async () => {
    const log = jest.spyOn((service as any).logger, 'log').mockImplementation(() => undefined);
    prisma.sasacOpenAccessLog.deleteMany.mockResolvedValue({ count: 3 });
    await service.purgeAccessLogs();
    expect(prisma.sasacOpenAccessLog.deleteMany).toHaveBeenCalledWith({ where: { createdAt: { lt: expect.any(Date) } } });
    expect(log).toHaveBeenCalledWith('国资监管访问日志清理 3 条');
  });
});

describe('toBeijingIso', () => {
  it('UTC → 北京墙钟 +08:00', () => {
    expect(toBeijingIso(new Date('2026-11-30T06:02:11Z'))).toBe('2026-11-30T14:02:11+08:00');
    expect(toBeijingIso(new Date('2026-12-31T16:00:00Z'))).toBe('2027-01-01T00:00:00+08:00');
  });
});

describe('SasacService 凭证', () => {
  let service: SasacService;
  const prisma = {
    sasacPublishedSnapshot: { create: jest.fn(), findFirst: jest.fn(), findMany: jest.fn(), aggregate: jest.fn() },
    sasacOpenCredential: { findFirst: jest.fn(), findUnique: jest.fn(), create: jest.fn(), deleteMany: jest.fn(), update: jest.fn() },
    sasacOpenAccessLog: { create: jest.fn().mockResolvedValue({}), findMany: jest.fn(), deleteMany: jest.fn() },
  };
  // Jest 不加载 .env：凭证用例会调 sealPii/openPii，仅在本 describe 内提供 FIELD_ENC_SECRET（避免 dev 回退钥 console.warn 污染输出），结束后还原
  const prevSecret = process.env.FIELD_ENC_SECRET;
  beforeAll(() => { process.env.FIELD_ENC_SECRET = 'unit-test-field-enc-secret-0123456789abcd'; });
  afterAll(() => {
    if (prevSecret === undefined) delete process.env.FIELD_ENC_SECRET;
    else process.env.FIELD_ENC_SECRET = prevSecret;
  });
  beforeEach(async () => {
    const mod = await Test.createTestingModule({
      providers: [SasacService, { provide: PrismaService, useValue: prisma }],
    }).compile();
    service = mod.get(SasacService);
    Object.values(prisma).forEach((g) => Object.values(g as Record<string, jest.Mock>).forEach((m) => m.mockReset()));
    prisma.sasacOpenCredential.create.mockImplementation(async ({ data }: any) => ({ id: 'c1', ...data }));
  });

  it('createCredential：旧钥先删；appKey 24 位、appSecret 48 位 hex；库中为密文不含明文', async () => {
    prisma.sasacOpenCredential.deleteMany.mockResolvedValue({ count: 1 });
    const r = await service.createCredential({ sub: 'u1' });
    expect(r.appKey).toMatch(/^[0-9a-f]{24}$/);
    expect(r.appSecret).toMatch(/^[0-9a-f]{48}$/);
    expect(prisma.sasacOpenCredential.deleteMany).toHaveBeenCalledWith({});
    const data = prisma.sasacOpenCredential.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ appKey: r.appKey, createdBy: 'u1' });
    expect(data.appSecretEnc).toMatch(/^sm1:/);
    expect(data.appSecretEnc).not.toContain(r.appSecret);
  });

  it('findSecretByKey：解密返回明文并更新 lastUsedAt；未知 appKey → null', async () => {
    const r = await service.createCredential({ sub: 'u1' });
    const stored = prisma.sasacOpenCredential.create.mock.calls[0][0].data.appSecretEnc;
    prisma.sasacOpenCredential.findUnique.mockResolvedValue({ id: 'c1', appKey: r.appKey, appSecretEnc: stored });
    prisma.sasacOpenCredential.update.mockResolvedValue({});
    await expect(service.findSecretByKey(r.appKey)).resolves.toBe(r.appSecret);
    expect(prisma.sasacOpenCredential.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'c1' }, data: { lastUsedAt: expect.any(Date) } }));
    prisma.sasacOpenCredential.findUnique.mockResolvedValue(null);
    await expect(service.findSecretByKey('nope')).resolves.toBeNull();
  });

  it('getCredential：无 → null；有 → 脱敏视图（不带密文）', async () => {
    prisma.sasacOpenCredential.findFirst.mockResolvedValue(null);
    expect(await service.getCredential()).toBeNull();
    prisma.sasacOpenCredential.findFirst.mockResolvedValue({ appKey: 'k1', appSecretEnc: 'sm1:x', createdAt: new Date('2026-11-30T06:02:11Z'), lastUsedAt: null });
    expect(await service.getCredential()).toEqual({ appKey: 'k1', createdAt: '2026-11-30T14:02:11+08:00', lastUsedAt: null });
  });
});
