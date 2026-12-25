/**
 * 合同履约管理（2026-12-25 spec docs/superpowers/specs/2026-12-25-contract-performance-design.md）后端补能力（Task 5b）：
 *  - deleteFulfillment：仅待履约／异常节点可删（已完成锁定），删后按合同维度消解到期提醒待办；
 *  - updateFulfillment 重开：已完成 → 待履约，前提是项目管理项「合同」步骤尚未完成（指针在合同步骤上，或该步骤行未置完成）；
 *  - updateFulfillment 编辑：待履约／异常节点可改名称／到期日／类型，校验与新增同一把尺；
 *  - 免凭证完成：SystemConfig `contract_perf_source:<合同>` 存在的合同（节点由合同正本拆分生成）置 done 不要求
 *    proofAssetId；没有该键的既有台账合同维持 FULFILLMENT_PROOF_REQUIRED。
 * 直接构造 service（Object.create + 挂 prisma/notifications 替身）：合同闸门、公司范围都走真实实现，只换掉数据库。
 */
import { ContractService } from './contract.service';

type HttpErr = { getStatus: () => number; response: Record<string, any> };

/** 取被拒的原因；没被拒（promise 兑现）直接判用例失败 */
const err = async (p: Promise<unknown>): Promise<HttpErr> =>
  p.then(
    () => {
      throw new Error('期望被拒绝，实际兑现了');
    },
    (e: unknown) => e as HttpErr,
  );

const ACTOR = { userId: 'user-1', username: '经办人' };
const PMI_ID = 'pmi-01';
const SOURCE_KEY = 'contract_perf_source:contract-1';
const FULFILLMENT_UPDATED_AT = new Date('2026-12-25T08:01:00.000Z');
const DONE_AT = new Date('2026-12-20T00:00:00.000Z');
const LOCKED = { error: '履约节点已完成，凭证和节点内容均不可覆盖', code: 'FULFILLMENT_LOCKED' };

const CONTRACT_SELECT = { id: true, status: true, supplierId: true, signedAssetId: true, projectManagementItemId: true };
const contractOf = (over: Record<string, unknown> = {}) => ({
  id: 'contract-1', status: 'performing', supplierId: 'supplier-1', signedAssetId: 'signed-asset', projectManagementItemId: PMI_ID, ...over,
});

/**
 * 履约节点替身：status 默认 pending、无凭证；`afterUpdate` 是事务里 findUnique 回的「更新后」行。
 * prisma.systemConfig.findUnique 按键回：有键＝节点由合同履约拆分生成（免凭证）。
 */
