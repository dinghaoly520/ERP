import { ProjectChangeService } from './change.service';

/** 变更登记服务（2026-11-11 spec §3/§4）：理由必填、白名单+阶段闸门、开标锁、
 *  空变更拒绝、轮次自增、diff 留痕、开标时间→needsAnnouncement+PMI 中文格式同步。 */

const PMI = {
  id: 'p1', status: 'ACTIVE', title: '原名', procurementCategory: '货物', budgetAmount: 100, currentStage: 'INITIATION',
  requesterName: '李四', requesterDepartment: '勘察院', projectOverview: '概况',
  bidOpeningTime: '2026年11月15日 09:00', awardedSupplier: null, contractNumber: 'HT-1', contractAmount: 100, paymentPerformance: '已履约',
  stages: [{ stageKey: 'PROCUREMENT_DEMAND' }, { stageKey: 'INITIATION' }, { stageKey: 'TENDER_DOCUMENT' }],
};
const BP = { id: 'bp1', round: 1, stage: 'SUBMIT', qualification: '旧资格', scope: '旧范围', qualityRequirement: '旧要求' };

const mk = (over: Record<string, any> = {}) => {
  const prisma: any = {
    projectManagementItem: {
      findUnique: jest.fn().mockResolvedValue(over.pmi ?? { ...PMI }),
      update: jest.fn().mockResolvedValue({}),
    },
    bidProject: {
      findFirst: jest.fn().mockResolvedValue(over.bp ?? { ...BP }),
      update: jest.fn().mockResolvedValue({}),
    },
    announcement: {
      // 公告字段变更（2026-12-07 公告区）：from=最新已发布采购公告 metadata
      findFirst: jest.fn().mockResolvedValue(over.announcement ?? null),
    },
    projectChangeRecord: {
      aggregate: jest.fn().mockResolvedValue({ _max: { round: over.maxRound ?? 0 } }),
      // 回显入参（type/round/changeset 随调用数据返回——断言的是服务传了什么）
      create: jest.fn().mockImplementation(({ data }: any) => Promise.resolve({ id: 'cr1', ...data })),
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockResolvedValue({}),
    },
    $transaction: jest.fn(async (fn: any) => fn(prisma)),
  };
  const pmiService: any = { syncBidProjectOpeningFromPmi: jest.fn().mockResolvedValue(undefined) };
  const svc = new ProjectChangeService(prisma, pmiService);
  return { prisma, pmiService, svc };
};

