import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { promises as fs } from 'fs';
import { existsSync, readFileSync } from 'fs';
import * as path from 'path';
import * as JSZip from 'jszip';
import * as mammoth from 'mammoth';
import pdfParse = require('pdf-parse');
import * as XLSX from 'xlsx';
import { ExportTenderWriteDto, ExportAnnouncementDto, ExportNotificationLetterDto, ExportDirectFilingDto, ExportDirectTalkReportDto } from './tender-write.dto';
import {
  buildStandardFileName,
  beijingMinuteStamp,
  draftScoringToSnapshot,
  hasMeaningfulScoringSnapshot,
  validateScoringSnapshot,
  type ScoringStandardSnapshot,
} from '@water-erp/shared';
import { convertOfficeToPdf } from '../common/office-to-pdf.util';
import {
  buildCompetitiveNegotiationReplacementPlan,
  buildSingleSourceReplacementPlan,
  buildInquiryPurchaseReplacementPlan,
  buildInternalBiddingReplacementPlan,
  buildInvitedBiddingAnnouncementPlan,
  buildInternalBiddingAnnouncementPlan,
  buildSingleSourceAnnouncementPlan,
  buildFailedBidAnnouncementPlan,  buildChangeNoticeAnnouncementPlan,
  buildAddendumAnnouncementPlan,
  buildWinningBidAnnouncementPlan,
  buildNotificationLetterPlan,
  buildDirectFilingPlan,
  buildDirectTalkReportPlan,
  COMPETITIVE_NEGOTIATION_TEMPLATE_FILE,
  SINGLE_SOURCE_TEMPLATE_FILE,
  INQUIRY_PURCHASE_TEMPLATE_FILE,
  INTERNAL_BIDDING_TEMPLATE_FILE,
  INVITED_BIDDING_TEMPLATE_FILE,
  PUBLIC_BIDDING_TEMPLATE_FILE,
  INVITED_BIDDING_ANNOUNCEMENT_TEMPLATE_FILE,
  PUBLIC_BIDDING_ANNOUNCEMENT_TEMPLATE_FILE,
  INTERNAL_BIDDING_ANNOUNCEMENT_TEMPLATE_FILE,
  INQUIRY_PURCHASE_ANNOUNCEMENT_TEMPLATE_FILE,
  SINGLE_SOURCE_ANNOUNCEMENT_TEMPLATE_FILE,
  FAILED_BID_ANNOUNCEMENT_TEMPLATE_FILE,  CHANGE_NOTICE_ANNOUNCEMENT_TEMPLATE_FILE,
  ADDENDUM_ANNOUNCEMENT_TEMPLATE_FILE,
  COMPETITIVE_NEGOTIATION_ANNOUNCEMENT_TEMPLATE_FILE,
  WINNING_BID_ANNOUNCEMENT_TEMPLATE_FILE,
  NOTIFICATION_LETTER_TEMPLATE_FILE,
  DIRECT_FILING_TEMPLATE_FILE,
  buildCoverProjectCodeReplacements,
  mergeSplitPlaceholders,
  type AnnouncementCategory,
} from './tender-write.template';
import type {
  CompetitiveNegotiationAnswers,
  InquiryPurchaseAnswers,
  SingleSourceAnswers,
  InternalBiddingAnswers,
} from './tender-write.types';
import { AiService } from '../ai/ai.service';
import { OcrService } from '../local-ai/ocr.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  buildTenantPlaceholderReplacements,
  renderTemplateWithTenantNet,
  type SupervisionTokens,
} from './tenant-tokens';
import { parseUploadedFile } from './import-autofill.file-parser';
import { extractAnnouncementContentHtml } from './announcement-content-html.util';
import { stripMojibake } from '../common/text-clean.util';
import { recordScoringExportFingerprint } from '../bid/scoring-export-fingerprint.util';
import {
  buildAnnouncementMappingGuidance,
  getFieldDefsForAnnouncement,
  getFieldDefsForDocumentType,
  buildImportAutofillSystemPrompt,
  buildImportAutofillUserPrompt,
  parseAiImportResponse,
} from './import-autofill.prompt';
import type {
  ImportAutofillResult,
  ImportAutofillFileResult,
} from './import-autofill.types';

/**
 * 模板文件等静态资源的根目录（编译后 dist/tender-write → apps/api）。
 * 用 __dirname 代替 process.cwd() ，避免因进程启动目录不同（如在 apps/web 启动）
 * 导致路径解析到错误位置。
 */
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');

@Injectable()
export class TenderWriteService {
  private readonly logger = new Logger(TenderWriteService.name);

  constructor(
    private readonly aiService: AiService,
    private readonly ocrService: OcrService,
    private readonly prisma: PrismaService,
  ) {}

  /**
   * 当前用户公司名（导出租户替换兜底用）：User.company 展示快照优先，缺失回退
   * Company 主数据；未归属公司的账号返回 null——模板固定串保持原样，等同旧行为。
   */
  private async resolveOwnerCompanyName(
    user?: { sub?: string },
  ): Promise<string | null> {
    if (!user?.sub) return null;
    const u = await this.prisma.user.findUnique({
      where: { id: user.sub },
      select: { company: true, companyId: true },
    });
    if (u?.company?.trim()) return u.company.trim();
    if (!u?.companyId) return null;
    const company = await this.prisma.company.findUnique({
      where: { id: u.companyId },
      select: { name: true },
    });
    return company?.name ?? null;
  }

  /** 中标通知书的落款（采购人）：带项目时取项目归属公司——与制作弹窗的预览同口径（预览也是项目
   *  归属公司优先、没有项目用登录人公司）。项目查不到或项目没有归属公司名时，项目这边不出任何值，
   *  回退登录人公司（独立编制入口、存量无归属项目都走这条），也就不过归属闸。
   *  要用项目归属公司之前先过归属闸（口径同 exportDocument 携 pmiProjectId：管理员全量、其余须同
   *  公司，跨公司 403）——落款是谁家公司不能由请求体随便指定。 */
  private async resolveNotificationLetterOwner(
    pmiProjectId: string | undefined,
    user?: { sub?: string },
  ): Promise<string | null> {
    const pid = pmiProjectId?.trim();
    if (pid) {
      const project = await this.prisma.projectManagementItem.findUnique({
        where: { id: pid },
        select: { companyName: true, companyId: true },
      });
      const projectCompany = project?.companyName?.trim();
      if (projectCompany) {
        await this.assertPmiInCompanyScope(pid, user, project);
        return projectCompany;
      }
    }
    return this.resolveOwnerCompanyName(user);
  }

  /** 草稿中的监督块四字段 → 租户替换令牌（未填字段不替换，保留模板原样） */
  private supervisionFromDraft(
    draft: Record<string, unknown> | undefined,
  ): SupervisionTokens {
    const pick = (key: string): string | undefined => {
      const v = draft?.[key];
      return typeof v === 'string' ? v : undefined;
    };
    return {
      department: pick('supervisionDepartment'),
      address: pick('supervisionAddress'),
      contact: pick('supervisionContact'),
      phone: pick('supervisionPhone'),
    };
  }

  private resolveTemplatePath(
    documentType: ExportTenderWriteDto['documentType'],
  ) {
    if (documentType === 'SINGLE_SOURCE') {
      return path.resolve(PROJECT_ROOT, SINGLE_SOURCE_TEMPLATE_FILE);
    }
    if (documentType === 'INQUIRY_PURCHASE') {
      return path.resolve(PROJECT_ROOT, INQUIRY_PURCHASE_TEMPLATE_FILE);
    }
    if (documentType === 'INTERNAL_BIDDING') {
      return path.resolve(PROJECT_ROOT, INTERNAL_BIDDING_TEMPLATE_FILE);
    }
    if (documentType === 'INVITED_BIDDING') {
      return path.resolve(PROJECT_ROOT, INVITED_BIDDING_TEMPLATE_FILE);
    }
    if (documentType === 'PUBLIC_BIDDING') {
      return path.resolve(PROJECT_ROOT, PUBLIC_BIDDING_TEMPLATE_FILE);
    }
    return path.resolve(PROJECT_ROOT, COMPETITIVE_NEGOTIATION_TEMPLATE_FILE);
  }

