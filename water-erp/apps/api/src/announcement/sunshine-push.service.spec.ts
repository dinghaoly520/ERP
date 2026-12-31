import { SunshinePushService } from './sunshine-push.service';

/* 阳光采购推送服务单测：mock global.fetch + prisma.update。
   锁定：SCM0001 先行→公告侧随后、路径按接口编码、identity 注入、
   status≠0 中止留痕、env 未配 skipped 不触网。 */

const ENV = {
  SUNSHINE_PUSH_ENABLED: 'true',
  SUNSHINE_API_URL: 'http://preplatform2.scjzy.net',
  SUNSHINE_IDENTITY: 'test-identity-0001',
};

const snap = (interfaceCode: 'SCM0002' | 'SCM0004' | 'SCM0006') => ({
  sunshinePublish: {
    enabled: true,
    interfaceCode,
    projectId: 'proj-1',
    issueType: 1,
    isExternal: 1,
    config: {
      planCode: 'SWHI-TP-1', planName: '钻机采购', projectCode: 'SWHI-TP-1', projectName: '钻机采购',
      proctype: 24, type: 11, tenderAmount: 120, centralized: 1,
      handUserName: '张三', handOrganizationName: '采购中心', contacts: '张三', phone: '13800000000', email: 'a@b.c',
      organizationCode: 'ORG1', organizationName: '设计院', organizationUnique: 'U1', parentOrganization: '集团',
      standardQuota: 400, publicQuota: 200, procuringentity: 'PE1', packageName: '钻机采购',
      publishTime: '2026-10-28T10:00', deadline: '2026-11-04T10:00',
      annrequire: 1, annreason: '', startTime: '2026-10-28T10:00', endTime: '2026-10-31T10:00',
      issueUserName: '张三', content: '',
      candidates: [{ packageName: '钻机采购', packageUnique: 'proj-1', supplierName: '甲公司', ranking: 1, companyUnique: 'SUP1', bidAmount: 118 }],
      publicityChangeRound: null as number | null,
    },
  },
});

