import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { NotFoundException } from '@nestjs/common';
import { SiteMonitorAdminController } from './site-monitor-admin.controller';
import { SiteMonitorService } from './site-monitor.service';
import { MonitorTokenService } from './monitor-token.service';
import { MediamtxService } from './mediamtx.service';
import { CompanyScopeService } from '../company/company-scope';
import { ROLES_KEY } from '../common/decorators/roles.decorator';

describe('SiteMonitorAdminController', () => {
  // 地点闸（§11.3）两方法给「放行」缺省：本 spec 无 resetAllMocks，缺省值持久——既有签发/选择器用例不必逐个补桩，地点用例按次覆盖
  const svc = {
    getSnapshot: jest.fn(), getViewState: jest.fn(), listCamerasForView: jest.fn(),
    isProjectAtMonitoredLocation: jest.fn().mockResolvedValue(true),
    monitorableForProjects: jest.fn().mockResolvedValue(new Map<string, boolean>()),
  };
  const tok = { issue: jest.fn(), revoke: jest.fn() };
  // 桥替身：吊销尾部 fire-and-forget 调 deleteByToken——缺省须回 Promise（undefined.catch 会当场抛）
  const mtx = { deleteByToken: jest.fn().mockResolvedValue(undefined) };
  // 公司隔离引擎替身：filter 与真实实现同形（all → {}；限定集 → { companyId: { in } }）；默认=甲公司经办
  const scope = {
    resolveScope: jest.fn().mockResolvedValue({ all: false, companyIds: ['coA'] }),
    filter: jest.fn((s: { all: boolean; companyIds: string[] }) => (s.all ? {} : { companyId: { in: s.companyIds } })),
  };
  const prisma = {
    monitorCamera: { findUnique: jest.fn(), findMany: jest.fn(), create: jest.fn(), update: jest.fn(), delete: jest.fn() },
    monitorAccessToken: { findMany: jest.fn(), findUnique: jest.fn() },
    monitorAccessLog: { findMany: jest.fn() },
    bidProject: { findMany: jest.fn(), findUnique: jest.fn().mockResolvedValue({ companyId: 'coA' }) },
    // 经办人显示名按 sub 查库解析（JWT 载荷无 displayName）——默认命中张经办
    user: { findUnique: jest.fn().mockResolvedValue({ displayName: '张经办', username: 'Swhi-CGZX-05' }) },
  };
  let ctrl: SiteMonitorAdminController;

  beforeAll(async () => {
    const ref = await Test.createTestingModule({ controllers: [SiteMonitorAdminController] })
      .useMocker((token) => (token === SiteMonitorService ? svc : token === MonitorTokenService ? tok : token === MediamtxService ? mtx : token === CompanyScopeService ? scope : prisma))
      .compile();
    ctrl = ref.get(SiteMonitorAdminController);
  });

  it('类级 @Roles 收口 staff/leader/admin（防漂移）', () => {
    const meta = Reflect.getMetadata(ROLES_KEY, SiteMonitorAdminController);
    expect([...meta].sort()).toEqual(['admin', 'leader', 'staff']);
  });

  it('新增摄像机：密码 sealPii 落库、响应不含密码字段', async () => {
    prisma.monitorCamera.create.mockImplementationOnce(({ data }: any) => ({ id: 'c1', ...data }));
    const row = await ctrl.create({ name: '开标室', host: '10.20.194.43', username: 'admin', password: 'spec-camera-password' } as any);
    const stored = prisma.monitorCamera.create.mock.calls[0][0].data;
    expect(stored.passwordEnc).not.toBe('spec-camera-password');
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

  // ── 公司隔离（用户裁定 2026-12-29）：签发面按登录人公司，admin 全量；摄像机为平台级资源不隔离 ──
  const STAFF_A = { user: { sub: 'u1', username: 'Swhi-CGZX-05', role: 'staff' }, headers: {}, ip: '1.1.1.1' };
  const ADMIN = { user: { sub: 'root', username: 'Swhi-CGZX-admin', role: 'admin' }, headers: {}, ip: '1.1.1.1' };
  const ISSUED = { id: 't1', token: 'abc', path: '/bid/supervision?t=abc', expiresAt: '2030-01-01T00:00:00.000Z' };
  const ISSUE_FORBIDDEN = { status: 403, response: { code: 'COMPANY_SCOPE_FORBIDDEN', error: '该项目不属于本公司，不能签发监督链接' } };
  const lastCall = (fn: jest.Mock) => fn.mock.calls[fn.mock.calls.length - 1][0];

  it('项目选择器：非 admin 注入本公司过滤、看不到他公司项目；admin 不过滤', async () => {
    const all = [
      { id: 'pA', projectCode: 'A-1', name: '项目甲', stage: 'OPENING', companyId: 'coA' },
      { id: 'pB', projectCode: 'B-1', name: '项目乙', stage: 'OPENING', companyId: 'coB' },
    ];
    prisma.bidProject.findMany.mockImplementation(({ where }: any) => all.filter(p => !where.companyId || where.companyId.in.includes(p.companyId)));
    const rowsA = await ctrl.projects(undefined, STAFF_A as any);
    expect(rowsA.map(r => r.id)).toEqual(['pA']);
    expect(lastCall(prisma.bidProject.findMany).where).toEqual(expect.objectContaining({ companyId: { in: ['coA'] } }));
    scope.resolveScope.mockResolvedValueOnce({ all: true });
    const rowsAll = await ctrl.projects(undefined, ADMIN as any);
    expect(rowsAll.map(r => r.id)).toEqual(['pA', 'pB']);
    expect(lastCall(prisma.bidProject.findMany).where.companyId).toBeUndefined();
  });

  it('项目选择器关键词：编号/名称包含匹配且不区分大小写；先去首尾空白，全是空白视作没带关键词', async () => {
    prisma.bidProject.findMany.mockResolvedValue([]);
    await ctrl.projects(' swhi-tp ', STAFF_A as any);
    expect(lastCall(prisma.bidProject.findMany).where.OR).toEqual([
      { projectCode: { contains: 'swhi-tp', mode: 'insensitive' } },
      { name: { contains: 'swhi-tp', mode: 'insensitive' } },
    ]);
    await ctrl.projects('   ', STAFF_A as any);
    expect(lastCall(prisma.bidProject.findMany).where.OR).toBeUndefined();
  });

  it('项目选择器地点闸（§11.3）：行带 monitorable（服务端批量判定、按 id 映射）；select 带 companyId/projectManagementItemId；判定表缺项按 false', async () => {
    const rows = [
      { id: 'a', projectCode: 'A-1', name: '项目甲', stage: 'OPENING', companyId: 'coA', projectManagementItemId: null },
      { id: 'b', projectCode: 'B-1', name: '项目乙', stage: 'OPENING', companyId: null, projectManagementItemId: 'pm-b' },
    ];
    prisma.bidProject.findMany.mockResolvedValueOnce(rows);
    svc.monitorableForProjects.mockResolvedValueOnce(new Map([['a', true], ['b', false]]));
    const out = await ctrl.projects(undefined, STAFF_A as any);
    expect(lastCall(prisma.bidProject.findMany).select).toEqual(expect.objectContaining({ companyId: true, projectManagementItemId: true }));
    expect(svc.monitorableForProjects).toHaveBeenCalledWith(rows);
    expect(out.map(r => r.id)).toEqual(['a', 'b']);
    expect(out.map(r => r.monitorable)).toEqual([true, false]);
    // 出口白名单：判定用的两列不随行外发，响应 = 原四列 + monitorable
    expect(Object.keys(out[0]).sort()).toEqual(['id', 'monitorable', 'name', 'projectCode', 'stage']);
    // 判定表缺项（服务端没给这一行）→ 按不可监控兜底，不显 undefined
    prisma.bidProject.findMany.mockResolvedValueOnce(rows);
    svc.monitorableForProjects.mockResolvedValueOnce(new Map([['a', true]]));
    expect((await ctrl.projects(undefined, STAFF_A as any)).map(r => r.monitorable)).toEqual([true, false]);
    // 空结果也照常走批量判定（服务端空输入短路），不抛
    prisma.bidProject.findMany.mockResolvedValueOnce([]);
    svc.monitorableForProjects.mockResolvedValueOnce(new Map());
    expect(await ctrl.projects(undefined, STAFF_A as any)).toEqual([]);
    expect(lastCall(svc.monitorableForProjects)).toEqual([]);
  });

  it('签发：他公司项目 403 COMPANY_SCOPE_FORBIDDEN 且不调 issue；存量无归属项目回退操作人公司；admin 放行', async () => {
    tok.issue.mockResolvedValue(ISSUED);
    const before = tok.issue.mock.calls.length;
    prisma.bidProject.findUnique.mockResolvedValueOnce({ companyId: 'coB' });
    await expect(ctrl.issueToken({ projectId: 'pB', note: '督导' } as any, STAFF_A as any)).rejects.toMatchObject(ISSUE_FORBIDDEN);
    expect(tok.issue.mock.calls.length).toBe(before);

    prisma.bidProject.findUnique.mockResolvedValueOnce({ companyId: null }); // 存量无归属 → 视同操作人公司 coA
    await ctrl.issueToken({ projectId: 'pLegacy', note: '督导' } as any, STAFF_A as any);
    expect(tok.issue.mock.calls.length).toBe(before + 1);

    prisma.bidProject.findUnique.mockResolvedValueOnce({ companyId: 'coB' });
    scope.resolveScope.mockResolvedValueOnce({ all: true });
    await ctrl.issueToken({ projectId: 'pB', note: '督导' } as any, ADMIN as any);
    expect(tok.issue.mock.calls.length).toBe(before + 2);
  });

  it('签发地点闸（§11.3）：项目不在监控场所 → 403 中文且不调 issue；排在公司隔离之后（他公司项目先回隔离 403、不查地点）；在监控场所照常签发', async () => {
    tok.issue.mockResolvedValue(ISSUED);
    const before = tok.issue.mock.calls.length;
    // 本公司项目（隔离通过）但地点不符 → 403 地点文案（纯消息，不带隔离码）；两次调用各钉一次 false（缺省是 true）
    prisma.bidProject.findUnique.mockResolvedValue({ companyId: 'coA' });
    svc.isProjectAtMonitoredLocation.mockResolvedValueOnce(false).mockResolvedValueOnce(false);
    await expect(ctrl.issueToken({ projectId: 'p1', note: '督导', ttlHours: 1 } as any, STAFF_A as any))
      .rejects.toThrow('该项目开标地点不在视频监控场所，不能签发监督链接');
    await expect(ctrl.issueToken({ projectId: 'p1', note: '督导', ttlHours: 1 } as any, STAFF_A as any)).rejects.toMatchObject({ status: 403 });
    expect(tok.issue.mock.calls.length).toBe(before);
    expect(svc.isProjectAtMonitoredLocation).toHaveBeenLastCalledWith('p1');
    // 顺序：他公司项目即使地点也不符，先回隔离 403，且不查地点（隔离在地点之前）
    svc.isProjectAtMonitoredLocation.mockClear();
    prisma.bidProject.findUnique.mockResolvedValueOnce({ companyId: 'coB' });
    await expect(ctrl.issueToken({ projectId: 'pB', note: '督导' } as any, STAFF_A as any)).rejects.toMatchObject(ISSUE_FORBIDDEN);
    expect(svc.isProjectAtMonitoredLocation).not.toHaveBeenCalled();
    // 在监控场所 → 照常签发（透传经办身份、回一次性路径）
    prisma.bidProject.findUnique.mockResolvedValueOnce({ companyId: 'coA' });
    svc.isProjectAtMonitoredLocation.mockResolvedValueOnce(true);
    const r = await ctrl.issueToken({ projectId: 'p1', note: '督导', ttlHours: 1 } as any, STAFF_A as any);
    expect(r.path).toContain('/bid/supervision?t=');
    expect(tok.issue.mock.calls.length).toBe(before + 1);
  });

  it('签发地点闸：项目不存在时不在此拦（保住服务层的「不存在」404），也不查地点；admin 同受地点闸', async () => {
    prisma.bidProject.findUnique.mockResolvedValueOnce(null);
    svc.isProjectAtMonitoredLocation.mockClear();
    tok.issue.mockRejectedValueOnce(new NotFoundException('关联的投标项目不存在'));
    await expect(ctrl.issueToken({ projectId: 'nope', note: '督导' } as any, STAFF_A as any)).rejects.toThrow(NotFoundException);
    expect(svc.isProjectAtMonitoredLocation).not.toHaveBeenCalled();
    // admin 全量视野但地点不符仍 403（地点是客观事实，不随视野放开）
    svc.isProjectAtMonitoredLocation.mockClear();
    prisma.bidProject.findUnique.mockResolvedValueOnce({ companyId: 'coB' });
    scope.resolveScope.mockResolvedValueOnce({ all: true });
    svc.isProjectAtMonitoredLocation.mockResolvedValueOnce(false);
    await expect(ctrl.issueToken({ projectId: 'pB', note: '督导' } as any, ADMIN as any)).rejects.toThrow('该项目开标地点不在视频监控场所，不能签发监督链接');
    expect(svc.isProjectAtMonitoredLocation).toHaveBeenCalledWith('pB');
  });

  it('链接列表：非 admin 只含本公司项目的链接（按本公司项目集过滤）；admin 全量', async () => {
    const at = new Date('2030-01-01T00:00:00.000Z');
    const tokens = [
      { id: 'tA', projectId: 'pA', note: '甲', createdByName: '张经办', expiresAt: at, revokedAt: null, lastViewAt: null, viewCount: 1 },
      { id: 'tB', projectId: 'pB', note: '乙', createdByName: '李经办', expiresAt: at, revokedAt: null, lastViewAt: null, viewCount: 0 },
    ];
    prisma.bidProject.findMany.mockImplementation(({ where }: any) =>
      where.companyId ? [{ id: 'pA' }] : [{ id: 'pA', projectCode: 'A-1', name: '项目甲' }, { id: 'pB', projectCode: 'B-1', name: '项目乙' }]);
    prisma.monitorAccessToken.findMany.mockImplementation(({ where }: any) => tokens.filter(t => !where.projectId || where.projectId.in.includes(t.projectId)));
    const rowsA = await ctrl.listTokens(STAFF_A as any);
    expect(rowsA.map(r => r.id)).toEqual(['tA']);
    expect(lastCall(prisma.monitorAccessToken.findMany).where).toEqual({ projectId: { in: ['pA'] } });
    scope.resolveScope.mockResolvedValueOnce({ all: true });
    const rowsAll = await ctrl.listTokens(ADMIN as any);
    expect(rowsAll.map(r => r.id)).toEqual(['tA', 'tB']);
    expect(lastCall(prisma.monitorAccessToken.findMany).where).toEqual({});
  });

  it('访问记录：他公司项目的链接 403（不读记录）；项目已删归属不明亦 403；admin 放行', async () => {
    prisma.monitorAccessLog.findMany.mockClear().mockResolvedValue([{ id: 'l1', cameraId: 'c1', action: 'view', ip: '2.2.2.2', createdAt: new Date() }]);
    prisma.monitorAccessToken.findUnique.mockResolvedValueOnce({ projectId: 'pB' });
    prisma.bidProject.findUnique.mockResolvedValueOnce({ companyId: 'coB' });
    await expect(ctrl.accessLog('tB', STAFF_A as any)).rejects.toMatchObject({ status: 403, response: { code: 'COMPANY_SCOPE_FORBIDDEN' } });
    expect(prisma.monitorAccessLog.findMany).not.toHaveBeenCalled();

    prisma.monitorAccessToken.findUnique.mockResolvedValueOnce({ projectId: 'pGone' });
    prisma.bidProject.findUnique.mockResolvedValueOnce(null);
    await expect(ctrl.accessLog('tGone', STAFF_A as any)).rejects.toMatchObject({ response: { code: 'COMPANY_SCOPE_FORBIDDEN' } });
    expect(prisma.monitorAccessLog.findMany).not.toHaveBeenCalled();

    prisma.monitorAccessToken.findUnique.mockResolvedValueOnce({ projectId: 'pB' });
    prisma.bidProject.findUnique.mockResolvedValueOnce({ companyId: 'coB' });
    scope.resolveScope.mockResolvedValueOnce({ all: true });
    expect((await ctrl.accessLog('tB', ADMIN as any)).map(r => r.id)).toEqual(['l1']);
  });

  // ── 真视频桥（spec §12.2）：吊销即收口桥上临时流名；失败不影响吊销 ──

  it('吊销：尾部清理该令牌在桥上的全部临时流名（按令牌 id 收口）', async () => {
    const r = await ctrl.revoke('t1', STAFF_A as any);
    expect(r).toEqual({ ok: true });
    expect(tok.revoke).toHaveBeenCalledWith('t1', 'u1', '1.1.1.1', null);
    expect(mtx.deleteByToken).toHaveBeenCalledWith('t1');
  });

  it('吊销：桥清理失败（拒绝）不阻塞吊销——仍回 ok:true；吊销幂等重调照常再试清理', async () => {
    mtx.deleteByToken.mockClear(); // 本 spec 无 resetAllMocks：清掉上一用例的计数再数本轮两次
    mtx.deleteByToken.mockRejectedValueOnce(new Error('桥不可达'));
    await expect(ctrl.revoke('t2', STAFF_A as any)).resolves.toEqual({ ok: true });
    expect(mtx.deleteByToken).toHaveBeenCalledWith('t2');
    await expect(ctrl.revoke('t2', STAFF_A as any)).resolves.toEqual({ ok: true });
    expect(mtx.deleteByToken).toHaveBeenCalledTimes(2);
  });
});
