import { Test } from '@nestjs/testing';
import { sealPii } from '../common/crypto/sm-field-crypto';
import { NotificationService } from '../notification/notification.service';
import { PrismaService } from '../prisma/prisma.service';
import { ProcurementsService } from '../procurements/procurements.service';
import { SasacShuiliExtractService } from './sasac-shuili.extract';
import { SASAC_ALL_SCOPE, SasacService, toBeijingIso } from './sasac.service';

/** 自动发布的协作者：全量提取（已含补录值）与管理员通知 */
const procurements = { sasacExtract: jest.fn() };
const notification = { sendToRole: jest.fn().mockResolvedValue(undefined) };
/** 水利厅提取协作者：设置 + 三张表重组（本文件只验证派发，重组逻辑见 sasac-shuili.extract.spec.ts） */
const shuili = {
  settings: jest.fn(),
  extract: jest.fn(),
};

const completeProject = {
  name: '钻机采购', purchaserName: '四川水发建设有限公司', purchaserCode: '915101002068004920',
  contact: '张三', category: '货物', method: '询比采购', publishForm: '公告公示',
  budgetAmount: 1000000, awardAmount: 900000, procurementDate: '2026-11-01', awardDate: '2026-11-20',
  centralized: '是', salePeriodOk: '是', salePeriodNote: '无', publicityPeriodOk: '是', publicityPeriodNote: '无',
  wonSupplierName: '某公司', wonSupplierCode: '915100000000000001', stage: '合同',
};
/** 水利厅基础信息表的完备行（check 用例口径：0 未完备）——自动发布两口径用例用 */
const completeShuiliProject = {
  groupName: '集团', groupCode: '91510000MA68PD9A66', name: '项目', projectCode: 'X', purchaserName: '单位', purchaserCode: 'U',
  contact: '张三', purchaserPhone: '1', budgetAmount: 1, category: '货物', method: '询比采购', publishForm: '公开',
  isExternal: '是', centralized: '否', dataDate: '2026-12-31',
};
const none = { suppliers: [], orgTree: [] };
// 不带 name：JWT 载荷只有 { sub, username, role }——显示名必须来自按 sub 的库查询，不能靠 user.name 兜底
const ADMIN = { sub: 'u1', username: 'admin' };

