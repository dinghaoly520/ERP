import type { ExecutionContext } from '@nestjs/common';
import { ForbiddenException } from '@nestjs/common';
import { BidProjectConfigOwnerGuard } from './bid-project-config-owner.guard';

/**
 * 投标项目「项目配置」仅立项创建人可写（2026-12-15 用户裁定，口径对齐立项管理的读写分级）：
 * leader、admin 看得见别人挂了立项的项目，但项目配置只能由立项创建人改。
 * 守卫挂在这一族路由上（清单见 bid.controller.config-owner-coverage.spec.ts）；
 * 按时开标、归档、催促、开评标现场等过程动作不挂。 */
describe('BidProjectConfigOwnerGuard', () => {
  const mkCtx = (params: Record<string, string>, user: unknown) =>
    ({ switchToHttp: () => ({ getRequest: () => ({ params, user }) }) }) as unknown as ExecutionContext;

  const mkGuard = (bidProject: unknown, pmi: unknown) => {
    const prisma = {
      bidProject: { findUnique: jest.fn().mockResolvedValue(bidProject) },
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue(pmi) },
    };
    return { guard: new BidProjectConfigOwnerGuard(prisma as never), prisma };
  };

  const HOSTED = { projectManagementItemId: 'pmi-1' };
  const PMI = { createdById: 'staff-9' };
  const READ_ONLY = { response: { code: 'PMI_READ_ONLY' } };

  it('创建人（经办）放行', async () => {
    const { guard, prisma } = mkGuard(HOSTED, PMI);
    await expect(guard.canActivate(mkCtx({ id: 'bp-1' }, { sub: 'staff-9', role: 'staff' }))).resolves.toBe(true);
    expect(prisma.bidProject.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'bp-1' } }));
    expect(prisma.projectManagementItem.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'pmi-1' } }));
  });

  it.each([
    ['同公司的领导', { sub: 'leader-1', role: 'leader' }],
    ['管理员', { sub: 'root', role: 'admin' }],
    ['同公司的经办', { sub: 'staff-1', role: 'staff' }],
    ['被指派的主持人', { sub: 'host-1', role: 'bid_host' }],
  ])('%s不是创建人 → 403 PMI_READ_ONLY', async (_label, user) => {
    const { guard } = mkGuard(HOSTED, PMI);
    await expect(guard.canActivate(mkCtx({ id: 'bp-1' }, user))).rejects.toMatchObject(READ_ONLY);
  });

  it('拒绝的话说的是只读视野、仅项目创建人可改配置', async () => {
    const { guard } = mkGuard(HOSTED, PMI);
    let caught: unknown;
    try {
      await guard.canActivate(mkCtx({ id: 'bp-1' }, { sub: 'leader-1', role: 'leader' }));
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ForbiddenException);
    const response = (caught as ForbiddenException).getResponse() as { error?: string };
    expect(response.error).toContain('只读视野');
    expect(response.error).toContain('仅项目创建人可修改该项目的配置');
  });

  it('挂了立项但立项没有创建人 → 403（与立项管理一致：谁都只读）', async () => {
    const { guard } = mkGuard(HOSTED, { createdById: null });
    await expect(guard.canActivate(mkCtx({ id: 'bp-1' }, { sub: 'root', role: 'admin' }))).rejects.toMatchObject(READ_ONLY);
  });

  it('投标项目没挂立项 → 放行（维持现状），不去查立项', async () => {
    const { guard, prisma } = mkGuard({ projectManagementItemId: null }, PMI);
    await expect(guard.canActivate(mkCtx({ id: 'bp-1' }, { sub: 'leader-1', role: 'leader' }))).resolves.toBe(true);
    expect(prisma.projectManagementItem.findUnique).not.toHaveBeenCalled();
  });

  it('挂了立项但立项行查不到 → 没有创建人可认，放行交后续', async () => {
    const { guard } = mkGuard(HOSTED, null);
    await expect(guard.canActivate(mkCtx({ id: 'bp-1' }, { sub: 'leader-1', role: 'leader' }))).resolves.toBe(true);
  });

  it('投标项目不存在 → 放行交后续 404 语义', async () => {
    const { guard } = mkGuard(null, PMI);
    await expect(guard.canActivate(mkCtx({ id: 'bp-404' }, { sub: 'leader-1', role: 'leader' }))).resolves.toBe(true);
  });

  it('模板套用入口：路径参数里 :id 是模板编号、:projectId 才是项目，按项目认', async () => {
    const { guard, prisma } = mkGuard(HOSTED, PMI);
    await expect(guard.canActivate(mkCtx({ id: 'tpl-1', projectId: 'bp-1' }, { sub: 'leader-1', role: 'leader' }))).rejects.toMatchObject(READ_ONLY);
    expect(prisma.bidProject.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'bp-1' } }));
  });

  it('路径里没有项目编号 → 不校验直接放行', async () => {
    const { guard, prisma } = mkGuard(HOSTED, PMI);
    await expect(guard.canActivate(mkCtx({}, { sub: 'leader-1', role: 'leader' }))).resolves.toBe(true);
    expect(prisma.bidProject.findUnique).not.toHaveBeenCalled();
  });
});