describe('SunshinePushService', () => {
  let service: SunshinePushService;
  const fetchMock = jest.fn();
  const prisma = { announcement: { update: jest.fn().mockResolvedValue({}) } };

  beforeAll(() => { global.fetch = fetchMock as unknown as typeof fetch; });
  afterAll(() => { // @ts-expect-error 恢复宿主 fetch
    delete global.fetch; });
  beforeEach(() => {
    fetchMock.mockReset();
    prisma.announcement.update.mockReset().mockResolvedValue({});
    Object.entries(ENV).forEach(([k, v]) => (process.env[k] = v));
    service = new SunshinePushService(prisma as never);
  });
  afterEach(() => { Object.keys(ENV).forEach(k => delete process.env[k]); });

  const okBody = { json: async () => ({ status: 0, message: '成功' }) } as unknown as Response;

  it('SCM0002 流程：先推基础信息(/information)再推公告(/announcement)，identity 注入、时间格式、unique 溯源', async () => {
    fetchMock.mockResolvedValue(okBody);
    await service.onPublish({ id: 'ann-1', content: '<p>正文</p>', metadata: snap('SCM0002') });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [u1, b1] = fetchMock.mock.calls[0];
    const [u2, b2] = fetchMock.mock.calls[1];
    expect(u1).toBe('http://preplatform2.scjzy.net/dataService/import/information');
    expect(u2).toBe('http://preplatform2.scjzy.net/dataService/import/announcement');
    const p1 = JSON.parse(b1.body); const p2 = JSON.parse(b2.body);
    expect(p1.identity).toBe('test-identity-0001');
    expect(p1.unique).toBe('proj-1'); // projectId 溯源
    expect(p1.phase).toBe(4); // 采购公告 → 公告已发布
    expect(p1.createTime).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/); // 文档必传（联调实录漏字段）
    expect(p2.planUnique).toBe('proj-1');
    expect(p2.publishTime).toBe('2026-10-28 10:00:00'); // datetime-local → 文档格式
    expect(p2.content).toBe('<p>正文</p>');
    // 留痕 ok
    const rec = prisma.announcement.update.mock.calls[prisma.announcement.update.mock.calls.length - 1][0].data.metadata;
    expect(rec.sunshinePushResult.ok).toBe(true);
    expect(rec.sunshinePushResult.results).toHaveLength(2);
  });

  it('SCM0004：走 /publicity，候选单位与空 changes 集合、isPublicityPublish 随对外口径；公示内容必填直取快照值', async () => {
    fetchMock.mockResolvedValue(okBody);
    const meta = snap('SCM0004');
    meta.sunshinePublish.config.content = '公示正文';
    await service.onPublish({ id: 'ann-2', content: '<p>公告正文</p>', metadata: meta });
    const [u, b] = fetchMock.mock.calls[1];
    expect(u).toContain('/dataService/import/publicity');
    const p = JSON.parse(b.body);
    expect(p.unique).toBe('proj-1-publicity');
    expect(p.phase ?? p.isPublicityPublish).toBe(1);
    expect(p.candidates[0].supplierName).toBe('甲公司');
    expect(p.changes).toEqual([]);
    // 公示内容 String(100) 必传：只取快照值，不再回退公告正文（2026-12-31 文档核定）
    expect(p.content).toBe('公示正文');
    // 阶段落点：中标公示 → 公示已发布(9)
    const base = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(base.phase).toBe(9);
  });

  it('SCM0004/SCM0006：弹窗里填了公示内容就用填的（此前恒被公告正文顶掉）；候选人变更轮次进 changes 集合', async () => {
    fetchMock.mockResolvedValue(okBody);
    const meta = snap('SCM0004');
    meta.sunshinePublish.config.content = '  经办填写的公示内容  ';
    meta.sunshinePublish.config.publicityChangeRound = 2;
    await service.onPublish({ id: 'ann-2b', content: '<p>公告正文</p>', metadata: meta });
    const p = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(p.content).toBe('经办填写的公示内容');
    expect(p.changes).toEqual([{
      round: 2,
      candidates: [{ packageName: '钻机采购', packageUnique: 'proj-1', supplierName: '甲公司', ranking: 1 }],
    }]);
    // 候选单位集合本体照常带投标金额
    expect(p.candidates[0]).toHaveProperty('bidAmount', 118);

    fetchMock.mockClear();
    fetchMock.mockResolvedValue(okBody);
    const term = snap('SCM0006');
    term.sunshinePublish.config.content = '终止招标公示内容';
    await service.onPublish({ id: 'ann-2c', content: '<p>流标公告正文</p>', metadata: term });
    const t = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(t.content).toBe('终止招标公示内容');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).phase).toBe(-1); // 流标公告 → 流标（不是 -2 终止招标）
  });

  it('基础信息返回非 0（status=4 主体缺失）→ 中止后续推送并留痕失败', async () => {
    fetchMock.mockResolvedValueOnce({ json: async () => ({ status: 4, message: '主体数据缺失' }) } as unknown as Response);
    await service.onPublish({ id: 'ann-3', content: 'x', metadata: snap('SCM0002') });
    expect(fetchMock).toHaveBeenCalledTimes(1); // 公告侧不再推
    const rec = prisma.announcement.update.mock.calls[prisma.announcement.update.mock.calls.length - 1][0].data.metadata;
    expect(rec.sunshinePushResult.ok).toBe(false);
    expect(rec.sunshinePushResult.results[0].status).toBe(4);
  });

  it('env 未启用 → skipped 留痕、不触网', async () => {
    delete process.env.SUNSHINE_PUSH_ENABLED;
    await service.onPublish({ id: 'ann-4', content: 'x', metadata: snap('SCM0002') });
    expect(fetchMock).not.toHaveBeenCalled();
    const rec = prisma.announcement.update.mock.calls[prisma.announcement.update.mock.calls.length - 1][0].data.metadata;
    expect(rec.sunshinePushResult.skipped).toBe(true);
  });

  it('快照未启用/缺失 → 完全静默（无留痕）', async () => {
    await service.onPublish({ id: 'ann-5', content: 'x', metadata: { other: 1 } });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(prisma.announcement.update).not.toHaveBeenCalled();
  });

  /* 本地必传校验兜底（2026-12-31 按接口文档 V2.0.6.1 原件核定后加）：
     违规报文推出去必被平台 status=1 打回、且公告侧无补推入口——宁可 blocked 留痕不外发 */
  const lastRec = () => prisma.announcement.update.mock.calls[prisma.announcement.update.mock.calls.length - 1][0].data.metadata;

  it('SCM0004 公示内容缺失（文档 String(100) 必传）→ 不外发，留痕 blocked', async () => {
    await service.onPublish({ id: 'ann-g1', content: '<p>正文</p>', metadata: snap('SCM0004') });
    expect(fetchMock).not.toHaveBeenCalled();
    const rec = lastRec();
    expect(rec.sunshinePushResult.blocked).toBe(true);
    expect(rec.sunshinePushResult.ok).toBe(false);
    expect(rec.sunshinePushResult.results[0].message).toContain('公示内容未填写');
  });

  it('SCM0004 公示内容超 100 字 → 不外发，留痕点名', async () => {
    const over = snap('SCM0004');
    over.sunshinePublish.config.content = '字'.repeat(101);
    await service.onPublish({ id: 'ann-g2', content: 'x', metadata: over });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(lastRec().sunshinePushResult.results[0].message).toContain('超过 100 字');
  });

  it('SCM0004 候选单位缺投标金额（文档必传 double）→ 不外发，留痕点名候选单位', async () => {
    const noBid = snap('SCM0004');
    noBid.sunshinePublish.config.content = '公示内容';
    noBid.sunshinePublish.config.candidates = [
      { packageName: '钻机采购', packageUnique: 'proj-1', supplierName: '乙公司', ranking: 1, companyUnique: 'SUP2', bidAmount: null as unknown as number },
    ];
    await service.onPublish({ id: 'ann-g3', content: 'x', metadata: noBid });
    expect(fetchMock).not.toHaveBeenCalled();
    const msg = lastRec().sunshinePushResult.results[0].message;
    expect(msg).toContain('投标金额');
    expect(msg).toContain('乙公司');
  });

  it('SCM0001 必传数值缺失（tenderAmount null，文档必传 double）→ 不外发，留痕点名缺失字段', async () => {
    const noAmt = snap('SCM0002');
    noAmt.sunshinePublish.config.tenderAmount = null as unknown as number;
    await service.onPublish({ id: 'ann-g4', content: 'x', metadata: noAmt });
    expect(fetchMock).not.toHaveBeenCalled();
    const msg = lastRec().sunshinePushResult.results[0].message;
    expect(msg).toContain('招标金额');
    expect(msg).not.toContain('限额'); // 其余数值字段齐，只点名缺的那项
  });

  it('SCM0006 公示内容留空 → 回退公告正文纯文本摘录：剥 HTML 标签、解码实体、超长截 2000 字', async () => {
    fetchMock.mockResolvedValue(okBody);
    const term = snap('SCM0006');
    await service.onPublish({ id: 'ann-h1', content: `<p>${'流'.repeat(3000)}</p>`, metadata: term });
    const t = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(t.content).toHaveLength(2000);
    expect(t.content).not.toContain('<');
    expect(t.content.startsWith('流')).toBe(true);

    // 短正文：标签剥净、实体解码
    fetchMock.mockClear();
    fetchMock.mockResolvedValue(okBody);
    await service.onPublish({ id: 'ann-h2', content: '<p>流标&nbsp;公告正文</p>', metadata: snap('SCM0006') });
    const t2 = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(t2.content).toBe('流标 公告正文');
  });

  it('SCM0006 公示内容填写超 2000 字 → 不外发，留痕点名', async () => {
    const over = snap('SCM0006');
    over.sunshinePublish.config.content = '字'.repeat(2001);
    await service.onPublish({ id: 'ann-h3', content: 'x', metadata: over });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(lastRec().sunshinePushResult.results[0].message).toContain('2000');
  });
});