  private resolveDownloadFileName(
    documentType: ExportTenderWriteDto['documentType'],
    projectName: string,
    projectCode?: string,
  ) {
    const trimmedName = projectName.trim();
    let typeLabel: string;
    if (documentType === 'SINGLE_SOURCE') {
      typeLabel = '直接采购文件';
    } else if (documentType === 'INQUIRY_PURCHASE') {
      typeLabel = '询比采购文件';
    } else if (documentType === 'INTERNAL_BIDDING') {
      typeLabel = '竞价采购文件';
    } else if (documentType === 'INVITED_BIDDING') {
      // 邀请招标（2026-12-16，术语基线第 3.3 节）：采购人发出的项目文件叫「招标文件」——
      // 文件名带方式名与公开招标的「招标文件」区分；旧「邀请招标采购文件」不再使用
      typeLabel = '邀请招标文件';
    } else if (documentType === 'PUBLIC_BIDDING') {
      // 公开招标（2026-11-20）：法定名「招标文件」（tenderDocumentLabel 同口径）
      typeLabel = '招标文件';
    } else {
      // 谈判采购（2026-12-16，术语基线第 3.3 节）：「谈判文件」→「谈判采购文件」
      typeLabel = '谈判采购文件';
    }

    // 统一命名：{项目编号}-{项目名称}-{文件类型}-系统导出版-{YYYYMMDDHHmm 北京时间}.docx
    // （2026-11-12 用户裁定：系统导出件与手工/盖章版以「系统导出版+分钟级时间」区分）
    return buildStandardFileName({
      code: projectCode,
      name: trimmedName,
      docType: typeLabel,
      tag: '系统导出版',
      dateSuffix: beijingMinuteStamp(),
    });
  }

  /** 草稿评分快照解析：v2 直用 / 旧四列懒迁移 / 畸形拒识 */
  resolveDraftScoringSnapshot(answers: Record<string, unknown>): ScoringStandardSnapshot | null {
    return draftScoringToSnapshot((answers as { scoringItems?: unknown }).scoringItems);
  }

  /** PMI 归属闸（审查 I-1，2026-12-01）：pmiProjectId 由前端携带，裸读会让 A 公司 staff 把
   *  B 公司评分标准渲染进 docx。口径照抄 BidCompanyScopeGuard——admin 全量放行；其余仅限
   *  PMI.companyId === 登录人 companyId，任一侧为 null（存量无归属 / 账号未挂公司）即 403。
   *  本端点类级 @Roles 只放 leader/admin/staff，故不设守卫里「供应商/专家走既有授权」的旁路。
   *  无登录上下文（user/sub 缺省）跳过校验放行——该分支在守卫之后理论不可达，留 warn 排查。 */
  private async assertPmiInCompanyScope(
    pmiProjectId: string,
    user?: { sub?: string },
    loadedPmi?: { companyId: string | null } | null,
  ): Promise<void> {
    if (!user?.sub) {
      this.logger.warn(`PMI 归属校验缺登录上下文，跳过校验（pmiProjectId=${pmiProjectId}）`);
      return;
    }
    const me = await this.prisma.user.findUnique({
      where: { id: user.sub },
      select: { companyId: true, role: true },
    });
    if (me?.role === 'admin') return;
    const pmi = loadedPmi !== undefined
      ? loadedPmi
      : await this.prisma.projectManagementItem.findUnique({
          where: { id: pmiProjectId },
          select: { companyId: true },
        });
    if (me?.companyId && pmi?.companyId === me.companyId) return;
    throw new ForbiddenException({
      error: '该项目不属于本公司',
      code: 'COMPANY_SCOPE_FORBIDDEN',
    });
  }

  /** PMI 权威评分快照：按 (projectManagementItemId, round) 只查不建解析 BP（幽灵 BP 防呆），
   *  读 BidScoreItem+Points 归一快照；无 BP/无评分项 snapshot 为 null（回退草稿）。
   *  bpId 一并返回（导出指纹记录复用，免二次查询；无 BP 为 null）。
   *  读评分项前先过归属闸（登录人公司 vs PMI 归属，跨公司 403）。
   *  排序与评分标准页面读路径 listScoreItems 同口径（类目法定序：资格→响应→商务→技术→价格，
   *  同类目按创建序）——导出的法定文书与屏上同序，而非裸创建序。 */
  async tryLoadScoringSnapshotFromPmi(
    pmiProjectId: string,
    round: number,
    user?: { sub?: string },
  ): Promise<{ snapshot: ScoringStandardSnapshot | null; bpId: string | null }> {
    const bp = await this.prisma.bidProject.findFirst({
      where: { projectManagementItemId: pmiProjectId, round },
      select: { id: true },
    });
    if (!bp) return { snapshot: null, bpId: null };
    await this.assertPmiInCompanyScope(pmiProjectId, user);
    const items = await this.prisma.bidScoreItem.findMany({
      where: { projectId: bp.id },
      orderBy: [{ category: 'asc' }, { createdAt: 'asc' }],
      include: { points: { orderBy: [{ seq: 'asc' }, { createdAt: 'asc' }] } },
    });
    if (!items.length) return { snapshot: null, bpId: bp.id };
    return {
      bpId: bp.id,
      snapshot: {
        items: items.map((it) => ({
          category: it.category,
          name: it.name,
          maxScore: Number(it.maxScore),
          scoringCriteria: it.scoringCriteria ?? undefined,
          evidenceHint: it.evidenceHint ?? undefined,
          points: (it.points ?? []).map((p) => ({
            name: p.name,
            fullScore: Number(p.fullScore),
            evidenceHint: p.evidenceHint ?? undefined,
            remark: p.remark ?? undefined,
            objective: p.objective,
          })),
        })),
      },
    };
  }

  /** 导出闸（四评分必填类型）：快照口径——未填/不完整均拦，报文取首条校验问题。
   *  响应体同时带 message 键：Nest 以 response.message 推导异常自身的 message（对象式
   *  响应缺省落到类名 'Bad Request'）；对外 JSON 由过滤器按 {code, error} 取值，不受影响。 */
  assertExportScoringReady(snapshot: ScoringStandardSnapshot | null): void {
    if (!snapshot || !hasMeaningfulScoringSnapshot(snapshot)) {
      const error =
        '综合评分法的评分标准未填写：请在「评标（审）程序和评定成交的标准」章节填写评分标准后再导出';
      throw new BadRequestException({ error, code: 'SCORING_NOT_FILLED', message: error });
    }
    const verdict = validateScoringSnapshot(snapshot);
    if (!verdict.ok) {
      const error = `评分标准不完整，暂不能导出：${verdict.problems[0].message}`;
      throw new BadRequestException({ error, code: 'SCORING_NOT_FILLED', message: error });
    }
  }

