import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { RsvpService } from './rsvp.service';

/** P0-1 回执 respond() 单测：BidProject 解析（双 id 空间）+ 同事务 + 半成功防护。
 *  2026-10-21 回执一次性锁定（深检加固）：respondedAt 为空的条件更新做原子闸——
 *  并发双提交仅一方 count=1，另一方 409 RSVP_ALREADY_RESPONDED。 */
describe('RsvpService.respond（P0-1 + 一次性锁定·原子闸）', () => {
  let service: RsvpService;
  let prisma: any;
  let notification: any;
  const futureDate = new Date(Date.now() + 3600_000);
  const baseRow = {
    id: 'rsvp1', token: 't1', projectId: 'PMI-ID', supplierId: 's1',
    supplierName: '供应商A', status: 'PENDING', expiresAt: futureDate, respondedAt: null as Date | null,
  };

  beforeEach(() => {
    prisma = {
      invitationRsvp: {
        findUnique: jest.fn().mockResolvedValue(baseRow),
        findUniqueOrThrow: jest.fn().mockResolvedValue({ id: 'rsvp1', status: 'ACCEPTED', respondedAt: new Date() }),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      invitationRsvpLog: { create: jest.fn().mockResolvedValue({}), findMany: jest.fn().mockResolvedValue([]) },
      bidProject: { findFirst: jest.fn(), findUnique: jest.fn().mockResolvedValue(null) },
      bidSupplier: { upsert: jest.fn().mockResolvedValue({}), deleteMany: jest.fn().mockResolvedValue({ count: 0 }), findFirst: jest.fn().mockResolvedValue(null) },
      supplierBidSubmission: { findFirst: jest.fn().mockResolvedValue(null) },
      supplier: { findUnique: jest.fn().mockResolvedValue({ userId: 'u-supplier' }) },
      $transaction: jest.fn().mockImplementation(async (fn: any) => fn(prisma)),
    };
    notification = {
      resolveByLinkToken: jest.fn().mockResolvedValue({ count: 1 }),
      create: jest.fn().mockResolvedValue({}),
      sendToRole: jest.fn().mockResolvedValue({}),
    };
    service = new RsvpService(prisma, { ensureBidProject: jest.fn().mockResolvedValue({}) } as any, notification as any);
  });

  it('ACCEPTED：projectId 已是规范 BidProject id → 主键直接命中，不再当 PMI id 反查', async () => {
    prisma.invitationRsvp.findUnique.mockResolvedValue({ ...baseRow, projectId: 'BP-CANON' });
    prisma.bidProject.findUnique.mockResolvedValue({ id: 'BP-CANON' });

    const r = await service.respond('t1', { status: 'ACCEPTED' });

    expect(r.success).toBe(true);
    expect(prisma.bidProject.findFirst).not.toHaveBeenCalled();
    expect(prisma.bidSupplier.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { projectId_supplierName: { projectId: 'BP-CANON', supplierName: '供应商A' } },
        create: expect.objectContaining({ projectId: 'BP-CANON', supplierId: 's1' }),
      }),
    );
  });

  it('ACCEPTED（旧轨）：projectId 是 PMI id → 主键落空后按 projectManagementItemId 反查再 upsert', async () => {
    prisma.invitationRsvp.findUnique.mockResolvedValue(baseRow);
    prisma.bidProject.findFirst.mockResolvedValue({ id: 'BP-1' });

    const r = await service.respond('t1', { status: 'ACCEPTED' });

    expect(r.success).toBe(true);
    expect(prisma.bidProject.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { projectManagementItemId: 'PMI-ID' } }),
    );
    expect(prisma.bidSupplier.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { projectId_supplierName: { projectId: 'BP-1', supplierName: '供应商A' } },
        create: expect.objectContaining({ projectId: 'BP-1', supplierId: 's1' }),
      }),
    );
  });

  it('ACCEPTED：名册已有该 supplierId 行（改名后名字不同）→ 跳过创建不造重复行（136x）', async () => {
    prisma.invitationRsvp.findUnique.mockResolvedValue(baseRow);
    prisma.bidProject.findFirst.mockResolvedValue({ id: 'BP-1' });
    prisma.bidSupplier.findFirst.mockResolvedValue({ id: 'bs-old-name' }); // 旧名残行——按 supplierId 命中

    const r = await service.respond('t1', { status: 'ACCEPTED' });

    expect(r.success).toBe(true);
    // 「仅保证行存在」语义：已有行（不论名字新旧）不再 upsert——按 name 键 upsert 会造同 supplierId 第二行
    expect(prisma.bidSupplier.upsert).not.toHaveBeenCalled();
    expect(prisma.bidSupplier.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { projectId: 'BP-1', supplierId: 's1' } }),
    );
  });

  it('ACCEPTED：名册无行 → 用供应商现名建行（邀请快照旧名不再上库，136x）', async () => {
    prisma.invitationRsvp.findUnique.mockResolvedValue(baseRow);
    prisma.bidProject.findFirst.mockResolvedValue({ id: 'BP-1' });
    prisma.bidSupplier.findFirst.mockResolvedValue(null);
    prisma.supplier.findUnique.mockResolvedValue({ userId: 'u-supplier', name: '供应商A改后新名' }); // 邀请发出后已改名

    const r = await service.respond('t1', { status: 'ACCEPTED' });

    expect(r.success).toBe(true);
    expect(prisma.bidSupplier.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { projectId_supplierName: { projectId: 'BP-1', supplierName: '供应商A改后新名' } },
        create: expect.objectContaining({ projectId: 'BP-1', supplierId: 's1', supplierName: '供应商A改后新名' }),
      }),
    );
  });

  it('ACCEPTED 但 BidProject 尚未懒创建：回执仍成功，不 upsert 不抛错', async () => {
    prisma.invitationRsvp.findUnique.mockResolvedValue(baseRow);
    prisma.bidProject.findFirst.mockResolvedValue(null);

    const r = await service.respond('t1', { status: 'ACCEPTED' });

    expect(r.success).toBe(true);
    expect(prisma.bidSupplier.upsert).not.toHaveBeenCalled();
  });

  it('回执锁定/候选 upsert/轨迹留痕在同一事务内（防半成功 + 审计断链）', async () => {
    prisma.invitationRsvp.findUnique.mockResolvedValue(baseRow);
    prisma.bidProject.findFirst.mockResolvedValue({ id: 'BP-1' });

    await service.respond('t1', { status: 'ACCEPTED' });

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.invitationRsvp.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'rsvp1', respondedAt: null },
        data: expect.objectContaining({ status: 'ACCEPTED', respondentType: 'SUPPLIER', supplierRespondedAt: expect.any(Date), supplierStatus: 'ACCEPTED' }),
      }),
    );
    expect(prisma.invitationRsvpLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          rsvpId: 'rsvp1', action: 'RESPONDED', actorType: 'SUPPLIER',
          fromStatus: 'PENDING', toStatus: 'ACCEPTED',
        }),
      }),
    );
  });

  it('DECLINED：只更新回执状态，不动候选名单', async () => {
    prisma.invitationRsvp.findUnique.mockResolvedValue(baseRow);

    await service.respond('t1', { status: 'DECLINED' });

    expect(prisma.bidSupplier.upsert).not.toHaveBeenCalled();
  });

  it('一次性锁定：已回执（respondedAt 非空）再提交 → 409，不进事务不落任何写', async () => {
    prisma.invitationRsvp.findUnique.mockResolvedValue({ ...baseRow, status: 'ACCEPTED', respondedAt: new Date() });

    await expect(service.respond('t1', { status: 'DECLINED' })).rejects.toMatchObject({
      response: { code: 'RSVP_ALREADY_RESPONDED' },
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.invitationRsvpLog.create).not.toHaveBeenCalled();
  });

  it('原子闸（深检 GAP-3）：并发双提交——条件更新 count=0 的一方 → 409，轨迹不落', async () => {
    prisma.invitationRsvp.findUnique.mockResolvedValue(baseRow); // 读到 PENDING（竞态窗口）
    prisma.invitationRsvp.updateMany.mockResolvedValue({ count: 0 }); // 另一请求已抢先提交

    await expect(service.respond('t1', { status: 'DECLINED' })).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.invitationRsvpLog.create).not.toHaveBeenCalled();
    expect(prisma.bidSupplier.upsert).not.toHaveBeenCalled();
  });

  it('回执后邀请待办消音（2026-10-14）：按供应商账号 + token 圈定 SELECTION_NOTIFY 置 resolvedAt；消音失败不阻断回执', async () => {
    prisma.invitationRsvp.findUnique.mockResolvedValue(baseRow);

    await service.respond('t1', { status: 'DECLINED' });

    expect(prisma.supplier.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 's1' }, select: { userId: true } }),
    );
    expect(notification.resolveByLinkToken).toHaveBeenCalledWith('u-supplier', 'SELECTION_NOTIFY', 't1');

    // 消音抛错 → 回执仍成功（仅 warn 日志）
    notification.resolveByLinkToken.mockRejectedValue(new Error('db down'));
    const r = await service.respond('t1', { status: 'DECLINED' });
    expect(r.success).toBe(true);
  });

  it('不存在/过期的 token 语义保留', async () => {
    prisma.invitationRsvp.findUnique.mockResolvedValue(null);
    await expect(service.respond('bad', { status: 'ACCEPTED' })).rejects.toBeInstanceOf(NotFoundException);

    prisma.invitationRsvp.findUnique.mockResolvedValue({ ...baseRow, expiresAt: new Date(Date.now() - 1000) });
    await expect(service.respond('t1', { status: 'ACCEPTED' })).rejects.toBeInstanceOf(BadRequestException);
  });
});

