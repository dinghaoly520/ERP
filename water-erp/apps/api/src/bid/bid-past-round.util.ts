import { ConflictException } from '@nestjs/common';
import type { PrismaService } from '../prisma/prisma.service';

/**
 * 旧轮 BidProject 写闸（2026-12-07，spec 2026-12-07-pmi-past-round-bid-confirm-readonly）：
 * 流标再采（reproc）后 PMI.currentRound 前移，历史轮次仅供查看——:3005 开标确认面板对旧轮
 * 已做前端只读，此为服务端兜底（与 PMI 侧 updateStage/reopenStage/附件等 PAST_ROUND_READONLY
 * 同族）。仅拦「挂 PMI 且轮次落后」的 BidProject；无 PMI 挂载的存量投标项目没有轮次概念，放行。
 * BP 不存在时静默返回——各调用方自带存在性检查与错误契约（400/404 各异），不在此代管。
 */
export async function assertBidProjectNotPastRound(prisma: PrismaService, projectId: string): Promise<void> {
  const bp = await prisma.bidProject.findUnique({
    where: { id: projectId },
    select: { round: true, projectManagementItemId: true },
  });
  if (!bp?.projectManagementItemId) return;
  const currentRound =
    (await prisma.projectManagementItem.findUnique({
      where: { id: bp.projectManagementItemId },
      select: { currentRound: true },
    }))?.currentRound ?? 1;
  if ((bp.round ?? 1) < currentRound) {
    throw new ConflictException({
      error: '该项目属已完成的历史轮次，仅供查看',
      code: 'PAST_ROUND_READONLY',
    });
  }
}
