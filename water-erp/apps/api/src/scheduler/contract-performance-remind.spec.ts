import 'reflect-metadata';
import { BID_PORTAL_NOTIFICATION_TYPES, NOTIFICATION_REGISTRY_MAP } from '@water-erp/shared';
import { SchedulerService, contractPerformanceTier } from './scheduler.service';

/**
 * 合同履约到期提醒（2026-12-25，spec docs/superpowers/specs/2026-12-25-contract-performance-design.md）：
 * 每日 08:35 扫描待办履约节点，按本地日历日差分档——到期前 1 天（pre）、到期当日（due）、
 * 逾期后每满 7 天一档（overdue:N）；同节点同档只发一次（SystemConfig marker
 * contract_perf_remind:<fid>:<档>，发送成功后才写）；只发项目创建人，解析失败不发送不占坑。
 */
describe('remindContractPerformance — 合同履约到期提醒调度', () => {
  const makeScheduler = () => {
    const prisma: any = {
      contractFulfillment: { findMany: jest.fn().mockResolvedValue([]) },
      projectManagementItem: {
        // 在办项目管理项批量对账（只回 ACTIVE 的 id）
        findMany: jest.fn().mockResolvedValue([{ id: 'pmi-1' }]),
        // resolveProjectCreatorId 的创建人解析
        findUnique: jest.fn().mockResolvedValue({ createdById: 'creator-1', createdBy: { isActive: true } }),
      },
      systemConfig: {
        findUnique: jest.fn().mockResolvedValue(null),
        upsert: jest.fn().mockResolvedValue({}),
      },
    };
    const notification: any = {
      sendToUser: jest.fn().mockResolvedValue({ userId: 'creator-1', results: { in_app: 'sent' } }),
      sendToRole: jest.fn(),
      sendToCompanyRoles: jest.fn(),
      create: jest.fn(),
    };
    const scheduler = new SchedulerService(prisma, notification, {} as any, {} as any, {} as any);
    const warn = jest.spyOn((scheduler as any).logger, 'warn').mockImplementation(() => undefined);
    return { scheduler, prisma, notification, warn };
  };

  /** 距今天 n 个本地日历日的时刻：按本地分量构造，与宿主时区无关 */
  const dayOffset = (n: number) => {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), now.getDate() + n, 12);
  };

  const CONTRACT = {
    id: 'c-1',
    projectManagementItemId: 'pmi-1',
    status: 'performing',
    projectCode: 'SWHI-TP-2026122501',
    supplierName: '某建设有限公司',
  };
  const node = (over: Record<string, any> = {}) => ({
    id: 'fid-1',
    title: '交付第一批设备',
    type: 'delivery',
    dueDate: dayOffset(1),
    contract: { ...CONTRACT },
    ...over,
  });
  const contentOf = (text: string) =>
    `项目 SWHI-TP-2026122501 的履约节点「交付第一批设备」${text}，请到项目管理-合同步骤「合同履约」确认完成。`;
  const payloads = (notification: any) => notification.sendToUser.mock.calls.map((c: any[]) => c[2]);
  const markerKeys = (prisma: any) => prisma.systemConfig.upsert.mock.calls.map((c: any[]) => c[0].where.key);

  it('定时入口：每日 08:35（读装饰器元数据，不读源码文本）', () => {
    const meta = Reflect.getMetadata('SCHEDULE_CRON_OPTIONS', SchedulerService.prototype.remindContractPerformance);
    expect(meta?.cronTime).toBe('35 8 * * *');
  });

  it('pending + 明天到期 → 只发项目创建人一条 CONTRACT_PERFORMANCE_DUE，发送成功后写 marker contract_perf_remind:<fid>:pre', async () => {
    const { scheduler, prisma, notification } = makeScheduler();
    prisma.contractFulfillment.findMany.mockResolvedValue([node()]);
    await scheduler.remindContractPerformance();

    expect(prisma.contractFulfillment.findMany).toHaveBeenCalledWith({
      where: { status: 'pending', dueDate: { not: null } },
      select: {
        id: true, dueDate: true, title: true, type: true,
        contract: { select: { id: true, projectManagementItemId: true, status: true, projectCode: true, supplierName: true } },
      },
      take: 500,
    });
    expect(prisma.projectManagementItem.findMany).toHaveBeenCalledWith({
      where: { id: { in: ['pmi-1'] }, status: 'ACTIVE' },
      select: { id: true },
    });
    // 收件人=项目创建人（resolveProjectCreatorId 解析），不回退任何角色广播
    expect(prisma.projectManagementItem.findUnique).toHaveBeenCalledWith({
      where: { id: 'pmi-1' },
      select: { createdById: true, createdBy: { select: { isActive: true } } },
    });
    expect(notification.sendToUser).toHaveBeenCalledTimes(1);
    expect(notification.sendToUser).toHaveBeenCalledWith('creator-1', ['in_app'], {
      type: 'CONTRACT_PERFORMANCE_DUE',
      title: '合同履约提醒：交付第一批设备',
      content: contentOf('明天到期'),
      // 深链不带页签参数：节点确认完成的消解钩子按 link 精确匹配，发送与消解两侧须逐字一致
      link: '/projects?projectId=pmi-1',
    });
    expect(notification.sendToRole).not.toHaveBeenCalled();
    expect(notification.sendToCompanyRoles).not.toHaveBeenCalled();
    expect(notification.create).not.toHaveBeenCalled();

    expect(prisma.systemConfig.findUnique).toHaveBeenCalledWith({ where: { key: 'contract_perf_remind:fid-1:pre' } });
    expect(markerKeys(prisma)).toEqual(['contract_perf_remind:fid-1:pre']);
    // marker 在发送之后才写（发送失败不占坑，下一轮重试）
    expect(notification.sendToUser.mock.invocationCallOrder[0])
      .toBeLessThan(prisma.systemConfig.upsert.mock.invocationCallOrder[0]);
  });

  it('标题截节点名前 30 字；正文用全名', async () => {
    const { scheduler, prisma, notification } = makeScheduler();
    const long = '完成全部设备交付并通过到货验收同时提交完整的质量证明文件与检测报告以及竣工资料';
    prisma.contractFulfillment.findMany.mockResolvedValue([node({ title: long })]);
    await scheduler.remindContractPerformance();
    expect(payloads(notification)[0].title).toBe(`合同履约提醒：${long.slice(0, 30)}`);
    expect(payloads(notification)[0].content).toContain(`「${long}」明天到期`);
    expect(markerKeys(prisma)).toEqual(['contract_perf_remind:fid-1:pre']);
  });

  it('同档 marker 已存在 → 跳过：不发送、不再写 marker、不去解析创建人', async () => {
    const { scheduler, prisma, notification } = makeScheduler();
    prisma.contractFulfillment.findMany.mockResolvedValue([node()]);
    prisma.systemConfig.findUnique.mockResolvedValue({ key: 'contract_perf_remind:fid-1:pre', value: '2026-12-25T00:35:00.000Z' });
    await scheduler.remindContractPerformance();
    expect(notification.sendToUser).not.toHaveBeenCalled();
    expect(prisma.systemConfig.upsert).not.toHaveBeenCalled();
    expect(prisma.projectManagementItem.findUnique).not.toHaveBeenCalled();
  });

  it('逾期仍在同一档（第 5 天，档 overdue:1 已发过）→ 不重发；进了下一档才再发一条', async () => {
    const { scheduler, prisma, notification } = makeScheduler();
    prisma.systemConfig.findUnique.mockImplementation(async ({ where }: any) =>
      where.key === 'contract_perf_remind:fid-1:overdue:1' ? { key: where.key, value: 't' } : null);

    prisma.contractFulfillment.findMany.mockResolvedValue([node({ dueDate: dayOffset(-5) })]);
    await scheduler.remindContractPerformance();
    expect(notification.sendToUser).not.toHaveBeenCalled();

    prisma.contractFulfillment.findMany.mockResolvedValue([node({ dueDate: dayOffset(-9) })]);
    await scheduler.remindContractPerformance();
    expect(markerKeys(prisma)).toEqual(['contract_perf_remind:fid-1:overdue:2']);
    expect(payloads(notification)[0].content).toBe(contentOf('已逾期 9 天'));
  });

  // 档位 = 逾期天数按满 7 天进一档（floor(-diff/7)+1）；文案带实际逾期天数；每档只发一次由 marker 保证
  it.each<[string, number, string, string]>([
    ['今天到期', 0, 'due', '今天到期'],
    ['逾期 3 天', -3, 'overdue:1', '已逾期 3 天'],
    ['逾期 7 天', -7, 'overdue:2', '已逾期 7 天'],
    ['逾期 8 天（第 2 个 7 天）', -8, 'overdue:2', '已逾期 8 天'],
    ['逾期 14 天', -14, 'overdue:3', '已逾期 14 天'],
  ])('%s → 档 %s，只发一条', async (_label, offset, tier, text) => {
    const { scheduler, prisma, notification } = makeScheduler();
    prisma.contractFulfillment.findMany.mockResolvedValue([node({ dueDate: dayOffset(offset) })]);
    await scheduler.remindContractPerformance();
    // 今天到期只发 due 一条——昨天那档（pre）错过不补
    expect(markerKeys(prisma)).toEqual([`contract_perf_remind:fid-1:${tier}`]);
    expect(payloads(notification)).toHaveLength(1);
    expect(payloads(notification)[0].content).toBe(contentOf(text));
  });

  it.each<[string, number]>([
    ['后天到期', 2],
    ['三个月后到期', 90],
  ])('%s → 不在提醒档：不查 marker、不发送', async (_label, offset) => {
    const { scheduler, prisma, notification } = makeScheduler();
    prisma.contractFulfillment.findMany.mockResolvedValue([node({ dueDate: dayOffset(offset) })]);
    await scheduler.remindContractPerformance();
    expect(prisma.systemConfig.findUnique).not.toHaveBeenCalled();
    expect(prisma.systemConfig.upsert).not.toHaveBeenCalled();
    expect(notification.sendToUser).not.toHaveBeenCalled();
  });

  it('三种履约期合同状态都提醒（signed / performing / accepted）', async () => {
    const { scheduler, prisma, notification } = makeScheduler();
    prisma.contractFulfillment.findMany.mockResolvedValue([
      node({ id: 'f1', contract: { ...CONTRACT, status: 'signed' } }),
      node({ id: 'f2', contract: { ...CONTRACT, status: 'performing' } }),
      node({ id: 'f3', contract: { ...CONTRACT, status: 'accepted' } }),
    ]);
    await scheduler.remindContractPerformance();
    expect(notification.sendToUser).toHaveBeenCalledTimes(3);
    expect(markerKeys(prisma)).toEqual([
      'contract_perf_remind:f1:pre',
      'contract_perf_remind:f2:pre',
      'contract_perf_remind:f3:pre',
    ]);
  });

  it.each<[string, string]>([
    ['drafting', '草拟'],
    ['internal_review', '内审'],
    ['approved_for_signing', '待签署'],
    ['terminated', '已终止'],
  ])('合同不在履约期（%s）→ 不扫：不对账项目管理项、不发送、不写 marker', async (status) => {
    const { scheduler, prisma, notification } = makeScheduler();
    prisma.contractFulfillment.findMany.mockResolvedValue([node({ contract: { ...CONTRACT, status } })]);
    await scheduler.remindContractPerformance();
    expect(prisma.projectManagementItem.findMany).not.toHaveBeenCalled();
    expect(prisma.projectManagementItem.findUnique).not.toHaveBeenCalled();
    expect(prisma.systemConfig.findUnique).not.toHaveBeenCalled();
    expect(notification.sendToUser).not.toHaveBeenCalled();
    expect(prisma.systemConfig.upsert).not.toHaveBeenCalled();
  });

  it('合同没挂项目管理项 → 不扫（没有可定位的项目，也不发）', async () => {
    const { scheduler, prisma, notification } = makeScheduler();
    prisma.contractFulfillment.findMany.mockResolvedValue([node({ contract: { ...CONTRACT, projectManagementItemId: null } })]);
    await scheduler.remindContractPerformance();
    expect(prisma.projectManagementItem.findMany).not.toHaveBeenCalled();
    expect(notification.sendToUser).not.toHaveBeenCalled();
    expect(prisma.systemConfig.upsert).not.toHaveBeenCalled();
  });

  it('项目管理项非 ACTIVE（已归档/已终止/已回收）→ 不发送不写 marker、不解析创建人', async () => {
    const { scheduler, prisma, notification } = makeScheduler();
    prisma.contractFulfillment.findMany.mockResolvedValue([node()]);
    prisma.projectManagementItem.findMany.mockResolvedValue([]); // 对账结果里没有 pmi-1 = 不在办
    await scheduler.remindContractPerformance();
    expect(prisma.projectManagementItem.findUnique).not.toHaveBeenCalled();
    expect(prisma.systemConfig.findUnique).not.toHaveBeenCalled();
    expect(notification.sendToUser).not.toHaveBeenCalled();
    expect(prisma.systemConfig.upsert).not.toHaveBeenCalled();
  });

  it('同一项目的多个节点只对账一次项目管理项、同节点同档各写各的 marker', async () => {
    const { scheduler, prisma, notification } = makeScheduler();
    prisma.contractFulfillment.findMany.mockResolvedValue([
      node({ id: 'f1', dueDate: dayOffset(0) }),
      node({ id: 'f2', dueDate: dayOffset(-3) }),
      node({ id: 'f3', dueDate: dayOffset(1) }),
    ]);
    await scheduler.remindContractPerformance();
    expect(prisma.projectManagementItem.findMany).toHaveBeenCalledTimes(1);
    expect(markerKeys(prisma)).toEqual([
      'contract_perf_remind:f1:due',
      'contract_perf_remind:f2:overdue:1',
      'contract_perf_remind:f3:pre',
    ]);
    expect(notification.sendToUser).toHaveBeenCalledTimes(3);
  });

  it.each<[string, any]>([
    ['项目管理项已不存在', null],
    ['没有创建人', { createdById: null, createdBy: null }],
    ['创建人已停用', { createdById: 'creator-1', createdBy: { isActive: false } }],
  ])('创建人解析失败（%s）→ 不发送不写 marker', async (_label, host) => {
    const { scheduler, prisma, notification } = makeScheduler();
    prisma.contractFulfillment.findMany.mockResolvedValue([node()]);
    prisma.projectManagementItem.findUnique.mockResolvedValue(host);
    await scheduler.remindContractPerformance();
    expect(prisma.systemConfig.findUnique).toHaveBeenCalledWith({ where: { key: 'contract_perf_remind:fid-1:pre' } });
    expect(notification.sendToUser).not.toHaveBeenCalled();
    expect(prisma.systemConfig.upsert).not.toHaveBeenCalled();
  });

  it('发送失败 → 不写 marker（下一轮重试）、打一条告警、不中断其余节点', async () => {
    const { scheduler, prisma, notification, warn } = makeScheduler();
    prisma.contractFulfillment.findMany.mockResolvedValue([node({ id: 'f-bad' }), node({ id: 'f-ok' })]);
    notification.sendToUser.mockRejectedValueOnce(new Error('db down'));
    await expect(scheduler.remindContractPerformance()).resolves.toBeUndefined();
    expect(notification.sendToUser).toHaveBeenCalledTimes(2);
    expect(markerKeys(prisma)).toEqual(['contract_perf_remind:f-ok:pre']);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('f-bad');
  });

  it('marker 写入失败也不中断其余节点（已发的那条下一轮可能重发，与定标落标通知同一取舍）', async () => {
    const { scheduler, prisma, notification } = makeScheduler();
    prisma.contractFulfillment.findMany.mockResolvedValue([node({ id: 'f1' }), node({ id: 'f2' })]);
    prisma.systemConfig.upsert.mockRejectedValueOnce(new Error('db down'));
    await expect(scheduler.remindContractPerformance()).resolves.toBeUndefined();
    expect(notification.sendToUser).toHaveBeenCalledTimes(2);
    expect(prisma.systemConfig.upsert).toHaveBeenCalledTimes(2);
  });

  it('没有待办节点 → 零查询零发送', async () => {
    const { scheduler, prisma, notification } = makeScheduler();
    await scheduler.remindContractPerformance();
    expect(prisma.projectManagementItem.findMany).not.toHaveBeenCalled();
    expect(prisma.systemConfig.findUnique).not.toHaveBeenCalled();
    expect(notification.sendToUser).not.toHaveBeenCalled();
  });
});

