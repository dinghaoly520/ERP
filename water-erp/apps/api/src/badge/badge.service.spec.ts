import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '../prisma/prisma.service';
import { BadgeService } from './badge.service';
import {
  BADGE_DEFINITIONS,
  APPROVAL_AUDIT_ACTIONS,
  resolveLevel,
} from './badge.definitions';

/** 工作印记数据联动口径（2026-11-30 修复）：审批动作集/发布可见集/回收站排除/读取即重算。
 *  口径与写入口的对应关系靠断言 where 谓词锁定——谓词漂移（如公告状态集缩回 PUBLISHED、
 *  审批动作漏掉初审）在此处先红。 */
describe('BadgeService — 工作印记数据联动（2026-11-30）', () => {
  let service: BadgeService;
  let prisma: any;

  beforeEach(async () => {
    prisma = {
      user: { findUnique: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
      badgeDefinition: { upsert: jest.fn() },
      userBadge: {
        findUnique: jest.fn().mockResolvedValue(null),
        upsert: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        deleteMany: jest.fn(),
      },
      auditLog: { count: jest.fn().mockResolvedValue(0) },
      announcement: { count: jest.fn().mockResolvedValue(0) },
      projectManagementItem: { count: jest.fn().mockResolvedValue(0) },
      supplierEvaluation: { count: jest.fn().mockResolvedValue(0) },
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [BadgeService, { provide: PrismaService, useValue: prisma }],
    }).compile();
    service = module.get(BadgeService);
  });

  const compute = (code: string) =>
    (service as any).computeValue(code, 'u1', new Date('2026-07-07T10:22:55Z'));

  test('审批能手计入终审/初审/复审三类审计动作（staff/leader 的审批不再恒 0）', async () => {
    prisma.auditLog.count.mockResolvedValue(3);
    await expect(compute('approval_master')).resolves.toBe(3);
    expect(prisma.auditLog.count).toHaveBeenCalledWith({
      where: { userId: 'u1', action: { in: [...APPROVAL_AUDIT_ACTIONS] } },
    });
    expect([...APPROVAL_AUDIT_ACTIONS]).toEqual(
      expect.arrayContaining([
        'SUPPLIER_APPROVED',
        'SUPPLIER_REVIEW_PASSED_STAFF',
        'SUPPLIER_REVIEW_PASSED_LEADER',
      ]),
    );
    // 从未被任何写入点使用的旧动作名（无 D 尾）不得混入
    expect(APPROVAL_AUDIT_ACTIONS).not.toContain('SUPPLIER_APPROVE' as any);
  });

  test('发布达人=已发布可见集（PUBLISHED/ARCHIVED/OFFLINE），回收站 HIDDEN 不计', async () => {
    await compute('publish_master');
    expect(prisma.announcement.count).toHaveBeenCalledWith({
      where: { authorId: 'u1', status: { in: ['PUBLISHED', 'ARCHIVED', 'OFFLINE'] } },
    });
  });

  test('项目操盘排除回收站件（recycledAt 非空不计）', async () => {
    await compute('project_master');
    expect(prisma.projectManagementItem.count).toHaveBeenCalledWith({
      where: { createdById: 'u1', recycledAt: null },
    });
  });

  test('读取即重算：getUserBadges 先按真库刷新 UserBadge 再返回（当天动作即时上屏）', async () => {
    prisma.user.findUnique.mockResolvedValue({ id: 'u1', createdAt: new Date('2026-07-07T10:22:55Z') });
    const def = BADGE_DEFINITIONS.find(d => d.code === 'approval_master')!;
    prisma.userBadge.findMany.mockResolvedValue([
      { badgeCode: 'approval_master', currentValue: 2, currentLevel: null, awardedLevels: {}, badge: def },
    ]);
    const res = await service.getUserBadges('u1');
    // 重算确实发生：五个印记各落一次 upsert，审批口径真查了审计动作集
    expect(prisma.userBadge.upsert).toHaveBeenCalledTimes(BADGE_DEFINITIONS.length);
    expect(prisma.auditLog.count).toHaveBeenCalled();
    expect(res.find(b => b.code === 'approval_master')?.currentValue).toBe(2);
  });

  test('getUserBadges：用户不存在返回空数组不抛错', async () => {
    prisma.user.findUnique.mockResolvedValue(null);
    await expect(service.getUserBadges('ghost')).resolves.toEqual([]);
    expect(prisma.userBadge.upsert).not.toHaveBeenCalled();
  });

  test('ensureDefinitions 读路径传播定义变更（update 分支带全字段，存量行不卡旧文案）', async () => {
    prisma.user.findUnique.mockResolvedValue({ id: 'u1', createdAt: new Date() });
    await service.getUserBadges('u1');
    const calls = prisma.badgeDefinition.upsert.mock.calls as any[];
    expect(calls.length).toBe(BADGE_DEFINITIONS.length);
    for (const [args] of calls) {
      expect(args.update).toMatchObject({
        name: expect.any(String),
        description: expect.any(String),
        levelThresholds: expect.any(Object),
      });
    }
  });

  test('resolveLevel：按阈值取最高已解锁等级（含边界值）', () => {
    const t = BADGE_DEFINITIONS.find(d => d.code === 'tenure')!.levelThresholds as Record<string, number>;
    expect(resolveLevel(99, t)).toBeNull();
    expect(resolveLevel(100, t)).toBe('bronze');
    expect(resolveLevel(365, t)).toBe('silver');
    expect(resolveLevel(2000, t)).toBe('platinum');
  });
});