  async exportDocument(dto: ExportTenderWriteDto, user?: { sub?: string }) {
    // 导出指纹记录上下文（四评分必填类型 + PMI 已关联 BP 时填充；见 PMI 权威覆写块）
    let exportBpId: string | null = null;
    let exportSnapshot: ScoringStandardSnapshot | null = null;
    // 四评分必填类型（评审方法固定综合评分法）：询比 v2 2026-10-29 裁定「导出前拦截」，
    // 2026-11-24 用户裁定扩面邀请招标/公开招标/谈判采购。
    // 2026-12-01 一体化：
    // ① PMI 权威优先——弹窗导出携带 pmiProjectId 时解析 BP 读 BidScoreItem 覆写
    //    answers.scoringItems（后续模板提取同源）；解析不到回退草稿快照。
    //    仅四类型生效（同日裁量 B 收口）：竞价等非综合评分法文件即使携带 pmiProjectId
    //    也不查 BP、不覆写——其评分表对空快照保持原样。
    //    读评分项前过 PMI 归属闸（登录人公司 vs PMI 归属，跨公司 403 COMPANY_SCOPE_FORBIDDEN）。
    // ② 闸门由「有效行非空」升级为快照三闸（未填 / 打分类满分合计≠100 / 得分点未配满 /
    //    通过性满分非 0 均拦），与评分标准编制页同校验同文案。
    // 前端 /tender-write、项目管理内嵌导出与审查流三处均有同口径闸门与友好提示，
    // 此处为兜底（API 直调 / 审查链路漏改时也拦得住），防止不完整的法定文件流出。
    if (
      dto.documentType === 'INQUIRY_PURCHASE' ||
      dto.documentType === 'INVITED_BIDDING' ||
      dto.documentType === 'PUBLIC_BIDDING' ||
      dto.documentType === 'COMPETITIVE_NEGOTIATION'
    ) {
      if (dto.pmiProjectId) {
        const authoritative = await this.tryLoadScoringSnapshotFromPmi(dto.pmiProjectId, dto.round ?? 1, user);
        if (authoritative.snapshot) {
          (dto.answers as Record<string, unknown>).scoringItems = authoritative.snapshot.items;
        }
        // 导出指纹上下文（2026-12-07 用户裁定：导出后只改评分标准 → 开标/启动评标硬拦）：
        // 成功生成文档时把本次写入文件的评分标准快照指纹落库（见下方 docxBuffer 生成后）
        exportBpId = authoritative.bpId;
        exportSnapshot = authoritative.snapshot;
      }
      this.assertExportScoringReady(this.resolveDraftScoringSnapshot(dto.answers as Record<string, unknown>));
    }

    // 邀请/公开招标（2026-11-24 用户裁定）：评标方法固定综合评分法——问卷已无选择器，
    // 此处对存量草稿的旧值（最低评标价法/空）强制归一，防旧草稿静默导出异方法
    if (dto.documentType === 'INVITED_BIDDING' || dto.documentType === 'PUBLIC_BIDDING') {
      (dto.answers as Record<string, unknown>).evaluationMethod = '综合评分法';
    }

    const templatePath = this.resolveTemplatePath(dto.documentType);
    const exists = await fs
      .access(templatePath)
      .then(() => true)
      .catch(() => false);

    if (!exists) {
      throw new NotFoundException(`Template not found: ${templatePath}`);
    }

    const originalBuffer = await fs.readFile(templatePath);
    const zip = await JSZip.loadAsync(originalBuffer);
    const documentXml = await zip.file('word/document.xml')?.async('string');

    if (!documentXml) {
      throw new NotFoundException(
        'Invalid DOCX template: missing word/document.xml',
      );
    }

    // 显式占位符填充（2026-10-09 二期）：{{采购人名称}}/{{监督X}} 按当前用户公司与答案填入
    const ownerCompanyName = await this.resolveOwnerCompanyName(user);
    const supervisionTokens = this.supervisionFromDraft(
      dto.answers as Record<string, unknown>,
    );
    const tenantPlan = buildTenantPlaceholderReplacements(
      ownerCompanyName,
      supervisionTokens,
    );
    // 封面项目编号（2026-11-12）：项目名称下方裸编号；独立页无项目上下文置空
    const coverCodePlan = buildCoverProjectCodeReplacements(dto.projectCode);

    // 安全网先于渲染（2026-12-07 修复，见 renderTemplateWithTenantNet）：
    // 对已渲染文档跑固定串安全网会把用户填的值当模板固定串二次替换
    let tenantedXml: string;

    if (dto.documentType === 'SINGLE_SOURCE') {
      tenantedXml = renderTemplateWithTenantNet(
        documentXml,
        [
          ...buildSingleSourceReplacementPlan(dto.answers as SingleSourceAnswers),
          ...tenantPlan,
          ...coverCodePlan,
        ],
        ownerCompanyName,
        supervisionTokens,
      );
    } else if (dto.documentType === 'INQUIRY_PURCHASE') {
      tenantedXml = renderTemplateWithTenantNet(
        documentXml,
        [
          ...buildInquiryPurchaseReplacementPlan(
            dto.answers as InquiryPurchaseAnswers,
          ),
          ...tenantPlan,
          ...coverCodePlan,
        ],
        ownerCompanyName,
        supervisionTokens,
      );
    } else if (
      dto.documentType === 'INTERNAL_BIDDING' ||
      dto.documentType === 'INVITED_BIDDING' ||
      dto.documentType === 'PUBLIC_BIDDING'
    ) {
      tenantedXml = renderTemplateWithTenantNet(
        documentXml,
        [
          ...buildInternalBiddingReplacementPlan(
            dto.answers as InternalBiddingAnswers,
            // 时间／地点行未填提示按方式出词（2026-12-16）：竞价「开启」，招标「开标」
            { tenderType: dto.documentType },
          ),
          ...tenantPlan,
          ...coverCodePlan,
        ],
        ownerCompanyName,
        supervisionTokens,
      );
    } else {
      tenantedXml = renderTemplateWithTenantNet(
        documentXml,
        [
          ...buildCompetitiveNegotiationReplacementPlan(
            dto.answers as CompetitiveNegotiationAnswers,
          ),
          ...tenantPlan,
          ...coverCodePlan,
        ],
        ownerCompanyName,
        supervisionTokens,
      );
    }

    zip.file('word/document.xml', tenantedXml);

    const docxBuffer = await zip.generateAsync({ type: 'nodebuffer' });

    // 导出指纹落库（2026-12-07 用户裁定）：文档成功生成即记录本次写入文件的评分标准指纹——
    // 开标/启动评标硬闸据此拦「导出后评分标准又被改」（SCORING_EXPORT_STALE），重导出即刷新。
    // 只改备注不算不一致（remark 不入指纹）；无 BP（全局台导出）无处落键，自然不设闸
    if (exportBpId) {
      await recordScoringExportFingerprint(this.prisma, exportBpId, exportSnapshot);
    }
    const docxFileName = this.resolveDownloadFileName(
      dto.documentType,
      (dto.answers.projectName as string) ?? '',
      dto.projectCode,
    );

    // PDF 版（2026-11-12）：LibreOffice 转换；服务器未装/转换失败回退 docx（format 标记实际产物）
    if (dto.format === 'pdf') {
      const pdf = await convertOfficeToPdf(
        docxBuffer,
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        docxFileName,
      );
      if (pdf) {
        return { buffer: pdf.buffer, fileName: pdf.fileName, mimeType: 'application/pdf', format: 'pdf' as const };
      }
      return { buffer: docxBuffer, fileName: docxFileName, mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', format: 'docx' as const };
    }

    return {
      buffer: docxBuffer,
      fileName: docxFileName,
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      format: 'docx' as const,
    };
  }

  async importAutofill(
    documentType: string,
    files: Array<{ buffer: Buffer; originalname: string }>,
  ): Promise<ImportAutofillResult> {
    const { fields: fieldDefs, label: documentTypeLabel } =
      getFieldDefsForDocumentType(documentType);
    return this.runImportAutofillCore(documentType, fieldDefs, documentTypeLabel, files);
  }

  /** 公告导入识别（2026-11-03）：与采购文件同链路（解析→LLM→逐字段置信度），
   *  字段表按（公告类别 × 采购方式）取四套变体，口径同前端 getAnnouncementFields。 */
  async announcementImportAutofill(
    category: string,
    tenderType: string,
    files: Array<{ buffer: Buffer; originalname: string }>,
  ): Promise<ImportAutofillResult> {
    const { fields: fieldDefs, label } = getFieldDefsForAnnouncement(category, tenderType);
    // documentType 仅作结果回显标识；公告场景用「类别:方式」复合串（前端只消费 files/fields）
    return this.runImportAutofillCore(
      `${category}:${tenderType}`,
      fieldDefs,
      label,
      files,
      buildAnnouncementMappingGuidance(category),
    );
  }

  private async runImportAutofillCore(
    documentType: string,
    fieldDefs: ReturnType<typeof getFieldDefsForDocumentType>['fields'],
    documentTypeLabel: string,
    files: Array<{ buffer: Buffer; originalname: string }>,
    /** 附加提示词（公告场景：字段语义映射指引；采购文件场景缺省为空） */
    extraGuidance = '',
  ): Promise<ImportAutofillResult> {
    const allowedKeys = new Set(fieldDefs.map((f) => f.key));

    // 1. Parse each file independently
    const fileResults: ImportAutofillFileResult[] = [];
    const parsedTexts: { name: string; text: string }[] = [];

    for (const file of files) {
      try {
        const parsed = await parseUploadedFile(file.buffer, file.originalname, this.ocrService);
        fileResults.push({
          name: file.originalname,
          type: file.originalname.split('.').pop()?.toLowerCase() ?? '',
          status: 'parsed',
        });
        parsedTexts.push(parsed);
      } catch (err) {
        const msg =
          err instanceof Error
            ? err.message
            : `文件"${file.originalname}"解析失败。`;
        const ext = file.originalname.split('.').pop()?.toLowerCase() ?? '';
        fileResults.push({
          name: file.originalname,
          type: ext,
          status: ext === 'doc' ? 'unsupported' : 'failed',
          message: msg,
        });
      }
    }

    // 2. If no files parsed, return early
    if (parsedTexts.length === 0) {
      return {
        documentType: documentType as ImportAutofillResult['documentType'],
        files: fileResults,
        fields: fieldDefs.map((f) => ({
          key: f.key,
          label: f.label,
          sectionKey: f.sectionKey,
          sectionTitle: f.sectionTitle,
          status: 'not_found' as const,
          value: '',
          confidence: 0,
        })),
      };
    }

    // 3. Call DeepSeek
    const systemPrompt =
      buildImportAutofillSystemPrompt(documentTypeLabel, fieldDefs) + extraGuidance;
    const userPrompt = buildImportAutofillUserPrompt(parsedTexts);

    let rawJson: unknown;
    try {
      rawJson = await this.aiService.chatJson(systemPrompt, userPrompt, 0.2);
    } catch (err) {
      throw new BadRequestException(this.describeLlmFailure(err));
    }

    // 4. Parse and validate AI response
    this.logger.log(`AI raw response (first 500 chars): ${JSON.stringify(rawJson).slice(0, 500)}`);
    const fieldResults = parseAiImportResponse(rawJson, allowedKeys, fieldDefs);
    this.logger.log(`Parsed ${fieldResults.length} fields: ${fieldResults.filter(f => f.status !== 'not_found').length} recognized/low_confidence`);

    return {
      documentType: documentType as ImportAutofillResult['documentType'],
      files: fileResults,
      fields: fieldResults,
    };
  }

  /** LLM 失败的中文友好描述（2026-11-03 DeepSeek 503 抖动实录）：上游繁忙给出明确指引，
   *  不把英文原文直接甩给用户；其余错误保留原始信息便于排障。 */
  private describeLlmFailure(err: unknown): string {
    const msg = err instanceof Error ? err.message : String(err ?? '');
    if (/503|too busy|service_unavailable|ServiceUnavailable/i.test(msg)) {
      return 'AI 服务当前繁忙（供应商过载），已自动多次重试仍失败——请稍等片刻后点击"重新上传"再试。';
    }
    if (/429|rate.?limit/i.test(msg)) {
      return 'AI 服务限流中，请稍等片刻后点击"重新上传"再试。';
    }
    if (/timeout|aborted|ECONN|network|fetch failed/i.test(msg)) {
      return 'AI 服务连接超时或不可达，请检查网络后点击"重新上传"再试。';
    }
    return `AI 分析失败：${msg || '请稍后重试。'}`;
  }

  async exportAnnouncement(dto: ExportAnnouncementDto, user?: { sub?: string }) {
    // 入口清洗替换符（2026-10-15 实录）：草稿值可能来自早前 AI 自动填充/OCR 坏字节，
    // 含 U+FFFD 即公告乱码——LlmService 出口已根修，此处兜底覆盖存量草稿与手输
    const { tenderType, category } = dto;
    const draft = Object.fromEntries(
      Object.entries(dto.draft ?? {}).map(([k, v]) => [
        k,
        typeof v === 'string' ? stripMojibake(v) : v,
      ]),
    ) as Record<string, unknown>;

    // 2026-11-12 用户裁定（流程互换）：谈判采购发布公告（模板=邀请招标公告改造）；
    // 邀请招标/直接采购改走供应商邀请，不发布采购公告——后端防线堵 API 直发
    if (category === 'procurement_document' && (tenderType === 'INVITED_BIDDING' || tenderType === 'SINGLE_SOURCE')) {
      throw new BadRequestException({
        error: '该采购方式不发布采购公告：应通过供应商邀请（定向采购邀请书 + 回执）组织，供应商接受邀请后自动纳入投标项目',
        code: 'INVITED_NO_PROCUREMENT_NOTICE',
      });
    }

    let templatePath: string;
    let replacementPlan: ReturnType<typeof buildFailedBidAnnouncementPlan>;
    let typeLabel: string;

    if (category === 'procurement_document') {
      if (tenderType === 'SINGLE_SOURCE') {
        templatePath = path.resolve(
          PROJECT_ROOT,
          SINGLE_SOURCE_ANNOUNCEMENT_TEMPLATE_FILE,
        );
        replacementPlan = buildSingleSourceAnnouncementPlan(
          draft as Record<string, string>,
        );
        typeLabel = '直接采购公告';
      } else if (tenderType === 'INTERNAL_BIDDING') {
        templatePath = path.resolve(
          PROJECT_ROOT,
          INTERNAL_BIDDING_ANNOUNCEMENT_TEMPLATE_FILE,
        );
        replacementPlan = buildInternalBiddingAnnouncementPlan(
          draft as Record<string, string>,
          { tenderType },
        );
        typeLabel = '竞价采购公告';
      } else if (tenderType === 'COMPETITIVE_NEGOTIATION') {
        // 2026-11-12 用户裁定（流程互换）：谈判采购发布公告——模板=邀请招标公告改造
        // （术语适配：邀请招标→谈判采购），占位符与替换计划完全复用
        templatePath = path.resolve(
          PROJECT_ROOT,
          COMPETITIVE_NEGOTIATION_ANNOUNCEMENT_TEMPLATE_FILE,
        );
        replacementPlan = buildInvitedBiddingAnnouncementPlan(
          draft as Record<string, string>,
          { tenderType },
        );
        typeLabel = '谈判采购公告';
      } else if (tenderType === 'INQUIRY_PURCHASE') {
        templatePath = path.resolve(
          PROJECT_ROOT,
          INQUIRY_PURCHASE_ANNOUNCEMENT_TEMPLATE_FILE,
        );
        // 询比采购公告字段与谈判/竞价采购公告完全一致，复用同一替换计划
        replacementPlan = buildInvitedBiddingAnnouncementPlan(
          draft as Record<string, string>,
          { tenderType },
        );
        typeLabel = '询比采购公告';
      } else if (tenderType === 'PUBLIC_BIDDING') {
        // 公开招标（2026-11-20）：公告公示组织（供应商邀请仅邀请招标/直接采购两方式）——
        // 模板克隆自邀请招标公告（招标人口吻），替换计划完全复用；原 INVITED_BIDDING
        // 分支在 2026-11-12 硬闸（INVITED_NO_PROCUREMENT_NOTICE）之下不可达，就此让位。
        // 工期节标签编号 4、（模板节序：3、资格审查方式在前——2026-11-23 节标签前置修复）
        templatePath = path.resolve(
          PROJECT_ROOT,
          PUBLIC_BIDDING_ANNOUNCEMENT_TEMPLATE_FILE,
        );
        replacementPlan = buildInvitedBiddingAnnouncementPlan(
          draft as Record<string, string>,
          { scheduleLabelNo: '4', tenderType },
        );
        // 公告名称「公开招标公告」（2026-11-24 用户裁定，导出文件名同款）；docx 文书
        // 内部标题仍「招标公告」法定口吻（2026-11-20 裁定）——两面对象不同
        typeLabel = '公开招标公告';
      } else {
        // INVITED_BIDDING/SINGLE_SOURCE 已被上方硬闸拦截，此处不可达（保留兜底防枚举漂移）
        templatePath = path.resolve(
          PROJECT_ROOT,
          INVITED_BIDDING_ANNOUNCEMENT_TEMPLATE_FILE,
        );
        replacementPlan = buildInvitedBiddingAnnouncementPlan(
          draft as Record<string, string>,
          { tenderType },
        );
        typeLabel = '邀请招标公告';
      }
    } else if (category === 'failed_bid') {
      templatePath = path.resolve(
        PROJECT_ROOT,
        FAILED_BID_ANNOUNCEMENT_TEMPLATE_FILE,
      );
      replacementPlan = buildFailedBidAnnouncementPlan(
        draft as Record<string, string>,
        { tenderType },
      );
      typeLabel = '流标公告';
    } else if (category === 'winning_bid') {
      templatePath = path.resolve(
        PROJECT_ROOT,
        WINNING_BID_ANNOUNCEMENT_TEMPLATE_FILE,
      );
      replacementPlan = buildWinningBidAnnouncementPlan(
        draft as Record<string, string>,
        { tenderType },
      );
      typeLabel = '中标公告';
    } else if (category === 'change_notice') {
      // 变更公告（2026-11-11 变更体系）：开标时间等信息变更的对外公告，轮次对齐 SCM0003；
      // 第四节时间行按方式取词（2026-12-16，基线第 8 节）——非招标「开启时间」、直接采购「商谈时间」
      templatePath = path.resolve(
        PROJECT_ROOT,
        CHANGE_NOTICE_ANNOUNCEMENT_TEMPLATE_FILE,
      );
      replacementPlan = buildChangeNoticeAnnouncementPlan(
        draft as Record<string, string>,
        { tenderType },
      );
      typeLabel = '变更公告';
    } else if (category === 'addendum') {
      templatePath = path.resolve(
        PROJECT_ROOT,
        ADDENDUM_ANNOUNCEMENT_TEMPLATE_FILE,
      );
      replacementPlan = buildAddendumAnnouncementPlan(
        draft as Record<string, string>,
        { tenderType },
      );
      typeLabel = '补遗公告';
    } else {
      throw new BadRequestException(`Unknown announcement category: ${category}`);
    }

    const exists = await fs
      .access(templatePath)
      .then(() => true)
      .catch(() => false);

    if (!exists) {
      throw new NotFoundException(`Template not found: ${templatePath}`);
    }

    const originalBuffer = await fs.readFile(templatePath);
    const zip = await JSZip.loadAsync(originalBuffer);
    const documentXml = await zip.file('word/document.xml')?.async('string');

    if (!documentXml) {
      throw new NotFoundException(
        'Invalid DOCX template: missing word/document.xml',
      );
    }

    // For winning_bid, dynamically adjust the bidder table rows.
    // 2026-12-08 修复（八家只出三家的根因）：模板占位符被拆成多个 run（{{、投标单位3、}}
    // 各自独立），扩行按完整占位符 indexOf 定位 <w:tr>——在合并前的原始 XML 上永远找不到，
    // >3 家的扩行自此机制上线起从未生效（静默 return 原模板 3 行）。先 mergeSplitPlaceholders
    // 再扩行（渲染管线 renderTemplateXml 首步亦做同款合并，重复调用幂等）
    let xmlToRender = documentXml;
    if (category === 'winning_bid') {
      xmlToRender = this.adjustWinningBidTableRows(
        mergeSplitPlaceholders(xmlToRender),
        draft as Record<string, string>,
      );
    }

    // 显式占位符填充（2026-10-09 二期）：公司名/监督块按当前用户公司与公告草稿填入。
    // 安全网先于渲染（2026-12-07 修复，见 renderTemplateWithTenantNet）：此前「先渲染
    // 后安全网」把用户填的值当模板固定串二次替换——联系人=王先生时被监督人值整段
    // 覆盖（联系/监督串位）、监督人/电话含固定串时尾元素重复（xxx、yyy、yyy）
    const ownerCompanyName = await this.resolveOwnerCompanyName(user);
    const supervisionTokens = this.supervisionFromDraft(dto.draft);
    const updatedXml = renderTemplateWithTenantNet(
      xmlToRender,
      [
        ...replacementPlan,
        ...buildTenantPlaceholderReplacements(ownerCompanyName, supervisionTokens),
      ],
      ownerCompanyName,
      supervisionTokens,
    );
    // 公告模板标题段为「{{项目名称}}采购」——项目名以「采购」结尾时拼出「采购采购」
    // （如「便携式全液压岩心钻机（800型）采购」）。渲染后全文归一；公告正文不存在
    // 合法的连续「采购采购」，采购文件导出走另一路径（144-166 行）不受影响。
    const normalizedXml = updatedXml.replace(/采购采购+/g, '采购');
    zip.file('word/document.xml', normalizedXml);

    // 统一命名：{项目编号}-{项目名称}-{公告类型}-{YYYYMMDD}.docx
    const projectName = (draft as Record<string, string>).projectName?.trim();
    const fileName = buildStandardFileName({
      code: dto.projectCode,
      name: projectName,
      docType: typeLabel,
    });

    return {
      buffer: await zip.generateAsync({ type: 'nodebuffer' }),
      fileName,
    };
  }

  /**
   * 生成公告 docx（复用 exportAnnouncement）并用 mammoth 提取公告全文文本。
   * 供项目管理「公告制作与发布」向导调用：正文用全文、docx 上传到 PUBLIC_ANNOUNCEMENT 阶段。
   */
  async buildAnnouncementWithContent(
    dto: ExportAnnouncementDto,
    user?: { sub?: string },
  ): Promise<{
    buffer: Buffer;
    fileName: string;
    textContent: string;
    /** 正文 HTML（表格保结构，2026-10-19）：发布向导正文优先取此值；
     *  提取失败为空串，前端回退 textContent 纯文本路径 */
    contentHtml: string;
  }> {
    const { buffer, fileName } = await this.exportAnnouncement(dto, user);
    let textContent = '';
    try {
      const mammothResult = await mammoth.extractRawText({ buffer });
      textContent = mammothResult.value || '';
    } catch (e) {
      this.logger.warn(
        `buildAnnouncementWithContent: mammoth 提取全文失败 ${(e as Error).message}`,
      );
    }
    // 正文兜底归一：模板标题段已去除硬编码「采购」，此处再兜一层跨 run 拼接出的
    // 「采购采购」（docx XML 层的归一见 exportAnnouncement，正则抓不到跨 run 重复，
    // 提取为纯文本后可稳定归一）。
    textContent = textContent.replace(/采购采购+/g, '采购');
    // 正文 HTML：convertToHtml 保留表格结构（extractRawText 会把表格拆成逐格
    // 竖排段落 → 门户「表格内容缺失」），归一与落款右对齐在 util 内完成
    let contentHtml = '';
    try {
      contentHtml = await extractAnnouncementContentHtml(buffer);
    } catch (e) {
      this.logger.warn(
        `buildAnnouncementWithContent: mammoth 提取正文 HTML 失败 ${(e as Error).message}`,
      );
    }
    return { buffer, fileName, textContent, contentHtml };
  }

  /**
   * Dynamically adjust the bidder table rows in the winning bid DOCX template.
   * - Template has 3 data rows (第一名, 第二名, 第三名).
   * - If fewer bidders: remove extra empty rows.
   * - If more bidders: clone the 3rd row and inject additional rows.
   */
  private adjustWinningBidTableRows(
    xml: string,
    draft: Record<string, string>,
  ): string {
    // Count bidders
    let bidderCount = 0;
    for (let i = 1; i <= 20; i++) {
      const name = draft[`bidder${i}Name`] ?? '';
      const price = draft[`bidder${i}Price`] ?? '';
      if (name.trim() || price.trim()) {
        bidderCount = i;
      }
    }

    if (bidderCount <= 3 && bidderCount > 0) {
      // No structural changes needed — placeholders will be filled/emptied by replacement plan
      // But if fewer than 3, we should delete empty rows to avoid blank rows
      if (bidderCount < 3) {
        // Delete rows for missing bidders (from 3rd row down to bidderCount+1)
        for (let i = 3; i > bidderCount; i--) {
          xml = this.deleteBidderRow(xml, i);
        }
      }
      return xml;
    }

    if (bidderCount > 3) {
      // Get the 3rd row XML as a template for cloning
      const thirdRowXml = this.extractBidderRow(xml, 3);
      if (!thirdRowXml) return xml;

      // Insert additional rows after the 3rd row
      const rankLabels = ['第一名', '第二名', '第三名', '第四名', '第五名', '第六名', '第七名', '第八名', '第九名', '第十名'];
      const insertAfter = this.findBidderRowEnd(xml, 3);
      if (insertAfter === -1) return xml;

      const additionalRows: string[] = [];
      for (let i = 4; i <= bidderCount; i++) {
        const rank = rankLabels[i - 1] ?? `第${i}名`;
        const row = thirdRowXml
          .replace('第三名', rank)
          .replace('{{投标单位3}}', `{{投标单位${i}}}`)
          .replace('{{报价3}}', `{{报价${i}}}`);
        additionalRows.push(row);
      }

      return xml.substring(0, insertAfter) + additionalRows.join('') + xml.substring(insertAfter);
    }

    return xml;
  }

  /** Extract the full <w:tr>...</w:tr> for the Nth bidder data row (1-indexed) */
  private extractBidderRow(xml: string, rowIdx: number): string | null {
    // The bidder rows contain {{投标单位N}} placeholders
    const placeholder = `{{投标单位${rowIdx}}}`;
    const placeholderPos = xml.indexOf(placeholder);
    if (placeholderPos === -1) return null;

    // Find the <w:tr> containing this placeholder
    let trStart = -1;
    for (let i = placeholderPos; i >= 0; i--) {
      // 2026-12-08 修复：'<w:tr' 是 5 个字符——此前照抄 '<w:p'（4 字符）写法取 i+4 永远是 '<w:t'，
      // 行定位从未命中，>3 家扩行静默失效（八家只出三家实录）
      if (xml.substring(i, i + 5) === '<w:tr' && (xml[i + 5] === ' ' || xml[i + 5] === '>')) {
        trStart = i;
        break;
      }
    }
    if (trStart === -1) return null;

    const trEnd = xml.indexOf('</w:tr>', trStart);
    if (trEnd === -1) return null;

    // '</w:tr>' 长 7——此前照抄 '</w:p>' 的 +6 截掉 '>'，克隆行成残缺开标签（文档打不开）
    return xml.substring(trStart, trEnd + 7);
  }

  /** Find the end position (after </w:tr>) of the Nth bidder row */
  private findBidderRowEnd(xml: string, rowIdx: number): number {
    const placeholder = `{{投标单位${rowIdx}}}`;
    const placeholderPos = xml.indexOf(placeholder);
    if (placeholderPos === -1) return -1;

    let trStart = -1;
    for (let i = placeholderPos; i >= 0; i--) {
      // 2026-12-08 修复：'<w:tr' 是 5 个字符——此前照抄 '<w:p'（4 字符）写法取 i+4 永远是 '<w:t'，
      // 行定位从未命中，>3 家扩行静默失效（八家只出三家实录）
      if (xml.substring(i, i + 5) === '<w:tr' && (xml[i + 5] === ' ' || xml[i + 5] === '>')) {
        trStart = i;
        break;
      }
    }
    if (trStart === -1) return -1;

    const trEnd = xml.indexOf('</w:tr>', trStart);
    if (trEnd === -1) return -1;

    return trEnd + 7;
  }

  /** Delete the Nth bidder data row from the XML */
  private deleteBidderRow(xml: string, rowIdx: number): string {
    const placeholder = `{{投标单位${rowIdx}}}`;
    const placeholderPos = xml.indexOf(placeholder);
    if (placeholderPos === -1) return xml;

    let trStart = -1;
    for (let i = placeholderPos; i >= 0; i--) {
      // 2026-12-08 修复：'<w:tr' 是 5 个字符——此前照抄 '<w:p'（4 字符）写法取 i+4 永远是 '<w:t'，
      // 行定位从未命中，>3 家扩行静默失效（八家只出三家实录）
      if (xml.substring(i, i + 5) === '<w:tr' && (xml[i + 5] === ' ' || xml[i + 5] === '>')) {
        trStart = i;
        break;
      }
    }
    if (trStart === -1) return xml;

    const trEnd = xml.indexOf('</w:tr>', trStart);
    if (trEnd === -1) return xml;

    return xml.substring(0, trStart) + xml.substring(trEnd + 7);
  }

  /**
   * Parses the "投标情况" table and extracts bidder names + prices.
   * Returns an array of { name, price } objects.
   */
  async importWinningBidFromBuffer(
    fileBuffer: Buffer,
    originalName?: string,
  ): Promise<Array<{ name: string; price: string }>> {
    const safeName = originalName || 'unknown.pdf';
    const ext = path.extname(safeName).toLowerCase();
    if (ext !== '.pdf') {
      throw new BadRequestException('请上传 PDF 格式的定标审批表文件。');
    }

    const pdfData = await pdfParse(fileBuffer);
    const text = pdfData.text;

    if (!text || text.length < 20) {
      throw new BadRequestException(
        '定标审批表文件未提取到足够文本内容，可能为扫描件。',
      );
    }

    return this.parseWinningBidFromText(text);
  }

  /**
   * Parse bidder names and review prices (评审报价) from the PDF text.
   * Supports two PDF text layouts:
   *   Format A (multi-line): "1\n公司名\n投标报价评审报价"
   *   Format B (single-line): "1公司名投标报价评审报价"
   * Extracts the second price (评审报价), not the first (投标报价).
   */
  private parseWinningBidFromText(
    text: string,
  ): Array<{ name: string; price: string }> {
    const result: Array<{ name: string; price: string }> = [];

    // Try two section patterns to find the bid table:
    // Pattern A: "投标情况" header (older format)
    // Pattern B: "投标人名称投标报价" table header (newer format)
    let sectionMatch = text.match(
      /投标情况\s*([\s\S]*?)(?=评标委员会意见|附件|$)/,
    );
    if (!sectionMatch) {
      // Fallback: find from "投标人名称" table header
      sectionMatch = text.match(
        /投标人名称[^]*?\n([\s\S]*?)(?=评标委员会意见|附件|流转意见|$)/,
      );
    }
    if (!sectionMatch) {
      this.logger.warn('未在PDF中找到投标情况表格');
      return result;
    }

    const section = sectionMatch[1];

    // Split into lines, strip empty ones
    const lines = section
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);

    // Format B: single-line entries
    // "1四川雏雁…140120.00136400.00"
    // Pattern: row number + non-digit chars (name) + two concatenated prices
    const singleLinePattern =
      /^(\d)([^\d]+?)(\d+\.\d{2})(\d+\.\d{2})$/;

    // Format A: multi-line (number on its own line)
    let i = 0;
    while (i < lines.length) {
      // Try Format B first: entire entry on one line
      const singleMatch = lines[i].match(singleLinePattern);
      if (singleMatch) {
        const name = singleMatch[2].trim();
        // Group 4 = second price = 评审报价
        const reviewPrice = singleMatch[4];
        if (name && reviewPrice) {
          result.push({ name, price: reviewPrice });
        }
        i++;
        continue;
      }

      // Format A: standalone row number on its own line
      if (/^\d+$/.test(lines[i])) {
        i++;
        // Collect company name lines (non-price lines)
        const nameParts: string[] = [];
        while (
          i < lines.length &&
          !/^\d+[\d.]+$/.test(lines[i]) &&
          !singleLinePattern.test(lines[i])
        ) {
          nameParts.push(lines[i]);
          i++;
        }
        const name = nameParts.join('').trim();

        // Collect price line
        if (i < lines.length && /^\d+[\d.]+$/.test(lines[i])) {
          const priceLine = lines[i];
          i++;

          // Extract the second price (评审报价) from concatenated format
          // "233600.00229000.00" → first=233600.00, second=229000.00
          const twoPricesMatch = priceLine.match(
            /(\d+\.\d{2})(\d+\.\d{2})$/,
          );
          const reviewPrice = twoPricesMatch
            ? twoPricesMatch[2]
            : '';

          if (name && reviewPrice) {
            result.push({ name, price: reviewPrice });
          }
        }
      } else {
        i++;
      }
    }

    this.logger.log(
      `Parsed ${result.length} bidders from PDF: ${result.map((b) => b.name + '=' + b.price).join(', ')}`,
    );

    return result;
  }