/** manualMark（2026-10-21 代回应/代变更，深检加固）：理由必填、同态幂等、轨迹留痕、
 *  确认→拒绝联动通知；选行优先「供应商已回执的那条」（重发批次防打错行）。 */
describe('RsvpService.manualMark（代回应/代变更）', () => {
  let service: RsvpService;
  let prisma: any;
  let notification: any;
  const futureDate = new Date(Date.now() + 3600_000);

  beforeEach(() => {
    prisma = {
      user: { findUnique: jest.fn().mockResolvedValue({ displayName: '王工作' }) },
      bidProject: { findFirst: jest.fn().mockResolvedValue({ id: 'BP-1' }), findUnique: jest.fn().mockResolvedValue(null) },
      // 拒绝即离场（2026-10-23）：manualMark 同步名单所需 delegate
      bidSupplier: { upsert: jest.fn().mockResolvedValue({}), deleteMany: jest.fn().mockResolvedValue({ count: 0 }), findFirst: jest.fn().mockResolvedValue(null) },
      supplierBidSubmission: { findFirst: jest.fn().mockResolvedValue(null) },
      invitationRsvp: {
        findMany: jest.fn().mockResolvedValue([{
          id: 'rsvp1', supplierId: 's1', supplierName: '供应商A', projectId: 'BP-1',
          title: '某采购邀请', status: 'ACCEPTED', respondedAt: new Date(Date.now() - 3600_000), expiresAt: futureDate,
        }]),
        update: jest.fn().mockResolvedValue({ id: 'rsvp1', status: 'DECLINED' }),
        create: jest.fn(),
      },
      invitationRsvpLog: { create: jest.fn().mockResolvedValue({}), findMany: jest.fn().mockResolvedValue([]) },
      supplier: { findUnique: jest.fn().mockResolvedValue({ userId: 'u-supplier', name: '供应商A' }) },
    };
    notification = { resolveByLinkToken: jest.fn(), create: jest.fn().mockResolvedValue({}), sendToRole: jest.fn().mockResolvedValue({}) };
    service = new RsvpService(prisma, {} as any, notification as any);
  });

  it('理由必填：少于 5 字 → 400 REASON_REQUIRED，不落任何写', async () => {
    await expect(service.manualMark({ projectId: 'PMI-1', supplierId: 's1', status: 'DECLINED', actorId: 'u1', reason: '太短' }))
      .rejects.toMatchObject({ response: { code: 'REASON_REQUIRED' } });
    expect(prisma.invitationRsvp.update).not.toHaveBeenCalled();
  });

  it('不再支持重置为待回执（审计链干净）：PENDING → 400 BAD_INPUT', async () => {
    await expect(service.manualMark({ projectId: 'PMI-1', supplierId: 's1', status: 'PENDING' as never, actorId: 'u1', reason: '重置试试看' }))
      .rejects.toBeInstanceOf(BadRequestException);
  });

  it('同状态重复标记幂等：changed=false，不写轨迹不发通知', async () => {
    const r = await service.manualMark({ projectId: 'PMI-1', supplierId: 's1', status: 'ACCEPTED', actorId: 'u1', reason: '电话核实确认参加' });
    expect(r).toEqual({ id: 'rsvp1', status: 'ACCEPTED', changed: false });
    expect(prisma.invitationRsvp.update).not.toHaveBeenCalled();
    expect(prisma.invitationRsvpLog.create).not.toHaveBeenCalled();
  });

  it('确认→拒绝：更新作答方四列 + 轨迹 STAFF_MARKED（from/to/reason）+ 通知供应商本人', async () => {
    const r = await service.manualMark({ projectId: 'PMI-1', supplierId: 's1', status: 'DECLINED', actorId: 'u1', reason: '核实资质不符，取消邀请' });
    expect(r.changed).toBe(true);
    expect(prisma.invitationRsvp.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'rsvp1' },
        data: expect.objectContaining({
          status: 'DECLINED', respondentType: 'STAFF', respondedById: 'u1',
          respondedByName: '王工作', staffReason: '核实资质不符，取消邀请',
        }),
      }),
    );
    // 【不变量】供应商自答快照绝不随代变更覆盖（2026-10-21 用户口径：原回执一并记录）
    const updateData = prisma.invitationRsvp.update.mock.calls[0][0].data;
    expect(updateData).not.toHaveProperty('supplierRespondedAt');
    expect(updateData).not.toHaveProperty('supplierStatus');
    expect(prisma.invitationRsvpLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'STAFF_MARKED', actorType: 'STAFF', actorName: '王工作',
          fromStatus: 'ACCEPTED', toStatus: 'DECLINED', reason: '核实资质不符，取消邀请',
        }),
      }),
    );
    expect(notification.create).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'u-supplier',
        type: 'RSVP_OVERRIDDEN',
        content: expect.stringContaining('确认参加 → 拒绝参加'),
      }),
    );
  });

  it('选行策略（深检 GAP-2）：优先作用于供应商已回执行的，而非更新的 PENDING 行', async () => {
    // 重发批次场景：新 PENDING 行（createdAt 更晚）+ 供应商已回执的旧行
    prisma.invitationRsvp.findMany.mockResolvedValue([
      { id: 'rsvp-new', supplierId: 's1', projectId: 'BP-1', title: '某采购邀请', status: 'PENDING', respondedAt: null, expiresAt: futureDate, createdAt: new Date(Date.now() - 1000) },
      { id: 'rsvp-old', supplierId: 's1', projectId: 'BP-1', title: '某采购邀请', status: 'ACCEPTED', respondedAt: new Date(Date.now() - 3600_000), expiresAt: futureDate, createdAt: new Date(Date.now() - 7200_000) },
    ]);
    prisma.invitationRsvp.update.mockResolvedValue({ id: 'rsvp-old', status: 'DECLINED' });

    const r = await service.manualMark({ projectId: 'PMI-1', supplierId: 's1', status: 'DECLINED', actorId: 'u1', reason: '核实资质不符，取消邀请' });

    expect(r.changed).toBe(true);
    expect(prisma.invitationRsvp.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'rsvp-old' } }),
    );
  });

  it('通知发送失败不阻断代变更主流程', async () => {
    notification.create.mockRejectedValue(new Error('notify down'));
    const r = await service.manualMark({ projectId: 'PMI-1', supplierId: 's1', status: 'DECLINED', actorId: 'u1', reason: '核实资质不符，取消邀请' });
    expect(r.changed).toBe(true);
  });

  it('代变更终局邀请 → 供应商侧 SELECTION_NOTIFY 一并消音（2026-12-02 补：此前仅自答路径消音）', async () => {
    prisma.invitationRsvp.findMany.mockResolvedValue([{
      id: 'rsvp1', supplierId: 's1', supplierName: '供应商A', projectId: 'BP-1',
      title: '某采购邀请', status: 'ACCEPTED', respondedAt: new Date(Date.now() - 3600_000),
      expiresAt: futureDate, token: 'tok9',
    }]);
    await service.manualMark({ projectId: 'PMI-1', supplierId: 's1', status: 'DECLINED', actorId: 'u1', reason: '核实资质不符，取消邀请' });
    expect(notification.resolveByLinkToken).toHaveBeenCalledWith('u-supplier', 'SELECTION_NOTIFY', 'tok9');
  });

  it('消音失败不阻断代变更主流程（2026-12-02）', async () => {
    prisma.invitationRsvp.findMany.mockResolvedValue([{
      id: 'rsvp1', supplierId: 's1', supplierName: '供应商A', projectId: 'BP-1',
      title: '某采购邀请', status: 'ACCEPTED', respondedAt: new Date(Date.now() - 3600_000),
      expiresAt: futureDate, token: 'tok9',
    }]);
    notification.resolveByLinkToken.mockRejectedValue(new Error('db down'));
    const r = await service.manualMark({ projectId: 'PMI-1', supplierId: 's1', status: 'DECLINED', actorId: 'u1', reason: '核实资质不符，取消邀请' });
    expect(r.changed).toBe(true);
  });

  it('无回执行：补 manual 行（作答方 STAFF + 理由落列）+ 轨迹留痕', async () => {
    prisma.invitationRsvp.findMany.mockResolvedValue([]);
    prisma.invitationRsvp.create.mockResolvedValue({ id: 'rsvp-new', status: 'ACCEPTED' });
    const r = await service.manualMark({ projectId: 'PMI-1', supplierId: 's1', status: 'ACCEPTED', actorId: 'u1', reason: '电话核实确认参加' });
    expect(r).toEqual({ id: 'rsvp-new', status: 'ACCEPTED', changed: true });
    expect(prisma.invitationRsvp.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ respondentType: 'STAFF', respondedByName: '王工作', staffReason: '电话核实确认参加' }),
      }),
    );
    expect(prisma.invitationRsvpLog.create).toHaveBeenCalled();
  });
});