const mk = (opts: {
  fulfillment?: Record<string, unknown>;
  contract?: Record<string, unknown>;
  /** 免凭证判据：true=有来源留痕键；false=没有；'unset'=根本不给 systemConfig 替身（不该被读到） */
  performanceSource?: boolean | 'unset';
  pmi?: Record<string, unknown> | null;
  contractStep?: Record<string, unknown> | null;
} = {}) => {
  const fulfillment = {
    id: 'fulfillment-1',
    contractId: 'contract-1',
    type: 'milestone',
    title: '质保期',
    status: 'pending',
    dueDate: new Date('2027-06-30T00:00:00.000Z'),
    proofAssetId: null,
    note: null,
    updatedAt: FULFILLMENT_UPDATED_AT,
    contract: contractOf(opts.contract),
    ...opts.fulfillment,
  };
  const prisma: any = {
    fileAsset: { findFirst: jest.fn().mockResolvedValue({ id: 'asset-1' }), findMany: jest.fn().mockResolvedValue([]) },
    // 带凭证完成时 assertContractDocumentAsset 查「该凭证是否已挂在别的合同／节点／通知书上」：默认都没有
    contract: { findFirst: jest.fn().mockResolvedValue(null) },
    awardLetterDelivery: { findFirst: jest.fn().mockResolvedValue(null) },
    contractFulfillment: {
      // 按节点 id 查才回本行；带凭证完成时查「该凭证是否挂在别的节点上」的 findFirst（无 id）回 null
      findFirst: jest.fn().mockImplementation(({ where }: { where?: { id?: string } }) =>
        Promise.resolve(where?.id === 'fulfillment-1' ? fulfillment : null)),
      findUnique: jest.fn().mockResolvedValue({ ...fulfillment, status: 'done', doneDate: DONE_AT, updatedAt: new Date('2026-12-25T09:00:00.000Z') }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    projectManagementItem: { findUnique: jest.fn().mockResolvedValue(opts.pmi === undefined ? { currentStage: 'CONTRACT', currentRound: 1 } : opts.pmi) },
    projectManagementStage: { findFirst: jest.fn().mockResolvedValue(opts.contractStep ?? null) },
    auditLog: { create: jest.fn().mockResolvedValue({ id: 'audit-1' }) },
  };
  if (opts.performanceSource !== 'unset') {
    prisma.systemConfig = {
      findUnique: jest.fn().mockResolvedValue(opts.performanceSource ? { key: SOURCE_KEY } : null),
    };
  }
  prisma.$transaction = jest.fn(async (callback: (tx: any) => unknown) => callback(prisma));
  const svc: any = Object.create(ContractService.prototype);
  svc.prisma = prisma;
  svc.logger = { warn: jest.fn(), log: jest.fn() }; // 字段初始化不随 Object.create 跑
  const notifications = { resolveActionable: jest.fn().mockResolvedValue({ count: 1 }) };
  svc.notifications = notifications;
  return { svc, prisma, notifications, fulfillment };
};

/** updateMany 唯一一次调用的 data（写库内容）；auditLog 唯一一次调用的 details */
const updatedData = (prisma: any) => prisma.contractFulfillment.updateMany.mock.calls[0][0].data;
const auditDetails = (prisma: any) => prisma.auditLog.create.mock.calls[0][0].data.details;

describe('ContractService — 删除履约节点（deleteFulfillment）', () => {
  it.each(['pending', 'exception'])('%s 节点 → 删除（状态条件写进 where）＋审计 CONTRACT_FULFILLMENT_DELETED＋按合同维度消解到期提醒', async (status) => {
    const { svc, prisma, notifications } = mk({ fulfillment: { status, proofAssetId: status === 'exception' ? 'asset-x' : null } });
    await expect(svc.deleteFulfillment('contract-1', 'fulfillment-1', ACTOR)).resolves.toEqual({ id: 'fulfillment-1', deleted: true });
    expect(prisma.contractFulfillment.deleteMany).toHaveBeenCalledWith({
      where: {
        id: 'fulfillment-1',
        contractId: 'contract-1',
        status: { in: ['pending', 'exception'] },
        updatedAt: FULFILLMENT_UPDATED_AT,
        contract: { status: { in: ['signed', 'performing'] } },
      },
    });
    expect(prisma.contractFulfillment.updateMany).not.toHaveBeenCalled();
    expect(prisma.auditLog.create).toHaveBeenCalledWith({
      data: {
        userId: 'user-1',
        action: 'CONTRACT_FULFILLMENT_DELETED',
        resourceType: 'ContractFulfillment',
        resourceId: 'fulfillment-1',
        details: {
          username: '经办人',
          contractId: 'contract-1',
          type: 'milestone',
          title: '质保期',
          fromStatus: status,
          dueDate: new Date('2027-06-30T00:00:00.000Z'),
          proofAssetId: status === 'exception' ? 'asset-x' : null,
        },
      },
    });
    expect(notifications.resolveActionable).toHaveBeenCalledWith('CONTRACT_PERFORMANCE_DUE', `/projects?projectId=${PMI_ID}`);
  });

  it('done 节点 → 409 FULFILLMENT_LOCKED（与 updateFulfillment 同款文案）：不删、不审计、不消解', async () => {
    const { svc, prisma, notifications } = mk({ fulfillment: { status: 'done', doneDate: DONE_AT } });
    const e = await err(svc.deleteFulfillment('contract-1', 'fulfillment-1', ACTOR));
    expect(e.getStatus()).toBe(409);
    expect(e.response).toEqual(LOCKED);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.contractFulfillment.deleteMany).not.toHaveBeenCalled();
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
    expect(notifications.resolveActionable).not.toHaveBeenCalled();
  });

  it('合同闸门同其余履约操作：已验收 → 409 CONTRACT_CLOSED；草拟 → 400 BAD_STATUS；缺签署版 → 400 SIGNED_ASSET_REQUIRED；节点不存在 → 404', async () => {
    const closed = mk({ contract: { status: 'accepted' } });
    expect((await err(closed.svc.deleteFulfillment('contract-1', 'fulfillment-1', ACTOR))).response.code).toBe('CONTRACT_CLOSED');

    const drafting = mk({ contract: { status: 'drafting' } });
    expect((await err(drafting.svc.deleteFulfillment('contract-1', 'fulfillment-1', ACTOR))).response.code).toBe('BAD_STATUS');

    const unsigned = mk({ contract: { signedAssetId: null } });
    expect((await err(unsigned.svc.deleteFulfillment('contract-1', 'fulfillment-1', ACTOR))).response.code).toBe('SIGNED_ASSET_REQUIRED');

    const missing = mk();
    missing.prisma.contractFulfillment.findFirst.mockResolvedValue(null);
    expect((await err(missing.svc.deleteFulfillment('contract-1', 'fulfillment-1', ACTOR))).getStatus()).toBe(404);
    expect(missing.prisma.$transaction).not.toHaveBeenCalled();
  });

  it('带公司的操作人：初查与删除都带 companyId（公司隔离不旁路）', async () => {
    const { svc, prisma } = mk();
    await svc.deleteFulfillment('contract-1', 'fulfillment-1', { ...ACTOR, companyId: 'company-a' });
    expect(prisma.contractFulfillment.findFirst).toHaveBeenCalledWith({
      where: { id: 'fulfillment-1', contractId: 'contract-1', contract: { companyId: 'company-a' } },
      include: { contract: { select: CONTRACT_SELECT } },
    });
    expect(prisma.contractFulfillment.deleteMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ contract: { companyId: 'company-a', status: { in: ['signed', 'performing'] } } }) }),
    );
  });

  it('并发：读后被确认完成 → 删不掉，按现状回 409 FULFILLMENT_LOCKED；仍是可删状态但版本已变 → 409 FULFILLMENT_VERSION_CHANGED；已被别人删了 → 404', async () => {
    const a = mk();
    a.prisma.contractFulfillment.deleteMany.mockResolvedValue({ count: 0 });
    a.prisma.contractFulfillment.findFirst.mockResolvedValue({
      id: 'fulfillment-1', contractId: 'contract-1', status: 'done', updatedAt: new Date(), contract: contractOf(),
    });
    const ea = await err(a.svc.deleteFulfillment('contract-1', 'fulfillment-1', ACTOR));
    expect(ea.response).toEqual(LOCKED);
    expect(a.prisma.auditLog.create).not.toHaveBeenCalled();
    expect(a.notifications.resolveActionable).not.toHaveBeenCalled();

    const b = mk();
    b.prisma.contractFulfillment.deleteMany.mockResolvedValue({ count: 0 });
    // findFirst 第二次（事务内复核）回的仍是 pending，但 updatedAt 变了
    b.prisma.contractFulfillment.findFirst.mockResolvedValue({ ...b.fulfillment, updatedAt: new Date('2026-12-25T09:00:00.000Z') });
    const eb = await err(b.svc.deleteFulfillment('contract-1', 'fulfillment-1', ACTOR));
    expect(eb.getStatus()).toBe(409);
    expect(eb.response.code).toBe('FULFILLMENT_VERSION_CHANGED');

    const c = mk();
    c.prisma.contractFulfillment.deleteMany.mockResolvedValue({ count: 0 });
    c.prisma.contractFulfillment.findFirst.mockResolvedValueOnce(c.fulfillment).mockResolvedValueOnce(null);
    expect((await err(c.svc.deleteFulfillment('contract-1', 'fulfillment-1', ACTOR))).getStatus()).toBe(404);
  });

  it('合同没挂项目管理项 → 无从定位项目，不消解；删除照常。消解失败／未注入通知服务 → 不影响删除', async () => {
    const a = mk({ contract: { projectManagementItemId: null } });
    await expect(a.svc.deleteFulfillment('contract-1', 'fulfillment-1', ACTOR)).resolves.toEqual({ id: 'fulfillment-1', deleted: true });
    expect(a.notifications.resolveActionable).not.toHaveBeenCalled();

    const b = mk();
    b.notifications.resolveActionable.mockRejectedValue(new Error('redis down'));
    await expect(b.svc.deleteFulfillment('contract-1', 'fulfillment-1', ACTOR)).resolves.toEqual({ id: 'fulfillment-1', deleted: true });

    const c = mk();
    c.svc.notifications = undefined;
    await expect(c.svc.deleteFulfillment('contract-1', 'fulfillment-1', ACTOR)).resolves.toEqual({ id: 'fulfillment-1', deleted: true });
  });
});