  /**
   * Extract notification letter fields from a 定标审批表 PDF.
   * Returns projectName, winnerName, winnerPrice.
   */
  async extractNotificationDataFromBuffer(
    fileBuffer: Buffer,
    originalName?: string,
  ): Promise<{
    projectName: string;
    winnerName: string;
    winnerPrice: string;
    department: string;
    controlPrice: string;
    extractedText: string;
  }> {
    const safeName = originalName || 'unknown.pdf';
    const ext = path.extname(safeName).toLowerCase();
    if (ext !== '.pdf') {
      throw new BadRequestException('请上传 PDF 格式的定标审批表文件。');
    }

    const pdfData = await pdfParse(fileBuffer);
    const text = pdfData.text;

    if (!text || text.length < 20) {
      throw new BadRequestException(
        '定标审批表文件未提取到足够文本内容，可能为扫描件。',
      );
    }

    // Extract bidders using existing logic
    const bidders = this.parseWinningBidFromText(text);
    const winnerName = bidders.length > 0 ? bidders[0].name : '';
    const winnerPrice = bidders.length > 0 ? bidders[0].price : '';

    const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);

    // --- Extract project name ---
    let projectName = '';

    // Pattern 1: Old format — "申请采购事项名称" label, value on the next line
    for (let i = 0; i < lines.length - 1; i++) {
      if (lines[i].includes('申请采购事项名称')) {
        projectName = lines[i + 1].trim();
        break;
      }
    }