/** verify（超时自动弃权）·邀请通知消音（2026-12-02 补）：弃权即终局，
 *  供应商侧 SELECTION_NOTIFY 不再等回执；此前仅自答/代变更消音，超时弃权路径漏网。 */
describe('RsvpService.verify（超时自动弃权·邀请通知消音 2026-12-02）', () => {
  let service: RsvpService;
  let prisma: any;
  let notification: any;

  beforeEach(() => {
    prisma = {
      bidSupplier: { upsert: jest.fn().mockResolvedValue({}), deleteMany: jest.fn().mockResolvedValue({ count: 0 }), findFirst: jest.fn().mockResolvedValue(null) },
      supplierBidSubmission: { findFirst: jest.fn().mockResolvedValue(null) },
      invitationRsvp: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'rsvp1', supplierId: 's1', supplierName: '供应商A', projectId: 'BP-1',
          title: '某采购邀请', summary: '{}', status: 'PENDING', respondedAt: null,
          expiresAt: new Date(Date.now() - 1000), respondentType: null,
          supplierRespondedAt: null, supplierStatus: null,
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      invitationRsvpLog: { create: jest.fn().mockResolvedValue({}), findMany: jest.fn().mockResolvedValue([]) },
      supplier: { findUnique: jest.fn().mockResolvedValue({ userId: 'u-supplier' }) },
    };
    notification = { resolveByLinkToken: jest.fn().mockResolvedValue({ count: 1 }), sendToCompanyRoles: jest.fn() };
    service = new RsvpService(prisma, {} as any, notification as any);
  });

  it('过期未回执 → 自动弃权 + 消音该 token 的邀请通知', async () => {
    const view = await service.verify('tok-exp');
    expect(view.status).toBe('DECLINED');
    expect(prisma.invitationRsvp.updateMany).toHaveBeenCalled();
    expect(notification.resolveByLinkToken).toHaveBeenCalledWith('u-supplier', 'SELECTION_NOTIFY', 'tok-exp');
  });

  it('仍在有效期 → 不弃权不消音', async () => {
    prisma.invitationRsvp.findUnique.mockResolvedValue({
      id: 'rsvp1', supplierId: 's1', supplierName: '供应商A', projectId: 'BP-1',
      title: '某采购邀请', summary: '{}', status: 'PENDING', respondedAt: null,
      expiresAt: new Date(Date.now() + 3600_000), respondentType: null,
      supplierRespondedAt: null, supplierStatus: null,
    });
    await service.verify('tok-live');
    expect(prisma.invitationRsvp.updateMany).not.toHaveBeenCalled();
    expect(notification.resolveByLinkToken).not.toHaveBeenCalled();
  });
});

