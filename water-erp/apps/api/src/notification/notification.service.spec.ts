import { Test, TestingModule } from '@nestjs/testing';
import { NOTIFICATION_REGISTRY } from '@water-erp/shared';
import { NotificationService } from './notification.service';
import { EmailChannel } from './channels/email.channel';
import { SmsChannel } from './channels/sms.channel';
import { PhoneChannel } from './channels/phone.channel';
import { PrismaService } from '../prisma/prisma.service';

describe('NotificationService', () => {
  let service: NotificationService;
  const prisma = {
    notification: {
      count: jest.fn(),
      findMany: jest.fn(),
      updateMany: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      findUnique: jest.fn(),
      groupBy: jest.fn().mockResolvedValue([]),
    },
    notificationDeliveryLog: { create: jest.fn().mockResolvedValue({}) },
    user: { findUnique: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) },
    // resolveOwn 整组消解事务（2026-11-12）：直接执行回调，tx 复用同一 mock 面板
    $transaction: jest.fn((fn: (tx: unknown) => Promise<unknown>) => fn(prisma)),
  };
  const emailChannel = { send: jest.fn().mockResolvedValue({ status: 'skipped' }) } as any;
  const smsChannel = { send: jest.fn().mockResolvedValue({ status: 'skipped' }) } as any;
  const phoneChannel = { send: jest.fn().mockResolvedValue({ status: 'skipped' }) } as any;

  beforeEach(async () => {
    const mod: TestingModule = await Test.createTestingModule({
      providers: [
        NotificationService,
        { provide: EmailChannel, useValue: emailChannel },
        { provide: SmsChannel, useValue: smsChannel },
        { provide: PhoneChannel, useValue: phoneChannel },
        { provide: PrismaService, useValue: prisma },
      ],
    }).compile();
    service = mod.get(NotificationService);
  });

  it('sendToUser 短信仅主联系人单条（2026-11-16 裁定，推翻 10-27 全联系人口径）：多联系人只发首位+一条留痕', async () => {
    smsChannel.send.mockReset().mockResolvedValue({ status: 'sent' });
    (prisma.notification.create as jest.Mock).mockResolvedValue({ id: 'n1' });
    jest.spyOn(service as any, 'pushRealtime').mockImplementation(() => {});
    // resolvePhones 已按 isPrimary 排序去重（其行为由独立用例锁），注入 2 号码：只应发首位（主联系人）
    jest.spyOn(service as any, 'resolvePhones').mockResolvedValue(['13800000001', '13800000002']);

    const r = await service.sendToUser('u1', ['in_app', 'sms'], { type: 'SELECTION_NOTIFY', title: 't', content: 'c' });

    expect(smsChannel.send).toHaveBeenCalledTimes(1);
    expect((smsChannel.send as jest.Mock).mock.calls[0][0].phone).toBe('13800000001');
    expect(prisma.notificationDeliveryLog.create).toHaveBeenCalledTimes(2); // in_app 1 + sms 1
    expect(r.results.sms).toBe('sent');
  });

  it('sendToUser 无联系人仅发站内：短信零投递 + 留痕一条 skipped（2026-10-27 用户口径）', async () => {
    jest.spyOn(service as any, 'resolvePhones').mockResolvedValue([]);
    smsChannel.send.mockReset();
    (prisma.notification.create as jest.Mock).mockResolvedValue({ id: 'n2' });
    jest.spyOn(service as any, 'pushRealtime').mockImplementation(() => {});

    const r = await service.sendToUser('u2', ['in_app', 'sms'], { type: 'SELECTION_NOTIFY', title: 't', content: 'c' });

    expect(smsChannel.send).not.toHaveBeenCalled();
    const logs = (prisma.notificationDeliveryLog.create as jest.Mock).mock.calls.map(c => c[0].data);
    expect(logs).toContainEqual(expect.objectContaining({ channel: 'sms', status: 'skipped' }));
    expect(r.results.sms).toBe('skipped');
  });

  it('create() 站内通知不再隐式外发短信（2026-11-05 裁定）：有联系人手机号也零短信，phone 渠道不受影响', async () => {
    smsChannel.send.mockReset();
    phoneChannel.send.mockReset().mockResolvedValue({ status: 'sent' });
    // 本文件 mock 跨用例累积（无 clearAllMocks），投递日志先清零只看本用例记录
    (prisma.notificationDeliveryLog.create as jest.Mock).mockClear();
    (prisma.notification.create as jest.Mock).mockResolvedValue({ id: 'n3' });
    jest.spyOn(service as any, 'pushRealtime').mockImplementation(() => {});
    jest.spyOn(service as any, 'resolvePhones').mockResolvedValue(['13800000001']);

    await service.create({ userId: 'u3', type: 'SELECTION_NOTIFY', title: 't', content: 'c' });
    // dispatchExternal 是 void 异步外发（失败不阻断），冲刷微任务后再断言
    await new Promise(r => setImmediate(r));

    // 手机号存在也不发短信——隐式短信层已删（此前 create() 会全联系人各发一条）
    expect(smsChannel.send).not.toHaveBeenCalled();
    // phone 渠道保留：有主联系人电话仍外发
    expect(phoneChannel.send).toHaveBeenCalledTimes(1);
    const logs = (prisma.notificationDeliveryLog.create as jest.Mock).mock.calls.map(c => c[0].data);
    expect(logs).toContainEqual(expect.objectContaining({ channel: 'in_app', status: 'sent' }));
    expect(logs).not.toContainEqual(expect.objectContaining({ channel: 'sms' }));
  });

  it('list tab=todo 只返回未 resolve 的通知（where 含 resolvedAt: null）', async () => {
    prisma.notification.count.mockResolvedValue(1);
    prisma.notification.findMany.mockResolvedValue([{ id: 'n1' }]);
    const res = await service.list('u1', 1, 20, 'todo');
    expect(prisma.notification.count).toHaveBeenCalledWith({
      where: expect.objectContaining({ userId: 'u1', resolvedAt: null }),
    });
    expect(res.total).toBe(1);
  });

  it('list tab=all 不加 resolvedAt 过滤', async () => {
    prisma.notification.count.mockResolvedValue(5);
    prisma.notification.findMany.mockResolvedValue([]);
    await service.list('u1', 1, 20, 'all');
    expect(prisma.notification.count).toHaveBeenCalledWith({
      where: { userId: 'u1' },
    });
  });

  it('list portal=bid 只看 bid 域（2026-11-23 用户裁定「3007 只能与开标评标相关」）：tab=all 收窄到注册表 bid 域，供应商审批等管理域通知不进 :3007', async () => {
    prisma.notification.count.mockClear().mockResolvedValue(0);
    prisma.notification.findMany.mockClear().mockResolvedValue([]);
    await service.list('u1', 1, 20, 'all', [], [], 'bid');
    const where = prisma.notification.findMany.mock.calls[0][0].where;
    expect(where.type.in).toEqual(expect.arrayContaining(['BID_OPENING_CONFIRMED', 'BID_DISPUTE_TIMEOUT']));
    expect(where.type.in).not.toContain('SUPPLIER_PENDING');
    expect(where.type.in).not.toContain('USER_REGISTRATION_PENDING');
  });

  it('list portal=bid 与显式 types 取交集：bid 域外类型被过滤掉', async () => {
    prisma.notification.count.mockClear().mockResolvedValue(0);
    prisma.notification.findMany.mockClear().mockResolvedValue([]);
    await service.list('u1', 1, 20, 'all', ['SUPPLIER_PENDING', 'BID_ABORTED'], [], 'bid');
    const where = prisma.notification.findMany.mock.calls[0][0].where;
    expect(where.type.in).toEqual(['BID_ABORTED']);
  });

  it('getUnreadCount portal=bid 计数只算 bid 域；无 portal 参数保持全量（其余门户不受影响）', async () => {
    prisma.notification.count.mockClear().mockResolvedValue(0);
    await service.getUnreadCount('u1', 'bid');
    const bidWhere = prisma.notification.count.mock.calls[0][0].where;
    expect(bidWhere.type.in).not.toContain('SUPPLIER_PENDING');
    expect(bidWhere.type.in).toContain('BID_DISPUTE_TIMEOUT');
    await service.getUnreadCount('u1');
    expect(prisma.notification.count).toHaveBeenLastCalledWith({
      where: { userId: 'u1', isRead: false },
    });
  });

  it('list 将消息类型过滤同时用于 count 与 findMany', async () => {
    prisma.notification.count.mockResolvedValue(2);
    prisma.notification.findMany.mockResolvedValue([]);

    await service.list('u1', 2, 15, 'todo', ['AWARD_LETTER', 'CONTRACT_NOTICE']);

    const where = {
      userId: 'u1',
      resolvedAt: null,
      isRead: false, // 919d5391：待办口径=未读且未 resolve（已读即视为已知晓）
      type: { in: ['AWARD_LETTER', 'CONTRACT_NOTICE'] },
    };
    expect(prisma.notification.count).toHaveBeenCalledWith({ where });
    expect(prisma.notification.findMany).toHaveBeenCalledWith(expect.objectContaining({ where, skip: 15, take: 15 }));
  });

  it('list typeCounts 按 countTypes 基底分组（不受单类型筛选影响）', async () => {
    prisma.notification.count.mockResolvedValue(3);
    prisma.notification.findMany.mockResolvedValue([]);
    prisma.notification.groupBy.mockResolvedValue([
      { type: 'ARCHIVE_READY', _count: { type: 10 } },
      { type: 'EXPERT_RETIRE_CANDIDATE', _count: { type: 5 } },
    ]);

    const res = await service.list('u1', 1, 20, 'todo', ['ARCHIVE_READY'], ['ARCHIVE_READY', 'EXPERT_RETIRE_CANDIDATE']);

    // 列表 where 按单类型筛选
    expect(prisma.notification.count).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ type: { in: ['ARCHIVE_READY'] } }),
    }));
    // 计数 where 用域基底，且不与列表 where 串扰
    expect(prisma.notification.groupBy).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ type: { in: ['ARCHIVE_READY', 'EXPERT_RETIRE_CANDIDATE'] } }),
    }));
    // 输出按计数降序、扁平化
    expect(res.typeCounts).toEqual([
      { type: 'ARCHIVE_READY', count: 10 },
      { type: 'EXPERT_RETIRE_CANDIDATE', count: 5 },
    ]);
  });

  it('resolveActionable 按 type+link 写 resolvedAt', async () => {
    prisma.notification.updateMany.mockResolvedValue({ count: 1 });
    await service.resolveActionable('SUPPLIER_PENDING', '/supplier/s1');
    expect(prisma.notification.updateMany).toHaveBeenCalledWith({
      where: { type: 'SUPPLIER_PENDING', link: '/supplier/s1', resolvedAt: null },
      data: { resolvedAt: expect.any(Date) },
    });
  });

  it('markAllAsRead 豁免面=actionable 未办结（2026-11-17）：未注册历史类型也纳入清理——此前 in-READONLY 白名单漏掉它们，「全部已读」后角标永不到 0（供应商端实录）', async () => {
    prisma.notification.updateMany.mockResolvedValue({ count: 3 });
    await service.markAllAsRead('u1');
    const actionable = NOTIFICATION_REGISTRY.filter((s) => s.actionable).map((s) => s.code);
    expect(prisma.notification.updateMany).toHaveBeenCalledWith({
      where: {
        userId: 'u1',
        isRead: false,
        // 与单条 markAsRead 同语义：只豁免 actionable 且未办结（非白名单制——白名单漏未注册类型）
        OR: [
          { type: { notIn: actionable } },
          { resolvedAt: { not: null } },
        ],
      },
      data: { isRead: true, readAt: expect.any(Date) },
    });
  });

  it('resolveActionableBySupplierName 按供应商名过滤（广播待办不牵连并行在审者），空名不动', async () => {
    prisma.notification.updateMany.mockResolvedValue({ count: 1 });
    await service.resolveActionableBySupplierName(
      'SUPPLIER_CHANGE_PENDING', '/supplier?tab=changes', '甲公司',
    );
    expect(prisma.notification.updateMany).toHaveBeenCalledWith({
      where: {
        type: 'SUPPLIER_CHANGE_PENDING',
        link: '/supplier?tab=changes',
        resolvedAt: null,
        content: { contains: '甲公司' },
      },
      data: { resolvedAt: expect.any(Date) },
    });
    // 空名（供应商查不到）→ 宁留勿杀，零调用
    prisma.notification.updateMany.mockClear();
    await service.resolveActionableBySupplierName('SUPPLIER_CHANGE_PENDING', '/supplier?tab=changes', '  ');
    expect(prisma.notification.updateMany).not.toHaveBeenCalled();
  });

  it('resolveActionableForUser 仅处理指定用户和业务关联链接的通知', async () => {
    prisma.notification.updateMany.mockResolvedValue({ count: 1 });

    await service.resolveActionableForUser(
      'user-1', 'AWARD_LETTER', '/award-letters?deliveryId=delivery-1',
    );

    expect(prisma.notification.updateMany).toHaveBeenCalledWith({
      where: {
        userId: 'user-1',
        type: 'AWARD_LETTER',
        link: '/award-letters?deliveryId=delivery-1',
        resolvedAt: null,
      },
      data: { resolvedAt: expect.any(Date) },
    });
  });

  it('sendToCompanyRoles：本公司角色定向，无归属/无人兜底 admin（2026-11-02 跨公司错发系统修复）', async () => {
    prisma.user.findMany.mockImplementation(async ({ where }: any) => {
      if (where.companyId === 'co-x') return [{ id: 'u-x1' }, { id: 'u-x2' }];
      if (where.role === 'admin') return [{ id: 'u-admin' }];
      return [];
    });
    prisma.notification.create.mockClear().mockResolvedValue({});
    // 与本文件其余 sendToUser 用例同款：resolvePhones 真身查未 mock 的联系人表会炸（allSettled 吞掉 → sent 虚高、create 零调用）
    jest.spyOn(service as any, 'resolvePhones').mockResolvedValue([]);
    jest.spyOn(service as any, 'pushRealtime').mockImplementation(() => {});

    const r1 = await service.sendToCompanyRoles('co-x', ['leader', 'staff'], { type: 'T', title: 't', content: 'c', link: '/x' });
    expect(r1).toEqual({ sent: 2, fallbackAdmin: false, userIds: ['u-x1', 'u-x2'] }); // userIds（2026-11-12）：取代旧批按收件人圈旧通知
    expect(prisma.notification.create).toHaveBeenCalledTimes(2);
    expect(prisma.notification.create).toHaveBeenCalledWith({ data: expect.objectContaining({ userId: 'u-x1', type: 'T' }) });

    prisma.notification.create.mockClear();
    const r2 = await service.sendToCompanyRoles(null, ['leader'], { type: 'T', title: 't', content: 'c' });
    expect(r2).toEqual({ sent: 1, fallbackAdmin: true, userIds: ['u-admin'] });
    expect(prisma.notification.create).toHaveBeenCalledWith({ data: expect.objectContaining({ userId: 'u-admin' }) });
  });

  it('resolveOwn 办结自己的待办：resolvedAt+isRead+readAt 一次落库（2026-11-04 处理窗「标记已办」真实路径）', async () => {
    prisma.notification.findUnique.mockReset().mockResolvedValue({
      id: 'n1', userId: 'u1', type: 'EXPERT_DECLINE_STREAK', resolvedAt: null, isRead: false,
    });
    prisma.notification.update.mockClear().mockResolvedValue({ id: 'n1', resolvedAt: new Date() });

    await service.resolveOwn('n1', 'u1');

    expect(prisma.notification.update).toHaveBeenCalledWith({
      where: { id: 'n1' },
      data: { resolvedAt: expect.any(Date), isRead: true, readAt: expect.any(Date) },
    });
  });

  it('resolveOwn 群发复核型（连拒预警）整组消解：任一收件人办结，同 type+link+content 的群发副本一并办结（2026-11-12 实录：02 办结后 01 仍挂待办）', async () => {
    const content = '专家「朱少帅」已连续 3 次拒绝评审邀请（含婉拒/超时弃权/代婉拒），请复核其参评意愿与库内状态。';
    prisma.notification.findUnique.mockReset().mockResolvedValue({
      id: 'n1', userId: 'u1', type: 'EXPERT_DECLINE_STREAK', resolvedAt: null, isRead: false,
      link: '/expert/e1?tab=overview', content,
    });
    prisma.notification.update.mockClear().mockResolvedValue({ id: 'n1' });
    prisma.notification.updateMany.mockClear().mockResolvedValue({ count: 9 });

    await service.resolveOwn('n1', 'u1');

    expect(prisma.notification.updateMany).toHaveBeenCalledWith({
      where: { type: 'EXPERT_DECLINE_STREAK', link: '/expert/e1?tab=overview', content, resolvedAt: null },
      data: { resolvedAt: expect.any(Date), isRead: true, readAt: expect.any(Date) },
    });
  });

  it('resolveOwn 非群发复核型不整组消解：个人待办办结只动本人行', async () => {
    prisma.notification.findUnique.mockReset().mockResolvedValue({
      id: 'n2', userId: 'u1', type: 'SUPPLIER_PENDING', resolvedAt: null, isRead: false,
      link: '/supplier/approval?supplierId=s1', content: 'x',
    });
    prisma.notification.update.mockClear().mockResolvedValue({ id: 'n2' });
    prisma.notification.updateMany.mockClear();

    await service.resolveOwn('n2', 'u1');

    expect(prisma.notification.updateMany).not.toHaveBeenCalled();
  });

  it('sharedResolve 全集契约（2026-11-12 举一反三）：内部角色群发复核型清单封口——新增群发复核型预警须入列，事件性/个人待办禁入', () => {
    // 同签名=同一工作项才可入列（type+link+content 不含时间维度）；反例 BID_CLARIFICATION_CREATED
    // 同签名跨多次澄清事件，标了会把后续事件一并误消解。
    const shared = NOTIFICATION_REGISTRY.filter(s => s.sharedResolve).map(s => s.code).sort();
    expect(shared).toEqual([
      'ACCOUNT_SECURITY_FEEDBACK',
      'ARCHIVE_INTEGRITY_ALERT',
      'EXPERT_DECLINE_STREAK',
      'PRE_WIN_CONFIRM_DUE',
      'SUPPLIER_CLEANUP_DUE',
      'SUPPLIER_DECLINE_STREAK',
    ]);
  });

  it('resolveOwn 整组消解走事务：本人行与群发副本行同生共死（部分失败=半消解僵尸组）', async () => {
    prisma.notification.findUnique.mockReset().mockResolvedValue({
      // EXPERT_RETIRE_CANDIDATE 已随 2026-11-16 退库预警链下线——夹具改用仍在线的群发复核型
      id: 'n1', userId: 'u1', type: 'SUPPLIER_CLEANUP_DUE', resolvedAt: null, isRead: false,
      link: '/supplier', content: '3 家供应商进入清理复核',
    });
    prisma.notification.update.mockClear().mockResolvedValue({ id: 'n1' });
    prisma.notification.updateMany.mockClear().mockResolvedValue({ count: 5 });
    (prisma.$transaction as jest.Mock).mockClear();

    await service.resolveOwn('n1', 'u1');

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    // 事务回调内两写都发生（mock $transaction 直接执行回调）
    expect(prisma.notification.update).toHaveBeenCalled();
    expect(prisma.notification.updateMany).toHaveBeenCalled();
  });

  it('resolveOwn 幂等：已办结不重置时间、不落库', async () => {
    const done = { id: 'n2', userId: 'u1', type: 'SUPPLIER_PENDING', resolvedAt: new Date('2026-11-01'), isRead: false };
    prisma.notification.findUnique.mockReset().mockResolvedValue(done);
    prisma.notification.update.mockClear();

    await expect(service.resolveOwn('n2', 'u1')).resolves.toBe(done);
    expect(prisma.notification.update).not.toHaveBeenCalled();
  });

  it('resolveOwn 拒绝知会类与非本人通知', async () => {
    prisma.notification.update.mockClear();
    prisma.notification.findUnique.mockReset().mockResolvedValue(null);
    await expect(service.resolveOwn('n3', 'u1'))
      .rejects.toMatchObject({ status: 404 });
    prisma.notification.findUnique.mockResolvedValue({ id: 'n4', userId: 'u1', type: 'BID_OPENING_CONFIRMED', resolvedAt: null });
    await expect(service.resolveOwn('n4', 'u1'))
      .rejects.toMatchObject({ status: 400, response: expect.objectContaining({ code: 'NOT_ACTIONABLE' }) });
    prisma.notification.findUnique.mockResolvedValue({ id: 'n5', userId: 'u2', type: 'SUPPLIER_PENDING', resolvedAt: null });
    await expect(service.resolveOwn('n5', 'u1'))
      .rejects.toMatchObject({ status: 404 });
  });

  // 只建站内信的发法与按类型办结（2026-12-18 用户裁定「备份失败告警：只做站内通知」）：每日备份的告警用
  describe('sendInAppToRole / resolveAllOfType / countOpenOfType（备份告警用）', () => {
    const alert = { type: 'BACKUP_FAILED', title: '数据备份失败', content: '12月18日 04:10 的每日数据备份没有成功：备份盘没挂上。' };

    beforeEach(() => {
      jest.spyOn(service as any, 'pushRealtime').mockImplementation(() => {});
      jest.spyOn(service as any, 'resolvePhones'); // 照常执行的探子：只为了能断言「没调过」
      emailChannel.send.mockClear();
      smsChannel.send.mockClear();
      phoneChannel.send.mockClear();
      (prisma.user.findUnique as jest.Mock).mockClear();
      (prisma.user.findMany as jest.Mock).mockReset();
      (prisma.notification.create as jest.Mock).mockReset().mockImplementation(async (args: { data: { userId: string } }) => ({ id: `n-${args.data.userId}`, ...args.data }));
      (prisma.notificationDeliveryLog.create as jest.Mock).mockClear();
    });

    it('sendInAppToRole 只建站内信：邮件、短信、电话都不调，也不查联系方式', async () => {
      prisma.user.findMany.mockResolvedValue([{ id: 'adm-1' }, { id: 'adm-2' }]);

      const made = await service.sendInAppToRole('admin', alert);

      expect(prisma.notification.create).toHaveBeenCalledTimes(2);
      expect(prisma.notification.create).toHaveBeenCalledWith({
        data: { userId: 'adm-1', type: 'BACKUP_FAILED', title: '数据备份失败', content: alert.content, link: undefined },
      });
      expect(made.map((n) => n.userId)).toEqual(['adm-1', 'adm-2']);
      expect(emailChannel.send).not.toHaveBeenCalled();
      expect(smsChannel.send).not.toHaveBeenCalled();
      expect(phoneChannel.send).not.toHaveBeenCalled();
      expect(prisma.user.findUnique).not.toHaveBeenCalled(); // 不查邮箱
      expect((service as any).resolvePhones).not.toHaveBeenCalled(); // 不查手机号
      const logs = (prisma.notificationDeliveryLog.create as jest.Mock).mock.calls.map((c) => c[0].data);
      expect(logs).toEqual([
        expect.objectContaining({ userId: 'adm-1', notificationId: 'n-adm-1', channel: 'in_app', status: 'sent' }),
        expect.objectContaining({ userId: 'adm-2', notificationId: 'n-adm-2', channel: 'in_app', status: 'sent' }),
      ]);
    });

    it('sendInAppToRole 只发给该角色在用的用户', async () => {
      prisma.user.findMany.mockResolvedValue([]);

      const made = await service.sendInAppToRole('admin', alert);

      expect(prisma.user.findMany).toHaveBeenCalledWith({ where: { role: 'admin', isActive: true }, select: { id: true } });
      expect(prisma.notification.create).not.toHaveBeenCalled();
      expect(made).toEqual([]);
    });

    it('resolveAllOfType 办结这个类型全部没办结的，不看链接', async () => {
      await service.resolveAllOfType('BACKUP_FAILED');

      expect(prisma.notification.updateMany).toHaveBeenCalledWith({
        where: { type: 'BACKUP_FAILED', resolvedAt: null },
        data: { resolvedAt: expect.any(Date) },
      });
    });

    it('resolveAllOfType 带时间界：只办结这之前建的', async () => {
      const before = new Date('2026-12-21T02:00:00.000Z');

      await service.resolveAllOfType('BACKUP_OVERDUE', before);

      expect(prisma.notification.updateMany).toHaveBeenCalledWith({
        where: { type: 'BACKUP_OVERDUE', resolvedAt: null, createdAt: { lt: before } },
        data: { resolvedAt: expect.any(Date) },
      });
    });

    it('countOpenOfType 数的是这个类型没办结的', async () => {
      (prisma.notification.count as jest.Mock).mockReset().mockResolvedValue(3);

      await expect(service.countOpenOfType('BACKUP_FAILED')).resolves.toBe(3);

      expect(prisma.notification.count).toHaveBeenCalledWith({ where: { type: 'BACKUP_FAILED', resolvedAt: null } });
    });
  });
});
