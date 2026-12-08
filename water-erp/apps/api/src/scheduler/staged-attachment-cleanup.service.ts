/* =================================================================
   staged-attachment-cleanup.service — 建项目暂存附件的每日清理（审计第 2 处，2026-12-07）
   解析入口上传的附件先登记成「暂存行」（项目、阶段都为空），建项目时按记录 id 认领。
   解析后没建项目的暂存行，连同两轨文件（本地 + 对象存储副本）每天清一次：
   每日 03:40（北京时间，与 03:30、03:50 的两个清理任务错开）清创建满七天、四个归属列都为空、
   三个关系（修订版本、归档元数据、正式盖章版标记）都没有的附件行。
   顺序：先带条件删行（取候选的条件在库里原样再核一遍才删得到），删掉了才删文件——
   取到候选之后这行若有了用处（被建项目认领、挂到轮次、有了修订版本……），删 0 行，文件不动。
   Review Focus：还在用的不删；删文件出错不连累其它条、不重试；满批续批，一整批没进展就停。
   ================================================================= */
import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';
import { removeAttachmentFiles } from '../common/attachment-object-store';

/** 暂存满七天还没挂项目就清 */
export const STAGED_ATTACHMENT_TTL_MS = 7 * 24 * 3600 * 1000;
const BATCH = 200;

@Injectable()
export class StagedAttachmentCleanupService {
  private readonly logger = new Logger(StagedAttachmentCleanupService.name);

  constructor(private readonly prisma: PrismaService) {}

  // 每日 03:40（北京时间）；03:40 这一刻没有别的任务。显式指定时区：生产容器没有设时区，
  // 不指定的话「03:40」是容器时区的 03:40（差八个小时，清理性任务落在白天）——国资监管每日 02:00 的任务已经这么写
  @Cron('40 3 * * *', { timeZone: 'Asia/Shanghai' })
  async cronCleanup(): Promise<void> {
    await this.cleanupOnce().catch((e) =>
      this.logger.error(`建项目暂存附件清理失败: ${(e as Error).message}`),
    );
  }

  async cleanupOnce(now: Date = new Date()): Promise<{ removed: number; kept: number }> {
    // 「还是一行暂存附件」在库里的写法：四个归属列都为空、三个关系都没有、创建满七天。
    // 取候选用它，删行时原样再核一遍（只多一个「就是这一行」）——两处写同一条，才不会一边放宽了另一边还蒙在鼓里
    const stillStaged = {
      createdAt: { lt: new Date(now.getTime() - STAGED_ATTACHMENT_TTL_MS) },
      projectManagementItemId: null,
      projectManagementStageId: null,
      projectId: null,
      procurementRoundId: null,
      versions: { none: {} },
      archiveMeta: { is: null },
      officialTenderStages: { none: {} },
    };
    let removed = 0;
    let kept = 0;
    for (;;) {
      // 条件都在库里筛（先筛后限量），候选按创建时间升序、每批 200
      const candidates = await this.prisma.attachment.findMany({
        where: stillStaged,
        select: { id: true, objectKey: true },
        orderBy: { createdAt: 'asc' },
        take: BATCH,
      });
      if (candidates.length === 0) break;

      let removedInBatch = 0;
      for (const candidate of candidates) {
        // 带条件删行：取候选的条件在库里再成立一次才删得到。删 0 行 = 取到候选之后它有了用处
        // （被建项目认领、挂到轮次、有了修订版本……），文件不动
        const { count } = await this.prisma.attachment.deleteMany({
          where: { id: candidate.id, ...stillStaged },
        });
        if (count !== 1) {
          kept += 1;
          continue;
        }
        removed += 1;
        removedInBatch += 1;
        // 行已经删了：文件删不掉也不重试、不抛（removeAttachmentFiles 自己吞存储错误、对白名单外的键不碰文件，这里再包一层）
        await removeAttachmentFiles(candidate.objectKey).catch(() => undefined);
      }
      // 无进展守卫：一整批一行都没删掉就停，不死循环
      if (removedInBatch === 0) break;
    }
    if (removed > 0 || kept > 0) {
      this.logger.log(`建项目暂存附件清理完成：删除 ${removed} 件，保留 ${kept} 件`);
    }
    return { removed, kept };
  }
}