/** markNotified（2026-10-20 用户口径 + 深检 GAP-4）：一键通知点击时刻打戳 +
 *  NOTIFIED 轨迹留痕（操作人=点击的工作人员）；仅补空不覆盖，守卫式更新防并发双写。 */
describe('RsvpService.markNotified（邀请发送打戳 + 轨迹首节点）', () => {
  let service: RsvpService;
  let prisma: any;

  beforeEach(() => {
    prisma = {
      user: { findUnique: jest.fn().mockResolvedValue({ displayName: '王工作' }) },
      invitationRsvp: {
        findMany: jest.fn().mockResolvedValue([
          { id: 'r1', supplierId: 's1', projectId: 'BP-1' },
          { id: 'r2', supplierId: 's2', projectId: 'BP-1' },
        ]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      invitationRsvpLog: { create: jest.fn().mockResolvedValue({}) },
      bidProject: { findFirst: jest.fn(), findUnique: jest.fn().mockResolvedValue(null) },
    };
    service = new RsvpService(prisma, {} as any, {} as any);
  });

  it('传入 BidProject id：双向兜底出双 id 空间，逐行守卫式打戳 + NOTIFIED 轨迹（带操作人）', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ projectManagementItemId: 'PMI-1' }); // 传的是 BP id
    const r = await service.markNotified('BP-1', ['s1', 's2'], 'u-staff');
    expect(r).toEqual({ stamped: 2 });
    expect(prisma.invitationRsvp.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { supplierId: { in: ['s1', 's2'] }, projectId: { in: ['BP-1', 'PMI-1'] }, notifiedAt: null },
      }),
    );
    expect(prisma.invitationRsvp.updateMany).toHaveBeenCalledTimes(2);
    expect(prisma.invitationRsvp.updateMany).toHaveBeenCalledWith({
      where: { id: 'r1', notifiedAt: null },
      data: { notifiedAt: expect.any(Date) },
    });
    expect(prisma.invitationRsvpLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ rsvpId: 'r1', action: 'NOTIFIED', actorType: 'STAFF', actorId: 'u-staff', actorName: '王工作' }),
      }),
    );
  });

  it('传入 PMI id：按 projectManagementItemId 反查 BidProject id 并入空间', async () => {
    prisma.bidProject.findFirst.mockResolvedValue({ id: 'BP-1' }); // PMI→BP 反查命中
    await service.markNotified('PMI-1', ['s1']);
    expect(prisma.invitationRsvp.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { supplierId: { in: ['s1'] }, projectId: { in: ['PMI-1', 'BP-1'] }, notifiedAt: null },
      }),
    );
  });

  it('守卫式更新 count=0（并发已打戳）→ 该行不计入 stamped 也不落轨迹（防双写）', async () => {
    prisma.invitationRsvp.updateMany.mockResolvedValue({ count: 0 });
    const r = await service.markNotified('BP-1', ['s1']);
    expect(r).toEqual({ stamped: 0 });
    expect(prisma.invitationRsvpLog.create).not.toHaveBeenCalled();
  });

  it('无操作人身份：NOTIFIED 按 SYSTEM 记（actorId null）', async () => {
    await service.markNotified('BP-1', ['s1']);
    expect(prisma.invitationRsvpLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: 'NOTIFIED', actorType: 'SYSTEM', actorId: null, actorName: null }),
      }),
    );
  });

  it('参数缺失 → BAD_INPUT', async () => {
    await expect(service.markNotified('', ['s1'])).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.markNotified('BP-1', [])).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.invitationRsvp.updateMany).not.toHaveBeenCalled();
  });
});

