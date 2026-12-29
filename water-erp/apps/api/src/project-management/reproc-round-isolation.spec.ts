import { BadRequestException, ConflictException } from '@nestjs/common';
import { ProjectManagementService } from './project-management.service';

/** 2026-10-28 二轮隔离（spec 2026-10-28-pmi-reproc-round-isolation）：
 *  1) reproc：旧轮 PMI 开标/获取时间快照到旧轮 BidProject + PMI 清空；
 *  2) EXPERT_SELECTION 完成闸按轮数专家（第一轮抽过不能让第二轮免抽）；
 *  3) SUPPLIER_INVITATION 完成闸只数本轮回执。 */
describe('流标再采第二轮隔离', () => {
  const mkService = (prisma: Record<string, any>) =>
    new ProjectManagementService(
      prisma as never,
      {} as never,
      { analyzeProjectDetail: jest.fn().mockResolvedValue({ summary: {}, fileAnalyses: [] }) } as never,
      {} as never,
      {} as never, // ocr（第 5 位必选，df6127cfa 挪入必选区）
      {} as never,
      {} as never,
      { checkStageGate: jest.fn().mockResolvedValue([]) } as never,
      {} as never,
      {} as never,
      {} as never,
      { assertScoreStandardComplete: jest.fn().mockResolvedValue(undefined) } as never,
      {} as never,
      {} as never, // aiFieldExtract（2026-12-29 统一字段提取；本文件的用例不触达）
    );

  // ── 1) reproc 快照 + 清空 ──
  const R1_STAGES = [
    { stageKey: 'PROCUREMENT_DEMAND', stageOrder: 1, round: 1, status: 'COMPLETED' },
    { stageKey: 'INITIATION', stageOrder: 2, round: 1, status: 'COMPLETED' },
    { stageKey: 'TENDER_DOCUMENT', stageOrder: 3, round: 1, status: 'COMPLETED' },
    { stageKey: 'PUBLIC_ANNOUNCEMENT', stageOrder: 4, round: 1, status: 'COMPLETED' },
    { stageKey: 'SUPPLIER_INVITATION', stageOrder: 5, round: 1, status: 'COMPLETED' },
    { stageKey: 'EXPERT_SELECTION', stageOrder: 6, round: 1, status: 'COMPLETED' },
    { stageKey: 'BID_EVALUATION', stageOrder: 7, round: 1, status: 'IN_PROGRESS' },
    { stageKey: 'AWARD_DECISION', stageOrder: 8, round: 1, status: 'NOT_STARTED' },
    { stageKey: 'CONTRACT', stageOrder: 9, round: 1, status: 'NOT_STARTED' },
  ];

  const mkReprocPrisma = (opts: { timesAlreadyCleared?: boolean; bp?: Record<string, unknown> } = {}) => {
    const tx = {
      projectManagementStage: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        deleteMany: jest.fn().mockResolvedValue({ count: 2 }),
        createMany: jest.fn().mockResolvedValue({ count: 3 }),
      },
      bidProject: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      projectManagementItem: { update: jest.fn().mockResolvedValue({ id: 'pmi-1' }) },
    };
    return {
      // 分析缓存共享层（2026-11-25）：默认 DB 无缓存
      systemConfig: { findUnique: jest.fn().mockResolvedValue(null), upsert: jest.fn(), delete: jest.fn() },
      projectManagementItem: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'pmi-1',
          projectCode: 'SWHI-TP-2026102801',
          procurementMethod: '竞价采购',
          currentRound: 1,
          status: 'ACTIVE',
          requesterName: '张三', requesterDepartment: '采购中心', title: '二轮隔离测试项目',
          procurementCategory: '服务', budgetAmount: null, projectReason: '', supplierRequirements: '',
          initiationDate: null, procurementOrganizationForm: '', isAnnualBudget: false,
          bidOpeningTime: opts.timesAlreadyCleared ? null : '2026年10月20日14:00',
          documentAcquireTime: opts.timesAlreadyCleared ? null : '2026年10月10日09:00至2026年10月15日15:00',
          stages: R1_STAGES,
        }),
      },
      bidProject: {
        findFirst: jest.fn().mockResolvedValue(
          opts.bp ?? { stage: 'ABORTED', riskNote: '流标（竞价采购，投标供应商 2 家）' },
        ),
      },
      projectManagementStage: {
        findMany: jest.fn().mockResolvedValue([
          { stageName: '定标', attachments: [] },
          { stageName: '合同', attachments: [] },
        ]),
      },
      $transaction: jest.fn().mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => fn(tx)),
      __tx: tx,
    };
  };

  it('reproc：旧轮时间快照到旧轮 BidProject + PMI 两字段清空 + currentRound 推进', async () => {
    const prisma = mkReprocPrisma();
    const svc = mkService(prisma);
    await expect(svc.reproc('pmi-1', { startStageKey: 'TENDER_DOCUMENT' } as never)).resolves.toMatchObject({ round: 2 });
    // 快照：写到旧轮（round:1）项目行。2026-10-30 类型闸修复：PMI 列是自由文本
    // （String?，中文格式「2026年10月20日14:00」），快照列是 DateTime?——直赋字符串在
    // 真实 Prisma 必炸 PrismaClientValidationError（此前 mock prisma + Date 形状测不出）。
    // parseFlexibleDate 尽力解析。「文件获取时间」快照停写（2026-11-20 字段退役）。
    // parseFlexibleDate 恒按北京时间解析（不随宿主时区）：「2026年10月20日14:00」= 06:00Z——
    // 期望值同样显式写成北京时间瞬间，别用 new Date(y,m,d,h)（那是宿主本地时刻，UTC runner 必漂 8 小时）
    expect(prisma.__tx.bidProject.updateMany).toHaveBeenCalledWith({
      where: { projectManagementItemId: 'pmi-1', round: 1 },
      data: {
        roundOpeningTime: new Date(Date.UTC(2026, 9, 20, 14, 0) - 8 * 3600_000),
      },
    });
    // 清空：PMI 更新包含两字段置 null（信息不含旧值，仅供合并进 infoData 的确认字段）
    const pmiUpdate = prisma.__tx.projectManagementItem.update.mock.calls[0][0];
    expect(pmiUpdate.data.bidOpeningTime).toBeNull();
    expect(pmiUpdate.data.documentAcquireTime).toBeNull();
    expect(pmiUpdate.data.currentRound).toBe(2);
    // 2026-10-30 用户裁定补齐：同轮次作用域的三个展示字段一并清空
    //（项目概况=旧轮采购文件提取物；专家评审=新轮重新抽取；供应商邀请=新轮重新邀请）
    expect(pmiUpdate.data.projectOverview).toBeNull();
    expect(pmiUpdate.data.expertInfo).toBeNull();
    expect(pmiUpdate.data.invitedSuppliers).toBeNull();
  });

  it('reproc：时间文本不可解析（如「另行通知」）→ 快照置 null 不炸、流程照常开新轮', async () => {
    const prisma = mkReprocPrisma();
    prisma.projectManagementItem.findUnique.mockResolvedValue({
      ...await prisma.projectManagementItem.findUnique(),
      bidOpeningTime: '开标时间另行通知',
      documentAcquireTime: null,
    });
    const svc = mkService(prisma);
    await expect(svc.reproc('pmi-1', { startStageKey: 'TENDER_DOCUMENT' } as never)).resolves.toMatchObject({ round: 2 });
    expect(prisma.__tx.bidProject.updateMany).toHaveBeenCalledWith({
      where: { projectManagementItemId: 'pmi-1', round: 1 },
      data: { roundOpeningTime: null },
    });
  });

  // ── CR-03（2026-11-12 代码审查移交）：流标判定 abortedAt 臂 ──
  it('CR-03：终止联动流标后归档（ARCHIVED+联动前缀+abortedAt）→ 再次采购放行，不再 409', async () => {
    // 联动流标 note 前缀「项目终止联动流标（」本就不匹配 startsWith('流标')——归档后
    // 旧判据只剩启发式臂即误判未流标；abortedAt 列（#79 延伸，两 abort 写点都置值、
    // 只置不清）是可靠判据。
    const prisma = mkReprocPrisma({
      bp: { stage: 'ARCHIVED', riskNote: '项目终止联动流标（2026年11月12日 10:00，操作人 张三，终止原因：预算调整）', abortedAt: new Date(2026, 10, 12, 10, 0) },
    });
    const svc = mkService(prisma);
    await expect(svc.reproc('pmi-1', { startStageKey: 'TENDER_DOCUMENT' } as never)).resolves.toMatchObject({ round: 2 });
  });

  it('CR-03：存量已归档流标行（ARCHIVED+流标前缀+abortedAt null，列落地前数据）→ 启发式臂保留仍放行', async () => {
    const prisma = mkReprocPrisma({
      bp: { stage: 'ARCHIVED', riskNote: '流标（竞价采购，投标供应商 2 家）', abortedAt: null },
    });
    const svc = mkService(prisma);
    await expect(svc.reproc('pmi-1', { startStageKey: 'TENDER_DOCUMENT' } as never)).resolves.toMatchObject({ round: 2 });
  });

  it('CR-03：非流标归档行（ARCHIVED+无流标痕迹+abortedAt null）→ 仍 409 BID_NOT_ABORTED', async () => {
    const prisma = mkReprocPrisma({
      bp: { stage: 'ARCHIVED', riskNote: '正常归档', abortedAt: null },
    });
    const svc = mkService(prisma);
    const err = await svc.reproc('pmi-1', { startStageKey: 'TENDER_DOCUMENT' } as never).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ConflictException);
    expect((err as ConflictException).getStatus()).toBe(409);
  });

  it('reproc：两时间本就为空 → 跳过快照（不产生空写），PMI 更新仍含清空值幂等无害', async () => {
    const prisma = mkReprocPrisma({ timesAlreadyCleared: true });
    const svc = mkService(prisma);
    await expect(svc.reproc('pmi-1', { startStageKey: 'TENDER_DOCUMENT' } as never)).resolves.toMatchObject({ round: 2 });
    expect(prisma.__tx.bidProject.updateMany).not.toHaveBeenCalled();
    const pmiUpdate = prisma.__tx.projectManagementItem.update.mock.calls[0][0];
    expect(pmiUpdate.data.bidOpeningTime).toBeNull();
    expect(pmiUpdate.data.documentAcquireTime).toBeNull();
  });

  // ── 1b) 确认信息落库（2026-10-30 用户口径：采购需求/立项部分采用向导新确认的信息）──
  it('reproc：向导确认页改动字段（需求/立项信息+预算+方式）→ 差异落库到 PMI 基本信息', async () => {
    const prisma = mkReprocPrisma();
    const svc = mkService(prisma);
    await expect(svc.reproc('pmi-1', {
      startStageKey: 'TENDER_DOCUMENT',
      procurementMethod: '邀请招标',
      basicInfo: {
        requesterName: '李新确认',          // 申请人改动
        title: '便携式全液压岩心钻机采购（二代）', // 事项名改动
        projectReason: '新事由',              // 事由改动
        budgetAmount: 990000,                // 预算改动（原 null）
      },
    } as never)).resolves.toMatchObject({ round: 2 });
    const pmiUpdate = prisma.__tx.projectManagementItem.update.mock.calls[0][0];
    expect(pmiUpdate.data.requesterName).toBe('李新确认');
    expect(pmiUpdate.data.title).toBe('便携式全液压岩心钻机采购（二代）');
    expect(pmiUpdate.data.projectReason).toBe('新事由');
    expect(pmiUpdate.data.budgetAmount).toBe(990000);
    expect(pmiUpdate.data.procurementMethod).toBe('邀请招标');
    // 未改动字段不下发不覆盖（需求部门/类别/立项日期保持原值）
    expect(pmiUpdate.data.requesterDepartment).toBeUndefined();
    expect(pmiUpdate.data.procurementCategory).toBeUndefined();
  });

  // ── 2) EXPERT_SELECTION 完成闸分轮 ──
  const mkGatePrisma = (opts: { round2Experts: number }) => {
    const bpByRound: Record<number, { id: string }> = { 1: { id: 'bp-r1' }, 2: { id: 'bp-r2' } };
    return {
      systemConfig: { findUnique: jest.fn().mockResolvedValue(null), upsert: jest.fn(), delete: jest.fn() },
      projectManagementStage: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'st-exp', stageKey: 'EXPERT_SELECTION', stageOrder: 6, round: 2,
          status: 'IN_PROGRESS', projectManagementItemId: 'pmi-1',
          officialTenderAttachmentId: null,
        }),
        findMany: jest.fn().mockResolvedValue([
          { stageKey: 'PROCUREMENT_DEMAND', stageOrder: 1 },
          { stageKey: 'BID_EVALUATION', stageOrder: 7 },
        ]),
        update: jest.fn().mockResolvedValue({ id: 'st-exp', status: 'COMPLETED' }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      projectManagementItem: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'pmi-1', status: 'ACTIVE', title: '测试', currentStage: 'EXPERT_SELECTION',
          currentRound: 2, procurementMethod: '竞价采购', stages: [],
        }),
        update: jest.fn().mockResolvedValue({ id: 'pmi-1' }),
      },
      bidProject: {
        findFirst: jest.fn().mockImplementation((args: any) => bpByRound[args?.where?.round as number] ?? null),
      },
      bidExpert: { count: jest.fn().mockResolvedValue(opts.round2Experts) },
      invitationRsvp: { findMany: jest.fn().mockResolvedValue([]) },
    };
  };

  it('专家闸分轮：第二轮项目 0 专家 → 拦截（第一轮抽过不算数）', async () => {
    const prisma = mkGatePrisma({ round2Experts: 0 });
    const svc = mkService(prisma);
    await expect(
      svc.updateStage('pmi-1', 'EXPERT_SELECTION', { status: 'COMPLETED', round: 2 } as never),
    ).rejects.toThrow(BadRequestException);
    expect(prisma.bidExpert.count).toHaveBeenCalledWith({ where: { projectId: 'bp-r2' } });
  });

  it('专家闸分轮：第二轮项目已有专家 → 放行完成', async () => {
    const prisma = mkGatePrisma({ round2Experts: 5 });
    const svc = mkService(prisma);
    await expect(
      svc.updateStage('pmi-1', 'EXPERT_SELECTION', { status: 'COMPLETED', round: 2 } as never),
    ).resolves.toMatchObject({ status: 'COMPLETED' });
  });

  // ── 3) SUPPLIER_INVITATION 完成闸只数本轮回执 ──
  it('邀请闸分轮：回执查询只查本轮 BidProject 名下（旧轮回执不计入新轮完成判定）', async () => {
    const prisma = mkGatePrisma({ round2Experts: 5 });
    prisma.projectManagementStage.findFirst.mockResolvedValue({
      id: 'st-sup', stageKey: 'SUPPLIER_INVITATION', stageOrder: 5, round: 2,
      status: 'IN_PROGRESS', projectManagementItemId: 'pmi-1', officialTenderAttachmentId: null,
    });
    prisma.projectManagementItem.findUnique.mockResolvedValue({
      id: 'pmi-1', status: 'ACTIVE', title: '测试', currentStage: 'SUPPLIER_INVITATION',
      currentRound: 2, procurementMethod: '竞价采购', stages: [],
    });
    prisma.invitationRsvp.findMany.mockResolvedValue([
      { supplierId: 's1', status: 'ACCEPTED', respondedAt: new Date() },
      { supplierId: 's2', status: 'ACCEPTED', respondedAt: new Date() },
      { supplierId: 's3', status: 'ACCEPTED', respondedAt: new Date() },
    ]);
    const svc = mkService(prisma);
    await expect(
      svc.updateStage('pmi-1', 'SUPPLIER_INVITATION', { status: 'COMPLETED', round: 2, confirmedThreshold: 3 } as never),
    ).resolves.toMatchObject({ status: 'COMPLETED' });
    // 2026-11-26 完成闸改并集形态（第 1 轮并入 PMI id 兜底存量行）：第 ≥2 轮仍只查本轮
    // BP 名下——in 数组不得混入 PMI id（分轮隔离语义不变，仅形态从裸串改 in 列表）
    expect(prisma.invitationRsvp.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { projectId: { in: ['bp-r2'] } } }),
    );
  });
});