describe('ContractService — 重开已完成节点（updateFulfillment done → pending）', () => {
  const done = { status: 'done', doneDate: DONE_AT, proofAssetId: 'asset-proof' };

  it('项目管理项「合同」步骤进行中（指针在合同步骤上）→ 回待履约、清完成时间、已挂的凭证不摘；where 恰取 done 行；不消解提醒（重开不重发）', async () => {
    const { svc, prisma, notifications } = mk({ fulfillment: done });
    await expect(svc.updateFulfillment('contract-1', 'fulfillment-1', { status: 'pending' }, ACTOR))
      .resolves.toMatchObject({ id: 'fulfillment-1' });
    expect(prisma.projectManagementItem.findUnique).toHaveBeenCalledWith({
      where: { id: PMI_ID },
      select: { currentStage: true, currentRound: true },
    });
    expect(prisma.projectManagementStage.findFirst).not.toHaveBeenCalled();
    expect(prisma.contractFulfillment.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'fulfillment-1',
        contractId: 'contract-1',
        status: 'done',
        updatedAt: FULFILLMENT_UPDATED_AT,
        contract: { status: { in: ['signed', 'performing'] } },
      },
      data: { status: 'pending', doneDate: null },
    });
    expect(auditDetails(prisma)).toMatchObject({ contractId: 'contract-1', fromStatus: 'done', toStatus: 'pending', proofAssetId: 'asset-proof' });
    expect(notifications.resolveActionable).not.toHaveBeenCalled();
  });

  it('指针已过合同步骤且该步骤行已完成 → 409 FULFILLMENT_REOPEN_LOCKED，不动库', async () => {
    const { svc, prisma } = mk({ fulfillment: done, pmi: { currentStage: 'DIRECT_PURCHASE_FILING', currentRound: 1 }, contractStep: { status: 'COMPLETED' } });
    const e = await err(svc.updateFulfillment('contract-1', 'fulfillment-1', { status: 'pending' }, ACTOR));
    expect(e.getStatus()).toBe(409);
    expect(e.response).toEqual({
      error: '合同步骤已完成，履约节点不可重新打开；如需调整请先将合同步骤重新设置为进行中',
      code: 'FULFILLMENT_REOPEN_LOCKED',
    });
    expect(prisma.projectManagementStage.findFirst).toHaveBeenCalledWith({
      where: { projectManagementItemId: PMI_ID, stageKey: 'CONTRACT', round: 1 },
      select: { status: true },
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.contractFulfillment.updateMany).not.toHaveBeenCalled();
  });

  it('指针在更早的步骤上（重开早轮步骤会把合同步骤重置为待解锁）→ 合同步骤行未完成，照常重开；步骤行读不到也放行', async () => {
    const a = mk({ fulfillment: done, pmi: { currentStage: 'AWARD_DECISION', currentRound: 1 }, contractStep: { status: 'NOT_STARTED' } });
    await expect(a.svc.updateFulfillment('contract-1', 'fulfillment-1', { status: 'pending' }, ACTOR)).resolves.toMatchObject({ id: 'fulfillment-1' });
    expect(a.prisma.contractFulfillment.updateMany).toHaveBeenCalledTimes(1);

    const b = mk({ fulfillment: done, pmi: { currentStage: 'AWARD_DECISION', currentRound: 1 }, contractStep: null });
    await expect(b.svc.updateFulfillment('contract-1', 'fulfillment-1', { status: 'pending' }, ACTOR)).resolves.toMatchObject({ id: 'fulfillment-1' });
    expect(b.prisma.contractFulfillment.updateMany).toHaveBeenCalledTimes(1);
  });

  it('合同没挂项目管理项 → 没有步骤可守，不读项目直接放行', async () => {
    const { svc, prisma } = mk({ fulfillment: done, contract: { projectManagementItemId: null } });
    await expect(svc.updateFulfillment('contract-1', 'fulfillment-1', { status: 'pending' }, ACTOR)).resolves.toMatchObject({ id: 'fulfillment-1' });
    expect(prisma.projectManagementItem.findUnique).not.toHaveBeenCalled();
    expect(prisma.contractFulfillment.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ status: 'done' }) }),
    );
  });

  it('已完成节点的其余写操作维持锁定：改备注／改名称／再置 done／置异常 → 409 FULFILLMENT_LOCKED', async () => {
    const { svc, prisma } = mk({ fulfillment: done });
    for (const dto of [{ note: 'x' }, { title: '新名称' }, { status: 'done' }, { status: 'exception' }]) {
      const e = await err(svc.updateFulfillment('contract-1', 'fulfillment-1', dto, ACTOR));
      expect(e.response).toEqual(LOCKED);
    }
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('并发：重开时行已被别人改过 → 409 FULFILLMENT_VERSION_CHANGED（不是 LOCKED——重开本就是冲着 done 行去的）', async () => {
    const { svc, prisma, fulfillment } = mk({ fulfillment: done });
    prisma.contractFulfillment.updateMany.mockResolvedValue({ count: 0 });
    // 事务内复核：仍是 done（别人改了备注），但 updatedAt 已不是初查时那个
    prisma.contractFulfillment.findFirst.mockResolvedValue({ ...fulfillment, updatedAt: new Date('2026-12-25T09:00:00.000Z') });
    const e = await err(svc.updateFulfillment('contract-1', 'fulfillment-1', { status: 'pending' }, ACTOR));
    expect(e.getStatus()).toBe(409);
    expect(e.response.code).toBe('FULFILLMENT_VERSION_CHANGED');
  });

  it('重开时可顺带改内容（名称／到期日／类型）——校验与编辑同尺；类型不合法整单 400', async () => {
    const { svc, prisma } = mk({ fulfillment: done });
    await svc.updateFulfillment('contract-1', 'fulfillment-1', { status: 'pending', title: ' 质保期（修订） ', dueDate: '2027-12-31', type: 'milestone' }, ACTOR);
    expect(updatedData(prisma)).toEqual({ status: 'pending', doneDate: null, title: '质保期（修订）', dueDate: new Date('2027-12-31'), type: 'milestone' });

    const b = mk({ fulfillment: done });
    const e = await err(b.svc.updateFulfillment('contract-1', 'fulfillment-1', { status: 'pending', type: 'warranty' }, ACTOR));
    expect(e.response.code).toBe('BAD_TYPE');
    expect(b.prisma.$transaction).not.toHaveBeenCalled();
  });
});

