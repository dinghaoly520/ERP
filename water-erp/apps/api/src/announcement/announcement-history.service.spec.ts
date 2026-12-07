import { AnnouncementHistoryService } from './announcement-history.service';

/** 操作人姓名口径（2026-11-09）：写端落 displayName 快照、读端按 operatorId 联查治愈存量账号名行 */
describe('AnnouncementHistoryService 操作人姓名', () => {
  function makeService(users: any[]) {
    const prisma: any = {
      user: { findMany: jest.fn().mockResolvedValue(users) },
      announcementHistory: {
        create: jest.fn().mockResolvedValue({}),
        findMany: jest.fn(),
        count: jest.fn().mockResolvedValue(0),
      },
    };
    return { service: new AnnouncementHistoryService(prisma), prisma };
  }

  const users = [
    { id: 'u1', displayName: '彭强', username: 'Swhi-CGZX-05' },
    { id: 'u2', displayName: '', username: 'Swhi-CGZX-02' }, // 无姓名账号 → 回退 username
  ];

  it('write：operatorId 可解析时落姓名快照（displayName 优先）', async () => {
    const { service, prisma } = makeService(users);
    await service.write({ announcementId: 'a1', action: 'CREATE', title: 't', operatorId: 'u1', operatorName: 'Swhi-CGZX-05' });
    expect(prisma.announcementHistory.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ operatorId: 'u1', operatorName: '彭强' }),
    }));
  });

  it('write：displayName 空串回退 username', async () => {
    const { service } = makeService(users);
    const name = await service.resolvedName('u2', 'Swhi-CGZX-02');
    expect(name).toBe('Swhi-CGZX-02');
  });

  it('write：无 operatorId 时保留调用方快照（匿名/系统路径）', async () => {
    const { service, prisma } = makeService(users);
    await service.write({ announcementId: 'a1', action: 'CREATE', title: 't', operatorName: '系统' });
    expect(prisma.announcementHistory.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ operatorName: '系统' }),
    }));
  });

  it('timeline：存量账号名行按 operatorId 联查治愈为姓名', async () => {
    const { service, prisma } = makeService(users);
    prisma.announcementHistory.findMany.mockResolvedValue([
      { id: 'h1', operatorId: 'u1', operatorName: 'Swhi-CGZX-05' },
      { id: 'h2', operatorId: null, operatorName: 'system' },
      { id: 'h3', operatorId: 'uGone', operatorName: '已删用户快照' },
    ]);
    const rows = await service.timeline('a1');
    expect(rows.map((r) => r.operatorName)).toEqual(['彭强', 'system', '已删用户快照']);
  });

  it('listAll：同口径治愈', async () => {
    const { service, prisma } = makeService(users);
    prisma.announcementHistory.findMany.mockResolvedValue([{ id: 'h1', operatorId: 'u1', operatorName: 'Swhi-CGZX-05' }]);
    const r = await service.listAll({});
    expect(r.items[0].operatorName).toBe('彭强');
  });

  // 公司隔离（2026-12-07）：管理页「公告操作历史」按登录人公司过滤——where 注入 + 统计同 where
  describe('公司隔离', () => {
    it('listAll：companyWhere 注入 companyId 过滤（findMany 与 count 同 where）', async () => {
      const { service, prisma } = makeService(users);
      prisma.announcementHistory.findMany.mockResolvedValue([]);
      await service.listAll({ action: 'PUBLISH' }, { companyId: { in: ['co-a'] } });
      const expected = expect.objectContaining({ companyId: { in: ['co-a'] }, action: 'PUBLISH' });
      expect(prisma.announcementHistory.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expected }));
      expect(prisma.announcementHistory.count).toHaveBeenCalledWith(expect.objectContaining({ where: expected }));
    });

    it('listAll：无过滤片段（admin 全量）时不注入 companyId 条件', async () => {
      const { service, prisma } = makeService(users);
      prisma.announcementHistory.findMany.mockResolvedValue([]);
      await service.listAll({}, {});
      const where = prisma.announcementHistory.findMany.mock.calls[0][0].where;
      expect(where.companyId).toBeUndefined();
    });

    it('write：companyId 落快照（删除路径传公告行删除前的值）', async () => {
      const { service, prisma } = makeService(users);
      await service.write({ announcementId: 'a1', action: 'DELETE', title: 't', companyId: 'co-a' });
      expect(prisma.announcementHistory.create).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ companyId: 'co-a' }),
      }));
    });

    it('write：未传 companyId 时落 null（与未归属公告一致——仅 admin 视野可见）', async () => {
      const { service, prisma } = makeService(users);
      await service.write({ announcementId: 'a1', action: 'CREATE', title: 't' });
      expect(prisma.announcementHistory.create).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ companyId: null }),
      }));
    });
  });
});