    // Pattern 2: New format — project name appears before standalone "是"/"否"
    if (!projectName) {
      for (let i = 0; i < lines.length - 1; i++) {
        if (/^(是|否)$/.test(lines[i + 1])) {
          const candidate = lines[i];
          if (
            candidate.length >= 4 &&
            !/^(序号|定标|申请|是否|需求|日期|所属|拟采|经办|附件|备注|采购控制)/.test(
              candidate,
            )
          ) {
            projectName = candidate;
            break;
          }
        }
      }
    }

    // --- Extract 控制价 ---
    let controlPrice = '';
    for (let i = 0; i < lines.length - 1; i++) {
      if (lines[i].includes('采购控制价')) {
        const next = lines[i + 1].trim();
        if (/^\d+[\d.]*$/.test(next)) {
          controlPrice = next;
        }
        break;
      }
    }

    // --- Extract 需求部门 ---
    // The department is 1-2 lines right before the line containing "公开招标"
    let department = '';
    const methodLineIdx = lines.findIndex((l) => l.startsWith('公开招标'));
    if (methodLineIdx > 0) {
      let dept = lines[methodLineIdx - 1];
      // If previous line also looks like a department continuation (contains "/" or partial), join
      if (methodLineIdx >= 2 && lines[methodLineIdx - 2].includes('/')) {
        dept = lines[methodLineIdx - 2] + dept;
      }
      department = dept;
    }

