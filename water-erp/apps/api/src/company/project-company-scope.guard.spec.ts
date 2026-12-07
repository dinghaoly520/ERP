import { ForbiddenException } from '@nestjs/common';
import { ProjectCompanyScopeGuard } from './project-company-scope.guard';

/**
 * 项目维度公司隔离守卫（2026-12-07 用户裁定：不存在跨公司经办，主持人亦不豁免——例外仅 admin）。
 * 用例钉住四件事：admin 放行、无项目参数放行、项目归属不在视野 403、主持人（bid_host）无豁免。
 */
function makeGuard(projCompany: string | null, scope: { all: true } | { all: false; companyIds: string[] }) {
  const prisma: any = {
    bidProject: { findUnique: async () => (projCompany === '__none__' ? null : { companyId: projCompany }) },
  };
  const companyScope: any = {
    resolveScope: async () => scope,
  };
  return { guard: new ProjectCompanyScopeGuard(prisma, companyScope) };
}

function ctx(user: any, req: any) {
  return { switchToHttp: () => ({ getRequest: () => ({ user, ...req }) }) } as any;
}

const STAFF = { sub: 'u1', role: 'staff' };
const HOST = { sub: 'u2', role: 'bid_host' };

describe('ProjectCompanyScopeGuard（项目公司闸，2026-12-07）', () => {
  it('admin 全放行（不查项目）', async () => {
    const { guard } = makeGuard('co-other', { all: true });
    await expect(guard.canActivate(ctx({ sub: 'a', role: 'admin' }, { params: { projectId: 'p1' } }))).resolves.toBe(true);
  });

  it('无项目参数（路径/正文/查询都没有）→ 放行，交给端点自身语义', async () => {
    const { guard } = makeGuard('co-other', { all: false, companyIds: ['co-me'] });
    await expect(guard.canActivate(ctx(STAFF, { params: {} }))).resolves.toBe(true);
  });

  it('项目不存在 → 放行（404 语义交给后续）', async () => {
    const { guard } = makeGuard('__none__', { all: false, companyIds: ['co-me'] });
    await expect(guard.canActivate(ctx(STAFF, { params: { projectId: 'p-gone' } }))).resolves.toBe(true);
  });

  it('他公司项目 + staff → 403 COMPANY_SCOPE_FORBIDDEN', async () => {
    const { guard } = makeGuard('co-other', { all: false, companyIds: ['co-me'] });
    await expect(guard.canActivate(ctx(STAFF, { params: { projectId: 'p1' } }))).rejects.toMatchObject({
      response: { code: 'COMPANY_SCOPE_FORBIDDEN' },
    });
  });

  it('主持人（bid_host）跨公司不豁免——2026-12-07 裁定与 BidCompanyScopeGuard 的差别点', async () => {
    const { guard } = makeGuard('co-other', { all: false, companyIds: ['co-me'] });
    await expect(guard.canActivate(ctx(HOST, { params: { id: 'p1' } }))).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('本公司项目 → 放行', async () => {
    const { guard } = makeGuard('co-me', { all: false, companyIds: ['co-me'] });
    await expect(guard.canActivate(ctx(STAFF, { params: { id: 'p1' } }))).resolves.toBe(true);
  });

  it('body.projectId（向导步骤类路由）与 query.projectId（retrospect 类路由）都能取到', async () => {
    const { guard } = makeGuard('co-other', { all: false, companyIds: ['co-me'] });
    await expect(guard.canActivate(ctx(STAFF, { params: {}, body: { projectId: 'p1' } }))).rejects.toMatchObject({
      response: { code: 'COMPANY_SCOPE_FORBIDDEN' },
    });
    await expect(guard.canActivate(ctx(STAFF, { params: {}, query: { projectId: 'p1' } }))).rejects.toMatchObject({
      response: { code: 'COMPANY_SCOPE_FORBIDDEN' },
    });
  });

  it('项目无归属公司（null 存量）→ 非 admin 一律 403（与 BidCompanyScopeGuard 同口径）', async () => {
    const { guard } = makeGuard(null, { all: false, companyIds: ['co-me'] });
    await expect(guard.canActivate(ctx(STAFF, { params: { projectId: 'p1' } }))).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('供应商/专家角色不在约束集 → 放行（由 RolesGuard 拦）', async () => {
    const { guard } = makeGuard('co-other', { all: false, companyIds: ['co-me'] });
    await expect(guard.canActivate(ctx({ sub: 's1', role: 'supplier' }, { params: { projectId: 'p1' } }))).resolves.toBe(true);
  });
});
