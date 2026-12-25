/**
 * 合同履约管理（2026-12-25 spec docs/superpowers/specs/2026-12-25-contract-performance-design.md）后端两层：
 *  - batchFulfillments：「合同履约」核对表「确认生成」——仅当合同尚无节点时可生成（提案只用于首次生成，防重新
 *    校验后重拆清掉已完成进度）；字段校验与 addFulfillment 同一把尺（含新类型 milestone）；一次事务落全部节点、
 *    合同置履行中（乐观锁同 addFulfillment）、写审计；来源留痕落 SystemConfig `contract_perf_source:<contractId>`。
 *  - updateFulfillment：节点确认完成 → 消解该合同的到期提醒待办（best-effort，不影响完成动作）。
 * 直接构造 service（Object.create + 挂 prisma/notifications 替身）：公司范围、合同闸门都走真实实现，只换掉数据库。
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
const CONTRACT_UPDATED_AT = new Date('2026-12-25T08:00:00.000Z');
const FULFILLMENT_UPDATED_AT = new Date('2026-12-25T08:01:00.000Z');

describe('ContractService — 合同履约批量生成（batchFulfillments）', () => {
  const mk = (opts: { contract?: Record<string, unknown>; existingCount?: number } = {}) => {
    const contract = {
      id: 'contract-1',
      status: 'signed',
      signedAssetId: 'signed-asset',
      projectManagementItemId: PMI_ID,
      fulfillments: [],
      updatedAt: CONTRACT_UPDATED_AT,
      ...opts.contract,
    };
    const prisma: any = {
      fileAsset: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn().mockResolvedValue({ id: 'asset-1' }) },
      contract: {
        findFirst: jest.fn().mockResolvedValue(contract),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      contractFulfillment: {
        count: jest.fn().mockResolvedValue(opts.existingCount ?? 0),
        createMany: jest.fn().mockResolvedValue({ count: 0 }),
        create: jest.fn().mockImplementation(({ data }: any) => Promise.resolve({ id: 'f-new', ...data })),
      },
      systemConfig: { upsert: jest.fn().mockResolvedValue({}) },
      auditLog: { create: jest.fn().mockResolvedValue({ id: 'audit-1' }) },
    };
    prisma.$transaction = jest.fn(async (callback: (tx: any) => unknown) => callback(prisma));
    const svc: any = Object.create(ContractService.prototype);
    svc.prisma = prisma;
    svc.logger = { warn: jest.fn(), log: jest.fn() }; // 字段初始化不随 Object.create 跑
    svc.notifications = { resolveActionable: jest.fn().mockResolvedValue({ count: 0 }) };
    return { svc, prisma, contract };
  };
  const ONE_ITEM = [{ type: 'milestone', title: '质保期' }];

  it('合同已有履约节点 → 409 PERFORMANCE_ALREADY_GENERATED：不进事务、不置状态、不建节点、不留痕', async () => {
    const { svc, prisma } = mk({ existingCount: 1 });
    const e = await err(svc.batchFulfillments('contract-1', { items: ONE_ITEM }, ACTOR));
    expect(e.getStatus()).toBe(409);
    expect(e.response).toEqual({ error: '该合同已生成履约节点，追加请用单条新增', code: 'PERFORMANCE_ALREADY_GENERATED' });
    expect(prisma.contractFulfillment.count).toHaveBeenCalledWith({ where: { contractId: 'contract-1' } });
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.contract.updateMany).not.toHaveBeenCalled();
    expect(prisma.contractFulfillment.createMany).not.toHaveBeenCalled();
    expect(prisma.systemConfig.upsert).not.toHaveBeenCalled();
  });

  it('尚无节点 → 一次事务：合同置 performing（乐观锁同 addFulfillment）+ createMany 收全部条目（trim／dueDate 转 Date／milestone 认）+ 审计；事务外来源留痕 contract_perf_source:<id>', async () => {
    const { svc, prisma } = mk();
    prisma.contractFulfillment.createMany.mockResolvedValue({ count: 3 });
    const r = await svc.batchFulfillments('contract-1', {
      items: [
        { type: 'delivery', title: '  设备到货  ', dueDate: '2026-12-31' },
        { type: 'payment', title: '预付款 30%', dueDate: null },
        { type: 'milestone', title: '厂家培训', note: ' 现场培训 ' },
      ],
      source: { promptVersion: 'perf-v1', masterAttachmentId: 'att-1' },
    }, ACTOR);
    expect(r).toEqual({ created: 3 });
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    // 操作人无公司 → 读合同与占位都不带 companyId
    expect(prisma.contract.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'contract-1' } }));
    expect(prisma.contract.updateMany).toHaveBeenCalledWith({
      where: { id: 'contract-1', status: { in: ['signed', 'performing'] }, updatedAt: CONTRACT_UPDATED_AT },
      data: { status: 'performing' },
    });
    expect(prisma.contractFulfillment.createMany).toHaveBeenCalledWith({
      data: [
        { contractId: 'contract-1', type: 'delivery', title: '设备到货', dueDate: new Date('2026-12-31'), note: null },
        { contractId: 'contract-1', type: 'payment', title: '预付款 30%', dueDate: null, note: null },
        { contractId: 'contract-1', type: 'milestone', title: '厂家培训', dueDate: null, note: '现场培训' },
      ],
    });
    expect(prisma.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userId: 'user-1',
        action: 'CONTRACT_FULFILLMENT_ADDED',
        resourceType: 'Contract',
        resourceId: 'contract-1',
        details: expect.objectContaining({
          username: '经办人', contractId: 'contract-1', batch: true, count: 3, fromStatus: 'signed', toStatus: 'performing',
          source: { promptVersion: 'perf-v1', masterAttachmentId: 'att-1' },
        }),
      }),
    });
    expect(prisma.systemConfig.upsert).toHaveBeenCalledWith({
      where: { key: 'contract_perf_source:contract-1' },
      create: { key: 'contract_perf_source:contract-1', value: expect.any(String), updatedBy: 'user-1' },
      update: { value: expect.any(String), updatedBy: 'user-1' },
    });
    const value = JSON.parse(prisma.systemConfig.upsert.mock.calls[0][0].create.value);
    expect(value).toEqual({ at: expect.any(String), promptVersion: 'perf-v1', masterAttachmentId: 'att-1' });
    expect(Number.isNaN(Date.parse(value.at))).toBe(false);
  });

  it('没带 source → 留痕只有生成时刻；合同已是 performing 也照常占位', async () => {
    const { svc, prisma } = mk({ contract: { status: 'performing' } });
    prisma.contractFulfillment.createMany.mockResolvedValue({ count: 1 });
    await expect(svc.batchFulfillments('contract-1', { items: ONE_ITEM }, ACTOR)).resolves.toEqual({ created: 1 });
    const value = JSON.parse(prisma.systemConfig.upsert.mock.calls[0][0].create.value);
    expect(Object.keys(value)).toEqual(['at']);
    expect(prisma.contract.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ status: { in: ['signed', 'performing'] } }) }),
    );
  });

  it('带公司的操作人：读合同与占位都带 companyId（公司隔离不旁路）', async () => {
    const { svc, prisma } = mk();
    await svc.batchFulfillments('contract-1', { items: ONE_ITEM }, { ...ACTOR, companyId: 'company-a' });
    expect(prisma.contract.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'contract-1', companyId: 'company-a' } }));
    expect(prisma.contract.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: 'contract-1', companyId: 'company-a' }) }),
    );
  });

  it('items 空／不是数组／条目类型不合法／名称为空／到期日无法识别 → 400，整批不落库', async () => {
    const cases: Array<[any, string]> = [
      [{ items: [] }, 'BAD_PARAMS'],
      [{}, 'BAD_PARAMS'],
      [{ items: [{ type: 'warranty', title: '质保' }] }, 'BAD_TYPE'],
      [{ items: [{ type: 'delivery', title: '   ' }] }, 'BAD_PARAMS'],
      [{ items: [{ type: 'delivery', title: '到货', dueDate: '2026-13-45' }] }, 'BAD_PARAMS'],
      // 第二条坏：第一条好的也不落
      [{ items: [{ type: 'delivery', title: '到货' }, { type: 'payment', title: '' }] }, 'BAD_PARAMS'],
    ];
    for (const [dto, code] of cases) {
      const { svc, prisma } = mk();
      const e = await err(svc.batchFulfillments('contract-1', dto, ACTOR));
      expect(e.getStatus()).toBe(400);
      expect(e.response.code).toBe(code);
      expect(prisma.contract.findFirst).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(prisma.systemConfig.upsert).not.toHaveBeenCalled();
    }
  });

  it('合同未签署 → 400 BAD_STATUS；合同不存在 → 404：都到不了数节点', async () => {
    const a = mk({ contract: { status: 'drafting', signedAssetId: null } });
    expect((await err(a.svc.batchFulfillments('contract-1', { items: ONE_ITEM }, ACTOR))).response.code).toBe('BAD_STATUS');
    expect(a.prisma.contractFulfillment.count).not.toHaveBeenCalled();

    const b = mk();
    b.prisma.contract.findFirst.mockResolvedValue(null);
    expect((await err(b.svc.batchFulfillments('contract-x', { items: ONE_ITEM }, ACTOR))).getStatus()).toBe(404);
    expect(b.prisma.contractFulfillment.count).not.toHaveBeenCalled();
  });

  it('并发抢占失败（合同版本已变）→ 409 CONTRACT_VERSION_CHANGED，不建节点、不留痕', async () => {
    const { svc, prisma } = mk();
    prisma.contract.updateMany.mockResolvedValue({ count: 0 });
    const e = await err(svc.batchFulfillments('contract-1', { items: ONE_ITEM }, ACTOR));
    expect(e.getStatus()).toBe(409);
    expect(e.response.code).toBe('CONTRACT_VERSION_CHANGED');
    expect(prisma.contractFulfillment.createMany).not.toHaveBeenCalled();
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
    expect(prisma.systemConfig.upsert).not.toHaveBeenCalled();
  });

  it('来源留痕写失败不影响已建节点（best-effort，只告警）', async () => {
    const { svc, prisma } = mk();
    prisma.contractFulfillment.createMany.mockResolvedValue({ count: 2 });
    prisma.systemConfig.upsert.mockRejectedValue(new Error('db down'));
    await expect(svc.batchFulfillments('contract-1', { items: [...ONE_ITEM, { type: 'payment', title: '尾款' }] }, ACTOR))
      .resolves.toEqual({ created: 2 });
    expect(prisma.contractFulfillment.createMany).toHaveBeenCalledTimes(1);
    expect(svc.logger.warn).toHaveBeenCalledWith(expect.stringContaining('db down'));
  });

  it('addFulfillment 同一把尺认 milestone', async () => {
    const { svc } = mk();
    await expect(svc.addFulfillment('contract-1', { type: 'milestone', title: '质保' }, ACTOR))
      .resolves.toMatchObject({ type: 'milestone', title: '质保' });
    await expect(svc.addFulfillment('contract-1', { type: 'warranty', title: '质保' }, ACTOR))
      .rejects.toMatchObject({ response: { code: 'BAD_TYPE' } });
  });
});

describe('ContractService — 履约节点完成消解到期提醒（updateFulfillment）', () => {
  const mk = (opts: { fulfillment?: Record<string, unknown>; withNotifications?: boolean } = {}) => {
    const fulfillment = {
      id: 'fulfillment-1',
      contractId: 'contract-1',
      type: 'milestone',
      status: 'pending',
      proofAssetId: 'asset-1',
      updatedAt: FULFILLMENT_UPDATED_AT,
      contract: { id: 'contract-1', status: 'performing', supplierId: 'supplier-1', signedAssetId: 'signed-asset', projectManagementItemId: PMI_ID },
      ...opts.fulfillment,
    };
    const prisma: any = {
      fileAsset: { findFirst: jest.fn().mockResolvedValue({ id: 'asset-1' }) },
      contractFulfillment: {
        findFirst: jest.fn().mockResolvedValue(fulfillment),
        findUnique: jest.fn().mockResolvedValue({ ...fulfillment, status: 'done', doneDate: new Date() }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      auditLog: { create: jest.fn().mockResolvedValue({ id: 'audit-1' }) },
    };
    prisma.$transaction = jest.fn(async (callback: (tx: any) => unknown) => callback(prisma));
    const svc: any = Object.create(ContractService.prototype);
    svc.prisma = prisma;
    const notifications = { resolveActionable: jest.fn().mockResolvedValue({ count: 1 }) };
    if (opts.withNotifications !== false) svc.notifications = notifications;
    return { svc, prisma, notifications };
  };

  it('置 done → resolveActionable("CONTRACT_PERFORMANCE_DUE", "/projects?projectId=<PMI>")；初查的合同 select 带 projectManagementItemId', async () => {
    const { svc, prisma, notifications } = mk();
    await expect(svc.updateFulfillment('contract-1', 'fulfillment-1', { status: 'done' }, ACTOR))
      .resolves.toMatchObject({ id: 'fulfillment-1', status: 'done' });
    expect(notifications.resolveActionable).toHaveBeenCalledTimes(1);
    expect(notifications.resolveActionable).toHaveBeenCalledWith('CONTRACT_PERFORMANCE_DUE', `/projects?projectId=${PMI_ID}`);
    expect(prisma.contractFulfillment.findFirst).toHaveBeenCalledWith({
      where: { id: 'fulfillment-1', contractId: 'contract-1', contract: {} },
      include: { contract: { select: { id: true, status: true, supplierId: true, signedAssetId: true, projectManagementItemId: true } } },
    });
    // 完成本身在事务里已成立，消解在事务之后
    expect(prisma.contractFulfillment.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'done' }) }),
    );
  });

  it('不置 done（改备注／置异常）→ 不消解', async () => {
    const { svc, notifications } = mk();
    await svc.updateFulfillment('contract-1', 'fulfillment-1', { note: '进度正常' }, ACTOR);
    await svc.updateFulfillment('contract-1', 'fulfillment-1', { status: 'exception' }, ACTOR);
    expect(notifications.resolveActionable).not.toHaveBeenCalled();
  });

  it('合同没挂项目管理项 → 无从定位项目，不消解；完成动作照常', async () => {
    const { svc, prisma, notifications } = mk({
      fulfillment: { contract: { id: 'contract-1', status: 'performing', supplierId: 's', signedAssetId: 'signed-asset', projectManagementItemId: null } },
    });
    await expect(svc.updateFulfillment('contract-1', 'fulfillment-1', { status: 'done' }, ACTOR)).resolves.toMatchObject({ status: 'done' });
    expect(notifications.resolveActionable).not.toHaveBeenCalled();
    expect(prisma.contractFulfillment.updateMany).toHaveBeenCalledTimes(1);
  });

  it('消解失败／未注入通知服务 → 不影响完成动作（best-effort）', async () => {
    const a = mk();
    a.notifications.resolveActionable.mockRejectedValue(new Error('redis down'));
    await expect(a.svc.updateFulfillment('contract-1', 'fulfillment-1', { status: 'done' }, ACTOR)).resolves.toMatchObject({ status: 'done' });

    const b = mk({ withNotifications: false });
    await expect(b.svc.updateFulfillment('contract-1', 'fulfillment-1', { status: 'done' }, ACTOR)).resolves.toMatchObject({ status: 'done' });
  });
});