/** maybeAlertDeclineStreak（2026-10-21 邀请信用预警）：连拒段从最新事件回数，
 *  任一 ACCEPTED 断段；恰跨过阈值（=3）发 leader+staff 一次，同段后续不重复。 */
describe('RsvpService.maybeAlertDeclineStreak（连续拒绝预警）', () => {
  let service: RsvpService;
  let prisma: any;
  let notification: any;

  beforeEach(() => {
    prisma = {
      invitationRsvpLog: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      supplier: { findUnique: jest.fn().mockResolvedValue({ companyId: 'co-x' }) },
    };
    notification = {
      sendToRole: jest.fn().mockResolvedValue({}),
      // 2026-11-02 跨公司错发修复：改走公司定向入口
      sendToCompanyRoles: jest.fn().mockResolvedValue({ sent: 2, fallbackAdmin: false }),
    };
    service = new RsvpService(prisma, {} as any, notification as any);
  });

  const ev = (toStatus: string) => ({ toStatus });

  it('连拒恰达 3 次 → 供应商归属公司的 leader+staff 定向预警（不跨公司广播）', async () => {
    prisma.invitationRsvpLog.findMany.mockResolvedValue([ev('DECLINED'), ev('DECLINED'), ev('DECLINED')]);
    const streak = await service.maybeAlertDeclineStreak('s1', '供应商A');
    expect(streak).toBe(3);
    expect(notification.sendToRole).not.toHaveBeenCalled();
    expect(notification.sendToCompanyRoles).toHaveBeenCalledWith(
      'co-x',
      ['leader', 'staff'],
      expect.objectContaining({ type: 'SUPPLIER_DECLINE_STREAK', title: '供应商连续拒绝预警' }),
    );
    // 文案口径（2026-12-14 用户裁定）：回执统一「拒绝」，不再出现「婉拒」
    const payload = notification.sendToCompanyRoles.mock.calls[0][2];
    expect(payload.content).toBe('供应商「供应商A」已连续 3 次拒绝采购邀请（含拒绝/超时弃权/代拒绝），请复核其合作意愿与库内资格。');
    expect(payload.content).not.toContain('婉拒');
  });

  it('连拒 4 次（跨阈值发生在更早那次）→ 不重复打扰', async () => {
    prisma.invitationRsvpLog.findMany.mockResolvedValue([ev('DECLINED'), ev('DECLINED'), ev('DECLINED'), ev('DECLINED')]);
    const streak = await service.maybeAlertDeclineStreak('s1', '供应商A');
    expect(streak).toBe(4);
    expect(notification.sendToRole).not.toHaveBeenCalled();
  });

  it('中间有确认即断段：拒-拒-确认-拒 → 连拒段 1，不预警', async () => {
    prisma.invitationRsvpLog.findMany.mockResolvedValue([ev('DECLINED'), ev('DECLINED'), ev('ACCEPTED'), ev('DECLINED')]);
    const streak = await service.maybeAlertDeclineStreak('s1', '供应商A');
    expect(streak).toBe(1);
    expect(notification.sendToRole).not.toHaveBeenCalled();
  });

  it('预警计算失败不抛错（返回 0）', async () => {
    prisma.invitationRsvpLog.findMany.mockRejectedValue(new Error('db down'));
    await expect(service.maybeAlertDeclineStreak('s1', '供应商A')).resolves.toBe(0);
  });
});

