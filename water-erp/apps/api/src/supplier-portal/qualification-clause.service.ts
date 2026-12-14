import { Injectable, NotFoundException, BadRequestException, Logger, Inject, forwardRef } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { LlmService } from '../local-ai/llm.service';
import { SupplierPortalService } from './supplier-portal.service';
import { buildQualificationMatchPrompts, parseQualificationMatchItems } from '../ai/qualification-match-core';

/** 当前公告携带的资格条件条款（公告确认稿，按序） */
export interface ResolvedQualificationClauses {
  announcementId: string;
  clauses: Array<{ id: string; content: string; orderIndex: number }>;
}

/** 确认参与意向时带回的一条勾选记录：只认服务端条款集里的编号；aiStatus 是客户端回传的检验结论 */
export interface ClauseAckInput {
  clauseId: string;
  checked: boolean;
  aiStatus?: string;
}

/** 勾选留痕快照：条款正文取服务端条款集，不采信客户端。
 *  写成 type 而非 interface：要落进 Json 列，元素须带隐式索引签名 */
export type ClauseAckSnapshot = {
  clauseId: string;
  content: string;
  aiStatus?: string;
  checkedAt: string;
};

export type ClauseCheckResult =
  | { degraded: false; results: Array<{ clauseId: string; status: '符合' | '不符合' | '待核实'; note: string }> }
  | { degraded: true; reason: string };

/** 条款行 clauses Json（按序）摊平成供应商可见形态：残缺条目（缺编号 / 正文为空）剔除后重新连号 */
function flattenQualificationClauses(raw: unknown): ResolvedQualificationClauses['clauses'] {
  if (!Array.isArray(raw)) return [];
  const out: ResolvedQualificationClauses['clauses'] = [];
  for (const entry of raw) {
    const id = (entry as { id?: unknown } | null)?.id;
    const content = (entry as { content?: unknown } | null)?.content;
    if (typeof id === 'string' && id && typeof content === 'string' && content.trim()) {
      out.push({ id, content, orderIndex: out.length });
    }
  }
  return out;
}

/**
 * 供应商端资格条件条款（2026-12-11 资格条款流转）：拟参与「逐条确认」的数据面——
 * 条款集读取 + AI 检验（失败降级）+ 勾选校验。
 * 送模型的供应商资料只有本人视角的基本信息、资质与业绩；管理端比对里带的内部评价（evaluations）这里不带。
 */
@Injectable()
export class SupplierQualificationClauseService {
  private readonly logger = new Logger(SupplierQualificationClauseService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly llm: LlmService,
    // 与门户服务同模块互相注入：后载入的一方在对方模块求值到一半时定义，此刻类引用还拿不到，须走 forwardRef
    @Inject(forwardRef(() => SupplierPortalService)) private readonly portal: SupplierPortalService,
  ) {}