/* 中标结果（SCM0005，2026-12-07）：不走公告快照——中标通知书发出链路解析好既成事实后调 onAwardResult。
   锁定：单接口直发 /result（不前置 SCM0001）、unique 派生自 planUnique、winnings 字段齐、
   信用代码/金额缺失不外发、env 未配 skipped、留痕落 SystemConfig 而非公告。 */
describe('SunshinePushService — 中标结果 SCM0005', () => {
  let service: SunshinePushService;
  const fetchMock = jest.fn();
  const prisma = {
    systemConfig: { upsert: jest.fn().mockResolvedValue({}), findUnique: jest.fn() },
    announcement: { update: jest.fn().mockResolvedValue({}) },
  };
  const input = {
    projectId: 'bid-1',
    planUnique: 'pmi-1',
    packageName: '钻机采购',
    supplierName: '甲公司',
    creditCode: '91510000MA000000XX',
    winningAmount: 118.5,
    companyUnique: '91510000MA000000XX',
    content: '钻机采购项目中标结果：中标人甲公司，中标金额 118.5 万元。',
    issueUserName: '张三',
    isPublicityPublish: 1 as const,
  };

  beforeAll(() => { global.fetch = fetchMock as unknown as typeof fetch; });
  afterAll(() => { // @ts-expect-error 恢复宿主 fetch
    delete global.fetch; });
  beforeEach(() => {
    fetchMock.mockReset();
    prisma.systemConfig.upsert.mockReset().mockResolvedValue({});
    prisma.systemConfig.findUnique.mockReset();
    Object.entries(ENV).forEach(([k, v]) => (process.env[k] = v));
    service = new SunshinePushService(prisma as never);
  });
  afterEach(() => { Object.keys(ENV).forEach(k => delete process.env[k]); });

  const lastRecord = () => JSON.parse(prisma.systemConfig.upsert.mock.calls[prisma.systemConfig.upsert.mock.calls.length - 1][0].create.value);

  it('单接口直发 /result：不前置基础信息，unique 派生自 planUnique，winnings 字段齐、金额为万元原值', async () => {
    fetchMock.mockResolvedValue({ json: async () => ({ status: 0, msg: '成功' }) } as unknown as Response);
    const record = await service.onAwardResult(input);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://preplatform2.scjzy.net/dataService/import/result');
    const p = JSON.parse(init.body);
    expect(p).toMatchObject({
      identity: 'test-identity-0001',
      planUnique: 'pmi-1',
      unique: 'pmi-1-result',
      content: input.content,
      issueUserName: '张三',
      isPublicityPublish: 1,
      winnings: [{
        packageName: '钻机采购', packageUnique: 'pmi-1', supplierName: '甲公司',
        supplierCode: '91510000MA000000XX', winningAmount: 118.5, companyUnique: '91510000MA000000XX',
      }],
    });
    expect(p.publishTime).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    expect(record.ok).toBe(true);
    // 留痕落 SystemConfig（按项目键、整条覆盖），不碰公告 metadata
    expect(prisma.systemConfig.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { key: 'sunshine:award-result:bid-1' },
      update: { value: expect.any(String) },
    }));
    expect(lastRecord().ok).toBe(true);
    expect(prisma.announcement.update).not.toHaveBeenCalled();
  });

  const baseInfo = {
    config: {
      planCode: 'SWHI-TP-1', planName: '钻机采购', projectCode: 'SWHI-TP-1', projectName: '钻机采购',
      proctype: 24, type: 11, tenderAmount: 120, centralized: 1 as const,
      handUserName: '张三', handOrganizationName: '采购中心', contacts: '张三', phone: '13800000000', email: 'a@b.c',
      organizationCode: 'ORG1', organizationName: '设计院', organizationUnique: 'U1', parentOrganization: '集团',
      standardQuota: 400, publicQuota: 200, procuringentity: 'PE1', packageName: '钻机采购',
    },
    issueType: 1 as const,
    isExternal: 1 as const,
  };

  it('带招标基础信息（本项目同步发布过）→ 先推 SCM0001（阶段落「招标完成 10」）再推 SCM0005，留痕两条', async () => {
    fetchMock.mockResolvedValue({ json: async () => ({ status: 0, msg: '成功' }) } as unknown as Response);
    const record = await service.onAwardResult({ ...input, baseInfo });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [u1, b1] = fetchMock.mock.calls[0];
    const [u2] = fetchMock.mock.calls[1];
    expect(u1).toBe('http://preplatform2.scjzy.net/dataService/import/information');
    expect(u2).toBe('http://preplatform2.scjzy.net/dataService/import/result');
    const base = JSON.parse(b1.body);
    expect(base).toMatchObject({
      identity: 'test-identity-0001', unique: 'pmi-1', phase: 10, planCode: 'SWHI-TP-1', procuringentity: 'PE1',
      tenderPackage: [{ unique: 'pmi-1', name: '钻机采购' }],
    });
    expect(base.createTime).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    expect(record.ok).toBe(true);
    expect(record.results.map(r => r.iface)).toEqual(['SCM0001', 'SCM0005']);
    expect(lastRecord().results).toHaveLength(2);
  });

  it('时间字段恒按北京时间：宿主是 UTC 时（CI、未做时区对齐的容器）createTime / publishTime 仍是北京墙上时间', async () => {
    // jest 沙箱里的 process.env 是副本，改时区须在真实进程上改（同 logging/log-format.util.spec 先例）
    const run = require('node:vm').runInThisContext as (code: string) => unknown;
    const origTz = run('process.env.TZ') as string | undefined;
    run('process.env.TZ = "UTC"');
    try {
      const beijingNow = () => new Intl.DateTimeFormat('sv-SE', {
        timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
      }).format(new Date()).replace('T', ' ');
      fetchMock.mockResolvedValue({ json: async () => ({ status: 0, msg: '成功' }) } as unknown as Response);
      const before = beijingNow();
      await service.onAwardResult({ ...input, baseInfo });
      const after = beijingNow();
      const createTime = JSON.parse(fetchMock.mock.calls[0][1].body).createTime;
      const publishTime = JSON.parse(fetchMock.mock.calls[1][1].body).publishTime;
      for (const t of [createTime, publishTime]) {
        expect(t >= before && t <= after).toBe(true); // 落在前后两次北京时刻之间；宿主 UTC 取值会早 8 小时
      }
    } finally {
      run(origTz === undefined ? 'delete process.env.TZ' : `process.env.TZ = ${JSON.stringify(origTz)}`);
    }
  });

  it('基础信息被平台拒收 → 中标结果不再推，留痕 ok=false 且首条是 SCM0001 的原因', async () => {
    fetchMock.mockResolvedValue({ json: async () => ({ status: 4, message: '主体数据缺失' }) } as unknown as Response);
    const record = await service.onAwardResult({ ...input, baseInfo });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(record.ok).toBe(false);
    expect(record.results[0]).toMatchObject({ iface: 'SCM0001', status: 4 });
  });

  it('平台返回非 0（status=4 主体缺失）→ ok=false 留痕带平台原因，不抛出', async () => {
    fetchMock.mockResolvedValue({ json: async () => ({ status: 4, message: '主体数据缺失' }) } as unknown as Response);
    const record = await service.onAwardResult(input);
    expect(record.ok).toBe(false);
    expect(record.results[0]).toMatchObject({ iface: 'SCM0005', status: 4, message: '主体数据缺失' });
    expect(lastRecord().ok).toBe(false);
  });

  it('信用代码缺失 → 本地拦下不外发（blocked 留痕）', async () => {
    const record = await service.onAwardResult({ ...input, creditCode: null });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(record).toMatchObject({ ok: false, blocked: true });
    expect(record.results[0].message).toContain('统一社会信用代码');
    expect(lastRecord().blocked).toBe(true);
  });

  it('中标金额缺失 → 本地拦下不外发', async () => {
    const record = await service.onAwardResult({ ...input, winningAmount: null });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(record.blocked).toBe(true);
    expect(record.results[0].message).toContain('中标金额');
  });

  it('env 未启用 → skipped 留痕、不触网', async () => {
    delete process.env.SUNSHINE_PUSH_ENABLED;
    const record = await service.onAwardResult(input);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(record.skipped).toBe(true);
    expect(lastRecord().skipped).toBe(true);
  });

  it('getAwardResult：读回留痕；无记录/坏 JSON → null 不抛', async () => {
    prisma.systemConfig.findUnique.mockResolvedValueOnce({ value: JSON.stringify({ at: 't', baseUrl: 'b', ok: true, config: {}, results: [] }) });
    expect(await service.getAwardResult('bid-1')).toMatchObject({ ok: true });
    expect(prisma.systemConfig.findUnique).toHaveBeenCalledWith({ where: { key: 'sunshine:award-result:bid-1' } });
    prisma.systemConfig.findUnique.mockResolvedValueOnce(null);
    expect(await service.getAwardResult('bid-1')).toBeNull();
    prisma.systemConfig.findUnique.mockResolvedValueOnce({ value: '{坏' });
    expect(await service.getAwardResult('bid-1')).toBeNull();
  });
});
