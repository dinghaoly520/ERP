import { ForbiddenException, NotFoundException } from '@nestjs/common';
import type { PrismaService } from '../prisma/prisma.service';
import type { AuthenticatedUser } from '../auth/auth.types';

/**
 * 公告发布人编辑闸（2026-12-08 用户裁定，spec 2026-12-08-announcement-author-only-edit）：
 * 仅发布人本人账号可编辑本人发布的公告——其他人（同公司同事/leader，含 admin）一律 403；
 * authorId 为空的公告（系统链路/存量）留 admin 一个兜底维护口（防死数据）。
 * 仅在 controller 的编辑面端点挂载：scheduler 定时发布（service.update 无 actor）、终止联动/
 * 阳光推送（prisma 直写）等系统链路不经此闸。隐藏/下架/恢复/删除属治理动作，不在此列。
 */
export async function assertAnnouncementEditable(
  prisma: PrismaService,
  announcementId: string,
  user: AuthenticatedUser | undefined,
): Promise<void> {
  const ann = await prisma.announcement.findUnique({
    where: { id: announcementId },
    select: { authorId: true },
  });
  if (!ann) {
    throw new NotFoundException({ error: '公告不存在', code: 'NOT_FOUND' });
  }
  if (ann.authorId == null) {
    if (user?.role !== 'admin') {
      throw new ForbiddenException({ error: '该公告无发布人记录，仅系统管理员可以编辑', code: 'ANNOUNCEMENT_AUTHOR_ONLY' });
    }
    return;
  }
  if (ann.authorId !== user?.sub) {
    throw new ForbiddenException({ error: '仅公告发布人可以编辑该公告', code: 'ANNOUNCEMENT_AUTHOR_ONLY' });
  }
}
