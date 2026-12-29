import { BadRequestException, NotFoundException } from '@nestjs/common';
import { MonitorTokenService, hashToken } from './monitor-token.service';

function makePrisma() {
  return {
    bidProject: { findUnique: jest.fn().mockResolvedValue({ id: 'p1' }) },
    monitorAccessToken: { create: jest.fn(), findUnique: jest.fn(), update: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }), findMany: jest.fn() },
    monitorAccessLog: { create: jest.fn(), findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn() },
    auditLog: { create: jest.fn() },
  };
}
const ACTOR = { actorId: 'u1', actorName: '张经办', ip: '1.2.3.4', ua: 'jest' };

describe('MonitorTokenService', () => {
  it('签发：随机令牌只回一次、库存哈希；有效期默认 4h、越界 400；留 issue 留痕+审计', async () => {
    const prisma = makePrisma();
    prisma.monitorAccessToken.create.mockImplementation(({ data }: any) => ({ id: 't1', ...data }));
    const svc = new MonitorTokenService(prisma as any);
    const r = await svc.issue({ projectId: 'p1', note: '集团督导·王监督', ...ACTOR });
    expect(r.path).toBe(`/bid/supervision?t=${r.token}`);
    expect(prisma.monitorAccessToken.create.mock.calls[0][0].data.tokenHash).toBe(hashToken(r.token));
    expect(prisma.monitorAccessToken.create.mock.calls[0][0].data.expiresAt.getTime()).toBeGreaterThan(Date.now() + 3.9 * 3600_000);
    expect(prisma.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ action: 'SITE_MONITOR_TOKEN_ISSUE', userId: 'u1' }),
    }));
    await expect(svc.issue({ projectId: 'p1', note: 'x', ttlHours: 73, ...ACTOR })).rejects.toThrow(BadRequestException);
    await expect(svc.issue({ projectId: 'p1', note: 'x', ttlHours: 0, ...ACTOR })).rejects.toThrow(BadRequestException);
    (prisma.bidProject.findUnique as jest.Mock).mockResolvedValueOnce(null);
    await expect(svc.issue({ projectId: 'nope', note: 'x', ...ACTOR })).rejects.toThrow(NotFoundException);
  });

  it('校验：未命中/过期/吊销一律 null（防探测统一失效）', async () => {
    const prisma = makePrisma();
    const svc = new MonitorTokenService(prisma as any);
    expect(await svc.validate(undefined)).toBeNull();
    (prisma.monitorAccessToken.findUnique as jest.Mock)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 't1', revokedAt: new Date(), expiresAt: new Date(Date.now() + 3600_000), projectId: 'p1' })
      .mockResolvedValueOnce({ id: 't1', revokedAt: null, expiresAt: new Date(Date.now() - 1000), projectId: 'p1' })
      .mockResolvedValueOnce({ id: 't1', revokedAt: null, expiresAt: new Date(Date.now() + 3600_000), projectId: 'p1' });
    expect(await svc.validate('x')).toBeNull();
    expect(await svc.validate('x')).toBeNull();
    expect(await svc.validate('x')).toBeNull();
    expect((await svc.validate('x'))!.id).toBe('t1');
  });

  it('吊销：写 revokedAt+留痕+审计；重复吊销幂等不报错', async () => {
    const prisma = makePrisma();
    prisma.monitorAccessToken.findUnique.mockResolvedValue({ id: 't1', projectId: 'p1', revokedAt: null });
    const svc = new MonitorTokenService(prisma as any);
    await svc.revoke('t1', 'u1', '1.2.3.4', null);
    expect(prisma.auditLog.create).toHaveBeenCalled();
    prisma.monitorAccessToken.updateMany.mockResolvedValue({ count: 0 }); // 第二次：已吊销
    await expect(svc.revoke('t1', 'u1', '1.2.3.4', null)).resolves.toBeUndefined();
    prisma.monitorAccessToken.findUnique.mockResolvedValueOnce(null);
    await expect(svc.revoke('nope', 'u1', '1.2.3.4', null)).rejects.toThrow(NotFoundException);
  });

  it('观看留痕：60 秒内同令牌同摄像机只写一条', async () => {
    const prisma = makePrisma();
    const svc = new MonitorTokenService(prisma as any);
    await svc.logView('t1', 'c1', '1.2.3.4', 'ua');
    expect(prisma.monitorAccessLog.create).toHaveBeenCalledTimes(1);
    prisma.monitorAccessLog.findFirst.mockResolvedValue({ id: 'recent' }); // 命中近 60s
    await svc.logView('t1', 'c1', '1.2.3.4', 'ua');
    expect(prisma.monitorAccessLog.create).toHaveBeenCalledTimes(1);
    expect(prisma.monitorAccessToken.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 't1' }, data: expect.objectContaining({ viewCount: { increment: 1 } }),
    }));
  });
});