describe('contractPerformanceTier — 本地日历日差分档', () => {
  /** 本地 2026-12-25 08:35（按本地分量构造，与宿主时区无关） */
  const now = new Date(2026, 11, 25, 8, 35);
  const at = (y: number, m: number, d: number, h = 12) => new Date(y, m - 1, d, h);

  it('到期前 1 天 → pre「明天到期」；到期当日 → due「今天到期」（当日 00:05 也算当天）', () => {
    expect(contractPerformanceTier(at(2026, 12, 26), now)).toEqual({ tier: 'pre', text: '明天到期' });
    expect(contractPerformanceTier(at(2026, 12, 25, 0), now)).toEqual({ tier: 'due', text: '今天到期' });
    expect(contractPerformanceTier(at(2026, 12, 25, 23), now)).toEqual({ tier: 'due', text: '今天到期' });
  });

  it('逾期按满 7 天进档：1–6 天 → overdue:1，7–13 → overdue:2，14–20 → overdue:3；文案带实际逾期天数', () => {
    expect(contractPerformanceTier(at(2026, 12, 24), now)).toEqual({ tier: 'overdue:1', text: '已逾期 1 天' });
    expect(contractPerformanceTier(at(2026, 12, 19), now)).toEqual({ tier: 'overdue:1', text: '已逾期 6 天' });
    expect(contractPerformanceTier(at(2026, 12, 18), now)).toEqual({ tier: 'overdue:2', text: '已逾期 7 天' });
    expect(contractPerformanceTier(at(2026, 12, 12), now)).toEqual({ tier: 'overdue:2', text: '已逾期 13 天' });
    expect(contractPerformanceTier(at(2026, 12, 11), now)).toEqual({ tier: 'overdue:3', text: '已逾期 14 天' });
  });

  it('后天及更远 → null（不提醒）', () => {
    expect(contractPerformanceTier(at(2026, 12, 27), now)).toBeNull();
    expect(contractPerformanceTier(at(2027, 3, 25), now)).toBeNull();
  });

  it('跨月 / 跨年按日历日算', () => {
    const dec31 = new Date(2026, 11, 31, 8, 35);
    expect(contractPerformanceTier(new Date(2027, 0, 1, 12), dec31)).toEqual({ tier: 'pre', text: '明天到期' });
    expect(contractPerformanceTier(new Date(2027, 0, 1, 12), new Date(2027, 0, 2, 8, 35))).toEqual({ tier: 'overdue:1', text: '已逾期 1 天' });
  });

  it('到期日按 UTC 午夜落库（batchFulfillments 的 new Date("YYYY-MM-DD")）也按本地日历日判档', () => {
    // 前提与完成闸同尺：宿主为北京时间或 UTC 时，UTC 午夜的本地日历日就是那个 YYYY-MM-DD（CI 跑 UTC、开发机跑北京时间）
    const t = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    const ymd = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
    expect(contractPerformanceTier(new Date(ymd), now)).toEqual({ tier: 'pre', text: '明天到期' });
  });
});

describe('注册表条目 CONTRACT_PERFORMANCE_DUE', () => {
  it('按 spec 登记：合同域、进待办、受众项目创建人、只走站内、图标与色调', () => {
    const spec = NOTIFICATION_REGISTRY_MAP.CONTRACT_PERFORMANCE_DUE;
    expect(spec).toMatchObject({
      label: '合同履约到期提醒',
      domain: 'contract',
      actionable: true,
      audiences: [{ kind: 'PROJECT_CREATOR' }],
      channels: ['in_app'],
      icon: 'CalendarClock',
      tone: 'orange',
    });
    expect(spec!.link?.({})).toBe('/projects');
    // 门户按图标名取图：名字得是 Lucide 的导出名写法
    expect(spec!.icon).toMatch(/^[A-Z][A-Za-z0-9]+$/);
    // 合同域不进开评标管理端（:3007 可见类型按 domain 派生）
    expect(BID_PORTAL_NOTIFICATION_TYPES).not.toContain('CONTRACT_PERFORMANCE_DUE');
  });
});
