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

/**
 * 带了项目编号但不是文本（2026-12-08 审计第 4 处终审）：公司闸判断不了的类型原先直接放行，处理器再 String() 强转——
 * 用单元素数组就能拿到他公司项目的数据。现在一律拒绝：这一关不看角色（管理员也一样），null 与空串仍当作没带项目。
 */
describe('ProjectCompanyScopeGuard：带了项目编号但不是文本', () => {
  const malformed: Array<[string, unknown]> = [
    ['单元素数组', ['p1']],
    ['多元素数组', ['p1', 'p2']],
    ['对象', { id: 'p1' }],
    ['数字', 1],
    ['布尔', true],
  ];

  it.each(malformed)('body.projectId 是%s → 400 VALIDATION_ERROR，不查项目', async (_label, projectId) => {
    const findUnique = jest.fn();
    const guard = new ProjectCompanyScopeGuard({ bidProject: { findUnique } } as never, {} as never);
    await expect(guard.canActivate(ctx(STAFF, { params: {}, body: { projectId } }))).rejects.toMatchObject({
      status: 400,
      response: { code: 'VALIDATION_ERROR', error: '项目编号应为文本' },
    });
    expect(findUnique).not.toHaveBeenCalled();
  });

  it.each(malformed)('query.projectId 是%s → 同样拒绝', async (_label, projectId) => {
    const findUnique = jest.fn();
    const guard = new ProjectCompanyScopeGuard({ bidProject: { findUnique } } as never, {} as never);
    await expect(guard.canActivate(ctx(STAFF, { params: {}, query: { projectId } }))).rejects.toMatchObject({
      status: 400,
      response: { code: 'VALIDATION_ERROR' },
    });
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('管理员发来同样的东西 → 一样拒绝（类型这一关不看角色）', async () => {
    const guard = makeGuard('co-other', { all: true }).guard;
    await expect(guard.canActivate(ctx({ sub: 'a', role: 'admin' }, { params: {}, body: { projectId: ['p1'] } }))).rejects.toMatchObject({
      status: 400,
    });
  });

  it.each<[string, unknown]>([
    ['null', null],
    ['空串', ''],
  ])('body.projectId 是%s → 仍当作没带项目，放行（交给端点自身语义）', async (_label, projectId) => {
    const { guard } = makeGuard('co-other', { all: false, companyIds: ['co-me'] });
    await expect(guard.canActivate(ctx(STAFF, { params: {}, body: { projectId } }))).resolves.toBe(true);
  });
});