    this.logger.log(
      `Extracted notification data: projectName="${projectName}", winnerName="${winnerName}", winnerPrice="${winnerPrice}", department="${department}", controlPrice="${controlPrice}"`,
    );

    return { projectName, winnerName, winnerPrice, department, controlPrice, extractedText: text };
  }

  /**
   * Generate a 中标通知书 DOCX from the notification letter template.
   */
  async exportNotificationLetter(
    dto: ExportNotificationLetterDto,
    user?: { sub?: string },
  ) {
    const templatePath = path.resolve(
      PROJECT_ROOT,
      NOTIFICATION_LETTER_TEMPLATE_FILE,
    );

    const exists = await fs
      .access(templatePath)
      .then(() => true)
      .catch(() => false);

    if (!exists) {
      throw new NotFoundException(`Template not found: ${templatePath}`);
    }

    const originalBuffer = await fs.readFile(templatePath);
    const zip = await JSZip.loadAsync(originalBuffer);
    const documentXml = await zip.file('word/document.xml')?.async('string');

    if (!documentXml) {
      throw new NotFoundException(
        'Invalid DOCX template: missing word/document.xml',
      );
    }

    const replacementPlan = buildNotificationLetterPlan(dto);
    // 显式占位符填充（2026-10-09 二期）：{{采购人名称}}（落款公司）——带项目取项目归属公司，否则取
    // 当前用户公司（见 resolveNotificationLetterOwner）。
    // 安全网先于渲染（2026-10-09 二期 + 2026-12-07 顺序修复，见 renderTemplateWithTenantNet）
    const ownerCompanyName = await this.resolveNotificationLetterOwner(dto.pmiProjectId, user);
    const tenantedXml = renderTemplateWithTenantNet(
      documentXml,
      [...replacementPlan, ...buildTenantPlaceholderReplacements(ownerCompanyName)],
      ownerCompanyName,
    );
    zip.file('word/document.xml', tenantedXml);

    // 统一命名：{项目编号}-{项目名称}-中标通知书-{YYYYMMDD}.docx
    const fileName = buildStandardFileName({
      code: dto.projectCode,
      name: dto.projectName,
      docType: '中标通知书',
    });

    return {
      buffer: await zip.generateAsync({ type: 'nodebuffer' }),
      fileName,
    };
  }

  /**
   * 生成《直接采购备案表》docx（集团采购管理办法 附件6）——项目管理 09 步骤
   * 「备案表编写」弹窗消费：渲染模板后由前端上传到 DIRECT_PURCHASE_FILING 阶段。
   */
  async buildDirectFiling(dto: ExportDirectFilingDto, user?: { sub?: string }) {
    const templatePath = path.resolve(PROJECT_ROOT, DIRECT_FILING_TEMPLATE_FILE);

    const exists = await fs
      .access(templatePath)
      .then(() => true)
      .catch(() => false);
    if (!exists) {
      throw new NotFoundException(`Template not found: ${templatePath}`);
    }

    const originalBuffer = await fs.readFile(templatePath);
    const zip = await JSZip.loadAsync(originalBuffer);
    const documentXml = await zip.file('word/document.xml')?.async('string');
    if (!documentXml) {
      throw new NotFoundException('Invalid DOCX template: missing word/document.xml');
    }

    // 显式占位符填充（2026-10-09 二期）：备案表 {{采购人名称}} 由其自身计划填
    // （purchaserName），此处只补监督占位符、跳过公司项防先到先得覆盖。
    // 安全网先于渲染（2026-10-09 二期 + 2026-12-07 顺序修复，见 renderTemplateWithTenantNet）
    const ownerCompanyName = await this.resolveOwnerCompanyName(user);
    const tenantedXml = renderTemplateWithTenantNet(
      documentXml,
      [
        ...buildDirectFilingPlan(dto),
        ...buildTenantPlaceholderReplacements(ownerCompanyName, undefined, false),
      ],
      ownerCompanyName,
    );
    zip.file('word/document.xml', tenantedXml);

    // 统一命名：{项目编号}-{项目名称}-直接采购备案表-{YYYYMMDD}.docx
    const fileName = buildStandardFileName({
      code: dto.projectCode,
      name: dto.projectName,
      docType: '直接采购备案表',
    });

    return {
      buffer: await zip.generateAsync({ type: 'nodebuffer' }),
      fileName,
    };
  }

  /** 生成《直接采购商谈报告》docx（2026-11-18）：开标确认面板第三区块表单 → 模板填充 */
  async buildDirectTalkReport(dto: ExportDirectTalkReportDto) {
    const templatePath = path.resolve(PROJECT_ROOT, '模板文件/直接采购评审报告模板.docx');
    const exists = await fs
      .access(templatePath)
      .then(() => true)
      .catch(() => false);
    if (!exists) {
      throw new NotFoundException(`Template not found: ${templatePath}`);
    }
    const originalBuffer = await fs.readFile(templatePath);
    const zip = await JSZip.loadAsync(originalBuffer);
    const documentXml = await zip.file('word/document.xml')?.async('string');
    if (!documentXml) {
      throw new NotFoundException('Invalid DOCX template: missing word/document.xml');
    }
    const ownerCompanyName = await this.resolveOwnerCompanyName({ sub: undefined });
    // 安全网先于渲染（2026-12-07 顺序修复，见 renderTemplateWithTenantNet）
    const tenantedXml = renderTemplateWithTenantNet(
      documentXml,
      [
        ...buildDirectTalkReportPlan(dto),
        ...buildTenantPlaceholderReplacements(ownerCompanyName, undefined, false),
      ],
      ownerCompanyName,
    );
    zip.file('word/document.xml', tenantedXml);
    const fileName = buildStandardFileName({
      code: dto.projectCode,
      name: dto.projectName,
      docType: '直接采购商谈报告',
    });
    return {
      buffer: await zip.generateAsync({ type: 'nodebuffer' }),
      fileName,
    };
  }

  /**
   * Generate 中标通知书台账 Excel by appending a row to the template.
   */
  async exportNotificationLedger(dto: ExportNotificationLetterDto) {
    const templatePath = path.resolve(
      PROJECT_ROOT,
      '模板文件/中标通知书台账.xlsx',
    );

    const exists = await fs
      .access(templatePath)
      .then(() => true)
      .catch(() => false);

    if (!exists) {
      throw new NotFoundException(`Template not found: ${templatePath}`);
    }

    const workbook = XLSX.read(readFileSync(templatePath), { type: 'buffer' });
    const sheetName = workbook.SheetNames[0];
    const worksheet = workbook.Sheets[sheetName];
    const data: unknown[][] = XLSX.utils.sheet_to_json(worksheet, {
      header: 1,
      defval: '',
    });

    // Find the first empty row (after header row 1 and existing data rows)
    let insertRow = 2; // data starts at row index 2 (0-based)
    for (let i = 2; i < data.length; i++) {
      const row = data[i];
      // Check if row has any non-empty cell in the first 11 columns
      const hasData = row
        .slice(0, 11)
        .some((cell) => cell !== '' && cell !== null && cell !== undefined);
      if (!hasData) {
        insertRow = i;
        break;
      }
      insertRow = i + 1;
    }

    // Format date: "2026.6.10" style from signatureDate (supports YYYY-MM-DD and YYYY年M月D日)
    let formattedDate = '';
    if (dto.signatureDate) {
      // Try Chinese format: "2026年6月10日"
      const chineseMatch = dto.signatureDate.match(/(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/);
      if (chineseMatch) {
        formattedDate = `${chineseMatch[1]}.${parseInt(chineseMatch[2], 10)}.${parseInt(chineseMatch[3], 10)}`;
      } else {
        const d = new Date(dto.signatureDate);
        if (!isNaN(d.getTime())) {
          formattedDate = `${d.getFullYear()}.${d.getMonth() + 1}.${d.getDate()}`;
        }
      }
    }

    // Auto-increment 序号
    const seqNo = insertRow - 1; // row 2 = seq 1, row 3 = seq 2, etc.

    // Build the row: 序号,时间,类别,项目,项目名称,中标人,需求部门,最高限价,中标金额（元）,采购方式,备注
    const newRow: unknown[] = [
      seqNo,
      formattedDate,
      dto.category || '',
      dto.project || '',
      dto.projectName || '',
      dto.winnerName || '',
      dto.department || '',
      dto.controlPrice ? parseFloat(dto.controlPrice) : '',
      dto.winnerPrice ? parseFloat(dto.winnerPrice) : '',
      dto.procurementMethod || '',
      dto.remark || '',
    ];

    data[insertRow] = newRow;

    // Rebuild worksheet from data
    const newWorksheet = XLSX.utils.aoa_to_sheet(data);

    // Copy column widths from original if available
    if (worksheet['!cols']) {
      newWorksheet['!cols'] = worksheet['!cols'];
    }

    workbook.Sheets[sheetName] = newWorksheet;

    const buffer = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
    const dateStr = new Date()
      .toISOString()
      .slice(0, 10)
      .replace(/-/g, '');
    const fileName = `中标通知书台账-${dateStr}.xlsx`;

    return { buffer, fileName };
  }

  /** Read ledger Excel and return data rows as JSON */
  async getNotificationLedger() {
    const templatePath = path.resolve(
      PROJECT_ROOT,
      '模板文件/中标通知书台账.xlsx',
    );

    if (!existsSync(templatePath)) {
      // Return empty ledger with default structure
      return [];
    }

    const workbook = XLSX.read(readFileSync(templatePath), { type: 'buffer' });
    const sheetName = workbook.SheetNames[0];
    const worksheet = workbook.Sheets[sheetName];
    const data: unknown[][] = XLSX.utils.sheet_to_json(worksheet, {
      header: 1,
      defval: '',
    });

    // Return only data rows (skip title row 0 and header row 1)
    const rows = data
      .slice(2)
      .filter((row) =>
        row.slice(0, 11).some((cell) => cell !== '' && cell !== null && cell !== undefined),
      );

    return rows;
  }

  /** Update ledger with edited rows and return the Excel buffer */
  async updateAndExportNotificationLedger(rows: unknown[][]) {
    const templatePath = path.resolve(
      PROJECT_ROOT,
      '模板文件/中标通知书台账.xlsx',
    );

    if (!existsSync(templatePath)) {
      throw new NotFoundException(`Template not found: ${templatePath}`);
    }

    const workbook = XLSX.read(readFileSync(templatePath), { type: 'buffer' });
    const sheetName = workbook.SheetNames[0];
    const worksheet = workbook.Sheets[sheetName];

    // Preserve title row (0) and header row (1)
    const titleRow: unknown[] = ['中标通知书台账', ...Array(13).fill('')];
    const headerRow: unknown[] = [
      '序号', '时间', '类别', '项目', '项目名称', '中标人',
      '需求部门', '最高限价', '中标金额（元）', '采购方式', '备注',
      '', '', '',
    ];

    const newData = [titleRow, headerRow, ...rows];
    const newWorksheet = XLSX.utils.aoa_to_sheet(newData);

    if (worksheet['!cols']) {
      newWorksheet['!cols'] = worksheet['!cols'];
    }

    workbook.Sheets[sheetName] = newWorksheet;

    const buffer = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
    const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const fileName = `中标通知书台账-${dateStr}.xlsx`;

    return { buffer, fileName };
  }
}