/** 连拒预警接线（深检补齐 2026-10-21）：无行补录路径（电话核实代婉拒，无邀请链接行）
 *  同样计连拒——漏接会造成预警段断计。 */
describe('RsvpService.manualMark（无行补录分支的连拒预警接线）', () => {
  let service: RsvpService;
  let prisma: any;
  let notification: any;

  beforeEach(() => {
    prisma = {
      user: { findUnique: jest.fn().mockResolvedValue({ displayName: '王工作' }) },
      bidProject: { findFirst: jest.fn().mockResolvedValue(null), findUnique: jest.fn().mockResolvedValue(null) },
      bidSupplier: { upsert: jest.fn().mockResolvedValue({}), deleteMany: jest.fn().mockResolvedValue({ count: 0 }), findFirst: jest.fn().mockResolvedValue(null) },
      supplierBidSubmission: { findFirst: jest.fn().mockResolvedValue(null) },
      invitationRsvp: {
        findMany: jest.fn().mockResolvedValue([]), // 选行：无既有行 → 走补录分支
        create: jest.fn().mockResolvedValue({ id: 'rsvp-new', status: 'DECLINED' }),
      },
      invitationRsvpLog: {
        create: jest.fn().mockResolvedValue({}),
        // 读侧模拟含本次共 3 连拒（create 不落库）
        findMany: jest.fn().mockResolvedValue([{ toStatus: 'DECLINED' }, { toStatus: 'DECLINED' }, { toStatus: 'DECLINED' }]),
      },
      supplier: { findUnique: jest.fn().mockResolvedValue({ userId: 'u-supplier', name: '供应商A', companyId: 'co-x' }) },
    };
    notification = {
      sendToRole: jest.fn().mockResolvedValue({}),
      sendToCompanyRoles: jest.fn().mockResolvedValue({ sent: 1, fallbackAdmin: false }),
    };
    service = new RsvpService(prisma, {} as any, notification as any);
  });

  it('补录代婉拒且连拒达 3 → 预警随主流程触发', async () => {
    const r = await service.manualMark({ projectId: 'PMI-1', supplierId: 's1', status: 'DECLINED', actorId: 'u1', reason: '电话核实档期冲突婉拒' });
    expect(r).toEqual({ id: 'rsvp-new', status: 'DECLINED', changed: true });
    expect(notification.sendToCompanyRoles).toHaveBeenCalledWith('co-x', ['leader', 'staff'], expect.objectContaining({ type: 'SUPPLIER_DECLINE_STREAK' }));
  });

  it('补录代确认不触发预警', async () => {
    await service.manualMark({ projectId: 'PMI-1', supplierId: 's1', status: 'ACCEPTED', actorId: 'u1', reason: '电话核实确认参加' });
    expect(notification.sendToRole).not.toHaveBeenCalled();
  });
});