  /** 供应商可见性闸 + 当前公告的条款集解析（公告未携带 → null） */
  async resolveClausesForSupplier(supplierId: string, projectId: string): Promise<ResolvedQualificationClauses | null> {
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { id: true, companyId: true, projectCode: true, projectManagementItemId: true, isExtractionOnly: true },
    });
    if (!project || project.isExtractionOnly) throw new NotFoundException({ error: '项目不存在', code: 'NOT_FOUND' });
    await this.portal.assertProjectVisibleToSupplier(project, supplierId);
    return this.resolveClausesByProject(project);
  }

  /** 供确认参与意向复用：确认端点自己已过可见性闸，这里只解析条款集 */
  async resolveClauses(projectId: string): Promise<ResolvedQualificationClauses | null> {
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { id: true, projectCode: true, projectManagementItemId: true },
    });
    if (!project) return null;
    return this.resolveClausesByProject(project);
  }

  private async resolveClausesByProject(project: {
    projectCode: string;
    projectManagementItemId: string | null;
  }): Promise<ResolvedQualificationClauses | null> {
    // metadata 本服务不用，但 resolveOwnAnnouncement 的撞号校正要读它——不选上，校正分支永远不触发
    const announcement = await this.portal.resolveOwnAnnouncement<{ id: string }>(project, { id: true, metadata: true });
    if (!announcement) return null;
    const row = await this.prisma.announcementQualificationClause.findUnique({ where: { announcementId: announcement.id } });
    const clauses = flattenQualificationClauses(row?.clauses);
    return clauses.length > 0 ? { announcementId: announcement.id, clauses } : null;
  }

  /** AI 检验（同步调用，几秒级）：模型不可用或回的不合格一律降级——结论只是提示，不阻断拟参与 */
  async checkClauses(supplierId: string, projectId: string): Promise<ClauseCheckResult> {
    const clauseSet = await this.resolveClausesForSupplier(supplierId, projectId);
    if (!clauseSet) return { degraded: true, reason: '本公告未携带资格条件条款，无需检验' };
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { name: true, procurementMethod: true },
    });
    const supplier = await this.prisma.supplier.findUnique({
      where: { id: supplierId },
      select: {
        name: true, businessScope: true, registeredCapital: true, enterpriseType: true,
        industry: true, region: true,
        qualifications: { select: { name: true, type: true, validFrom: true, validTo: true, status: true } },
        performances: { orderBy: { createdAt: 'desc' }, take: 8, select: { projectName: true, recordType: true, contractAmount: true, signDate: true, clientName: true } },
      },
    });
    if (!supplier) return { degraded: true, reason: '供应商资料读取失败，请刷新重试' };
    const requirements = clauseSet.clauses.map((c) => c.content);
    try {
      // 提示词拼装与解析走共享核心，与管理端比对同一套口径
      const { system, user } = buildQualificationMatchPrompts(
        `${project?.name ?? ''}（${project?.procurementMethod ?? ''}）`,
        requirements,
        supplier,
        new Date(),
      );
      const ai = await this.llm.chatJson<Parameters<typeof parseQualificationMatchItems>[0]>(system, user, 0);
      const items = parseQualificationMatchItems(ai, requirements);
      return {
        degraded: false,
        results: clauseSet.clauses.map((c, i) => ({ clauseId: c.id, status: items[i].status, note: items[i].note })),
      };
    } catch (err) {
      this.logger.warn(`资格条件条款 AI 检验降级: ${err instanceof Error ? err.message : err}`);
      return { degraded: true, reason: 'AI 检验暂不可用，请自行逐条核对' };
    }
  }
}

/** 确认参与意向的硬闸（2026-12-11 裁定 5）：公告带条款集时，勾选须逐条全覆盖且全部勾选；
 *  通过后回留痕快照。与服务同文件导出，供 confirmBidIntent 调用与单测直测。 */
export function validateClauseAcks(
  clauseSet: ResolvedQualificationClauses,
  clauseAcks: ClauseAckInput[] | undefined,
): ClauseAckSnapshot[] {
  if (!clauseAcks || clauseAcks.length === 0) {
    throw new BadRequestException({ error: '请先逐条确认资格条件条款，再确认参与意向', code: 'CLAUSE_ACK_REQUIRED' });
  }
  const byId = new Map(clauseAcks.map((a) => [a.clauseId, a]));
  if (byId.size !== clauseAcks.length) {
    throw new BadRequestException({ error: '勾选记录与公告条款不一致，请刷新后重试', code: 'CLAUSE_ACK_MISMATCH' });
  }
  for (const c of clauseSet.clauses) {
    const ack = byId.get(c.id);
    if (!ack || ack.checked !== true) {
      throw new BadRequestException({ error: '资格条件条款须全部勾选确认后才能确认参与', code: 'CLAUSE_ACK_INCOMPLETE' });
    }
  }
  const known = new Set(clauseSet.clauses.map((c) => c.id));
  if (clauseAcks.some((a) => !known.has(a.clauseId))) {
    throw new BadRequestException({ error: '勾选记录与公告条款不一致，请刷新后重试', code: 'CLAUSE_ACK_MISMATCH' });
  }
  const now = new Date().toISOString();
  return clauseSet.clauses.map((c) => ({ clauseId: c.id, content: c.content, aiStatus: byId.get(c.id)!.aiStatus, checkedAt: now }));
}
