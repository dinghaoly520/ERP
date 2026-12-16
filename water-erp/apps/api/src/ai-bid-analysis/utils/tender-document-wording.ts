// apps/api/src/ai-bid-analysis/utils/tender-document-wording.ts
// 条款提取这一步的几种说法（纯函数）：按项目的采购方式取「招标文件／采购文件」。
// 平台是采购口径——招标只是其中两种方式，非招标项目的失败原因里不能出现「招标文件」「招标条款」
// （2026-12-16 术语终审）。这些文字经 failureReasonFor 写进任务行，原样显示在 :3007 进度卡与
// :3006 辅助评标面板；称谓的唯一来源是共享包的 tenderDocumentLabel。
import { tenderDocumentLabel } from '@water-erp/shared';

/** 项目行（只要采购方式）——拿不到项目时传 null / undefined */
export type ProjectMethod = { procurementMethod: string | null } | null | undefined;

/**
 * 条款提取各步的名字，写失败原因时作阶段前缀（「〈阶段〉未完成：〈原因〉」）。
 * - read：读取招标文件／采购文件（取正文、识别这一步）
 * - extract：提取招标条款／采购条款
 * 拿不到项目（任务行还没读到、项目行缺失）时不带称谓；项目在而采购方式为空，按共享包的默认取「采购文件」。
 */
export function tenderStages(project: ProjectMethod): { read: string; extract: string } {
  if (!project) return { read: '读取项目文件', extract: '提取文件条款' };
  const doc = tenderDocumentLabel(project.procurementMethod); // 招标文件／采购文件
  const stem = doc.slice(0, -'文件'.length); // 招标／采购
  return { read: `读取${doc}`, extract: `提取${stem}条款` };
}

/** 项目文件完整性校验失败的原因（公告轨读端抛出，同样经 failureReasonFor 落任务行） */
export function tenderIntegrityFailure(project: ProjectMethod): Error {
  const doc = project ? tenderDocumentLabel(project.procurementMethod) : '文件';
  return new Error(`${doc}完整性校验失败：SHA-256 不匹配`);
}
