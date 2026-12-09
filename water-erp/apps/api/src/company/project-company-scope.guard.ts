import { BadRequestException, CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CompanyScopeService, scopeCompanyIds } from './company-scope';
import { portalSourceOf } from '../common/portal-source.util';

/** 受公司隔离约束的内部角色（供应商/专家走各自既有授权，不在此列） */
const COMPANY_BOUND_ROLES = new Set(['leader', 'staff', 'bid_host']);

/**
 * 项目维度公司隔离守卫（2026-12-07 用户裁定：不存在跨公司经办，主持人亦不豁免——例外仅 admin）。
 *
 * 与 BidCompanyScopeGuard 的差别：无「被指派主持人」例外（该例外属开评标现场的跨公司指派
 * 运营决策；本守卫面向 expert-admin 抽取向导 / 监督推送 / 平台推送等经办面——每家公司的
 * 项目由本公司经办人操作）。
 *
 * 项目 id 取法（按序）：路径 :projectId → 路径 :id → body.projectId → query.projectId。
 * 挂法：方法级（expert-admin 仅项目维度路由逐个挂，动态 :id 专家路由不走此守卫）或
 * 类级（控制器全部路由都是 projects/:id/* 形态；无项目参数的路由自动放行）。
 * - admin / :3011 总数据视野：放行；
 * - 项目不存在：放行（404 语义交给后续）；
 * - 其余内部角色：项目归属公司不在视野内 → 403 COMPANY_SCOPE_FORBIDDEN；
 * - 带了项目编号但不是文本（数组、对象、数字……）：一律 400 VALIDATION_ERROR，不看角色（2026-12-08
 *   审计第 4 处终审：原先判断不了类型就放行，处理器再 String() 强转，把项目编号包成单元素数组发来
 *   就能拿到他公司项目的数据）。**正文里带项目编号的路由请用带 @IsString() 的 DTO，不要 String() 强转**——
 *   全局校验管道对内联类型不校验，而守卫先于校验管道执行。
 */
@Injectable()
export class ProjectCompanyScopeGuard implements CanActivate {
  constructor(
    private readonly prisma: PrismaService,
    private readonly companyScope: CompanyScopeService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const projectId: unknown = req?.params?.projectId ?? req?.params?.id ?? req?.body?.projectId ?? req?.query?.projectId;
    // 没带项目（含 null、空串）→ 放行，交给端点自身语义
    if (projectId == null || projectId === '') return true;
    // 带了项目却不是文本：判断不了归属，一律拒绝——这一关在角色放行之前，管理员也一样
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
      select: { companyId: true },
    });
    if (!proj) return true; // 不存在 → 后续 404 语义

    const scope = await this.companyScope.resolveScope(user, undefined, portalSourceOf(req));
    const ids = scopeCompanyIds(scope);
    // 项目无归属公司（null，存量/平台级）→ 非 admin 一律 403（与 BidCompanyScopeGuard 同口径）
    if (ids && proj.companyId != null && ids.includes(proj.companyId)) return true;

    throw new ForbiddenException({
      error: '该项目不属于本公司，无权访问',
      code: 'COMPANY_SCOPE_FORBIDDEN',
    });
  }
}