describe('SasacService 发布', () => {
  let service: SasacService;
  const prisma = {
    sasacPublishedSnapshot: { create: jest.fn(), findFirst: jest.fn(), findMany: jest.fn(), aggregate: jest.fn() },
    sasacRowOverride: { findUnique: jest.fn(), create: jest.fn(), update: jest.fn(), delete: jest.fn() },
    sasacOpenCredential: { findFirst: jest.fn(), findUnique: jest.fn(), create: jest.fn(), deleteMany: jest.fn(), update: jest.fn() },
    sasacOpenAccessLog: { create: jest.fn().mockResolvedValue({}), findMany: jest.fn(), findFirst: jest.fn(), count: jest.fn(), deleteMany: jest.fn() },
    user: { findUnique: jest.fn() },
    company: { findMany: jest.fn() },
  };
  beforeEach(async () => {
    const mod = await Test.createTestingModule({
      providers: [SasacService, { provide: PrismaService, useValue: prisma }, { provide: ProcurementsService, useValue: procurements }, { provide: NotificationService, useValue: notification }, { provide: SasacShuiliExtractService, useValue: shuili }],
    }).compile();
    service = mod.get(SasacService);
    procurements.sasacExtract.mockReset();
    notification.sendToRole.mockReset().mockResolvedValue(undefined);
    shuili.settings.mockReset().mockResolvedValue({ groupName: '四川省水利发展集团有限公司', groupCode: '91510000MA68PD9A66', yesNoMode: 'YN' });
    shuili.extract.mockReset();
    Object.values(prisma).forEach((g) => Object.values(g as Record<string, jest.Mock>).forEach((m) => m.mockReset()));
    prisma.sasacOpenAccessLog.create.mockResolvedValue({});
    prisma.user.findUnique.mockResolvedValue(null);
    // 公司主数据缺省空表——既有用例不触发分单位第二轨
    prisma.company.findMany.mockResolvedValue([]);
  });

  it('publish：未完备且未确认 → 400 SASAC_INCOMPLETE，不落库', async () => {
    await expect(service.publish({ ...none, projects: [{ ...completeProject, awardDate: '' }] }, ADMIN))
      .rejects.toMatchObject({ status: 400, response: expect.objectContaining({ code: 'SASAC_INCOMPLETE' }) });
    expect(prisma.sasacPublishedSnapshot.create).not.toHaveBeenCalled();
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
  });

  it('publish：确认后落库，版本=同范围 max+1，操作人取库中显示名，行数统计列随快照落库，时间转北京 ISO', async () => {
    prisma.sasacPublishedSnapshot.aggregate.mockResolvedValue({ _max: { version: 2 } });
    prisma.sasacPublishedSnapshot.create.mockImplementation(async ({ data }: any) => ({ id: 's1', ...data, publishedAt: new Date('2026-11-30T06:02:11Z') }));
    prisma.user.findUnique.mockResolvedValue({ displayName: '管理员' });
    const r = await service.publish({ ...none, projects: [completeProject], confirmIncomplete: true }, ADMIN);
    expect(r).toEqual({ version: 3, publishedAt: '2026-11-30T14:02:11+08:00', incompleteCount: 0, trigger: 'MANUAL', triggerDetail: null, skipped: false, companyVersions: 0 });
    expect(prisma.user.findUnique).toHaveBeenCalledWith({ where: { id: 'u1' }, select: { displayName: true } });
    const data = prisma.sasacPublishedSnapshot.create.mock.calls[0][0].data;
    expect(data.contentHash).toMatch(/^[0-9a-f]{64}$/); // 内容指纹随快照落库
    expect(data.scopeKey).toBe(SASAC_ALL_SCOPE);
    expect(data.publishedByName).toBe('管理员');
    expect(data.publishedById).toBe('u1');
    expect(data).toMatchObject({ projectCount: 1, supplierCount: 0, orgTreeCount: 0 });
    expect((data.projects as unknown[]).slice(0, 1)[0]).not.toHaveProperty('id');
    expect(data).toMatchObject({ trigger: 'MANUAL', triggerDetail: null });
  });

  it('publish：带 trigger/triggerDetail 落库并随结果返回（自动发布用）', async () => {
    prisma.sasacPublishedSnapshot.aggregate.mockResolvedValue({ _max: { version: 4 } });
    prisma.sasacPublishedSnapshot.create.mockImplementation(async ({ data }: any) => ({ id: 's9', ...data, publishedAt: new Date('2026-12-01T02:00:00Z') }));
    prisma.user.findUnique.mockResolvedValue(null);
    const r = await service.publish({ ...none, projects: [], confirmIncomplete: true, trigger: 'ARCHIVE', triggerDetail: '项目归档：某项目' }, { sub: 'system', username: '系统' });
    expect(r).toMatchObject({ version: 5, trigger: 'ARCHIVE', triggerDetail: '项目归档：某项目' });
    expect(prisma.sasacPublishedSnapshot.create.mock.calls[0][0].data).toMatchObject({ trigger: 'ARCHIVE', publishedByName: '系统', publishedById: 'system' });
  });

  it('versionHistory：全部公司范围、按版本降序、带触发方式', async () => {
    prisma.sasacPublishedSnapshot.findMany.mockResolvedValue([
      { version: 3, publishedAt: new Date('2026-12-01T02:00:00Z'), publishedByName: '系统', incompleteCount: 1, projectCount: 5, supplierCount: 0, orgTreeCount: 0, trigger: 'SCHEDULED', triggerDetail: null },
    ]);
    const r = await service.versionHistory(999);
    expect(prisma.sasacPublishedSnapshot.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { profile: 'SASAC', scopeKey: SASAC_ALL_SCOPE }, take: 50, orderBy: { version: 'desc' } }));
    expect(r[0]).toMatchObject({ version: 3, publishedByName: '系统', trigger: 'SCHEDULED', counts: { projects: 5, suppliers: 0, orgTree: 0 } });
  });

  it('saveOverride：按行合并、空值撤键、无剩余删行；非表内列忽略；非法类型/非法值报错', async () => {
    prisma.sasacRowOverride.findUnique.mockResolvedValue(null);
    prisma.sasacRowOverride.create.mockImplementation(async ({ data }: any) => ({ id: 'o1', ...data }));
    prisma.user.findUnique.mockResolvedValue({ displayName: '管理员' });
    const r1 = await service.saveOverride('projects', 'pmi-1', { contact: '  李四  ', salePeriodOk: '是', bogus: 'x' }, ADMIN);
    expect(r1.values).toEqual({ contact: '李四', salePeriodOk: '是' }); // trim；非表内列 bogus 丢弃
    expect(prisma.sasacRowOverride.create.mock.calls[0][0].data).toMatchObject({ table: 'projects', rowKey: 'pmi-1', updatedByName: '管理员' });

    // 已有行：合并 + 清空 salePeriodOk（=删键）
    prisma.sasacRowOverride.findUnique.mockResolvedValue({ id: 'o1', values: { contact: '李四', salePeriodOk: '是' } });
    const r2 = await service.saveOverride('projects', 'pmi-1', { salePeriodOk: '', centralized: '否' }, ADMIN);
    expect(r2.values).toEqual({ contact: '李四', centralized: '否' });
    expect(prisma.sasacRowOverride.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'o1' } }));

    // 全部清空 → 删行
    prisma.sasacRowOverride.findUnique.mockResolvedValue({ id: 'o1', values: { centralized: '否' } });
    prisma.sasacRowOverride.delete.mockResolvedValue({});
    expect((await service.saveOverride('projects', 'pmi-1', { centralized: ' ' }, ADMIN)).values).toEqual({});
    expect(prisma.sasacRowOverride.delete).toHaveBeenCalledWith({ where: { id: 'o1' } });

    await expect(service.saveOverride('orgTree' as never, 'x', { a: '1' }, ADMIN)).rejects.toMatchObject({ status: 400, response: expect.objectContaining({ code: 'SASAC_INVALID_TABLE' }) });
    await expect(service.saveOverride('projects', 'pmi-1', { contact: { nested: true } }, ADMIN)).rejects.toMatchObject({ status: 400, response: expect.objectContaining({ code: 'SASAC_INVALID_VALUE' }) });
  });

  it('saveOverride：按列类型校验——数值列收数字串转数值、拒非数/负数；日期列拒非 YYYY-MM-DD；字符串列拒超 1000 字符', async () => {
    prisma.sasacRowOverride.findUnique.mockResolvedValue(null);
    prisma.sasacRowOverride.create.mockImplementation(async ({ data }: any) => ({ id: 'o2', ...data }));
    prisma.user.findUnique.mockResolvedValue(null);
    const ok = await service.saveOverride('suppliers', 's1', { registeredCapital: '500.5', foundingDate: '2020-01-01' }, ADMIN);
    expect(ok.values).toEqual({ registeredCapital: 500.5, foundingDate: '2020-01-01' });

    const invalid = (values: Record<string, unknown>) =>
      expect(service.saveOverride('projects', 'pmi-1', values, ADMIN)).rejects.toMatchObject({ status: 400, response: expect.objectContaining({ code: 'SASAC_INVALID_VALUE' }) });
    await invalid({ budgetAmount: '一百万' });
    await invalid({ awardAmount: -1 });
    await invalid({ awardDate: '2026/11/20' });
    await invalid({ contact: 'x'.repeat(1001) });
    expect(prisma.sasacRowOverride.create).toHaveBeenCalledTimes(1);
  });

  it('extract：SASAC 直接返回国资委提取；SHUILI 在其上重组（派发给 SasacShuiliExtractService）', async () => {
    procurements.sasacExtract.mockResolvedValue({ projects: [], suppliers: [], orgTree: {} });
    shuili.extract.mockResolvedValue({ shuiliProjects: [], shuiliProcess: [], shuiliSuppliers: [] });
    expect(await service.extract('SASAC', { companyId: 'c1' })).toMatchObject({ profile: 'SASAC' });
    expect(shuili.extract).not.toHaveBeenCalled();
    expect(await service.extract('SHUILI')).toMatchObject({ profile: 'SHUILI', shuiliProjects: [] });
    expect(shuili.extract).toHaveBeenCalledWith({ projects: [], suppliers: [], orgTree: {} });
  });

  it('check（SHUILI）：按水利厅三张表的有条件必填检查并汇总；affectedRows/counts 按表', async () => {
    const r = await service.check({
      projects: [], suppliers: [], orgTree: [],
      shuiliProjects: [{ id: 'a', groupName: '集团', groupCode: '91510000MA68PD9A66', name: '项目', projectCode: 'X', purchaserName: '单位', purchaserCode: 'U', contact: '张三', purchaserPhone: '1', budgetAmount: 1, category: '货物', method: '询比采购', publishForm: '公开', isExternal: '是', centralized: '否', dataDate: '2026-12-31' }],
      shuiliProcess: [{ id: 'p', projectCode: 'X', phase: '招标完成', phaseTime: '2026-11-20', unclosed: '否', procurementDate: '2026-10-01', salePeriodOk: '是', publicityPeriodOk: '是', awardAmount: null, awardDate: null, wonSupplierCodes: '', bidSupplierCodes: '', contractCode: '', dataDate: '2026-12-31' }],
      shuiliSuppliers: [],
    }, 'SHUILI');
    expect(r.incompleteCount).toBe(5);
    expect(r.affectedRows).toEqual({ shuiliProjects: 0, shuiliProcess: 1, shuiliSuppliers: 0 });
    expect(r.summary.map((x) => [x.table, x.field, x.count])).toEqual([
      ['shuiliProcess', 'awardAmount', 1], ['shuiliProcess', 'awardDate', 1], ['shuiliProcess', 'wonSupplierCodes', 1], ['shuiliProcess', 'bidSupplierCodes', 1], ['shuiliProcess', 'contractCode', 1],
    ]);
    expect(r.counts).toEqual({ shuiliProjects: 1, shuiliProcess: 1, shuiliSuppliers: 0 });
  });

  it('publish（SHUILI）：中文值转代码 / Y-N 后落 payload；版本按 profile 独立；未完备须确认', async () => {
    const input = {
      projects: [], suppliers: [], orgTree: [],
      shuiliProjects: [{ id: 'a', groupName: '集团', groupCode: '91510000MA68PD9A66', name: '项目', projectCode: 'X', purchaserName: '单位', purchaserCode: 'U', contact: '张三', purchaserPhone: '1', budgetAmount: 1, category: '货物', method: '询比采购', publishForm: '公开', isExternal: '是', centralized: '否', dataDate: '2026-12-31' }],
      shuiliProcess: [{ id: 'p', projectCode: 'X', phase: '已开标', phaseTime: '2026-11-20', unclosed: '否', procurementDate: '2026-10-01', salePeriodOk: '', publicityPeriodOk: '', awardAmount: null, awardDate: null, wonSupplierCodes: '', bidSupplierCodes: '', contractCode: '', dataDate: '2026-12-31' }],
      shuiliSuppliers: [],
    };
    await expect(service.publish({ ...input }, ADMIN, 'SHUILI')).rejects.toMatchObject({ status: 400, response: expect.objectContaining({ code: 'SASAC_INCOMPLETE' }) });
    prisma.sasacPublishedSnapshot.aggregate.mockResolvedValue({ _max: { version: null } });
    prisma.sasacPublishedSnapshot.create.mockImplementation(async ({ data }: any) => ({ id: 's20', ...data, publishedAt: new Date('2026-12-01T03:00:00Z') }));
    prisma.user.findUnique.mockResolvedValue(null);
    const r = await service.publish({ ...input, shuiliProcess: [{ ...(input.shuiliProcess as object[])[0], salePeriodOk: '是' }], confirmIncomplete: true }, ADMIN, 'SHUILI');
    expect(r).toMatchObject({ version: 1, skipped: false, trigger: 'MANUAL' });
    const data = prisma.sasacPublishedSnapshot.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ profile: 'SHUILI', scopeKey: SASAC_ALL_SCOPE, projectCount: 1, supplierCount: 0, orgTreeCount: 1 });
    expect(data.payload.shuiliProjects[0]).toMatchObject({ category: 'M02', method: 'M03', publishForm: 'M01', isExternal: 'Y', centralized: 'N' });
    expect(data.payload.shuiliProcess[0]).toMatchObject({ phase: '6', unclosed: 'N', salePeriodOk: 'Y', publicityPeriodOk: null });
    expect(prisma.sasacPublishedSnapshot.aggregate).toHaveBeenCalledWith({ where: { profile: 'SHUILI', scopeKey: SASAC_ALL_SCOPE }, _max: { version: true } });
  });

  it('getSnapshot / listVersions（SHUILI）：对外读取 payload 三张表；版本列表按 profile', async () => {
    prisma.sasacPublishedSnapshot.findFirst.mockResolvedValue({ version: 3, publishedAt: new Date('2026-12-01T06:00:00Z'), projects: [], suppliers: [], orgTree: [], payload: { shuiliProjects: [{ name: 'A' }], shuiliProcess: [], shuiliSuppliers: [{ name: 'S' }] } });
    expect(await service.getSnapshot(undefined, undefined, 'SHUILI')).toEqual({
      version: 3, publishedAt: '2026-12-01T14:00:00+08:00', shuiliProjects: [{ name: 'A' }], shuiliProcess: [], shuiliSuppliers: [{ name: 'S' }],
    });
    expect(prisma.sasacPublishedSnapshot.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { profile: 'SHUILI', scopeKey: SASAC_ALL_SCOPE } }));
    prisma.sasacPublishedSnapshot.findMany.mockResolvedValue([]);
    await service.listVersions(undefined, 'SHUILI');
    expect(prisma.sasacPublishedSnapshot.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: { profile: 'SHUILI', scopeKey: SASAC_ALL_SCOPE } }));
  });

  it('latest / versionHistory / listVersions：按 profile 过滤（listVersions 缺省 SASAC）', async () => {
    prisma.sasacPublishedSnapshot.findFirst.mockResolvedValue(null);
    await service.latest(undefined, 'SHUILI');
    expect(prisma.sasacPublishedSnapshot.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { profile: 'SHUILI', scopeKey: SASAC_ALL_SCOPE } }));
    prisma.sasacPublishedSnapshot.findMany.mockResolvedValue([]);
    await service.versionHistory(5, 'SHUILI');
    expect(prisma.sasacPublishedSnapshot.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { profile: 'SHUILI', scopeKey: SASAC_ALL_SCOPE }, take: 5 }));
    await service.listVersions();
    expect(prisma.sasacPublishedSnapshot.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: { profile: 'SASAC', scopeKey: SASAC_ALL_SCOPE } }));
  });

  it('saveOverride：水利厅表——code 列必须是可映射的中文值、yesno 列必须是 是/否，否则 400', async () => {
    prisma.sasacRowOverride.findUnique.mockResolvedValue(null);
    prisma.sasacRowOverride.create.mockImplementation(async ({ data }: any) => ({ id: 'o5', ...data }));
    prisma.user.findUnique.mockResolvedValue(null);
    const ok = await service.saveOverride('shuiliProjects', 'round-1', { category: '货物', isExternal: '否', projectCode: 'MA68PD9A662068004920M020001' }, ADMIN);
    expect(ok.values).toEqual({ category: '货物', isExternal: '否', projectCode: 'MA68PD9A662068004920M020001' });
    await expect(service.saveOverride('shuiliProjects', 'round-1', { category: '杂项' }, ADMIN)).rejects.toMatchObject({ status: 400, response: expect.objectContaining({ code: 'SASAC_INVALID_VALUE' }) });
    await expect(service.saveOverride('shuiliProcess', 'round-1', { unclosed: 'Y' }, ADMIN)).rejects.toMatchObject({ status: 400, response: expect.objectContaining({ code: 'SASAC_INVALID_VALUE' }) });
    await expect(service.saveOverride('shuiliProcess', 'round-1', { phase: '已评标' }, ADMIN)).resolves.toMatchObject({ values: { phase: '已评标' } });
  });

  it('publish：skipUnchanged——范围内最新版本内容指纹相同 → 不建新版（skipped=true，返回该版本号）；指纹不同/无指纹 → 照发', async () => {
    prisma.user.findUnique.mockResolvedValue(null);
    const input = { ...none, projects: [completeProject] };
    const hash = (service as any).prepare(input).contentHash as string;
    prisma.sasacPublishedSnapshot.findFirst.mockResolvedValue({ version: 7, contentHash: hash });
    expect(await service.publish({ ...input, confirmIncomplete: true, skipUnchanged: true, trigger: 'SCHEDULED' }, ADMIN))
      .toMatchObject({ version: 7, skipped: true, trigger: 'SCHEDULED' });
    expect(prisma.sasacPublishedSnapshot.create).not.toHaveBeenCalled();

    prisma.sasacPublishedSnapshot.findFirst.mockResolvedValue({ version: 7, contentHash: 'other' }); // 内容变了
    prisma.sasacPublishedSnapshot.aggregate.mockResolvedValue({ _max: { version: 7 } });
    prisma.sasacPublishedSnapshot.create.mockImplementation(async ({ data }: any) => ({ id: 's12', ...data, publishedAt: new Date() }));
    expect(await service.publish({ ...input, confirmIncomplete: true, skipUnchanged: true }, ADMIN)).toMatchObject({ version: 8, skipped: false });
    prisma.sasacPublishedSnapshot.findFirst.mockResolvedValue(null); // 从未发布
    expect(await service.publish({ ...input, confirmIncomplete: true, skipUnchanged: true }, ADMIN)).toMatchObject({ version: 8, skipped: false });
  });

  it('autoPublish：库内无项目与供应商 → 两口径皆 null 不发；内容与最新版相同 → skipped；水利厅三张表皆空 → 该口径 null', async () => {
    const warn = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
    shuili.extract.mockResolvedValue({ shuiliProjects: [], shuiliProcess: [], shuiliSuppliers: [] });
    procurements.sasacExtract.mockResolvedValue({ projects: [], suppliers: [], orgTree: [] });
    expect(await service.autoPublish('SCHEDULED')).toEqual({ SASAC: null, SHUILI: null });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('库内无项目与供应商'));
    expect(shuili.extract).not.toHaveBeenCalled(); // 空库两口径都不发，不进水利厅重组

    procurements.sasacExtract.mockResolvedValue({ projects: [{ id: 'pmi-1', ...completeProject }], suppliers: [] });
    const hash = (service as any).prepare({ projects: [{ id: 'pmi-1', ...completeProject }], suppliers: [] }).contentHash;
    prisma.sasacPublishedSnapshot.findFirst.mockResolvedValue({ version: 4, contentHash: hash });
    expect(await service.autoPublish('ARCHIVE', '项目归档：钻机采购')).toEqual({ SASAC: { version: 4, incompleteCount: 0, skipped: true }, SHUILI: null });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('三张表皆空'));
    expect(prisma.sasacPublishedSnapshot.create).not.toHaveBeenCalled();
  });

  it('autoPublish：串行化——并发两次排队执行，第二次在全量提取完成前不启动', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    procurements.sasacExtract.mockImplementation(async () => { await gate; return { projects: [], suppliers: [], orgTree: [] }; });
    const p1 = service.autoPublish('ARCHIVE', 'A');
    const p2 = service.autoPublish('ARCHIVE', 'B');
    await new Promise((r) => setImmediate(r));
    expect(procurements.sasacExtract).toHaveBeenCalledTimes(1);
    release();
    const none = { SASAC: null, SHUILI: null };
    expect(await Promise.all([p1, p2])).toEqual([none, none]);
    expect(procurements.sasacExtract).toHaveBeenCalledTimes(2);
  });

  it('autoPublish：全量提取只跑一次（已含补录值）→ 两口径各发一版，trigger/来源落库、操作人为系统、版本序列各自独立', async () => {
    procurements.sasacExtract.mockResolvedValue({ projects: [{ id: 'pmi-1', ...completeProject }], suppliers: [], orgTree: [] });
    shuili.extract.mockResolvedValue({ shuiliProjects: [{ id: 'a', ...completeShuiliProject }], shuiliProcess: [], shuiliSuppliers: [] });
    shuili.settings.mockResolvedValue({ groupName: '集团', groupCode: '91510000MA68PD9A66', yesNoMode: 'YN' });
    prisma.sasacPublishedSnapshot.aggregate.mockResolvedValue({ _max: { version: 1 } });
    prisma.sasacPublishedSnapshot.create.mockImplementation(async ({ data }: any) => ({ id: 's10', ...data, publishedAt: new Date('2026-12-01T02:00:00Z') }));
    prisma.user.findUnique.mockResolvedValue(null);
    const r = await service.autoPublish('ARCHIVE', '项目归档：钻机采购');
    expect(procurements.sasacExtract).toHaveBeenCalledTimes(1);
    expect(shuili.extract).toHaveBeenCalledWith({ projects: [{ id: 'pmi-1', ...completeProject }], suppliers: [], orgTree: [] });
    expect(r).toEqual({ SASAC: { version: 2, incompleteCount: 0, skipped: false }, SHUILI: { version: 2, incompleteCount: 0, skipped: false } });
    const [sasacRow, shuiliRow] = prisma.sasacPublishedSnapshot.create.mock.calls.map((c) => c[0].data);
    expect(sasacRow).toMatchObject({ profile: 'SASAC', trigger: 'ARCHIVE', publishedByName: '系统' });
    expect(shuiliRow).toMatchObject({ profile: 'SHUILI', trigger: 'ARCHIVE', triggerDetail: '项目归档：钻机采购', publishedByName: '系统' });
    expect(notification.sendToRole).not.toHaveBeenCalled();
  });

  it('autoPublish：失败不抛——提取失败两口径合并一条通知；单口径落库失败不拖累另一口径；scheduledPublish 走 SCHEDULED', async () => {
    const error = jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined);
    shuili.extract.mockResolvedValue({ shuiliProjects: [], shuiliProcess: [], shuiliSuppliers: [] });
    procurements.sasacExtract.mockRejectedValue(new Error('db down'));
    expect(await service.autoPublish('SCHEDULED')).toEqual({ SASAC: null, SHUILI: null });
    expect(error).toHaveBeenCalledWith(expect.stringContaining('国资监管自动发布失败（国资委、水利厅）(trigger=SCHEDULED)'));
    // 原始报错只进日志；通知里的原因走 userFacingReason——英文技术串不进通知，回兜底文案
    expect(error.mock.calls[0][0]).toContain('db down');
    expect(notification.sendToRole).toHaveBeenCalledTimes(1);
    expect(notification.sendToRole).toHaveBeenCalledWith('admin', expect.objectContaining({ type: 'SASAC_AUTO_PUBLISH_FAILED', link: '/procurements' }));
    expect(notification.sendToRole.mock.calls[0][1].content).toBe('每日定时自动发布未成功（国资委、水利厅）：原因未知');
    // 中文报错保留原文
    (notification.sendToRole as jest.Mock).mockClear();
    procurements.sasacExtract.mockRejectedValue(new Error('数据库连接失败'));
    expect(await service.autoPublish('SCHEDULED')).toEqual({ SASAC: null, SHUILI: null });
    expect(notification.sendToRole.mock.calls[0][1].content).toBe('每日定时自动发布未成功（国资委、水利厅）：数据库连接失败');

    // 国资委落库失败（唯一冲突重试后仍失败）→ 只通知国资委；水利厅照发
    (notification.sendToRole as jest.Mock).mockClear();
    procurements.sasacExtract.mockResolvedValue({ projects: [{ id: 'pmi-1', ...completeProject }], suppliers: [], orgTree: [] });
    shuili.extract.mockResolvedValue({ shuiliProjects: [{ id: 'a', ...completeShuiliProject }], shuiliProcess: [], shuiliSuppliers: [] });
    shuili.settings.mockResolvedValue({ groupName: '集团', groupCode: '91510000MA68PD9A66', yesNoMode: 'YN' });
    prisma.sasacPublishedSnapshot.aggregate.mockResolvedValue({ _max: { version: null } });
    prisma.sasacPublishedSnapshot.create.mockImplementation(async ({ data }: any) => {
      if (data.profile === 'SASAC') throw Object.assign(new Error('写入失败'), { code: 'P2002' });
      return { id: 's11', ...data, publishedAt: new Date() };
    });
    prisma.user.findUnique.mockResolvedValue(null);
    expect(await service.autoPublish('ARCHIVE', '项目归档：钻机采购')).toEqual({ SASAC: null, SHUILI: { version: 1, incompleteCount: 0, skipped: false } });
    expect(notification.sendToRole).toHaveBeenCalledTimes(1);
    expect(notification.sendToRole.mock.calls[0][1]).toMatchObject({ title: '国资监管自动发布失败（国资委）', content: '项目归档后自动发布未成功（国资委）：写入失败（项目归档：钻机采购）' });
    // 国资委 P2002 重试一次共 2 次 + 水利厅 1 次
    expect(prisma.sasacPublishedSnapshot.create).toHaveBeenCalledTimes(3);

    (notification.sendToRole as jest.Mock).mockClear();
    prisma.sasacPublishedSnapshot.create.mockClear();
    prisma.sasacPublishedSnapshot.create.mockImplementation(async ({ data }: any) => ({ id: 's12', ...data, publishedAt: new Date() }));
    shuili.extract.mockResolvedValue({ shuiliProjects: [], shuiliProcess: [], shuiliSuppliers: [] });
    expect(await service.scheduledPublish()).toBeUndefined();
    expect(prisma.sasacPublishedSnapshot.create.mock.calls[0][0].data).toMatchObject({ profile: 'SASAC', trigger: 'SCHEDULED' });
  });

  it('publish：显示名查不到（null）或查询失败 → 回退用户名，发布不中断', async () => {
    prisma.sasacPublishedSnapshot.aggregate.mockResolvedValue({ _max: { version: null } });
    prisma.sasacPublishedSnapshot.create.mockImplementation(async ({ data }: any) => ({ id: 's1b', ...data, publishedAt: new Date() }));
    prisma.user.findUnique.mockResolvedValue(null);
    await service.publish({ ...none, projects: [] }, ADMIN);
    expect(prisma.sasacPublishedSnapshot.create.mock.calls[0][0].data.publishedByName).toBe('admin');
    prisma.user.findUnique.mockRejectedValue(new Error('db down'));
    await service.publish({ ...none, projects: [] }, ADMIN);
    expect(prisma.sasacPublishedSnapshot.create.mock.calls[1][0].data.publishedByName).toBe('admin');
  });

  it('publish：公司范围与 ALL 的 scopeKey 隔离', async () => {
    prisma.sasacPublishedSnapshot.aggregate.mockResolvedValue({ _max: { version: null } });
    prisma.sasacPublishedSnapshot.create.mockImplementation(async ({ data }: any) => ({ id: 's2', ...data, publishedAt: new Date() }));
    await service.publish({ companyId: 'co-x', ...none, projects: [] }, ADMIN);
    expect(prisma.sasacPublishedSnapshot.aggregate).toHaveBeenCalledWith({ where: { profile: 'SASAC', scopeKey: 'co-x' }, _max: { version: true } });
    expect(prisma.sasacPublishedSnapshot.create.mock.calls[0][0].data).toMatchObject({ scopeKey: 'co-x', version: 1 });
  });

  // ── 双轨发布（2026-12-17 用户裁定：集团整版之外按采购单位各建公司范围版本，与分单位导出同款）──
  it('publish：双轨——整版之外按采购单位各建公司版本（项目过滤、供应商留空、内置组织结构树随行）；对不上公司名的行只在整版', async () => {
    prisma.company.findMany.mockResolvedValue([
      { id: 'c-1', name: '四川水发建设有限公司' },
      { id: 'c-2', name: '四川水发投资有限公司' },
    ]);
    prisma.sasacPublishedSnapshot.aggregate.mockResolvedValue({ _max: { version: null } });
    prisma.sasacPublishedSnapshot.create.mockImplementation(async ({ data }: any) => ({ id: 's', ...data, publishedAt: new Date('2026-12-17T02:00:00Z') }));
    prisma.user.findUnique.mockResolvedValue(null);
    const orgTree = [{ name: '集团', creditCode: 'G1', purchaserId: 'G1', parentId: '', groupId: 'G1' }];
    const r = await service.publish({
      ...none, confirmIncomplete: true, orgTree,
      projects: [
        completeProject,
        { ...completeProject, name: '涵闸设备采购', purchaserName: '四川水发投资有限公司' },
        { ...completeProject, name: '未知单位项目', purchaserName: '某某查无此厂' },
      ],
    }, ADMIN);
    expect(r.companyVersions).toBe(2);
    expect(prisma.sasacPublishedSnapshot.create).toHaveBeenCalledTimes(3); // 整版 + 两家
    const all = prisma.sasacPublishedSnapshot.create.mock.calls.map((c: any[]) => c[0].data);
    expect(all[0].scopeKey).toBe(SASAC_ALL_SCOPE);
    expect((all[0].projects as unknown[]).length).toBe(3); // 未知单位行只在整版
    const c1 = all.find((d: any) => d.scopeKey === 'c-1')!;
    expect((c1.projects as any[]).map((x: any) => x.name)).toEqual(['钻机采购']);
    expect(c1.suppliers).toEqual([]); // 供应商留空——各公司录入各自的
    expect((c1.orgTree as any[]).length).toBe(1); // 内置组织结构树随行（name 展示列被 sanitize 剥掉）
    expect((c1.orgTree as any[])[0]).not.toHaveProperty('name');
    expect(c1).toMatchObject({ projectCount: 1, supplierCount: 0, orgTreeCount: 1 });
    const c2 = all.find((d: any) => d.scopeKey === 'c-2')!;
    expect((c2.projects as any[]).map((x: any) => x.name)).toEqual(['涵闸设备采购']);
  });

  it('publish：显式 companyId 的单司发布不拆分（双轨仅集团口径）', async () => {
    prisma.company.findMany.mockResolvedValue([{ id: 'c-1', name: '四川水发建设有限公司' }]);
    prisma.sasacPublishedSnapshot.aggregate.mockResolvedValue({ _max: { version: null } });
    prisma.sasacPublishedSnapshot.create.mockImplementation(async ({ data }: any) => ({ id: 's', ...data, publishedAt: new Date() }));
    const r = await service.publish({ companyId: 'c-1', ...none, confirmIncomplete: true, projects: [completeProject] }, ADMIN);
    expect(r.companyVersions).toBe(0);
    expect(prisma.sasacPublishedSnapshot.create).toHaveBeenCalledTimes(1);
  });

  it('publish（SHUILI）：双轨——基础信息按单位、过程/供应商按对应采购项目编号挂回各建公司版本', async () => {
    prisma.company.findMany.mockResolvedValue([{ id: 'c-1', name: '单位一' }, { id: 'c-2', name: '单位二' }]);
    prisma.sasacPublishedSnapshot.aggregate.mockResolvedValue({ _max: { version: null } });
    prisma.sasacPublishedSnapshot.create.mockImplementation(async ({ data }: any) => ({ id: 's', ...data, publishedAt: new Date() }));
    const pj = (code: string, purchaser: string) => ({ ...completeShuiliProject, id: code, projectCode: code, purchaserName: purchaser, name: `项目${code}` });
    const proc = (id: string, code: string) => ({
      id, projectCode: code, phase: '合同', phaseTime: '2026-12-01', unclosed: '否', procurementDate: '2026-11-01',
      salePeriodOk: '是', salePeriodNote: '无', publicityPeriodOk: '是', publicityPeriodNote: '无',
      awardAmount: 1, awardDate: '2026-11-20', wonSupplierCodes: 'X', bidSupplierCodes: 'X', contractCode: '', dataDate: '2026-12-31',
    });
    const sup = (id: string, code: string) => ({
      id, projectCode: code, name: `供应商${id}`, creditCode: 'C1', mainBusiness: '施工', foundingDate: '2020-01-01',
      industry: '建筑', profile: '', registeredCapital: 100, bidAmount: 1, dataDate: '2026-12-31',
    });
    const r = await service.publish({
      ...none, projects: [], confirmIncomplete: true,
      shuiliProjects: [pj('P1', '单位一'), pj('P2', '单位二')],
      shuiliProcess: [proc('f1', 'P1'), proc('f2', 'P2')],
      shuiliSuppliers: [sup('v1', 'P1')],
    }, ADMIN, 'SHUILI');
    expect(r.companyVersions).toBe(2);
    expect(prisma.sasacPublishedSnapshot.create).toHaveBeenCalledTimes(3);
    const all = prisma.sasacPublishedSnapshot.create.mock.calls.map((c: any[]) => c[0].data);
    const c1 = all.find((d: any) => d.scopeKey === 'c-1')!;
    expect(c1.payload.shuiliProjects.length).toBe(1);
    expect(c1.payload.shuiliProcess.length).toBe(1);
    expect(c1.payload.shuiliSuppliers.length).toBe(1); // P1 的供应商挂回单位一
    const c2 = all.find((d: any) => d.scopeKey === 'c-2')!;
    expect(c2.payload.shuiliProjects.length).toBe(1);
    expect(c2.payload.shuiliSuppliers.length).toBe(0);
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

  it('latest / getSnapshot / listVersions：无数据 → null；latest 与版本列表只读元信息列（不解 JSON），行数统计取计数列', async () => {
    prisma.sasacPublishedSnapshot.findFirst.mockResolvedValue(null);
    expect(await service.latest()).toBeNull();
    expect(await service.getSnapshot(undefined)).toBeNull();

    // latest / listVersions 的 select 只含元信息列——不带 projects / suppliers / orgTree，故喂不含 JSON 的行
    const meta = {
      id: 's4', scopeKey: SASAC_ALL_SCOPE, version: 1, publishedAt: new Date('2026-11-30T06:02:11Z'),
      publishedByName: '管理员', incompleteCount: 2, projectCount: 1, supplierCount: 2, orgTreeCount: 0,
      trigger: 'ARCHIVE', triggerDetail: '项目归档：钻机采购',
    };
    const metaSelect = prisma.sasacPublishedSnapshot.findFirst.mock.calls[0][0].select;
    expect(Object.keys(metaSelect).sort()).toEqual(['incompleteCount', 'orgTreeCount', 'projectCount', 'publishedAt', 'publishedByName', 'supplierCount', 'trigger', 'triggerDetail', 'version']);
    expect(metaSelect).not.toHaveProperty('projects');
    expect(metaSelect).not.toHaveProperty('suppliers');
    expect(metaSelect).not.toHaveProperty('orgTree');

    prisma.sasacPublishedSnapshot.findFirst.mockResolvedValue(meta);
    prisma.sasacPublishedSnapshot.findMany.mockResolvedValue([meta]);
    expect(await service.latest()).toEqual({
      version: 1, publishedAt: '2026-11-30T14:02:11+08:00', publishedByName: '管理员', incompleteCount: 2,
      trigger: 'ARCHIVE', triggerDetail: '项目归档：钻机采购',
      counts: { projects: 1, suppliers: 2, orgTree: 0 },
    });
    expect(await service.listVersions()).toEqual({ versions: [{ version: 1, publishedAt: '2026-11-30T14:02:11+08:00', counts: { projects: 1, suppliers: 2, orgTree: 0 } }] });
    expect(prisma.sasacPublishedSnapshot.findMany.mock.calls[0][0].select).toEqual(metaSelect);

    // getSnapshot 需要载荷：读整行（无 select），行数不参与其输出
    const row = { ...meta, projects: [{ name: 'A' }], suppliers: [{ name: 'S1' }, { name: 'S2' }], orgTree: [] };
    prisma.sasacPublishedSnapshot.findFirst.mockResolvedValue(row);
    expect(await service.getSnapshot(undefined, 1)).toMatchObject({ version: 1, projects: [{ name: 'A' }], suppliers: [{ name: 'S1' }, { name: 'S2' }], orgTree: [] });
    expect(prisma.sasacPublishedSnapshot.findFirst.mock.calls[3][0]).not.toHaveProperty('select');
  });

  it('水利厅 latest / listVersions / versionHistory 的 counts 用水利厅三表键名（落列映射：基础信息→projectCount、过程信息→orgTreeCount、采购供应商→supplierCount）；国资委键名不变', async () => {
    const meta = {
      id: 's5', scopeKey: SASAC_ALL_SCOPE, version: 1, publishedAt: new Date('2026-12-01T07:13:20Z'),
      publishedByName: '管理员', incompleteCount: 0, projectCount: 15, supplierCount: 40, orgTreeCount: 12,
      trigger: 'MANUAL', triggerDetail: null,
    };
    prisma.sasacPublishedSnapshot.findFirst.mockResolvedValue(meta);
    prisma.sasacPublishedSnapshot.findMany.mockResolvedValue([meta]);
    const counts = { shuiliProjects: 15, shuiliProcess: 12, shuiliSuppliers: 40 };
    expect(await service.latest(undefined, 'SHUILI')).toMatchObject({ version: 1, counts });
    expect(await service.listVersions(undefined, 'SHUILI')).toEqual({ versions: [{ version: 1, publishedAt: '2026-12-01T15:13:20+08:00', counts }] });
    expect(await service.versionHistory(10, 'SHUILI')).toEqual([expect.objectContaining({ version: 1, counts })]);
    expect(prisma.sasacPublishedSnapshot.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: { profile: 'SHUILI', scopeKey: SASAC_ALL_SCOPE } }));
    expect(await service.latest()).toMatchObject({ version: 1, counts: { projects: 15, suppliers: 40, orgTree: 12 } });
  });

  it('check：按指标汇总（不逐行、不截断）+ 受影响行数 + counts', async () => {
    const projects = Array.from({ length: 600 }, (_, i) => ({ ...completeProject, awardDate: '', ...(i < 5 ? { category: 'x'.repeat(65) } : {}) }));
    const supplier = { name: '某公司', creditCode: '915100000000000001', mainBusiness: '钻机', foundingDate: '', industry: '制造业', profile: '简介', registeredCapital: 500 };
    const r = await service.check({ ...none, projects, suppliers: [supplier] });
    expect(r.incompleteCount).toBe(606);
    expect(r.affectedRows).toEqual({ projects: 600, suppliers: 1, orgTree: 0 });
    expect(r.summary).toEqual([
      { table: 'projects', field: 'awardDate', label: '中标日期', count: 600, reasons: [{ reason: 'empty', count: 600 }] },
      { table: 'projects', field: 'category', label: '采购类别', count: 5, reasons: [{ reason: 'length', count: 5 }] },
      { table: 'suppliers', field: 'foundingDate', label: '成立日期', count: 1, reasons: [{ reason: 'empty', count: 1 }] },
    ]);
    expect(r.counts).toEqual({ projects: 600, suppliers: 1, orgTree: 0 });
    expect(r).not.toHaveProperty('incomplete');
  });

  it('accessLogs：limit 夹在 1..100，时间转北京 ISO；config 读 env', async () => {
    prisma.sasacOpenAccessLog.findMany.mockResolvedValue([
      { at: 0, ip: '10.0.0.1', method: 'GET', path: '/api/sasac/open/v1/extract', version: 1, rowCount: 3, statusCode: 200, durationMs: 12, createdAt: new Date('2026-11-30T06:02:11Z') },
    ]);
    await service.accessLogs('SASAC', 999);
    expect(prisma.sasacOpenAccessLog.findMany).toHaveBeenCalledWith({ where: { profile: 'SASAC' }, orderBy: { createdAt: 'desc' }, take: 100 });
    await service.accessLogs('SASAC', 0);
    expect(prisma.sasacOpenAccessLog.findMany).toHaveBeenLastCalledWith({ where: { profile: 'SASAC' }, orderBy: { createdAt: 'desc' }, take: 1 });
    expect((await service.accessLogs('SASAC', 20))[0]).toMatchObject({ at: '2026-11-30T14:02:11+08:00', rowCount: 3 });

    delete process.env.SASAC_OPEN_BASE_URL;
    expect(service.config()).toEqual({ baseUrl: '/api/sasac/open/v1', shuiliBaseUrl: '/api/sasac/open/shuili/v1' });
    process.env.SASAC_OPEN_BASE_URL = 'https://ssyc.scsfjt.com/api/sasac/open/v1';
    expect(service.config()).toEqual({ baseUrl: 'https://ssyc.scsfjt.com/api/sasac/open/v1', shuiliBaseUrl: 'https://ssyc.scsfjt.com/api/sasac/open/shuili/v1' });
    // 水利厅地址不另设变量：由国资委基址推出；末尾多写斜杠/空白不算配错
    process.env.SASAC_OPEN_BASE_URL = ' https://ssyc.scsfjt.com/api/sasac/open/v1/ ';
    expect(service.config()).toEqual({ baseUrl: 'https://ssyc.scsfjt.com/api/sasac/open/v1', shuiliBaseUrl: 'https://ssyc.scsfjt.com/api/sasac/open/shuili/v1' });
    delete process.env.SASAC_OPEN_BASE_URL;
  });

  it('interfaceDoc：读 docs/ 下接口说明原文（含水利厅独立接口节）；文件缺失 404 不 500', () => {
    const d = service.interfaceDoc();
    expect(d.filename).toBe('国资监管数据提取接口说明-V1.0.md');
    expect(d.markdown).toContain('# 国资监管数据提取接口说明');
    expect(d.markdown).toContain('/api/sasac/open/shuili/v1');
    process.env.SASAC_INTERFACE_DOC_PATH = '/nonexistent/doc.md';
    expect(() => service.interfaceDoc()).toThrow('接口文档文件不存在');
    delete process.env.SASAC_INTERFACE_DOC_PATH;
  });

  it('recordAccess：写入失败不抛，warn 留痕', async () => {
    const warn = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
    prisma.sasacOpenAccessLog.create.mockRejectedValue(new Error('db down'));
    await expect(service.recordAccess({ profile: 'SASAC', appKey: 'k', method: 'GET', path: '/api/sasac/open/v1/extract', statusCode: 200, durationMs: 1 })).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith('国资监管访问日志写入失败: db down');
  });

  it('accessLogs：status 过滤映射到 statusCode（success=200 / rejected=401,403 / missed=404）；读取时 ip 去 ::ffff: 前缀', async () => {
    prisma.sasacOpenAccessLog.findMany.mockResolvedValue([
      { at: 0, ip: '::ffff:127.0.0.1', method: 'GET', path: '/api/sasac/open/v1/extract', version: 2, rowCount: 7, statusCode: 200, durationMs: 3, createdAt: new Date('2026-12-01T06:20:00Z') },
    ]);
    await service.accessLogs('SASAC', 20, 'success');
    expect(prisma.sasacOpenAccessLog.findMany).toHaveBeenLastCalledWith({ where: { profile: 'SASAC', statusCode: 200 }, orderBy: { createdAt: 'desc' }, take: 20 });
    await service.accessLogs('SASAC', 50, 'rejected');
    expect(prisma.sasacOpenAccessLog.findMany).toHaveBeenLastCalledWith({ where: { profile: 'SASAC', statusCode: { in: [401, 403] } }, orderBy: { createdAt: 'desc' }, take: 50 });
    await service.accessLogs('SASAC', 10, 'missed');
    expect(prisma.sasacOpenAccessLog.findMany).toHaveBeenLastCalledWith({ where: { profile: 'SASAC', statusCode: 404 }, orderBy: { createdAt: 'desc' }, take: 10 });
    expect((await service.accessLogs('SASAC', 20, 'success'))[0].ip).toBe('127.0.0.1');
  });

  it('recordAccess：ip 的 IPv4 映射前缀入库前去掉', async () => {
    await service.recordAccess({ profile: 'SASAC', appKey: 'k', ip: '::ffff:10.0.0.9', method: 'GET', path: '/api/sasac/open/v1/extract', statusCode: 401, durationMs: 1 });
    expect(prisma.sasacOpenAccessLog.create.mock.calls[0][0].data.ip).toBe('10.0.0.9');
  });

  it('accessStats：三类计数 + 最近一次成功（无成功 → null）', async () => {
    prisma.sasacOpenAccessLog.count.mockImplementation(async ({ where }: any) => (where.statusCode === 200 ? 4 : where.statusCode === 404 ? 1 : 9));
    prisma.sasacOpenAccessLog.findFirst.mockResolvedValue({ createdAt: new Date('2026-12-01T06:20:00Z'), version: 2, rowCount: 687, ip: '::ffff:10.0.0.9' });
    expect(await service.accessStats('SASAC')).toEqual({
      successCount: 4, rejectedCount: 9, missedCount: 1,
      lastSuccess: { at: '2026-12-01T14:20:00+08:00', version: 2, rowCount: 687, ip: '10.0.0.9' },
    });
    prisma.sasacOpenAccessLog.findFirst.mockResolvedValue(null);
    expect((await service.accessStats('SASAC')).lastSuccess).toBeNull();
  });

  it('recordAccess：appKey 截 64 字符、path 截 256 字符（请求方可控值不无限长入库），其余字段原样', async () => {
    await service.recordAccess({ profile: 'SASAC', appKey: 'k'.repeat(100), ip: '10.0.0.1', method: 'GET', path: '/p'.repeat(200), version: 3, rowCount: 7, statusCode: 200, durationMs: 5 });
    const data = prisma.sasacOpenAccessLog.create.mock.calls[0][0].data;
    expect(data).toEqual({ profile: 'SASAC', appKey: 'k'.repeat(64), ip: '10.0.0.1', method: 'GET', path: '/p'.repeat(128), version: 3, rowCount: 7, statusCode: 200, durationMs: 5 });
    expect(data.appKey).toHaveLength(64);
    expect(data.path).toHaveLength(256);
    // 未超长的不动
    await service.recordAccess({ profile: 'SASAC', appKey: 'k1', method: 'GET', path: '/api/sasac/open/v1/extract', statusCode: 401, durationMs: 1 });
    expect(prisma.sasacOpenAccessLog.create.mock.calls[1][0].data).toMatchObject({ appKey: 'k1', path: '/api/sasac/open/v1/extract' });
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
    sasacRowOverride: { findUnique: jest.fn(), create: jest.fn(), update: jest.fn(), delete: jest.fn() },
    sasacOpenCredential: { findFirst: jest.fn(), findUnique: jest.fn(), create: jest.fn(), deleteMany: jest.fn(), update: jest.fn() },
    sasacOpenAccessLog: { create: jest.fn().mockResolvedValue({}), findMany: jest.fn(), findFirst: jest.fn(), count: jest.fn(), deleteMany: jest.fn() },
    user: { findUnique: jest.fn() },
  };
  // Jest 不加载 .env：凭证用例会调 sealPii/openPii，仅在本 describe 内提供 FIELD_ENC_SECRET（避免 dev 回退钥 console.warn 污染输出），结束后还原
  const prevSecret = process.env.FIELD_ENC_SECRET;
  const prevOldSecret = process.env.FIELD_ENC_SECRET_OLD;
  beforeAll(() => { process.env.FIELD_ENC_SECRET = 'unit-test-field-enc-secret-0123456789abcd'; });
  afterAll(() => {
    if (prevSecret === undefined) delete process.env.FIELD_ENC_SECRET;
    else process.env.FIELD_ENC_SECRET = prevSecret;
    if (prevOldSecret === undefined) delete process.env.FIELD_ENC_SECRET_OLD;
    else process.env.FIELD_ENC_SECRET_OLD = prevOldSecret;
  });
  beforeEach(async () => {
    const mod = await Test.createTestingModule({
      providers: [SasacService, { provide: PrismaService, useValue: prisma }, { provide: ProcurementsService, useValue: procurements }, { provide: NotificationService, useValue: notification }, { provide: SasacShuiliExtractService, useValue: shuili }],
    }).compile();
    service = mod.get(SasacService);
    Object.values(prisma).forEach((g) => Object.values(g as Record<string, jest.Mock>).forEach((m) => m.mockReset()));
    prisma.sasacOpenCredential.create.mockImplementation(async ({ data }: any) => ({ id: 'c1', ...data }));
    prisma.user.findUnique.mockResolvedValue(null);
  });

  it('createCredential：旧钥先删；appKey 24 位、appSecret 48 位 hex；库中为密文不含明文', async () => {
    prisma.sasacOpenCredential.deleteMany.mockResolvedValue({ count: 1 });
    const r = await service.createCredential('SASAC', { sub: 'u1' });
    expect(r.appKey).toMatch(/^[0-9a-f]{24}$/);
    expect(r.appSecret).toMatch(/^[0-9a-f]{48}$/);
    expect(prisma.sasacOpenCredential.deleteMany).toHaveBeenCalledWith({ where: { profile: 'SASAC' } });
    const data = prisma.sasacOpenCredential.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ profile: 'SASAC', appKey: r.appKey, createdBy: 'u1' });
    expect(data.appSecretEnc).toMatch(/^sm1:/);
    expect(data.appSecretEnc).not.toContain(r.appSecret);
  });

  it('findSecretByKey：解密返回明文并更新 lastUsedAt；未知 appKey → null', async () => {
    const r = await service.createCredential('SASAC', { sub: 'u1' });
    const stored = prisma.sasacOpenCredential.create.mock.calls[0][0].data.appSecretEnc;
    prisma.sasacOpenCredential.findUnique.mockResolvedValue({ id: 'c1', appKey: r.appKey, appSecretEnc: stored });
    prisma.sasacOpenCredential.update.mockResolvedValue({});
    await expect(service.findSecretByKey(r.appKey, 'SASAC')).resolves.toBe(r.appSecret);
    expect(prisma.sasacOpenCredential.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'c1' }, data: { lastUsedAt: expect.any(Date) } }));
    prisma.sasacOpenCredential.findUnique.mockResolvedValue(null);
    await expect(service.findSecretByKey('nope', 'SASAC')).resolves.toBeNull();
  });

  it('findSecretByKey：密文格式损坏 → null（不抛）+ error 留痕——守卫据此答 401，不让内部错误 500 外泄', async () => {
    const error = jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined);
    prisma.sasacOpenCredential.findUnique.mockResolvedValue({ id: 'c9', appKey: 'k9', appSecretEnc: 'sm1:broken-ciphertext' });
    prisma.sasacOpenCredential.update.mockResolvedValue({});
    await expect(service.findSecretByKey('k9', 'SASAC')).resolves.toBeNull();
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0][0]).toContain('国资监管凭证密文无法解密');
  });

  it('findSecretByKey：密钥轮换后旧密文无 FIELD_ENC_SECRET_OLD 可解 → null（不抛）+ error 留痕', async () => {
    const error = jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined);
    prisma.sasacOpenCredential.update.mockResolvedValue({});
    const rotated = 'unit-test-rotated-secret-0123456789abcdef';
    const sealed = (() => {
      process.env.FIELD_ENC_SECRET = 'unit-test-old-secret-0123456789abcdefghijkl';
      try { return sealPii('s3cr3t'); } finally { process.env.FIELD_ENC_SECRET = rotated; }
    })();
    delete process.env.FIELD_ENC_SECRET_OLD;
    prisma.sasacOpenCredential.findUnique.mockResolvedValue({ id: 'c10', appKey: 'k10', appSecretEnc: sealed });
    await expect(service.findSecretByKey('k10', 'SASAC')).resolves.toBeNull();
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0][0]).toContain('FIELD_ENC_SECRET_OLD');
    // 配上旧钥即可解回明文（轮转恢复路径）
    process.env.FIELD_ENC_SECRET_OLD = 'unit-test-old-secret-0123456789abcdefghijkl';
    try {
      await expect(service.findSecretByKey('k10', 'SASAC')).resolves.toBe('s3cr3t');
    } finally {
      delete process.env.FIELD_ENC_SECRET_OLD;
      process.env.FIELD_ENC_SECRET = 'unit-test-field-enc-secret-0123456789abcd';
    }
  });

  it('getCredential：无 → null；有 → 脱敏视图（不带密文）', async () => {
    prisma.sasacOpenCredential.findFirst.mockResolvedValue(null);
    expect(await service.getCredential('SASAC')).toBeNull();
    prisma.sasacOpenCredential.findFirst.mockResolvedValue({ appKey: 'k1', appSecretEnc: 'sm1:x', createdAt: new Date('2026-11-30T06:02:11Z'), lastUsedAt: null });
    expect(await service.getCredential('SASAC')).toEqual({ appKey: 'k1', createdAt: '2026-11-30T14:02:11+08:00', lastUsedAt: null });
  });

  it('两口径凭证互不串：SHUILI 的 createCredential 只删本口径旧钥；findSecretByKey 按 (profile, appKey) 查', async () => {
    prisma.sasacOpenCredential.deleteMany.mockResolvedValue({ count: 1 });
    prisma.sasacOpenCredential.create.mockImplementation(async ({ data }: any) => ({ id: 'c2', ...data }));
    prisma.user.findUnique.mockResolvedValue(null);
    const shuili = await service.createCredential('SHUILI', { sub: 'u1' });
    expect(prisma.sasacOpenCredential.deleteMany).toHaveBeenLastCalledWith({ where: { profile: 'SHUILI' } });
    expect(prisma.sasacOpenCredential.create.mock.calls[0][0].data).toMatchObject({ profile: 'SHUILI', appKey: shuili.appKey });
    prisma.sasacOpenCredential.findUnique.mockResolvedValue({ id: 'c2', appKey: shuili.appKey, appSecretEnc: prisma.sasacOpenCredential.create.mock.calls[0][0].data.appSecretEnc });
    prisma.sasacOpenCredential.update.mockResolvedValue({});
    await expect(service.findSecretByKey(shuili.appKey, 'SHUILI')).resolves.toBe(shuili.appSecret);
    expect(prisma.sasacOpenCredential.findUnique).toHaveBeenLastCalledWith({ where: { profile_appKey: { profile: 'SHUILI', appKey: shuili.appKey } } });
    // 访问统计与日志按口径过滤
    prisma.sasacOpenAccessLog.count.mockImplementation(async ({ where }: any) => (where.profile === 'SHUILI' ? 4 : 0));
    expect(await service.accessStats('SHUILI')).toMatchObject({ successCount: 4 });
    expect(await service.accessStats('SASAC')).toMatchObject({ successCount: 0 });
    prisma.sasacOpenAccessLog.findMany.mockResolvedValue([]);
    await service.accessLogs('SHUILI', 20, 'success');
    expect(prisma.sasacOpenAccessLog.findMany).toHaveBeenLastCalledWith({ where: { profile: 'SHUILI', statusCode: 200 }, orderBy: { createdAt: 'desc' }, take: 20 });
  });
});