describe('ContractService — 编辑履约节点内容（updateFulfillment title / dueDate / type）', () => {
  it('待履约节点：名称去空白、到期日转 Date、类型与备注落库；只传了的键进 data', async () => {
    const { svc, prisma } = mk();
    await svc.updateFulfillment('contract-1', 'fulfillment-1', { title: ' 厂家培训 ', dueDate: '2027-01-31', type: 'payment', note: '培训后付款' }, ACTOR);
    expect(updatedData(prisma)).toEqual({
      title: '厂家培训', dueDate: new Date('2027-01-31'), type: 'payment', note: '培训后付款',
    });
    expect(auditDetails(prisma)).toMatchObject({ fromStatus: 'pending', toStatus: 'pending' });
    expect(prisma.contractFulfillment.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ status: { not: 'done' } }) }),
    );
  });

  it('异常节点同样可编辑；到期日传 null = 清除（改为无期限节点）', async () => {
    const { svc, prisma } = mk({ fulfillment: { status: 'exception', note: '到货延迟' } });
    await svc.updateFulfillment('contract-1', 'fulfillment-1', { dueDate: null }, ACTOR);
    expect(updatedData(prisma)).toEqual({ dueDate: null });
  });

  it('类型不合法 → 400 BAD_TYPE；名称空白 → 400 BAD_PARAMS；到期日无法识别 → 400 BAD_PARAMS：都在动库之前，不进事务', async () => {
    for (const [dto, code] of [
      [{ type: 'warranty' }, 'BAD_TYPE'],
      [{ type: '' }, 'BAD_TYPE'],
      [{ title: '   ' }, 'BAD_PARAMS'],
      [{ dueDate: '2027-13-45' }, 'BAD_PARAMS'],
    ] as Array<[Record<string, unknown>, string]>) {
      const { svc, prisma } = mk();
      const e = await err(svc.updateFulfillment('contract-1', 'fulfillment-1', dto, ACTOR));
      expect(e.getStatus()).toBe(400);
      expect(e.response.code).toBe(code);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    }
  });
});