/** 拒绝即离场 / 接受即回场（2026-10-23 用户裁定）：回执状态与候选名单（BidSupplier）同步。 */
describe('RsvpService 名单同步（拒绝即离场）', () => {
  let service: RsvpService;
  let prisma: any;
  const futureDate = new Date(Date.now() + 3600_000);
  const baseRow = {
    id: 'rsvp1', token: 't1', projectId: 'PMI-ID', supplierId: 's1',
    supplierName: '供应商A', status: 'PENDING', expiresAt: futureDate, respondedAt: null as Date | null,
  };

  beforeEach(() => {
    prisma = {
      invitationRsvp: {
        findUnique: jest.fn().mockResolvedValue(baseRow),
        findUniqueOrThrow: jest.fn().mockResolvedValue({ id: 'rsvp1', status: 'DECLINED', respondedAt: new Date() }),
        update: jest.fn().mockResolvedValue({ id: 'rsvp1', status: 'DECLINED' }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn().mockResolvedValue({ id: 'rsvp-manual', status: 'DECLINED' }),
      },
      invitationRsvpLog: { create: jest.fn().mockResolvedValue({}), findMany: jest.fn().mockResolvedValue([]) },
      bidProject: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue({ id: 'BP-1' }) },
      bidSupplier: { upsert: jest.fn().mockResolvedValue({}), deleteMany: jest.fn().mockResolvedValue({ count: 1 }), findFirst: jest.fn().mockResolvedValue(null) },
      supplierBidSubmission: { findFirst: jest.fn().mockResolvedValue(null) },
      supplier: { findUnique: jest.fn().mockResolvedValue({ userId: 'u-supplier', name: '供应商A' }) },
      user: { findUnique: jest.fn().mockResolvedValue({ displayName: '工作人员' }) },
      $transaction: jest.fn().mockImplementation(async (fn: any) => fn(prisma)),
    };
    const notification = { resolveByLinkToken: jest.fn().mockResolvedValue({ count: 1 }), create: jest.fn().mockResolvedValue({}), sendToRole: jest.fn().mockResolvedValue({}) };
    service = new RsvpService(prisma, { ensureBidProject: jest.fn().mockResolvedValue({}) } as any, notification as any);
  });

  it('respond DECLINED → 移出候选名单（deleteMany 按 projectId+supplier）', async () => {
    await service.respond('t1', { status: 'DECLINED' });
    expect(prisma.bidSupplier.deleteMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ projectId: 'BP-1', OR: [{ supplierId: 's1' }, { supplierName: '供应商A' }] }),
    }));
  });

  it('respond DECLINED 但已递交投标 → 不移出（评标完整性优先）', async () => {
    prisma.supplierBidSubmission.findFirst.mockResolvedValue({ id: 'sub1' });
    await service.respond('t1', { status: 'DECLINED' });
    expect(prisma.bidSupplier.deleteMany).not.toHaveBeenCalled();
  });

  it('respond DECLINED 且项目未懒创建 → 静默跳过（不因移除建项目）', async () => {
    prisma.bidProject.findFirst.mockResolvedValue(null);
    await service.respond('t1', { status: 'DECLINED' });
    expect(prisma.bidSupplier.deleteMany).not.toHaveBeenCalled();
  });

  it('manualMark 代婉拒 → 同步移出候选名单', async () => {
    prisma.invitationRsvp.findMany.mockResolvedValue([{ ...baseRow, status: 'ACCEPTED', respondedAt: new Date(), projectId: 'BP-1' }]);
    await service.manualMark({ projectId: 'BP-1', supplierId: 's1', status: 'DECLINED', actorId: 'u-staff', reason: '电话核实档期冲突' });
    expect(prisma.bidSupplier.deleteMany).toHaveBeenCalled();
  });

  it('manualMark 代变更救回（→ACCEPTED）→ 名单幂等回补', async () => {
    prisma.invitationRsvp.findMany.mockResolvedValue([{ ...baseRow, status: 'DECLINED', respondedAt: new Date(), projectId: 'BP-1' }]);
    await service.manualMark({ projectId: 'BP-1', supplierId: 's1', status: 'ACCEPTED', actorId: 'u-staff', reason: '供应商改口确认参加' });
    expect(prisma.bidSupplier.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { projectId_supplierName: { projectId: 'BP-1', supplierName: '供应商A' } },
    }));
  });

  it('manualMark 代确认时名册已有该 supplierId 行（旧名残行）→ 跳过 upsert 不造重复行（136x）', async () => {
    prisma.invitationRsvp.findMany.mockResolvedValue([{ ...baseRow, status: 'DECLINED', respondedAt: new Date(), projectId: 'BP-1' }]);
    prisma.bidSupplier.findFirst.mockResolvedValue({ id: 'bs-old-name' });
    await service.manualMark({ projectId: 'BP-1', supplierId: 's1', status: 'ACCEPTED', actorId: 'u-staff', reason: '电话核实确认参加' });
    expect(prisma.bidSupplier.upsert).not.toHaveBeenCalled();
  });

  it('manualMark 代确认名册无行 → 用供应商现名建行，不信任回执快照旧名（136x）', async () => {
    prisma.invitationRsvp.findMany.mockResolvedValue([{ ...baseRow, status: 'DECLINED', supplierName: '供应商A旧名', respondedAt: new Date(), projectId: 'BP-1' }]);
    await service.manualMark({ projectId: 'BP-1', supplierId: 's1', status: 'ACCEPTED', actorId: 'u-staff', reason: '电话核实确认参加' });
    expect(prisma.bidSupplier.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { projectId_supplierName: { projectId: 'BP-1', supplierName: '供应商A' } },
    }));
  });
});

