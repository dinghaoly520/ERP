import { BadRequestException, ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { STAGE_LABEL } from '@water-erp/shared';

export type BidStage = 'DOWNLOAD' | 'SUBMIT' | 'OPENING' | 'EVALUATING' | 'ARCHIVED' | 'ABORTED';

const STAGE_ORDER: Record<BidStage, number> = {
  DOWNLOAD: 0,
  SUBMIT: 1,
  OPENING: 2,
  EVALUATING: 3,
  ARCHIVED: 4,
  ABORTED: 5,
};

/**
 * 校验招标阶段流转是否合法（单向棘轮语义）。
 *
 * 2026-07 重构：原相邻白名单状态机弱化为**单向进度标记**——
 * - 同阶段 (from === to) 幂等放行
 * - 只许前进，允许跳步（DOWNLOAD→OPENING、OPENING→ARCHIVED 均合法）
 * - 回退或离开 ARCHIVED 抛 409 ConflictException（ARCHIVED 为不可逆终态——显式守卫，ABORTED 序号在其后不构成例外）
 *
 * 阶段推进由 :3005 采购管理工作台统一驱动；实质准入闸门下沉到各端点
 * 业务前置（投递=OPENING 前+截止前+公告已发布；解密=OPENING+解密窗口内）。
 */
export function assertBidStageTransition(from: BidStage, to: BidStage): void {
  if (from === to) return;
  // 流标后归档是合法终局操作（AbortDialog: abort → archive）
  if (from === 'ABORTED' && to === 'ARCHIVED') return;
  // P0-1（2026-09-09 审查）：ARCHIVED 为不可逆终态——离开 ARCHIVED 的任何流转一律拒绝。
  // 旧实现仅按 STAGE_ORDER 比较，而 ABORTED(5) 排在 ARCHIVED(4) 之后，ARCHIVED→ABORTED
  // 被当作"前进"放行——已归档项目可经 abortBidProject 流标（终局被绕过、归档清单分裂、
  // 还能 reopen 出第二轮）。唯一合法的终局收尾是既有特例 ABORTED→ARCHIVED。
  // 被拒的提示会直接到操作人眼前：阶段写中文名，不写枚举值（2026-11-30 报错直出用户检查清单 漏点 11）
  if (from === 'ARCHIVED') {
    throw new ConflictException(`项目已归档，不能再改为「${STAGE_LABEL[to] ?? to}」阶段——归档是最终状态，请刷新页面查看项目最新进度`);
  }
  if (STAGE_ORDER[to] < STAGE_ORDER[from]) {
    throw new ConflictException(
      `项目阶段只能前进、不能回退，不能从「${STAGE_LABEL[from] ?? from}」改为「${STAGE_LABEL[to] ?? to}」——请刷新页面查看项目最新进度后再操作`,
    );
  }
}

/**
 * 归档 scope×stage 收口矩阵（2026-11-20 全链路审查 P1-1，用户裁定）：
 * - scope=opening 仅限 {OPENING, ABORTED}：EVALUATING 项目禁用开标归档——旧「阶段下限」
 *   判定（stageAtLeast，已删）下 EVALUATING≥OPENING 通过、签字闭环/回流包/评标结果三闸
 *   全按 scope 分支跳过，评标中项目可被不可逆终局归档（前端仅 UI 遮挡、API 裸可达）。
 * - scope=full 仅限 EVALUATING：ABORTED（N4c——已出结果+签字闭环+回流后才流标）走 full
 *   会使 ensureWinnerNotice 从已作废结果派生预成交公示、中标通知书可达、syncPmStage 把
 *   PM 推进到定标——违反「N4c 存量结果仅作废留痕不得再派生公示」的既有裁定。流标收尾
 *   一律走 opening 归档（ABORTED→ARCHIVED 收尾特例经 opening 自然兼容）。
 * - ARCHIVED 放行：幂等语义（archiveAll 外层早退 + 事务内复查时并发第二笔归档不误炸）。
 */
export function assertArchiveScopeStage(scope: 'opening' | 'full', stage: BidStage): void {
  if (scope === 'opening') {
    if (stage === 'OPENING' || stage === 'ABORTED' || stage === 'ARCHIVED') return;
    throw new ConflictException(
      stage === 'EVALUATING'
        ? {
            error: '项目正在评标，开标归档不可用——请走完整归档（scope=full，须评标结果+签字闭环+评标回流包）',
            code: 'ARCHIVE_EVALUATING_NOT_OPENING',
          }
        : { error: '开标归档要求项目已进入开标阶段', code: 'ARCHIVE_NOT_OPENED' },
    );
  }
  if (stage === 'EVALUATING' || stage === 'ARCHIVED') return;
  throw new ConflictException(
    stage === 'ABORTED'
      ? {
          error: '项目已流标，完整归档不可用（防从已作废评标结果派生公示/定标）——请改用开标归档（scope=opening）收尾',
          code: 'ARCHIVE_ABORTED_NOT_FULL',
        }
      : { error: '完整归档要求项目处于评标阶段；开标后不评标请改用开标归档（scope=opening）', code: 'ARCHIVE_NOT_EVALUATING' },
  );
}

/**
 * 事务内行锁 + 阶段复查（自 bid.service.ts 抽取共享）。
 * FOR UPDATE 锁 BidProject 行，防并发流转偷跑；assertBidStageTransition 保证单向棘轮。
 */
export async function lockAndReassertStage(
  tx: Prisma.TransactionClient,
  id: string,
  target: BidStage,
): Promise<{ stage: BidStage; name: string }> {
  await tx.$queryRaw`SELECT id FROM "BidProject" WHERE id = ${id} FOR UPDATE`;
  const fresh = await tx.bidProject.findUnique({ where: { id }, select: { stage: true, name: true } });
  if (!fresh) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
  assertBidStageTransition(fresh.stage, target);
  return fresh;
}

/** 归档签字闸门的包形状（只取闸门所需两列，避免与 BidSignPacket 全模型耦合） */
export interface SignGatePacketLike {
  closedAt: Date | null;
  handoverFileAssetId: string | null;
}

/**
 * 完整归档签字闸门（spec §7）：
 * 完整归档 = 签字包已生成 + 全员正选签字闭环 + 评标回流包已生成；
 * 开标归档（流标/废标）不受签字闸门约束。
 * 未签专家名单嵌入 error 文案——HttpExceptionFilter 固定 5 键、不透传 detail。
 */
export function assertSignGateClosed(
  scope: 'opening' | 'full',
  packet: SignGatePacketLike | null,
  pendingExpertNames: string[],
): void {
  if (scope !== 'full') return; // 开标归档（流标/废标）不受签字闸门约束
  if (!packet) throw new ConflictException({ error: '评标签字包未生成，无法执行完整归档。请先在 :3007 生成评标结果（现已自动附带签字包），再完成专家签字登记与评标回流包。', code: 'SIGN_PACKET_NOT_GENERATED' });
  if (!packet.closedAt) {
    // HttpExceptionFilter 固定 5 键、丢 detail——名单嵌入 error 文案（与 OPENING_RECORDS_MISSING 同约定）
    throw new ConflictException({
      error: `专家签字未闭环，无法执行完整归档${pendingExpertNames.length ? `（未签：${pendingExpertNames.join('、')}）` : ''}`,
      code: 'SIGN_NOT_CLOSED',
    });
  }
  if (!packet.handoverFileAssetId) throw new ConflictException({ error: '评标回流包未生成，无法执行完整归档。请在 :3007 生成评标回流包。', code: 'HANDOVER_NOT_GENERATED' });
}