describe('ContractService — 免凭证完成（contract_perf_source 存在的合同）', () => {
  it('有来源留痕键的合同：置 done 不带凭证也通过（note 可选）；data 不碰 proofAssetId；审计带 proofExempt；完成照常消解提醒', async () => {
    const { svc, prisma, notifications } = mk({ performanceSource: true });
    await expect(svc.updateFulfillment('contract-1', 'fulfillment-1', { status: 'done', note: '已按合同履约完毕' }, ACTOR))
      .resolves.toMatchObject({ id: 'fulfillment-1' });
    expect(prisma.systemConfig.findUnique).toHaveBeenCalledWith({ where: { key: SOURCE_KEY }, select: { key: true } });
    expect(updatedData(prisma)).toEqual({ status: 'done', doneDate: expect.any(Date), note: '已按合同履约完毕' });
    expect(auditDetails(prisma)).toMatchObject({ fromStatus: 'pending', toStatus: 'done', proofAssetId: null, proofExempt: true });
    expect(notifications.resolveActionable).toHaveBeenCalledWith('CONTRACT_PERFORMANCE_DUE', `/projects?projectId=${PMI_ID}`);

    // note 不传也行
    const b = mk({ performanceSource: true });
    await expect(b.svc.updateFulfillment('contract-1', 'fulfillment-1', { status: 'done' }, ACTOR)).resolves.toMatchObject({ status: 'done' });
    expect(updatedData(b.prisma)).toEqual({ status: 'done', doneDate: expect.any(Date) });
  });

  it('没有来源留痕键的合同（既有台账）：维持 400 FULFILLMENT_PROOF_REQUIRED，不进事务', async () => {
    const { svc, prisma } = mk({ performanceSource: false });
    const e = await err(svc.updateFulfillment('contract-1', 'fulfillment-1', { status: 'done' }, ACTOR));
    expect(e.getStatus()).toBe(400);
    expect(e.response).toEqual({ error: '完成履约节点前必须上传履约证明', code: 'FULFILLMENT_PROOF_REQUIRED' });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('来源留痕键查询出错 → 原样上抛（硬闸：不当「没有」报 FULFILLMENT_PROOF_REQUIRED，也不当「有」免凭证放行）；不进事务、不审计、不消解', async () => {
    const { svc, prisma, notifications } = mk({ performanceSource: true });
    prisma.systemConfig.findUnique.mockRejectedValue(new Error('db down'));
    await expect(svc.updateFulfillment('contract-1', 'fulfillment-1', { status: 'done' }, ACTOR)).rejects.toThrow('db down');
    expect(prisma.systemConfig.findUnique).toHaveBeenCalledWith({ where: { key: SOURCE_KEY }, select: { key: true } });
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
    expect(notifications.resolveActionable).not.toHaveBeenCalled();
  });

  it('免凭证合同带了凭证 → 照常校验并落凭证（不记 proofExempt）；节点已有凭证 → 不查来源键', async () => {
    const { svc, prisma } = mk({ performanceSource: true });
    await svc.updateFulfillment('contract-1', 'fulfillment-1', { status: 'done', proofAssetId: 'asset-1' }, ACTOR);
    expect(prisma.fileAsset.findFirst).toHaveBeenCalledWith({
      where: { id: 'asset-1', category: 'contract_document', uploaderId: 'user-1' },
      select: { id: true },
    });
    expect(updatedData(prisma)).toMatchObject({ status: 'done', proofAssetId: 'asset-1' });
    expect(auditDetails(prisma)).not.toHaveProperty('proofExempt');

    const b = mk({ performanceSource: 'unset', fulfillment: { proofAssetId: 'asset-old' } });
    await expect(b.svc.updateFulfillment('contract-1', 'fulfillment-1', { status: 'done' }, ACTOR)).resolves.toMatchObject({ status: 'done' });
    expect(b.prisma.systemConfig).toBeUndefined(); // 根本没给替身：读了就会炸
  });
});

describe('ContractService — 列表／详情透出 proofExempt（免凭证口径，修复轮 1）', () => {
  const row = (id: string) => ({ id, status: 'performing', signedAssetId: null, fulfillments: [] });
  /** 只给读路径用得到的替身；found＝来源留痕键清单（或一个 Error＝查询出错） */
  const mkList = (rows: unknown[], found: string[] | Error) => {
    const prisma: any = {
      contract: { findMany: jest.fn().mockResolvedValue(rows), findFirst: jest.fn().mockResolvedValue(rows[0] ?? null) },
      fileAsset: { findMany: jest.fn().mockResolvedValue([]) },
      systemConfig: { findMany: jest.fn() },
    };
    if (found instanceof Error) prisma.systemConfig.findMany.mockRejectedValue(found);
    else prisma.systemConfig.findMany.mockResolvedValue(found.map((key) => ({ key })));
    const svc: any = Object.create(ContractService.prototype);
    svc.prisma = prisma;
    svc.logger = { warn: jest.fn(), log: jest.fn() };
    return { svc, prisma };
  };

  it('来源留痕键存在 → proofExempt=true；没有 → false；list / by-project / get 同一条路径、按键一次批量查', async () => {
    const { svc, prisma } = mkList([row('contract-1'), row('contract-2')], ['contract_perf_source:contract-1']);
    const listed = await svc.listByProject({ projectManagementItemId: PMI_ID });
    expect(listed.map((c: any) => [c.id, c.proofExempt])).toEqual([['contract-1', true], ['contract-2', false]]);
    expect(prisma.systemConfig.findMany).toHaveBeenCalledWith({
      where: { key: { in: ['contract_perf_source:contract-1', 'contract_perf_source:contract-2'] } },
      select: { key: true },
    });
    await svc.list({});
    expect(prisma.systemConfig.findMany).toHaveBeenCalledTimes(2);
    expect(await svc.get('contract-1', {})).toMatchObject({ id: 'contract-1', proofExempt: true });
    expect(prisma.systemConfig.findMany).toHaveBeenCalledTimes(3);
  });

  it('查询出错 → 全部按要凭证（false）且不拖垮列表，只告警；没有合同 → 不查', async () => {
    const a = mkList([row('contract-1')], new Error('db down'));
    await expect(a.svc.list({})).resolves.toEqual([expect.objectContaining({ id: 'contract-1', proofExempt: false })]);
    expect(a.svc.logger.warn).toHaveBeenCalledWith(expect.stringContaining('db down'));

    const b = mkList([], []);
    await expect(b.svc.list({})).resolves.toEqual([]);
    expect(b.prisma.systemConfig.findMany).not.toHaveBeenCalled();
  });
});
