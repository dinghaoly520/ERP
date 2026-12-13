import { BadRequestException, CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CompanyScopeService, scopeCompanyIds } from './company-scope';
import { portalSourceOf } from '../common/portal-source.util';

/** 受公司隔离约束的内部角色（供应商/专家走各自既有授权，不在此列） */
const COMPANY_BOUND_ROLES = new Set(['leader', 'staff', 'bid_host']);

/**
 * 项目专家备忘/笔迹两路由的公司守卫（2026-12-13 评审跟进，专家库 M4-2 收窄的配套）。
 *
 * 与 ProjectCompanyScopeGuard 的唯一差别：**被指派主持人放行**（含项目无归属公司 companyId
 * 为 null 的情形——评审实录：无归属项目上被指派的主持人打开 :3007 评标管理，备忘面板 403 被
 * 前端静默吞掉恒显空）。这两条路由是 :3007 评标现场 face（2026-12-11 M4-2 裁定特意保留
 * bid_host 的消费点），语义对齐开评标现场的 BidCompanyScopeGuard（被指派主持人无视野限制）；
 * 抽取向导等经办面仍用 ProjectCompanyScopeGuard（2026-12-07 裁定「主持人亦不豁免」不变）。
 *
 * 其余口径与 ProjectCompanyScopeGuard 同源：admin 放行；项目不存在放行（404 交给后续）；
 * 项目编号不是文本一律 400；其余按公司视野判。
 */
@Injectable()
export class ProjectMemoScopeGuard implements CanActivate {
  constructor(
    private readonly prisma: PrismaService,
    private readonly companyScope: CompanyScopeService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const projectId: unknown = req?.params?.projectId ?? req?.params?.id ?? req?.body?.projectId ?? req?.query?.projectId;
    if (projectId == null || projectId === '') return true;
    if (typeof projectId !== 'string') {
      throw new BadRequestException({
        error: '项目编号应为文本',
        code: 'VALIDATION_ERROR',
      });
    }

    const user = req?.user;
    if (!user || user.role === 'admin') return true;
    if (!COMPANY_BOUND_ROLES.has(user.role)) return true; // 供应商/专家等由 RolesGuard 拦

    const proj = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { companyId: true, assignedHostUserId: true },
    });
    if (!proj) return true; // 不存在 → 后续 404 语义

    // 被指派主持人放行（本守卫存在的意义——评标现场 face）
    if (proj.assignedHostUserId && proj.assignedHostUserId === user.sub) return true;

    const scope = await this.companyScope.resolveScope(user, undefined, portalSourceOf(req));
    const ids = scopeCompanyIds(scope);
    if (ids && proj.companyId != null && ids.includes(proj.companyId)) return true;

    throw new ForbiddenException({
      error: '该项目不属于本公司，无权访问',
      code: 'COMPANY_SCOPE_FORBIDDEN',
    });
  }
}
