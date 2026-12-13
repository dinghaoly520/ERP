import { ForbiddenException } from '@nestjs/common';
import { ProjectMemoScopeGuard } from './project-memo-scope.guard';

/**
 * 项目专家备忘/笔迹两路由的守卫（2026-12-13 评审跟进，M4-2 收窄配套）。
 * 与 ProjectCompanyScopeGuard 的唯一差别：被指派主持人放行（含项目无归属公司——
 * 评审实录：无归属项目上被指派的主持人备忘面板 403 被静默吞掉恒显空）。
 * 用例钉住：admin 放行、被指派主持人放行（跨公司与无归属两形态）、非主持人按公司视野判。
 */
function makeGuard(proj: { companyId: string | null; assignedHostUserId?: string | null } | '__none__') {
  const prisma: any = {
    bidProject: { findUnique: async () => (proj === '__none__' ? null : proj) },
  };
  const companyScope: any = {
    resolveScope: async () => ({ all: false, companyIds: ['co-me'] }),
  };
  return { guard: new ProjectMemoScopeGuard(prisma, companyScope) };
}

function ctx(user: any, req: any) {
  return { switchToHttp: () => ({ getRequest: () => ({ user, ...req }) }) } as any;
}

const STAFF = { sub: 'u1', role: 'staff' };
const HOST = { sub: 'host-1', role: 'bid_host' };

describe('ProjectMemoScopeGuard（备忘/笔迹路由，2026-12-13）', () => {
  it('admin 全放行（不查项目）', async () => {
    const { guard } = makeGuard({ companyId: 'co-other' });
    await expect(guard.canActivate(ctx({ sub: 'a', role: 'admin' }, { params: { projectId: 'p1' } }))).resolves.toBe(true);
  });

  it('被指派主持人放行——项目无归属公司（评审实录的坑：原守卫非 admin 一律 403，面板静默显空）', async () => {
    const { guard } = makeGuard({ companyId: null, assignedHostUserId: 'host-1' });
    await expect(guard.canActivate(ctx(HOST, { params: { projectId: 'p1' } }))).resolves.toBe(true);
  });

  it('被指派主持人放行——跨公司指派（对齐开评标现场 BidCompanyScopeGuard 语义）', async () => {
    const { guard } = makeGuard({ companyId: 'co-other', assignedHostUserId: 'host-1' });
    await expect(guard.canActivate(ctx(HOST, { params: { projectId: 'p1' } }))).resolves.toBe(true);
  });

  it('主持人但不是本项目被指派人 → 按公司视野判（他公司 403）', async () => {
    const { guard } = makeGuard({ companyId: 'co-other', assignedHostUserId: 'host-2' });
    await expect(guard.canActivate(ctx(HOST, { params: { projectId: 'p1' } }))).rejects.toMatchObject({
      response: { code: 'COMPANY_SCOPE_FORBIDDEN' },
    });
  });

  it('非主持人 staff：本公司放行、他公司与无归属 403（同 ProjectCompanyScopeGuard 口径）', async () => {
    const mine = makeGuard({ companyId: 'co-me', assignedHostUserId: 'host-2' });
    await expect(mine.guard.canActivate(ctx(STAFF, { params: { projectId: 'p1' } }))).resolves.toBe(true);
    const other = makeGuard({ companyId: 'co-other', assignedHostUserId: null });
    await expect(other.guard.canActivate(ctx(STAFF, { params: { projectId: 'p1' } }))).rejects.toBeInstanceOf(ForbiddenException);
    const noCompany = makeGuard({ companyId: null, assignedHostUserId: null });
    await expect(noCompany.guard.canActivate(ctx(STAFF, { params: { projectId: 'p1' } }))).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('项目编号不是文本 → 400 VALIDATION_ERROR（不看角色，与同族守卫一致）', async () => {
    const { guard } = makeGuard({ companyId: 'co-me' });
    await expect(guard.canActivate(ctx(STAFF, { params: { projectId: ['p1'] } }))).rejects.toMatchObject({
      response: { code: 'VALIDATION_ERROR' },
    });
  });

  it('项目不存在 → 放行（404 语义交给后续）', async () => {
    const { guard } = makeGuard('__none__');
    await expect(guard.canActivate(ctx(STAFF, { params: { projectId: 'p-gone' } }))).resolves.toBe(true);
  });
});
