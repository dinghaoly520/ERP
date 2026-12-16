/**
 * 采购/招标文件称谓判定（bug#73 · 2026-11-03 裁定#3 落地的单源实现）。
 *
 * 口径：
 * - 平台为**采购口径**（「招标」不得泛指平台业务）——非招标类方式一律「采购文件」；
 * - **邀请招标/公开招标例外**：法定招标方式显法定名「招标文件」（裁定#3 原文针对邀请招标；
 *   公开招标同为法定招标方式，同口径）；
 * - 未知/缺失值 → 「采购文件」（canon 安全默认；两法定名由系统写入端发精确串，白名单稳定）。
 *
 * 生产安全（2026-11-12 bug#73 升级方案）：
 * - procurementMethod 为自由文本列、多端写入（公告 meta.method / PMI 表单 / 手工修数），
 *   本表非招标集已收录已知变体（单一来源×2/直接委托续约/直接签订合同/竞争性谈判 alias 等，
 *   出处 DIRECT_PROCUREMENT_METHODS 与 method-filter util 词表）；
 * - **部署前置**：生产 `SELECT DISTINCT "procurementMethod" FROM "BidProject"` 结果须比对本词表，
 *   出现新变体先并入此处再发版；
 * - 文档场景另有决定性双保险：tenderDocument.source==='negotiation' 恒「采购文件」
 *   （谈判轨无公告轨，消费端自行叠加，本函数不感知文档源）。
 */

/** 法定招标方式（显法定名「招标文件」的完备白名单——新增法定方式须修法后再改这里） */
export const LEGAL_TENDER_METHODS = ['公开招标', '邀请招标'] as const;

/** 已知非招标方式（含历史/变体拼写）——统一「采购文件」。未收录≠招标：未知值走 canon 默认。
 * 命名带 KNOWN_ 前缀防与 apps/api/src/bid/non-tender-deal.service.ts 的同名异词导出
 * （api 版=竞争性谈判/询价/单一来源三词）混淆——两表用途不同，勿互抄。 */
export const KNOWN_NON_TENDER_METHODS = [
  '谈判采购', '竞争性谈判',          // 谈判（method-filter util alias 对）
  '询比采购', '询比',
  '竞价采购', '竞价',
  '询价',                              // bid/non-tender-deal.service BAD_METHOD 词
  '竞争性磋商',                        // ai.service 词汇
  '框架协议采购',                      // PMI KNOWN_METHODS 九词之一（archive-scope 注释：暂不映射走 fail-open）
  '直接采购', '直接委托', '续约',
  '单一来源', '单一来源采购',
  '直接委托续约采购', '直接签订合同',
] as const;

/** 是否法定招标方式（公开招标／邀请招标）——按方式分支的页面与接口都经它判断，不要拿取词函数的返回值去比字面 */
export function isLegalTenderMethod(procurementMethod: string | null | undefined): boolean {
  return (LEGAL_TENDER_METHODS as readonly string[]).includes(procurementMethod ?? '');
}

/** 采购/招标文件称谓：法定招标方式→「招标文件」，其余（含未知/缺失）→「采购文件」 */
export function tenderDocumentLabel(procurementMethod: string | null | undefined): string {
  return isLegalTenderMethod(procurementMethod) ? '招标文件' : '采购文件';
}

/** 投标方提交的文件在界面上的称谓（2026-12-11 用户裁定）：法定招标方式→「标书」，
 *  其余（含未知/缺失）→「响应文件」；「投标文件」只留在法定文书正文，不出现在界面。
 *  「标书」只指供应商投递的文件——采购人发出的文件走 tenderDocumentLabel。 */
export function bidDocumentLabel(procurementMethod: string | null | undefined): string {
  return isLegalTenderMethod(procurementMethod) ? '标书' : '响应文件';
}

/** 定向邀请文书名（术语基线 3.3；《招标投标法》第十七条：邀请招标发出的是投标邀请书）：
 *  法定招标方式→「投标邀请书」，其余（含未知/缺失）→「采购邀请书」。起草、导出、回执、工作台入口同一个来源。 */
export function invitationLetterLabel(procurementMethod: string | null | undefined): string {
  return isLegalTenderMethod(procurementMethod) ? '投标邀请书' : '采购邀请书';
}

/** 解密失败归因文案里的文件称谓——发给供应商的通知、写进监督日志的归因判定、主持人的裁决弹窗三处同口径。
 *  按方式取词；采购方式缺失或为空时回落「投标文件／招标文件」（与界面通称的默认值不同）：这句话引的是
 *  《电子招标投标办法》第三十一条，拿不到方式的项目按招标口径说。 */
export function decryptFaultDocumentLabels(procurementMethod: string | null | undefined): { bidLabel: string; tenderLabel: string } {
  return procurementMethod
    ? { bidLabel: bidDocumentLabel(procurementMethod), tenderLabel: tenderDocumentLabel(procurementMethod) }
    : { bidLabel: '投标文件', tenderLabel: '招标文件' };
}
