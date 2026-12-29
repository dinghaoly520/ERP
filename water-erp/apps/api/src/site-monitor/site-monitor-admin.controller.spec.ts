import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { SiteMonitorAdminController } from './site-monitor-admin.controller';
import { SiteMonitorService } from './site-monitor.service';
import { MonitorTokenService } from './monitor-token.service';
import { ROLES_KEY } from '../common/decorators/roles.decorator';

describe('SiteMonitorAdminController', () => {
  const svc = { getSnapshot: jest.fn(), getViewState: jest.fn(), listCamerasForView: jest.fn() };
  const tok = { issue: jest.fn(), revoke: jest.fn() };
  const prisma = {
    monitorCamera: { findUnique: jest.fn(), findMany: jest.fn(), create: jest.fn(), update: jest.fn(), delete: jest.fn() },
    monitorAccessToken: { findMany: jest.fn() },
    monitorAccessLog: { findMany: jest.fn() },
    bidProject: { findMany: jest.fn() },
    // 经办人显示名按 sub 查库解析（JWT 载荷无 displayName）——默认命中张经办
    user: { findUnique: jest.fn().mockResolvedValue({ displayName: '张经办', username: 'Swhi-CGZX-05' }) },
  };
  let ctrl: SiteMonitorAdminController;

  beforeAll(async () => {
    const ref = await Test.createTestingModule({ controllers: [SiteMonitorAdminController] })
      .useMocker((token) => (token === SiteMonitorService ? svc : token === MonitorTokenService ? tok : prisma))
      .compile();
    ctrl = ref.get(SiteMonitorAdminController);
  });

  it('类级 @Roles 收口 staff/leader/admin（防漂移）', () => {
    const meta = Reflect.getMetadata(ROLES_KEY, SiteMonitorAdminController);
    expect([...meta].sort()).toEqual(['admin', 'leader', 'staff']);
  });

  it('新增摄像机：密码 sealPii 落库、响应不含密码字段', async () => {
    prisma.monitorCamera.create.mockImplementationOnce(({ data }: any) => ({ id: 'c1', ...data }));
    const row = await ctrl.create({ name: '开标室', host: '10.20.194.43', username: 'admin', password: 'P@ssw0rd' } as any);
    const stored = prisma.monitorCamera.create.mock.calls[0][0].data;
    expect(stored.passwordEnc).not.toBe('P@ssw0rd');
    expect(stored.passwordEnc.length).toBeGreaterThan(10);
    expect((row as any).passwordEnc).toBeUndefined();
    expect((row as any).password).toBeUndefined();
  });

  it('修改摄像机：密码全 * 视为未修改（不动 passwordEnc）；新密码重新密封', async () => {
    prisma.monitorCamera.update.mockImplementation(({ data }: any) => ({ id: 'c1', name: 'n', ...data }));
    await ctrl.update('c1', { name: '评标室', password: '********' } as any);
    expect(prisma.monitorCamera.update.mock.calls[0][0].data.passwordEnc).toBeUndefined();
    await ctrl.update('c1', { name: '评标室', password: 'NewPass1' } as any);
    expect(prisma.monitorCamera.update.mock.calls[1][0].data.passwordEnc).not.toBeUndefined();
  });

  it('连通性测试：走 sub 快照、不走阶段闸、成功回一帧元数据', async () => {
    svc.getSnapshot.mockResolvedValueOnce({ buffer: Buffer.alloc(10), contentType: 'image/jpeg' });
    const r = await ctrl.testCamera('c1');
    expect(r).toEqual({ ok: true, contentType: 'image/jpeg', sizeBytes: 10 });
    expect(svc.getSnapshot).toHaveBeenCalledWith('c1', 'sub');
  });

  it('签发令牌：透传经办身份并回一次性路径', async () => {
    tok.issue.mockResolvedValueOnce({ id: 't1', token: 'abc', path: '/bid/supervision?t=abc', expiresAt: '2030-01-01T00:00:00.000Z' });
    const r = await ctrl.issueToken({ projectId: 'p1', note: '督导', ttlHours: 4 } as any, { user: { sub: 'u1', displayName: '张经办' }, headers: {}, ip: '1.1.1.1' } as any);
    expect(tok.issue).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'p1', actorId: 'u1', actorName: '张经办' }));
    expect(r.path).toContain('/bid/supervision?t=');
  });

  it('签发令牌：经办人显示名按 sub 查库解析（JWT 载荷无 displayName，不读载荷里的姓名）', async () => {
    tok.issue.mockResolvedValueOnce({ id: 't2', token: 'abc', path: '/bid/supervision?t=abc', expiresAt: '2030-01-01T00:00:00.000Z' });
    // 生产形态：auth.guard 把 JWT 载荷原样放到 req.user，只有 sub/username/role
    await ctrl.issueToken({ projectId: 'p1', note: '督导' } as any, { user: { sub: 'u1', username: 'Swhi-CGZX-05' }, headers: {}, ip: '1.1.1.1' } as any);
    expect(prisma.user.findUnique).toHaveBeenCalledWith({ where: { id: 'u1' }, select: { displayName: true, username: true } });
    expect(tok.issue).toHaveBeenCalledWith(expect.objectContaining({ actorId: 'u1', actorName: '张经办' }));
  });

  it('签发令牌：查不到账号时经办人显示名为空；显示名为空回落账号；无 sub 不查库', async () => {
    const issued = { id: 't3', token: 'abc', path: '/bid/supervision?t=abc', expiresAt: '2030-01-01T00:00:00.000Z' };
    tok.issue.mockResolvedValueOnce(issued).mockResolvedValueOnce(issued).mockResolvedValueOnce(issued);
    const req = { user: { sub: 'u1', username: 'Swhi-CGZX-05' }, headers: {}, ip: '1.1.1.1' } as any;
    prisma.user.findUnique.mockResolvedValueOnce(null);
    await ctrl.issueToken({ projectId: 'p1', note: '督导' } as any, req);
    expect(tok.issue).toHaveBeenLastCalledWith(expect.objectContaining({ actorId: 'u1', actorName: '' }));

    prisma.user.findUnique.mockResolvedValueOnce({ displayName: '', username: 'Swhi-CGZX-05' });
    await ctrl.issueToken({ projectId: 'p1', note: '督导' } as any, req);
    expect(tok.issue).toHaveBeenLastCalledWith(expect.objectContaining({ actorName: 'Swhi-CGZX-05' }));

    const lookups = prisma.user.findUnique.mock.calls.length;
    await ctrl.issueToken({ projectId: 'p1', note: '督导' } as any, { user: {}, headers: {}, ip: '1.1.1.1' } as any);
    expect(prisma.user.findUnique.mock.calls.length).toBe(lookups);
    expect(tok.issue).toHaveBeenLastCalledWith(expect.objectContaining({ actorId: '', actorName: '' }));
  });
});