describe('ProjectChangeService.register', () => {
  it('理由空/纯空格 → 400 REASON_REQUIRED', async () => {
    const { svc } = mk();
    await expect(svc.register('p1', 'u1', '张三', { type: 'CHANGE', reason: '   ', fields: { title: '新名' } }))
      .rejects.toMatchObject({ response: { code: 'REASON_REQUIRED' } });
  });

  it('名单字段（biddingUnits）→ 400 FIELD_NOT_ALLOWED 且文案指向流程卡', async () => {
    const { svc } = mk();
    await expect(svc.register('p1', 'u1', '张三', { type: 'CHANGE', reason: 'r', fields: { biddingUnits: '甲、乙' } }))
      .rejects.toMatchObject({ response: { code: 'FIELD_NOT_ALLOWED', error: expect.stringContaining('供应商邀请') } });
  });

  it('白名单外字段 → 400 FIELD_NOT_ALLOWED', async () => {
    const { svc } = mk();
    await expect(svc.register('p1', 'u1', '张三', { type: 'CHANGE', reason: 'r', fields: { projectCode: 'X-1' } }))
      .rejects.toMatchObject({ response: { code: 'FIELD_NOT_ALLOWED' } });
  });

  it('阶段闸门：立项期改 notice 组字段（开标时间）→ 400 STAGE_LOCKED「未进入 采购文件 阶段」', async () => {
    const { svc } = mk();
    await expect(svc.register('p1', 'u1', '张三', { type: 'CHANGE', reason: 'r', fields: { bidOpeningTime: '2026-11-16T01:00:00.000Z' } }))
      .rejects.toMatchObject({ response: { code: 'STAGE_LOCKED', error: expect.stringContaining('采购文件') } });
  });

  it('标段分区（2026-11-12 裁定）：开标后标前锁死（BID_LOCKED），标后可编辑', async () => {
    const { prisma, svc } = mk({ bp: { ...BP, stage: 'OPENING' } });
    await expect(svc.register('p1', 'u1', '张三', { type: 'CHANGE', reason: 'r', fields: { title: '新名' } }))
      .rejects.toMatchObject({ response: { code: 'BID_LOCKED', error: '开标后不可修改标前数据' } });
    const r = await svc.register('p1', 'u1', '张三', { type: 'CHANGE', reason: '定标回填', fields: { awardedSupplier: '中标公司A' } });
    expect(prisma.projectManagementItem.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ awardedSupplier: '中标公司A' }),
    }));
    expect(r.record.round).toBe(1);
  });

  it('标段分区：开标确认前标后锁死（POST_BID_LOCKED「开标确认前，不能编辑标后」）', async () => {
    const { svc } = mk();
    await expect(svc.register('p1', 'u1', '张三', { type: 'CHANGE', reason: 'r', fields: { awardedSupplier: '中标公司A' } }))
      .rejects.toMatchObject({ response: { code: 'POST_BID_LOCKED', error: '开标确认前，不能编辑标后' } });
    await expect(svc.register('p1', 'u1', '张三', { type: 'CHANGE', reason: 'r', fields: { contractNumber: 'HT-2' } }))
      .rejects.toMatchObject({ response: { code: 'POST_BID_LOCKED' } });
  });

  it('值无变化 → 400 NO_CHANGE（防空轮次）', async () => {
    const { svc } = mk();
    await expect(svc.register('p1', 'u1', '张三', { type: 'CHANGE', reason: 'r', fields: { title: '原名' } }))
      .rejects.toMatchObject({ response: { code: 'NO_CHANGE' } });
  });

  it('成功：轮次自增 + PMI 落库 + diff 留痕（label/from/to/stageKey）+ 操作人 displayName', async () => {
    const { prisma, svc } = mk({ maxRound: 2 });
    const r = await svc.register('p1', 'u1', '张三', { type: 'CHANGE', reason: '需求调整', fields: { title: '新名', procurementCategory: '服务' } });
    expect(r.record.round).toBe(3);
    expect(prisma.projectManagementItem.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'p1' },
      data: expect.objectContaining({ title: '新名', procurementCategory: '服务' }),
    }));
    const created = prisma.projectChangeRecord.create.mock.calls[0][0].data;
    expect(created.round).toBe(3);
    expect(created.reason).toBe('需求调整');
    expect(created.operatorName).toBe('张三');
    expect(created.changeset).toEqual(expect.arrayContaining([
      expect.objectContaining({ field: 'title', label: '项目名称', from: '原名', to: '新名', stageKey: 'PROCUREMENT_DEMAND' }),
      expect.objectContaining({ field: 'procurementCategory', label: '采购类别', from: '货物', to: '服务' }),
    ]));
    expect(r.needsAnnouncement).toBe(false);
  });

  it('开标时间变更：needsAnnouncement=true + PMI 中文格式(+08)写入 + 触发既有 sync（阶段=采购文件已到）', async () => {
    const { prisma, pmiService, svc } = mk({ pmi: { ...PMI, currentStage: 'TENDER_DOCUMENT' } });
    // 输入 ISO：2026-11-16T01:00:00Z = 北京 09:00
    const r = await svc.register('p1', 'u1', '张三', { type: 'CHANGE', reason: '延期', fields: { bidOpeningTime: '2026-11-16T01:00:00.000Z' } });
    expect(r.needsAnnouncement).toBe(true);
    expect(prisma.projectManagementItem.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ bidOpeningTime: '2026年11月16日 09:00' }),
    }));
    expect(pmiService.syncBidProjectOpeningFromPmi).toHaveBeenCalledWith('p1', '2026年11月16日 09:00');
  });

  it('立项日期变更（2026-11-24 纯日期控件）：ISO 入库为 Date + 中文(+08)纯日期留痕 + 不触发公告', async () => {
    const { prisma, svc } = mk({ pmi: { ...PMI, initiationDate: new Date('2026-11-01T02:30:00.000Z') } });
    // 前端 localInputToIso('2026-11-24') 产北京零点 ISO：2026-11-23T16:00:00Z
    const r = await svc.register('p1', 'u1', '张三', { type: 'CHANGE', reason: '更正立项日期', fields: { initiationDate: '2026-11-23T16:00:00.000Z' } });
    expect(r.needsAnnouncement).toBe(false);
    expect(prisma.projectManagementItem.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ initiationDate: new Date('2026-11-23T16:00:00.000Z') }),
    }));
    const cs = (r.record.changeset as Array<{ field: string; from: string; to: string }>).find((c) => c.field === 'initiationDate')!;
    expect(cs.from).toBe('2026年11月1日'); // 旧值 ISO → 北京墙上中文纯日期
    expect(cs.to).toBe('2026年11月24日');
  });

  it('立项日期同日（北京墙上同日、时刻不同）→ 计入 NO_CHANGE 防空轮次', async () => {
    const { svc } = mk({ pmi: { ...PMI, initiationDate: new Date('2026-11-24T06:30:00.000Z') } });
    await expect(svc.register('p1', 'u1', '张三', { type: 'CHANGE', reason: 'r', fields: { initiationDate: '2026-11-23T16:00:00.000Z' } }))
      .rejects.toMatchObject({ response: { code: 'NO_CHANGE' } });
  });

  it('合同签订时间变更（2026-12-22）：合同组标后字段——开标确认后可改；ISO 入库为 Date + 中文(+08)纯日期留痕；不触发公告；格式不对 400 点名字段', async () => {
    // 标后组：未开标锁死
    const locked = mk({ pmi: { ...PMI, contractSignDate: null } });
    await expect(locked.svc.register('p1', 'u1', '张三', { type: 'CHANGE', reason: 'r', fields: { contractSignDate: '2026-04-01T16:00:00.000Z' } }))
      .rejects.toMatchObject({ response: { code: 'POST_BID_LOCKED' } });

    const { prisma, svc } = mk({ bp: { ...BP, stage: 'OPENING' }, pmi: { ...PMI, contractSignDate: new Date('2026-03-31T16:00:00.000Z') } });
    // 前端 localInputToIso('2026-04-02') 产北京零点 ISO
    const r = await svc.register('p1', 'u1', '张三', { type: 'CHANGE', reason: '更正签订时间', fields: { contractSignDate: '2026-04-01T16:00:00.000Z' } });
    expect(r.needsAnnouncement).toBe(false);
    expect(prisma.projectManagementItem.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ contractSignDate: new Date('2026-04-01T16:00:00.000Z') }),
    }));
    const cs = (r.record.changeset as Array<{ field: string; label: string; from: string; to: string }>).find((c) => c.field === 'contractSignDate')!;
    expect(cs).toMatchObject({ label: '签订时间', from: '2026年4月1日', to: '2026年4月2日' });

    // 同日（北京墙上同日）→ NO_CHANGE；格式不对 → 400 且文案点「签订时间」
    const same = mk({ bp: { ...BP, stage: 'OPENING' }, pmi: { ...PMI, contractSignDate: new Date('2026-04-01T16:00:00.000Z') } });
    await expect(same.svc.register('p1', 'u1', '张三', { type: 'CHANGE', reason: 'r', fields: { contractSignDate: '2026-04-02T02:30:00.000Z' } }))
      .rejects.toMatchObject({ response: { code: 'NO_CHANGE' } });
    await expect(svc.register('p1', 'u1', '张三', { type: 'CHANGE', reason: 'r', fields: { contractSignDate: '不是日期' } }))
      .rejects.toMatchObject({ response: { code: 'BAD_FIELD_VALUE', error: '签订时间格式不正确' } });
  });

  it('采购文件域字段（资格要求等）→ 400 FIELD_NOT_ALLOWED（2026-11-11 用户裁定：变更范围=项目基本信息）', async () => {
    const { svc } = mk({ pmi: { ...PMI, currentStage: 'TENDER_DOCUMENT' } });
    await expect(svc.register('p1', 'u1', '张三', { type: 'CHANGE', reason: 'r', fields: { qualification: '新资格' } }))
      .rejects.toMatchObject({ response: { code: 'FIELD_NOT_ALLOWED' } });
  });

  it('公告字段（2026-12-07 公告区）：from=已发布公告 metadata、不写 PMI、needsAnnouncement=true、日期中文(+08)留痕', async () => {
    const { prisma, svc } = mk({
      pmi: { ...PMI, projectCode: 'SWHI-TP-1', currentStage: 'PUBLIC_ANNOUNCEMENT' },
      announcement: { metadata: { announcementStart: '2026-12-01T09:00', contactName: '王五' } },
    });
    const r = await svc.register('p1', 'u1', '张三', {
      type: 'CHANGE', reason: '时间调整',
      fields: { announcementStart: '2026-12-08T10:30', contactName: '赵六' },
    });
    expect(r.needsAnnouncement).toBe(true);
    expect(prisma.projectManagementItem.update).not.toHaveBeenCalled();
    const cs = (prisma.projectChangeRecord.create.mock.calls[0][0].data as { changeset: Array<{ field: string; from: string; to: string }> }).changeset;
    expect(cs).toEqual([
      { field: 'announcementStart', label: '公示期（起）', from: '2026年12月1日 09:00', to: '2026年12月8日 10:30', stageKey: 'PUBLIC_ANNOUNCEMENT' },
      { field: 'contactName', label: '联系人', from: '王五', to: '赵六', stageKey: 'PUBLIC_ANNOUNCEMENT' },
    ]);
  });

  it('采购时间（2026-12-07 取值回落）：招标类公告 metadata 无该键 → from 回落公告开标时间 openTime', async () => {
    const { prisma, svc } = mk({
      pmi: { ...PMI, projectCode: 'SWHI-TP-1', currentStage: 'PUBLIC_ANNOUNCEMENT' },
      announcement: { metadata: { openTime: '2026-05-18T14:00' } },
    });
    const r = await svc.register('p1', 'u1', '张三', {
      type: 'CHANGE', reason: '采购时间调整', fields: { procurementTime: '2026-05-30T14:00' },
    });
    expect(r.needsAnnouncement).toBe(true);
    const cs = (prisma.projectChangeRecord.create.mock.calls[0][0].data as { changeset: Array<{ field: string; from: string; to: string }> }).changeset;
    expect(cs).toEqual([
      { field: 'procurementTime', label: '采购时间', from: '2026年5月18日 14:00', to: '2026年5月30日 14:00', stageKey: 'PUBLIC_ANNOUNCEMENT' },
    ]);
  });

  it('公告字段：未发布采购公告 → 400 ANN_CHANGE_NO_SOURCE', async () => {
    const { svc } = mk({ pmi: { ...PMI, projectCode: 'SWHI-TP-1', currentStage: 'PUBLIC_ANNOUNCEMENT' }, announcement: null });
    await expect(svc.register('p1', 'u1', '张三', { type: 'CHANGE', reason: 'r', fields: { contactName: '赵六' } }))
      .rejects.toMatchObject({ response: { code: 'ANN_CHANGE_NO_SOURCE' } });
  });

  it('公告字段：与公告 metadata 同值 → 计入 NO_CHANGE（防空轮次）', async () => {
    const { svc } = mk({
      pmi: { ...PMI, projectCode: 'SWHI-TP-1', currentStage: 'PUBLIC_ANNOUNCEMENT' },
      announcement: { metadata: { contactName: '王五' } },
    });
    await expect(svc.register('p1', 'u1', '张三', { type: 'CHANGE', reason: 'r', fields: { contactName: '王五' } }))
      .rejects.toMatchObject({ response: { code: 'NO_CHANGE' } });
  });

  it('公告字段混提 PMI 字段（项目名称）：两类 diff 并存、PMI 照常落库', async () => {
    const { prisma, svc } = mk({
      pmi: { ...PMI, projectCode: 'SWHI-TP-1', currentStage: 'PUBLIC_ANNOUNCEMENT' },
      announcement: { metadata: { contactName: '王五' } },
    });
    const r = await svc.register('p1', 'u1', '张三', {
      type: 'CHANGE', reason: '双改',
      fields: { title: '新名', contactName: '赵六' },
    });
    expect(r.needsAnnouncement).toBe(true);
    expect(prisma.projectManagementItem.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'p1' }, data: { title: '新名' } }),
    );
    const cs = (prisma.projectChangeRecord.create.mock.calls[0][0].data as { changeset: Array<{ field: string }> }).changeset;
    expect(cs.map(c => c.field)).toEqual(['title', 'contactName']);
  });

  it('ADDENDUM：纯说明补遗（fields 空、reason 必填）仅留痕，不写业务表', async () => {
    const { prisma, svc } = mk();
    const r = await svc.register('p1', 'u1', '张三', { type: 'ADDENDUM', reason: '补遗说明', fields: {} });
    expect(r.record.type).toBe('ADDENDUM');
    expect(prisma.projectManagementItem.update).not.toHaveBeenCalled();
    expect(prisma.bidProject.update).not.toHaveBeenCalled();
  });

  // ── 补遗开标时间调整（2026-12-08 用户裁定：多位一体联动经既有 sync 收口）──
  it('ADDENDUM 带开标时间：写 PMI 中文格式 + diff 留痕 + needsAnnouncement + 触发 sync（与变更同链）', async () => {
    const { prisma, pmiService, svc } = mk({ pmi: { ...PMI, currentStage: 'TENDER_DOCUMENT' } });
    const r = await svc.register('p1', 'u1', '张三', { type: 'ADDENDUM', reason: '为供应商预留充足时间', fields: { bidOpeningTime: '2026-11-16T01:00:00.000Z' } });
    expect(r.needsAnnouncement).toBe(true);
    expect(prisma.projectManagementItem.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ bidOpeningTime: '2026年11月16日 09:00' }),
    }));
    expect(pmiService.syncBidProjectOpeningFromPmi).toHaveBeenCalledWith('p1', '2026年11月16日 09:00');
    const created = prisma.projectChangeRecord.create.mock.calls[0][0].data;
    expect(created.type).toBe('ADDENDUM');
    expect(created.changeset).toEqual(expect.arrayContaining([
      expect.objectContaining({ field: 'bidOpeningTime', label: '开标时间', from: '2026年11月15日 09:00', to: '2026年11月16日 09:00' }),
    ]));
  });

  it('ADDENDUM 带开标时间以外的字段 → 400 FIELD_NOT_ALLOWED（其余修改走变更）', async () => {
    const { svc } = mk({ pmi: { ...PMI, currentStage: 'TENDER_DOCUMENT' } });
    await expect(svc.register('p1', 'u1', '张三', { type: 'ADDENDUM', reason: 'r', fields: { title: '新名' } }))
      .rejects.toMatchObject({ response: { code: 'FIELD_NOT_ALLOWED' } });
  });

  it('ADDENDUM 开标时间同值 → 计入纯说明补遗登记（不写 PMI、不触发 sync）', async () => {
    const { prisma, pmiService, svc } = mk({ pmi: { ...PMI, currentStage: 'TENDER_DOCUMENT' } });
    // PMI 现值 2026年11月15日 09:00 = 北京 09:00 → 2026-11-15T01:00:00Z 同值
    const r = await svc.register('p1', 'u1', '张三', { type: 'ADDENDUM', reason: '补遗说明', fields: { bidOpeningTime: '2026-11-15T01:00:00.000Z' } });
    expect(r.record.type).toBe('ADDENDUM');
    expect(r.needsAnnouncement).toBe(false);
    expect(prisma.projectManagementItem.update).not.toHaveBeenCalled();
    expect(pmiService.syncBidProjectOpeningFromPmi).not.toHaveBeenCalled();
  });
});

describe('ProjectChangeService.list / bindAnnouncement', () => {
  it('list 按 round 倒序 take 100；bindAnnouncement 回填公告 id', async () => {
    const { prisma, svc } = mk();
    await svc.list('p1');
    expect(prisma.projectChangeRecord.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { projectManagementItemId: 'p1' },
      orderBy: { round: 'desc' },
      take: 100,
    }));
    await svc.bindAnnouncement('cr1', 'ann-9');
    expect(prisma.projectChangeRecord.update).toHaveBeenCalledWith({
      where: { id: 'cr1' },
      data: { announcementId: 'ann-9' },
    });
  });
});
