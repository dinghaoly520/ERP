import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

/**
 * 投标项目「项目配置」仅立项创建人可写（2026-12-15 用户裁定；口径对齐立项管理的读写分级——
 * leader、admin 看得见别人挂了立项的项目，但只能看）。
 *
 * 挂在项目配置这一族路由的方法级：基本信息、最高限价与评标办法、唱标字段配置（含模板套用入口）、
 * 评分标准及其得分点——清单与归类的写路由见 bid.controller.config-owner-coverage.spec.ts。
 * 按时开标、归档、催促、开评标现场等过程动作不挂（现场执行权来自主持人指派，不在这道闸里）。
 *
 * 创建人认的是投标项目所挂立项项目的创建人（BidProject → ProjectManagementItem.createdById）：
 *  - 创建人本人 → 放行；
 *  - 挂了立项、不是创建人（含 admin、leader、被指派的主持人）→ 403 PMI_READ_ONLY；
 *  - 没挂立项的投标项目（经「新建投标项目」接口建的）没有创建人这一说 → 维持现状，公司闸照旧。
 * 路径参数：多数路由是 :id（项目编号）；模板套用入口的 :id 是模板编号、:projectId 才是项目。
 * 立项管理那边（PmiOwnershipGuard）认的也是 :id 里的立项编号，挂不到这里，故另写一个认得投标项目的。
 */
@Injectable()
export class BidProjectConfigOwnerGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const projectId: string | undefined = req?.params?.projectId ?? req?.params?.id;
    if (!projectId) return true;

    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { projectManagementItemId: true },
    });
    // 项目不存在 → 交给后续 404；没挂立项 → 没有创建人可认，维持现状
    if (!project?.projectManagementItemId) return true;

    const pmi = await this.prisma.projectManagementItem.findUnique({
      where: { id: project.projectManagementItemId },
      select: { createdById: true },
    });
    if (!pmi) return true; // 立项行不在（关联列尚未被清空）→ 同样没有创建人可认
    if (pmi.createdById && pmi.createdById === req.user?.sub) return true;

    throw new ForbiddenException({
      error: '只读视野：仅项目创建人可修改该项目的配置',
      code: 'PMI_READ_ONLY',
    });
  }
}