/** 名单同步降级（2026-10-23 稳健性审计）：同步是回执副流程——DB 抖错不得向供应商抛错
 *  （回执已锁定，重试只会 409）；失同步留 error 日志，可由代变更/重邀补救。 */
describe('RsvpService 名单同步降级', () => {
  it('respond DECLINED 时名单同步抛错 → 回执仍成功（非致命副作用）', async () => {
    const futureDate = new Date(Date.now() + 3600_000);
    const prisma: any = {
      invitationRsvp: {
        findUnique: jest.fn().mockResolvedValue({ id: 'rsvp1', token: 't1', projectId: 'BP-1', supplierId: 's1', supplierName: '供应商A', status: 'PENDING', expiresAt: futureDate, respondedAt: null }),
        findUniqueOrThrow: jest.fn().mockResolvedValue({ id: 'rsvp1', status: 'DECLINED', respondedAt: new Date() }),
        update: jest.fn().mockResolvedValue({ id: 'rsvp1', status: 'DECLINED' }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      invitationRsvpLog: { create: jest.fn().mockResolvedValue({}), findMany: jest.fn().mockResolvedValue([]) },
      bidProject: { findUnique: jest.fn().mockRejectedValue(new Error('db down')), findFirst: jest.fn() },
      bidSupplier: { upsert: jest.fn(), deleteMany: jest.fn(), findFirst: jest.fn().mockResolvedValue(null) },
      supplierBidSubmission: { findFirst: jest.fn() },
      supplier: { findUnique: jest.fn().mockResolvedValue({ userId: 'u-supplier' }) },
      $transaction: jest.fn().mockImplementation(async (fn: any) => fn(prisma)),
    };
    const notification = { resolveByLinkToken: jest.fn().mockResolvedValue({ count: 1 }), create: jest.fn().mockResolvedValue({}), sendToRole: jest.fn().mockResolvedValue({}) };
    const service = new RsvpService(prisma, { ensureBidProject: jest.fn().mockResolvedValue({}) } as any, notification as any);
    await expect(service.respond('t1', { status: 'DECLINED' })).resolves.toMatchObject({ success: true });
  });
});
