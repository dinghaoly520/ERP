import { BadRequestException, ConflictException, ForbiddenException, HttpException, Injectable, InternalServerErrorException, Logger, NotFoundException, Optional, ServiceUnavailableException } from '@nestjs/common';
import { mkdir, readFile, unlink, writeFile, copyFile, access, stat, rename } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { createReadStream } from 'node:fs';
import JSZip = require('jszip');
import { Response } from 'express';
import { ResultStatus, SourceType, type Attachment, type Prisma } from '@prisma/client';
import { BID_DEADLINE_BEFORE_OPENING_MS, STAGE_LABEL } from '@water-erp/shared';
import { AiService, isDegradedFileAnalysis } from '../ai/ai.service';
import { parseFlexibleDate } from '../common/parse-date.util';
import { normalizeMultipartFilename } from '../common/filename-encoding.util';
import { formatLocalDate } from '../common/local-date-format.util';
import { assertAttachmentRules } from '../upload/attachment-rules';
import { generateProjectCode, generatePmiProjectCode, resolveHostedProjectCode, stageCodeFor } from '../common/project-code.util';
import type { AuthenticatedUser } from '../auth/auth.types';
import * as mammoth from 'mammoth';
import { convertDocxToHtml as convertDocxToHtmlPatched } from './docx/docx-to-html.converter';
import { htmlToDocxChildren } from './docx/html-to-docx.converter';
import { getTenderTextCachePath, isLabelLine, isTenderMainFile, normalizeStageMatchText, tenderTextCachePathFor, getUploadDir, getProjectSummaryCachePath, getStageAnalysisCachePath, getStepAnalysisCachePath, buildStageAnalysisFingerprint, sanitizeFileName, normalizeUploadedFileName, summarizeHtmlDiff, pmStageAnalysisCacheKey, pmStepAnalysisCacheKey, pmSummaryCacheKey } from './docx/file-utils';
import { parseArchiveTxt } from './docx/archive-txt-parser';
import { decodeXmlText, extractPlainText, applyTextToParagraphXml } from './docx/paragraph-xml';
import { extractBiddingUnitsFromText, extractAwardedSupplierFromText, extractContractAmountFromText, extractAwardedSupplierFromAwardTable, extractAwardedSupplierFromContract, extractContractNumberFromText, extractExpertInfoFromText, extractProjectOverviewFromText, capOverviewLength } from './docx/field-extractor';
import * as fs from 'fs';
import { ExtractedFieldWriter } from './extracted-field-writer';
import { OcrService } from '../local-ai/ocr.service';
import { assembleStageSources, STAGE_REQUIRED_MATERIALS } from './pmi-step-analysis-sources';
import { type StageExtractionContext, type StageExtractionFile, type StageExtractedInfo } from './stage-extraction.types';
import { patchDocx, ConcurrentEditError } from './docx/html-to-docx.patcher';
import { Document, Packer } from 'docx';
import { DocumentParserService } from '../knowledge/services/document-parser.service';
import { OCR_SOURCES } from '../local-ai/ocr-sources';
import { LlmService } from '../local-ai/llm.service';
import { ApplyImportFieldsDto } from './dto/apply-import-fields.dto';
import { StorageService } from '../storage/storage.service';
import { GbCodeService } from '../common/gb-code.service';
import { ArchiveScopeService } from '../archive/archive-scope.service';
import { StageComplianceConfigService } from './stage-compliance-config.service';
import { ArchiveFlowService } from '../archive/archive-flow.service';
import { NotificationService } from '../notification/notification.service';
import { PrismaService } from '../prisma/prisma.service';
import { CompanyScopeService } from '../company/company-scope';
import { SasacService } from '../sasac/sasac.service';
import { isPendingScheduledDraft, parseScheduledPublishDate } from '../announcement/scheduled-publish.util';
import { TimelineService } from './timeline.service';
import { CompleteProjectDto } from './dto/complete-project.dto';
import { CreateProjectFromInitiationDto } from './dto/create-project-from-initiation.dto';
import { QueryProjectManagementDto } from './dto/query-project-management.dto';
import { ReprocDto } from './dto/reproc.dto';
import { getEvaluationDefault } from '../bid/evaluation-method.config';
import { isNoneEvaluation } from '../bid/none-evaluation.util';
import { ScoreStandardValidator } from '../bid/score-standard-validator.service';
import { resolveActiveUserId } from '../bid/bid-project-notify.util';
import { SelectOfficialTenderDto } from './dto/select-official-tender.dto';
import { UpdateProjectStageDto } from './dto/update-project-stage.dto';
import { ContractVerifyConfirmDto, ContractVerifyDto, ContractVerifyManualPassDto } from './dto/contract-verify.dto';
import {
  CONTRACT_VERIFY_PASSED_STATUS,
  allChecksPassed,
  buildContractVerifyChecks,
  coerceContractVerifyLlmResult,
  coercePerformanceNodes,
  confirmFieldsToPmiData,
  contractSignDateToDate,
  contractVerifyKey,
  normalizeConfirmFields,
  parseContractVerifyRecord,
  type ConfirmFields,
  type ContractPerformanceSplitResult,
  type ContractVerifyLlmResult,
  type ContractVerifyRecord,
} from './contract-verify.util';
import { BID_TAIL_STAGE_KEYS, LOCKED_STAGES, PROJECT_WORKFLOW_STAGES } from './project-management.types';
import { getStageComplianceRules } from './stage-compliance-rules';
import { stripAnnouncementTitlePrefix } from '../common/announcement-title.util';
import { stripMojibake } from '../common/text-clean.util';
import { writeAttachmentCopy, readAttachmentBuffer, removeAttachmentCopy, removeAttachmentFiles } from '../common/attachment-object-store';
import { isInvalidAttachmentKeyError, isPathInside, resolveLocalAttachmentPath } from '../common/attachment-key.util';
import { archiveDirCandidates, archiveFileCandidates, safeDirSegment, safeFileName } from './archive-name.util';
import { detectMimeByMagic } from '../upload/file-content-policy';
import { assertInputWithinBudget, estimateInputTokens } from '../ai-bid-analysis/utils/token-budget';

type ProjectManagementStatusValue = 'ACTIVE' | 'ARCHIVED' | 'RECYCLED' | 'TERMINATED';
type ProjectStageStatusValue = 'NOT_STARTED' | 'IN_PROGRESS' | 'COMPLETED';

type StoredAttachment = {
  fileName: string;
  objectKey: string;
  mimeType: string;
  fileSize: number;
  uploadedById?: string;
  /** 内容指纹（2026-11-26 全项目同文件查重）：persist 时计算随建行落列 */
  sha256?: string;
};

/** 解析入口登记后交给页面的暂存附件：只有记录 id 与展示字段，不带存储键（2026-12 审计第 2 处） */
export type StagedAttachment = { id: string; fileName: string; mimeType: string; fileSize: number };

/**
 * 合同校验确认写入时备好的签署版合同文件（合同履约 2026-12-25）。对象键按「项目＋正本附件」确定：
 *  - reuse：同一份正本之前登记过（该键已有文件记录）——直接复用其 id，不上传不新建；
 *  - upload：换了正本——对象已上传，文件记录留到事务里建；合同改指新件，旧件文件记录与对象都留着（留档）。
 */
type SignedContractAsset =
  | { kind: 'reuse'; key: string; assetId: string }
  | {
      kind: 'upload'; key: string; buffer: Buffer; sha256: string; mimeType: string; originalName: string; uploaderId: string | null;
    };

const PROJECT_MANAGEMENT_STATUS: Record<
  ProjectManagementStatusValue,
  ProjectManagementStatusValue
> = {
  ACTIVE: 'ACTIVE',
  ARCHIVED: 'ARCHIVED',
  RECYCLED: 'RECYCLED',
  TERMINATED: 'TERMINATED',
};

/** 归档/终止/回收站项目不可再变更（2026-10-19 复查）：阶段推进/重开、附件增删与正文改写、
 *  提取信息回填等写路径统一前置校验 PMI.status=ACTIVE——UI 只读挡不住 API 直调
 *  （本日 TP-2026101901 实例即 API 层绕行；归档数据不可扰动，更正走 DA/T103 重新归档流程）。
 *  读取、分析缓存与 aiPolish（纯文本变换无落库）不受限。 */
const PMI_STATUS_MUTABLE_LABEL: Record<string, string> = {
  ARCHIVED: '已归档',
  TERMINATED: '已终止',
  RECYCLED: '已移除',
};

const PROJECT_STAGE_STATUS: Record<
  ProjectStageStatusValue,
  ProjectStageStatusValue
> = {
  NOT_STARTED: 'NOT_STARTED',
  IN_PROGRESS: 'IN_PROGRESS',
  COMPLETED: 'COMPLETED',
};

/** 采购方式前两字拼音首字母 → 项目编号前缀（竞价→JJ、邀请→YQ…）；未知字回退 ASCII 大写或 X */
const PROCUREMENT_METHOD_PINYIN: Record<string, string> = {
  谈: 'T', 判: 'P', 竞: 'J', 价: 'J', 直: 'Z', 接: 'J',
  邀: 'Y', 请: 'Q', 询: 'X', 比: 'B', 小: 'X', 额: 'E', 公: 'G', 开: 'K',
};
function procurementMethodPrefix(method?: string | null): string {
  const chars = Array.from(method ?? '').slice(0, 2);
  return (
    chars
      .map((c) => PROCUREMENT_METHOD_PINYIN[c] ?? (/[a-zA-Z]/.test(c) ? c.toUpperCase() : 'X'))
      .join('') || 'XM'
  );
}

const KNOWN_CATEGORIES = [
  '生产技术类采购',
  'EPC项目采购',
  'EPC管理采购',
  '公用集中采购',
  '科技研发类采购',
  '信息化采购',
  '其他',
];

const KNOWN_METHODS = [
  '公开招标',
  '邀请招标',
  '竞价采购',
  '谈判采购',
  '询比采购',
  '单一来源采购',
  '直接委托续约采购',
  '框架协议采购',
  '直接签订合同',
];

const KNOWN_ORGANIZATION_FORMS = ['自行招标', '委托招标'];

/** 《直接采购商谈报告》模板固定章节题文（2026-11-19 商谈报告闸判定标记）：
 *  模板「模板文件/直接采购评审报告模板.docx」的固定文本——占位值替换不影响命中；
 *  备案表/公告/谈判采购文件均不含此组合。扫描件 OCR 容错：命中 ≥3 项即认定。 */
const DIRECT_TALK_REPORT_MARKERS = [
  '商谈地点、时间以及商谈小组成员名单',
  '四、商谈过程',
  '五、商谈结果',
  '商谈小组签字',
];

// 本单位名称，不应被拾取为中标单位

/** 解析项目基本信息中的开标时间字符串：兼容 ISO、"2026年8月15日"、"2026-08-15"、"2026/8/15 10:00" 等 */
function parseBidOpeningTime(raw: string | null | undefined): Date | null {
  return parseFlexibleDate(raw);
}
/**
 * 立项日期字符串 → Date：日期语义按服务器本地时区构造（本地午夜 instant）。
 * 两处写入共用——裸 new Date('YYYY-MM-DD') 会按 UTC 午夜解析，与本地构造口径混存
 * 曾致时间轴显示偏移 8 小时（2026-10-09 实录，详见 timeline.service toIso 注释）。
 */
function parseInitiationDateInput(raw: string): Date {
  return new Date(raw.length === 10 ? `${raw}T00:00:00` : raw);
}

/**
 * 按采购方式选择完整阶段模板，与前端 PROCUREMENT_METHOD_STAGES 保持一致。
 * 从全部阶段中简单裁剪会引入不适用阶段，例如直接采购的采购文件阶段。
 */

const METHOD_STAGE_TEMPLATES: Record<string, Array<{ key: string; label: string }>> = {
  谈判采购: [
    { key: 'PROCUREMENT_DEMAND', label: '采购需求' },
    { key: 'INITIATION', label: '采购立项' },
    { key: 'TENDER_DOCUMENT', label: '谈判文件' },
    { key: 'PUBLIC_ANNOUNCEMENT', label: '采购公告公示' },
    { key: 'EXPERT_SELECTION', label: '专家选取' },
    { key: 'BID_EVALUATION', label: '开标评标' },
    { key: 'AWARD_DECISION', label: '定标' },
    { key: 'CONTRACT', label: '合同' },
  ],
  竞价采购: [
    { key: 'PROCUREMENT_DEMAND', label: '采购需求' },
    { key: 'INITIATION', label: '采购立项' },
    { key: 'TENDER_DOCUMENT', label: '采购文件' },
    { key: 'PUBLIC_ANNOUNCEMENT', label: '采购公告公示' },
    { key: 'EXPERT_SELECTION', label: '专家抽取' },
    { key: 'BID_EVALUATION', label: '开标评标' },
    { key: 'AWARD_DECISION', label: '定标' },
    { key: 'CONTRACT', label: '合同' },
  ],
  直接采购: [
    { key: 'PROCUREMENT_DEMAND', label: '采购需求' },
    { key: 'INITIATION', label: '采购立项' },
    // 谈判文件（2026-11-18 用户裁定）：直接采购 03 步骤更名，与谈判采购同口径
    { key: 'TENDER_DOCUMENT', label: '谈判文件' },
    { key: 'SUPPLIER_INVITATION', label: '供应商邀请' },
    { key: 'EXPERT_SELECTION', label: '专家选取' },
    { key: 'BID_EVALUATION', label: '开标评标' },
    { key: 'AWARD_DECISION', label: '定标' },
    { key: 'CONTRACT', label: '合同' },
    // 09 直接采购备案表（2026-09-28，《集团采购管理办法》附件6）：合同后、归档前备案
    { key: 'DIRECT_PURCHASE_FILING', label: '直接采购备案表' },
  ],
  邀请招标: [
    { key: 'PROCUREMENT_DEMAND', label: '采购需求' },
    { key: 'INITIATION', label: '采购立项' },
    { key: 'TENDER_DOCUMENT', label: '招标文件' },
    { key: 'SUPPLIER_INVITATION', label: '供应商邀请' },
    { key: 'EXPERT_SELECTION', label: '专家抽取' },
    { key: 'BID_EVALUATION', label: '开标评标' },
    { key: 'AWARD_DECISION', label: '定标' },
    { key: 'CONTRACT', label: '合同' },
  ],
  询比采购: [
    { key: 'PROCUREMENT_DEMAND', label: '采购需求' },
    { key: 'INITIATION', label: '采购立项' },
    { key: 'TENDER_DOCUMENT', label: '采购文件' },
    { key: 'PUBLIC_ANNOUNCEMENT', label: '采购公告公示' },
    { key: 'EXPERT_SELECTION', label: '专家选取' },
    { key: 'BID_EVALUATION', label: '开标评标' },
    { key: 'AWARD_DECISION', label: '定标' },
    { key: 'CONTRACT', label: '合同' },
  ],
  // 公开招标（2026-11-20）：邀请招标同构、供应商邀请换招标公告公示（与前端
  // PROCUREMENT_METHOD_STAGES['公开招标'] 镜像同步；04 法定口吻显「招标公告公示」）
  公开招标: [
    { key: 'PROCUREMENT_DEMAND', label: '采购需求' },
    { key: 'INITIATION', label: '采购立项' },
    { key: 'TENDER_DOCUMENT', label: '招标文件' },
    { key: 'PUBLIC_ANNOUNCEMENT', label: '招标公告公示' },
    { key: 'EXPERT_SELECTION', label: '专家抽取' },
    { key: 'BID_EVALUATION', label: '开标评标' },
    { key: 'AWARD_DECISION', label: '定标' },
    { key: 'CONTRACT', label: '合同' },
  ],
};

/** 留痕时间戳：本地时区可读格式（YYYY-MM-DD HH:mm）——裸 ISO 对用户即串码观感（2026-10-27） */
function formatNoteTimestamp(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 合同校验结论落库（SystemConfig 键值表，键按轮）：服务本体与确认/人工通过事务里的 tx 同一个写法。
 *  写失败原样上抛——结论写不进去，完成闸打不开，不能悄悄当成功 */
async function upsertContractVerifyRecord(
  db: Pick<Prisma.TransactionClient, 'systemConfig'>,
  key: string,
  record: ContractVerifyRecord,
): Promise<void> {
  const value = JSON.stringify(record);
  await db.systemConfig.upsert({ where: { key }, create: { key, value }, update: { value } });
}

/** 合同校验的两次模型调用（三项判定 / 履约拆分）共用的系统提示：只依据原文、不编造、只出 json */
const CONTRACT_LLM_SYSTEM = '你是采购合同核验助手。只依据给出的合同文本作判断，不编造文本里没有的内容，只输出 json，不添加任何解释。';

/** 归档材料闸与合同履约闸共用的提示（两闸同一把尺）：勾了豁免就必须写理由，理由经阶段备注留痕 */
const WAIVE_NOTE_REQUIRED_MESSAGE = '已选择豁免，请填写豁免理由（将记入操作日志）';

@Injectable()
export class ProjectManagementService {
  private readonly logger = new Logger(ProjectManagementService.name);

  /* ── 分析缓存共享层（2026-11-25 跨账号/跨设备一致性裁定）──────────────────────
   * 文件分析/步骤分析/项目简报的缓存权威从 API 本地文件（uploads/project-management/*.json）
   * 迁到 SystemConfig 键值表：DB 全局共享——任何账号、任何设备、任何 API 实例读写的都是
   * 同一份，生成一次即全员可见（用户裁定「以原账号生成的内容为准并进入缓存」）。
   * 读链 = DB → 旧本地文件回落（仅 round-1 存量，读中懒迁移上云）→ null；
   * 写链 = 仅 DB（本地文件层退役为只读存量，不再新写）。 */
  private async readPmiCacheJson<T>(key: string, legacyPath?: string): Promise<T | null> {
    try {
      const row = await this.prisma.systemConfig.findUnique({ where: { key } });
      if (row) {
        try {
          return JSON.parse(row.value) as T;
        } catch {
          this.logger.warn(`[pmi-cache] DB 缓存载荷损坏，按未命中处理 ${key}`);
        }
      }
    } catch (e) {
      this.logger.warn(`[pmi-cache] 读 DB 缓存失败 ${key}: ${(e as Error).message}`);
    }
    if (legacyPath) {
      try {
        const parsed = JSON.parse(await readFile(legacyPath, 'utf8')) as T;
        // 懒迁移：旧文件命中即回写 DB，后续读全走共享层
        void this.writePmiCacheJson(key, parsed);
        return parsed;
      } catch {
        // 无旧缓存
      }
    }
    return null;
  }

  private async writePmiCacheJson(key: string, payload: unknown): Promise<void> {
    const value = JSON.stringify(payload);
    for (let attempt = 0; ; attempt++) {
      try {
        await this.prisma.systemConfig.upsert({
          where: { key },
          create: { key, value },
          update: { value },
        });
        return;
      } catch (e) {
        // 首败重试一次：并发 upsert 撞唯一键（P2002）是瞬时态，重跑即走 update 分支
        if (attempt === 0) continue;
        // 写失败不 500：本次响应照常返回生成内容，只是下次会再生成一次
        this.logger.warn(`[pmi-cache] 写 DB 缓存失败 ${key}: ${(e as Error).message}`);
        return;
      }
    }
  }

  private async deletePmiCache(key: string, legacyPath?: string): Promise<void> {
    try {
      await this.prisma.systemConfig.delete({ where: { key } });
    } catch {
      // 行不存在（P2025）视为已删
    }
    if (legacyPath) {
      try {
        await unlink(legacyPath);
      } catch {
        // 旧文件不存在
      }
    }
  }

  /** 生成去重（single-flight）：并发同键请求共享同一次生成——详情页预热/用户点击/他账号
   *  同时打开不再各跑一份 LLM 各拿一份内容；完成即逐出（后续走缓存命中），失败也逐出。 */
  private readonly pmiCacheFlights = new Map<string, Promise<unknown>>();
  private async singleFlight<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const existing = this.pmiCacheFlights.get(key) as Promise<T> | undefined;
    if (existing) return existing;
    const p = (async () => fn())();
    this.pmiCacheFlights.set(key, p);
    try {
      return await p;
    } finally {
      if (this.pmiCacheFlights.get(key) === p) this.pmiCacheFlights.delete(key);
    }
  }

  /* ── 指纹缓存写入收敛（2026-11-25 稳健轮）──────────────────────────────────
   * create 抢占替代直接 upsert：跨实例（双机各跑一API）/绕过 single-flight 的并发
   * （显式刷新 vs 常规读）同键同指纹生成时，先写入者的内容为全局准——后到者采用既有
   * 内容返回（响应也收敛到同一份），不再各写各的各返各的。指纹不同（生成期间数据已
   * 变）则覆盖为新内容，后续读按指纹自然校正。 */
  private async claimStageFilesCache<F>(
    key: string,
    fingerprint: string,
    payload: { fingerprint: string; files: F[] },
  ): Promise<{ fingerprint: string; files: F[] } | null> {
    try {
      await this.prisma.systemConfig.create({ data: { key, value: JSON.stringify(payload) } });
      return null; // 抢占成功：本次内容即全局权威
    } catch {
      // 键已存在（并发抢占失败）或 DB 故障——读既有行判定
    }
    const existing = await this.readPmiCacheJson<{ fingerprint?: string; files?: F[] }>(key);
    if (existing?.fingerprint === fingerprint && Array.isArray(existing.files)) {
      return { fingerprint, files: existing.files }; // 同指纹：采用先写入者
    }
    await this.writePmiCacheJson(key, payload);
    return null;
  }

  private async claimStepContentCache(
    key: string,
    fingerprint: string,
    content: string,
  ): Promise<string | null> {
    try {
      await this.prisma.systemConfig.create({ data: { key, value: JSON.stringify({ fingerprint, content }) } });
      return null;
    } catch {
      // 同上：读既有行判定
    }
    const existing = await this.readPmiCacheJson<{ fingerprint?: string; content?: string }>(key);
    if (existing?.fingerprint === fingerprint && typeof existing.content === 'string' && existing.content) {
      return existing.content;
    }
    await this.writePmiCacheJson(key, { fingerprint, content });
    return null;
  }

  constructor(
    private readonly prisma: PrismaService,
    private readonly gbCode: GbCodeService,
    private readonly aiService: AiService,
    private readonly llm: LlmService,
    private readonly ocr: OcrService,
    private readonly documentParser: DocumentParserService,
    // storage：本服务里已无调用点（2026-12 审计第 2 处起附件读写删都走 attachment-object-store 与解析函数）。
    // 参数保留——模块装配与多份 spec 都按位置传参，删掉要连带改七处
    private readonly storage: StorageService,
    private readonly archiveScope: ArchiveScopeService,
    private readonly archiveFlow: ArchiveFlowService,
    private readonly stageCompliance: StageComplianceConfigService,
    private readonly notificationService: NotificationService,
    private readonly scoreStandardValidator: ScoreStandardValidator,
    private readonly companyScope: CompanyScopeService, // 末位追加（2026-10-10 leader 公司视野）：构造器 12 参，三个 spec 按位同步
    @Optional() private readonly sasac?: SasacService, // 末位可选追加（2026-12-01）：归档后国资监管自动发布；spec 按位构造不受影响
  ) {
    /* 时间轴（2026-11-04 审查 B-5）：归档联动建台账轮次补采购日期——公告发布/邀请
     * 节点推导，同 ProcurementsService.procurementDateOfPmi 口径；体内实例化避免
     * 追加构造器参数牵连三个按位同步的 spec */
    this.timeline = new TimelineService(prisma);
  }
  private readonly timeline: TimelineService;

  /** PMI 采购日期推导（时间轴口径）：公告发布节点优先、回退供应商邀请节点；
   *  多轮取当前轮、回退最近有值轮；均无则 null。与 ProcurementsService.procurementDateOfPmi 同口径 */
  private async pmProcurementDateOf(pmiId: string): Promise<string | null> {
    const tl = await this.timeline.getTimeline(pmiId).catch(() => null);
    if (!tl) return null;
    const pick = (nodes: Array<{ key: string; time?: string | null }>) =>
      nodes.find((n) => (n.key === 'bidNoticePublish' || n.key === 'supplierInvitation') && !!n.time);
    const desc = [...tl.rounds].sort((a, b) => b.round - a.round);
    const node = pick(desc.find((r) => r.round === tl.currentRound)?.nodes ?? [])
      ?? desc.map((r) => pick(r.nodes)).find((n) => !!n);
    return node?.time ? node.time.slice(0, 10) : null;
  }

  /** 按公司分组项目计数（2026-09-26 公司下拉语境化）：ARCHIVED=已完成、ACTIVE=进行中（RECYCLED/TERMINATED 不计） */
  /** 按公司分组项目计数（公司下拉语境化计数：数据库/台账=已完成 ARCHIVED、进度=进行中 ACTIVE）。
   *  可见性收口（2026-10-28）：与 list() 同口径——此前同族四个 company-counts 端点中唯一
   *  无视野的（admin 全量恰巧合、leader/staff 可拉到平台全量分组计数）。 */
  async companyCounts(status?: 'ACTIVE' | 'ARCHIVED', user?: AuthenticatedUser) {
    const where: Record<string, unknown> = { status: status ?? 'ACTIVE' };
    if (user?.role === 'leader' || user?.role === 'admin') {
      // leader/admin：公司视野（admin 不传参=全部，与下拉「全部公司」一致）
      Object.assign(where, this.companyScope.filter(await this.companyScope.resolveScope(user)));
    } else {
      // staff（同 list 可见性）：仅本人项目，分组计数=列表行
      where.createdById = user?.sub ?? '__no_user__';
    }
    const groups = await this.prisma.projectManagementItem.groupBy({
      by: ['companyName'],
      where,
      _count: { _all: true },
    });
    return groups
      .map(g => ({ name: g.companyName?.trim() || '未归属', count: g._count._all }))
      .sort((a, b) => (a.name === '未归属' ? 1 : b.name === '未归属' ? -1 : b.count - a.count || a.name.localeCompare(b.name, 'zh')));
  }

  async list(query: QueryProjectManagementDto, user?: AuthenticatedUser) {
    const where: Record<string, unknown> = {};

    // 项目可见性（拍板 1C 2026-08-24；2026-10-10 修订）：staff 仅见本人创建；leader 见本公司全部
    // （用户裁定）；admin 全量 + ?companyId= 单选/逗号多选（2026-10-14 统一收口 resolveScope，删
    // 单选直赋旁路；非法 id 由 resolveScope 过滤）。user=undefined 属鉴权异常，返回空集不泄露。
    // mine=true（2026-11-06 用户裁定：公告关联项目只能选自己的）——覆盖角色视野强制本人项目。
    if (query.mine === 'true') {
      where.createdById = user?.sub ?? '__no_user__';
    } else if (user?.role === 'leader') {
      // leader 公司视野：与数据库/台账等页同口径（resolveScope 强制本人公司，传参忽略）
      Object.assign(where, this.companyScope.filter(await this.companyScope.resolveScope(user)));
    } else if (user?.role === 'admin') {
      // admin 公司视图：不传/'all' = 全部；支持 a,b,c 逗号多选（跨子公司统计）
      Object.assign(where, this.companyScope.filter(await this.companyScope.resolveScope(user, query.companyId)));
    } else {
      where.createdById = user?.sub ?? '__no_user__';
    }

    if (query.keyword) {
      where.OR = [
        { title: { contains: query.keyword, mode: 'insensitive' } },
        { requesterName: { contains: query.keyword, mode: 'insensitive' } },
        {
          requesterDepartment: {
            contains: query.keyword,
            mode: 'insensitive',
          },
        },
      ];
    }

    if (query.requesterDepartment) {
      where.requesterDepartment = query.requesterDepartment;
    }

    if (query.status) {
      where.status = query.status;
    }

    if (query.currentStage) {
      where.currentStage = query.currentStage;
    }

    const items = await this.prisma.projectManagementItem.findMany({
      where,
      orderBy: { updatedAt: 'desc' },
      include: {
        stages: {
          orderBy: { stageOrder: 'asc' },
          include: { attachments: true },
        },
        // 只取三列：账号整行带着密码哈希、密码副本、会话标识与手机号盲索引（审计 N4-1）
        createdBy: { select: { id: true, displayName: true, username: true } },
        terminatedBy: { select: { id: true, displayName: true, username: true } },
      },
    });

    const mapped = items.map((item) => ({
      ...item,
      budgetAmount: Number(item.budgetAmount),
      createdByName: item.createdBy?.displayName || item.createdBy?.username || null,
      terminatedByName: item.terminatedBy?.displayName || item.terminatedBy?.username || null,
    }));

    // mine=true 选择器专用语义（2026-11-06 用户裁定：已进入开标确认的项目不可补遗）：
    // 剔除当前轮 BidProject 已进入开标/评标/终局/流标的项目（发布侧另有 ADDENDUM_BID_STARTED
    // 硬闸双保险）；未建 BidProject 的项目不剔（尚未组织投标，补遗关联按 PMI 兜底）。
    if (query.mine !== 'true' || items.length === 0) return mapped;
    const bps = await this.prisma.bidProject.findMany({
      where: { projectManagementItemId: { in: items.map((i) => i.id) } },
      select: { projectManagementItemId: true, round: true, stage: true },
    });
    const blocked = new Set<string>();
    for (const item of items) {
      const rounds = bps.filter((b) => b.projectManagementItemId === item.id);
      if (rounds.length === 0) continue;
      const currentRound = item.currentRound ?? Math.max(...rounds.map((b) => b.round ?? 1));
      const opened = rounds.some(
        (b) => (b.round ?? 1) === currentRound && ['OPENING', 'EVALUATING', 'ARCHIVED', 'ABORTED'].includes(b.stage),
      );
      if (opened) blocked.add(item.id);
    }
    return mapped.filter((m) => !blocked.has(m.id));
  }

  /** 项目管理权（2026-10-10 读写分级）：仅创建人可管理（修改/终止/回收/恢复/彻底删除）；
   *  leader 本公司与 admin 全量均为只读视野（PmiOwnershipGuard 同口径，服务端第二道闸）。 */
  private assertCanManageProject(
    user: AuthenticatedUser | undefined,
    project: { createdById: string | null },
    deniedMessage: string,
  ): void {
    if (!user || project.createdById === user.sub) return;
    throw new ForbiddenException(deniedMessage);
  }

  /** 按采购方式构建评标办法+公式默认值 */
  private buildEvaluationDefaults(procurementMethod: string): Record<string, unknown> {
    const def = getEvaluationDefault(procurementMethod);
    const data: Record<string, unknown> = { evaluationMethod: def.evaluationMethod };
    if (def.formulaType) {
      data.priceFormulaConfig = { formulaType: def.formulaType };
    }
    // P2c: 谈判/竞价设多轮模式
    if (procurementMethod === '谈判采购') data.roundMode = 'negotiation';
    else if (procurementMethod === '竞价采购') data.roundMode = 'sealed_auction';
    return data;
  }

  /**
   * 开标确认：确保项目管理项已关联 BidProject。
   * 已关联 → 返回该 BidProject 概要；未关联 → 按项目信息创建并回写 bidProjectId。
   * 兼容未来"立项时自动创建"：无论关联何时建立，本方法都幂等返回。
   */
  /**
   * N16 方案 A：公告直建项目自动补建最小 PMI。
   * 信息发布中心独立发布 BID_NOTICE 且无既有项目时，BidProject 由 createFromAnnouncement 创建（无 PMI 挂钩），
   * 而 :3005 开标确认面板（评分标准/主持人/按时开标/归档/公示）以 PMI 为宿主——本方法补齐宿主。
   * 编号复用 create 流程同款规则（procurementMethodPrefix + 当日序号）；阶段集复用 PROJECT_WORKFLOW_STAGES
   * + 方法过滤（公告型=谈判/询比/竞价/公开招标：留公告段、无邀请段；2026-11-20 修正反转向量）；前置阶段以公告为准补记 COMPLETED，
   * currentStage 落 BID_EVALUATION（此后 syncPmStage 恢复正常联动）。
   */
  async createItemFromAnnouncement(
    companyStamp: { companyId?: string | null; companyName?: string | null } = {},
    tx: Prisma.TransactionClient,
    dto: { title: string; procurementMethod: string; budget: number | null; authorId: string | null },
  ): Promise<{ id: string; projectCode: string }> {
    // requester：公告作者解析，兜底「采购中心」
    let requesterName = '采购中心';
    let requesterDepartment = '采购中心';
    if (dto.authorId) {
      const author = await tx.user.findUnique({
        where: { id: dto.authorId },
        select: { displayName: true, department: { select: { name: true } } },
      });
      if (author?.displayName) requesterName = author.displayName;
      if (author?.department?.name) requesterDepartment = author.department.name;
    }

    // 编号：与 create 流程同规则（勿另造格式）—— 公司编码-方式前缀-YYYYMMDD##
    const projectCode = await generatePmiProjectCode(tx, {
      companyId: companyStamp.companyId ?? null,
      procurementMethod: dto.procurementMethod,
    });
    const now = new Date();
      const gbProjectCode = await this.gbCode.allocateProjectCode().catch(() => null); // A1（B.4.3.2）

    // 阶段集：全套 + 方法过滤（与 create 流程同口径）
    // 2026-11-20 修正：公告型方式=谈判/询比/竞价/公开招标（2026-11-12 流程互换后口径）
    // 保留公告公示阶段、不带供应商邀请段（公告型不经邀请组织——直建行集与
    // METHOD_STAGE_TEMPLATES 对齐，防幽灵「供应商邀请」步骤出现在公告型直建项目）；
    // 邀请域（邀请招标/直接采购）不发布采购公告、被 announcement 方式闸拦截不可达本路径
    //（防御性过滤）。原列表 ['竞价','直接','邀请'] 与互换后语义相反——直接/邀请模板本无
    // 公告阶段，谈判/询比（发公告）反被误剔；公开招标公告直建必须有公告阶段（补记
    // COMPLETED）而随本修正一并落位
    const NOTICE_BASED_METHODS = ['谈判采购', '询比采购', '竞价采购', '公开招标'];
    const needsPublicAnnouncement = NOTICE_BASED_METHODS.includes(dto.procurementMethod);
    const stagesToCreate = PROJECT_WORKFLOW_STAGES.filter(
      (s) =>
        (needsPublicAnnouncement || s.key !== 'PUBLIC_ANNOUNCEMENT')
        && (!needsPublicAnnouncement || s.key !== 'SUPPLIER_INVITATION')
        // 09 备案表为直接采购专属（2026-09-28）：其余方式不得带入（末阶段归档闸门按最后阶段判定，
        // 带入后该方式将永远无法完成归档）
        && (s.key !== 'DIRECT_PURCHASE_FILING' || dto.procurementMethod === '直接采购'),
    );
    // 公告直建=前置链路（需求/立项/采购文件/公告公示/供应商邀请）以公告为准补记 COMPLETED
    const completedKeys = new Set(['PROCUREMENT_DEMAND', 'INITIATION', 'TENDER_DOCUMENT', 'PUBLIC_ANNOUNCEMENT', 'SUPPLIER_INVITATION']);
    // 方式模板阶段名覆写表：模板无该键（全集补行）时回退 canon 标签
    const methodStageNames = new Map(
      (METHOD_STAGE_TEMPLATES[dto.procurementMethod] ?? []).map((s) => [s.key, s.label]),
    );

    const item = await tx.projectManagementItem.create({
      data: {
        projectCode,
        ...(gbProjectCode ? { gbProjectCode } : {}),
        // PMI 标题剥离公告类型前缀（与 BidProject.name 同口径，2026-09-11）
        title: stripAnnouncementTitlePrefix(dto.title),
        requesterName,
        requesterDepartment,
        procurementMethod: dto.procurementMethod,
        procurementCategory: '其他',
        procurementOrganizationForm: '—',
        budgetAmount: dto.budget ?? 0,
        isAnnualBudget: false,
        projectReason: '（公告直建自动补齐 PMI——N16 A 方案）',
        supplierRequirements: '（以公告公示要求为准）',
        initiationDate: now,
        currentStage: 'BID_EVALUATION',
        status: PROJECT_MANAGEMENT_STATUS.ACTIVE,
        createdById: dto.authorId,
        companyId: companyStamp.companyId ?? null,
        companyName: companyStamp.companyName ?? null,
        hasProcurementDemand: false,
      },
    });
    await tx.projectManagementStage.createMany({
      data: stagesToCreate.map((stage, index) => ({
        projectManagementItemId: item.id,
        stageKey: stage.key,
        // 阶段名按方式模板覆写（2026-11-20 公开招标随带）：行集沿用全集过滤（含补记
        // COMPLETED 的邀请/公告段，行为不变），显示名与 create 流程同口径——公开招标
        // 直建显法定名「招标文件/招标公告公示」而非 canon「采购文件/采购公告公示」
        stageName: methodStageNames.get(stage.key) ?? stage.label,
        stageOrder: index + 1,
        round: 1,
        stageCode: stageCodeFor(projectCode, stage.key, 1),
        // currentStage 指向的开标评标阶段置 IN_PROGRESS——:3005 流程卡动作按钮按
        // isInProgress 渲染，NOT_STARTED 会让开标确认面板在 DOWNLOAD/SUBMIT 期（开标前准备窗口）不可达
        status: stage.key === 'BID_EVALUATION'
          ? PROJECT_STAGE_STATUS.IN_PROGRESS
          : completedKeys.has(stage.key) ? PROJECT_STAGE_STATUS.COMPLETED : PROJECT_STAGE_STATUS.NOT_STARTED,
        completedAt: completedKeys.has(stage.key) ? now : null,
      })),
    });
    this.logger.log(`公告直建补 PMI: ${projectCode}（${stagesToCreate.length} 阶段，currentStage→BID_EVALUATION）`);
    return { id: item.id, projectCode };
  }

  /** 2026-10-28 二轮隔离：按轮解析 PMI 宿主 BidProject（round 缺省=当前轮）——替代裸 projectManagementItemId 查找，
   *  防止多轮项目误读旧轮（BidProject 无该轮行时返回 null，调用方自行兜底）。 */
  private async resolveRoundBidProject<Select extends Prisma.BidProjectSelect>(
    pmiId: string,
    round: number | undefined,
    select: Select,
  ) {
    let targetRound = round;
    if (targetRound == null) {
      const pmi = await this.prisma.projectManagementItem.findUnique({
        where: { id: pmiId },
        select: { currentRound: true },
      });
      targetRound = pmi?.currentRound ?? 1;
    }
    return this.prisma.bidProject.findFirst({
      where: { projectManagementItemId: pmiId, round: targetRound },
      select,
      orderBy: { createdAt: 'desc' },
    });
  }

  async ensureBidProject(itemId: string, round?: number) {
    const item = await this.prisma.projectManagementItem.findUnique({
      where: { id: itemId },
      select: {
        id: true,
        title: true,
        projectCode: true,
        procurementMethod: true,
        budgetAmount: true,
        bidOpeningTime: true,
        initiationDate: true,
        projectOverview: true,
        currentRound: true,
        // 国标 18 位基码（2026-10-20 缺码事故：懒建 BidProject 复用宿主基码赋 21 位采购码）
        gbProjectCode: true,
        // 公司归属写时快照（BidCompanyScopeGuard 据此放行 :3005 开标确认面板）
        companyId: true,
        companyName: true,
      },
    });
    if (!item) {
      throw new NotFoundException({ error: '项目不存在', code: 'NOT_FOUND' });
    }

    const targetRound = round ?? item.currentRound ?? 1;

    // 多轮：按 (projectManagementItemId, round) 查当前轮的 BidProject
    const existing = await this.prisma.bidProject.findFirst({
      where: { projectManagementItemId: itemId, round: targetRound },
      select: {
        id: true,
        projectCode: true,
        name: true,
        stage: true,
        procurementMethod: true,
        // none-eval（2026-10-19 审查 F1 / spec §4.7）：:3005 评分标准卡信息态判定字段——
        // 此前 existing 路径缺列、返回体无 evaluationMethod，前端只能回退 detail 全量接口
        evaluationMethod: true,
        openTime: true,
        deadline: true,
        // 存量治愈判定（2026-10-20 缺码事故）：旁路创建的无码行现场补码，不等 seed 回填
        gbProcureCode: true,
      },
    });
    // 关联的招标公告发布时间（投递时间范围起点；2026-09-29 收紧匹配——此前仅按标题精确
    // 匹配，公告标题带「竞价采购公告 — 」等前缀时匹配不到，已发布公告被开标确认误读为
    // 「待发布」）：先按 relatedProjectCode 匹配（新链路=PMI 项目编号 SWHI-*；存量老公告
    // =BidProject 编码），标题仅作历史兜底。
    const noticeByCode = await this.prisma.announcement.findFirst({
      where: {
        type: 'BID_NOTICE',
        relatedProjectCode: { in: [item.projectCode, existing?.projectCode].filter((c): c is string => !!c) },
      },
      orderBy: { publishDate: 'desc' },
      select: { publishDate: true },
    });
    const announcement = noticeByCode ?? (await this.prisma.announcement.findFirst({
      where: { title: item.title, type: 'BID_NOTICE' },
      orderBy: { publishDate: 'desc' },
      select: { publishDate: true },
    }));
    const publishTimeIso = announcement?.publishDate
      ? announcement.publishDate.toISOString()
      : null;

    if (existing) {
      // 存量治愈（2026-10-20 缺码事故）：无码行现场补码放行——不重建不换码，补码失败降级告警
      // （发布闸仍有自愈兜底，此处治愈让开标确认/评分标准链路尽早拿码）
      if (!existing.gbProcureCode) {
        await this.gbCode.backfillProcureCodeFor({
          id: existing.id,
          gbProcureCode: existing.gbProcureCode,
          projectManagementItemId: itemId,
        }).catch((e) => {
          this.logger.warn(`国标采购编码治愈失败（ensureBidProject 存量分支，发布闸将自愈兜底）: ${(e as Error).message}`);
        });
      }
      // 2026-07 重构：棘轮状态机 + 投递放宽后，DOWNLOAD 阶段即可投递（以公告发布为权威闸门），
      // 不再自动裸推 DOWNLOAD→SUBMIT；阶段推进统一由 :3005 人工确认驱动，返回真实 stage
      return {
        ...existing,
        round: targetRound,
        openTime: existing.openTime.toISOString(),
        deadline: existing.deadline.toISOString(),
        publishTime: publishTimeIso,
      };
    }

    // 开标时间：取项目基本信息 bidOpeningTime（兼容中文日期），fallback initiationDate → 72h 后
    // fallback 不再取 now（旧行为 deadline=now-12h，项目一创建即 DEADLINE_PASSED，供应商无法投递）
    const parsedOpen = parseBidOpeningTime(item.bidOpeningTime);
    const openTime = parsedOpen ?? (item.initiationDate ?? new Date(Date.now() + 72 * 60 * 60 * 1000));
    // 投递截止 = 开标前 BID_DEADLINE_BEFORE_OPENING_MS（间隔常量，2026-10-16 起 10 分钟；第五写点）；
    // 兜底【仅当 openTime 来自纯兜底（now+72h）时顺延至 24h 后】：真实解析出的历史开标
    // 时间（如老项目时间轴 3/26）若也顺延，会出现"开标 3/26 / 截止 9/1"倒挂——历史项目
    // 忠实过期（deadline=开标−间隔常量，供应商端显示已截止、不可投），不再人为续命。
    let deadline = new Date(openTime.getTime() - BID_DEADLINE_BEFORE_OPENING_MS);
    const openTimeIsPureFallback = parsedOpen == null && item.initiationDate == null;
    if (openTimeIsPureFallback && deadline.getTime() <= Date.now()) {
      deadline = new Date(Date.now() + 24 * 60 * 60 * 1000);
    }
    // 采购文件下载截止：由采购公告发布链按公示期限（止）写入 BidProject.downloadDeadline
    // （谈判项目由谈判配置确认覆盖）——「采购文件获取时间」字段已删（2026-11-20 用户裁定），
    // 不再从 PMI 推导（ensureBidProject 懒建行该列留空，公告发布后补）。

    const created = await this.prisma.bidProject.create({
      data: {
        name: item.title,
        // 2026-10-19 编号统一：PMI 宿主懒建直接继承 PMI 业务编号（多轮 -Rn 后缀）；
        // PMI 编号缺失（历史空值）回退三段式生成
        projectCode: item.projectCode
          ? await resolveHostedProjectCode(this.prisma, { pmiCode: item.projectCode, preferredRound: targetRound })
          : await generateProjectCode(this.prisma, item.procurementMethod || '公开招标', 'bidProject', { companyId: item.companyId }),
        // A1（B.4.3.3/4）国标采购编码（2026-10-20 缺码事故补齐：懒建路径与 createProject 同口径——
        // 宿主 PMI 18 位基码复用；分配失败降级不阻塞建项，发布闸自愈兜底）
        ...(await this.gbCode.allocateProcureCode(item.gbProjectCode ?? null).catch((e) => {
          this.logger.warn(`国标采购编码分配失败（PMI 懒建降级为无码，须回填）: ${(e as Error).message}`);
          return null;
        }) ?? {}),
        procurementMethod: item.procurementMethod || '公开招标',
        openTime,
        deadline,
        budget: item.budgetAmount != null ? Number(item.budgetAmount) : null,
        scope: item.projectOverview || null,
        // 公告已发布，直接进入投标投递期
        stage: 'SUBMIT',
        projectManagementItemId: itemId,
        round: targetRound,
        // 公司归属快照自 PMI（漏盖曾致存量项目 companyId 空 → 非_admin 开标确认 403 COMPANY_SCOPE_FORBIDDEN）
        companyId: item.companyId ?? null,
        companyName: item.companyName ?? null,
        // 按采购方式自动设置评标办法 + 价格公式默认值
        ...this.buildEvaluationDefaults(item.procurementMethod || '公开招标'),
      },
    });
    this.logger.log(
      `为项目管理项 ${itemId} 第 ${targetRound} 轮创建开评标项目 ${created.projectCode}`,
    );
    // 收尾：回填已接受邀请回执的供应商进候选池（rsvp 常早于 BidProject 懒创建——
    // respond() 在无 BidProject 时只记录回执；此处补挂，保证门户「可投标项目」受邀分支可见）
    try {
      const accepted = await this.prisma.invitationRsvp.findMany({
        where: { projectId: itemId, status: 'ACCEPTED' },
        select: { supplierId: true, supplierName: true },
      });
      for (const r of accepted) {
        if (!r.supplierId) continue;
        // 136x：先按 supplierId 查既有行——改名后重邀会产生新旧两条不同快照名的 ACCEPTED 回执，
        // 纯按名 upsert 会给同一供应商在本循环内造两行（respond() 同款守卫）
        const existing = await this.prisma.bidSupplier.findFirst({
          where: { projectId: created.id, supplierId: r.supplierId },
          select: { id: true },
        });
        if (existing) continue;
        const sup = await this.prisma.supplier.findUnique({
          where: { id: r.supplierId },
          select: { name: true },
        });
        const freshName = sup?.name ?? r.supplierName;
        await this.prisma.bidSupplier.upsert({
          where: { projectId_supplierName: { projectId: created.id, supplierName: freshName } },
          create: { projectId: created.id, supplierId: r.supplierId, supplierName: freshName },
          update: { supplierId: r.supplierId },
        });
      }
      if (accepted.length > 0) this.logger.log(`  回填 ${accepted.length} 家已接受回执供应商进候选池`);
    } catch (e) {
      this.logger.warn(`候选回填失败（不阻塞）: ${(e as Error).message}`);
    }
    return {
      id: created.id,
      projectCode: created.projectCode,
      name: created.name,
      stage: created.stage,
      procurementMethod: created.procurementMethod,
      // 与 existing 路径返回体对齐（none-eval F1）：创建时已由 buildEvaluationDefaults 落默认值
      evaluationMethod: created.evaluationMethod,
      round: targetRound,
      openTime: created.openTime.toISOString(),
      deadline: created.deadline.toISOString(),
      publishTime: publishTimeIso,
    };
  }

  /**
   * 流标后再次采购（2026-10-23 统一流改造，spec 2026-10-23-abort-restart-unification）：
   * 入参起点（采购需求/采购立项/采购文件）+ 可选采购方式变更 + 可选基本信息差异更新。
   * 前置：当前轮 BidProject 已终局且系流标（ABORTED 显式态；或 abortedAt 显式列；或开标归档 ARCHIVED 且 riskNote 流标前缀——存量兜底，见 CR-03 三臂判据）。
   * 单事务：旧轮开标评标置流标终态 → 删当前轮尾部（定标/合同/备案表）→ 按方式模板从起点
   * 截取到模板末尾插入新轮（起点激活）→ PMI 指针/方式/基本信息更新。
   */
  async reproc(itemId: string, dto: ReprocDto) {
    const START_STAGES = ['PROCUREMENT_DEMAND', 'INITIATION', 'TENDER_DOCUMENT'];
    const TAIL_STAGE_KEYS = ['AWARD_DECISION', 'CONTRACT', 'DIRECT_PURCHASE_FILING'];

    const item = await this.prisma.projectManagementItem.findUnique({
      where: { id: itemId },
      select: {
        id: true, projectCode: true, procurementMethod: true, currentRound: true, status: true,
        requesterName: true, requesterDepartment: true, title: true, procurementCategory: true,
        budgetAmount: true, projectReason: true, supplierRequirements: true, initiationDate: true,
        procurementOrganizationForm: true, isAnnualBudget: true,
        bidOpeningTime: true,
        stages: { orderBy: { stageOrder: 'asc' } },
      },
    });
    if (!item) throw new NotFoundException({ error: '项目不存在', code: 'NOT_FOUND' });
    if (item.status !== PROJECT_MANAGEMENT_STATUS.ACTIVE) {
      throw new BadRequestException('仅进行中的项目可以发起再次采购。');
    }

    const startStage = dto?.startStageKey;
    if (!START_STAGES.includes(startStage)) {
      throw new BadRequestException({ error: '重启起点须为 采购需求 / 采购立项 / 采购文件 三者之一', code: 'INVALID_START_STAGE' });
    }

    // 采购方式：不传沿用；传入须有阶段模板（PMI 五种）
    const method = dto?.procurementMethod?.trim() || item.procurementMethod;
    const template = METHOD_STAGE_TEMPLATES[method];
    if (!template) {
      throw new BadRequestException({ error: `不支持的采购方式：${method}`, code: 'UNSUPPORTED' });
    }
    const segment = template.filter((s, i) => i >= template.findIndex((t) => t.key === startStage));

    // 幂等：最新一轮（maxRound > 1）仍处「刚开轮未推进」→ 拒绝重复开轮
    //（口径不变：首阶段 IN_PROGRESS 且整轮无 COMPLETED；首阶段按 stageOrder 取最小）
    // 须先于下方流标前置闸（2026-10-23 修复轮 1）：历史 NOT_STARTED 卡死轮从未建
    // BidProject，自愈若排在流标闸后会被 BID_NOT_ABORTED 挡死、不可达
    const maxRound = item.stages.reduce((m, s) => Math.max(m, s.round ?? 1), 1);
    if (maxRound > 1) {
      const latestRound = item.stages.filter((s) => s.round === maxRound);
      const first = [...latestRound].sort((a, b) => a.stageOrder - b.stageOrder)[0];
      const untouched = !!first
        && first.status === PROJECT_STAGE_STATUS.IN_PROGRESS
        && first.completedAt === null
        && latestRound.every((s) => s.status !== PROJECT_STAGE_STATUS.COMPLETED);
      if (untouched) {
        throw new BadRequestException({ error: '已有新一轮采购等待开始，无需重复发起', code: 'REPROC_ALREADY_PENDING' });
      }
      // 存量自愈：历史 NOT_STARTED 死锁轮——激活既有轮次而非叠加新轮
      const legacyStuck = !!first
        && first.status === PROJECT_STAGE_STATUS.NOT_STARTED
        && latestRound.every((s) => s.status !== PROJECT_STAGE_STATUS.COMPLETED);
      if (legacyStuck) {
        await this.prisma.$transaction([
          this.prisma.projectManagementStage.update({
            where: { id: first.id },
            data: { status: PROJECT_STAGE_STATUS.IN_PROGRESS },
          }),
          this.prisma.projectManagementItem.update({
            where: { id: itemId },
            data: { currentStage: first.stageKey, currentRound: maxRound },
          }),
        ]);
        this.logger.log(`项目 ${itemId} 自愈激活第 ${maxRound} 轮首阶段 ${first.stageKey}（历史死锁数据）`);
        return { round: maxRound, inserted: 0, activated: true };
      }
    }

    // 前置：当前轮 BidProject 已终局且系流标（createdAt desc 与全库当前轮解析口径
    // 一致——同轮多行时取最新，防 findFirst 任意取行误判未流标）。
    // 流标判据三臂（CR-03 2026-11-12）：ABORTED 显式态；abortedAt 显式列（#79 延伸，
    // 两 abort 写点都置值、只置不清——联动流标 note 前缀「项目终止联动流标（」不匹配
    // startsWith('流标')，归档后若无此列即误拦再次采购）；riskNote 前缀启发式仅兜
    // 存量（列落地前的已归档流标行该列全 null，DTO 手工填亦不可靠但历史如此）。
    const currentRound = item.currentRound ?? 1;
    const bp = await this.prisma.bidProject.findFirst({
      where: { projectManagementItemId: itemId, round: currentRound },
      select: { stage: true, riskNote: true, abortedAt: true },
      orderBy: { createdAt: 'desc' },
    });
    const bpAborted = !!bp && (bp.stage === 'ABORTED' || !!bp.abortedAt || (bp.stage === 'ARCHIVED' && (bp.riskNote ?? '').startsWith('流标')));
    if (!bp || !bpAborted) {
      throw new ConflictException({
        error: '当前轮开评标流程尚未流标，请先发布流标公告完成流标，再发起再次采购',
        code: 'BID_NOT_ABORTED',
      });
    }

    // 删尾防御：当前轮尾部阶段挂有附件 → 拒绝（流标语义下不应有）
    const tailStages = item.stages.filter(
      (s) => (s.round ?? 1) === currentRound && TAIL_STAGE_KEYS.includes(s.stageKey),
    );
    if (tailStages.length) {
      const withAttachments = await this.prisma.projectManagementStage.findMany({
        where: { id: { in: tailStages.map((s) => s.id) } },
        select: { stageName: true, attachments: { select: { id: true } } },
      });
      const dirty = withAttachments.filter((s) => s.attachments.length > 0);
      if (dirty.length) {
        throw new ConflictException({
          error: `当前轮尾部阶段已挂材料（${dirty.map((s) => s.stageName).join('、')}），无法删除重排，请先人工处理`,
          code: 'TAIL_HAS_ATTACHMENTS',
        });
      }
    }

    // 基本信息差异更新（仅传入且有变化的字段落库）
    const infoData: Record<string, unknown> = {};
    const b = dto?.basicInfo ?? {};
    const strFields = ['requesterName', 'requesterDepartment', 'title', 'procurementCategory', 'projectReason', 'supplierRequirements', 'procurementOrganizationForm'];
    for (const f of strFields) {
      const v = (b as Record<string, unknown>)[f];
      if (typeof v === 'string' && v.trim() && v !== (item as unknown as Record<string, unknown>)[f]) infoData[f] = v.trim();
    }
    if (typeof b.budgetAmount === 'number' && b.budgetAmount !== Number(item.budgetAmount)) {
      infoData.budgetAmount = b.budgetAmount;
      // 预算文字形态（2026-12-02）：数值列落值时清文字列——两列互斥
      infoData.budgetAmountText = null;
    }
    if (typeof b.isAnnualBudget === 'boolean' && b.isAnnualBudget !== item.isAnnualBudget) infoData.isAnnualBudget = b.isAnnualBudget;
    if (typeof b.initiationDate === 'string' && b.initiationDate) {
      const d = parseInitiationDateInput(b.initiationDate);
      if (!item.initiationDate || d.getTime() !== item.initiationDate.getTime()) infoData.initiationDate = d;
    }
    if (method !== item.procurementMethod) infoData.procurementMethod = method;

    const newRound = maxRound + 1;
    // 追加式 stageOrder：删当前轮尾部后，新轮接在剩余阶段末尾
    const remainingMaxOrder = item.stages
      .filter((s) => !((s.round ?? 1) === currentRound && TAIL_STAGE_KEYS.includes(s.stageKey)))
      .reduce((m, s) => Math.max(m, s.stageOrder), 0);

    await this.prisma.$transaction(async (tx) => {
      // 旧轮流标终态标注（原 reproc 口径）：开标评标置 COMPLETED + 流标备注
      await tx.projectManagementStage.updateMany({
        where: { projectManagementItemId: itemId, round: currentRound, stageKey: 'BID_EVALUATION' },
        data: { status: PROJECT_STAGE_STATUS.COMPLETED, note: '已流标（重新采购）' },
      });
      if (tailStages.length) {
        await tx.projectManagementStage.deleteMany({ where: { id: { in: tailStages.map((s) => s.id) } } });
      }
      await tx.projectManagementStage.createMany({
        data: segment.map((s, i) => ({
          projectManagementItemId: itemId,
          stageKey: s.key,
          stageName: s.label,
          stageOrder: remainingMaxOrder + 1 + i,
          round: newRound,
          stageCode: item.projectCode ? stageCodeFor(item.projectCode, s.key, newRound) : null,
          status: i === 0 ? PROJECT_STAGE_STATUS.IN_PROGRESS : PROJECT_STAGE_STATUS.NOT_STARTED,
        })),
      });
      // 2026-10-28 二轮隔离：旧轮开标时间快照到旧轮 BidProject、PMI 字段清空——语义收窄为
      // 「当前轮值」（历史轮展示改读快照列）。2026-10-30 类型闸修复：PMI 列是自由文本（如
      // 「2026年4月17日9:00」）、快照列是 DateTime?——直赋字符串必炸 PrismaClientValidationError
      // （SWHI-ZJ-2026102002 实录）；parseFlexibleDate 尽力解析，不可解析置 null。
      // 「文件获取时间」快照停写（2026-11-20 用户裁定字段退役；清空保留作存量治理）。
      if (item.bidOpeningTime) {
        await tx.bidProject.updateMany({
          where: { projectManagementItemId: itemId, round: currentRound },
          data: {
            roundOpeningTime: parseFlexibleDate(item.bidOpeningTime),
          },
        });
      }
      await tx.projectManagementItem.update({
        where: { id: itemId },
        data: {
          ...infoData,
          currentStage: segment[0].key,
          currentRound: newRound,
          // 2026-10-28 二轮隔离：两时间字段语义收窄为「当前轮值」（旧值已快照到旧轮 BidProject）
          bidOpeningTime: null,
          documentAcquireTime: null,
          // 2026-10-30 用户裁定补齐：同轮次作用域的三个展示字段一并清空——项目概况
          //（旧轮采购文件提取物，新轮重编文件重新提取）、专家评审（新轮重新抽取）、
          // 供应商邀请/参与手动名单（新轮重新邀请；公告自动收集名单由参与端点轮界收口）
          projectOverview: null,
          expertInfo: null,
          invitedSuppliers: null,
        },
      });
    });

    this.logger.log(
      `项目 ${itemId} 再次采购：删当前轮尾部 ${tailStages.length} 个阶段，插入第 ${newRound} 轮（${segment.length} 个阶段，起点 ${segment[0].key}，方式 ${method}）`,
    );
    return { round: newRound, inserted: segment.length };
  }

  /**
   * 失效 /tmp 采购文件文本缓存（extractTenderFields 优先读它）。
   * 采购文件内容一旦变更（编辑器保存/段落保存/文本替换/删除附件）必须调用，
   * 否则左栏「AI 提取」继续读旧文本、提出旧的开标时间/获取时间/项目概况
   * （2026-10-12 实录：编辑器 saveAttachmentHtml 只清了 DB extractedText，
   *  /tmp 缓存未清 → 提取恒命中三天前的旧文本）。
   */
  private async invalidateTenderTextCache(projectId: string) {
    try {
      await unlink(getTenderTextCachePath(projectId));
    } catch {
      /* 缓存不存在即无事可做 */
    }
  }

  /**
   * 从已上传的采购文件重新提取 projectOverview / bidOpeningTime。
   * 用于上传时解析失败、用户手动触发重新提取的场景。
   * 限时等不到会整个转后台（@PmiPending）：请求先返回、识别还在跑，期间用户可能已经手填或确认了字段，所以：
   *  - 落库走条件写入（ExtractedFieldWriter）：只写自任务开始执行以来没被改过的字段；项目已不可变更
   *    （已归档、已终止、在回收站）时一步不写；
   *  - 开标时间确实写进去了才联动投标项目。
   */
  async extractTenderFields(itemId: string, field?: string, dryRun = false) {
    // 提前获取采购方式，用于适配不同采购方式的提取逻辑
    const itemMeta = await this.prisma.projectManagementItem.findUnique({
      where: { id: itemId },
      select: { procurementMethod: true },
    });
    const procurementMethod = itemMeta?.procurementMethod ?? undefined;
    // 基线在任何慢步骤之前拍；dryRun 不落库，不必拍
    const writer = dryRun ? null : await ExtractedFieldWriter.start(this.prisma, itemId);

    const cachePath = getTenderTextCachePath(itemId);
    let text: string;
    try {
      text = await readFile(cachePath, 'utf8');
      if (!text || text.length < 50) throw new Error('empty cache');
    } catch {
      const stage = await this.prisma.projectManagementStage.findFirst({
        where: { projectManagementItemId: itemId, stageKey: 'TENDER_DOCUMENT' },
        // 最新上传优先：多次上传采购文件主文件时，find 取到的应是最新一份
        include: { attachments: { orderBy: { createdAt: 'desc' } } },
      });
      if (!stage) throw new NotFoundException({ error: '未找到采购文件阶段', code: 'NOT_FOUND' });

      const tenderFile = stage.attachments.find(
        (a) => isTenderMainFile(a.fileName),
      );
      if (!tenderFile) throw new BadRequestException({ error: '未找到采购文件，请先上传', code: 'NO_TENDER_FILE' });

      try {
        text = await this.readAttachmentText(tenderFile.objectKey, tenderFile.mimeType, tenderFile.fileName);
        try { await writeFile(cachePath, text, 'utf8'); } catch {}
      } catch (e) {
        this.logger.warn(`[extractTenderFields] 文件读取失败，回退 DB: ${(e as Error)?.message}`);
        const item = await this.prisma.projectManagementItem.findUnique({
          where: { id: itemId },
          select: { projectOverview: true, bidOpeningTime: true },
        });
        const fallback: Record<string, string | null> = {
          projectOverview: item?.projectOverview ?? null,
          bidOpeningTime: item?.bidOpeningTime ?? null,
        };
        return field ? { [field]: fallback[field] ?? null } : fallback;
      }
    }
    this.logger.log(`[extractTenderFields] ${text.length} chars, field=${field ?? 'all'}`);

    // 只提取指定字段（或全部）
    const wants = (f: string) => !field || field === f;
    const updateData: Record<string, string> = {};
    const result: Record<string, string | null> = {};

    if (wants('projectOverview')) {
      // 显式点击「AI 提取」（field 传入）→ AI 优先：正则只复述「项目概况」模板套话（2026-10-15
      // 实录），点名要 AI 就给实质提取（prompt 限采买标的/范围、排除条款性套话），AI 落空回退正则；
      // AI 产物免二次抛光（本就成段干净散文，再过 LLM 只加 25-60s）。自动路径仍正则优先+抛光
      // （省时，模板文档正则已够用）。
      const explicitOverview = field === 'projectOverview';
      let fromAi = false;
      let raw: string | null = null;
      if (explicitOverview) {
        raw = await this.aiExtractProjectOverview(text, procurementMethod);
        fromAi = !!raw;
      }
      if (!raw) raw = extractProjectOverviewFromText(text, procurementMethod);
      if (!raw && !explicitOverview) raw = await this.aiExtractProjectOverview(text, procurementMethod);
      // 落库口终极闸：抛光是 LLM 改写、长度无硬保证（2026-10-16 稳健性加固）
      const val = capOverviewLength(raw && !fromAi ? await this.aiMinimalPolish(raw) : raw);
      if (val) updateData.projectOverview = val;
      result.projectOverview = val;
    }
    if (wants('bidOpeningTime')) {
      // 规则提取落空时 AI 兜底（与 projectOverview 同口径）——
      // 旧版无兜底，直接采购模板改「开标时间」标签后正则不认 → 恒报「未能提取到该字段信息」
      let raw = this.extractBidOpeningTimeFromText(text, procurementMethod);
      if (!raw) raw = await this.aiExtractBidOpeningTime(text);
      const val = raw ? await this.aiNormalizeBidOpeningTime(raw) : null;
      if (val) updateData.bidOpeningTime = val;
      result.bidOpeningTime = val;
    }
    // 公告字段（2026-12-07 变更弹窗「AI 提取并优化」）：工期要求/供应商资格条件及采购文件获取
    // （栏目名 2026-12-14 改名，原「报名方式及条件」）——散文段落无稳定正则可循，AI 直提；
    // 只返回不落库（非 PMI 列，updateData 不动）
    if (wants('scheduleRequirements')) {
      result.scheduleRequirements = await this.aiExtractAnnouncementField(text, 'scheduleRequirements');
    }
    if (wants('registrationMethod')) {
      result.registrationMethod = await this.aiExtractAnnouncementField(text, 'registrationMethod');
    }

    // 直接采购「拟定供应商」不再写入 awardedSupplier（2026-10-16 收口）：「中标单位」
    // 在开标评标完成前恒空——合法写入时点 = 评标结果回写/定标审批表/中标通知书/合同附件。
    // 公告向导的「核对供应商」继续走 checkSupplierChange（只读提取，不写库）。

    // dryRun（2026-11-11 变更体系）：只返回提取值不落库——变更弹窗 AI 预填用，登记时统一留痕
    if (!dryRun && Object.keys(updateData).length > 0) {
      const applied = await writer!.update(updateData);
      // 开标时间一致性（2026-11-09 用户裁定）：AI 提取落库后同步当前轮开标前 BidProject。
      // 识别期间开标时间被人工改过的，写入会被条件写入挡下——没写进去就不联动，
      // 否则投标项目的开标与截止时间仍会被机器值改掉
      if (applied.includes('bidOpeningTime')) {
        await this.syncBidProjectOpeningFromPmi(itemId, updateData.bidOpeningTime);
      }
    }
    return field ? { [field]: result[field] ?? null } : result;
  }

  /**
   * 直接采购 03（谈判文件）完成前综合分析（2026-11-18 用户裁定）：读取需求/立项/谈判文件
   * 三步骤当轮全部附件，AI 综合写出项目概况与开标时间——只返回不落库，由前端完成确认弹窗
   * 展示、用户可修改，确认时随 updateExtractedInfo 写入（「采购文件获取时间」项已随字段退役删除）。
   * 开标时间宁空勿假：材料无明确时点则返回空串，严禁编造。
   */
  async analyzeDirectProcurementCompletion(itemId: string, roundParam?: number) {
    const project = await this.prisma.projectManagementItem.findUnique({
      where: { id: itemId },
      select: { procurementMethod: true, currentRound: true },
    });
    if (!project) throw new NotFoundException({ error: '项目不存在', code: 'NOT_FOUND' });
    if (project.procurementMethod !== '直接采购') {
      throw new BadRequestException({ error: '本分析仅适用于直接采购项目。', code: 'NOT_DIRECT_PROCUREMENT' });
    }
    const round = roundParam ?? project.currentRound ?? 1;

    const STAGE_LABELS: Record<string, string> = {
      PROCUREMENT_DEMAND: '采购需求',
      INITIATION: '采购立项',
      TENDER_DOCUMENT: '谈判文件',
    };
    const stages = await this.prisma.projectManagementStage.findMany({
      where: { projectManagementItemId: itemId, stageKey: { in: Object.keys(STAGE_LABELS) }, round },
      include: { attachments: { orderBy: { createdAt: 'asc' } } },
    });
    const allAttachments = stages
      .sort((a, b) => a.stageOrder - b.stageOrder)
      .flatMap((s) => s.attachments.map((att) => ({ ...att, stageLabel: STAGE_LABELS[s.stageKey] })));
    if (allAttachments.length === 0) {
      throw new BadRequestException({
        error: '请先在「谈判文件」步骤上传文件（需求/立项步骤的材料也将纳入综合分析），再标记本阶段完成。',
        code: 'DIRECT_TENDER_FILE_REQUIRED',
      });
    }

    // 文件指纹缓存（2026-11-18 用户裁定）：文件集未变 → 直接返回上次分析结果，不重跑 LLM。
    // 指纹 = 三步骤当轮附件集的 id/objectKey/fileName/fileSize 稳定哈希——内容替换会换
    // objectKey（saveAttachmentHtml 原地换 key）、增删附件均改变集合，指纹即变触发重析。
    // 存储沿用 SystemConfig 键值表（与 company-data-fingerprint 洞察缓存同载体，零迁移）。
    const fingerprint = createHash('sha256')
      .update(allAttachments.map((a) => `${a.id}|${a.objectKey}|${a.fileName}|${a.fileSize ?? 0}`).sort().join('\n'))
      .digest('hex')
      .slice(0, 32);
    const cacheKey = `pm-direct-analysis:${itemId}:r${round}`;
    const cachedRow = await this.prisma.systemConfig.findUnique({ where: { key: cacheKey } });
    if (cachedRow) {
      try {
        const cached = JSON.parse(cachedRow.value) as {
          fingerprint: string;
          projectOverview: string;
          bidOpeningTime: string;
          filesAnalyzed: string[];
          filesFailed: string[];
          generatedAt: string;
        };
        if (cached.fingerprint === fingerprint) {
          return {
            projectOverview: cached.projectOverview ?? '',
            bidOpeningTime: cached.bidOpeningTime ?? '',
            filesAnalyzed: cached.filesAnalyzed ?? [],
            filesFailed: cached.filesFailed ?? [],
            cached: true as const,
            generatedAt: cached.generatedAt,
          };
        }
      } catch { /* 损坏缓存按 miss 处理，重析后覆写 */ }
    }

    // 逐文件抽取文本（失败跳过不阻塞），单文件 12k / 总量 48k 字预算防 LLM 过载
    const PER_FILE_CAP = 12_000;
    const TOTAL_CAP = 48_000;
    const parts: string[] = [];
    const filesAnalyzed: string[] = [];
    const filesFailed: string[] = [];
    let used = 0;
    for (const att of allAttachments) {
      if (used >= TOTAL_CAP) break;
      try {
        const text = await this.readAttachmentText(att.objectKey, att.mimeType, att.fileName);
        if (!text || text.length <= 20) continue;
        const slice = text.slice(0, Math.min(PER_FILE_CAP, TOTAL_CAP - used));
        parts.push(`【${att.stageLabel} - ${att.fileName}】\n${slice}`);
        used += slice.length;
        filesAnalyzed.push(`${att.stageLabel}·${att.fileName}`);
      } catch {
        filesFailed.push(`${att.stageLabel}·${att.fileName}`);
      }
    }
    if (parts.length === 0) {
      throw new BadRequestException({
        error: `文件内容解析失败（共 ${allAttachments.length} 个文件），请检查文件后重试。`,
        code: 'DIRECT_ANALYSIS_EMPTY',
      });
    }

    const systemPrompt =
      '你是采购文件信息分析助手。以下是一个直接采购项目的全套材料（含采购需求、采购立项、谈判文件步骤的文件内容）。' +
      '请综合全部材料，输出 JSON：{"projectOverview": "...", "bidOpeningTime": "..."}。\n' +
      'projectOverview（项目概况）：80-300 字概括——项目背景与采购事项、采购标的与数量、主要技术要求；' +
      '只描述"买什么"，不罗列资格门槛/商务条款；材料中没有实质内容则给空字符串。\n' +
      'bidOpeningTime（开标时间）：从材料中的开标/谈判/响应文件提交截止等明确时点推导，规范化为"YYYY年M月D日H:MM"（24 小时制）；' +
      '仅有日期无时分的按"下午"补 14:00、其余补 9:00；材料中无任何明确时点则给空字符串——宁空勿假，严禁编造。\n' +
      '只输出 JSON 本体，不要 markdown 代码块或解释。';
    let projectOverview = '';
    let bidOpeningTime = '';
    try {
      const raw = await this.aiService.chat(systemPrompt, parts.join('\n\n'), 0.2, undefined, undefined, {
        maxTokens: 4096, timeoutMs: 120_000, retries: 1,
      });
      const jsonText = raw?.match(/\{[\s\S]*\}/)?.[0] ?? '';
      const parsed = JSON.parse(jsonText) as { projectOverview?: unknown; bidOpeningTime?: unknown };
      const po = parsed.projectOverview;
      const bt = parsed.bidOpeningTime;
      if (typeof po === 'string' && po.trim()) {
        const capped = capOverviewLength(po.trim());
        if (capped) projectOverview = capped;
      }
      if (typeof bt === 'string' && /\d{4}年\d{1,2}月\d{1,2}日/.test(bt)) {
        bidOpeningTime = bt.trim().replace(/\s+/g, '');
      }
    } catch (e) {
      this.logger.warn(`[analyzeDirectProcurementCompletion] AI 解析失败: ${(e as Error)?.message}`);
    }

    const record = {
      fingerprint,
      projectOverview,
      bidOpeningTime,
      filesAnalyzed,
      filesFailed,
      generatedAt: new Date().toISOString(),
    };
    try {
      await this.prisma.systemConfig.upsert({
        where: { key: cacheKey },
        update: { value: JSON.stringify(record) },
        create: { key: cacheKey, value: JSON.stringify(record) },
      });
    } catch { /* 缓存写失败不影响本次返回 */ }
    return { ...record, cached: false as const };
  }

  /**
   * 开标时间一致性同步（2026-11-09 用户裁定）：项目基本信息「采购文件」的开标时间（PMI
   * bidOpeningTime）为唯一权威——一切写路径（手改 updateExtractedInfo / AI 提取 extractTenderFields /
   * 上传提取）更新后，当前轮开标前（DOWNLOAD/SUBMIT）BidProject 的 openTime/deadline 须对齐
   * （deadline=openTime−BID_DEADLINE_BEFORE_OPENING_MS，同 opening-deadline.util 口径），时间轴、
   * 供应商邀请、专家抽取三端读面才一致。BidProject 常早于提取创建（openTime 落 fallback=立项日、
   * deadline 落兜底 now+24h，时间轴错乱），未开标前回填修正；已进入 OPENING 及之后不回写——
   * 开标时间是已执行的过程事实（延时开标等流程拥有权威），基本信息修改不追溯。失败不阻断主流程。
   */
  async syncBidProjectOpeningFromPmi(projectId: string, bidOpeningTime: string) {
    try {
      const parsed = parseBidOpeningTime(bidOpeningTime);
      if (!parsed) return;
      const bp = await this.prisma.bidProject.findFirst({
        where: { projectManagementItemId: projectId },
        orderBy: { round: 'desc' },
        select: { id: true, stage: true, openTime: true },
      });
      const preOpening = bp && (bp.stage === 'DOWNLOAD' || bp.stage === 'SUBMIT');
      if (bp && preOpening && bp.openTime.getTime() !== parsed.getTime()) {
        await this.prisma.bidProject.update({
          where: { id: bp.id },
          data: {
            openTime: parsed,
            deadline: new Date(parsed.getTime() - BID_DEADLINE_BEFORE_OPENING_MS),
          },
        });
        this.logger.log(`开标时间同步：PMI ${bidOpeningTime} → BidProject ${bp.id}（deadline=openTime−间隔常量）`);
      }
    } catch (e) {
      this.logger.warn(`开标时间同步 BidProject 失败（不阻断）: ${(e as Error).message}`);
    }
  }

  /**
   * 拟定供应商核对：重新解析采购文件提取当前供应商名（纯公司名），只读不写库。
   * 供公告「拟定供应商名称」字段的核对按钮判断「供应商是否已更换」——
   * 前端以公告草稿 supplierName 为比对基线（2026-10-16 起 awardedSupplier 开标评标前恒空，
   * current 字段仅为接口兼容保留，无消费方）；确认更新只改公告草稿字段，不写 PMI。
   */
  async checkSupplierChange(itemId: string) {
    const item = await this.prisma.projectManagementItem.findUnique({
      where: { id: itemId },
      select: { awardedSupplier: true },
    });
    if (!item) throw new NotFoundException({ error: '项目不存在', code: 'NOT_FOUND' });

    // 取采购文件文本（缓存优先，回退 MinIO 下载解析）
    const cachePath = getTenderTextCachePath(itemId);
    let text: string;
    try {
      text = await readFile(cachePath, 'utf8');
      if (!text || text.length < 50) throw new Error('empty cache');
    } catch {
      const stage = await this.prisma.projectManagementStage.findFirst({
        where: { projectManagementItemId: itemId, stageKey: 'TENDER_DOCUMENT' },
        // 最新上传优先：多次上传采购文件主文件时，find 取到的应是最新一份
        include: { attachments: { orderBy: { createdAt: 'desc' } } },
      });
      const tenderFile = stage?.attachments.find(
        (a) => isTenderMainFile(a.fileName),
      );
      if (!tenderFile) {
        return { current: item.awardedSupplier ?? '', extracted: null, changed: false, reason: '未找到采购文件' };
      }
      try {
        text = await this.readAttachmentText(tenderFile.objectKey, tenderFile.mimeType, tenderFile.fileName);
        try { await writeFile(cachePath, text, 'utf8'); } catch {}
      } catch (e) {
        this.logger.warn(`[checkSupplierChange] 采购文件解析失败: ${(e as Error).message}`);
        return { current: item.awardedSupplier ?? '', extracted: null, changed: false, reason: '采购文件解析失败' };
      }
    }

    const extracted = extractAwardedSupplierFromText(text) || null;
    const normalize = (n: string) => n.replace(/\s+/g, '');
    const current = item.awardedSupplier?.trim() ?? '';
    const changed = !!extracted && !!current && normalize(extracted) !== normalize(current);
    return {
      current,
      extracted,
      changed,
      reason: extracted ? null : '未能从采购文件中提取到供应商名称——若刚在采购文件编写中修改了供应商，请重新导出并上传采购文件后再核对',
    };
  }

  /** 直接采购供应商抽选：读取立项/需求/采购文件内容，AI 推荐 3-5 家供应商 */
  async recommendSuppliersForProject(itemId: string) {
    const project = await this.prisma.projectManagementItem.findUnique({
      where: { id: itemId },
      select: {
        title: true, procurementMethod: true, procurementCategory: true,
        requesterDepartment: true, budgetAmount: true,
        projectReason: true, supplierRequirements: true, projectOverview: true,
      },
    });
    if (!project) throw new NotFoundException({ error: '项目不存在', code: 'NOT_FOUND' });

    // 收集各阶段文档文本（立项、需求、采购文件）
    const contextParts: string[] = [];
    contextParts.push(`项目名称：${project.title || ''}`);
    contextParts.push(`采购方式：${project.procurementMethod || ''}`);
    contextParts.push(`采购类别：${project.procurementCategory || ''}`);
    contextParts.push(`需求部门：${project.requesterDepartment || ''}`);
    if (project.budgetAmount != null) contextParts.push(`预算金额：${Number(project.budgetAmount).toLocaleString('zh-CN')}`);
    if (project.projectReason) contextParts.push(`立项事由：${project.projectReason}`);
    if (project.supplierRequirements) contextParts.push(`供方要求：${project.supplierRequirements}`);
    if (project.projectOverview) contextParts.push(`项目概况/采购内容：${project.projectOverview}`);

    // 读取各阶段附件文本
    const stages = await this.prisma.projectManagementStage.findMany({
      where: { projectManagementItemId: itemId, stageKey: { in: ['PROCUREMENT_DEMAND', 'INITIATION', 'TENDER_DOCUMENT'] } },
      include: { attachments: true },
    });
    for (const stage of stages) {
      for (const att of stage.attachments.slice(0, 3)) {
        try {
          const text = await this.readAttachmentText(att.objectKey, att.mimeType, att.fileName);
          if (text && text.length > 20) {
            contextParts.push(`【${stage.stageKey} - ${att.fileName}】${text.slice(0, 4000)}`);
          }
        } catch { /* 单个文件读取失败不阻塞 */ }
      }
    }

    const context = contextParts.join('\n\n');

    // 候选池：真实供应商库
    // 旧实现只对 LLM 说「从供应商库中推荐」却不喂名单、不校验结果——LLM 凭行业常识
    // 编造「四川诺克机械」等库外公司名，用户可选到库里不存在的供应商。现改为：
    // 库内 APPROVED 供应商经关键词粗筛后作为候选名单喂给 AI，且返回结果强制校验命中名单。
    const pool = await this.prisma.supplier.findMany({
      where: { status: 'APPROVED' },
      select: {
        name: true,
        tags: true,
        businessScope: true,
        classification: { select: { name: true } },
      },
      take: 600,
    });
    if (pool.length === 0) {
      return { suppliers: [], contextSummary: '供应商库为空（无已入库供应商），无法推荐' };
    }

    // 关键词粗筛：项目标题/类别/事由与供应商 名称/标签/经营范围 匹配计分，取 top 60；
    // 无命中时退化为库内前 60（按名称稳定排序），保证 AI 始终有真实候选可选。
    const keywords = [project.title, project.procurementCategory, project.projectReason, project.supplierRequirements]
      .filter(Boolean).join(' ')
      .replace(/[（）()【】\[\]、，。：:;；/\\\-—_*]/g, ' ');
    const kwSet = [...new Set(keywords.split(/\s+/).filter((k) => k.length >= 2))];
    const scored = pool.map((s) => {
      const hay = `${s.name} ${(s.tags || []).join(' ')} ${s.businessScope || ''} ${s.classification?.name || ''}`;
      let score = 0;
      for (const kw of kwSet) if (hay.includes(kw)) score++;
      return { s, score };
    });
    const shortlist = scored
      .sort((a, b) => b.score - a.score || a.s.name.localeCompare(b.s.name, 'zh'))
      .slice(0, 60)
      .map(({ s }) => {
        const tags = (s.tags || []).slice(0, 4).join('、');
        const scope = (s.businessScope || '').slice(0, 60);
        return `- ${s.name}${tags ? `（${tags}）` : ''}${scope ? `：${scope}` : ''}`;
      })
      .join('\n');

    // 调用 AI 推荐（从给定名单中选择，不得编造）
    const systemPrompt = `你是采购供应商智能推荐助手。根据项目采购信息，从下面给出的【候选供应商名单】中推荐 3-5 家最合适的供应商。
【候选供应商名单】（只能从这个名单中选择，名单之外的公司一律不得输出）：
${shortlist}

请输出一个 JSON 对象，结构固定为：
{
  "suppliers": [
    {"name": "供应商名称", "reason": "推荐理由（50字以内）", "matchScore": 85}
  ]
}
要求：
1. name 必须与候选名单中的名称逐字一致（可省略名单中括号内的补充说明），严禁编造名单之外的公司名
2. 推荐理由基于项目的实际采购内容和要求
3. matchScore 为 0-100 的匹配度评分
4. 只输出 JSON，不要任何解释`;

    const normalizeName = (n: string) => n.replace(/\s+/g, '').toLowerCase();
    const poolNames = new Set(pool.map((s) => normalizeName(s.name)));

    try {
      const result = await this.aiService.chatJson<{
        suppliers: Array<{ name: string; reason: string; matchScore: number }>;
      }>(systemPrompt, context.slice(0, 4000), 0.3);
      // 幻觉兜底：AI 输出的名称必须命中库内名单，未命中的直接丢弃
      const validated = (result.suppliers || [])
        .filter((s) => s?.name && poolNames.has(normalizeName(s.name)))
        .slice(0, 5);
      return {
        suppliers: validated,
        contextSummary: context.slice(0, 500),
      };
    } catch {
      // AI 不可用时返回空列表
      return { suppliers: [], contextSummary: context.slice(0, 500) };
    }
  }

  /**
   * 部门编号发号：{部门编码}-{年度}-{部门内顺序号 3 位}，如 GCKC-2026-003。
   * - 部门编码取 Department.code（按 requesterDepartment 匹配；无 code 时生成并回写）
   * - 顺序号 = 同部门编码 + 同年度已用最大号 +1；跨年自动从 001 重新起号
   * - 防重：FOR UPDATE 锁部门行作为发号临界区（同部门并发立项排队），须在事务内调用
   */
  private async allocateDepartmentNumber(
    tx: Prisma.TransactionClient,
    requesterDepartment: string,
    year: number,
  ): Promise<string | null> {
    if (!requesterDepartment?.trim()) return null;
    // 部门匹配（与既有 normalizeDepartment 语义一致：先精确后包含）
    let dept = await tx.department.findFirst({ where: { name: requesterDepartment.trim() } });
    if (!dept) {
      dept = await tx.department.findFirst({
        where: { OR: [{ name: { contains: requesterDepartment.trim() } }, { name: { contains: requesterDepartment.trim().split('/')[0] } }] },
      });
    }
    if (!dept) {
      // 无部门主数据 → 建行（code 自动生成：名称内 ASCII 字母提取，不足则 D + 行尾 4 位）
      const ascii = (requesterDepartment.match(/[A-Za-z]{2,}/g) || []).join('').toUpperCase();
      const code = ascii.length >= 2 ? ascii.slice(0, 6) : null;
      dept = await tx.department.create({ data: { name: requesterDepartment.trim(), ...(code ? { code } : {}) } });
    }
    if (!dept.code) {
      const code = 'D' + dept.id.slice(-5).toUpperCase();
      await tx.department.update({ where: { id: dept.id }, data: { code } });
      dept = { ...dept, code };
    }
    // 发号临界区：锁部门行（同部门并发立项在此排队）
    await tx.$queryRaw`SELECT id FROM "Department" WHERE id = ${dept.id} FOR UPDATE`;
    const prefix = `${dept.code}-${year}-`;
    const last = await tx.projectManagementItem.findFirst({
      where: { departmentNumber: { startsWith: prefix } },
      orderBy: { departmentNumber: 'desc' },
      select: { departmentNumber: true },
    });
    // where startsWith 保证命中行非空，但列为 nullable——空值/解析失败按 0 起号
    const lastSeq = last?.departmentNumber ? Number(last.departmentNumber.slice(prefix.length)) || 0 : 0;
    return `${prefix}${String(lastSeq + 1).padStart(3, '0')}`;
  }

  /** 创建人：只认登录人（第三个参数），不读请求体——`createdById` 已从 DTO 删除（2026-12 审计第 2 处）。
   *  opts.historicalImport（2026-12-13 评审跟进）：importedAt 标记改由专用导入端点服务端派生——
   *  普通 create 不再收客户端自报的 isHistoricalImport（此前任何建项目角色都能伪造标记，
   *  再经 allowIncomplete 带过归档写 AWARDED 轮次）。 */
  async createFromInitiation(
    dto: CreateProjectFromInitiationDto,
    companyStamp: { companyId?: string; companyName?: string } = {},
    operatorId?: string,
    opts: { historicalImport?: boolean } = {},
  ) {
    // name 唯一性改公司内（2026-11-02）——upsert by name 改 findFirst+create
    const foundDept = await this.prisma.department.findFirst({ where: { name: dto.requesterDepartment }, select: { id: true } });
    if (!foundDept) await this.prisma.department.create({ data: { name: dto.requesterDepartment } });

    // Determine stages based on procurement method, then adjust for uploaded documents
    const isSmallPurchase = dto.procurementMethod === '小额采购';
    // 多文件归一（2026-11-11 用户裁定：需求/立项支持多文件上传识别）——数组优先，单数字段向后兼容
    const demandAtts = dto.demandAttachments?.length
      ? dto.demandAttachments
      : dto.demandAttachment
        ? [dto.demandAttachment]
        : [];
    const initiationAtts = dto.initiationAttachments?.length
      ? dto.initiationAttachments
      : dto.initiationAttachment
        ? [dto.initiationAttachment]
        : [];
    const hasDemand = !!(dto.hasProcurementDemand && demandAtts.length > 0);
    const hasInitiation = initiationAtts.length > 0;

    type StageKey = typeof PROJECT_WORKFLOW_STAGES[number]['key'];

    const SMALL_PURCHASE_DEMAND_STAGE = { key: 'PROCUREMENT_DEMAND' as StageKey, label: '采购需求' };
    const SMALL_PURCHASE_INITIATION_STAGE = { key: 'INITIATION' as StageKey, label: '项目立项' };
    const CONTRACT_STAGE = { key: 'CONTRACT' as StageKey, label: '合同' };

    // Build stages list
    // 采购需求/采购立项步骤恒在（2026-11-16 用户裁定）：未上传对应文件的步骤保留 NOT_STARTED，
    // 建项后被 currentStage 越过即由读端「待补充」机制接管（补传补录）——不再按上传裁剪步骤
    const stagesToCreate: Array<{ readonly key: StageKey; readonly label: string }> = isSmallPurchase
      ? [SMALL_PURCHASE_DEMAND_STAGE, SMALL_PURCHASE_INITIATION_STAGE, CONTRACT_STAGE]
      : (METHOD_STAGE_TEMPLATES[dto.procurementMethod] ?? METHOD_STAGE_TEMPLATES['询比采购']) as Array<{ readonly key: StageKey; readonly label: string }>;

    // Determine the first active stage based on which documents were uploaded
    let firstActiveStage: StageKey;
    if (hasDemand && !hasInitiation) {
      // Only demand form → land on INITIATION (or CONTRACT for small purchases)
      firstActiveStage = isSmallPurchase ? 'CONTRACT' : 'INITIATION';
    } else if (isSmallPurchase) {
      firstActiveStage = 'CONTRACT';
    } else {
      // Only initiation form or both forms → 第一个待办阶段按实际模板取「补记 COMPLETED 的
      // 最后一个前置阶段之后的第一个非锁定阶段」，不能写死 TENDER_DOCUMENT——直接采购模板
      // 没有「采购文件」步骤（立项后直接进公告公示），写死会使该方式项目建项后无任何
      // 进行中阶段且 currentStage 指向不存在的阶段（实录 2026-09-11：01/02 已完成、03 待解锁）
      const lastPrefillKey: StageKey = 'INITIATION';
      const prefillIndex = stagesToCreate.findIndex((s) => s.key === lastPrefillKey);
      const afterPrefill = stagesToCreate
        .slice(prefillIndex + 1)
        .find((s) => !LOCKED_STAGES.has(s.key));
      firstActiveStage = afterPrefill?.key ?? stagesToCreate[0]!.key;
    }

    const createdProject = await this.prisma.$transaction(async (tx) => {
      // 自动生成项目编号：公司编码-采购方式拼音首字母-当日 YYYYMMDD-当日全局顺序号（2026-09-16 三段式）
      const now = new Date();
      const projectCode = await generatePmiProjectCode(tx, {
        companyId: companyStamp.companyId ?? null,
        procurementMethod: dto.procurementMethod,
      });
      const gbProjectCode = await this.gbCode.allocateProjectCode().catch(() => null); // A1（B.4.3.2）

      // 部门编号发号（人工传入尊重人工；否则按 部门编码-年度-顺序号 分配，锁部门行防并发重号）
      const allocatedDeptNo = dto.departmentNumber?.trim()
        ? undefined
        : await this.allocateDepartmentNumber(tx, dto.requesterDepartment, now.getFullYear()).catch(() => null);
      const project = await tx.projectManagementItem.create({
        data: {
          projectCode,
          ...(gbProjectCode ? { gbProjectCode } : {}),
          departmentNumber: dto.departmentNumber?.trim() || allocatedDeptNo || null,
          title: dto.procurementTitle,
          requesterName: dto.requesterName,
          requesterDepartment: dto.requesterDepartment,
          procurementMethod: dto.procurementMethod,
          procurementCategory: dto.procurementCategory,
          procurementOrganizationForm: dto.procurementOrganizationForm,
          // 预算文字形态（2026-12-02）：填文字时原文落 budgetAmountText、数值列清零
          budgetAmount: dto.budgetAmountText?.trim() ? 0 : dto.budgetAmount,
          budgetAmountText: dto.budgetAmountText?.trim() || null,
          isAnnualBudget: dto.isAnnualBudget,
          projectReason: dto.projectReason,
          supplierRequirements: dto.supplierRequirements,
          // B1：采购方案要素（7.2.1.2）
          implementerName: dto.implementerName ?? null,
          contractPricingType: dto.contractPricingType ?? null,
          sectionPlan: dto.sectionPlan ?? null,
          activitySchedule: dto.activitySchedule ?? null,
          riskMeasures: dto.riskMeasures ?? null,
          initiationDate: dto.initiationDate
            ? parseInitiationDateInput(dto.initiationDate)
            : null,
          currentStage: firstActiveStage,
          status: PROJECT_MANAGEMENT_STATUS.ACTIVE,
          // 历史数据导入（2026-11-30 台账向导）：打标记——后续 import-fields 回填端点与
          // 归档采购日期直传仅认带标记项目，防其成为绕过「变更/补遗」留痕的旁路。
          // 2026-12-13：标记只经 POST /project-management/import 服务端派生，DTO 不再收
          importedAt: opts.historicalImport === true ? now : null,
          createdById: operatorId ?? null,
          companyId: companyStamp.companyId ?? null,
          companyName: companyStamp.companyName ?? null,
          hasProcurementDemand: dto.hasProcurementDemand,
          demandRequesterName: dto.demandFields?.requesterName ?? null,
          demandDepartment: dto.demandFields?.requesterDepartment ?? null,
          demandProcurementTitle: dto.demandFields?.procurementTitle ?? null,
          demandProjectReason: dto.demandFields?.projectReason ?? null,
          demandSupplierReqs: dto.demandFields?.supplierRequirements ?? null,
          demandBudgetAmount: dto.demandFields?.budgetAmount ?? null,
          demandProcurementCategory: dto.demandFields?.procurementCategory ?? null,
          demandProcurementMethod: dto.demandFields?.procurementMethod ?? null,
          demandProject: dto.demandFields?.demandProject ?? null,
          demandContractNumber: dto.demandFields?.demandContractNumber ?? null,
        },
      });

      // Create stages with status determined by uploaded documents
      await tx.projectManagementStage.createMany({
        data: stagesToCreate.map((stage, index) => {
          let status: ProjectStageStatusValue = PROJECT_STAGE_STATUS.NOT_STARTED;

          if (hasDemand && !hasInitiation) {
            // Only demand form
            if (stage.key === 'PROCUREMENT_DEMAND') {
              status = PROJECT_STAGE_STATUS.COMPLETED;
            } else if (stage.key === 'INITIATION' && !isSmallPurchase) {
              status = PROJECT_STAGE_STATUS.IN_PROGRESS;
            }
          } else if (!hasDemand && hasInitiation) {
            // Only initiation form
            if (stage.key === 'INITIATION') {
              status = PROJECT_STAGE_STATUS.COMPLETED;
            }
          } else if (hasDemand && hasInitiation) {
            // Both forms
            if (stage.key === 'PROCUREMENT_DEMAND' || stage.key === 'INITIATION') {
              status = PROJECT_STAGE_STATUS.COMPLETED;
            }
          }

          // Mark the first active stage as IN_PROGRESS
          if (stage.key === firstActiveStage && status === PROJECT_STAGE_STATUS.NOT_STARTED) {
            status = PROJECT_STAGE_STATUS.IN_PROGRESS;
          }

          if (LOCKED_STAGES.has(stage.key)) {
            status = PROJECT_STAGE_STATUS.COMPLETED;
          }

          return {
            projectManagementItemId: project.id,
            stageKey: stage.key,
            stageName: stage.label,
            stageOrder: index + 1,
            stageCode: stageCodeFor(projectCode, stage.key, 1),
            status,
          };
        }),
      });

      // Set completion time for PROCUREMENT_DEMAND if completed (demand form uploaded)
      if (hasDemand) {
        const demandStage = await tx.projectManagementStage.findFirst({
          where: { projectManagementItemId: project.id, stageKey: 'PROCUREMENT_DEMAND' },
        });
        if (demandStage) {
          await tx.projectManagementStage.update({
            where: { id: demandStage.id },
            data: { completedAt: new Date() },
          });

          // Demand attachments：凭记录 id 认领解析入口登记的暂存行（多文件逐份挂到需求阶段）
          await this.claimStagedAttachments(
            tx,
            demandAtts,
            { projectManagementItemId: project.id, projectManagementStageId: demandStage.id },
            operatorId,
          );
        }
      }

      // Set completion time for INITIATION if completed (initiation form uploaded)
      if (hasInitiation) {
        const initiationStage = await tx.projectManagementStage.findFirst({
          where: { projectManagementItemId: project.id, stageKey: 'INITIATION' },
        });
        if (initiationStage) {
          await tx.projectManagementStage.update({
            where: { id: initiationStage.id },
            data: { completedAt: new Date() },
          });

          // Initiation attachments：同上，挂到立项阶段
          await this.claimStagedAttachments(
            tx,
            initiationAtts,
            { projectManagementItemId: project.id, projectManagementStageId: initiationStage.id },
            operatorId,
          );
        }
      }

      return project;
    });

    // Trigger analysis for the initiation stage (fire-and-forget) — must NOT be awaited:
    // refreshProjectAnalysis can take minutes (PDF parse + LLM); blocking here makes the
    // create endpoint hang and tempts resubmit, which reuses the same objectKey and trips
    // the Attachment unique constraint → 500 → confusing "登录失败" despite committed tx.
    void this.refreshProjectAnalysis(createdProject.id).catch(() => {
      this.logger.warn(
        `Project ${createdProject.id} created but analysis failed; it will be retried later.`,
      );
    });

    return createdProject;
  }

  async extractInitiationFromUploadedFile(
    file: Express.Multer.File,
    uploadedById?: string,
  ) {
    this.assertExtractFileKind(file);

    const { absolutePath, attachment } = await this.persistUploadedFile(
      file,
      'initiation',
      uploadedById,
    );
    // 落盘即登记（2026-12 审计第 2 处）：先建暂存行再取文——取文失败也不留一个库里没账的文件
    const registered = await this.registerStagedAttachment(file, attachment, uploadedById);

    const extractedText = await this.extractFileText(
      absolutePath,
      file.mimetype,
      file.originalname,
    );

    return {
      fields: await this.extractInitiationFieldsFromText(extractedText),
      attachment: registered,
      extractedText,
    };
  }

  /** 历史数据导入·识别任务登记表（进程内，向导会话级短任务）。同步长操作穿 :3005 代理
   * 15 秒响应时限必 504（2026-11-30 生产实录）——照 knowledge reindex 先例改 202+后台
   * 任务+轮询：POST 立即返 taskId，取文（含 OCR 兜底）与 LLM 提取在后台执行。 */
  private importExtractTasks = new Map<string, {
    status: 'running' | 'done' | 'failed';
    startedAt: number;
    fields?: Record<string, unknown>;
    sources?: string[];
    error?: string;
    /** 后台执行体（测试等待用；不进快照） */
    running?: Promise<void>;
  }>();

  /** 启动识别任务：仅做同步校验（空文件/扩展名/大小），重活全部后台化。
   *  并发守卫：OCR 与 LLM 均为重载，进程内同时最多 3 个任务，超出 409。 */
  async startImportExtract(files: Express.Multer.File[]): Promise<{ taskId: string }> {
    const usable = files.filter((f) => f && f.buffer);
    if (usable.length === 0) {
      throw new BadRequestException('请选择用于识别的文件。');
    }
    for (const file of usable) {
      assertAttachmentRules(file, 'announcement');
    }
    const TTL_MS = 30 * 60 * 1000;
    for (const [key, task] of this.importExtractTasks) {
      if (Date.now() - task.startedAt > TTL_MS) this.importExtractTasks.delete(key);
    }
    const runningCount = [...this.importExtractTasks.values()].filter((t) => t.status === 'running').length;
    if (runningCount >= 3) {
      throw new ConflictException({ error: '识别任务较多，请稍后再试', code: 'IMPORT_EXTRACT_BUSY' });
    }
    const taskId = randomUUID();
    const task: {
      status: 'running' | 'done' | 'failed';
      startedAt: number;
      fields?: Record<string, unknown>;
      sources?: string[];
      error?: string;
      running?: Promise<void>;
    } = { status: 'running', startedAt: Date.now() };
    this.importExtractTasks.set(taskId, task);
    // 后台执行体：闭包持有 multer 缓冲区（内存存储，响应返回后仍存活）；顶层兜底不外抛
    task.running = (async () => {
      try {
        const res = await this.runImportExtract(usable);
        task.fields = res.fields;
        task.sources = res.sources;
        task.status = 'done';
      } catch (error) {
        task.error = error instanceof Error ? error.message : '识别失败';
        task.status = 'failed';
      }
    })();
    task.running.catch(() => undefined);
    return { taskId };
  }

  /** 识别任务快照（轮询读端）；未知/过期任务 404 */
  getImportExtract(taskId: string) {
    const task = this.importExtractTasks.get(taskId);
    if (!task) {
      throw new NotFoundException('识别任务不存在或已过期，请重新识别。');
    }
    return {
      status: task.status,
      ...(task.fields ? { fields: task.fields } : {}),
      ...(task.sources ? { sources: task.sources } : {}),
      ...(task.error ? { error: task.error } : {}),
    };
  }

  /** 历史数据导入·字段草稿（2026-11-30 台账「历史数据导入」向导）：多文件合并一次 LLM 提取。
   * 与 extract-initiation/extract-demand 不同——**不落盘**（文件归集未定，落盘必产生孤儿），
   * 只取文 + 提取；正式持久化在向导终步经 addStageAttachment 逐阶段进行。 */
  private async runImportExtract(usable: Express.Multer.File[]) {
    const docs = await Promise.all(
      usable.map(async (f) => ({
        // multipart 文件名 latin1 铁律（2026-11-13）：无落盘端点同样必须归一——
        // 2026-11-30 生产实录「已识别文件」中文全乱码（ãé»…），即本端点漏接
        name: normalizeMultipartFilename(f.originalname),
        text: await this.extractImportText(f.buffer!, f.mimetype, f.originalname),
      })),
    );
    const corpus = docs.filter((d) => d.text.trim().length > 0);
    if (corpus.length === 0) {
      // 全部取文失败（如纯图片扫描且 OCR 不可用）——字段留给人工填写，不报错中断向导
      return { fields: {}, sources: [] as string[] };
    }

    const userPrompt = [
      '以下是某历史采购项目的归档文件内容，请提取采购台账登记所需的字段。',
      ...corpus.map((d, i) => `【文件${i + 1}：${d.name}】\n${d.text}`),
      [
        '只输出一个 json 对象，字段与下例一致；无法从文件确定的字段直接省略，不要编造：',
        '{"procurementTitle":"采购事项名称","procurementMethod":"六选一：谈判采购/竞价采购/直接采购/邀请招标/公开招标/询比采购",',
        '"procurementCategory":"采购类别","requesterName":"申请人","requesterDepartment":"申请部门",',
        '"budgetAmount":123456.78,"projectReason":"立项事由","supplierRequirements":"对供方的主要要求",',
        '"initiationDate":"YYYY-MM-DD","bidOpeningTime":"YYYY-MM-DDTHH:mm（如 2026-04-17T09:30）","evaluationMethod":"评审办法",',
        '"expertInfo":"每行一位专家：姓名|公司|专业|职称|角色","biddingUnits":"参与的供应商，顿号分隔",',
        '"invitedSuppliers":"受邀供应商，顿号分隔","awardedSupplier":"中标或成交供应商",',
        '"contractAmount":98765.43,"contractNumber":"合同编号","projectOverview":"项目概况",',
        '"paymentPerformance":"付款与履约要点","implementerName":"实施负责人","procurementDate":"成交或合同日期 YYYY-MM-DD"}',
        '金额一律为元（数字，不带单位与千分位）；日期一律 YYYY-MM-DD。',
      ].join('\n'),
    ].join('\n\n');

    let raw: Record<string, unknown> = {};
    try {
      raw = (await this.llm.chatJson<Record<string, unknown>>(
        '你是采购档案信息提取助手，只输出 json，不添加任何解释。',
        userPrompt,
        0.1,
        undefined,
        undefined,
        { timeoutMs: 60_000, retries: 1 },
      )) ?? {};
    } catch (error) {
      // 提取失败不阻断向导——返回空草稿走人工填写（与上方取文失败同语义）
      this.logger.warn(`[extractImportFields] LLM 提取失败，回退人工填写: ${(error as Error).message}`);
      raw = {};
    }
    return { fields: this.normalizeImportFieldDraft(raw), sources: corpus.map((d) => d.name) };
  }

  /** 历史数据导入·确认字段回填：仅 importedAt 标记项目放行，内部走
   * updateExtractedInfo(internal:true)——常规项目人工改字段必须走「变更/补遗」留痕。
   * 载荷原样透传（ValidationPipe 白名单已剥未知键；空串按 updateExtractedInfo 语义清空）。 */
  async applyImportFields(projectId: string, dto: ApplyImportFieldsDto) {
    const project = await this.prisma.projectManagementItem.findUnique({
      where: { id: projectId },
      select: { importedAt: true },
    });
    if (!project) {
      throw new NotFoundException('未找到对应项目。');
    }
    if (!project.importedAt) {
      throw new ForbiddenException({
        error: '这项操作只用于给历史数据导入的项目回填字段',
        code: 'IMPORT_PROJECT_ONLY',
      });
    }
    await this.updateExtractedInfo(projectId, { ...dto, internal: true });
    return { ok: true };
  }

  /** LLM 字段草稿归一：字符串去空、金额收敛为非负有限数、未知键剔除（仅提取路径用；
   * 回填路径透传，空串清空语义见 applyImportFields）。 */
  private normalizeImportFieldDraft(raw: Record<string, unknown>): Record<string, unknown> {
    const STRING_KEYS = [
      'procurementTitle', 'procurementMethod', 'procurementCategory', 'requesterName', 'requesterDepartment',
      'projectReason', 'supplierRequirements', 'initiationDate', 'bidOpeningTime', 'evaluationMethod',
      'expertInfo', 'biddingUnits', 'invitedSuppliers', 'awardedSupplier', 'contractNumber',
      'departmentNumber', 'projectOverview', 'paymentPerformance', 'implementerName', 'procurementDate',
    ] as const;
    const NUMBER_KEYS = ['budgetAmount', 'contractAmount'] as const;
    const out: Record<string, unknown> = {};
    for (const key of STRING_KEYS) {
      const v = raw[key];
      if (typeof v === 'string' && v.trim()) out[key] = v.trim();
    }
    for (const key of NUMBER_KEYS) {
      const v = typeof raw[key] === 'string' ? Number(raw[key]) : raw[key];
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) out[key] = v;
    }
    return out;
  }

  /** 缓冲区取文（不落盘）：parse→有效性判定（>50 字且 U+FFFD<0.5%）→OCR 兜底，口径同
   * extractFileText，仅截 6000 字/件（导入草稿提示词预算）。 */
  private async extractImportText(buffer: Buffer, mimeType: string, fileName: string): Promise<string> {
    try {
      const text = await this.documentParser.parse(buffer, mimeType, fileName, undefined, { source: OCR_SOURCES.historyImport });
      const garbledRatio = (text.match(/�/g) || []).length / Math.max(1, text.length);
      if (text.trim().length > 50 && garbledRatio < 0.005) {
        return text.slice(0, 6000);
      }
      const ocrText = await this.documentParser.parseWithOcr(buffer, mimeType, fileName, undefined, { source: OCR_SOURCES.historyImport });
      const ocrGarbledRatio = (ocrText.match(/�/g) || []).length / Math.max(1, ocrText.length);
      if (ocrText.trim().length > text.trim().length && ocrGarbledRatio <= garbledRatio) {
        return ocrText.slice(0, 6000);
      }
      return text.slice(0, 6000);
    } catch {
      try {
        return (await this.documentParser.parseWithOcr(buffer, mimeType, fileName, undefined, { source: OCR_SOURCES.historyImport })).slice(0, 6000);
      } catch {
        return '';
      }
    }
  }

  /**
   * 上传阶段附件的同步段（2026-11-25 上传拆段）：规则校验 → 可变性与轮次定位 → 同名覆盖 → 落盘 →
   * 建附件记录，到这里就返回。正文提取不在本请求里做——扫描件 OCR 可达两三分钟，请求早被门户代理
   * 的 15 秒上限掐断，用户看到「上传失败」而附件其实已经落库。提取另由 extractStageAttachmentFields
   * 执行，调用方拿 { record, absolutePath } 去安排到后台。
   */
  async addStageAttachment(
    projectId: string,
    stageKey: string,
    file: Express.Multer.File,
    uploadedById?: string,
    round?: number,
  ): Promise<{ record: Attachment; absolutePath: string }> {
    // 附件统一限制（2026-10-19 起；2026-11-05 上限统一 500MB）：阶段附件（含供应商邀请函/回执、
    // 采购文件、正式盖章版、向导自动上传的公告 docx）500MB + 10 扩展白名单——
    // 复用 announcement 规则集，先于任何 prisma/落盘调用
    assertAttachmentRules(file, 'announcement');
    await this.assertPmiMutable(projectId);
    // R6-1（2026-09-30 审计⑤升级为硬死锁）：多轮项目每轮各有一行同 stageKey 阶段——此前
    // findFirst 无 round 过滤，round-2 上传必落 round-1 行，selectOfficialTender 必拒→流标重采后
    // 03 无法完成。显式 round 优先，缺省回退 item.currentRound（兼容存量调用方；updateStage :3347
    // 同款修复早有警示，唯独此处漏网）。
    const roundItem = await this.prisma.projectManagementItem.findUnique({
      where: { id: projectId },
      select: { currentRound: true },
    });
    const targetRound = round ?? roundItem?.currentRound ?? 1;

    const stage = await this.prisma.projectManagementStage.findFirst({
      where: { projectManagementItemId: projectId, stageKey, round: targetRound },
      include: { attachments: true },
    });

    if (!stage) {
      throw new NotFoundException('未找到对应的项目阶段。');
    }

    // ★ 旧轮内容只读闸（2026-10-26 补漏）：与 updateStage/reopenStage 的 PAST_ROUND_READONLY
    // 同源——再次采购后历史轮次仅供查看。前端 stageLocked 已挡，此处防 API 显式传旧轮
    // round 直传（此前显式 round=1 可穿透写旧轮附件）。
    if (targetRound < (roundItem?.currentRound ?? 1)) {
      throw new ConflictException({
        error: '该步骤属已完成的历史轮次，仅供查看',
        code: 'PAST_ROUND_READONLY',
      });
    }

    // 同名文件覆盖：先删除旧版本再上传新版本（采购文件只需保留最新一份）
    const decodedNewFileName = normalizeUploadedFileName(file.originalname);
    const duplicate = stage.attachments.find(
      (a) => a.fileName === decodedNewFileName,
    );
    if (duplicate) {
      await this.deleteAttachment(projectId, duplicate.id);
    }

    const { attachment, absolutePath } = await this.persistUploadedFile(
      file,
      `${projectId}-${stageKey.toLowerCase()}`,
      uploadedById,
    );

    const record = await this.prisma.attachment.create({
      data: {
        projectManagementItemId: projectId,
        projectManagementStageId: stage.id,
        attachmentType: 'SUPPORTING_MATERIAL',
        fileName: attachment.fileName,
        objectKey: attachment.objectKey,
        mimeType: attachment.mimeType,
        fileSize: attachment.fileSize,
        uploadedById: attachment.uploadedById,
        sha256: attachment.sha256,
      },
    });

    // 新的采购文件主文件一上传，旧主文件的文本缓存就不能再被「AI 提取」读到：提取转后台后，新文件的
    // 正文要过一会儿才回写，这期间读到的旧正文会被当成现行采购文件写进库。只删不写，不必建目录
    if (stageKey === 'TENDER_DOCUMENT' && isTenderMainFile(decodedNewFileName)) {
      try {
        await unlink(tenderTextCachePathFor(projectId));
      } catch {
        // 缓存文件本来就不存在，无事可做
      }
    }

    // DA/T 103-2024 §8.1 归档时点：定标/合同阶段上传件即流程终结信号 → 归档待办（fire-and-forget）
    if (stageKey === 'AWARD_DECISION' || stageKey === 'CONTRACT') {
      void this.archiveFlow.onTerminalAttachmentUploaded(projectId);
    }

    return { record, absolutePath };
  }

  /**
   * 上传阶段附件的提取段（2026-11-25 上传拆段）：解析附件正文，把识别到的信息写回项目，返回库里
   * 当时的提取信息。放在后台任务里跑，可能要几分钟，所以：
   *  - 字段写入一律经 ExtractedFieldWriter：识别期间被人工改过的字段不覆盖；附件已被删除
   *    （同名替换或手动删除）、项目已不可变更（已归档、已终止、在回收站）时一步不写；
   *  - 开标时间确实写进去了才联动投标项目；
   *  - 本附件仍是所在步骤最新的采购文件主文件时才回写文本缓存。
   * 五段提取各自吞错（提取失败不算上传失败）；只有五段之外的数据库访问出错才会抛给调用方。
   */
  async extractStageAttachmentFields(
    projectId: string,
    stageKey: string,
    file: StageExtractionFile,
    ctx: StageExtractionContext,
  ): Promise<{ extractedInfo: StageExtractedInfo | null }> {
    const { absolutePath } = ctx;
    const writer = await ExtractedFieldWriter.start(this.prisma, projectId, { attachmentId: ctx.attachmentId });

    // Decode filename (Multer sends latin1-encoded UTF-8)
    const decodedFileName = normalizeUploadedFileName(file.originalname).toLowerCase();

    // For AWARD_DECISION and BID_EVALUATION stages, extract info from the document
    if (stageKey === 'AWARD_DECISION' || stageKey === 'BID_EVALUATION') {
      try {
        const text = await this.extractFileText(absolutePath, file.mimetype, file.originalname);
        const fileName = decodedFileName;

        // Extract bidding units from 定标审批表 or 评标/开标相关文件
        if (stageKey === 'AWARD_DECISION' || fileName.includes('评标') || fileName.includes('开标')) {
          const biddingUnits = extractBiddingUnitsFromText(text);
          this.logger.log(`[Extraction] biddingUnits: ${biddingUnits || '(empty)'}`);
          if (biddingUnits) {
            await writer.update({ biddingUnits });
          }
        }

        // Extract awarded supplier from 定标审批表 (AWARD_DECISION only)
        if (stageKey === 'AWARD_DECISION' && (fileName.includes('定标') || fileName.includes('审批表'))) {
          const awardedSupplier = extractAwardedSupplierFromAwardTable(text);
          if (awardedSupplier) {
            await writer.update({ awardedSupplier });
          }
        }

        // Extract awarded supplier from 中标通知书 (takes precedence)
        if (fileName.includes('中标') || fileName.includes('通知书')) {
          const awardedSupplier = extractAwardedSupplierFromText(text);
          if (awardedSupplier) {
            await writer.update({ awardedSupplier });
          }
        }
      } catch (err) {
        this.logger.warn(`Failed to extract info from award decision document: ${err}`);
        // Don't throw - attachment upload should succeed even if extraction fails
      }
    }

    // For INITIATION stage, extract 立项时间 from 立项申请表：
    // 项目基本信息的立项时间来源于本步骤上传的文件——此前只有创建向导的提取链
    // （extract-initiation → 表单 → 创建传参）写入 initiationDate，立项步骤补传/
    // 替换文件不回填，时间轴因此显示「未登记」。仅空值回填，不覆盖已登记值。
    if (stageKey === 'INITIATION' && /立项/.test(decodedFileName)) {
      try {
        const text = await this.extractFileText(absolutePath, file.mimetype, file.originalname);
        const cur = await this.prisma.projectManagementItem.findUnique({
          where: { id: projectId },
          select: { initiationDate: true },
        });
        if (!cur?.initiationDate) {
          const { initiationDate } = this.extractInitiationFieldsFromText(text);
          if (initiationDate) {
            // date-only 字符串 new Date() 按 UTC 零点解析，时间轴 toIsoFromBare 再按本地
            // 折算会前移一天（3/18 → 3/17 16:00）——补 T00:00:00 落本地零点
            await writer.update({ initiationDate: new Date(initiationDate.length === 10 ? `${initiationDate}T00:00:00` : initiationDate) });
            this.logger.log(`[INITIATION] 从 ${decodedFileName} 提取立项时间 ${initiationDate} 已回填项目基本信息`);
          }
        }
      } catch (err) {
        this.logger.warn(`Failed to extract initiation date from document: ${err}`);
        // 提取失败不阻断上传
      }
    }

    // For EXPERT_SELECTION stage, extract expert info from 抽取结果单
    if (stageKey === 'EXPERT_SELECTION') {
      try {
        const text = await this.extractFileText(absolutePath, file.mimetype, file.originalname);
        const fileName = decodedFileName;

        // Extract expert info from 抽取结果单
        if (fileName.includes('抽取结果单') || fileName.includes('抽取结果')) {
          const expertInfo = extractExpertInfoFromText(text);
          this.logger.log(`[Extraction] expertInfo: ${expertInfo || '(empty)'}`);
          if (expertInfo) {
            await writer.update({ expertInfo });
          }
        }
      } catch (err) {
        this.logger.warn(`Failed to extract expert info from document: ${err}`);
      }
    }

    // For TENDER_DOCUMENT stage, extract project overview and bid opening time
    if (stageKey === 'TENDER_DOCUMENT') {
      // 「采购文件获取时间」上传即同步/AI 提取已删（2026-11-20 用户裁定：字段整体退役）
      // 仅从"采购文件/招标文件"提取，审批表/公告/合同等附件不提取（避免覆盖已有信息）
      const tdFileName = decodedFileName;
      const isTenderDocFile = isTenderMainFile(tdFileName);
      if (isTenderDocFile) {
      try {
        const text = await this.extractFileText(absolutePath, file.mimetype, file.originalname);
        this.logger.log(`[TENDER_DOCUMENT] Extracted ${text.length} chars from ${file.originalname}`);

        // 获取采购方式以适配不同文档结构（如直接采购用"采购内容"和"递交和谈判时间"）
        const pm = await this.prisma.projectManagementItem.findUnique({
          where: { id: projectId },
          select: { procurementMethod: true },
        });
        const procurementMethod = pm?.procurementMethod ?? undefined;

        let rawOverview = extractProjectOverviewFromText(text, procurementMethod);
        if (!rawOverview) rawOverview = await this.aiExtractProjectOverview(text, procurementMethod);
        if (rawOverview) {
          const projectOverview = capOverviewLength(await this.aiMinimalPolish(rawOverview));
          await writer.update({ projectOverview });
        }

        const rawBidTime = this.extractBidOpeningTimeFromText(text, procurementMethod);
        if (rawBidTime) {
          const bidOpeningTime = await this.aiNormalizeBidOpeningTime(rawBidTime);
          // 识别期间开标时间被人工确认过的，写入会被条件写入挡下——没写进去就不联动，
          // 否则投标项目的开标与截止时间仍会被机器值改掉
          const applied = await writer.update({ bidOpeningTime });
          if (applied.includes('bidOpeningTime')) {
            // 开标时间提取成功 → 同步当前轮开标前 BidProject（口径见 syncBidProjectOpeningFromPmi）
            await this.syncBidProjectOpeningFromPmi(projectId, bidOpeningTime);
          }
        }

        // 直接采购：拟定供应商不再写入 awardedSupplier（2026-10-16 收口，同 extractTenderFields）——
        // 公告发布链路由 BidSupplier 参与名单承载拟定供应商（邀请/参与展示不受影响）。

        // 缓存 mammoth 文本供 AI 提取按钮复用（绕过 MinIO）。附件已被删除（同名替换或手动删除）、
        // 或本步骤已上传更新的采购文件主文件时，手里这份正文已经过期，不回写——否则「AI 提取」
        // 读到的是被替换掉的旧文件
        if (await writer.isAlive() && await this.isLatestTenderMainFile(ctx.attachmentId)) {
          try {
            await mkdir('/tmp/project-management-cache', { recursive: true });
            await writeFile(join('/tmp/project-management-cache', `tender-text-${projectId}.txt`), text, 'utf8');
          } catch (e) {
            this.logger.warn(`[TENDER_DOCUMENT] 缓存文本失败: ${(e as Error)?.message}`);
          }
        }
      } catch (err) {
        this.logger.warn(`Failed to extract info from tender document: ${err}`);
      }
      } else {
        this.logger.log(`[TENDER_DOCUMENT] 跳过提取（非采购文件）: ${tdFileName}`);
      }
    }

    // For CONTRACT stage — 2026-12-22「合同校验」（spec 2026-12-22-contract-verify-design §2.3）：
    // 上传不再自动写入基本信息。合同编号/合同金额/支付及履约内容改由「合同校验」判定签字盖章终版、
    // 核对双方单位、经办人确认后写入（POST :id/contract-verify/confirm）；评审表/审批表同属本步骤
    // 附件，同样只记日志不写库。供应商名也不再从合同文本回写——校验要拿项目已存的中标人核对
    // 合同乙方，从合同里再取一遍写回去会让核对变成自己比自己。提取与日志保留：运维能从日志
    // 看出上传时模型对这份合同的识别情况，便于排查校验结论（合同 PDF 格式多样，正则不可靠，
    // 沿用 LLM 结构化提取）。
    if (stageKey === 'CONTRACT') {
      try {
        const text = await this.extractFileText(absolutePath, file.mimetype, file.originalname);
        const fileName = decodedFileName;
        this.logger.log(`[CONTRACT] Extracted ${text.length} chars from ${file.originalname}`);

        // LLM structured extraction: 评审表/审批表 → 编号+金额；合同本体 → 编号+金额+支付及履约条款
        const isReviewOrApproval = /评审|审批/.test(fileName);
        const userPrompt = [
          `文件名：${fileName}`,
          isReviewOrApproval
            ? '这是合同评审表或合同审批表。请从中提取合同编号与合同金额。合同编号=合同正式编号（形如 E202604062 的字母+数字编号，与所附合同文本编号一致），不要取审批单号/登记号/订单号等其他编号。'
            : '这是采购合同文本（格式多样）。请提取合同编号、合同金额，以及支付及履约相关条款要点。合同编号=合同首部或「合同编号：」栏的正式编号（形如 E202604062），不要取审批单号/登记号/订单号/系统流水号等其他编号。',
          '',
          '=== 文件内容 ===',
          text.slice(0, 6000),
          '',
          isReviewOrApproval
            ? '输出 json：{"contractNumber": "合同编号（无则 null）", "contractAmount": 金额数字（元，无则 null）}'
            : `输出 json：{"contractNumber": "合同编号（无则 null）", "contractAmount": 金额数字（元，无则 null）, "paymentPerformance": "支付及履约内容摘要"}
paymentPerformance 要求：提炼 3-6 条要点，涵盖支付方式与比例节点（如预付款/到货款/质保金）、履约保证（履约保证金/保函）、交付与验收、质保期与售后；每条一句话（30-60字），用换行分隔；合同中无相关条款则输出 null。不得编造。`,
        ].join('\n');

        // 只为日志而提取（写入已停，见上）：不再读项目现值做「仅空值回填」判断，也没有 updateData
        const extracted: { contractNumber: string | null; contractAmount: number | null; paymentPerformance: string | null } = {
          contractNumber: null, contractAmount: null, paymentPerformance: null,
        };
        try {
          const ai = await this.llm.chatJson<{ contractNumber?: string | null; contractAmount?: number | null; paymentPerformance?: string | null }>(
            '你是采购合同信息提取助手，只输出 json，不添加任何解释。',
            userPrompt,
            0.1,
            undefined,
            undefined,
            { timeoutMs: 60_000, retries: 1 },
          );
          // 合同编号优先取文件名括号内的正式编号（如「购销合同（E202604062）」→ E202604062）：
          // 归档命名规范中括号内即合同编号；正文常为扫描件 OCR（编号可能落在截断段之外），
          // AI 又易误取审批单号/登记号（如 SCN0CK…）。正则限定字母开头编号格式防误取日期/页码。
          // 注意 decodedFileName 已被 normalize 小写化（e202604062），日志里恢复大写。
          const fnNo = decodedFileName.match(/[（(]([A-Za-z][A-Za-z0-9-]{4,})[）)]/)?.[1];
          const provenNo = fnNo ? fnNo.toUpperCase() : null;
          if (provenNo || ai?.contractNumber) {
            extracted.contractNumber = (provenNo ?? String(ai!.contractNumber).trim()).slice(0, 64);
          }
          if (ai?.contractAmount != null && Number.isFinite(Number(ai.contractAmount))) {
            extracted.contractAmount = Number(ai.contractAmount);
          }
          if (!isReviewOrApproval && ai?.paymentPerformance) {
            extracted.paymentPerformance = String(ai.paymentPerformance).trim().slice(0, 800);
          }
          this.logger.log(
            `[CONTRACT][AI] ${fileName} → contractNumber=${extracted.contractNumber ?? '(skip)'}, ` +
            `contractAmount=${extracted.contractAmount ?? '(skip)'}, ` +
            `paymentPerformance=${extracted.paymentPerformance ? `${extracted.paymentPerformance.length}字` : '(skip)'}`,
          );
        } catch (aiErr) {
          // AI 失败回退旧正则提取（编号/金额）记进日志，支付履约留待合同校验
          this.logger.warn(`[CONTRACT][AI] 提取失败，回退正则: ${aiErr instanceof Error ? aiErr.message : aiErr}`);
          extracted.contractNumber = extractContractNumberFromText(text);
          extracted.contractAmount = extractContractAmountFromText(text);
        }

        // 供应商名沿用正则（AI 职责聚焦编号/金额/支付履约）——同样只进日志
        const awardedSupplier = fileName.includes('合同') || fileName.includes('购销')
          ? extractAwardedSupplierFromContract(text)
          : extractAwardedSupplierFromText(text);
        this.logger.log(
          `[CONTRACT] 已提取、待合同校验确认后写入（上传不写基本信息；合同校验通过并确认后才写入）: ` +
          `contractNumber=${extracted.contractNumber ?? '(skip)'}, contractAmount=${extracted.contractAmount ?? '(skip)'}, ` +
          `paymentPerformance=${extracted.paymentPerformance ? `${extracted.paymentPerformance.length}字` : '(skip)'}, ` +
          `supplier=${awardedSupplier ?? '(skip)'}`,
        );
      } catch (err) {
        this.logger.warn(`Failed to extract info from contract document: ${err}`);
        // Don't throw - attachment upload should succeed even if extraction fails
      }
    }

    const updatedItem = await this.prisma.projectManagementItem.findUnique({
      where: { id: projectId },
      select: {
        initiationDate: true,
        evaluationMethod: true,
        expertInfo: true,
        biddingUnits: true,
        awardedSupplier: true,
        contractAmount: true,
        contractNumber: true,
        projectOverview: true,
        bidOpeningTime: true,
      },
    });

    return {
      extractedInfo: updatedItem
        ? {
            initiationDate: updatedItem.initiationDate?.toISOString().split('T')[0] ?? null,
            evaluationMethod: updatedItem.evaluationMethod,
            expertInfo: updatedItem.expertInfo,
            biddingUnits: updatedItem.biddingUnits,
            awardedSupplier: updatedItem.awardedSupplier,
            contractAmount: updatedItem.contractAmount ? Number(updatedItem.contractAmount) : null,
            contractNumber: updatedItem.contractNumber ?? null,
            projectOverview: updatedItem.projectOverview ?? null,
            bidOpeningTime: updatedItem.bidOpeningTime ?? null,
          }
        : null,
    };
  }

  /**
   * 提取段绑定的附件是否仍是它所在步骤里最新的采购文件主文件（按上传时间倒序的第一个主文件）。
   * 提取段不知道轮次和步骤，由附件反查所在步骤最稳；附件不在任何步骤上时无从比较，按「不是」处理。
   */
  private async isLatestTenderMainFile(attachmentId: string): Promise<boolean> {
    const attachment = await this.prisma.attachment.findUnique({
      where: { id: attachmentId },
      select: {
        projectManagementStage: {
          select: {
            attachments: {
              orderBy: { createdAt: 'desc' },
              select: { id: true, fileName: true, createdAt: true },
            },
          },
        },
      },
    });
    const latestMainFile = attachment?.projectManagementStage?.attachments.find((a) => isTenderMainFile(a.fileName));
    return latestMainFile?.id === attachmentId;
  }

  async aiIdentifyField(dto: { fieldName: string; documentText: string; topK?: number }): Promise<Array<{ value: string; confidence: number; location?: string }>> {
    const { fieldName, documentText, topK = 3 } = dto;

    const systemPrompt = `你是一个专业的文档信息提取助手。请从用户提供的文档文本中识别指定字段的候选值。

【重要：文档结构认知】
文档可能是采购申请表/审批表/评审表等含审批流程的表格文件。这类文件通常分为两个区域：
- 表单正文区（前部）：包含申请事项名称、申请人、部门、预算、事由、要求等核心采购信息
- 审批流转区（后部）：包含审批人签字栏、审批意见、日期、签章等流程信息

提取字段值时，请遵循以下原则：
1. 优先在表单正文区查找目标字段值，不要将审批流转区的审批人姓名、审批意见误认为目标字段
2. 字段值可能以表格行形式出现（如"需求申请人 | 张三"），需正确解析行列对应关系
3. 如果文档是审批表，标题行或表头区域通常是字段值最集中的位置

请提取所有可能值，并按置信度从高到低排序。每个候选值需要提供：
1. value: 提取的值
2. confidence: 置信度 (0.0-1.0)
3. location: 在文档中的位置描述

返回 JSON 数组格式，最多${topK}个候选：
[{"value": "xxx", "confidence": 0.9, "location": "第X行"}]

如果没有找到相关值，返回空数组 []`;

    // 项目归属专属规则（2026-10-23 用户口径）：归属=工程/项目主体规范短名，
    // 从全名中提炼（如「引大济岷工程在天全县xxx供水工程」→「引大济岷工程」），不照抄长名
    const fieldRule = fieldName === 'demandProject' || fieldName === '项目归属'
      ? `\n【字段专属规则：项目归属】\n候选值必须是工程/项目主体的规范短名，通常以「工程」「项目」「枢纽」「水库」「灌区」等结尾（例：项目全名「引大济岷工程在天全县某某段供水工程」，归属应为「引大济岷工程」）。请从文档中的项目全名/所属工程表述中提炼主体名称，剔除地点、标段、分期、具体建设内容等修饰成分；禁止把完整项目名称或采购申请事项全名作为归属候选。`
      : '';
    const userPrompt = `请从以下文档文本中识别"${fieldName}"字段的候选值：${fieldRule}\n\n${documentText.slice(0, 4000)}`;

    try {
      // chatJson 内部设 response_format: json_object 强制 LLM 返回 JSON 对象，
      // 会导致返回值已被 parseJson 解析成 JS 对象，而非原始字符串。此处改用 chat()
      // 返回 raw string，再自行匹配 JSON 数组。
      const content = await this.aiService.chat(systemPrompt, userPrompt, 0.1);
      const jsonMatch = content.match(/\[[\s\S]*\]/);
      if (jsonMatch) {
        return JSON.parse(jsonMatch[0]).slice(0, topK);
      }
      return [];
    } catch (error) {
      this.logger.error('AI identify field failed:', error);
      return [];
    }
  }

  extractInitiationFieldsFromText(text: string) {
    const normalizedText = this.normalizeInitiationText(text);
    const lines = normalizedText
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);

    // Find key positions in the document
    const titleIndex = lines.findIndex(
      (line) => line.includes('申请采购事项名称') || line.includes('申请采购'),
    );
    const projectReasonIndex = lines.findIndex(
      (line) => line.includes('申请立项事由') || line.includes('申请立项'),
    );
    const supplierReqIndex = lines.findIndex(
      (line) => line.includes('对供方的主要要求') || line.includes('对供方的'),
    );
    const budgetIndex = lines.findIndex(
      (line) => line.includes('采购预算价格') || line.includes('采购预算'),
    );
    const categoryIndex = lines.findIndex((line) => line.includes('采购类别'));
    const methodIndex = lines.findIndex(
      (line) => line.includes('拟采购方式') || line.includes('拟采购方'),
    );

    // Extract requester name and department using "name + department" pair detection
    // This is the most robust method for pdf-parse output where labels and values are interleaved
    let requesterName = '';
    let requesterDepartment = '';

    // Strategy 0: Find name+department on same line (new format: "陈迎迎人力资源部")
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      // Match pattern: 2-4 Chinese chars followed by department keywords (without space)
      // e.g., "陈迎迎人力资源部" -> name="陈迎迎", dept="人力资源部"
      const nameDeptMatch = line.match(/^([一-龥]{2,4})(人力资源部|办公室|测绘分院|勘察分院|工程勘察院|造价咨询院|科技创新部|财务资产部|采购中心)$/);
      if (nameDeptMatch) {
        requesterName = nameDeptMatch[1];
        requesterDepartment = nameDeptMatch[2];
        break;
      }
      // Also match pattern like "张维刚工程勘察院/钻探室" - need more specific match to avoid partial matches
      const nameDeptSlashMatch = line.match(/^([一-龥]{2,4})(工程勘察院\/[^/\s]+)$/);
      if (nameDeptSlashMatch) {
        requesterName = nameDeptSlashMatch[1];
        requesterDepartment = nameDeptSlashMatch[2];
        break;
      }
    }

    // Strategy 1: Find the first "name + department" pair in the document (separate lines)
    // Name: 2-4 pure Chinese characters
    // Department: contains "/" (e.g., "测绘分院/测绘分院")
    if (!requesterName) {
      for (let i = 0; i < lines.length - 1; i++) {
        const current = lines[i].trim();
        const next = lines[i + 1]?.trim() || '';

        // Check if current is a name (2-4 Chinese chars)
        if (current.length >= 2 && current.length <= 4 && /^[一-龥]+$/.test(current)) {
          // Check if next line is a department (contains "/")
          if (next.match(/[^\/\s]+\/[^\/\s]+/)) {
            requesterName = current;
            // Check for sub-department on the following line
            const subDept = lines[i + 2]?.trim() || '';
            if (subDept.length >= 2 && subDept.length <= 10 &&
                (subDept.includes('室') || subDept.includes('部')) &&
                !subDept.includes('分院') && !subDept.match(/^\d/)) {
              requesterDepartment = next + subDept;
            } else {
              requesterDepartment = next;
            }
            break;
          }
        }
      }
    }

    // Fallback: try label-based extraction
    if (!requesterName) {
      for (const line of lines) {
        const match = line.match(/需求申请人\s*[：:]?\s*([^\s]+)/);
        if (match && match[1].length >= 2) {
          requesterName = match[1].trim();
          break;
        }
      }
    }

    if (!requesterDepartment) {
      for (const line of lines) {
        const matchFull = line.match(/([^\/\s]+\/[^\/\s]+)\s*需求部门\s*([^\s]+)/);
        if (matchFull) {
          requesterDepartment = `${matchFull[1]}${matchFull[2]}`;
          break;
        }
        const matchSlash = line.match(/需求部门\s*[：:]?\s*([^\/\s]+\/[^\s]+)/);
        if (matchSlash) {
          requesterDepartment = matchSlash[1].trim();
          break;
        }
        const match = line.match(/需求部门\s*[：:]?\s*([^\s]+)/);
        if (match) {
          requesterDepartment = match[1].trim();
          break;
        }
      }
    }

    // Final fallback to layout-based extraction
    if (!requesterName) {
      requesterName = this.findRequesterNameFromLayout(lines);
    }
    if (!requesterDepartment) {
      requesterDepartment = this.findRequesterDepartmentFromLayout(lines);
    }

    // Extract procurement title - try multiple patterns
    let procurementTitle = '';
    // Pattern 1: "申请采购 人工智能数据分析处理工作站 事项名称"
    for (const line of lines) {
      const match = line.match(/申请采购\s*([^\s]+(?:\s+[^\s]+)*?)\s*事项名称/);
      if (match) {
        let title = match[1].trim();
        // Stop at "所属项目" or "合同及编号" if captured
        const stopIdx = title.search(/所属项目|合同及编号|合同及编/);
        if (stopIdx > 0) {
          title = title.substring(0, stopIdx).trim();
        }
        procurementTitle = title;
        break;
      }
      // Pattern 2: "申请采购事项名称 人工智能数据分析处理工作站"
      const match2 = line.match(/申请采购事项名称\s*[：:]?\s*(.+)$/);
      if (match2) {
        let title = match2[1].trim();
        // Stop at "所属项目" or "合同及编号" if captured
        const stopIdx = title.search(/所属项目|合同及编号|合同及编/);
        if (stopIdx > 0) {
          title = title.substring(0, stopIdx).trim();
        }
        procurementTitle = title;
        break;
      }
    }
    // Pattern 3: For new format "采购立项申请表(新)" - title appears after "申请采购事项名称" label on separate line
    if (!procurementTitle) {
      const titleLabelIdx = lines.findIndex((line) => line.includes('申请采购事项名称'));
      if (titleLabelIdx >= 0) {
        // Check if the label line ends with "名称" and next line has content
        for (let i = titleLabelIdx + 1; i < Math.min(lines.length, titleLabelIdx + 3); i++) {
          const nextLine = lines[i].trim();
          // Skip empty lines, labels, and short content
          if (!nextLine || nextLine.includes('所属项目') || nextLine.includes('合同及编号') ||
              nextLine.includes('申请立项') || nextLine.length < 3) {
            continue;
          }
          // This should be the title
          procurementTitle = nextLine;
          break;
        }
      }
    }
    // Fallback to original logic
    if (!procurementTitle && titleIndex >= 0) {
      for (let i = titleIndex + 1; i < lines.length; i++) {
        const line = lines[i];
        if (
          line.includes('所属项目') ||
          line.includes('合同及编号') ||
          line.includes('申请立项')
        ) {
          break;
        }
        if (
          line.length > 2 &&
          !line.includes('申请采购') &&
          !line.includes('事项名称') &&
          !line.match(/^(需求|基本信息|日期)/)  // Skip label-like lines
        ) {
          procurementTitle = line;
          break;
        }
      }
    }

    // Extract project reason - try multiple patterns
    let projectReason = '';

    // Pattern 0: For "采购立项申请表(新)" format - find "申请立项" label and get content from next line
    const newFormReasonIdx = lines.findIndex((line) =>
      line === '申请立项' || line === '申请立项事由' || line === '申请立项事由/情况说明');
    if (newFormReasonIdx >= 0) {
      const reasonLines: string[] = [];
      for (let i = newFormReasonIdx + 1; i < Math.min(lines.length, newFormReasonIdx + 10); i++) {
        const nextLine = lines[i].trim();
        // Stop at markers
        if (nextLine.includes('对供方') || nextLine.includes('主要要求') ||
            nextLine.includes('采购预算') || nextLine.includes('采购类别') ||
            nextLine.includes('所属项目') || nextLine.includes('合同及编号')) {
          break;
        }
        // Skip short lines, labels, and dates
        if (nextLine.length > 3 &&
            !nextLine.match(/^(申请|需求|采购|拟采购|基本信息|日期)/) &&
            !nextLine.match(/^\d{4}[./-]\d{1,2}[./-]\d{1,2}$/)) {
          reasonLines.push(nextLine);
        }
      }
      if (reasonLines.length > 0) {
        projectReason = reasonLines.join('').trim();
      }
    }

    // Pattern 1: Find the line that contains "申请立项" and "事由"
    // The content is typically BEFORE these keywords in OCR output
    if (!projectReason) {
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (line.includes('申请立项') && line.includes('事由')) {
          // The reason content is before "申请立项" keyword
          // Find the start of the reason (look for previous lines that contain content)
          const reasonLines: string[] = [];

          // First, check if there's content before "申请立项" on the same line
          const beforeMatch = line.match(/(.+?)\s*申请立项/);
          if (beforeMatch) {
            let content = beforeMatch[1].trim();
            // Remove any leading date or department info
            content = content.replace(/^日期[^\s]+\s*/, '');
            content = content.replace(/^[^/\s]+\/[^/\s]+\s*需求部门[^\s]*\s*/, '');
            content = content.replace(/^需求部门[^\s]*\s*/, '');
            if (content.length > 5) {
              reasonLines.push(content);
            }
          }

          // Part 2: Content BETWEEN "申请立项" and "事由"
          const middleMatch = line.match(/申请立项\s*(.+?)\s*事由/);
          if (middleMatch) {
            const middleContent = middleMatch[1].trim();
            if (middleContent.length > 2) {
              reasonLines.push(middleContent);
            }
          }

          // Content after "事由" on the same line
          const afterMatch = line.match(/事由\s*(.+)$/);
          if (afterMatch) {
            let afterContent = afterMatch[1].trim();
            const stopIdx = afterContent.search(/对供方|采购预算|采购类别/);
            if (stopIdx > 0) {
              afterContent = afterContent.substring(0, stopIdx).trim();
            }
            if (afterContent.length > 2) {
              reasonLines.push(afterContent);
            }
          }

          // Look for content in previous lines (for OCR format where content is before keywords)
          // Only search backwards if inline content was found on this line (OCR format)
          // In pdf-parse format, label is standalone with no inline content - skip backwards search
          const hasInlineReasonContent = (beforeMatch && beforeMatch[1].trim().length > 5) ||
            (middleMatch && middleMatch[1].trim().length > 2) ||
            (afterMatch && afterMatch[1].trim().length > 2);

          if (hasInlineReasonContent) {
            for (let j = i - 1; j >= Math.max(0, i - 5); j--) {
              const prevLine = lines[j];
              // Skip lines that are just labels, dates, or short
              if (prevLine.length > 10 &&
                  !prevLine.includes('申请采购') &&
                  !prevLine.includes('事项名称') &&
                  !prevLine.includes('所属项目') &&
                  !prevLine.includes('合同及编号') &&
                  !prevLine.includes('合同及编') &&
                  !prevLine.match(/^日期/) &&
                  !prevLine.match(/^\d{4}[./-]/) && // Skip date lines
                  !prevLine.match(/需求部门/) &&
                  !prevLine.match(/[^/\s]+\/[^/\s]+/)) { // Skip department lines like "测绘分院/测绘分院"
                reasonLines.unshift(prevLine);
              }
            }
          }

          // Collect subsequent lines until we hit a real stop marker (for pdf-parse format)
          for (let j = i + 1; j < Math.min(lines.length, i + 10); j++) {
            const nextLine = lines[j];
            // Stop at real markers, not "项目名称" which is part of content
            if (nextLine.includes('对供方') ||
                nextLine.includes('主要要求') ||
                nextLine.includes('采购预算') ||
                nextLine.includes('采购类别') ||
                nextLine.match(/^\d+\s*具有/)) {
              break;
            }
            if (nextLine.length > 5) {
              reasonLines.push(nextLine);
            }
          }

          projectReason = reasonLines.join('').replace(/\s+/g, '').trim();
          break;
        }

        // Pattern 2: "申请立项事由 为推进科研试验项目..."
        const match2 = line.match(/申请立项事由\s*[：:]?\s*(.+)$/);
        if (match2) {
          projectReason = match2[1].trim();
          break;
        }
      }
    }

    // Fallback to original logic
    if (!projectReason && projectReasonIndex >= 0) {
      const endIdx =
        supplierReqIndex > projectReasonIndex ? supplierReqIndex : lines.length;
      const reasonLines: string[] = [];
      for (let i = projectReasonIndex + 1; i < endIdx; i++) {
        const line = lines[i];
        if (line.includes('对供方') || line.includes('主要要求')) break;
        if (
          !line.includes('申请立项') &&
          !line.includes('事由') &&
          line.length > 2
        ) {
          reasonLines.push(line);
        }
      }
      projectReason = reasonLines.join('').replace(/\s+/g, '').trim();
    }

    // Extract supplier requirements
    let supplierRequirements = '';

    // Pattern 0: For new format - find "对供方的主要要求" label on separate line
    const newFormSupplierIdx = lines.findIndex((line) =>
      line === '对供方的主要要求' || line === '对供方' || line.includes('主要要求'));
    if (newFormSupplierIdx >= 0 && !lines[newFormSupplierIdx].match(/\d+[.、]/)) {
      // Label is on its own line, content follows
      const reqLines: string[] = [];
      for (let i = newFormSupplierIdx + 1; i < Math.min(lines.length, newFormSupplierIdx + 10); i++) {
        const nextLine = lines[i].trim();
        // Stop at markers
        if (nextLine.includes('采购预算') || nextLine.includes('采购类别') ||
            nextLine.includes('采购组织') || nextLine.includes('采购内容明细') ||
            nextLine.includes('拟采购方')) {
          break;
        }
        // Collect numbered requirements or substantial content
        if (nextLine.match(/^\d+[.、:]/) || nextLine.startsWith('具有') ||
            nextLine.startsWith('法律') || nextLine.startsWith('参加') ||
            nextLine.length > 10) {
          reqLines.push(nextLine);
        }
      }
      if (reqLines.length > 0) {
        supplierRequirements = reqLines.join(' ').trim();
      }
    }

    // Pattern 1: Find the line that contains "对供方" (or OCR errors like "对供n的") and "主要要求"
    // The requirements are typically BEFORE these keywords in OCR output
    if (!supplierRequirements) {
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        // Use loose matching for OCR errors: "对供方", "对供n的", "对供方的" etc.
        const hasSupplierKeyword = line.match(/对供[方n]/) || line.includes('主要要求');

        if (line.match(/对供[方n]/) && line.includes('主要要求')) {
          // Both keywords on same line
          const reqLines: string[] = [];

          // Check content before "对供方" on the same line
          const beforeMatch = line.match(/(.+?)\s*对供[方n]/);
          if (beforeMatch) {
            let content = beforeMatch[1].trim();
            if (content.startsWith('具有') && !content.match(/^1[.、]/)) {
              content = '1. ' + content;
            }
            reqLines.push(content);
          }

          // Extract content between "对供方" and "主要要求"
          const middleMatch = line.match(/对供[方n][^\d]*(\d+[.、\s][^对]+?)主要要求/);
          if (middleMatch) {
            reqLines.push(middleMatch[1].trim());
        }

        // Content after "主要要求" on the same line
        const afterMatch = line.match(/主要要求\s*(.+)$/);
        if (afterMatch) {
          const afterContent = afterMatch[1].trim();
          if (afterContent.match(/^\d+[.、\s]/) || afterContent.startsWith('参加')) {
            reqLines.push(afterContent);
          }
        }

        // Only search backwards/forwards if content was found on the same line (OCR format)
        // In pdf-parse format, label is standalone - skip to let fallback handle it
        const hasInlineContent = (beforeMatch && beforeMatch[1].trim().length > 5) ||
          middleMatch || (afterMatch && afterMatch[1].trim().length > 2);

        if (hasInlineContent) {
          // Look for numbered requirement items in previous lines (OCR format)
          for (let j = i - 1; j >= Math.max(0, i - 5); j--) {
            const prevLine = lines[j];
            if (prevLine.match(/^\d+[.、\s]/) ||
                prevLine.startsWith('具有') ||
                prevLine.startsWith('参加') ||
                prevLine.startsWith('法律') ||
                prevLine.startsWith('对方')) {
              let content = prevLine;
              if (content.startsWith('具有') && !content.match(/^1[.、]/)) {
                content = '1. ' + content;
              }
              reqLines.unshift(content);
            }
          }

          // Collect subsequent numbered items
          for (let j = i + 1; j < Math.min(lines.length, i + 5); j++) {
            const nextLine = lines[j];
            if (nextLine.includes('采购预算') || nextLine.includes('采购类别')) break;
            if (nextLine.match(/^\d+[.、\s]/) ||
                nextLine.startsWith('法律') ||
                nextLine.startsWith('行政法规')) {
              reqLines.push(nextLine);
            }
          }

          supplierRequirements = reqLines.join(' ').trim();
        }
        break;
      }

      // Pattern for split "对供方" and "主要要求" across lines
      // Format: "1.对方提供...快\n对供方的\n速，信号强，2.图形操作...3.\n主要要求\n能无网续测.4.售后完善。"
      if (line.match(/对供[方n]/) && !line.includes('主要要求')) {
        const reqLines: string[] = [];

        // Look for content before "对供方" in previous lines
        for (let j = i - 1; j >= Math.max(0, i - 3); j--) {
          const prevLine = lines[j];
          if (prevLine.match(/^\d+[.、\s]/) ||
              prevLine.startsWith('对方') ||
              prevLine.startsWith('具有') ||
              prevLine.startsWith('参加')) {
            reqLines.unshift(prevLine);
          }
        }

        // Look for content between "对供方" line and "主要要求" line
        for (let j = i + 1; j < Math.min(lines.length, i + 5); j++) {
          const nextLine = lines[j];
          if (nextLine.includes('主要要求')) {
            // Check for content after "主要要求"
            const afterMatch = nextLine.match(/主要要求\s*(.+)$/);
            if (afterMatch) {
              reqLines.push(afterMatch[1].trim());
            }
            // Continue collecting after "主要要求" line
            for (let k = j + 1; k < Math.min(lines.length, j + 3); k++) {
              const afterLine = lines[k];
              if (afterLine.includes('采购预算') || afterLine.includes('采购类别')) break;
              if (afterLine.match(/^\d+[.、\s]/) || afterLine.length > 5) {
                reqLines.push(afterLine);
              }
            }
            break;
          }
          if (nextLine.match(/^\d+[.、\s]/) || nextLine.length > 3) {
            reqLines.push(nextLine);
          }
        }

        if (reqLines.length > 0) {
          supplierRequirements = reqLines.join('').replace(/\s+/g, '').trim();
          break;
        }
      }

      // Pattern 2: "对供方的主要要求 1.具有独立承担..."
      const match2 = line.match(/对供[方n].*主要要求\s*[：:]?\s*(.+)$/);
      if (match2) {
        supplierRequirements = match2[1].trim();
        // Collect subsequent numbered items
        for (let j = i + 1; j < Math.min(lines.length, i + 5); j++) {
          const nextLine = lines[j];
          if (nextLine.includes('采购预算') || nextLine.includes('采购类别')) break;
          if (nextLine.match(/^\d+[.、\s]/)) {
            supplierRequirements += ' ' + nextLine;
          }
        }
        break;
      }
    }
    }

    // Fallback to original method
    if (!supplierRequirements) {
      supplierRequirements = this.findSupplierRequirementsFromLayout(lines);
    }

    // Strategy for pdf-parse native text format:
    // In pdf-parse output, "对供方的主要要求" value may not follow the label.
    // Instead, the value appears after "拟采购方式" section with numbered items like "1.对方提供..."
    if (!supplierRequirements) {
      // Find the line "拟采购方" and look for numbered requirement items after it
      const procurementMethodIdx = lines.findIndex(
        (line) => line.includes('拟采购方'),
      );
      if (procurementMethodIdx >= 0) {
        // Search for numbered content starting with "1." after procurement method
        for (let i = procurementMethodIdx + 1; i < Math.min(lines.length, procurementMethodIdx + 15); i++) {
          if (lines[i].match(/^1[.、:]/)) {
            const reqLines: string[] = [];
            for (let j = i; j < Math.min(lines.length, i + 5); j++) {
              const currentLine = lines[j];
              if (
                currentLine.includes('公开招标') ||
                currentLine.includes('邀请招标') ||
                currentLine.includes('谈判采购') ||
                currentLine === '其他' ||
                currentLine.includes('采购组织形式') ||
                currentLine.startsWith('2025/')
              ) {
                break;
              }
              reqLines.push(currentLine);
            }
            if (reqLines.length > 0) {
              supplierRequirements = reqLines.join(' ').trim();
            }
            break;
          }
        }
      }
    }

    // Extract budget amount - try multiple patterns
    let budgetAmount = 0;
    // Pattern 1: "采购预算价格(元) 250000.00"
    for (const line of lines) {
      const match = line.match(/采购预算[^0-9]*([0-9]+(?:\.[0-9]+)?)/);
      if (match) {
        budgetAmount = Number.parseFloat(match[1]);
        break;
      }
    }
    // Fallback to original logic
    if (!budgetAmount && budgetIndex >= 0) {
      for (
        let i = budgetIndex;
        i < Math.min(budgetIndex + 3, lines.length);
        i++
      ) {
        const match = lines[i].match(/([0-9]+(?:\.[0-9]+)?)/);
        if (match) {
          budgetAmount = Number(match[1]);
          break;
        }
      }
    }

    // Extract procurement category
    let procurementCategory = '';
    // Pattern 1: "采购类别 科技研发类采购"
    for (const line of lines) {
      const match = line.match(/采购类别\s*[：:]?\s*([^\s\[\(]+)/);
      if (match) {
        const potentialCat = match[1].trim();
        if (KNOWN_CATEGORIES.includes(potentialCat)) {
          procurementCategory = potentialCat;
          break;
        }
      }
      // Pattern 2: Look for known category at start of line after "采购类别"
      if (line.includes('采购类别')) {
        for (const cat of KNOWN_CATEGORIES) {
          if (line.includes(cat) && line.indexOf(cat) < 30) {
            procurementCategory = cat;
            break;
          }
        }
        if (procurementCategory) break;
      }
    }
    // Fallback: find any known category in the document
    if (!procurementCategory) {
      procurementCategory =
        lines.find((line) => KNOWN_CATEGORIES.includes(line)) || '';
    }

    // Extract procurement method: PDF extraction merges all method options into one
    // line (can't tell which is selected) — left empty for manual selection.
    const procurementMethod = '';

    // Extract procurement organization form
    let procurementOrganizationForm = '';
    // Pattern 1: "采购组织 自行招标 形式" (split across line)
    for (const line of lines) {
      if (line.includes('采购组织') && line.includes('形式')) {
        // Extract the word between "采购组织" and "形式"
        const match = line.match(/采购组织\s*[：:]?\s*(\S+)\s*形式/);
        if (match && KNOWN_ORGANIZATION_FORMS.includes(match[1])) {
          procurementOrganizationForm = match[1];
          break;
        }
      }
      // Pattern 2: "采购组织形式 自行招标"
      const match2 = line.match(/采购组织形式\s*[：:]?\s*([^\s]+)/);
      if (match2 && KNOWN_ORGANIZATION_FORMS.includes(match2[1])) {
        procurementOrganizationForm = match2[1];
        break;
      }
    }
    // Pattern 3: pdf-parse format - look for organization form right after the label
    if (!procurementOrganizationForm) {
      const formIdx = lines.findIndex((l) => l.includes('采购组织形式'));
      if (formIdx >= 0) {
        // Search next few lines for known organization forms
        for (let i = formIdx + 1; i < Math.min(lines.length, formIdx + 10); i++) {
          const candidate = lines[i].trim();
          if (KNOWN_ORGANIZATION_FORMS.includes(candidate)) {
            procurementOrganizationForm = candidate;
            break;
          }
          // Also check if it's part of a line (e.g., "自行招标附件")
          for (const form of KNOWN_ORGANIZATION_FORMS) {
            if (candidate.startsWith(form)) {
              procurementOrganizationForm = form;
              break;
            }
          }
          if (procurementOrganizationForm) break;
        }
      }
    }
    // Fallback
    if (!procurementOrganizationForm) {
      procurementOrganizationForm =
        this.findExactValueAfterAnchor(
          lines,
          '采购组织形式',
          KNOWN_ORGANIZATION_FORMS,
        ) ||
        lines.find((line) => KNOWN_ORGANIZATION_FORMS.includes(line)) ||
        '';
    }

    // Extract annual budget flag
    // Pattern 1: "是否属于 是 年度预算"
    let isAnnualBudget = false;
    for (const line of lines) {
      if (line.includes('是否属于') && line.includes('年度预算')) {
        // Check if "是" appears between "是否属于" and "年度预算"
        const match = line.match(/是否属于\s*(是)\s*年度预算/);
        if (match) {
          isAnnualBudget = true;
          break;
        }
      }
      if (line.includes('是否属于年度预算')) {
        isAnnualBudget = line.includes('是');
        break;
      }
    }
    // Fallback
    if (!isAnnualBudget) {
      const annualBudgetSection = this.collectSection(lines, '是否属于年度预算', [
        '三重一大佐证材料',
        '采购内容明细',
      ]);
      isAnnualBudget =
        annualBudgetSection.some((line) => line === '是') ||
        this.findAnnualBudgetFlag(lines);
    }

    // Extract initiation date (立项时间)
    // Pattern: Look for "日期" or "基本信息日期" label, then extract date from next line or inline
    let initiationDate = '';
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      // Pattern 1: "日期 2025-09-29" or "基本信息日期 2025-07-07"
      const inlineMatch = line.match(/(?:基本信息)?日期\s*[：:]?\s*(\d{4}[./-]\d{1,2}[./-]\d{1,2})/);
      if (inlineMatch) {
        initiationDate = inlineMatch[1].replace(/[./]/g, '-');
        break;
      }
      // Pattern 2: Label on one line, date on next line (pdf-parse format)
      if (line === '日期' || line === '基本信息日期' || line.match(/^基本信息\s*日期$/)) {
        const nextLine = lines[i + 1]?.trim() || '';
        const dateMatch = nextLine.match(/^(\d{4}[./-]\d{1,2}[./-]\d{1,2})$/);
        if (dateMatch) {
          initiationDate = dateMatch[1].replace(/[./]/g, '-');
          break;
        }
      }
    }

    // Clean up whitespace in all extracted text fields
    const cleanText = (t: string) => t.replace(/\s+/g, ' ').trim();

    return {
      requesterName: cleanText(requesterName),
      requesterDepartment: cleanText(requesterDepartment),
      procurementTitle: cleanText(procurementTitle),
      procurementMethod,
      procurementCategory: cleanText(procurementCategory),
      procurementOrganizationForm: cleanText(procurementOrganizationForm),
      budgetAmount,
      isAnnualBudget,
      projectReason: cleanText(projectReason),
      supplierRequirements: cleanText(supplierRequirements),
      initiationDate,
    };
  }

  async extractDemandFieldsFromText(text: string) {
    const normalizedText = this.normalizeInitiationText(text);
    const lines = normalizedText
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);

    // 采购需求表PDF解析策略：标签和值通常在同一行或相邻行——事项名称/采购预算价格(元)/
    // 需求申请人/需求部门/采购类别 后紧跟单值；申请立项事由(情况说明)/对供方的主要要求 可跨多行。

    // 辅助函数：查找标签后的值
    const findValueAfterLabel = (label: string, maxLines: number = 5): string => {
      const labelIdx = lines.findIndex((line) => line.includes(label));
      if (labelIdx < 0) return '';

      // 情况1：标签和值在同一行（如 "需求申请人 张三"）
      const sameLineMatch = lines[labelIdx].match(new RegExp(`${label}\\s*(.+)`));
      if (sameLineMatch && sameLineMatch[1].trim().length > 0) {
        return sameLineMatch[1].trim();
      }

      // 情况2：值在标签下一行
      for (let i = labelIdx + 1; i < Math.min(lines.length, labelIdx + maxLines + 1); i++) {
        const line = lines[i];
        // 跳过空行和其他标签
        if (line.length === 0 || line.includes('所属项目') || line.includes('合同及编号')) continue;
        // 如果遇到另一个标签，停止
        if (line.includes('采购预算') || line.includes('采购类别') || line.includes('附件') ||
            line.includes('备注') || line.includes('序号')) break;
        return line;
      }
      return '';
    };

    // 辅助函数：查找多行内容（用于事由和要求）
    const findMultiLineContent = (label: string, endLabels: string[]): string => {
      const labelIdx = lines.findIndex((line) => line.includes(label));
      if (labelIdx < 0) return '';

      const contentLines: string[] = [];

      // 检查标签同行是否有内容
      const sameLineMatch = lines[labelIdx].match(new RegExp(label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*(.+)'));
      if (sameLineMatch && sameLineMatch[1].trim().length > 0) {
        let inlineContent = sameLineMatch[1].trim();
        // Strip residual label fragments like "/情况说明" after the main label
        inlineContent = inlineContent.replace(/^[/／]\S+\s*/, '').trim();
        // Known label remnants that should not be treated as real content
        const labelRemnants = ['事由', '情况说明', '说明', '事由/情况说明', '主要要求', '/情况说明'];
        if (!labelRemnants.includes(inlineContent) && inlineContent.length > 3) {
          contentLines.push(inlineContent);
        }
      }

      // 继续读取后续行直到遇到结束标签
      for (let i = labelIdx + 1; i < lines.length; i++) {
        const line = lines[i];
        // 检查是否遇到结束标签
        if (endLabels.some((end) => line.includes(end))) break;
        // 跳过审批流程相关内容
        if (line.includes('接收人') || line.includes('流转意见') ||
            line.includes('[') || line.match(/^\d{4}-\d{2}-\d{2}/)) break;
        // 跳过表格相关
        if (line.match(/^序号$/) || line.includes('采购物品规格') ||
            line.includes('预估单价') || line.includes('小计')) break;
        // 跳过"是"和人员名字、部门等
        if (line === '是' || (line.length >= 2 && line.length <= 4 && /^[一-龥]+$/.test(line))) break;
        if (line.includes('/') && line.length < 20) break; // 跳过部门格式
        if (line.length > 0) {
          contentLines.push(line);
        }
      }

      return contentLines.join(' ').trim();
    };

    // 辅助函数：从"合计"行后提取内容（需求表特有格式）
    // 格式：合计金额后依次是：申请人、部门、事项名称、立项事由、对供方要求
    // 当事项名称=立项事由时，会出现两段相同的文本，跳过第二段
    const findContentAfterTotal = (): { requesterName: string; requesterDept: string; projectReason: string; supplierRequirements: string; firstSegment: string; contentStartIndex: number } => {
      const totalIdx = lines.findIndex((line) => line.startsWith('合计') || (line.includes('合计') && /\d/.test(line)));
      if (totalIdx < 0) return { requesterName: '', requesterDept: '', projectReason: '', supplierRequirements: '', firstSegment: '', contentStartIndex: -1 };

      // 跳过金额行，找到申请人（2-4个汉字）
      let nameIdx = -1;
      for (let i = totalIdx + 1; i < Math.min(lines.length, totalIdx + 5); i++) {
        const line = lines[i].trim();
        if (line.length >= 2 && line.length <= 4 && /^[一-龥]+$/.test(line)) {
          nameIdx = i;
          break;
        }
      }
      if (nameIdx < 0) return { requesterName: '', requesterDept: '', projectReason: '', supplierRequirements: '', firstSegment: '', contentStartIndex: -1 };

      const requesterName = lines[nameIdx];
      const requesterDept = lines[nameIdx + 1] || '';

      // 从部门后收集文本段落
      const segments: string[] = [];
      let currentSegment = '';

      let contentStartIndex = -1;
      for (let i = nameIdx + 2; i < Math.min(lines.length, nameIdx + 20); i++) {
        const line = lines[i].trim();

        // 停止条件
        if (KNOWN_CATEGORIES.includes(line)) break;
        if (line.includes('.pdf') || line.includes('.docx') || line.match(/^\d+[\.\d]*[KM]$/)) break;
        if (line.includes('接收人') || line.includes('来自') || line.match(/^\d{4}-\d{2}-\d{2}/)) break;
        if (line.includes('|') || line.length < 2) continue;

        if (contentStartIndex < 0) {
          contentStartIndex = i;
        }

        // 合并被分割的行：如果当前段落未以句号结束，继续追加
        const endsWithEndMark = /[。；！？]$/.test(line);

        if (currentSegment.length > 0 && !endsWithEndMark) {
          // 当前段落未结束，继续追加
          currentSegment += line;
        } else if (line.length > 3) {
          // 新段落开始
          if (currentSegment.length > 0) {
            segments.push(currentSegment.trim());
          }
          currentSegment = line;
        }
      }
      if (currentSegment.length > 0) {
        segments.push(currentSegment.trim());
      }

      // 分析段落：
      // 格式：事项名称、立项事由、对供方要求
      // 当事项名称=立项事由时，前两段相同，跳过第二段
      let projectReason = '';
      let supplierRequirements = '';
      let firstSegment = '';

      if (segments.length >= 1) {
        const first = segments[0]; // 事项名称
        firstSegment = first;

        if (segments.length >= 2) {
          const second = segments[1];

          if (first === second || second.includes(first) || first.includes(second)) {
            // 事项名称 = 立项事由，跳过第二段
            projectReason = first;
            // 第三段是对供方要求
            if (segments.length >= 3) {
              supplierRequirements = segments[2];
            }
          } else {
            // 事项名称 != 立项事由
            projectReason = second;
            if (segments.length >= 3) {
              supplierRequirements = segments[2];
            }
          }
        } else {
          // 只有一段，就是事项名称=立项事由，没有对供方要求
          projectReason = first;
        }
      }

      return { requesterName, requesterDept, projectReason, supplierRequirements, firstSegment, contentStartIndex };
    };

    // 辅助函数：查找"是"行后的名字+部门对
    const demandLabelPatterns = ['需求申请人', '需求部门', '申请采购事项名称', '所属项目', '合同及编号', '申请立项事由', '情况说明', '对供方的主要要求', '采购预算价格', '采购类别', '附件', '备注', '序号'];
    const isDemandLabel = (line: string) => demandLabelPatterns.some((l) => line === l || line.startsWith(l));
    const findNameDeptAfterYes = (): { name: string; dept: string } => {
      const yesIdx = lines.findIndex((line) => line === '是');
      if (yesIdx >= 0) {
        for (let i = yesIdx + 1; i < Math.min(lines.length, yesIdx + 15); i++) {
          const line = lines[i];
          if (isDemandLabel(line)) continue;
          // 名字特征：2-4个纯汉字
          if (line.length >= 2 && line.length <= 4 && /^[一-龥]+$/.test(line)) {
            // 检查后续行是否是部门格式（跳过标签行）
            for (let j = i + 1; j < Math.min(lines.length, i + 3); j++) {
              const candidate = lines[j];
              if (isDemandLabel(candidate)) continue;
              if (candidate.includes('/') || candidate.includes('院') || candidate.includes('室') ||
                  candidate.includes('部') || candidate.includes('中心')) {
                return { name: line, dept: candidate };
              }
              break;
            }
          }
        }
      }
      return { name: '', dept: '' };
    };

    // 1. 申请采购事项名称
    let procurementTitle = findValueAfterLabel('申请采购事项名称', 3);
    // 清理：移除可能的"所属项目/合同及编号"部分
    if (procurementTitle.includes('所属项目')) {
      procurementTitle = procurementTitle.split('所属项目')[0].trim();
    }

    // 2. 采购预算价格
    let budgetAmount = 0;
    const budgetLabelIdx = lines.findIndex((line) => line.includes('采购预算价格'));
    if (budgetLabelIdx >= 0) {
      // 检查同行
      const sameLineMatch = lines[budgetLabelIdx].match(/采购预算价格[^0-9]*([0-9]+(?:\.[0-9]+)?)/);
      if (sameLineMatch) {
        budgetAmount = Number.parseFloat(sameLineMatch[1]);
      } else {
        // 检查下一行
        for (let i = budgetLabelIdx + 1; i < Math.min(lines.length, budgetLabelIdx + 3); i++) {
          const match = lines[i].match(/([0-9]+(?:\.[0-9]+)?)/);
          if (match) {
            budgetAmount = Number.parseFloat(match[1]);
            break;
          }
        }
      }
    }

    // 3. 需求申请人 - 使用多种策略
    let requesterName = '';
    let requesterDepartment = '';

    // 策略1：查找"是"行后的名字+部门对（年度预算为"是"的情况，这是最常见的格式）
    const nameDeptPair = findNameDeptAfterYes();
    if (nameDeptPair.name) {
      requesterName = nameDeptPair.name;
      requesterDepartment = nameDeptPair.dept;
    }

    // 策略2：查找"合计"行后的名字+部门对（无年度预算的情况）
    if (!requesterName) {
      const totalIdx = lines.findIndex((line) => line.startsWith('合计') || (line.includes('合计') && /\d/.test(line)));
      if (totalIdx >= 0) {
        for (let i = totalIdx + 1; i < Math.min(lines.length, totalIdx + 15); i++) {
          const line = lines[i];
          // 名字特征：2-4个纯汉字，或者"人力资源部"这种部门名后面跟着名字
          if (line.length >= 2 && line.length <= 10 && /^[一-龥]+$/.test(line)) {
            // 检查是否是部门名（包含"部"、"室"、"中心"等）
            if (line.includes('部') || line.includes('室') || line.includes('中心')) {
              // 这可能是部门名，检查下一行是否是更具体的部门或事项
              continue;
            }
            const nextLine = lines[i + 1] || '';
            // 部门特征：包含"/"、"院"、"室"、"部"、"中心"，或者是"人力资源部"这种
            if (nextLine.includes('/') || nextLine.includes('院') || nextLine.includes('室') ||
                nextLine.includes('部') || nextLine.includes('中心') || nextLine.includes('人力资源')) {
              requesterName = line;
              requesterDepartment = nextLine;
              break;
            }
          }
        }
      }
    }

    // 策略3：直接查找标签后的值（标签和值在同一行的情况）
    if (!requesterName) {
      requesterName = findValueAfterLabel('需求申请人', 3);
    }
    if (!requesterDepartment) {
      requesterDepartment = findValueAfterLabel('需求部门', 3);
    }

    // 策略4：如果只找到名字，在名字后找部门
    if (requesterName && !requesterDepartment) {
      const nameIdx = lines.lastIndexOf(requesterName);
      if (nameIdx >= 0 && nameIdx + 1 < lines.length) {
        const nextLine = lines[nameIdx + 1];
        if (nextLine.includes('/') || nextLine.includes('院') || nextLine.includes('室') ||
            nextLine.includes('部') || nextLine.includes('中心')) {
          requesterDepartment = nextLine;
        }
      }
    }
    // 备用：直接查找标签
    if (!requesterDepartment) {
      requesterDepartment = findValueAfterLabel('需求部门', 3);
    }

    const findDemandNarrativeAfterRequester = (): { projectReason: string; supplierRequirements: string } => {
      if (!requesterDepartment) {
        return { projectReason: '', supplierRequirements: '' };
      }

      // Prefer the department occurrence after "合计" (the table data area),
      // not the one in the approval flow at the bottom of the document.
      let deptIdx = -1;
      const totalIdx = lines.findIndex((line) => line.startsWith('合计') || (line.includes('合计') && /\d/.test(line)));
      if (totalIdx >= 0) {
        for (let i = totalIdx + 1; i < Math.min(lines.length, totalIdx + 10); i++) {
          if (lines[i] === requesterDepartment) {
            deptIdx = i;
            break;
          }
        }
      }
      if (deptIdx < 0) {
        deptIdx = lines.indexOf(requesterDepartment);
      }
      if (deptIdx < 0) {
        return { projectReason: '', supplierRequirements: '' };
      }

      const stopPatterns = [
        '接收人',
        '来自',
        '流转意见',
        '采购需求申请表-',
        '10.20.',
      ];
      const contentLines: string[] = [];
      const normalizedTitle = procurementTitle.replace(/\s+/g, '');
      const normalizedProjectLine = lines.find((line) => line.includes('所属项目/合同及编号')) ? lines[lines.findIndex((line) => line.includes('所属项目/合同及编号')) + 1]?.replace(/\s+/g, '') ?? '' : '';
      let titleBuffer = '';
      let skippingRepeatedTitle = normalizedTitle.length > 0;
      let skippedRepeatedTitle = false;

      for (let i = deptIdx + 1; i < Math.min(lines.length, deptIdx + 40); i++) {
        const line = lines[i].trim();
        if (!line) continue;
        if (KNOWN_CATEGORIES.includes(line)) break;
        if (stopPatterns.some((pattern) => line.includes(pattern))) break;
        if (line.includes('[') || line.match(/^\d{4}-\d{2}-\d{2}/) || line.match(/^\d{4}\/\d{1,2}\/\d{1,2}/)) break;
        if (line.includes('.pdf') || line.includes('.docx') || line.match(/^\d+[\.\d]*[KM]$/)) continue;
        if (line.includes('|') || line === requesterName || line === requesterDepartment) continue;

        const normalizedLine = line.replace(/\s+/g, '');
        if (normalizedProjectLine && normalizedLine === normalizedProjectLine) {
          continue;
        }
        if (skippingRepeatedTitle) {
          const candidate = titleBuffer + normalizedLine;
          if (candidate.length > 0 && (normalizedTitle.includes(candidate) || candidate.includes(normalizedTitle))) {
            titleBuffer = candidate;
            skippedRepeatedTitle = true;
            continue;
          }
          skippingRepeatedTitle = false;
        }

        contentLines.push(line);
      }

      if (contentLines.length === 0) {
        return {
          projectReason: skippedRepeatedTitle ? procurementTitle : '',
          supplierRequirements: '',
        };
      }

      const isStructuredRequirementLine = (line: string) =>
        /^[（(]?\d+[）)]/.test(line) || /^\d+[、]/.test(line);

      let splitByRequirementMarker = false;
      const requirementStartIndex = contentLines.findIndex((line) => {
        if (isStructuredRequirementLine(line)) {
          splitByRequirementMarker = true;
          return true;
        }
        if (/(资质要求|业绩要求|提交不少于|提交能够满足|具备.*资质|具备.*能力)/.test(line)) {
          splitByRequirementMarker = true;
          return true;
        }
        return false;
      });

      const joinWrappedLines = (segments: string[], preserveHardBreaks = false) => {
        const paragraphs: string[] = [];
        let current = '';

        for (const segment of segments) {
          const trimmed = segment.trim();
          if (!trimmed) continue;

          if (!current) {
            current = trimmed;
            continue;
          }

          const continuesSentence =
            !preserveHardBreaks &&
            !/[。；！？：:]$/.test(current) &&
            !isStructuredRequirementLine(trimmed);

          if (continuesSentence) {
            current += trimmed;
          } else {
            paragraphs.push(current);
            current = trimmed;
          }
        }

        if (current) {
          paragraphs.push(current);
        }

        return paragraphs.join(' ');
      };

      if (requirementStartIndex > 0) {
        return {
          projectReason: joinWrappedLines(contentLines.slice(0, requirementStartIndex)),
          supplierRequirements: joinWrappedLines(
            contentLines.slice(requirementStartIndex),
            !splitByRequirementMarker,
          ),
        };
      }

      if (contentLines.length >= 2 && /(附件|要求)/.test(contentLines[1])) {
        return {
          projectReason: joinWrappedLines([contentLines[0]]),
          supplierRequirements: joinWrappedLines(contentLines.slice(1)),
        };
      }

      if (skippedRepeatedTitle) {
        return {
          projectReason: procurementTitle,
          supplierRequirements: joinWrappedLines(contentLines),
        };
      }

      if (contentLines.length >= 2) {
        const requirementMarkerIndex = contentLines.findIndex((line, index) =>
          index > 0 && (isStructuredRequirementLine(line) || /(资质要求|业绩要求|提交不少于|提交能够满足|提交能够|提交不少于1篇)/.test(line)),
        );
        if (requirementMarkerIndex > 0) {
          return {
            projectReason: joinWrappedLines(contentLines.slice(0, requirementMarkerIndex)),
            supplierRequirements: joinWrappedLines(contentLines.slice(requirementMarkerIndex), true),
          };
        }
      }

      return {
        projectReason: joinWrappedLines(contentLines),
        supplierRequirements: '',
      };
    };

    let projectReason = '';
    let supplierRequirements = '';

    // 策略1：优先使用标签精确提取，避免误吃审批流文本
    // Use the full label "申请立项事由/情况说明" first (most specific), then shorter variants
    projectReason = findMultiLineContent('申请立项事由/情况说明', ['对供方的主要要求', '采购预算价格', '采购类别', '附件', '备注', '序号']);
    if (!projectReason) {
      projectReason = findMultiLineContent('申请立项事由', ['对供方的主要要求', '采购预算价格', '采购类别', '附件', '备注', '序号']);
    }
    if (!projectReason) {
      projectReason = findMultiLineContent('情况说明', ['对供方的主要要求', '采购预算价格', '采购类别', '附件']);
    }
    if (!projectReason) {
      projectReason = findMultiLineContent('申请立项', ['对供方的主要要求', '采购预算价格', '采购类别']);
    }

    if (!supplierRequirements) {
      supplierRequirements = findMultiLineContent('对供方的主要要求', ['采购预算价格', '采购类别', '附件', '备注', '序号']);
    }

    // 策略2：从申请人/部门后的正文区提取，适配多种版式
    const demandNarrative = findDemandNarrativeAfterRequester();
    if (!projectReason && demandNarrative.projectReason) {
      projectReason = demandNarrative.projectReason;
    }
    if (!supplierRequirements && demandNarrative.supplierRequirements) {
      supplierRequirements = demandNarrative.supplierRequirements;
    }

    // "资质"/"业绩"关键词 fallback（放在策略2之后，避免截断覆盖策略2的完整结果）
    if (!supplierRequirements) {
      for (const line of lines) {
        if (line.includes('资质要求') || line.includes('业绩要求') ||
            (line.includes('资质') && line.length > 10) ||
            (line.includes('业绩') && line.length > 10)) {
          supplierRequirements = line;
          break;
        }
      }
    }

    // 策略3：从"合计"行后提取（历史版式兼容）
    const contentAfterTotal = findContentAfterTotal();
    if (!projectReason && contentAfterTotal.projectReason) {
      projectReason = contentAfterTotal.projectReason;
    }
    if (!supplierRequirements && contentAfterTotal.supplierRequirements) {
      supplierRequirements = contentAfterTotal.supplierRequirements;
    }

    const normalizedTitle = procurementTitle.replace(/\s+/g, '');
    const findSupplierRequirementsAfterRepeatedTitle = (): string => {
      if (contentAfterTotal.contentStartIndex < 0) {
        return '';
      }

      const requirementLines: string[] = [];
      let titleConsumed = false;

      for (let i = contentAfterTotal.contentStartIndex; i < Math.min(lines.length, contentAfterTotal.contentStartIndex + 20); i++) {
        const line = lines[i];

        if (KNOWN_CATEGORIES.includes(line)) break;
        if (line.includes('.pdf') || line.includes('.docx') || line.match(/^\d+[\.\d]*[KM]$/)) break;
        if (line.includes('接收人') || line.includes('来自') || line.match(/^\d{4}-\d{2}-\d{2}/)) break;
        if (line.includes('|') || line.length < 2) continue;

        const normalizedLine = line.replace(/\s+/g, '');
        if (!titleConsumed) {
          if (normalizedTitle.includes(normalizedLine) || normalizedLine.includes(normalizedTitle)) {
            titleConsumed = true;
          }
          continue;
        }

        requirementLines.push(line);
      }

      return requirementLines.join('');
    };

    const normalizedFirstSegment = contentAfterTotal.firstSegment.replace(/\s+/g, '');
    const totalContentLooksLikeRepeatedTitle =
      normalizedTitle.length > 0 &&
      normalizedFirstSegment.length > 0 &&
      (normalizedTitle === normalizedFirstSegment ||
        normalizedTitle.includes(normalizedFirstSegment) ||
        normalizedFirstSegment.includes(normalizedTitle));

    if (totalContentLooksLikeRepeatedTitle) {
      projectReason = procurementTitle;
      if (!supplierRequirements && contentAfterTotal.projectReason) {
        supplierRequirements = contentAfterTotal.projectReason;
      }
      const recoveredSupplierRequirements = findSupplierRequirementsAfterRepeatedTitle();
      if (recoveredSupplierRequirements) {
        supplierRequirements = recoveredSupplierRequirements;
      }
    }

    // 策略4（最后备用）：从部门后查找，但需要区分事由和要求
    // 只有当以上策略都失败时才使用此策略
    if (!projectReason && !supplierRequirements && requesterDepartment) {
      const deptIdx = lines.lastIndexOf(requesterDepartment);
      if (deptIdx >= 0) {
        // 收集部门后的所有长文本
        const textSegments: string[] = [];
        for (let i = deptIdx + 1; i < Math.min(lines.length, deptIdx + 20); i++) {
          const line = lines[i];
          // 跳过各种无关内容
          if (line === procurementTitle || KNOWN_CATEGORIES.includes(line)) continue;
          if (line.includes('.pdf') || line.includes('.docx') || line.match(/^\d+[\.\d]*[KM]$/)) continue;
          if (line.includes('/') && !line.includes('院') && !line.includes('部') && !line.includes('室')) continue;
          if (line === requesterName || line === requesterDepartment) continue;
          if (line.includes('接收人') || line.includes('来自') || line.match(/^\d{4}-\d{2}-\d{2}/) ||
              line.includes('[') || line.includes('|') || line.length < 5) continue;
          if (/^[\d\s|]+$/.test(line)) continue;
          if (line.length > 10) {
            textSegments.push(line);
          }
        }
        // 第一个长文本作为事由，第二个作为要求
        if (textSegments.length >= 1) {
          projectReason = textSegments[0];
        }
        if (textSegments.length >= 2) {
          supplierRequirements = textSegments[1];
        }
      }
    }


    let procurementCategory = '';
    // 策略1：查找标签后的值
    const categoryLabelIdx = lines.findIndex((line) => line.includes('采购类别'));
    if (categoryLabelIdx >= 0) {
      // 检查同行
      for (const cat of KNOWN_CATEGORIES) {
        if (lines[categoryLabelIdx].includes(cat)) {
          procurementCategory = cat;
          break;
        }
      }
      // 检查后续几行
      if (!procurementCategory) {
        for (let i = categoryLabelIdx + 1; i < Math.min(lines.length, categoryLabelIdx + 5); i++) {
          if (KNOWN_CATEGORIES.includes(lines[i])) {
            procurementCategory = lines[i];
            break;
          }
        }
      }
    }
    // 策略2：在整个文本中查找已知类别
    if (!procurementCategory) {
      for (const line of lines) {
        if (KNOWN_CATEGORIES.includes(line)) {
          procurementCategory = line;
          break;
        }
      }
    }

    // 8. 采购方式（采购需求表通常没有此字段，但保留逻辑）
    let procurementMethod = '';
    for (const line of lines) {
      for (const method of KNOWN_METHODS) {
        if (line.includes(method)) {
          procurementMethod = method;
          break;
        }
      }
      if (procurementMethod) break;
    }

    // 9. 所属项目/合同及编号
    let 所属项目 = '';
    let 合同及编号 = '';
    const projectContractIdx = lines.findIndex((line) => line.includes('所属项目') && !line.includes('申请'));
    if (projectContractIdx >= 0 && projectContractIdx + 1 < lines.length) {
      const valueLine = lines[projectContractIdx + 1];
      // 检查是否是下一个标签（申请立项事由等）
      if (!valueLine.includes('申请') && !valueLine.includes('情况说明')) {
        // 格式通常是 "项目名/合同编号"，如 "引大济岷/川水市场（2025）103号"
        const parts = valueLine.split('/');
        if (parts.length >= 2) {
          所属项目 = parts[0].trim();
          合同及编号 = parts.slice(1).join('/').trim();
        } else {
          // 如果没有"/"，整个作为项目名
          所属项目 = valueLine.trim();
        }
      }
    }

    const cleanText = (t: string) => t.replace(/\s+/g, ' ').trim();

    // 返回算法提取结果（暂时禁用AI复核）
    return {
      requesterName: cleanText(requesterName),
      requesterDepartment: cleanText(requesterDepartment),
      procurementTitle: cleanText(procurementTitle),
      projectReason: cleanText(projectReason),
      supplierRequirements: cleanText(supplierRequirements),
      budgetAmount,
      procurementCategory: cleanText(procurementCategory),
      procurementMethod: cleanText(procurementMethod),
 所属项目: cleanText(所属项目),
      合同及编号: cleanText(合同及编号),
    };

  }

  private async verifyDemandFieldsWithAI(
    originalText: string,
    algorithmResult: {
      requesterName: string;
      requesterDepartment: string;
      procurementTitle: string;
      projectReason: string;
      supplierRequirements: string;
      budgetAmount: number;
      procurementCategory: string;
      procurementMethod: string;
 所属项目: string;
      合同及编号: string;
    },
  ) {
    const systemPrompt = `你是一个采购需求表信息提取助手。你的任务是复核算法提取的结果，并根据PDF原文内容进行修正和补充。

【重要：文档结构认知】
采购需求申请表通常包含两个区域：
- 表单正文区（前部）：含申请采购事项名称、需求申请人、需求部门、预算金额、采购类别、采购方式、申请立项事由/情况说明、对供方的主要要求等核心字段
- 审批流转区（后部）：含审批人签字栏、审批意见（同意/不同意/条件同意等）、审批日期、签章等流程信息

请输出一个JSON对象，包含以下字段：
{
  "requesterName": "需求申请人姓名",
  "requesterDepartment": "需求部门",
  "procurementTitle": "申请采购事项名称",
  "projectReason": "申请立项事由/情况说明",
  "supplierRequirements": "对供方的主要要求",
  "budgetAmount": 采购预算价格(数字),
  "procurementCategory": "采购类别",
  "procurementMethod": "采购方式",
 所属项目": "所属项目名称",
  "合同及编号": "合同及编号"
}

规则：
1. 如果算法提取的字段值正确，保持不变
2. 如果算法提取的字段值为空或不正确，根据原文内容修正
3. 特别注意"申请立项事由/情况说明"和"对供方的主要要求"这两个字段，它们通常是多行文本
4. 所有字段都必须填写，如果原文中没有对应信息，填写空字符串
5. 只输出JSON，不要输出其他内容
6. ★★★ "申请立项事由/情况说明"和"对供方的主要要求"应从表单正文区提取，不得包含审批流转区中审批人的审批意见（如"同意""拟同意""建议补充XX"等）
7. ★★★ "需求申请人"应从表单正文区提取，不得误取审批流转区中的审批人姓名
8. ★★★ 审批流转区中的审批意见、审批人签名、日期等内容不属于任何采购信息字段，请勿混入`;

    const userPrompt = `以下是采购需求表PDF的原文内容：

${originalText}

以下是算法提取的结果：
${JSON.stringify(algorithmResult, null, 2)}

请复核并修正上述结果，输出正确的JSON。`;

    const response = await this.aiService.chatJson(systemPrompt, userPrompt, 0.3);

    try {
      const parsed = JSON.parse(response);
      return {
        requesterName: parsed.requesterName || algorithmResult.requesterName,
        requesterDepartment: parsed.requesterDepartment || algorithmResult.requesterDepartment,
        procurementTitle: parsed.procurementTitle || algorithmResult.procurementTitle,
        projectReason: parsed.projectReason || algorithmResult.projectReason,
        supplierRequirements: parsed.supplierRequirements || algorithmResult.supplierRequirements,
        budgetAmount: typeof parsed.budgetAmount === 'number' ? parsed.budgetAmount : algorithmResult.budgetAmount,
        procurementCategory: parsed.procurementCategory || algorithmResult.procurementCategory,
        procurementMethod: parsed.procurementMethod || algorithmResult.procurementMethod,
 所属项目: parsed.所属项目 || algorithmResult.所属项目,
        合同及编号: parsed.合同及编号 || algorithmResult.合同及编号,
      };
    } catch {
      // JSON解析失败，返回算法结果
      return algorithmResult;
    }
  }

  async extractDemandFromUploadedFile(
    file: Express.Multer.File,
    uploadedById?: string,
  ) {
    this.assertExtractFileKind(file);

    const { absolutePath, attachment } = await this.persistUploadedFile(
      file,
      'demand',
      uploadedById,
    );
    // 落盘即登记（2026-12 审计第 2 处）：先建暂存行再取文——取文失败也不留一个库里没账的文件
    const registered = await this.registerStagedAttachment(file, attachment, uploadedById);

    const extractedText = await this.extractFileText(
      absolutePath,
      file.mimetype,
      file.originalname,
    );

    return {
      fields: await this.extractDemandFieldsFromText(extractedText),
      attachment: registered,
      extractedText,
    };
  }

  /**
   * 登记暂存附件（2026-12 审计第 2 处）：解析入口落盘后立即建行，项目、阶段都为空；
   * 类型按文件头识别（认不出取声明类型）、大小按实际字节数——不信客户端自报。
   * 返回给页面的只有记录 id 与展示字段，不带存储键。
   */
  private async registerStagedAttachment(
    file: Express.Multer.File,
    stored: StoredAttachment,
    uploadedById?: string,
  ): Promise<StagedAttachment> {
    const detected = detectMimeByMagic(file.buffer.subarray(0, 4096));
    try {
      return await this.prisma.attachment.create({
        data: {
          attachmentType: 'SUPPORTING_MATERIAL',
          fileName: stored.fileName,
          objectKey: stored.objectKey,
          mimeType: detected ?? file.mimetype,
          fileSize: file.buffer.length,
          uploadedById,
          sha256: stored.sha256,
        },
        select: { id: true, fileName: true, mimeType: true, fileSize: true },
      });
    } catch (e) {
      // 没登记上，刚落盘的文件就没有行管了（每日清理按行工作，清不到它）：能清就清掉，原来的错误照常抛
      await this.discardUnregisteredStoredFile(stored.objectKey);
      throw e;
    }
  }

  /**
   * 登记暂存行失败后清掉刚落盘的文件（尽力而为，清不掉不影响原来的错误）。
   * 同一个键已有行在用时不删：键是「时间戳-前缀-文件名」，同一毫秒传了同名文件时后一份会覆盖前一份的文件，
   * 这时文件归先来的那一行。
   */
  private async discardUnregisteredStoredFile(objectKey: string): Promise<void> {
    try {
      const inUse = await this.prisma.attachment.findFirst({ where: { objectKey }, select: { id: true } });
      if (inUse) return;
      await removeAttachmentFiles(objectKey);
    } catch {
      /* 清不掉就留着 */
    }
  }

  /**
   * 建项目只认 id（2026-12 审计第 2 处）：逐条认领暂存附件——必须是登录人自己上传、还没挂到任何项目上的行。
   * 认不到即 400，整个事务回滚。带附件却拿不到登录人同样 400：过滤条件里的「上传人」一旦是 undefined，
   * 查询条件就被忽略，等于谁上传的都能认领。
   */
  private async claimStagedAttachments(
    tx: Prisma.TransactionClient,
    refs: ReadonlyArray<{ attachmentId: string }>,
    target: { projectManagementItemId: string; projectManagementStageId: string },
    operatorId?: string,
  ): Promise<void> {
    const ids = Array.from(new Set(refs.map((r) => r.attachmentId)));
    if (ids.length === 0) return;
    const notClaimable = () =>
      new BadRequestException({
        error: '附件无法使用：不存在、不是本人上传或已被项目使用。若刚提交过，请先刷新确认项目是否已建好；没有建好就重新上传附件',
        code: 'ATTACHMENT_NOT_CLAIMABLE',
      });
    if (!operatorId) throw notClaimable();
    for (const id of ids) {
      const { count } = await tx.attachment.updateMany({
        where: { id, uploadedById: operatorId, projectManagementItemId: null, projectManagementStageId: null },
        data: target,
      });
      if (count !== 1) throw notClaimable();
    }
  }

  /** PMI 可变更前置闸（见文件头 PMI_STATUS_MUTABLE_LABEL 注释）——写路径统一入口。 */
  private async assertPmiMutable(projectId: string): Promise<void> {
    const item = await this.prisma.projectManagementItem.findUnique({
      where: { id: projectId },
      select: { status: true },
    });
    if (!item) throw new NotFoundException('未找到对应项目。');
    if (item.status !== PROJECT_MANAGEMENT_STATUS.ACTIVE) {
      throw new ConflictException({
        error: `项目${PMI_STATUS_MUTABLE_LABEL[item.status] ?? item.status}，不可变更（归档数据不可扰动；更正请走重新归档流程）`,
        code: 'PMI_NOT_ACTIVE',
      });
    }
  }

  /**
   * ★ 附件属主 + 旧轮内容只读闸（2026-10-26 补漏）：阶段内容写端点（附件删/段落/HTML/
   * 文本替换）统一前置。属主校验对齐 deleteAttachment 既有口径（附件须属本项目——
   * saveAttachmentParagraphs / replaceAttachmentWithText / saveAttachmentHtml 三处此前
   * 裸按附件 id 取行、无属主校验）；旧轮闸与 updateStage / reopenStage 的
   * PAST_ROUND_READONLY 同源——再次采购后历史轮次仅供查看，防 API 直写（前端
   * stageLocked 已挡，2026-10-23 统一流漏了内容级端点的服务端兜底）。
   * 项目级附件（未挂阶段）只过属主闸。
   */
  private async assertStageAttachmentMutable(
    projectId: string,
    attachment: { projectManagementItemId: string | null; projectManagementStageId: string | null },
  ): Promise<void> {
    if (attachment.projectManagementItemId !== projectId) {
      throw new BadRequestException('该附件不属于当前项目。');
    }
    if (!attachment.projectManagementStageId) return;
    const stage = await this.prisma.projectManagementStage.findUnique({
      where: { id: attachment.projectManagementStageId },
      select: { round: true },
    });
    if (!stage) return;
    const item = await this.prisma.projectManagementItem.findUnique({
      where: { id: projectId },
      select: { currentRound: true },
    });
    if ((stage.round ?? 1) < (item?.currentRound ?? 1)) {
      throw new ConflictException({
        error: '该步骤属已完成的历史轮次，仅供查看',
        code: 'PAST_ROUND_READONLY',
      });
    }
  }

  async updateStage(
    projectId: string,
    stageKey: string,
    dto: UpdateProjectStageDto,
  ) {
    await this.assertPmiMutable(projectId);
    const project = await this.prisma.projectManagementItem.findUnique({
      where: { id: projectId },
      select: { currentStage: true, currentRound: true, procurementMethod: true },
    });

    if (!project) {
      throw new NotFoundException('未找到对应项目。');
    }

    // round 感知（2026-09-24 I-1）：多轮（再次采购）项目每轮各有一行同 stageKey 阶段
    // （schema (pmiId, stageKey, round) 唯一）——不带 round 的 findFirst 会命中任意行，
    // 完成 round-2 时可能误读/改写 round-1 行。dto.round 优先（前端传被点行轮次），缺省 currentRound。
    const targetRound = dto.round ?? project.currentRound ?? 1;

    const stage = await this.prisma.projectManagementStage.findFirst({
      where: { projectManagementItemId: projectId, stageKey, round: targetRound },
    });

    if (!stage) {
      throw new NotFoundException('未找到对应的项目阶段。');
    }

    // ★ 旧轮只读闸（2026-10-23 统一流）：再次采购后历史轮次仅供查看——手工完成/补录/
    // 回退旧轮行与「旧轮只读」口径相悖（补录通道只对当前轮内已越过阶段开放）。与
    // reopenStage 服务端闸同源；无 dto.round 时 targetRound 缺省即当前轮，存量调用不受影响。
    if (targetRound < (project.currentRound ?? 1)) {
      throw new ConflictException({
        error: '该步骤属已完成的历史轮次，仅供查看',
        code: 'PAST_ROUND_READONLY',
      });
    }

    // 补录（2026-09-07）：目标阶段早于当前活跃阶段（已越过的前置）允许补完成——附件后传/历史
    // 补齐场景（此前一律拒绝致已越过阶段永停 NOT_STARTED、归档台账失真）；实质闸门（DA/T 103
    // 归档材料、邀请回执等）照常校验。补录只改 status：不触发 nextStage 推进/激活——补录历史
    // 阶段时执行会把 currentStage 拉回过去（实测已归档项目从 CONTRACT 拉回 INITIATION）。
    let isBackfill = false;
    if (
      dto.status === PROJECT_STAGE_STATUS.COMPLETED &&
      project.currentStage !== stageKey
    ) {
      const current = await this.prisma.projectManagementStage.findFirst({
        where: { projectManagementItemId: projectId, stageKey: project.currentStage ?? undefined },
        select: { stageOrder: true },
      });
      isBackfill = !!current && stage.stageOrder < current.stageOrder;
      if (!isBackfill) {
        throw new BadRequestException('请先完成当前阶段后再推进下一阶段。');
      }
      this.logger.warn(
        `[阶段补录] 项目 ${projectId} 阶段 ${stageKey} 已越过 currentStage(${project.currentStage})，补记完成（不推进项目指针）`,
      );
    }

    // P1-12：阶段完成最小实质校验（与 UI 步骤检查口径一致——此前 0 文件/0 邀请/0 专家可空完成，
    // 一路放行到开标确认才发现缺前置，返工成本高）
    if (dto.status === PROJECT_STAGE_STATUS.COMPLETED) {
      // 投标侧收口闸（2026-10-19，TP-2026101901 实例续）：开标评标及之后阶段（定标/合同/备案表）
      // 完成前，同轮关联 BidProject 必须已终局；正门=「开标确认」面板完整归档（archiveAll→
      // syncPmStage 置 COMPLETED 并解锁定标），手工标完成/补录不得越过——否则 PMI 推到合同而
      // 投标侧永卡活动态（专家/供应商端僵尸滞留）。无关联招标项目不拦；旧轮已终局自然放行。
      // 与 completeProject 归档闸、公告删除 BID_IN_PROGRESS 同源。
      if (BID_TAIL_STAGE_KEYS.has(stageKey as (typeof PROJECT_WORKFLOW_STAGES)[number]['key'])) {
        const activeBidProjects = await this.prisma.bidProject.findMany({
          where: {
            projectManagementItemId: projectId,
            round: targetRound,
            stage: { in: ['DOWNLOAD', 'SUBMIT', 'OPENING', 'EVALUATING'] },
          },
          select: { name: true, stage: true },
        });
        if (activeBidProjects.length > 0) {
          const names = activeBidProjects
            .map((bp) => `「${bp.name}」(${STAGE_LABEL[bp.stage] ?? bp.stage})`)
            .join('、');
          throw new ConflictException({
            error: `关联投标项目仍在开评标流程中：${names}。请先在「开标确认」面板完成完整归档（自动完成本阶段并解锁定标），或流标后再推进`,
            code: 'BID_IN_PROGRESS',
          });
        }
      }
      // 评分标准配置闸（2026-09-24 方案 v2）：03 采购文件完成前须完成评分标准配置——
      // 评标标准属采购文件组成内容，配置前置到本阶段收口；办法=none（不评分）免校验。
      // 先于归档材料闸抛出（评分标准是本阶段产物本身，不可豁免）。
      if (stageKey === 'TENDER_DOCUMENT') {
        if (project.procurementMethod === '直接采购') {
          // 直接采购（2026-11-18 用户裁定）：03（谈判文件）不走正式盖章版指针/评分标准向导——
          // 完成闸=本步骤当轮已上传 ≥1 个文件（综合分析与信息确认在前端完成弹窗闭环）
          const fileCount = await this.prisma.attachment.count({
            where: { projectManagementStageId: stage.id },
          });
          if (fileCount === 0) {
            throw new BadRequestException({
              error: '请先在「谈判文件」步骤上传文件，再标记本阶段完成。',
              code: 'DIRECT_TENDER_FILE_REQUIRED',
            });
          }
          // 确认值随完成落库：概况/开标时间非空才写（「采购文件获取时间」"/"落库已随字段
          // 退役删除——2026-11-20 用户裁定）。开标时间唯一权威口径：写入后同步当前轮开标前
          // BidProject（无 BP 自然 no-op）。
          const directInfo: Record<string, string> = {};
          if (dto.directOverview?.trim()) directInfo.projectOverview = dto.directOverview.trim();
          if (dto.directOpeningTime?.trim()) directInfo.bidOpeningTime = dto.directOpeningTime.trim();
          if (Object.keys(directInfo).length > 0) {
            await this.prisma.projectManagementItem.update({ where: { id: projectId }, data: directInfo });
          }
          if (directInfo.bidOpeningTime) {
            await this.syncBidProjectOpeningFromPmi(projectId, directInfo.bidOpeningTime);
          }
          // 分析缓存回填确认值（2026-11-18）：文件未变重开完成弹窗时展示用户确认值而非原始生成值
          try {
            const cacheKey = `pm-direct-analysis:${projectId}:r${targetRound}`;
            const row = await this.prisma.systemConfig.findUnique({ where: { key: cacheKey } });
            if (row) {
              const rec = JSON.parse(row.value) as {
                projectOverview?: string; bidOpeningTime?: string;
              };
              if (dto.directOverview?.trim()) rec.projectOverview = dto.directOverview.trim();
              if (dto.directOpeningTime?.trim()) rec.bidOpeningTime = dto.directOpeningTime.trim();
              await this.prisma.systemConfig.update({ where: { key: cacheKey }, data: { value: JSON.stringify(rec) } });
            }
          } catch { /* 缓存回填失败不阻断完成 */ }
        } else {
          // 正式盖章版强制闸（2026-09-26 用户裁定：必须强制、不可豁免）——先于评分标准闸：
          // 连正式文件都没定，「对照正式文件确认评分标准」无从谈起
          this.assertOfficialTenderSelected(stage);
          await this.assertScoreStandardConfigured(projectId, targetRound);
        }
      }
      // 直接采购商谈报告闸（2026-11-19 用户裁定）：开标评标完成前须已上传《直接采购
      // 商谈报告》——按内容判定（模板固定章节题文），不按文件名判定（弹窗生成件为
      // docx、线下签字回传常为扫描 PDF，均走 documentParser 全链提取：文本层→OCR 兜底）
      if (stageKey === 'BID_EVALUATION' && project.procurementMethod === '直接采购') {
        await this.assertDirectTalkReportUploaded(stage.id);
      }
      // DA/T 103-2024 前端控制（§4.1 + A.1a）：按归档范围表检查该阶段必选材料
      // （范围表 attachment 源必选项 = TENDER_DOCUMENT/AWARD_DECISION/CONTRACT 三处，与下方专项检查口径互补）
      // M5：显式豁免路径——确无材料（流标终止等）时 waiveArchiveGate=true + note 必填留痕，阶段可推进
      const gateMissing = await this.archiveScope.checkStageGate(projectId, stageKey);
      if (gateMissing.length > 0) {
        if (dto.waiveArchiveGate === true) {
          if (!dto.note?.trim()) {
            throw new BadRequestException({ error: WAIVE_NOTE_REQUIRED_MESSAGE, code: 'WAIVE_NOTE_REQUIRED' });
          }
          this.logger.warn(
            `[归档闸门豁免] 项目 ${projectId} 阶段 ${stageKey} 缺件放行：${gateMissing.join('、')}；理由：${dto.note.trim()}`,
          );
        } else {
          throw new BadRequestException({
            error: `无法完成该阶段：归档必选材料（DA/T 103-2024）尚未上传——${gateMissing.join('、')}。请先上传上述材料后再标记完成；若确无此类材料（如流标终止），可豁免并填写理由后继续。`,
            code: 'ARCHIVE_GATE_MISSING',
          });
        }
      }
      // 合同校验完成闸（2026-12-22 spec §2.2）：合同步骤完成前须已经「合同校验」——AI 判定签字盖章
      // 终版并核对双方单位后确认写入，或人工确认通过（带理由留痕）。结论按轮键隔离，流标重采后新轮
      // 须重新校验；补录（isBackfill）同样要过。历史导入/allowIncomplete 归档走 completeProject，
      // 不经本闸。不受归档豁免（waiveArchiveGate）影响：豁免说的是「确无归档材料」，合同校验的人工
      // 兜底另有自己的理由留痕（manual-pass）。
      // 合同履约完成闸（2026-12-25 spec docs/superpowers/specs/2026-12-25-contract-performance-design.md
      // §完成闸）：已生成的履约节点（核对表「确认生成」落的台账节点）还有待办 → 不可完成合同步骤；
      // 没有节点不卡（合同无履约内容或拆分失败，校验通过即可完成），异常节点视同已处置。豁免与归档闸
      // 同款——勾选豁免（waiveArchiveGate）且理由必填（备注经阶段备注留痕）。排在校验闸之后：两闸并存，先报校验结论。
      if (stageKey === 'CONTRACT') {
        await this.assertContractVerified(projectId, targetRound);
        await this.assertContractPerformanceDone(projectId, dto.waiveArchiveGate === true, dto.note);
      }
      if (stageKey === 'SUPPLIER_INVITATION') {
        // 完成门槛：确认参加回执数达用户设定满足数量（默认 3）即完成；以 InvitationRsvp 实数核验
        // （不信任前端计数），达标蕴含通知已发（原「须先发送邀请通知」核查被覆盖）。回执 projectId
        // 为 BidProject id、阶段接口收 PMI id（双 id 空间）。2026-10-28 二轮隔离：完成闸只数本轮
        // BidProject 名下回执；本轮未懒建时回退数 PMI id 存量行。
        // 直接采购缺省 1（2026-11-18 用户裁定：单一供应商 1/1 即达标）；其余方式缺省 3
        const thresholdDefault = project.procurementMethod === '直接采购' ? 1 : 3;
        const threshold = Math.min(Math.max(dto.confirmedThreshold ?? thresholdDefault, 1), 50);
        const roundBpForGate = await this.resolveRoundBidProject(projectId, targetRound, { id: true });
        // 双 id 空间（2026-11-26 稳健轮）：第 1 轮并集 PMI id——存量/懒建前通知轨的回执行
        // 落 PMI 空间，原「有 BP 只数 BP」会让这些行在 BP 懒建后隐形、完成闸误拦真实邀请
        // （读端 analyzeStep 等早已并集）。第 ≥2 轮不并：PMI 空间存量行属首轮纪元，并入会
        // 破坏分轮隔离（既有 spec 锁定该语义）；无 BP 时仍按 PMI 兜底（原行为）。
        const rsvpIds = [
          ...(roundBpForGate ? [roundBpForGate.id] : []),
          ...((targetRound ?? 1) === 1 || !roundBpForGate ? [projectId] : []),
        ];
        const rsvpWhere = { projectId: { in: Array.from(new Set(rsvpIds)) } };
        // 按供应商去重计数（2026-10-23 用户口径：与邀请页「已确认」同源）——同一供应商
        // 跨批次多行只数一次：已回执行优先于 PENDING，均非 PENDING 取 respondedAt 最新
        // （最新回执代表当前意愿）；此前裸 count 行数会把多批次重复数大、与页面显示打架
        const allRows = await this.prisma.invitationRsvp.findMany({
          where: rsvpWhere,
          select: { supplierId: true, status: true, respondedAt: true },
          orderBy: { respondedAt: 'desc' },
        });
        const bySupplier = new Map<string, string>();
        for (const r of allRows) {
          const existing = bySupplier.get(r.supplierId);
          if (!existing || existing === 'PENDING') {
            bySupplier.set(r.supplierId, r.status); // 无记录/PENDING → 任何状态可覆盖（desc 序即最新优先）
          }
        }
        const rsvps = bySupplier.size;
        const accepted = [...bySupplier.values()].filter((st) => st === 'ACCEPTED').length;
        if (rsvps === 0) throw new BadRequestException('请先通过供应商邀请向导发送邀请通知，再标记完成');
        if (accepted < threshold) {
          throw new BadRequestException(
            `供应商确认数量未达标：${accepted}/${threshold} 家已回执确认参加，达到「满足数量」后方可标记完成（可在确认页调整满足数量）`,
          );
        }
      }
      if (stageKey === 'EXPERT_SELECTION') {
        // 2026-10-28 二轮隔离：按本轮项目数专家——第一轮抽过不能让第二轮免抽直接标完成
        const bp = await this.resolveRoundBidProject(projectId, targetRound, { id: true });
        if (bp) {
          const experts = await this.prisma.bidExpert.count({ where: { projectId: bp.id } });
          if (experts === 0) throw new BadRequestException('请先完成专家抽取，再标记完成');
        }
      }
    }

    const updatedStage = await this.prisma.projectManagementStage.update({
      where: { id: stage.id },
      data: {
        status: dto.status,
        note: dto.note?.trim() || null,
        completedAt:
          dto.status === PROJECT_STAGE_STATUS.COMPLETED ? new Date() : null,
        // 03 完成 = 走完「选正式文件 → 对照确认评分标准」向导，落确认时间留痕；
        // 回退为未完成（重开路径）则同步清空，重走向导时重新落。
        // 直接采购不走向导（2026-11-18 裁定，指针恒 null）：完成不落章（确认时刻与 completedAt
        // 同刻冗余，且步骤分析留痕会渲染「（原附件已删除）（确认于…）」伪造叙事——2026-11-19
        // 审查⑷）；重开仍清空（存量误落章可除）
        ...(stageKey === 'TENDER_DOCUMENT' && {
          officialTenderConfirmedAt:
            dto.status === PROJECT_STAGE_STATUS.COMPLETED && project.procurementMethod !== '直接采购'
              ? new Date()
              : null,
        }),
      },
    });

    if (dto.status === PROJECT_STAGE_STATUS.COMPLETED) {
      const savedStages = await this.prisma.projectManagementStage.findMany({
        where: { projectManagementItemId: projectId },
        orderBy: { stageOrder: 'asc' },
      });
      const projectStages = Array.isArray(savedStages) && savedStages.length > 0
        ? savedStages
        : PROJECT_WORKFLOW_STAGES.map((stage, index) => ({
            stageKey: stage.key,
            stageOrder: index + 1,
          }));
      const currentIndex = projectStages.findIndex((item) => item.stageKey === stageKey);
      let nextStage = currentIndex >= 0 ? projectStages[currentIndex + 1] ?? null : null;
      while (nextStage && LOCKED_STAGES.has(nextStage.stageKey as typeof PROJECT_WORKFLOW_STAGES[number]['key'])) {
        await this.prisma.projectManagementStage.updateMany({
          where: { projectManagementItemId: projectId, stageKey: nextStage.stageKey },
          data: { status: PROJECT_STAGE_STATUS.COMPLETED, completedAt: new Date() },
        });
        const nextIndex = projectStages.findIndex((item) => item.stageKey === nextStage!.stageKey);
        nextStage = nextIndex >= 0 ? projectStages[nextIndex + 1] ?? null : null;
      }

      if (nextStage && !isBackfill) {
        await this.prisma.projectManagementStage.updateMany({
          where: {
            projectManagementItemId: projectId,
            stageKey: nextStage.stageKey,
            status: PROJECT_STAGE_STATUS.NOT_STARTED,
          },
          data: { status: PROJECT_STAGE_STATUS.IN_PROGRESS },
        });
        await this.prisma.projectManagementItem.update({
          where: { id: projectId },
          data: { currentStage: nextStage.stageKey },
        });
      }

      await this.refreshProjectAnalysis(projectId);
    }

    return updatedStage;
  }

  /**
   * 评分标准配置闸（2026-09-24 方案 v2；2026-09-26 方案 E 修订）：完成 03 采购文件前的
   * 提前校验——仅约束【已关联该轮 BidProject】的项目：
   *  - 无 BP → 放行。原 v2 拦截经 UI 全链实测为死锁（采购公告只能走 04 向导生成、信息
   *    发布中心不提供手工创建，而 04 向导被本阶段挡住）；终极兜底=启动评标 G9 硬闸。
   *  - BP 存在 + 评标办法=none（不评分）→ 免校验。
   *  - BP 存在 + 办法 ≠ none → 复用 ScoreStandardValidator.assertScoreStandardComplete
   *    （与发布/启动评标 G9 同源，不另写谓词副本）。
   * 400 + SCORE_STANDARD_REQUIRED（与 updateStage 既有阶段闸惯例一致）；不可豁免。
   */
  private async assertScoreStandardConfigured(pmiId: string, round: number) {
    const bp = await this.prisma.bidProject.findFirst({
      where: { projectManagementItemId: pmiId, round },
      select: { id: true, evaluationMethod: true },
    });
    if (!bp) return; // 方案 E：未关联开评标项目 → 放行（启动评标 G9 硬闸兜底）
    // none-eval（spec 2026-10-19 §4.1）：改调共享谓词——与 :3007 G9 唯一口径来源，行为不变
    if (isNoneEvaluation(bp.evaluationMethod)) return;
    try {
      await this.scoreStandardValidator.assertScoreStandardComplete(bp.id);
    } catch (e) {
      // 仅包装 validator 的业务异常（HttpException：Σ≠100 / 空项等，文案透传）；
      // Prisma 连接/表缺失等基础设施故障原样上抛保持 500 语义，勿归因为「未配置」（I-2）。
      if (!(e instanceof HttpException)) throw e;
      const resp = e.getResponse();
      const detail =
        resp && typeof resp === 'object' && 'error' in (resp as Record<string, unknown>)
          ? String((resp as Record<string, unknown>).error)
          : (e as Error).message;
      throw new BadRequestException({
        error: `评分标准未配置完整：${detail}`,
        code: 'SCORE_STANDARD_REQUIRED',
      });
    }
  }

  /**
   * 正式盖章版冻结锁（2026-09-27 用户裁定：03 确认即冻结）：附件是「已完成 03 阶段」的
   * 正式盖章版指针目标时，禁止内容替换（saveAttachmentHtml 原地换 objectKey）与删除——
   * 保 04 公告引用与 03 确认时刻的内容一致（身份一致由指针天然保证，本闸补内容时点）。
   * 解锁路径 = 重开该步骤（updateStage 回退未完成即解除）。
   */
  private async assertAttachmentNotFrozen(attachment: {
    id: string;
    projectManagementStageId: string | null;
  }) {
    if (!attachment.projectManagementStageId) return;
    const stage = await this.prisma.projectManagementStage.findUnique({
      where: { id: attachment.projectManagementStageId },
      select: { stageKey: true, status: true, officialTenderAttachmentId: true },
    });
    if (
      stage?.stageKey === 'TENDER_DOCUMENT' &&
      stage.status === PROJECT_STAGE_STATUS.COMPLETED &&
      stage.officialTenderAttachmentId === attachment.id
    ) {
      throw new BadRequestException({
        error:
          '该文件是已确认的正式盖章版采购文件（03 步骤完成时冻结）——如需修改或删除，请先重开「采购文件」步骤。',
        code: 'OFFICIAL_TENDER_FROZEN',
      });
    }
  }

  /**
   * 正式盖章版采购文件强制闸（2026-09-26 用户裁定：必须强制、不可豁免——
   * waiveArchiveGate 仅覆盖归档材料缺口，本闸不受其影响）。
   * 指针经 FK(onDelete: SetNull) 保证非空即存在：附件被删/整体替换时自动回空、闸门重开。
   */
  private assertOfficialTenderSelected(stage: {
    officialTenderAttachmentId: string | null;
  }) {
    if (!stage.officialTenderAttachmentId) {
      throw new BadRequestException({
        error: '请先选择或上传正式盖章版采购文件，并对照正式文件确认评分标准后，再标记本阶段完成。',
        code: 'OFFICIAL_TENDER_REQUIRED',
      });
    }
  }

  /**
   * 标记正式盖章版采购文件（指针即真相，不限类型）：仅「采购文件」步骤、仅未完成态可改——
   * 已完成的阶段指针为归档留痕，更换须先重开步骤。完成向导 Step1 选定即调本方法落指针
   * （中途取消不丢，重进向导回显）。
   */
  async selectOfficialTender(
    pmiId: string,
    stageKey: string,
    dto: SelectOfficialTenderDto,
  ) {
    if (stageKey !== 'TENDER_DOCUMENT') {
      throw new BadRequestException('仅「采购文件」步骤支持标记正式盖章版采购文件。');
    }
    const project = await this.prisma.projectManagementItem.findUnique({
      where: { id: pmiId },
      select: { currentRound: true },
    });
    if (!project) throw new NotFoundException('未找到对应项目。');
    const round = dto.round ?? project.currentRound ?? 1;
    const stage = await this.prisma.projectManagementStage.findFirst({
      where: { projectManagementItemId: pmiId, stageKey, round },
    });
    if (!stage) throw new NotFoundException('未找到对应的项目阶段。');
    if (stage.status === PROJECT_STAGE_STATUS.COMPLETED) {
      throw new BadRequestException('该步骤已完成，正式盖章版文件已锁定；如需更换请先重开该步骤。');
    }
    const attachment = await this.prisma.attachment.findUnique({
      where: { id: dto.attachmentId },
      select: { id: true, fileName: true, projectManagementStageId: true },
    });
    if (!attachment || attachment.projectManagementStageId !== stage.id) {
      throw new BadRequestException('该文件不属于本步骤，请从「采购文件」步骤已上传的文件中选择。');
    }
    await this.prisma.projectManagementStage.update({
      where: { id: stage.id },
      data: { officialTenderAttachmentId: attachment.id },
    });
    return {
      stageId: stage.id,
      round,
      officialTenderAttachmentId: attachment.id,
      fileName: attachment.fileName,
    };
  }

  /**
   * 只读解析 PMI ↔ BidProject 关联（按轮）——项目管理抽屉级展示用。
   * 只查不建（创建仅经 ensureBidProject：开标确认面板 / 供应商邀请回执流）；
   * 抽屉级轮询若误用 ensure 会在公告发布前批量误建 SUBMIT 幽灵项目（方案 v2 P0-1）。
   */
  async listBidProjectRefs(pmiId: string) {
    const pmi = await this.prisma.projectManagementItem.findUnique({
      where: { id: pmiId },
      select: { projectCode: true },
    });
    const bps = await this.prisma.bidProject.findMany({
      where: { projectManagementItemId: pmiId },
      // 列集对齐前端 BidProjectRef 类型（ScoreStandardEditor/评标办法子块入参）
      select: {
        id: true,
        round: true,
        projectCode: true,
        name: true,
        stage: true,
        procurementMethod: true,
        // none-eval（spec 2026-09-24）：:3005 评分标准卡 ref 兜底路径（detail 拉取失败时）也须能判 none
        evaluationMethod: true,
        openTime: true,
        deadline: true,
        // 公告闸判定（2026-10-23 统一流）：该轮流标公告须晚于该轮 BidProject 创建
        createdAt: true,
        // 2026-10-28 二轮隔离：该轮 PMI 层开标/获取时间快照（历史轮基本信息展示源）
        roundOpeningTime: true,
        roundDocAcquireTime: true,
      },
      orderBy: { round: 'asc' },
    });
    // 流标公告闸：FAILED_BID_NOTICE 命中本项目编码空间（PMI 编码或该轮 BidProject 编码）且发布于该轮创建之后。
    // 只认「已发布过」状态（2026-10-23 终审）：PUBLISHED/ARCHIVED/OFFLINE（下架=曾发布的撤回）；
    // DRAFT 不算——信息发布中心存草稿即翻闸会让决策向导抢在公告真正发布前打开（流标公告先行口径）；
    // HIDDEN 不算——回收站隐藏任意状态可入（含 DRAFT 入桶），不能反推曾发布。
    const codes = [pmi?.projectCode, ...bps.map((b) => b.projectCode)].filter((c): c is string => !!c);
    const notices = codes.length
      ? await this.prisma.announcement.findMany({
          where: {
            type: 'FAILED_BID_NOTICE',
            status: { in: ['PUBLISHED', 'ARCHIVED', 'OFFLINE'] },
            relatedProjectCode: { in: codes },
          },
          select: { relatedProjectCode: true, publishDate: true },
        })
      : [];
    // 流标公告定时待发（2026-12-02 用户需求「无论是否到点都要有提示」）：流标先行路径
    // （开标确认面板「流标」→ 直接编写流标公告）在公告真正发布前 BidProject 仍处活动态，
    // 投标流程已流标提示条无判据——面板零反馈、用户被动。把该轮命中的待发定时草稿一并
    // 带回：isPendingScheduledDraft 与 scheduler 同款判定（DRAFT + scheduledPublishDate），
    // 定时被闸拦下的（scheduledPublishError）也在此列，前端据此亮「定时待处理」而非干等。
    const drafts = codes.length
      ? await this.prisma.announcement.findMany({
          where: { type: 'FAILED_BID_NOTICE', status: 'DRAFT', relatedProjectCode: { in: codes } },
          select: { id: true, title: true, relatedProjectCode: true, createdAt: true, metadata: true },
          orderBy: { createdAt: 'desc' },
        })
      : [];
    return bps.map((b) => {
      const published = notices.some((n) => {
        if (![pmi?.projectCode, b.projectCode].includes(n.relatedProjectCode)) return false;
        return !!n.publishDate && new Date(n.publishDate) >= b.createdAt;
      });
      // 与已发布闸同口径（编码命中 + 晚于该轮创建）；多条待发（互斥闸会拦下）取最新一条展示
      const pending = drafts.find((d) => {
        if (!isPendingScheduledDraft(d)) return false;
        if (![pmi?.projectCode, b.projectCode].includes(d.relatedProjectCode)) return false;
        return new Date(d.createdAt) >= b.createdAt;
      }) ?? null;
      const pendingMeta = (pending?.metadata as Record<string, any> | null | undefined) ?? null;
      return {
        ...b,
        failedBidNoticePublished: published,
        failedBidNoticeScheduled: pending
          ? {
              id: pending.id,
              title: pending.title,
              publishAt: parseScheduledPublishDate(pendingMeta?.scheduledPublishDate)?.toISOString() ?? null,
              errorMessage: pendingMeta?.scheduledPublishError?.message ?? null,
            }
          : null,
      };
    });
  }

  /**
   * 重新打开已完成的步骤：目标步骤 → 进行中；同轮后续步骤及后续轮次全部 → 待解锁；
   * 项目指针（currentStage/currentRound）回退到该步骤。
   * 附件（已上传文件）与分析缓存（按 stageKey 键控）一律不动——文件在，分析结论保留。
   */
  async reopenStage(projectId: string, stageKey: string, round?: number) {
    await this.assertPmiMutable(projectId);
    const stage = await this.prisma.projectManagementStage.findFirst({
      where: {
        projectManagementItemId: projectId,
        stageKey,
        ...(round != null ? { round } : {}),
      },
    });
    if (!stage) throw new NotFoundException('未找到对应的项目阶段。');
    // ★ 旧轮只读闸（2026-10-23 统一流）：再次采购后历史轮次仅供查看——重开旧轮步骤会
    // 把 currentStage/currentRound 指针回拨、并连带把后续轮次全部重置为待解锁（下方事务
    // 步骤 3/4），破坏轮次结构。前端 stageLocked 已挡（Task 6），此为服务端兜底
    //（开标锁只拦 OPENING+ 活动态，流标 ABORTED 轮穿闸，勿依赖其代管）。
    const currentRound = (await this.prisma.projectManagementItem.findUnique({
      where: { id: projectId },
      select: { currentRound: true },
    }))?.currentRound ?? 1;
    if (stage.round < currentRound) {
      throw new ConflictException({
        error: '该步骤属已完成的历史轮次，仅供查看',
        code: 'PAST_ROUND_READONLY',
      });
    }
    if (stage.status !== PROJECT_STAGE_STATUS.COMPLETED) {
      throw new BadRequestException('只有已完成的步骤才能重新设置为进行中。');
    }

    // ★ 开标锁定闸门（2026-09-24 用户拍板）：「按时开标」点击（BidProject→OPENING）后前置步骤
    // （开标评标之前）即冻结不可重开——开标时刻已法定公开，前置资料封存留痕。口径同前端
    // isLockedByBid（2026-08-17）：只锁 <BID_EVALUATION，定标/合同后置阶段不受锁（线下定标→扫描
    // 回填可达）；流标（ABORTED）不在锁定态，新轮不受旧轮影响。
    const bidEval = await this.prisma.projectManagementStage.findFirst({
      where: { projectManagementItemId: projectId, stageKey: 'BID_EVALUATION', round: stage.round },
      select: { stageOrder: true },
    });
    if (bidEval && stage.stageOrder < bidEval.stageOrder) {
      const bp = await this.prisma.bidProject.findFirst({
        where: { projectManagementItemId: projectId, round: stage.round },
        select: { stage: true },
        orderBy: { updatedAt: 'desc' },
      });
      if (bp && ['OPENING', 'EVALUATING', 'ARCHIVED'].includes(bp.stage)) {
        throw new ConflictException({
          error: '开标已确认，前置步骤已锁定不可重开；如确需变更请走流标/再次采购流程',
          code: 'BID_OPENING_LOCKED',
        });
      }
    }

    await this.prisma.$transaction(async (tx) => {
      // 1. 目标步骤 → 进行中（清除完成时间）
      await tx.projectManagementStage.update({
        where: { id: stage.id },
        data: { status: PROJECT_STAGE_STATUS.IN_PROGRESS, completedAt: null },
      });
      // 2. 同轮后续步骤 → 待解锁
      await tx.projectManagementStage.updateMany({
        where: {
          projectManagementItemId: projectId,
          round: stage.round,
          stageOrder: { gt: stage.stageOrder },
        },
        data: { status: PROJECT_STAGE_STATUS.NOT_STARTED, completedAt: null },
      });
      // 3. 后续轮次的全部步骤 → 待解锁（重开早轮步骤使再次采购轮失效）
      await tx.projectManagementStage.updateMany({
        where: {
          projectManagementItemId: projectId,
          round: { gt: stage.round },
        },
        data: { status: PROJECT_STAGE_STATUS.NOT_STARTED, completedAt: null },
      });
      // 4. 项目指针回退
      await tx.projectManagementItem.update({
        where: { id: projectId },
        data: {
          currentStage: stage.stageKey,
          ...(stage.round > 1 ? { currentRound: stage.round } : {}),
        },
      });
    });

    this.logger.log(`步骤重开：项目 ${projectId} 的 ${stageKey}(round=${stage.round}) → 进行中，后续步骤已重置为待解锁`);
    return { success: true };
  }

  /* ── 合同校验（2026-12-22 spec docs/superpowers/specs/2026-12-22-contract-verify-design.md）──────
   * 合同步骤「合同校验」：选合同正本 → 单次模型判定（是否签字盖章终版＋甲乙方全称＋合同编号/金额/
   * 支付及履约/签订时间）→ 与项目归属公司（甲方）、中标人（乙方）核对 → 结论落 SystemConfig（按轮键隔离）
   * → 经办人确认后才写基本信息四字段。结论四种状态：verified-pass / verified-fail（校验产出）、
   * confirmed（确认写入）、manual-passed（人工确认通过，理由留痕）；完成闸只认后两种。
   * 重新校验整体覆盖结论（confirmed 回 verified-*，须重新确认）。
   * 合同履约（2026-12-25 spec docs/superpowers/specs/2026-12-25-contract-performance-design.md）：校验顺带
   * 再调一次模型拆履约义务节点提案（splitPerformanceWithLlm），随结论落 `performanceNodes/performanceSplit`；
   * 拆分失败只降级（'failed'、不出「合同履约」按钮、无闸），三项判定照常。 */

  /** 读当前轮结论（弹窗回显/闸态显示）：没有、载荷损坏一律回 null */
  async getContractVerify(projectId: string): Promise<ContractVerifyRecord | null> {
    const project = await this.prisma.projectManagementItem.findUnique({
      where: { id: projectId },
      select: { currentRound: true },
    });
    if (!project) throw new NotFoundException('未找到对应项目。');
    return this.readContractVerifyRecord(projectId, project.currentRound ?? 1);
  }

  /** 发起校验：正本须属本项目当前轮「合同」步骤；读不出文本 500 语义、模型不可用 503（都不写结论） */
  async verifyContract(projectId: string, dto: ContractVerifyDto, user?: AuthenticatedUser): Promise<ContractVerifyRecord> {
    await this.assertPmiMutable(projectId);
    const project = await this.prisma.projectManagementItem.findUnique({
      where: { id: projectId },
      select: { currentRound: true, companyName: true, awardedSupplier: true },
    });
    if (!project) throw new NotFoundException('未找到对应项目。');
    const round = project.currentRound ?? 1;

    const attachment = await this.prisma.attachment.findUnique({
      where: { id: dto.masterAttachmentId },
      select: {
        id: true,
        fileName: true,
        objectKey: true,
        mimeType: true,
        projectManagementItemId: true,
        projectManagementStage: { select: { stageKey: true, round: true } },
      },
    });
    if (!attachment) {
      throw new NotFoundException({ error: '所选附件不存在，请刷新后重新选择。', code: 'ATTACHMENT_NOT_FOUND' });
    }
    if (attachment.projectManagementItemId !== projectId) {
      throw new BadRequestException({ error: '该附件不属于当前项目。', code: 'ATTACHMENT_NOT_IN_PROJECT' });
    }
    const stage = attachment.projectManagementStage;
    if (!stage || stage.stageKey !== 'CONTRACT' || (stage.round ?? 1) !== round) {
      throw new BadRequestException({
        error: '请选择本轮「合同」步骤里上传的合同正本（评审表、审批表以外的合同文件）。',
        code: 'ATTACHMENT_NOT_IN_CONTRACT_STAGE',
      });
    }

    const text = await this.extractContractMasterText(attachment.objectKey, attachment.mimeType, attachment.fileName);
    const result = await this.judgeContractWithLlm(text, attachment.fileName);
    const expected = { partyA: project.companyName?.trim() || null, partyB: project.awardedSupplier?.trim() || null };
    const checks = buildContractVerifyChecks(result, expected);
    // 红戳检测（2026-12-22 用户裁定：「签字盖章终版」须有盖章红戳支撑）——OCR 服务像素级
    // 统计红色印记（不依赖视觉模型，DeepSeek 文本栈兼容）：检出为通过的前置；非 PDF 或
    // 服务不可用时维持文本判断，但依据注明「未做红戳检测」。
    if ((attachment.mimeType ?? '').includes('pdf')) {
      try {
        const absPath = resolveLocalAttachmentPath(attachment.objectKey);
        const buf = absPath ? await fs.promises.readFile(absPath).catch(() => null) : null;
        const seal = buf ? await this.ocr.detectSeals(buf) : null;
        if (seal) {
          const hitPages = seal.pages.filter((pg) => pg.seal_scale).map((pg) => pg.page);
          checks.sealDetected = seal.detected;
          checks.sealEvidence = seal.detected
            ? `红戳检测：第 ${hitPages.join('、')} 页检出印章尺度红色印记（最大占比 ${(Math.max(...seal.pages.map((pg) => pg.red_ratio)) * 100).toFixed(2)}%）`
            : '红戳检测：全部页面未检出印章尺度红色印记';
          if (seal.detected !== true) checks.signedSealedOk = false;
          if (seal.detected !== true) {
            result.signedSealedEvidence = `${result.signedSealedEvidence ?? ''}；${checks.sealEvidence}`.replace(/^；/, '');
          }
        }
      } catch (e) {
        this.logger.warn(`[contract-verify] 红戳检测不可用，维持文本判断：${String(e)}`);
      }
    } else {
      checks.sealEvidence = '未做红戳检测（正本非 PDF）';
    }
    // 履约节点提案（2026-12-25）：以判定出的签订时间为相对期限的锚；内部兜底不抛，失败只是 'failed'
    const perf = await this.splitPerformanceWithLlm(text, result.contractSignDate ?? null, attachment.fileName);
    const record: ContractVerifyRecord = {
      status: allChecksPassed(checks) ? 'verified-pass' : 'verified-fail',
      round,
      result,
      checks,
      expected,
      masterAttachmentId: attachment.id,
      masterAttachmentName: attachment.fileName,
      verifiedAt: new Date().toISOString(),
      verifiedBy: user?.sub ?? null,
      verifiedByName: await this.operatorLabel(user?.sub),
      performanceNodes: perf.nodes,
      performanceSplit: perf.split,
    };
    await upsertContractVerifyRecord(this.prisma, contractVerifyKey(projectId, round), record);
    this.logger.log(
      `[contract-verify] 项目 ${projectId} 第 ${round} 轮 校验=${record.status} ` +
        `（签字盖章=${checks.signedSealedOk} 甲方=${checks.partyAOk} 乙方=${checks.partyBOk} 正本=${attachment.fileName}）` +
        ` 履约拆分=${record.performanceSplit}（${record.performanceNodes.length} 条）`,
    );
    return record;
  }

  /** 确认写入：前置本轮结论为 verified-pass；只写传了且非空的四字段（签订时间按北京零点落 DateTime 列）；
   *  结论置 confirmed＋审计，与字段写入同事务。审计 details.fields 与 confirmedFields 用可序列化形态（签订时间是 YYYY-MM-DD）。
   *  合同履约（2026-12-25 Task 5b）：同一事务顺带建／补合同台账（upsertContractFromVerify）——履约节点挂在 Contract 下，
   *  此前没有任何路径为项目管理项建合同（合同接口全套无前端消费方），「合同履约」走不到「确认生成」。
   *  人工确认通过（manualPass）不建：没有模型判定、没有正本，签的是哪份都说不清。 */
  async confirmContractVerify(
    projectId: string,
    dto: ContractVerifyConfirmDto,
    user?: AuthenticatedUser,
  ): Promise<ContractVerifyRecord> {
    await this.assertPmiMutable(projectId);
    const project = await this.prisma.projectManagementItem.findUnique({
      where: { id: projectId },
      select: {
        currentRound: true,
        projectCode: true,
        companyId: true,
        companyName: true,
        awardedSupplier: true,
      },
    });
    if (!project) throw new NotFoundException('未找到对应项目。');
    const round = project.currentRound ?? 1;
    const current = await this.readContractVerifyRecord(projectId, round);
    if (current?.status !== 'verified-pass') {
      throw new ConflictException({
        error: '合同校验尚未判定通过，不能确认写入；请先重新校验，或人工确认通过并写明理由。',
        code: 'CONTRACT_VERIFY_NOT_PASSED',
      });
    }
    const fields = normalizeConfirmFields(dto);
    const operator = await this.operatorLabel(user?.sub);
    const next: ContractVerifyRecord = {
      ...current,
      status: 'confirmed',
      confirmedAt: new Date().toISOString(),
      confirmedBy: user?.sub ?? null,
      confirmedByName: operator,
      confirmedFields: Object.keys(fields),
    };
    // 合同台账的输入都在事务外备齐（慢 I/O 不占事务）：中标人（基本信息优先，兜底判定原文里的乙方——没有乙方
    // 无从建合同，签署版也不登记）、当前轮投标项目（可空）、已有合同（决定要不要查重编号）、签署版（按键查重：
    // 同一份正本登记过就复用，换了正本才上传新件——prepareSignedContractAsset）
    const roundBidProject = await this.resolveRoundBidProject(projectId, round, { id: true });
    const supplierName = project.awardedSupplier?.trim() || current.result?.partyB?.trim() || null;
    const existingContract = await this.prisma.contract.findFirst({
      where: { projectManagementItemId: projectId, status: { not: 'terminated' } },
      orderBy: { createdAt: 'asc' },
      select: { id: true },
    });
    const signedAsset = supplierName
      ? await this.prepareSignedContractAsset(projectId, current.masterAttachmentId, user?.sub)
      : null;
    const plannedContractCode = existingContract || !supplierName
      ? null
      : await this.planContractCode(projectId, project.projectCode, round, fields.contractNumber);
    try {
      await this.prisma.$transaction(async (tx) => {
        if (Object.keys(fields).length > 0) {
          await tx.projectManagementItem.update({ where: { id: projectId }, data: confirmFieldsToPmiData(fields) });
        }
        const contract = await this.upsertContractFromVerify(
          tx, project, projectId, roundBidProject, fields, signedAsset, plannedContractCode, supplierName,
        );
        await upsertContractVerifyRecord(tx, contractVerifyKey(projectId, round), next);
        await tx.auditLog.create({
          data: {
            userId: user?.sub ?? null,
            action: 'CONTRACT_VERIFY_CONFIRM',
            resourceType: 'ProjectManagementItem',
            resourceId: projectId,
            details: {
              round,
              fields,
              masterAttachmentId: current.masterAttachmentId,
              verifiedBy: current.verifiedBy ?? null,
              operatorName: operator,
              contractId: contract?.id ?? null,
              contractCreated: contract?.created ?? null,
            },
          },
        });
      });
    } catch (e) {
      // 事务没成：本次上传的签署版对象可能没人引用了，顺手清掉——但对象键是确定的，并发确认（双击）时后到的那次
      // 事务失败，同键对象可能已被先到的那次提交认领（FileAsset 行正引用着），不能盲删（修复轮 2）
      if (signedAsset?.kind === 'upload') await this.discardUnclaimedSignedAsset(signedAsset.key);
      throw e;
    }
    const contractNote = existingContract
      ? `补合同 ${existingContract.id}`
      : supplierName ? `建合同（编号 ${plannedContractCode}）` : '未建合同（未登记中标人）';
    const signedNote = signedAsset?.kind === 'reuse' ? '复用既有登记' : signedAsset ? '已登记' : '未登记';
    this.logger.log(
      `[contract-verify] 项目 ${projectId} 第 ${round} 轮 确认写入：字段 ${Object.keys(fields).join('、') || '无'}；`
        + `${contractNote}；签署版${signedNote}`,
    );
    return next;
  }

  /**
   * 签署版合同文件登记（合同履约 2026-12-25；修复轮 1 改为按键幂等）：正本是项目管理双轨存储的 Attachment，合同台账的
   * signedAssetId 要的是 FileAsset。对象键按「项目＋正本附件」确定 `contract-signed/<项目>-<正本>.<ext>`——同一份正本
   * 重新校验再确认，该键已有文件记录，直接复用（不上传不新建，签署版不会被反复登记）；换了正本（修正后的扫描件）
   * 重新校验确认，登记新件、合同改指新件，旧件的文件记录与对象都留着（留档）。字节经 readAttachmentBuffer 双轨读出
   * （本地→对象存储副本），文件记录留到事务里建（与确认写入同成同败）。正本记录不存在／不属本项目、文件缺失、上传失败
   * 一律只告警、回 null：签署版登记是顺带动作，不能让「确认写入」因文件服务抖动做不了（没有签署版的合同在
   * 「合同履约」里有「尚未登记签署」提示态）。
   */
  private async prepareSignedContractAsset(
    projectId: string,
    masterAttachmentId: string | null,
    uploaderId: string | null | undefined,
  ): Promise<SignedContractAsset | null> {
    if (!masterAttachmentId) return null;
    try {
      const attachment = await this.prisma.attachment.findUnique({
        where: { id: masterAttachmentId },
        select: { fileName: true, objectKey: true, mimeType: true, projectManagementItemId: true },
      });
      // 校验时已核过正本属本项目本轮合同步骤；这里只防记录被删／被改挂到别的项目后还拿来登记
      if (!attachment || attachment.projectManagementItemId !== projectId) {
        this.logger.warn(`[contract-verify] 项目 ${projectId} 的合同正本 ${masterAttachmentId} 不存在或不属本项目，签署版文件未登记`);
        return null;
      }
      const mimeType = attachment.mimeType?.trim() || 'application/octet-stream';
      const key = `contract-signed/${projectId}-${masterAttachmentId}${this.signedAssetExtension(attachment.fileName, mimeType)}`;
      const registered = await this.prisma.fileAsset.findUnique({ where: { key }, select: { id: true } });
      if (registered) return { kind: 'reuse', key, assetId: registered.id };
      const buffer = await readAttachmentBuffer(attachment.objectKey);
      if (!buffer || buffer.length === 0) {
        this.logger.warn(`[contract-verify] 项目 ${projectId} 的合同正本 ${masterAttachmentId} 文件缺失（本地与对象存储均未找到），签署版文件未登记`);
        return null;
      }
      await this.storage.upload(key, buffer, mimeType);
      // 指纹在事务外算好（大文件哈希不占着数据库连接）
      const sha256 = createHash('sha256').update(buffer).digest('hex');
      return { kind: 'upload', key, buffer, sha256, mimeType, originalName: attachment.fileName, uploaderId: uploaderId ?? null };
    } catch (e) {
      this.logger.warn(
        `[contract-verify] 项目 ${projectId} 签署版合同文件登记失败（不阻塞确认写入）：${e instanceof Error ? e.message : String(e)}`,
      );
      return null;
    }
  }

  /**
   * 确认写入事务失败后清掉本次上传的签署版对象（修复轮 2）：对象键按「项目＋正本」确定，并发确认时后到的事务
   * 失败，同键对象可能已被先到的那次提交认领——所以删前先按键查文件记录：有记录（被某次提交认领）就不删；
   * 没有记录才是「本次上传、本次失败」，删掉安全。查不出错时同样不删（宁留一个孤儿对象，不冒删在用件的风险）。
   * 任何一步出错只告警，不盖掉事务原来的错误。
   */
  private async discardUnclaimedSignedAsset(key: string): Promise<void> {
    try {
      const claimed = await this.prisma.fileAsset.findUnique({ where: { key }, select: { id: true } });
      if (claimed) {
        this.logger.warn(`[contract-verify] 事务失败但签署版对象 ${key} 已有文件记录（并发确认由先到的一次认领），保留不删`);
        return;
      }
      await this.storage.delete(key);
    } catch (e) {
      this.logger.warn(`[contract-verify] 签署版对象 ${key} 清理未执行（对象保留）：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** 签署版对象键的扩展名：取正本文件名的扩展名（小写字母数字、至多 8 位），没有就按类型给常见四类，再没有给 bin */
  private signedAssetExtension(fileName: string, mimeType: string): string {
    const fromName = extname(fileName ?? '').slice(1).toLowerCase();
    if (/^[a-z0-9]{1,8}$/.test(fromName)) return `.${fromName}`;
    const byMime: Record<string, string> = {
      'application/pdf': '.pdf',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
      'application/msword': '.doc',
      'image/jpeg': '.jpg',
      'image/png': '.png',
    };
    return byMime[mimeType] ?? '.bin';
  }

  /**
   * 新建合同的编号（合同履约 2026-12-25）：确认写入的合同编号优先；没填按项目编号生成 `HT-<项目编号>`
   * （再次采购轮加 -R<轮次>）。编号是全表唯一的，已被别的合同占用（框架协议二阶段多个项目共用一个合同编号、
   * 或本项目旧轮已终止的合同）就退到生成号、再占用退到带随机后缀的生成号，并告警——真实编号仍在项目管理基本信息上。
   */
  private async planContractCode(
    projectId: string,
    projectCode: string | null,
    round: number,
    contractNumber: string | undefined,
  ): Promise<string> {
    const generated = `HT-${projectCode || `PM-${projectId}`}${round > 1 ? `-R${round}` : ''}`;
    const candidates = contractNumber && contractNumber !== generated ? [contractNumber, generated] : [generated];
    for (const code of candidates) {
      const taken = await this.prisma.contract.findUnique({ where: { contractCode: code }, select: { id: true } });
      if (!taken) return code;
      this.logger.warn(`[contract-verify] 项目 ${projectId} 合同编号 ${code} 已被合同 ${taken.id} 占用，改用其他编号`);
    }
    return `${generated}-${randomUUID().slice(0, 8)}`;
  }

  /**
   * 建／补合同台账（合同履约 2026-12-25）：按项目管理项找未终止的合同——没有就建一份，有就只补缺：空值才填，
   * 已有值不覆盖（编号、供应商名、金额、签订时间、公司快照、投标项目关联都是写时事实，人工维护过的不能被一次
   * 校验冲掉）。状态只往前推：草拟／内审／待签署 → 已签署（正本已判定签字盖章终版），已签署及之后的不动。
   * 签署版按正本走（修复轮 1）：同一份正本登记过就复用其记录（合同已指着它 → 不动），换了正本就登记新件、
   * 合同改指新件，旧件文件记录与对象都留着（留档）。供应商关联按当前轮投标项目里中标人名称精确匹配供应商库，
   * 匹配不到用 `unlinked-<项目>` 占位（与 contract.service.create 的 offline- 占位同义：没有库内供应商主体）。
   * 没有中标人（supplierName 空）就不建——verified-pass 的乙方核对要求基本登记了中标人，这里只是兜底；已有合同照常补缺。
   */
  private async upsertContractFromVerify(
    tx: Prisma.TransactionClient,
    project: { projectCode: string | null; companyId: string | null; companyName: string | null },
    projectId: string,
    roundBidProject: { id: string } | null,
    fields: ConfirmFields,
    signedAsset: SignedContractAsset | null,
    plannedContractCode: string | null,
    supplierName: string | null,
  ): Promise<{ id: string; created: boolean } | null> {
    const existing = await tx.contract.findFirst({
      where: { projectManagementItemId: projectId, status: { not: 'terminated' } },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true, status: true, supplierName: true, amount: true, signedAt: true,
        signedAssetId: true, companyId: true, companyName: true, projectId: true,
      },
    });
    const awardedSupplier = supplierName?.trim() || null;
    const signedAt = fields.contractSignDate ? contractSignDateToDate(fields.contractSignDate) : null;
    // 同一份正本登记过 → 复用其记录 id；换了正本 → 新件记录与合同同一事务建
    const signedAssetId = signedAsset?.kind === 'reuse'
      ? signedAsset.assetId
      : signedAsset?.kind === 'upload'
        ? (await tx.fileAsset.create({ data: this.signedAssetFileData(signedAsset) })).id
        : null;

    if (existing) {
      const data = {
        ...(['drafting', 'internal_review', 'approved_for_signing'].includes(existing.status) && { status: 'signed' }),
        ...(existing.signedAt == null && signedAt && { signedAt }),
        ...(existing.amount == null && fields.contractAmount != null && { amount: fields.contractAmount }),
        ...(!existing.supplierName?.trim() && awardedSupplier && { supplierName: awardedSupplier }),
        ...(existing.projectId == null && roundBidProject && { projectId: roundBidProject.id }),
        ...(existing.companyId == null && project.companyId && { companyId: project.companyId }),
        ...(existing.companyName == null && project.companyName && { companyName: project.companyName }),
        // 已指着这份正本的登记 → 不动；指向别的（旧正本）→ 改指这次的
        ...(signedAssetId && existing.signedAssetId !== signedAssetId && { signedAssetId }),
      };
      if (Object.keys(data).length > 0) {
        await tx.contract.update({ where: { id: existing.id }, data });
      }
      return { id: existing.id, created: false };
    }

    if (!awardedSupplier) {
      this.logger.warn(`[contract-verify] 项目 ${projectId} 未登记中标人，未建合同台账`);
      return null;
    }
    let supplierId: string | null = null;
    if (roundBidProject) {
      const linked = await tx.bidSupplier.findFirst({
        where: { projectId: roundBidProject.id, supplier: { name: awardedSupplier } },
        select: { supplierId: true },
      });
      supplierId = linked?.supplierId ?? null;
    }
    const created = await tx.contract.create({
      data: {
        contractCode: plannedContractCode ?? `HT-${project.projectCode || `PM-${projectId}`}`,
        projectId: roundBidProject?.id ?? null,
        projectCode: project.projectCode || `PM-${projectId}`,
        projectManagementItemId: projectId,
        supplierId: supplierId ?? `unlinked-${projectId}`,
        supplierName: awardedSupplier,
        contractType: 'standard',
        status: 'signed',
        signedAt,
        amount: fields.contractAmount ?? null,
        companyId: project.companyId ?? null,
        companyName: project.companyName ?? null,
        signedAssetId,
      },
      select: { id: true },
    });
    return { id: created.id, created: true };
  }

  /** 新登记的签署版合同的文件记录（类目 contract_document，与合同接口的草稿／签署件同一类目；上传者＝确认写入的操作人；指纹已在事务外算好） */
  private signedAssetFileData(asset: Extract<SignedContractAsset, { kind: 'upload' }>) {
    return {
      key: asset.key,
      originalName: asset.originalName,
      mimeType: asset.mimeType,
      size: asset.buffer.length,
      sha256: asset.sha256,
      category: 'contract_document',
      uploaderId: asset.uploaderId,
    };
  }

  /** 人工确认通过：模型误判的兜底——理由必填（trim 后非空、≤200 字），结论置 manual-passed＋审计 */
  async manualPassContractVerify(
    projectId: string,
    dto: ContractVerifyManualPassDto,
    user?: AuthenticatedUser,
  ): Promise<ContractVerifyRecord> {
    const reason = dto.reason?.trim() ?? '';
    if (!reason) {
      throw new BadRequestException({ error: '请填写人工确认通过的理由。', code: 'CONTRACT_VERIFY_REASON_REQUIRED' });
    }
    if (reason.length > 200) {
      throw new BadRequestException({ error: '理由不超过 200 字。', code: 'CONTRACT_VERIFY_REASON_TOO_LONG' });
    }
    await this.assertPmiMutable(projectId);
    const project = await this.prisma.projectManagementItem.findUnique({
      where: { id: projectId },
      select: { currentRound: true },
    });
    if (!project) throw new NotFoundException('未找到对应项目。');
    const round = project.currentRound ?? 1;
    const current = await this.readContractVerifyRecord(projectId, round);
    const operator = await this.operatorLabel(user?.sub);
    const next: ContractVerifyRecord = {
      ...(current ?? {
        round,
        result: null,
        checks: null,
        expected: { partyA: null, partyB: null },
        masterAttachmentId: null,
        masterAttachmentName: null,
        verifiedAt: null,
        verifiedBy: null,
        verifiedByName: null,
        // 从未经模型校验：没有提案（不出「合同履约」按钮、无闸）；已有结论的沿用其拆分结果
        performanceNodes: [],
        performanceSplit: 'none',
      }),
      status: 'manual-passed',
      round,
      manualPassReason: reason,
      manualPassedAt: new Date().toISOString(),
      manualPassedBy: user?.sub ?? null,
      manualPassedByName: operator,
    };
    await this.prisma.$transaction(async (tx) => {
      await upsertContractVerifyRecord(tx, contractVerifyKey(projectId, round), next);
      await tx.auditLog.create({
        data: {
          userId: user?.sub ?? null,
          action: 'CONTRACT_VERIFY_MANUAL_PASS',
          resourceType: 'ProjectManagementItem',
          resourceId: projectId,
          details: {
            round,
            reason,
            previousStatus: current?.status ?? null,
            previousChecks: current?.checks ? { ...current.checks } : null,
            operatorName: operator,
          },
        },
      });
    });
    this.logger.warn(`[contract-verify] 项目 ${projectId} 第 ${round} 轮 人工确认通过（操作人 ${operator ?? user?.sub ?? '未知'}）：${reason}`);
    return next;
  }

  /** 完成闸（spec §2.2）：当前轮结论须为 confirmed / manual-passed；没有结论、校验未过、尚未确认一律 409 */
  private async assertContractVerified(projectId: string, round: number): Promise<void> {
    const verdict = await this.readContractVerifyRecord(projectId, round);
    if (verdict && CONTRACT_VERIFY_PASSED_STATUS.includes(verdict.status)) return;
    throw new ConflictException({
      error: verdict?.status === 'verified-fail'
        ? '合同校验未通过（签字盖章终版或双方单位核对有不符项）：请先在「合同校验」重新校验，或人工确认通过并写明理由，再标记合同阶段完成。'
        : '请先完成「合同校验」（判定签字盖章终版并核对双方单位后确认写入，或人工确认通过），再标记合同阶段完成。',
      code: 'CONTRACT_VERIFY_REQUIRED',
    });
  }

  /**
   * 履约完成闸（2026-12-25 spec §完成闸）：项目关联合同（未终止）已生成的履约节点里还有待办 → 409。
   * 有节点才卡——没有关联合同、或合同没生成过节点，一律放行；已完成 / 异常节点不计（异常视同已处置），
   * 查询只认 pending。豁免（waiveArchiveGate 同款）：放行并打一行带理由的告警，理由经阶段备注留痕；
   * 与归档闸同一把尺——豁免的是「还有节点没确认」，所以理由只在真有待办节点时才要求，不填 400。
   * 数据库出错原样上抛：读不到节点不能当「没有」放行。
   */
  private async assertContractPerformanceDone(projectId: string, waived: boolean, waiveNote?: string): Promise<void> {
    const contracts = await this.prisma.contract.findMany({
      where: { projectManagementItemId: projectId, status: { not: 'terminated' } },
      select: { id: true },
    });
    if (contracts.length === 0) return;
    const rows = await this.prisma.contractFulfillment.findMany({
      where: { contractId: { in: contracts.map((c) => c.id) }, status: 'pending' },
      select: { dueDate: true },
    });
    if (rows.length === 0) return;
    const note = waiveNote?.trim();
    if (waived) {
      if (!note) {
        throw new BadRequestException({ error: WAIVE_NOTE_REQUIRED_MESSAGE, code: 'WAIVE_NOTE_REQUIRED' });
      }
      this.logger.warn(
        `[contract-performance] 项目 ${projectId} 履约豁免：合同步骤完成闸放行，剩余 ${rows.length} 条未确认；理由：${note}`,
      );
      return;
    }
    // 最近到期：待办节点里非空到期日的最小值，按本地时区出年月日；都没有到期日就不出括号段
    const dueTimes = rows.flatMap((r) => (r.dueDate ? [r.dueDate.getTime()] : []));
    const nearest = dueTimes.length > 0 ? formatLocalDate(new Date(Math.min(...dueTimes))) : null;
    throw new ConflictException({
      error:
        `合同履约尚未完成：还有 ${rows.length} 个节点未确认${nearest ? `（最近到期 ${nearest}）` : ''}。`
        + '请到「合同履约」逐条确认已完成；节点拆分有误可在该弹窗删除后完成，或勾选豁免并填写理由。',
      code: 'CONTRACT_PERFORMANCE_PENDING',
    });
  }

  /** 读某轮结论：数据库出错原样上抛（结论是完成闸的依据，读不到不能当「没有」放行或误拦） */
  private async readContractVerifyRecord(projectId: string, round: number): Promise<ContractVerifyRecord | null> {
    const key = contractVerifyKey(projectId, round);
    const row = await this.prisma.systemConfig.findUnique({ where: { key } });
    const record = parseContractVerifyRecord(row?.value);
    if (row && !record) this.logger.warn(`[contract-verify] 结论载荷损坏，按无结论处理 ${key}`);
    return record;
  }

  /**
   * 合同正本取文：双轨读（本地→对象存储副本）→ 既有解析链（文本层→识别兜底，与上传提取同一条）。
   * 读不出文本按 500 语义报「文件解析失败」（spec §5）。截长放宽到 60000：落款签章在文末，
   * 送模型时取「首部＋尾部」（judgeContractWithLlm），首部有当事人与编号金额、尾部有签章。
   */
  private async extractContractMasterText(objectKey: string, mimeType: string, fileName: string): Promise<string> {
    const localPath = await this.ensureAttachmentLocal(objectKey);
    if (!localPath) {
      throw new NotFoundException({
        error: '附件文件缺失（本地与对象存储均未找到），请重新上传合同正本。',
        code: 'ATTACHMENT_FILE_MISSING',
      });
    }
    const text = stripMojibake(await this.extractFileText(localPath, mimeType ?? '', fileName, 60_000));
    if (text.trim().length < 50) {
      throw new InternalServerErrorException({ error: '文件解析失败，请确认上传的是合同文件', code: 'CONTRACT_TEXT_UNREADABLE' });
    }
    return text;
  }

  /** 单次模型判定（temperature 0.1，60 秒、重试 1 次）；不可用/超时/输出不是对象 → 503 可重试，不写结论 */
  private async judgeContractWithLlm(text: string, fileName: string): Promise<ContractVerifyLlmResult> {
    const head = text.slice(0, 7_000);
    const tail = text.length > 12_000 ? text.slice(-5_000) : '';
    const body = tail ? `${head}\n……（中间内容省略，全文共 ${text.length} 字）……\n${tail}` : head;
    const userPrompt = [
      '下面是一份采购合同文件的文本（扫描件经文字识别，可能有错字）。请完成两件事：',
      '一、判定这份文件是否为「签字盖章的最终合同版」：依据是文中对签字、盖章、骑缝章、合同专用章等签章迹象的文字描述或识别出的印章、签名痕迹，以及文末落款处是否列出甲乙双方单位名称与签署日期。尚未签署的合同草稿、合同评审表、合同审批表、中标通知书都不算签字盖章终版。',
      '二、提取：',
      '- partyA：甲方（采购人／发包方／需方）单位全称，取首部当事人栏或落款处的完整名称；',
      '- partyB：乙方（供应商／中标人／承包方／供方）单位全称；',
      '- contractNumber：合同正式编号（形如 E202604062），不要取审批单号、登记号、订单号；',
      '- contractAmount：合同金额，数字（元）；多处金额不一致时取合同总价或「合同金额」栏；',
      '- paymentPerformance：支付及履约条款要点，3-6 条，每条一句话，用换行分隔；',
      '- contractSignDate：合同签订时间，取落款处的签署日期（甲乙双方日期不同取较晚的一天），归一为 YYYY-MM-DD（如 2026-04-02）；',
      '  扫描件识别出的错字按上下文纠正（如「2o26年4月2日」→ 2026-04-02），纠正不了的填 null，不要原样输出无法归一的串；',
      '文本中没有依据的项目填 null，不得编造。',
      '',
      '输出 json：',
      '{"signedSealed": true或false, "signedSealedEvidence": "判定签字盖章所依据的原文片段或签章迹象描述（一两句）", "partyA": "甲方全称或null", "partyB": "乙方全称或null", "contractNumber": "编号或null", "contractAmount": 金额数字或null, "paymentPerformance": "要点或null", "contractSignDate": "YYYY-MM-DD或null"}',
      '',
      '=== 文件内容 ===',
      body,
    ].join('\n');
    let raw: unknown;
    try {
      raw = await this.llm.chatJson<unknown>(
        CONTRACT_LLM_SYSTEM,
        userPrompt,
        0.1,
        undefined,
        undefined,
        { timeoutMs: 60_000, retries: 1 },
      );
    } catch (e) {
      this.logger.warn(`[contract-verify] 模型判定失败（可重试）${fileName}: ${(e as Error).message}`);
      throw new ServiceUnavailableException({
        error: 'AI 服务暂时不可用，合同校验未完成，请稍后重试。',
        code: 'CONTRACT_VERIFY_LLM_UNAVAILABLE',
      });
    }
    const result = coerceContractVerifyLlmResult(raw);
    if (!result) {
      this.logger.warn(`[contract-verify] 模型输出不是对象 ${fileName}: ${JSON.stringify(raw)?.slice(0, 200)}`);
      throw new ServiceUnavailableException({
        error: 'AI 服务返回的判定结果无法识别，请稍后重试。',
        code: 'CONTRACT_VERIFY_LLM_INVALID_OUTPUT',
      });
    }
    return result;
  }

  /**
   * 履约节点拆分提案（2026-12-25 spec docs/superpowers/specs/2026-12-25-contract-performance-design.md）：
   * 校验判定的顺带产物——独立一次调用、送正文前 30000 字（判定只送首尾 7k+5k，履约条款在正文中部会漏），
   * 以判定出的签订时间为相对期限的锚。**失败降级不拖垮校验**：模型不可用/超时/输出不是对象/没按格式回
   * 一律回 `{nodes:[], split:'failed'}` 并告警，绝不抛——三项判定照常落结论，只是不出「合同履约」按钮、无完成闸。
   */
  private async splitPerformanceWithLlm(
    text: string,
    signDate: string | null,
    fileName: string,
  ): Promise<ContractPerformanceSplitResult> {
    const body = text.slice(0, 30_000);
    const userPrompt = [
      '下面是一份采购合同文件的文本（扫描件经文字识别，可能有错字）。请从合同文本中逐条拆分履约义务节点：交付（时间/地点/数量）、付款节点（预付款、到货款、验收款、质保金及其比例与期限）、验收、培训、质保（保修）期、保险，以及其它需要一方在合同履行期内完成的义务，每条一个节点。',
      '每条给：',
      '- type：delivery（交付）/ payment（付款）/ acceptance（验收）/ milestone（其它履约节点，如培训、质保、保险）；',
      '- title：节点内容，以合同原文为基底，只许断句与精简，禁止概括改写、禁止补造，不超过 120 字；',
      '- dueInDays：以合同签订时间为锚的相对期限，换算为「合同签订后 N 天」（如「合同签订后30日内交付」→ 30）；不是以签订时间为锚（如「验收合格后12个月」「到货后」）或没有期限的填 null；',
      '- dueDate：合同写明的绝对日期，归一为 YYYY-MM-DD；没有填 null；',
      '- anchorKnown：相对期限以合同签订时间为锚、可以换算的填 true；锚不明的填 false；没有期限的节点填 true；',
      '- evidence：所依据的原文片段（不超过 80 字）。',
      '只依据原文，文本中没有依据的不要编造；合同没有履约内容时 nodes 回空数组。',
      '',
      '输出 json：',
      '{"nodes": [{"type": "delivery", "title": "……", "dueInDays": 30, "dueDate": null, "anchorKnown": true, "evidence": "……"}]}',
      '',
      '=== 文件内容 ===',
      body,
    ].join('\n');
    try {
      // 整份文档送模型的统一预算闸（30k 字 ≈ 2 万 token，离上限很远；越界也只按拆分失败降级）
      assertInputWithinBudget(estimateInputTokens(userPrompt));
      const raw = await this.llm.chatJson<unknown>(
        CONTRACT_LLM_SYSTEM,
        userPrompt,
        0.1,
        undefined,
        undefined,
        { timeoutMs: 60_000, retries: 1 },
      );
      // 按提示词回 {"nodes":[…]}；裸数组也认。没按格式回（不是对象、没有 nodes 数组）= 拆分失败，不是「无履约内容」
      const list = Array.isArray(raw) ? raw : (raw as { nodes?: unknown } | null)?.nodes;
      if (!Array.isArray(list)) {
        this.logger.warn(`[contract-verify] 履约拆分输出未按格式返回 ${fileName}: ${JSON.stringify(raw)?.slice(0, 200)}`);
        return { nodes: [], split: 'failed' };
      }
      return coercePerformanceNodes(list, signDate);
    } catch (e) {
      this.logger.warn(`[contract-verify] 履约拆分失败（不影响校验结论）${fileName}: ${(e as Error).message}`);
      return { nodes: [], split: 'failed' };
    }
  }

  /** 操作人显示名（留痕口径：显示名优先，回退账号名）；没有登录人或查不到回 null */
  private async operatorLabel(userId: string | undefined): Promise<string | null> {
    if (!userId) return null;
    const u = await this.prisma.user.findUnique({ where: { id: userId }, select: { displayName: true, username: true } });
    return u ? (u.displayName?.trim() || u.username) : null;
  }

  async completeProject(projectId: string, dto: CompleteProjectDto, userId?: string) {
    if (!dto.confirmedCompleted) {
      throw new BadRequestException('请先确认项目已完成。');
    }

    // 历史数据导入（2026-11-30）：导入项目无公告发布/邀请节点可推导采购日期，向导按
    // 成交/合同日期直传；格式在此前置校验。仅对 importedAt 标记项目生效（下方取值处闸）。
    if (dto.procurementDate !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(dto.procurementDate)) {
      throw new BadRequestException('采购日期应为 YYYY-MM-DD 格式。');
    }

    const project = await this.prisma.projectManagementItem.findUnique({
      where: { id: projectId },
    });

    if (!project) {
      throw new NotFoundException('未找到对应项目。');
    }

    // 状态机闸门：仅进行中项目可归档；已终止/回收站项目不可归档——
    // 否则终止项目（若恰在合同阶段）可被再次归档，台账出现同名 CANCELLED + AWARDED 双记录。
    if (project.status !== PROJECT_MANAGEMENT_STATUS.ACTIVE) {
      throw new BadRequestException('仅进行中的项目可以归档。');
    }

    // 闸门（2026-10-19，TP-2026101901 实例）：关联招标项目仍处活动阶段（含已发布未截标）时禁归档
    // PMI——否则 PMI 已 ARCHIVED 而投标侧永卡活动态（专家「已完结待归档」/供应商流程条僵尸滞留，
    // 单向棘轮无回退）；收口须走「开标确认」完整归档（签字闭环+评标回流闸门），流标先走流标端点
    // 留痕（ABORTED 终态不阻塞）。同源闸=公告删除 BID_IN_PROGRESS；终止路径=显式联动流标。
    const activeBidProjects = await this.prisma.bidProject.findMany({
      where: {
        projectManagementItemId: projectId,
        stage: { in: ['DOWNLOAD', 'SUBMIT', 'OPENING', 'EVALUATING'] },
      },
      select: { name: true, stage: true },
    });
    if (activeBidProjects.length > 0) {
      const names = activeBidProjects
        .map((bp) => `「${bp.name}」(${STAGE_LABEL[bp.stage] ?? bp.stage})`)
        .join('、');
      throw new ConflictException({
        error: `关联投标项目仍在开评标流程中：${names}。请先在「开标确认」面板完成完整归档，或流标后再归档本项目`,
        code: 'BID_IN_PROGRESS',
      });
    }

    // allowIncomplete 绑定 importedAt（2026-12-11 用户裁定，审计 N7）：跳过阶段完成校验的
    // 口子只留给历史数据导入的项目——在办项目未走完合同阶段（或未办理终止）不允许带过归档。
    if (dto.allowIncomplete && !project.importedAt) {
      throw new BadRequestException({
        error: '未完结即归档仅用于历史数据导入的项目；在办项目请先完成合同阶段或办理终止。',
        code: 'ALLOW_INCOMPLETE_IMPORT_ONLY',
      });
    }

    // allowIncomplete：跳过"最后阶段完成"校验（仅历史导入项目放行，闸在上面 importedAt 处）
    if (!dto.allowIncomplete && project.currentStage !== 'CONTRACT' && project.currentStage !== 'DIRECT_PURCHASE_FILING') {
      throw new BadRequestException('只有合同（直接采购含备案表）阶段完成后才允许归档。');
    }

    const stages = await this.prisma.projectManagementStage.findMany({
      where: { projectManagementItemId: projectId },
      include: { attachments: true },
      orderBy: { stageOrder: 'asc' },
    });

    // 归档闸门按「最后一个阶段完成」判定（2026-09-28）：直接采购在合同后新增 09 备案表，
    // 末阶段随之变为 DIRECT_PURCHASE_FILING；其余方式末阶段仍是 CONTRACT，口径不变。
    const lastStage = stages[stages.length - 1];
    if (
      !dto.allowIncomplete &&
      (!lastStage || lastStage.status !== PROJECT_STAGE_STATUS.COMPLETED)
    ) {
      throw new BadRequestException(`「${lastStage?.stageName ?? '最后'}」阶段尚未完成，不能归档。`);
    }

    const archivedAt = new Date();

    const result = await this.prisma.$transaction(async (tx) => {
      // P2-5（2026-11-20 全链路审查）：BID_IN_PROGRESS 闸事务内复查——原事务前
      // check-then-act，并发 archiveAll/abortBidProject 在检查与提交间推进阶段时，
      // 闸判定与落库状态脱节（PMI 已归档而投标侧中途进入活动态的窗口）。事务内重查收窄窗口；
      // 单向棘轮保证终局不回退，重查读到终局即安全。
      const activeCountInTx = await tx.bidProject.count({
        where: {
          projectManagementItemId: projectId,
          stage: { in: ['DOWNLOAD', 'SUBMIT', 'OPENING', 'EVALUATING'] },
        },
      });
      if (activeCountInTx > 0) {
        throw new ConflictException({
          error: '关联投标项目仍在开评标流程中（并发状态变更），请刷新后重试',
          code: 'BID_IN_PROGRESS',
        });
      }
      const deptFound = await tx.department.findFirst({ where: { name: project.requesterDepartment }, select: { id: true } });
      const department = deptFound
        ? deptFound
        : await tx.department.create({ data: { name: project.requesterDepartment } });

      const createdProject = await tx.project.create({
        data: {
          // 项目编号承继 PMI 三段式编号（SWHI-TP-YYYYMMDD##），而非 PM-<cuid> 内码
          // （此前误写 cuid → 台账/数据库展示的「项目编号」是内部 id，非业务编号）。
          projectCode: project.projectCode ?? `PM-${project.id}`,
          name: project.title,
          businessCategory: project.procurementCategory,
          description: project.projectReason,
          requestingDepartmentId: department.id,
        },
      });

      /* 采购日期（2026-11-04 审查 B-5）：此前 PMI 归档轮次恒无 procurementDate——
       * 台账默认排序 NULLS FIRST 置顶 + 带日期区间的驾驶舱/移动端统计整体漏掉这些轮次。
       * 时间轴口径：公告发布节点优先、回退供应商邀请节点（同 procurementDateOfPmi）。
       * 历史导入项目（importedAt 标记）优先采用向导直传的成交/合同日期。 */
      const pmProcurementDate = project.importedAt && dto.procurementDate
        ? dto.procurementDate
        : await this.pmProcurementDateOf(projectId);
      const procurementRound = await tx.procurementRound.create({
        data: {
          projectId: createdProject.id,
          roundNo: 1,
          procurementMethod: project.procurementMethod,
          procurementDate: pmProcurementDate ? new Date(`${pmProcurementDate}T00:00:00`) : null,
          departmentId: department.id,
          budgetAmount: project.budgetAmount,
          controlAmount: project.budgetAmount,
          awardAmount: project.contractAmount,
          resultStatus: ResultStatus.AWARDED,
          resultText: '项目已完成并归档',
          sourceType: SourceType.PROJECT_MANAGEMENT,
          createdById: userId,
          // 公司归属承继 PMI 快照：此前漏盖章 → 台账/数据库单公司视图空
          companyId: project.companyId ?? null,
          companyName: project.companyName ?? null,
          awardedSupplierName: project.awardedSupplier || null,
          expertInfo: project.expertInfo || null,
          biddingUnits: project.biddingUnits || null,
        },
      });

      // 归档即全流程终结：未完成阶段一律收口为 COMPLETED（避免归档详情的步骤卡显示「进行中」）
      await tx.projectManagementStage.updateMany({
        where: { projectManagementItemId: projectId, status: { not: PROJECT_STAGE_STATUS.COMPLETED } },
        data: { status: PROJECT_STAGE_STATUS.COMPLETED, completedAt: archivedAt },
      });

      // 基本信息快照兜底回写（此前邀请/专家流程不回写 → 详情页恒"待补充"）：
      // 专家评审 = BidExpert（正选+候补，User/ExpertProfile 补公司职称——第二列=User.company
      // 展示快照、无公司归属回退部门名（2026-11-26 用户裁定，与抽取确认回写同口径））；
      // 供应商参与 = 邀请回执名单
      try {
        const bpIds = await tx.bidProject.findMany({ where: { projectManagementItemId: projectId }, select: { id: true } });
        const bpIdSet = bpIds.map(b => b.id);
        const bidExperts = bpIdSet.length > 0
          ? await tx.bidExpert.findMany({ where: { projectId: { in: bpIdSet } }, orderBy: [{ createdAt: 'asc' }], select: { userId: true, expertName: true, major: true, expertRole: true, isLead: true, isPurchaserRepresentative: true, invitationStatus: true } })
          : [];
        if (bidExperts.length > 0) {
          // 成员与写入闸（2026-11-26 用户裁定，与抽取确认回写同口径）：仍有待回复正选 = 组建
          // 未完毕，归档时属数据异常——保留原快照不清空（归档不损历史）。成员 = 需求方代表 ∪
          // 非婉拒全部（候补是角色非回执状态，待回复候补照常入名单；婉拒不入名册·除名口径）。
          // 名单顺序与角色推导同抽取端（组长第一、正选在前、候补在后；标记从持久化列推导
          // ——此前写 raw expertRole，与抽取端不一致）
          const hasPendingRegular = bidExperts.some(e => e.expertRole === '正选' && !e.isPurchaserRepresentative && e.invitationStatus === 'pending');
          const members = bidExperts.filter(e => e.isPurchaserRepresentative || e.invitationStatus !== 'declined');
          if (!hasPendingRegular && members.length > 0) {
          const rank = (e: (typeof members)[number]) => (e.isLead ? 0 : e.expertRole === '候补' ? 2 : 1);
          const orderedExperts = [...members].sort((a, b) => rank(a) - rank(b));
          const profs = await tx.user.findMany({
            where: { id: { in: members.map(e => e.userId) } },
            select: { id: true, company: true, department: { select: { name: true } }, expertProfile: { select: { title: true } } },
          });
          const byId = new Map(profs.map(u => [u.id, u]));
          const expertInfo = orderedExperts.map(e => {
            const u = byId.get(e.userId);
            // 字段内换行清杀（2026-10-27 实录）：e.major 多专业串可能带 \n——join('|') 后记录内藏换行，
            // 前端按行拆分即碎成假行；字段内一律折为顿号
            const cell = (v: unknown) => String(v ?? '').replace(/\r?\n+/g, '、').trim();
            const role = e.isPurchaserRepresentative ? '需求方代表' : e.expertRole === '候补' ? '候补' : e.isLead ? '正选·组长' : '正选';
            return [cell(e.expertName), cell(u?.company || u?.department?.name), cell(e.major), cell(u?.expertProfile?.title), cell(role)].join('|');
          }).join('\n');
          await tx.projectManagementItem.update({ where: { id: projectId }, data: { expertInfo } });
          }
        }
        const [rsvps, bidSuppliers] = await Promise.all([
          tx.invitationRsvp.findMany({
            where: { OR: [{ projectId }, { projectId: { in: bpIdSet } }] },
            select: { supplierName: true },
          }),
          bpIdSet.length > 0
            ? tx.bidSupplier.findMany({ where: { projectId: { in: bpIdSet } }, select: { supplierName: true } })
            : Promise.resolve([] as { supplierName: string }[]),
        ]);
        const supplierNames = [...new Set([...rsvps, ...bidSuppliers].map(r => r.supplierName?.trim()).filter(Boolean))];
        if (supplierNames.length > 0) {
          await tx.projectManagementItem.update({ where: { id: projectId }, data: { invitedSuppliers: supplierNames.join('\n') } });
        }
      } catch { /* 快照回写失败不阻断归档 */ }

      return tx.projectManagementItem.update({
        where: { id: projectId },
        data: {
          status: PROJECT_MANAGEMENT_STATUS.ARCHIVED,
          archivedProcurementRoundId: procurementRound.id,
          archivedAt,
        },
      });
    });

    // Generate archive files in background with unique hook
    const archiveHook = `ARCHIVE-${projectId}-${Date.now()}`;
    this.generateArchiveFiles(project, stages, archivedAt, archiveHook).catch((err) => {
      this.logger.error('Failed to generate archive files:', err);
    });

    await this.prisma.projectManagementItem.update({
      where: { id: projectId },
      data: { archiveHook },
    });

    // 国资监管自动发布（2026-12-01 用户裁定「每归档一个项目则自动推送一次」）：归档落库后全量提取并发布新版本；
    // fire-and-forget——不阻塞归档响应，失败由 SasacService 落日志并通知管理员
    void this.sasac?.autoPublish('ARCHIVE', `项目归档：${project.title}`);

    return result;
  }

  /**
   * 项目终止：进行中的项目可终止。
   *  - 记录终止原因 + 终止时所在阶段（快照）+ 关联的台账轮次
   *  - 同时写入采购台账：一条 CANCELLED 轮次（格式与归档一致，缺省字段留空，附终止原因）
   *  - 终止项目在「项目管理 → 已终止」列表只读查看，不得再编辑/推进
   */
  async terminateProject(projectId: string, dto: { reason?: string; notify?: 'none' | 'accepted' }, userId?: string, user?: AuthenticatedUser) {
    const project = await this.prisma.projectManagementItem.findUnique({
      where: { id: projectId },
      select: {
        id: true, title: true, projectCode: true, procurementMethod: true, procurementCategory: true,
        projectReason: true, budgetAmount: true, requesterDepartment: true, companyId: true, companyName: true,
        biddingUnits: true, expertInfo: true, awardedSupplier: true, contractAmount: true,
        currentStage: true, status: true, createdById: true,
      },
    });

    if (!project) {
      throw new NotFoundException('未找到对应项目。');
    }

    // 仅创建人可终止（2026-10-10 读写分级：leader/admin 对他人项目只读）
    this.assertCanManageProject(user, project, '仅项目创建人可终止该项目。');

    if (project.status !== PROJECT_MANAGEMENT_STATUS.ACTIVE) {
      throw new BadRequestException('仅进行中的项目可以终止。');
    }

    const reason = (dto.reason ?? '').trim();
    if (!reason) {
      throw new BadRequestException('请填写终止原因。');
    }

    // 终止时所在阶段名（快照）
    const stageLabel =
      PROJECT_WORKFLOW_STAGES.find((s) => s.key === project.currentStage)?.label ?? project.currentStage;

    // 终止时资料快照：各阶段状态 + 已上传附件清单（不可变留痕，审计/归档追溯用）
    const stages = await this.prisma.projectManagementStage.findMany({
      where: { projectManagementItemId: projectId },
      include: { attachments: { select: { fileName: true, objectKey: true, createdAt: true, uploadedBy: { select: { displayName: true } } } } },
      orderBy: { stageOrder: 'asc' },
    });
    const terminationSnapshot = {
      stages: stages.map((s) => ({
        stageKey: s.stageKey,
        stageName: s.stageName,
        status: s.status,
        round: s.round,
        attachments: s.attachments.map((a) => ({
          fileName: a.fileName,
          objectKey: a.objectKey,
          uploadedAt: a.createdAt,
          uploadedBy: a.uploadedBy?.displayName ?? null,
        })),
      })),
    };

    const terminatedAt = new Date();

    // 终止操作人（事务前解析，联动①留痕与联动②回收快照共用；2026-10-27 串码修复口径：姓名快照）
    const terminator = userId
      ? await this.prisma.user.findUnique({ where: { id: userId }, select: { displayName: true, username: true } })
      : null;
    const terminatorLabel = terminator ? (terminator.displayName?.trim() || terminator.username) : null;

    // 联动②回收配方（事务内与事务后补扫共用，2026-11-16 用户裁定）：
    // HIDDEN + metadata.recycle 快照 + 历史 HIDE——与 AnnouncementService.applyRecycle 同构
    const recycleTerminatedAnnouncement = async (
      db: any,
      ann: { id: string; status: string; title: string; type: string; companyId: string | null; metadata: unknown },
    ) => {
      const meta = { ...((ann.metadata as Record<string, any> | null) ?? {}) };
      meta.recycle = { from: ann.status, action: 'HIDDEN', at: terminatedAt.toISOString(), by: terminatorLabel ?? '系统（项目终止联动）' };
      await db.announcement.update({
        where: { id: ann.id },
        data: { status: 'HIDDEN', metadata: meta as any },
      });
      await db.announcementHistory.create({
        data: {
          announcementId: ann.id, action: 'HIDE', title: ann.title, type: ann.type,
          status: 'HIDDEN', changedFields: ['status'],
          companyId: ann.companyId, // 公司归属快照（2026-12-07 公司隔离）——公告操作历史读端过滤用
          operatorId: userId ?? null, operatorName: terminatorLabel,
        },
      });
    };

    // 下游联动调查（事务前取数）：关联招标项目 + 公告编号
    const linkedBidProjects = await this.prisma.bidProject.findMany({
      where: { projectManagementItemId: projectId },
      select: { id: true, name: true, stage: true, projectCode: true, procurementMethod: true, assignedHostUserId: true },
    });
    // 非终态（ARCHIVED=不可逆终态、ABORTED=已流标）的才联动流标
    const activeBidProjects = linkedBidProjects.filter((bp) => bp.stage !== 'ARCHIVED' && bp.stage !== 'ABORTED');
    const linkedProjectCodes = linkedBidProjects.map((bp) => bp.projectCode).filter((pc): pc is string => !!pc);

    return this.prisma.$transaction(async (tx) => {
      const deptFound = await tx.department.findFirst({ where: { name: project.requesterDepartment }, select: { id: true } });
      const department = deptFound
        ? deptFound
        : await tx.department.create({ data: { name: project.requesterDepartment } });

      // 台账：项目编号承继 PMI 三段式编号（与归档同口径，修复历史 cuid 内码）。
      // 用 upsert 幂等：公告直建等路径可能已为同一 projectCode 在 Project 表建过记录，避免撞 @unique。
      const createdProject = await tx.project.upsert({
        where: { projectCode: project.projectCode ?? `PM-${project.id}` },
        update: { name: project.title },
        create: {
          projectCode: project.projectCode ?? `PM-${project.id}`,
          name: project.title,
          businessCategory: project.procurementCategory,
          description: project.projectReason,
          requestingDepartmentId: department.id,
        },
      });

      // 动态轮次号：同一 projectId 下已有轮次则 +1，避免 @@unique([projectId, roundNo]) 冲突
      // （硬编码 roundNo=1 在项目曾关联过台账轮次的场景下会撞 P2002）。
      const lastRound = await tx.procurementRound.findFirst({
        where: { projectId: createdProject.id },
        orderBy: { roundNo: 'desc' },
        select: { roundNo: true },
      });
      const roundNo = (lastRound?.roundNo ?? 0) + 1;

      // 终止轮次：结果=已取消；终止原因单独落 terminationReason 列；缺省字段（成交金额等）留空。
      // procurementDate 落终止时点——终止本身是一次有日期的采购事件，台账日期列与排序由此有意义。
      const procurementRound = await tx.procurementRound.create({
        data: {
          projectId: createdProject.id,
          roundNo,
          procurementDate: terminatedAt,
          procurementMethod: project.procurementMethod,
          departmentId: department.id,
          budgetAmount: project.budgetAmount,
          controlAmount: project.budgetAmount,
          resultStatus: ResultStatus.CANCELLED,
          resultText: '项目已终止',
          sourceType: SourceType.PROJECT_MANAGEMENT,
          createdById: userId ?? null,
          companyId: project.companyId ?? null,
          companyName: project.companyName ?? null,
          biddingUnits: project.biddingUnits || null,
          expertInfo: project.expertInfo || null,
          terminationReason: reason,
        },
      });

      const updated = await tx.projectManagementItem.update({
        where: { id: projectId },
        data: {
          status: PROJECT_MANAGEMENT_STATUS.TERMINATED,
          terminationReason: reason,
          terminatedAt,
          terminatedStage: stageLabel,
          terminatedProcurementRoundId: procurementRound.id,
          terminatedById: userId ?? null,
          terminationSnapshot,
        },
      });

      // 下游联动①：关联招标项目流标（2026-09-21 拍板：终止必须闭环下游）
      // ABORTED 后供应商端「可投标项目」（stage∈DOWNLOAD/SUBMIT）自动排除；
      // ARCHIVED 终态跳过（归档数据不可扰动）；监督时间线留痕联动原因。
      // P2-5（2026-11-20 全链路审查）：条件写防并发覆盖——事务前名单读取到取锁提交之间，
      // 并发 archiveAll 可能把项目推到 ARCHIVED；原无条件 update 会把不可逆终态覆盖回
      // ABORTED（违反 bid-state ARCHIVED 守卫、归档证据链分裂）。改为仅在活动态上落 ABORTED
      //（updateMany 原子条件写），已被并发处置的家静默跳过（无重复留痕）。
      for (const bp of activeBidProjects) {
        // 2026-10-27 串码修复：操作人此前嵌裸 userId、时间裸 ISO——改姓名快照+本地可读时间
        // （前缀「项目终止联动流标（」勿动：:3007 归档端「已终止」判定依赖此前缀）
        const note = `项目终止联动流标（${formatNoteTimestamp(terminatedAt)}${terminatorLabel ? `，操作人 ${terminatorLabel}` : ''}，终止原因：${reason}）`;
        const aborted = await tx.bidProject.updateMany({
          where: { id: bp.id, stage: { in: ['DOWNLOAD', 'SUBMIT', 'OPENING', 'EVALUATING'] } },
          data: { stage: 'ABORTED', riskNote: note, abortedAt: terminatedAt },
        });
        if (aborted.count === 0) continue; // 并发已终局（归档/流标先行）——不覆盖、不重复留痕
        await tx.bidSupervisionLog.create({
          data: {
            projectId: bp.id, time: terminatedAt, role: '系统', target: bp.name,
            action: '流标', result: note, riskFlag: '高风险',
          },
        });
      }

      // 下游联动②：关联公告移入回收站（2026-11-16 用户裁定，替换旧「PUBLISHED→ARCHIVED 下架留痕」）——
      // 终止项目的公告进回收站：公开端/供应商端即时不可见，管理端回收站可恢复/删除，历史留 HIDE 档。
      // 语义与 AnnouncementService.applyRecycle(HIDDEN) 同构（HIDDEN + metadata.recycle 快照 + 历史 HIDE），
      // 就地走 tx 保持与流标同一事务。范围含 DRAFT——2026-11-16 实录竞态：发布与终止并发时，
      // 旧 `status:'PUBLISHED'` 过滤在公告尚为 DRAFT 的瞬间漏收，终止后公告照常发布公示（SWHI-JJ-2026111602）。
      if (linkedProjectCodes.length > 0) {
        const linkedAnnouncements = await tx.announcement.findMany({
          where: { relatedProjectCode: { in: linkedProjectCodes }, status: { in: ['PUBLISHED', 'DRAFT'] } },
          select: { id: true, status: true, title: true, type: true, companyId: true, metadata: true },
        });
        for (const ann of linkedAnnouncements) {
          await recycleTerminatedAnnouncement(tx, ann);
        }
      }

      // 下游联动③：未完成工作安排自动取消（TODO/IN_PROGRESS/BLOCKED → CANCELLED）
      await tx.workArrangement.updateMany({
        where: { projectManagementItemId: projectId, status: { in: ['TODO', 'IN_PROGRESS', 'BLOCKED'] } },
        data: { status: 'CANCELLED', completionSummary: `项目于 ${terminatedAt.toLocaleDateString('zh-CN')} 终止，安排自动取消（原因：${reason}）` },
      });

      return updated;
    }).then(async (updated) => {

    // 联动②事务后补扫（2026-11-16 用户裁定）：终止事务进行中并发提交的关联公告
    // （发布/建行竞态漏网——SWHI-JJ-2026111602 实录同源窗口）再收一轮；
    // best-effort：失败仅告警不阻断终止，残留件由发布闸（announcement.update/create）兜底。
    if (linkedProjectCodes.length > 0) {
      try {
        const late = await this.prisma.announcement.findMany({
          where: { relatedProjectCode: { in: linkedProjectCodes }, status: { in: ['PUBLISHED', 'DRAFT'] } },
          select: { id: true, status: true, title: true, type: true, companyId: true, metadata: true },
        });
        for (const ann of late) {
          await recycleTerminatedAnnouncement(this.prisma, ann);
          this.logger.log(`项目终止联动②补扫：公告 ${ann.id} 移入回收站`);
        }
      } catch (err) {
        this.logger.error(`项目终止联动②补扫失败（不阻断）projectId=${projectId}: ${(err as Error).message}`);
      }
    }

    // 终止通知（事务后发送，失败不阻断终止）：notify 由用户在终止弹窗选择
    // 收件人解析：InvitationRsvp 兼容 PMI id / BidProject id 两个 projectId 空间（与归档快照同口径）；
    // accepted=仅已确认参加（status=ACCEPTED），all=全部受邀（任意回执状态）。
    let notifiedCount = 0;
    if (dto.notify && dto.notify !== 'none') {
      try {
        const bpIds = await this.prisma.bidProject.findMany({
          where: { projectManagementItemId: projectId },
          select: { id: true },
        });
        const rsvps = await this.prisma.invitationRsvp.findMany({
          where: {
            OR: [{ projectId }, { projectId: { in: bpIds.map((b) => b.id) } }],
            ...(dto.notify === 'accepted' ? { status: 'ACCEPTED' } : {}),
          },
          select: { supplierId: true, supplierName: true },
        });
        // 同一供应商多批次邀请去重 → 解析登录账号（Supplier.userId 非空列）
        const supplierIds = [...new Set(rsvps.map((r) => r.supplierId))];
        const suppliers = await this.prisma.supplier.findMany({
          where: { id: { in: supplierIds } },
          select: { userId: true },
        });
        const dateLabel = terminatedAt.toLocaleDateString('zh-CN');
        const content =
          `您参与的采购项目「${project.title}」${project.projectCode ? `（${project.projectCode}）` : ''}已于 ${dateLabel} 终止。` +
          `终止原因：${reason}。相关采购活动已停止，如有疑问请联系采购人。`;
        const recipients = suppliers.flatMap((s) => (s.userId ? [s.userId] : []));
        await Promise.allSettled(
          recipients.map((uid) =>
            this.notificationService.create({
              userId: uid,
              type: 'PROJECT_TERMINATED',
              title: '采购项目终止通知',
              content,
              link: '/dashboard',
            }),
          ),
        );
        notifiedCount = recipients.length;
      } catch (err) {
        this.logger.error(`项目终止通知发送失败 projectId=${projectId}:`, err);
      }
    }

    // 联动流标通知（平台内部）：bid_host + 已确认正选专家（与 abortBidProject 同口径）
    if (activeBidProjects.length > 0) {
      try {
        const bpList = activeBidProjects.map((bp) => `${bp.name}（${bp.procurementMethod}）`).join('、');
        // 2026-10-09 串号修复：只发各关联项目指派的主持人（原按 bid_host 全平台广播；
        // 同一主持人多项目去重；未指派/停用不发送）
        const hostCandidates = [...new Set(activeBidProjects.map((bp) => bp.assignedHostUserId).filter((u): u is string => !!u))];
        const hostUserIds = (
          await Promise.all(hostCandidates.map((uid) => resolveActiveUserId(this.prisma, uid)))
        ).filter((u): u is string => !!u);
        await Promise.allSettled(
          hostUserIds.map((uid) =>
            this.notificationService.sendToUser(uid, ['in_app'], {
              type: 'BID_ABORTED',
              title: `项目终止联动流标：${project.title}`,
              content: `采购项目「${project.title}」已终止（原因：${reason}），关联投标项目 ${bpList} 已联动流标。`,
              link: '/bid/archive', // 联动流标覆盖多项目：:3007 归档端（流标项目归属地）
            }),
          ),
        );
        const experts = await this.prisma.bidExpert.findMany({
          where: { projectId: { in: activeBidProjects.map((bp) => bp.id) }, expertRole: '正选', invitationStatus: 'confirmed' },
          select: { userId: true },
        });
        const expertIds = [...new Set(experts.map((e) => e.userId).filter((u): u is string => !!u))];
        await Promise.allSettled(
          expertIds.map((uid) =>
            this.notificationService.create({
              userId: uid,
              type: 'BID_ABORTED',
              title: '评标项目已终止',
              content: `您参与评标的项目「${project.title}」已终止，评标任务取消。终止原因：${reason}。`,
              link: '/',
            }),
          ),
        );
      } catch (err) {
        this.logger.error(`终止联动流标通知发送失败 projectId=${projectId}:`, err);
      }
    }

      // 终止即预热步骤分析（fire-and-forget）：台账「缓存直出」内容在用户查看前就绪
      this.warmTerminatedStepAnalysis(projectId, stages);

      return { ...updated, notifiedCount, abortedBidProjects: activeBidProjects.map((bp) => bp.name) };
    });
  }

  async updateExtractedInfo(
    projectId: string,
    dto: {
      internal?: boolean; // 服务端内部链路标志（变更服务/批量建档等）；HTTP 人工 PATCH 不带 → 闸下拦截
      title?: string;
      initiationDate?: string;
      evaluationMethod?: string;
      expertInfo?: string;
      biddingUnits?: string;
      awardedSupplier?: string;
      contractAmount?: number;
      demandProject?: string;
      demandContractNumber?: string;
      contractNumber?: string;
      departmentNumber?: string;
      projectOverview?: string;
      bidOpeningTime?: string;
      invitedSuppliers?: string;
      paymentPerformance?: string;
      requesterName?: string;
      requesterDepartment?: string;
      procurementMethod?: string;
      procurementCategory?: string;
      budgetAmount?: number;
      budgetAmountText?: string;
      projectReason?: string;
      supplierRequirements?: string;
      implementerName?: string;
      contractPricingType?: string;
      sectionPlan?: string;
      activitySchedule?: string;
      riskMeasures?: string;
    },
  ) {
    // 人工编辑唯一入口闸（2026-11-11 变更体系 spec §2）：HTTP 人工 PATCH 一律走「变更 / 补遗」
    // 登记留痕；internal=true 仅供服务端内部链路（变更服务/批量建档）。AI 批量提取走
    // extractTenderFields 等独立端点，不经此方法，不受影响。
    // 例外放行（2026-11-11 用户裁定）：供应商/专家名单字段——AI 识别可能不准需随时人工
    // 维护，不走变更留痕；仅当 payload 纯名单字段时直改，混入其他字段仍拦。
    const rosterOnly = (() => {
      const ROSTER = new Set(['expertInfo', 'biddingUnits', 'invitedSuppliers']);
      const provided = Object.keys(dto).filter(
        (k) => k !== 'internal' && (dto as Record<string, unknown>)[k] !== undefined,
      );
      return provided.length > 0 && provided.every((k) => ROSTER.has(k));
    })();
    if (dto.internal !== true && !rosterOnly) {
      throw new BadRequestException({
        error: '项目基本信息修改请通过项目标题栏「变更 / 补遗」',
        code: 'CHANGE_ONLY',
      });
    }
    await this.assertPmiMutable(projectId);
    const project = await this.prisma.projectManagementItem.findUnique({
      where: { id: projectId },
    });

    if (!project) {
      throw new NotFoundException('未找到对应项目。');
    }

    const updateData: Record<string, unknown> = {};


    if (dto.title !== undefined) {
      updateData.title = dto.title || null;
    }

    if (dto.initiationDate) {
      const parsedDate = parseInitiationDateInput(dto.initiationDate);
      if (!Number.isNaN(parsedDate.getTime())) {
        updateData.initiationDate = parsedDate;
      }
    }

    if (dto.evaluationMethod !== undefined) {
      updateData.evaluationMethod = dto.evaluationMethod;
    }

    if (dto.expertInfo !== undefined) {
      updateData.expertInfo = dto.expertInfo;
    }

    if (dto.biddingUnits !== undefined) {
      updateData.biddingUnits = dto.biddingUnits;
    }

    if (dto.awardedSupplier !== undefined) {
      updateData.awardedSupplier = dto.awardedSupplier;
    }

    if (dto.contractAmount !== undefined) {
      updateData.contractAmount = dto.contractAmount;
    }

    // B1（7.2.1.2）：采购方案要素可编辑
    for (const key of ['implementerName', 'contractPricingType', 'sectionPlan', 'activitySchedule', 'riskMeasures'] as const) {
      if (dto[key] !== undefined) {
        updateData[key] = dto[key] || null;
      }
    }

    if (dto.demandProject !== undefined) {
      updateData.demandProject = dto.demandProject || null;
    }

    if (dto.demandContractNumber !== undefined) {
      updateData.demandContractNumber = dto.demandContractNumber || null;
    }

    if (dto.contractNumber !== undefined) {
      updateData.contractNumber = dto.contractNumber || null;
    }

    if (dto.departmentNumber !== undefined) {
      updateData.departmentNumber = dto.departmentNumber || null;
    }

    if (dto.projectOverview !== undefined) {
      updateData.projectOverview = dto.projectOverview || null;
    }

    if (dto.bidOpeningTime !== undefined) {
      updateData.bidOpeningTime = dto.bidOpeningTime || null;
    }

    if (dto.invitedSuppliers !== undefined) {
      updateData.invitedSuppliers = dto.invitedSuppliers || null;
    }

    if (dto.paymentPerformance !== undefined) {
      updateData.paymentPerformance = dto.paymentPerformance || null;
    }

    // 项目基本信息字段（schema 中均为必填，空值不回写 null）
    if (dto.requesterName !== undefined) {
      updateData.requesterName = dto.requesterName;
    }

    if (dto.requesterDepartment !== undefined) {
      updateData.requesterDepartment = dto.requesterDepartment;
    }

    if (dto.procurementMethod !== undefined) {
      updateData.procurementMethod = dto.procurementMethod;
    }

    if (dto.procurementCategory !== undefined) {
      updateData.procurementCategory = dto.procurementCategory;
    }

    if (dto.budgetAmount !== undefined) {
      updateData.budgetAmount = dto.budgetAmount;
      // 预算文字形态（2026-12-02）：数值列落值时清文字列——两列互斥，防各说各话
      updateData.budgetAmountText = null;
    }

    if (dto.budgetAmountText !== undefined) {
      const text = dto.budgetAmountText.trim();
      updateData.budgetAmountText = text || null;
      if (text) updateData.budgetAmount = 0;
    }

    // 申请立项事由 / 对供方的主要要求（schema 非空，空值写空串）
    if (dto.projectReason !== undefined) {
      updateData.projectReason = dto.projectReason;
    }

    if (dto.supplierRequirements !== undefined) {
      updateData.supplierRequirements = dto.supplierRequirements;
    }

    const updated = await this.prisma.projectManagementItem.update({
      where: { id: projectId },
      data: updateData,
    });
    // 开标时间一致性（2026-11-09 用户裁定）：基本信息「采购文件」开标时间为唯一权威——手改后
    // 同步当前轮开标前 BidProject（时间轴/专家抽取/供应商邀请三端一致）；清空（null）无权威值不同步
    if (typeof updateData.bidOpeningTime === 'string' && updateData.bidOpeningTime) {
      await this.syncBidProjectOpeningFromPmi(projectId, updateData.bidOpeningTime);
    }
    return updated;
  }

   
  /**
   * 提取并优化"申请立项事由 / 对供方的主要要求"：读 PROCUREMENT_DEMAND + INITIATION 两阶段
   * 上传文件的内容（优先 AI 分析缓存，无则回退附件原文），结合项目信息调 AI，仅返回不写库。
   */
  async optimizeInitiationFields(itemId: string): Promise<{ projectReason: string; supplierRequirements: string }> {
    const project = await this.prisma.projectManagementItem.findUnique({ where: { id: itemId } });
    if (!project) {
      throw new NotFoundException('未找到对应项目。');
    }
    const demandFileContext = await this.getStageFileContext(itemId, 'PROCUREMENT_DEMAND');
    const initiationFileContext = await this.getStageFileContext(itemId, 'INITIATION');
    return this.aiService.optimizeInitiationReasonAndRequirements({
      projectName: project.title,
      requesterName: project.requesterName,
      requesterDepartment: project.requesterDepartment,
      procurementMethod: project.procurementMethod || '',
      procurementCategory: project.procurementCategory || '',
      budgetAmount: project.budgetAmount ? Number(project.budgetAmount) : undefined,
      currentProjectReason: project.projectReason || '',
      currentSupplierRequirements: project.supplierRequirements || '',
      demandFileContext,
      initiationFileContext,
    });
  }

  /** 读取某阶段上传文件的内容上下文：优先 AI 分析缓存（共享层，按最新轮取），回退附件原文（带截断保护）。 */
  private async getStageFileContext(itemId: string, stageKey: string): Promise<string> {
    try {
      const stageRow = await this.prisma.projectManagementStage.findFirst({
        where: { projectManagementItemId: itemId, stageKey },
        orderBy: { round: 'desc' },
        select: { round: true },
      });
      const round = stageRow?.round ?? 1;
      const cached = await this.readPmiCacheJson<{
        files?: Array<{ fileName?: string; contentSummary?: string }>;
      }>(
        pmStageAnalysisCacheKey(itemId, stageKey, round),
        round <= 1 ? getStageAnalysisCachePath(itemId, stageKey) : undefined,
      );
      if (cached && Array.isArray(cached.files) && cached.files.length > 0) {
        const parts = cached.files
          .map((f) => `【${f.fileName || '文件'}】${(f.contentSummary || '').trim()}`)
          .filter((p) => p.replace(/【.*?】/, '').trim().length > 0);
        if (parts.length > 0) return parts.join('\n\n').slice(0, 8000);
      }
    } catch {
      // 无分析缓存，回退原文
    }
    try {
      const stage = await this.prisma.projectManagementStage.findFirst({
        where: { projectManagementItemId: itemId, stageKey },
        include: { attachments: true },
      });
      if (!stage || stage.attachments.length === 0) return '';
      const chunks: string[] = [];
      for (const a of stage.attachments.slice(0, 5)) {
        try {
          const txt = await this.readAttachmentText(a.objectKey, a.mimeType, a.fileName);
          if (txt && txt.trim()) chunks.push(`【${a.fileName}】${txt.trim().slice(0, 4000)}`);
        } catch (e) {
          this.logger.warn(`[optimizeInitiation] 读取附件失败 ${a.fileName}: ${(e as Error)?.message}`);
        }
        if (chunks.join('\n').length > 10000) break;
      }
      return chunks.join('\n\n').slice(0, 10000);
    } catch (e) {
      this.logger.warn(`[optimizeInitiation] 阶段 ${stageKey} 原文读取失败: ${(e as Error)?.message}`);
      return '';
    }
  }

  private async generateArchiveFiles(project: any, stages: any[], archivedAt: Date, archiveHook: string) {
    // 归档目录只有本地这一处（uploads/archive），取件（locateArchiveProjectDir）也只认它。
    // 原先还会往备份目录（环境变量 NAS_PATH，缺省 /home/swhi/nas_procurement）再写一份，是历史遗留，2026-12-18 删除。
    const localArchiveBasePath = resolve(process.cwd(), 'uploads', 'archive');

    const monthStr = `${archivedAt.getFullYear()}年${String(archivedAt.getMonth() + 1).padStart(2, '0')}月`;

    // 归档目录名先清洗（审计第 2 处 N5-1）：标题里的路径分隔符进不了目录名；为空回退项目编号
    const archiveTitle = safeDirSegment(project.title, project.projectCode ?? '');

    const localMonthDir = join(localArchiveBasePath, monthStr);
    const localProjectDir = await this.createUniqueProjectDir(localMonthDir, archiveTitle);

    await mkdir(localProjectDir, { recursive: true });

    // 文件分析与项目简报：共享层读取（2026-11-25）
    let summary = '';
    {
      const cachedSummary = await this.readPmiCacheJson<{ summary?: string }>(
        pmSummaryCacheKey(project.id),
        getProjectSummaryCachePath(project.id),
      );
      summary = cachedSummary?.summary || '';
    }

    const stageAnalysisMap = new Map<string, Array<{ fileName: string; contentSummary: string }>>();
    for (const stage of stages) {
      const round = stage.round ?? 1;
      const cached = await this.readPmiCacheJson<{
        files?: Array<{ fileName: string; contentSummary: string }>;
      }>(
        pmStageAnalysisCacheKey(project.id, stage.stageKey, round),
        round <= 1 ? getStageAnalysisCachePath(project.id, stage.stageKey) : undefined,
      );
      if (cached && Array.isArray(cached.files)) {
        stageAnalysisMap.set(stage.stageKey, cached.files);
      }
    }

    const statusLabel = (s: string) => {
      if (s === 'COMPLETED') return '已完成';
      if (s === 'IN_PROGRESS') return '进行中';
      return '未开始';
    };

    const budgetStr = project.budgetAmount != null
      ? Number(project.budgetAmount).toLocaleString('zh-CN') + ' 元'
      : '暂缺';

    const contractAmountStr = project.contractAmount
      ? Number(project.contractAmount).toLocaleString('zh-CN') + ' 元'
      : '暂缺';

    // Copy files and build TXT content
    const lines: string[] = [];
    lines.push('═══════════════════════════════════════');
    lines.push('          项目归档说明');
    lines.push('═══════════════════════════════════════');
    lines.push('');
    lines.push('【项目基本信息】');
    lines.push('');
    lines.push(`  项目名称：${project.title}`);
    lines.push(`  申  请  人：${project.requesterName}`);
    lines.push(`  申请部门：${project.requesterDepartment}`);
    lines.push(`  采购方式：${project.procurementMethod}`);
    lines.push(`  采购类别：${project.procurementCategory}`);
    lines.push(`  预算金额：${budgetStr}`);
    lines.push(`  申请立项事由：${project.projectReason || '待补充'}`);
    lines.push(`  对供方主要要求：${project.supplierRequirements || '无'}`);
    lines.push('');
    lines.push(`  立项时间：${project.initiationDate ? this.formatDate(project.initiationDate) : '暂缺'}`);
    lines.push(`  所属项目：${project.demandProject || '其他'}`);
    lines.push(`  合同编号：${project.contractNumber || project.demandContractNumber || '无'}`);
    lines.push(`  部门编号：${project.departmentNumber || '暂缺'}`);

    // 专家信息格式化：每行格式为 "姓名|部门|专业|职称"
    if (project.expertInfo) {
      const experts = project.expertInfo.split('\n').filter(Boolean);
      lines.push(`  专家信息：共 ${experts.length} 位专家`);
      for (const expert of experts) {
        const parts = expert.split('|');
        if (parts.length >= 4) {
          lines.push(`    ${parts[0]} - ${parts[1]} / ${parts[2]} / ${parts[3]}`);
        } else if (parts.length >= 1) {
          lines.push(`    ${parts[0]}`);
        }
      }
    } else {
      lines.push(`  专家信息：暂缺`);
    }

    // 投标单位格式化：用顿号分隔的单位列表
    if (project.biddingUnits) {
      const units = project.biddingUnits.split(/[、,\n]/).filter((u: string) => u.trim());
      // 归档 TXT 是人读的，称谓随术语基线（投标人／中标人）；解析端同时认旧键，接口键（extractedInfo）不动
      lines.push(`  投标人：共 ${units.length} 家单位`);
      for (const unit of units) {
        lines.push(`    ${unit.trim()}`);
      }
    } else {
      lines.push(`  投标人：暂缺`);
    }

    lines.push(`  中标人：${project.awardedSupplier || '暂缺'}`);
    lines.push(`  合同金额：${contractAmountStr}`);

    for (let i = 0; i < stages.length; i++) {
      const stage = stages[i];
      const localStageDir = join(localProjectDir, `${i + 1}.${stage.stageName}`);
      const analysisFiles = stageAnalysisMap.get(stage.stageKey) || [];

      lines.push('');
      lines.push('───────────────────────────────────────');
      lines.push('');
      lines.push(`【${stage.stageName}】（步骤 ${i + 1}/${stages.length}）${statusLabel(stage.status)}`);
      lines.push('');

      if (stage.attachments.length > 0) {
        // Create stage directory and copy files into it
        await mkdir(localStageDir, { recursive: true });

        for (let j = 0; j < stage.attachments.length; j++) {
          const att = stage.attachments[j];
          const analysisFile = analysisFiles[j];

          if (j > 0) lines.push('');
          lines.push(`  文件${stage.attachments.length > 1 ? (j + 1) : ''}：${att.fileName}`);

          if (analysisFile) {
            lines.push('');
            lines.push('  文件分析：');
            lines.push(`  ${analysisFile.contentSummary}`);
          }

          // 键不合规的存量行（修复前落进来的）：只跳过这一件、留一条警告，不让整个项目的归档文件都生成不出来。
          // 别的错照旧抛——磁盘坏了这类故障要响，不能悄悄变成归档缺件
          const srcPath = await this.ensureAttachmentLocal(att.objectKey).catch((e: unknown) => {
            if (!isInvalidAttachmentKeyError(e)) throw e;
            this.logger.warn(`归档文件生成：附件键不合规，跳过这一件 code=INVALID_OBJECT_KEY 附件=${String(att.id)} 项目=${String(project.id)}`);
            return null;
          });
          if (!srcPath) continue; // 键不合规的存量行，或双轨皆失（2026-11-20）：跳过该附件的归档拷贝
          // 拷贝进本地归档（目的文件名先清洗，审计第 2 处 N5-1：说明文件里仍写库里的原名）
          const localDstPath = join(localStageDir, safeFileName(att.fileName));
          try { await copyFile(srcPath, localDstPath); } catch { /* skip if file missing */ }
        }
      } else {
        lines.push('  文件：（无）');
      }
    }

    lines.push('');
    lines.push('═══════════════════════════════════════');
    lines.push(`          归档时间：${this.formatDate(archivedAt)}`);
    lines.push(`          归档标识：${archiveHook}`);
    lines.push('═══════════════════════════════════════');
    lines.push('');
    lines.push('【项目简报】');
    lines.push('');
    lines.push(summary || '暂无项目简报。');
    lines.push('');
    lines.push('═══════════════════════════════════════');

    // Write archive description
    await writeFile(join(localProjectDir, '项目归档说明.txt'), lines.join('\n'), 'utf8');
  }

  private async createUniqueProjectDir(monthDir: string, projectTitle: string): Promise<string> {
    let projectDir = join(monthDir, projectTitle);
    let suffix = 1;
    while (true) {
      try {
        await access(projectDir);
        // Directory exists, try next suffix
        suffix += 1;
        projectDir = join(monthDir, `${projectTitle}（${suffix}）`);
      } catch {
        // Directory does not exist, use this path
        break;
      }
    }
    return projectDir;
  }

  private formatDate(date: Date | string): string {
    const d = typeof date === 'string' ? new Date(date) : date;
    return `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
  }

  async refreshProjectAnalysis(projectId: string) {
    const project = await this.prisma.projectManagementItem.findUnique({
      where: { id: projectId },
      include: {
        stages: {
          orderBy: { stageOrder: 'asc' },
          include: { attachments: true },
        },
      },
    });

    if (!project) {
      throw new NotFoundException('未找到对应项目。');
    }

    const summaryCacheKey = pmSummaryCacheKey(projectId);

    // Collect all attachments
    const allAttachments = project.stages.flatMap((stage) =>
      stage.attachments.map((attachment) => ({
        fileName: attachment.fileName,
        stageKey: stage.stageKey,
      })),
    );

    if (allAttachments.length === 0) {
      const emptySummary = '当前项目尚未上传可供分析的材料，暂无法生成项目简报。';
      await this.writePmiCacheJson(summaryCacheKey, { summary: emptySummary });
      return;
    }

    // Read existing file analysis results from cache, or generate if not cached
    // （2026-11-25 收敛为与 analyzeProject 同一增量助手：指纹未变的文件按 objectKey
    //  复用共享缓存，不再整阶段重生成——刷新简报只刷新简报本身）
    const fileAnalysisResults: Array<{ fileName: string; stageKey: string; contentSummary: string }> = [];
    let anyDegraded = false;
    for (const stage of project.stages) {
      if (stage.attachments.length === 0) continue;

      const result = await this.singleFlight(
        `stage:${pmStageAnalysisCacheKey(projectId, stage.stageKey, stage.round)}`,
        () => this.analyzeStageFilesCached(project, stage, false),
      );
      if (result.degraded) anyDegraded = true;
      if (result.files) {
        for (const file of result.files) {
          fileAnalysisResults.push({
            fileName: file.fileName,
            stageKey: stage.stageKey,
            contentSummary: file.contentSummary,
          });
        }
      }
    }

    // Check if all stages are completed (project is archived)
    const contractStage = project.stages.find((s) => s.stageKey === 'CONTRACT');
    const isCompleted = contractStage?.status === 'COMPLETED';

    // 占位文件摘要不得喂给简报生成（会产出并固化一段基于「AI 服务暂不可用」的简报）
    if (anyDegraded) {
      return { summary: '项目简报生成中，请稍后点击刷新。' };
    }

    // Generate summary based on project info and file analysis results
    // （F3 2026-11-23：失败降级「生成中」不 500、不落简报缓存——下次刷新重试，与 analyzeProject 口径对齐）
    let summary: string;
    try {
      summary = await this.aiService.generateProjectSummary({
        project: {
          title: project.title,
          requesterName: project.requesterName,
          requesterDepartment: project.requesterDepartment,
          procurementMethod: project.procurementMethod,
          procurementCategory: project.procurementCategory,
          currentStage: project.currentStage,
          projectReason: project.projectReason,
          supplierRequirements: project.supplierRequirements,
          awardedSupplier: project.awardedSupplier || undefined,
          contractAmount: project.contractAmount ?? undefined,
          budgetAmount: project.budgetAmount ?? undefined,
          expertInfo: project.expertInfo || undefined,
          biddingUnits: project.biddingUnits || undefined,
        },
        fileAnalysisResults,
        isCompleted,
      });
    } catch (e) {
      this.logger.warn(`refreshProjectAnalysis: 简报生成失败 ${(e as Error).message}`);
      return { summary: '项目简报生成中，请稍后点击刷新。' };
    }

    await this.writePmiCacheJson(summaryCacheKey, { summary });

    return { summary };
  }

  /**
   * 步骤分析：为指定阶段生成「过程综述 + 关键事实 + 合规核对」叙述段落（2026-10-13 起覆盖
   * 全部阶段键——含公告公示/直接采购备案，并兼并原「阶段合规审查」的展示职责）。
   * 数据面（充分性要求）：①各阶段结构化事实（名单/评审/成交，各取真实链路）②按钮窗口留痕
   * （阶段备注含豁免理由、正式文件选择、抽取方式审计、公告发布、多轮记录）③阶段材料内容摘要
   * （文件分析缓存，未分析降级文件名）——审批充分性由第三段对照审查要点核材料判定。
   */
  /** 步骤分析阶段元数据：每阶段的分析要点（按各阶段实际情况定制） */
  private static readonly STAGE_ANALYSIS_META: Record<string, { label: string; focus: string }> = {
    PROCUREMENT_DEMAND: { label: '采购需求', focus: '需求来源与内容（需求申请要点、提出部门与经办人、预算规模与资金性质）' },
    INITIATION: { label: '采购立项', focus: '立项事由与审批（立项依据、供方要求、预算审定）' },
    TENDER_DOCUMENT: { label: '采购文件', focus: '采购文件编制（文件构成、资格与评审要点、采购组织形式与计价方式）' },
    PUBLIC_ANNOUNCEMENT: { label: '采购公告公示', focus: '公告发布与公示（公告类型与发布时间、公示期、参与供应商情况）' },
    SUPPLIER_INVITATION: { label: '供应商邀请', focus: '邀请过程与名单（选取方式、逐家确认状态）' },
    EXPERT_SELECTION: { label: '专家抽取', focus: '抽取过程与名单（配额/随机/回避原则、专家信息）' },
    BID_EVALUATION: { label: '开标评标', focus: '开评标过程（开标时间、参评供应商、多轮报价与评标结果）' },
    AWARD_DECISION: { label: '定标', focus: '定标结果（中标人、成交金额、定标依据）' },
    CONTRACT: { label: '合同', focus: '合同签订（合同编号、合同金额、与定标结果一致性）' },
    DIRECT_PURCHASE_FILING: { label: '直接采购备案表', focus: '直接采购备案（直接采购理由、备案要件与审批齐全性）' },
  };

  async analyzeStep(projectId: string, stageKey: string, forceRefresh = false, round?: number): Promise<{ content: string; empty: boolean }> {
    // single-flight（2026-11-25 跨账号一致性）：并发同项目同阶段同轮的分析（详情页预热/
    // 点击/他账号打开）共享同一次生成，全员同内容；forceRefresh 为显式刷新，直跑不并轨。
    // 轮次先解析成实际值再定键——预热不传 round 与点击显式传 round 落同一班机。
    let effRound = round ?? 1;
    if (round == null) {
      try {
        const r = await this.prisma.projectManagementStage.findFirst({
          where: { projectManagementItemId: projectId, stageKey },
          orderBy: { round: 'desc' },
          select: { round: true },
        });
        effRound = r?.round ?? 1;
      } catch {
        // 解析失败按第 1 轮（与 analyzeStepInner 缺省口径一致）
      }
    }
    return forceRefresh
      ? this.analyzeStepInner(projectId, stageKey, true, effRound)
      : this.singleFlight(
        `step:${pmStepAnalysisCacheKey(projectId, stageKey, effRound)}`,
        () => this.analyzeStepInner(projectId, stageKey, false, effRound),
      );
  }

  private async analyzeStepInner(projectId: string, stageKey: string, forceRefresh: boolean, round?: number): Promise<{ content: string; empty: boolean }> {
    const meta = ProjectManagementService.STAGE_ANALYSIS_META[stageKey];
    if (!meta) {
      throw new BadRequestException('未知的项目阶段。');
    }

    // 全轮次阶段行（多轮谈判一轮一行）：完成判定、备注/豁免理由、正式文件选择留痕都挂在行上
    const project = await this.prisma.projectManagementItem.findUnique({
      where: { id: projectId },
      include: {
        stages: {
          where: { stageKey },
          orderBy: { round: 'asc' },
          select: {
            status: true, round: true, note: true, completedAt: true,
            officialTenderConfirmedAt: true, officialTenderAttachment: { select: { fileName: true } },
            attachments: { select: { fileName: true, objectKey: true, createdAt: true, uploadedBy: { select: { displayName: true } } } },
          },
        },
      },
    });

    if (!project) {
      throw new NotFoundException('未找到对应项目。');
    }
    const stageRows = project.stages;
    // 2026-10-28 二轮隔离：前端按选中轮传 round（查看历史轮步骤时分析该轮）；缺省仍取最新轮
    const stageRow = (round != null ? stageRows.find((s) => s.round === round) : undefined)
      ?? stageRows[stageRows.length - 1];
    // 步骤分析仅对已完成阶段开放（与前端闸门一致，防直调 API 绕过）：进行中/待解锁数据未定型
    if (!stageRow || stageRow.status !== 'COMPLETED') {
      return { content: '', empty: true };
    }
    const attachments = stageRow.attachments ?? [];
    const fmtTime = (d: Date) => d.toISOString().slice(0, 16).replace('T', ' ');

    /* ── 按钮窗口留痕（2026-10-13 充分性要求）：弹窗/面板里的行为、选择与结果 ── */
    const traceParts: string[] = [];
    const roundStatus: Record<string, string> = { NOT_STARTED: '未开始', IN_PROGRESS: '进行中', COMPLETED: '已完成' };
    if (stageRows.length > 1) {
      traceParts.push(`轮次记录：${stageRows.map(s => `第${s.round}轮${roundStatus[s.status] ?? s.status}${s.note?.trim() ? `（备注：${s.note.trim().slice(0, 120)}）` : ''}`).join('；')}`);
    }
    // 阶段备注 = updateStage 落列的说明文字，归档豁免理由（waiveArchiveGate）也经此留痕
    if (stageRow.note?.trim()) traceParts.push(`阶段备注（含豁免理由）：${stageRow.note.trim().slice(0, 300)}`);
    if (stageRow.completedAt) traceParts.push(`本阶段完成时间：${fmtTime(stageRow.completedAt)}`);
    if (stageRow.officialTenderConfirmedAt) {
      traceParts.push(`正式盖章版采购文件：${stageRow.officialTenderAttachment?.fileName ?? '（原附件已删除）'}（确认于 ${fmtTime(stageRow.officialTenderConfirmedAt)}）`);
    }

    const stageContext = `当前阶段：${meta.label}（${stageKey}）。采购方式：${project.procurementMethod || '未知'}。`;

    // 过程数据装配（2026-12-07 用户裁定「全做」：各阶段按真实链路表实时装配——评委名册/
    // 邀请轨迹/报价轮次全史/公告操作历史/评分标准配齐度/废标异议澄清等；PMI 快照字段
    // 只在无链路数据时兜底。快照会冻结在抽取确认时刻，链路数据永远反映真实名册）
    const sources = await assembleStageSources(this.prisma, {
      projectId,
      stageKey,
      round: stageRow.round ?? 1,
      project,
      attachments,
    });

    /* ── 阶段材料内容摘要（审批充分性的证据面）：读文件分析缓存（上传时自动生成，
       共享层按轮取——多轮项目两轮各自一份）；未分析/缺缓存时降级为文件名并显式标注
       ——绝不臆造文件内容 ── */
    const summaryByKey = new Map<string, { contentSummary?: string }>();
    {
      const fileRound = stageRow.round ?? 1;
      const fileCache = await this.readPmiCacheJson<{
        files?: Array<{ objectKey?: string; fileName?: string; contentSummary?: string }>;
      }>(
        pmStageAnalysisCacheKey(projectId, stageKey, fileRound),
        fileRound <= 1 ? getStageAnalysisCachePath(projectId, stageKey) : undefined,
      );
      for (const f of fileCache?.files ?? []) {
        const key = f.objectKey ?? f.fileName;
        if (key) summaryByKey.set(key, f);
      }
    }
    const filesBlock = attachments.length > 0
      ? attachments.map((a) => {
          const c = summaryByKey.get(a.objectKey) ?? summaryByKey.get(a.fileName);
          // 旧/异常缓存可能存非字符串摘要——typeof 守卫，绝不因缓存形状让分析 500；
          // 占位摘要（AI 服务暂不可用）等同未生成，不得当真实内容喂给步骤分析 prompt
          const summary =
            typeof c?.contentSummary === 'string' && !isDegradedFileAnalysis(c)
              ? c.contentSummary.trim()
              : '';
          return `- ${a.fileName}：${summary ? summary.slice(0, 300) : '（未生成内容摘要，不得据此判断文件内容）'}`;
        }).join('\n')
      : '（本阶段未上传任何材料）';

    const timelineRaw = [...traceParts, ...sources.timeline].join('\n');
    const factsRaw = [sources.roster, ...sources.facts].filter(Boolean).join('\n');
    // 空数据判定放宽：无结构化字段但有材料/留痕（如纯上传审批件的阶段）同样可分析
    if (!factsRaw && !timelineRaw && sources.conclusions.length === 0 && attachments.length === 0) {
      return { content: '', empty: true };
    }

    // 合规审查要点（2026-10-13 并入步骤分析，用户裁定）：第四段对照核对
    const { checkpoints } = await this.stageCompliance.getRules(stageKey);
    // 本步骤应提供材料清单（P2 材料核对维，与前端镜像）
    const requiredMaterials = STAGE_REQUIRED_MATERIALS[stageKey] ?? [];

    // fingerprint = 过程事实 + 时间线 + 结论素材 + 材料摘要 + 应提供材料 + 审查要点
    // （2026-12-07 扩面：链路数据后置变化——回执/递补/流标/评分标准调整——任一变更即失效重生成）
    const fingerprint = createHash('sha256')
      .update(
        [factsRaw, timelineRaw, sources.conclusions.join('\n'), filesBlock, requiredMaterials.join('、'), `rules:${JSON.stringify(checkpoints)}`]
          .filter(Boolean)
          .join('\n|--|\n'),
      )
      .digest('hex')
      .slice(0, 16);

    // 读缓存（共享层，键含轮次；round-1 读旧本地文件回落）
    const stepCacheKey = pmStepAnalysisCacheKey(projectId, stageKey, stageRow.round ?? 1);
    const stepLegacyPath = (stageRow.round ?? 1) <= 1 ? getStepAnalysisCachePath(projectId, stageKey) : undefined;
    if (!forceRefresh) {
      const cached = await this.readPmiCacheJson<{ fingerprint?: string; content?: string }>(stepCacheKey, stepLegacyPath);
      if (cached?.fingerprint === fingerprint && cached.content) {
        return { content: cached.content, empty: false };
      }
    }

    // 构建 LLM prompt（四段式契约，2026-12-07 用户裁定：过程综述→关键事实→结论与判断→核对与整改）
    const hasCheckpoints = checkpoints.length > 0;
    const checkpointsText = checkpoints
      .map((c, i) => `${i + 1}. 【${c.dimension}】${c.name}：${c.criteria}（依据：${c.regulationRef}）`)
      .join('\n');

    const systemPrompt = [
      '你是四川省水利发展集团有限公司招采ERP的 AI 采购步骤分析助手。请根据提供的项目信息、本阶段过程数据与操作留痕，',
      `生成「${meta.label}」步骤的过程分析。本阶段分析要点：${meta.focus}。`,
      '',
      '输出要求：',
      '1. 固定四段自然语言段落（用空行分隔），不要使用标题、编号或 Markdown 格式。',
      '2. 第一段过程综述：按过程时间线叙述本步骤如何开展——何时启动、关键动作的先后与操作人、何时完成；时间与操作人只取自留痕，未记录的不写。',
      '3. 第二段关键事实：直接逐项陈述关键对象与结果，首词即事实本身——严禁任何引导句开头（如「关键事实如下：」「本阶段关键事实包括：」「主要情况：」等），也不得输出「、」等残留列表符（名单类逐人/逐家说明：专家含姓名/公司/专业/职称/角色与回执状态，供应商含确认状态；结果类含中标人与金额等）。',
      '4. 第三段结论：基于上述事实对本步骤下判断——目的是否达成、过程是否规范、异常是什么（流标、废标、未回执、未配齐等必须点名原因与去向）；「结论素材」融入判断，不得整段罗列，也不得复述事实充数；无事实依据的判断不写。',
      `5. 第四段核对与整改：${hasCheckpoints ? '对照「合规审查要点」并' : ''}结合「本步骤应提供材料」核对过程数据与材料的充分性——谁提出、谁审核批准、金额是否在相应审批权限内、签章与日期是否可辨；只点名存在疑点、缺失或与要点冲突的项，各给一句整改建议（括注依据简称）；结尾必须一句话列明核对范围（已核对要点 N 项、应提供材料 M 项），不得以「未见异常」笼统收尾。「未生成内容摘要」的文件不得臆造内容，信息不足以印证的项按「未见相关材料」如实点名，不得推定满足。`,
      '6. 只描述提供数据中的事实，不得编造未提供的内容；无记录的事项如实写「无记录」。',
      '7. 总字数控制在 400-900 字。',
    ].join('\n');

    const userPrompt = [
      `项目名称：${project.title}`,
      stageContext,
      `项目概况：${project.projectOverview || '未提供'}`,
      `立项事由：${project.projectReason || '未提供'}`,
      `供应商要求：${project.supplierRequirements || '未提供'}`,
      '',
      '=== 本阶段过程时间线（留痕，时间正序） ===',
      timelineRaw || '（无留痕记录）',
      '',
      '=== 本阶段关键事实（过程数据） ===',
      factsRaw || '（无结构化过程数据，仅材料与留痕）',
      '',
      '=== 结论素材（系统按过程数据直接得出；第三段融入判断，勿整段罗列） ===',
      sources.conclusions.join('\n') || '（无）',
      '',
      '=== 本步骤应提供材料 ===',
      requiredMaterials.length > 0 ? requiredMaterials.join('、') : '（未定义清单）',
      '',
      '=== 本阶段材料（审批/归档文件及内容摘要） ===',
      filesBlock,
      ...(hasCheckpoints ? ['', '=== 合规审查要点（第四段逐项核对用） ===', checkpointsText] : []),
    ].join('\n');

    let content = await this.aiService.chat(systemPrompt, userPrompt, 0.4);
    // 格式收敛：剥离违规引导句（「关键事实如下：」「本阶段关键事实包括：」等）与残留顿号开头（单测锁定 5 类样例）
    content = content
      .replace(/^(?:[一二三四五六七八九十]{0,3}\s*段?[：:]\s*)?(?:本阶段|本次|其中|主要)?(?:关键事实|关键情况|主要事实)(?:包括|如下|概述|总结)?[：:]?\s*[、，,]?\s*/g, '')
      .replace(/\n\s*\n\s*(?:[一二三四五六七八九十]{0,3}\s*段?[：:]\s*)?(?:本阶段|本次|其中|主要)?(?:关键事实|关键情况|主要事实)(?:包括|如下|概述|总结)?[：:]?\s*[、，,]?\s*/g, '\n\n')
      .replace(/(?:^|\n)\s*[、，,;；]\s*/g, (m) => (m.startsWith('\n') ? '\n' : ''))
      .trim();

    // 写缓存（共享层：此后任何账号/设备/实例读到的都是这份内容）。显式刷新=强制覆盖；
    // 常规生成走 create 抢占收敛——并发/跨实例同指纹先写入者为准，本次响应也采用其内容
    if (forceRefresh) {
      await this.writePmiCacheJson(stepCacheKey, { fingerprint, content });
    } else {
      const adopted = await this.claimStepContentCache(stepCacheKey, fingerprint, content);
      if (adopted != null) content = adopted;
    }

    return { content, empty: false };
  }

  async analyzeProject(projectId: string, stageKey?: string, forceRefresh = false) {
    const project = await this.prisma.projectManagementItem.findUnique({
      where: { id: projectId },
      include: {
        stages: {
          orderBy: { stageOrder: 'asc' },
          include: { attachments: true },
        },
      },
    });

    if (!project) {
      throw new NotFoundException('未找到对应项目。');
    }

    // Load the project summary from cache, or generate if missing (but only when there are files to analyze)
    let summary = '';
    let summaryFromCache = false;

    if (!forceRefresh) {
      const cachedSummary = await this.readPmiCacheJson<{ summary?: string }>(
        pmSummaryCacheKey(project.id),
        getProjectSummaryCachePath(project.id),
      );
      if (cachedSummary?.summary?.trim()) {
        summary = cachedSummary.summary;
        summaryFromCache = true;
      }
    }

    // Collect file analyses from relevant stages
    const allFileAnalyses: Array<{
      objectKey: string;
      fileName: string;
      stageMatch: string;
      contentSummary: string;
    }> = [];
    let anyDegraded = false;

    const stagesToAnalyze = stageKey
      ? project.stages.filter((s) => s.stageKey === stageKey)
      : project.stages;

    for (const stage of stagesToAnalyze) {
      if (stage.attachments.length === 0) continue;

      // single-flight：并发请求（预热/点击/他账号）共享同一次生成，内容全员一致
      const result = forceRefresh
        ? await this.analyzeStageFilesCached(project, stage, true)
        : await this.singleFlight(
          `stage:${pmStageAnalysisCacheKey(project.id, stage.stageKey, stage.round)}`,
          () => this.analyzeStageFilesCached(project, stage, false),
        );
      if (result.degraded) anyDegraded = true;
      if (result.files) {
        allFileAnalyses.push(...result.files.map((f) => ({
          ...f,
          stageMatch: normalizeStageMatchText(f.stageMatch),
        })));
      }
    }

    // degraded 批次（占位摘要）不生成简报——先等文件摘要重生成成功，避免把「AI 服务暂不可用」固化进简报缓存
    // single-flight + 双检（2026-11-25 稳健轮）：详情页预热（按阶段 analyze）与本调用并发时
    // 不再各生成一份简报各返各的——排队期间已有生成落缓存即直取，全员同内容。
    if (!summaryFromCache && anyDegraded) {
      summary = '项目简报生成中，请稍后点击刷新。';
    } else if (!summaryFromCache && allFileAnalyses.length > 0) {
      const summaryKey = pmSummaryCacheKey(project.id);
      summary = await this.singleFlight(`summary:${project.id}`, async () => {
        // 双检：等班机期间他请求已生成并落缓存 → 直取
        const again = await this.readPmiCacheJson<{ summary?: string }>(
          summaryKey,
          getProjectSummaryCachePath(project.id),
        );
        if (again?.summary?.trim()) return again.summary;
        try {
          const contractStage = project.stages.find((s) => s.stageKey === 'CONTRACT');
          const isCompleted = contractStage?.status === 'COMPLETED';
          const generated = await this.aiService.generateProjectSummary({
            project: {
              title: project.title,
              requesterName: project.requesterName,
              requesterDepartment: project.requesterDepartment,
              procurementMethod: project.procurementMethod,
              procurementCategory: project.procurementCategory,
              currentStage: project.currentStage,
              projectReason: project.projectReason,
              supplierRequirements: project.supplierRequirements,
              awardedSupplier: project.awardedSupplier || undefined,
              budgetAmount: project.budgetAmount ? Number(project.budgetAmount) : undefined,
              contractAmount: project.contractAmount ? Number(project.contractAmount) : undefined,
              expertInfo: project.expertInfo || undefined,
              biddingUnits: project.biddingUnits || undefined,
            },
            fileAnalysisResults: allFileAnalyses.map(f => ({
              fileName: f.fileName,
              stageKey: f.stageMatch,
              contentSummary: f.contentSummary,
            })),
            isCompleted,
          });
          // 简报落共享层缓存（全员此后同读这份）
          await this.writePmiCacheJson(summaryKey, { summary: generated });
          return generated;
        } catch {
          return '项目简报生成中，请稍后点击刷新。';
        }
      });
    }

    if (!summary) {
      summary = '当前还没有可供分析的项目文件内容。';
    }

    return {
      summary: {
        stageMatch: '项目简报',
        contentSummary: summary,
      },
      fileAnalyses: allFileAnalyses,
    };
  }

  /**
   * 单阶段行文件分析（含缓存，2026-11-25 抽取共享）：指纹命中直出；未命中按 objectKey
   * 增量生成缺失件。缓存 = SystemConfig 共享层（跨账号/设备/实例同读同写），键含轮次
   * （旧文件缓存无轮次维度——多轮项目两轮行互踩、指纹永不稳定、每次打开都重生成）；
   * round-1 读旧本地文件回落（懒迁移）。
   */
  private async analyzeStageFilesCached(
    project: {
      id: string;
      title: string;
      requesterName: string | null;
      requesterDepartment: string | null;
      procurementMethod: string | null;
      procurementCategory: string | null;
      currentStage: string | null;
      projectReason: string | null;
      supplierRequirements: string | null;
    },
    stage: {
      stageKey: string;
      stageName: string;
      status: string;
      round: number | null;
      attachments: Array<{
        objectKey: string;
        fileName: string;
        mimeType: string;
        fileSize: number;
        createdAt: Date;
      }>;
    },
    forceRefresh: boolean,
  ): Promise<{
    files: Array<{ objectKey: string; fileName: string; stageMatch: string; contentSummary: string }> | null;
    degraded: boolean;
  }> {
    const round = stage.round ?? 1;
    const cacheKey = pmStageAnalysisCacheKey(project.id, stage.stageKey, round);
    const legacyPath = round <= 1 ? getStageAnalysisCachePath(project.id, stage.stageKey) : undefined;
    const fingerprint = buildStageAnalysisFingerprint(stage.stageKey, stage.attachments);

    let stageFiles: Array<{
      objectKey: string;
      fileName: string;
      stageMatch: string;
      contentSummary: string;
    }> | null = null;

    const cachedByKey = new Map<string, { objectKey: string; fileName: string; stageMatch: string; contentSummary: string }>();
    if (!forceRefresh) {
      const cached = await this.readPmiCacheJson<{
        fingerprint?: string;
        files?: Array<{
          objectKey: string;
          fileName: string;
          stageMatch: string;
          contentSummary: string;
        }>;
      }>(cacheKey, legacyPath);
      if (cached && Array.isArray(cached.files)) {
        // 占位条目（历史投毒/降级批次产物）视为未覆盖：健康条目按 objectKey 复用、占位者重生成
        // （2026-11-23 缓存投毒修复——否则「AI 服务暂不可用」被 fingerprint 命中直出、永不自愈）
        const healthy = cached.files.filter((f) => !isDegradedFileAnalysis(f));
        if (cached.fingerprint === fingerprint && healthy.length === cached.files.length) {
          stageFiles = cached.files;
        } else {
          for (const f of healthy) {
            cachedByKey.set(f.objectKey, f);
          }
        }
      }
    }

    if (stageFiles) return { files: stageFiles, degraded: false };

    let stageDegraded = false;
    // Only analyze files that aren't already in the cache (incremental)
    const newAttachments = stage.attachments.filter((a) => !cachedByKey.has(a.objectKey));

    let newFileAnalyses: Array<{ objectKey: string; fileName: string; stageMatch: string; contentSummary: string }> = [];
    if (newAttachments.length > 0) {
      const newFilesWithText = await Promise.all(
        newAttachments.map(async (attachment) => {
          const extractedText = await this.attachmentExtractedText(attachment);
          return {
            objectKey: attachment.objectKey,
            fileName: attachment.fileName,
            mimeType: attachment.mimeType,
            fileSize: attachment.fileSize,
            createdAt: attachment.createdAt?.toISOString() ?? null,
            extractedText,
          };
        }),
      );

      if (newFilesWithText.length > 0) {
        const analysis = await this.aiService.analyzeProjectDetail({
          project: {
            id: project.id,
            title: project.title,
            requesterName: project.requesterName,
            requesterDepartment: project.requesterDepartment,
            procurementMethod: project.procurementMethod,
            procurementCategory: project.procurementCategory,
            currentStage: project.currentStage,
            projectReason: project.projectReason,
            supplierRequirements: project.supplierRequirements,
          },
          currentStage: {
            stageKey: stage.stageKey,
            stageName: stage.stageName,
            status: stage.status,
          },
          files: newFilesWithText,
        });

        if (analysis.degraded) {
          stageDegraded = true;
        }

        newFileAnalyses = analysis.fileAnalyses.map((file) => ({
          ...file,
          stageMatch: normalizeStageMatchText(file.stageMatch),
        }));
      }
    }

    // Merge cached (still-existing) + new analyses, preserving attachment order
    const newAnalysisByKey = new Map<string, typeof newFileAnalyses[number]>();
    for (const f of newFileAnalyses) {
      newAnalysisByKey.set(f.objectKey, f);
    }

    stageFiles = [];
    for (const attachment of stage.attachments) {
      const cached = cachedByKey.get(attachment.objectKey);
      if (cached) {
        stageFiles.push(cached);
      } else {
        const newAnalysis = newAnalysisByKey.get(attachment.objectKey);
        if (newAnalysis) {
          stageFiles.push(newAnalysis);
        }
      }
    }

    // degraded 占位不落缓存（fingerprint 固化后预热判「已覆盖」永不重试——2026-11-23 缓存投毒修复）
    if (stageFiles.length > 0 && !stageDegraded) {
      if (forceRefresh) {
        // 显式刷新=强制覆盖（用户裁定重取新内容），不走收敛
        await this.writePmiCacheJson(cacheKey, { fingerprint, files: stageFiles });
      } else {
        // create 抢占收敛：并发/跨实例同指纹先写入者为准，本次响应也采用其内容
        const adopted = await this.claimStageFilesCache(cacheKey, fingerprint, { fingerprint, files: stageFiles });
        if (adopted) stageFiles = adopted.files;
      }
    }

    return { files: stageFiles, degraded: stageDegraded };
  }

  async getProjectSummary(projectId: string) {
    const project = await this.prisma.projectManagementItem.findUnique({
      where: { id: projectId },
    });

    if (!project) {
      throw new NotFoundException('未找到对应项目。');
    }

    const summaryCachePath = getProjectSummaryCachePath(projectId);

    try {
      const cachedSummary = await this.readPmiCacheJson<{ summary?: string }>(
        pmSummaryCacheKey(projectId),
        summaryCachePath,
      );
      return { summary: cachedSummary?.summary || '暂无项目简报信息。' };
    } catch {
      return { summary: '暂无项目简报信息。' };
    }
  }

  /**
   * 终止项目详情：与归档详情同构（复用 ArchiveDetailModal），无归档 TXT——
   * 数据取实时表（终止后只读，实时即终止时点快照），附件 filePath=null（不走归档文件预览链路）。
   */
  private async buildTerminatedDetail(pmItem: any) {
    const terminatedAt = pmItem.terminatedAt as Date;
    // 项目简报（2026-11-20 对齐项目管理详情）：AI 全项目简报读 summary-*.json 缓存直出
    // （同项目管理详情「项目简报」源）；排序为 AI 简报在前、终止说明换行写在末尾，
    // 无缓存回落终止一句话简报，预热补齐后下次打开直出。
    let aiBrief = '';
    {
      const s = await this.readPmiCacheJson<{ summary?: string }>(
        pmSummaryCacheKey(pmItem.id),
        getProjectSummaryCachePath(pmItem.id),
      );
      aiBrief = typeof s?.summary === 'string' ? s.summary.trim() : '';
    }
    const terminatedLine = `项目于 ${pmItem.terminatedStage ? `「${pmItem.terminatedStage}」阶段` : ''}终止${
      terminatedAt ? `（${terminatedAt.toISOString().split('T')[0]}）` : ''
    }。终止原因：${pmItem.terminationReason ?? '未填写'}。终止后项目只读，如需继续采购请重新建立项目。`;
    const stageStatusLabel = (s: string) => (s === 'COMPLETED' ? '已完成' : s === 'IN_PROGRESS' ? '进行中' : '未开始');
    return {
      projectId: pmItem.id,
      projectTitle: pmItem.title,
      archivedAt: terminatedAt ? terminatedAt.toISOString().split('T')[0] : null,
      archiveHook: null,
      archiveDir: null,
      /** 终止时轮次（流标再采项目可能在第 N 轮终止） */
      terminatedRound: pmItem.currentRound ?? 1,
      kind: 'terminated' as const,
      basicInfo: {
        '项目编号': pmItem.projectCode ?? '',
        '申请部门': pmItem.requesterDepartment ?? '',
        '申请人': pmItem.requesterName ?? '',
        '采购方式': pmItem.procurementMethod ?? '',
        '采购类别': pmItem.procurementCategory ?? '',
        // 所属项目（2026-11-20 用户实录补齐）：终止载荷此前漏带该键，台账详情恒显 "-"
        '所属项目': pmItem.demandProject ?? '',
        '预算金额': pmItem.budgetAmount ? `${Number(pmItem.budgetAmount).toLocaleString('zh-CN')}元` : '',
        '终止日期': terminatedAt ? terminatedAt.toISOString().split('T')[0] : '',
        '终止时所在阶段': pmItem.terminatedStage ?? '',
        '终止人': pmItem.terminatedBy?.displayName ?? pmItem.terminatedBy?.username ?? '',
      },
      extractedInfo: {
        '终止原因': pmItem.terminationReason ?? '',
        '投标单位': pmItem.biddingUnits ?? '',
        '专家信息': pmItem.expertInfo ?? '',
        '中标单位': '',
        '合同金额': '',
        '经办人': pmItem.createdBy?.displayName ?? '',
      },
      // 三类分析缓存直出（2026-11-20 对齐项目管理详情，2026-11-25 转共享层）：逐文件
      // 「文件分析」（上传/查看时生成的逐文件内容摘要，按 objectKey 匹配——文件本体
      // 不可变、摘要不过期）；阶段级「步骤分析」；均为纯缓存读不跑 LLM，缺缓存的由
      // warmTerminatedStepAnalysis 后台预热、下次打开直出。
      stages: await Promise.all(pmItem.stages.map(async (stage: any, idx: number) => {
        const fileSummaryByObjectKey = new Map<string, string>();
        {
          const round = stage.round ?? 1;
          const cached = await this.readPmiCacheJson<{
            files?: Array<{ objectKey: string; contentSummary?: string }>;
          }>(
            pmStageAnalysisCacheKey(pmItem.id, stage.stageKey, round),
            round <= 1 ? getStageAnalysisCachePath(pmItem.id, stage.stageKey) : undefined,
          );
          for (const f of cached?.files ?? []) {
            if (
              typeof f.contentSummary === 'string' &&
              f.contentSummary.trim() &&
              !isDegradedFileAnalysis(f)
            ) {
              fileSummaryByObjectKey.set(f.objectKey, f.contentSummary.trim());
            }
          }
        }
        return {
          stageKey: stage.stageKey,
          stageName: stage.stageName,
          stageDirName: `${idx + 1}.${stage.stageName}`,
          round: stage.round ?? 1, // 轮次透出（流标再采适配，与 TXT 路径同构）
          status: stageStatusLabel(stage.status),
          stageAnalysis: await this.readStepAnalysisCache(pmItem.id, stage.stageKey, stage.round ?? 1),
          attachments: stage.attachments.map((att: any) => ({
            id: att.id,
            fileName: att.fileName,
            mimeType: att.mimeType,
            fileSize: att.fileSize,
            filePath: null,
            analysis: fileSummaryByObjectKey.get(att.objectKey) ?? '',
          })),
        };
      })),
      // 简报排序（2026-11-20 用户裁定）：AI 全项目简报在前，终止说明换行写在末尾
      summary: aiBrief ? `${aiBrief}\n\n${terminatedLine}` : terminatedLine,
    };
  }

  /**
   * 归档详情降级组装（TXT 缺失时）：DB 直组，与 TXT 解析同构。
   * 归档项目数据定型 → 实时即归档时点；附件 filePath=null（无归档物理文件，不可预览）。
   */
  private buildFallbackArchiveDetail(pmItem: any) {
    const stageStatusLabel = (s: string) => (s === 'COMPLETED' ? '已完成' : s === 'IN_PROGRESS' ? '进行中' : '未开始');
    return {
      projectId: pmItem.id,
      projectTitle: pmItem.title,
      archivedAt: pmItem.archivedAt ? pmItem.archivedAt.toISOString().split('T')[0] : null,
      archiveHook: pmItem.archiveHook ?? null,
      archiveDir: null,
      archivedRound: pmItem.currentRound ?? 1,
      kind: 'archived' as const,
      basicInfo: {
        '项目编号': pmItem.projectCode ?? '',
        '申请人': pmItem.requesterName ?? '',
        '申请部门': pmItem.requesterDepartment ?? '',
        '采购方式': pmItem.procurementMethod ?? '',
        '采购类别': pmItem.procurementCategory ?? '',
        // 所属项目（2026-11-20 补齐，同终止详情）：降级组装此前同样漏带
        '所属项目': pmItem.demandProject ?? '',
        '预算金额': pmItem.budgetAmount ? `${Number(pmItem.budgetAmount).toLocaleString('zh-CN')}元` : '',
        '合同编号': pmItem.contractNumber ?? pmItem.demandContractNumber ?? '',
        '部门编号': pmItem.departmentNumber ?? '',
      },
      extractedInfo: {
        '立项时间': pmItem.initiationDate ? pmItem.initiationDate.toISOString().split('T')[0] : '',
        '投标单位': pmItem.biddingUnits ?? '',
        '专家信息': pmItem.expertInfo ?? '',
        '中标单位': pmItem.awardedSupplier ?? '',
        '合同金额': pmItem.contractAmount ? `${Number(pmItem.contractAmount).toLocaleString('zh-CN')}元` : '',
      },
      stages: pmItem.stages.map((stage: any, idx: number) => ({
        stageKey: stage.stageKey,
        stageName: stage.stageName,
        stageDirName: `${idx + 1}.${stage.stageName}`,
        round: stage.round ?? 1, // 轮次透出（流标再采适配，与 TXT 路径同构）
        status: stageStatusLabel(stage.status),
        attachments: stage.attachments.map((att: any) => ({
          id: att.id,
          fileName: att.fileName,
          mimeType: att.mimeType,
          fileSize: att.fileSize,
          filePath: null,
          analysis: '',
        })),
      })),
      summary: `项目已完成归档${
        pmItem.archivedAt ? `（${pmItem.archivedAt.toISOString().split('T')[0]}）` : ''
      }。中标人：${pmItem.awardedSupplier ?? '—'}；合同金额：${
        pmItem.contractAmount ? `${Number(pmItem.contractAmount).toLocaleString('zh-CN')}元` : '—'
      }。`,
    };
  }

  /**
   * #121②：归档详情评分段——PMI→关联 BidProject（取有评标结果者；流标再采多 BP 时定位有效轮），
   * 下发 评分项定义+得分点 / 专家评分记录（含 passed——通过性项表决口径）/ 评标结果名次。
   * 前端归档弹窗「评分明细」卡片复用 handover-preview 的 ScoreSnapshotSection 渲染（数值+通过性双形态）。
   * 无关联投标项目或无评标结果（如直接采购/终止）→ null，前端不渲染该卡。
   */
  private async buildArchiveScoreDetail(pmItemId: string) {
    const bp = await this.prisma.bidProject.findFirst({
      where: { projectManagementItemId: pmItemId, evaluationResults: { some: {} } },
      orderBy: { updatedAt: 'desc' },
      select: { id: true, projectCode: true, name: true, stage: true, procurementMethod: true },
    });
    if (!bp) return null;
    const [items, records, results] = await Promise.all([
      this.prisma.bidScoreItem.findMany({
        where: { projectId: bp.id },
        orderBy: { createdAt: 'asc' },
        include: { points: { orderBy: { seq: 'asc' }, select: { id: true, name: true } } },
      }),
      this.prisma.bidScoreRecord.findMany({
        where: { scoreItem: { projectId: bp.id } },
        select: { expertId: true, supplierId: true, scoreItemId: true, score: true, passed: true },
      }),
      this.prisma.bidEvaluationResult.findMany({ where: { projectId: bp.id }, orderBy: { rank: 'asc' } }),
    ]);
    if (results.length === 0) return null;
    // Decimal → number 归一（镜像 buildEvaluationPackage 口径：JSON 序列化为字符串会撒谎给前端 number 声明）
    return {
      bidProject: bp,
      items: items.map((i) => ({
        id: i.id, name: i.name, category: i.category, maxScore: Number(i.maxScore), points: i.points,
      })),
      records: records.map((r) => ({ ...r, score: Number(r.score) })),
      results: results.map((r) => ({
        supplierId: r.supplierId, supplierName: r.supplierName, totalScore: Number(r.totalScore),
        averageScore: Number(r.averageScore), rank: r.rank, recommended: r.recommended,
        disqualified: r.disqualified, bidPrice: r.bidPrice == null ? null : Number(r.bidPrice),
      })),
    };
  }

  /**
   * 读 analyze-step 落库的步骤分析缓存（指纹键控、命中免 LLM，共享层按轮取）；
   * 未生成/损坏返回空串。终止详情载荷直出用（见 buildTerminatedDetail）。
   */
  private async readStepAnalysisCache(projectId: string, stageKey: string, round?: number): Promise<string> {
    const r = round ?? 1;
    const cached = await this.readPmiCacheJson<{ content?: string }>(
      pmStepAnalysisCacheKey(projectId, stageKey, r),
      r <= 1 ? getStepAnalysisCachePath(projectId, stageKey) : undefined,
    );
    return typeof cached?.content === 'string' ? cached.content.trim() : '';
  }

  /**
   * 终止项目分析缓存后台预热（2026-11-20「文件分析/项目简报自动加载」）：fire-and-forget——
   * ①逐文件摘要+项目简报：任一已完成阶段缺逐文件摘要或简报缓存缺失 → 一次全项目
   * analyzeProject（逐文件按 objectKey 增量生成，已有的直接复用缓存）；
   * ②阶段级步骤分析：缺缓存的已完成阶段逐个 analyze-step。
   * 台账界面零分析操作（用户裁定），内容由系统侧预生成、下次打开载荷直出。
   * 进程内 in-flight 键去重防连开重复打 LLM；失败不阻断，下次查看再触发。
   */
  private stepAnalysisWarming = new Set<string>();
  private warmTerminatedStepAnalysis(
    projectId: string,
    stages: Array<{
      stageKey: string;
      round: number | null;
      status: string;
      attachments: Array<{ objectKey: string }>;
    }>,
  ): void {
    void (async () => {
      try {
        // ①逐文件摘要覆盖检查 + 简报缓存检查 → 全项目 analyzeProject 一次补齐（共享层按轮查）
        let fileSummaryMissing = false;
        for (const st of stages) {
          if (st.status !== 'COMPLETED' || st.attachments.length === 0) continue;
          const r = st.round ?? 1;
          const cached = await this.readPmiCacheJson<{
            files?: Array<{ objectKey: string; contentSummary?: string }>;
          }>(
            pmStageAnalysisCacheKey(projectId, st.stageKey, r),
            r <= 1 ? getStageAnalysisCachePath(projectId, st.stageKey) : undefined,
          );
          // 占位条目不算覆盖（历史投毒自愈：预热仍会触发重生成）
          const covered = new Set(
            (cached?.files ?? []).filter((f) => !isDegradedFileAnalysis(f)).map((f) => f.objectKey),
          );
          if (st.attachments.some((a) => !covered.has(a.objectKey))) {
            fileSummaryMissing = true;
            break;
          }
        }
        const s = await this.readPmiCacheJson<{ summary?: string }>(
          pmSummaryCacheKey(projectId),
          getProjectSummaryCachePath(projectId),
        );
        const summaryMissing = !s?.summary?.trim();
        const fullKey = `${projectId}:full`;
        if ((fileSummaryMissing || summaryMissing) && !this.stepAnalysisWarming.has(fullKey)) {
          this.stepAnalysisWarming.add(fullKey);
          try {
            await this.analyzeProject(projectId);
          } catch (err) {
            this.logger.warn(`终止项目文件分析/简报预热失败 ${fullKey}: ${err instanceof Error ? err.message : String(err)}`);
          } finally {
            this.stepAnalysisWarming.delete(fullKey);
          }
        }
      } catch {
        // 覆盖检查自身失败：交给下次查看再试
      }
      // ②阶段级步骤分析预热
      for (const st of stages) {
        if (st.status !== 'COMPLETED' || st.attachments.length === 0) continue;
        const warmKey = `${projectId}:${st.stageKey}:${st.round ?? 1}`;
        if (this.stepAnalysisWarming.has(warmKey)) continue;
        this.stepAnalysisWarming.add(warmKey);
        void (async () => {
          try {
            const cached = await this.readStepAnalysisCache(projectId, st.stageKey, st.round ?? 1);
            if (!cached) {
              await this.analyzeStep(projectId, st.stageKey, false, st.round ?? undefined);
            }
          } catch (err) {
            this.logger.warn(`终止项目步骤分析预热失败 ${warmKey}: ${err instanceof Error ? err.message : String(err)}`);
          } finally {
            this.stepAnalysisWarming.delete(warmKey);
          }
        })();
      }
    })();
  }

  /**
   * 按归档钩子在本地归档目录（uploads/archive）下定位项目目录（审计第 2 处：封 N5-2 取件不比钩子、N5-3 取件拼附件名）。
   * 候选目录名来自 archiveDirCandidates——清洗后的在前、原标题在后（存量归档按原标题落盘），各带同名后缀；
   * 每个候选拼出目录后先确认落在归档月份目录之内。归档详情与取件共用这一个结果。
   */
  private async locateArchiveProjectDir(pmItem: { title: string; projectCode: string | null; archivedAt: Date; archiveHook: string | null }):
    Promise<{ projectDir: string; txtPath: string } | null> {
    const localArchiveBasePath = resolve(process.cwd(), 'uploads', 'archive');

    const archivedAt = pmItem.archivedAt;
    const archiveHook = pmItem.archiveHook;
    const monthStr = `${archivedAt.getFullYear()}年${String(archivedAt.getMonth() + 1).padStart(2, '0')}月`;

    const searchDirs: string[] = [];
    for (const base of archiveDirCandidates(pmItem.title, pmItem.projectCode ?? '')) {
      searchDirs.push(base);
      for (let suffix = 1; suffix < 100; suffix++) {
        searchDirs.push(`${base}（${suffix}）`);
      }
    }

    const monthDir = join(localArchiveBasePath, monthStr);
    for (const dirName of searchDirs) {
      const candidateDir = join(monthDir, dirName);
      if (!isPathInside(monthDir, candidateDir)) continue;
      const candidateTxt = join(candidateDir, '项目归档说明.txt');
      try {
        await access(candidateTxt);
        const txtContent = await readFile(candidateTxt, 'utf8');
        // If archiveHook exists, match by hook; otherwise fall back to name matching
        if (archiveHook) {
          if (!txtContent.includes(`归档标识：${archiveHook}`)) continue;
        }
        return { projectDir: candidateDir, txtPath: candidateTxt };
      } catch {
        // Directory doesn't exist, continue searching
      }
    }
    return null;
  }

  /**
   * Get archive detail for a procurement round (from archived project management item)
   * Reads and parses the archived TXT file
   */
  async getArchiveDetail(procurementRoundId: string) {
    const pmItem = await this.prisma.projectManagementItem.findFirst({
      where: { archivedProcurementRoundId: procurementRoundId },
      include: {
        stages: {
          orderBy: { stageOrder: 'asc' },
          include: { attachments: true },
        },
      },
    });

    // 终止项目详情：终止轮次无归档 TXT 链路，按 terminationSnapshot 时点的
    //    实时数据（终止后项目只读，实时即快照）组装与归档详情同构的数据，前端复用同一弹窗。
    if (!pmItem) {
      const terminatedItem = await this.prisma.projectManagementItem.findFirst({
        where: { terminatedProcurementRoundId: procurementRoundId },
        include: {
          stages: {
            orderBy: { stageOrder: 'asc' },
            include: { attachments: true },
          },
          terminatedBy: { select: { displayName: true, username: true } },
          createdBy: { select: { displayName: true, username: true } },
        },
      });
      if (terminatedItem?.status === 'TERMINATED') {
        // 后台预热缺缓存的已完成阶段（fire-and-forget，本次响应仍用现有缓存直出）
        this.warmTerminatedStepAnalysis(terminatedItem.id, terminatedItem.stages);
        return await this.buildTerminatedDetail(terminatedItem);
      }
      throw new NotFoundException('未找到对应的归档项目。');
    }

    // #121②：评分段（正常/降级两路都带；终止详情不走此路——终止≠已评审）
    const scoreDetail = await this.buildArchiveScoreDetail(pmItem.id);

    // 按归档钩子定位归档目录（与取件共用同一个定位函数；审计第 2 处）
    if (!pmItem.archivedAt) {
      throw new NotFoundException('项目尚未归档。');
    }
    const archivedAt = pmItem.archivedAt;
    const located = await this.locateArchiveProjectDir({
      title: pmItem.title, projectCode: pmItem.projectCode, archivedAt, archiveHook: pmItem.archiveHook,
    });

    if (!located) {
      // 归档 TXT 缺失（目录被清理/后台生成失败）→ 降级 DB 组装：
      // 不再硬 404——弹窗/步骤分析仍可用，逐文件 analysis 为空。补齐需重新生成归档文件。
      const fallback = this.buildFallbackArchiveDetail(pmItem);
      fallback.summary = `（归档文件缺失，以下信息由数据库组装）\n${fallback.summary}`;
      return { ...fallback, scoreDetail };
    }
    const { projectDir } = located;

    // Read and parse the TXT file
    const txtContent = await readFile(located.txtPath, 'utf8');

    // Parse the TXT content into structured data
    const parsed = parseArchiveTxt(txtContent);

    // Build file list with paths for preview

    // Create a map of parsed stage files by stage name
    const parsedStageFilesMap = new Map<string, Array<{ fileName: string; analysis: string }>>();
    for (const parsedStage of parsed.stages) {
      parsedStageFilesMap.set(parsedStage.stageName, parsedStage.files);
    }

    const stagesWithFiles = pmItem.stages.map((stage, idx) => {
      // Find matching parsed stage by name
      const parsedFiles = parsedStageFilesMap.get(stage.stageName) || [];
      const stageDir = `${idx + 1}.${stage.stageName}`;

      return {
        stageKey: stage.stageKey,
        stageName: stage.stageName,
        stageDirName: stageDir,
        // 轮次透出（2026-10-26 流标再采适配）：多轮归档项目同 stageKey 两轮各一行，
        // 前端按 round 限定 tab 唯一键/标签；目录匹配仍按 stageDirName 不受影响
        round: stage.round ?? 1,
        status: stage.status,
        attachments: stage.attachments.map((att, index) => ({
          id: att.id,
          fileName: att.fileName,
          mimeType: att.mimeType,
          fileSize: att.fileSize,
          // 归档时文件名先清洗后落盘（审计第 2 处 N5-1）：这里的路径同样用清洗后的名字
          filePath: join(projectDir, stageDir, safeFileName(att.fileName)),
          // Get analysis from parsed data, matching by index or filename
          analysis: parsedFiles[index]?.analysis || parsedFiles.find(f => f.fileName === att.fileName)?.analysis || '',
        })),
      };
    });

    // Inject department number from DB (not always in archive TXT)
    if (pmItem.departmentNumber) {
      parsed.basicInfo['部门编号'] = pmItem.departmentNumber;
    }
    // 项目编号以库内为准（TXT 生成时点早于编号改版的情况以库内三段式为准）
    if (pmItem.projectCode) {
      parsed.basicInfo['项目编号'] = pmItem.projectCode;
    }

    return {
      projectId: pmItem.id,
      projectTitle: pmItem.title,
      archivedAt: archivedAt.toISOString().split('T')[0],
      archiveHook: parsed.archiveHook || pmItem.archiveHook || null,
      archiveDir: projectDir,
      /** 归档时轮次（流标再采项目=末轮；前端进度计数/标签口径） */
      archivedRound: pmItem.currentRound ?? 1,
      basicInfo: parsed.basicInfo,
      extractedInfo: parsed.extractedInfo,
      stages: stagesWithFiles,
      summary: parsed.summary,
      scoreDetail,
    };
  }

  /**
   * Serve archive file for preview/download
   */
  async serveArchiveFile(
    procurementRoundId: string,
    stageKey: string,
    fileIndex: number,
    res: Response,
    round?: number,
  ) {
    // Find the project management item
    const pmItem = await this.prisma.projectManagementItem.findFirst({
      where: { archivedProcurementRoundId: procurementRoundId },
      include: {
        // round 消歧（2026-10-26 流标再采适配）：多轮项目同 stageKey 两轮各一行，
        // 不传 round 时 stages[0] 恒命中第 1 轮（旧行为兼容单轮）
        stages: {
          where: { stageKey, ...(round != null ? { round } : {}) },
          include: { attachments: true },
        },
      },
    });

    if (!pmItem) {
      throw new NotFoundException('未找到对应的归档项目。');
    }

    const stage = pmItem.stages[0];
    if (!stage || !stage.attachments[fileIndex]) {
      throw new NotFoundException('未找到对应的文件。');
    }

    const attachment = stage.attachments[fileIndex];
    const archivedAt = pmItem.archivedAt;
    if (!archivedAt) {
      throw new NotFoundException('项目尚未归档。');
    }

    // 按归档钩子定位归档目录（与归档详情共用同一个定位函数；审计第 2 处 N5-2）
    const located = await this.locateArchiveProjectDir({
      title: pmItem.title, projectCode: pmItem.projectCode, archivedAt, archiveHook: pmItem.archiveHook,
    });
    if (!located) {
      throw new NotFoundException('未找到归档目录。');
    }

    // 取文件：候选文件名（清洗后的在前、库里原名在后）逐个试，每个先确认落在项目目录之内
    // （审计第 2 处 N5-3：不再直接拿库里的附件名拼路径）
    const stageDirName = `${stage.stageOrder}.${stage.stageName}`;
    let filePath: string | null = null;
    for (const candidateName of archiveFileCandidates(attachment.fileName)) {
      const candidate = join(located.projectDir, stageDirName, candidateName);
      if (!isPathInside(located.projectDir, candidate)) continue;
      try {
        await access(candidate);
        filePath = candidate;
        break;
      } catch {
        // 这个名字下没有文件，试下一个
      }
    }

    if (!filePath) {
      throw new NotFoundException('未找到归档文件。');
    }

    // Set response headers
    const ext = extname(attachment.fileName).toLowerCase();
    const mimeTypes: Record<string, string> = {
      '.pdf': 'application/pdf',
      '.doc': 'application/msword',
      '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      '.xls': 'application/vnd.ms-excel',
      '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      '.txt': 'text/plain',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
    };

    const mimeType = mimeTypes[ext] || 'application/octet-stream';

    // 恒带 nosniff：浏览器不得越过给出的类型自行嗅探（审计第 2 处 N9-1）
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(attachment.fileName)}"`);

    // Stream the file
    const fileStream = createReadStream(filePath);
    fileStream.pipe(res);
  }

  /** 删除留痕列表（spec 2026-11-12 §4.5）：可见性与 list() 同构——staff=本人留痕、
   *  leader=本公司、admin=全量+companyId 筛选；deletedAt 倒序最近 200 条（彻底删除有
   *  3 年保留期前置，表常年近空，200 上限+前端本地搜索足够）。 */
  async listDeletionRecords(query: { companyId?: string }, user?: AuthenticatedUser) {
    const where: Record<string, unknown> = {};
    if (user?.role === 'leader') {
      Object.assign(where, this.companyScope.filter(await this.companyScope.resolveScope(user)));
    } else if (user?.role === 'admin') {
      Object.assign(where, this.companyScope.filter(await this.companyScope.resolveScope(user, query.companyId)));
    } else {
      where.createdById = user?.sub ?? '__no_user__';
    }

    const records = await this.prisma.projectDeletionRecord.findMany({
      where,
      orderBy: { deletedAt: 'desc' },
      take: 200,
    });
    return records.map((r) => ({ ...r, budgetAmount: r.budgetAmount === null ? null : Number(r.budgetAmount) }));
  }

  /** 项目移除（spec 2026-11-12 §9 二次收口，裁定 #4）：唯一路径=已终止卡片「移除」→
   *  立即彻底删除（内容全清）+ 移除记录（墓碑）。暂存态（moveToRecycleBin/restore）已废除。
   *  闸门：仅创建人 + 仅终态可移除 + ASIP 已导出禁删 + 投标活动防御闸（终止链路已联动
   *  流标，正常恒过）。3 年保留期闸随裁定 #4 废除。 */
  async deletePermanently(projectId: string, user?: AuthenticatedUser) {
    const project = await this.prisma.projectManagementItem.findUnique({
      where: { id: projectId },
      select: {
        id: true, status: true, createdById: true, archiveExportedAt: true, recycledAt: true,
        title: true, projectCode: true, requesterName: true, requesterDepartment: true,
        procurementMethod: true, budgetAmount: true, companyId: true, companyName: true,
        terminatedAt: true, terminationReason: true, terminatedStage: true,
        terminatedProcurementRoundId: true, terminatedById: true,
        analysisSummary: true,
      },
    });

    if (!project) {
      throw new NotFoundException('未找到对应项目。');
    }

    // Creator-only (2026-10-10 读写分级：leader/admin 对他人项目只读)
    this.assertCanManageProject(user, project, '仅项目创建人可移除该项目。');

    // 终态前置（裁定 #4）：移除只发生在已终止项目上（RECYCLED 仅存量迁移口径兜底）；
    // 进行中须先走「项目终止」、已完成是成果记录不可移除（裁定 #1 延续）。
    if (
      project.status !== PROJECT_MANAGEMENT_STATUS.TERMINATED &&
      project.status !== PROJECT_MANAGEMENT_STATUS.RECYCLED
    ) {
      throw new BadRequestException(
        project.status === PROJECT_MANAGEMENT_STATUS.ARCHIVED
          ? '已完成项目不可移除。'
          : '进行中项目请先终止后再移除。',
      );
    }

    // ASIP 已导出归档禁删（DA/T 103-2024：已移交档案平台侧禁物理删除）——3 年保留期闸
    // 已随裁定 #4 废除，此闸为归档移交的绝对红线，保留。
    if (project.archiveExportedAt) {
      throw new ConflictException(
        `该项目已于 ${project.archiveExportedAt.toLocaleDateString('zh-CN')} 导出归档信息包（DA/T 103-2024 档案保留），禁止移除。`,
      );
    }

    // 投标活动防御闸：终止链路已联动流标（ABORTED 终态），正常恒过；防数据异常时
    // PMI 消失而投标侧永卡活动态（与 completeProject/公告删除同源口径）。
    const activeBidProjects = await this.prisma.bidProject.findMany({
      where: {
        projectManagementItemId: projectId,
        stage: { in: ['DOWNLOAD', 'SUBMIT', 'OPENING', 'EVALUATING'] },
      },
      select: { name: true, stage: true },
    });
    if (activeBidProjects.length > 0) {
      const names = activeBidProjects
        .map((bp) => `「${bp.name}」(${STAGE_LABEL[bp.stage] ?? bp.stage})`)
        .join('、');
      throw new ConflictException({
        error: `关联投标项目仍在开评标流程中：${names}。请先处理投标流程（流标或归档）后再移除`,
        code: 'BID_IN_PROGRESS',
      });
    }

    // ── 留痕 + 卫生清理（spec 2026-11-12 §4.4/§5，2026-11-12）──
    // 终止人/操作人 displayName 快照（2026-11-09 裁定：username 兜底）
    const snapshotUsers = await this.prisma.user.findMany({
      where: {
        id: { in: [user?.sub, project.terminatedById].filter((x): x is string => Boolean(x)) },
      },
      select: { id: true, displayName: true, username: true },
    });
    const nameOf = (uid?: string | null) => {
      const u = snapshotUsers.find((x) => x.id === uid);
      return u?.displayName || u?.username || null;
    };

    // 项目简报快照源与详情页「项目简报」同源（getProjectSummary 的共享缓存——项目实际
    // 展示什么就存什么，2026-11-12 用户裁定：勿依赖 DB 列碰巧有值）；缓存缺失回退 DB 列
    let briefForTombstone: string | null = project.analysisSummary ?? null;
    {
      const cached = await this.readPmiCacheJson<{ summary?: string }>(
        pmSummaryCacheKey(projectId),
        getProjectSummaryCachePath(projectId),
      );
      if (cached?.summary?.trim()) briefForTombstone = cached.summary.trim();
    }

    // 连带删除的台账轮次（裁定 #2：CANCELLED 轮次随项目删除，痕迹由墓碑承载）
    const round = project.terminatedProcurementRoundId
      ? await this.prisma.procurementRound.findUnique({
          where: { id: project.terminatedProcurementRoundId },
          select: { id: true, roundNo: true, projectId: true },
        })
      : null;

    // 附件三条归属：PMI 直挂 + stage 挂（stage 删除时 Attachment 行 SetNull 存活，须显式收）+ 轮次挂
    const stageIds = await this.prisma.projectManagementStage.findMany({
      where: { projectManagementItemId: projectId },
      select: { id: true },
    });
    const attachmentWhere = {
      OR: [
        { projectManagementItemId: projectId },
        ...(stageIds.length > 0 ? [{ projectManagementStageId: { in: stageIds.map((s) => s.id) } }] : []),
        ...(round ? [{ procurementRoundId: round.id }] : []),
      ],
    };
    const attachments = await this.prisma.attachment.findMany({
      where: attachmentWhere,
      select: { objectKey: true },
    });

    await this.prisma.$transaction(async (tx) => {
      // 1. 墓碑留痕（永不可删——无删除端点）
      await tx.projectDeletionRecord.create({
        data: {
          projectId: project.id,
          title: project.title,
          projectCode: project.projectCode,
          requesterName: project.requesterName,
          requesterDepartment: project.requesterDepartment,
          procurementMethod: project.procurementMethod,
          budgetAmount: project.budgetAmount,
          companyId: project.companyId,
          companyName: project.companyName,
          createdById: project.createdById,
          terminatedAt: project.terminatedAt,
          terminationReason: project.terminationReason,
          terminatedStage: project.terminatedStage,
          terminatedByName: nameOf(project.terminatedById),
          terminatedRoundNo: round?.roundNo ?? null,
          // 终止时简报快照（2026-11-12 用户裁定：记录中展示）：与详情页同源——
          // 文件缓存优先、DB 列兜底（briefForTombstone）
          analysisSummary: briefForTombstone,
          recycledAt: project.recycledAt,
          deletedByName: nameOf(user?.sub) ?? user?.username ?? '未知',
        },
      });
      // 2. 附件行清理（AttachmentVersion 随 Attachment onDelete: Cascade）
      await tx.attachment.deleteMany({ where: attachmentWhere });
      // 3. 台账轮次连带删除（RoundParticipant 随 onDelete: Cascade）；轮次父级遗留 Project
      //    行（终止链路 upsert 所建、FK 真实存在——探针 2026-11-12 实录）无其余轮次引用时
      //    一并清理，防孤儿堆积
      if (round) {
        await tx.procurementRound.delete({ where: { id: round.id } });
        const remainingRounds = await tx.procurementRound.count({ where: { projectId: round.projectId } });
        if (remainingRounds === 0) {
          await tx.project.delete({ where: { id: round.projectId } });
        }
      }
      // 4. PMI 本体（stages/planItems/teamMembers 级联；BidProject SetNull 软摘挂——投标侧记录存活仅断链）
      await tx.projectManagementItem.delete({ where: { id: projectId } });
    });

    // 归档待办连带消解（2026-12-02）：定标/合同附件曾触发 ARCHIVE_READY 的项目被移除后，
    // 待办唯一消解出口（归档导出）不复存在——不消解即成指向已删项目的僵尸待办
    // （2026-11-30 实录：历史导入重放定标附件触发通知，导入件随后终止+移除，6 条待办永挂）
    void this.archiveFlow.resolveArchiveTodo(projectId);
    // 响应担保退还提醒同族：深链 /projects?projectId= 的登记面板随项目移除而消失，
    // 待办不可再办（stale-sweep 4f 按同口径每日兜底）
    void this.notificationService
      .resolveActionable('BOND_REFUND_DUE', `/projects?projectId=${projectId}`)
      .catch(() => {});

    // 磁盘文件 best-effort（事务已提交；失败仅留孤儿文件，与 deleteAttachment 容错口径一致）。
    // 两轨文件都交给 removeAttachmentFiles：本地路径只出自解析函数，键不在白名单的存量行不碰任何文件
    for (const att of attachments) {
      try {
        await removeAttachmentFiles(att.objectKey);
      } catch {
        // 文件可能已不存在，继续
      }
    }

    return { success: true };
  }

  async deleteAttachment(projectId: string, attachmentId: string) {
    await this.assertPmiMutable(projectId);
    const attachment = await this.prisma.attachment.findUnique({
      where: { id: attachmentId },
      select: {
        id: true,
        fileName: true,
        projectManagementItemId: true,
        objectKey: true,
        projectManagementStageId: true,
      },
    });

    if (!attachment) {
      throw new NotFoundException('未找到对应的附件。');
    }

    // 属主校验 + 旧轮内容只读闸（2026-10-26 补漏——旧轮附件不可删，见 helper 注释）
    await this.assertStageAttachmentMutable(projectId, attachment);

    // 冻结锁（2026-09-27）：已完成的 03 正式盖章版不可删除（防归档断链）
    await this.assertAttachmentNotFrozen(attachment);

    // 两轨文件交 removeAttachmentFiles（2026-12 审计第 2 处）：本地路径只出自解析函数；
    // 键不在白名单的存量行不碰任何文件，数据库行照常删——否则这种行永远删不掉
    try {
      await removeAttachmentFiles(attachment.objectKey);
    } catch (err) {
      // 文件删除是尽力而为：不让它挡住下面的数据库行删除
      this.logger.warn(`[deleteAttachment] 附件文件清理失败（行照删）: ${JSON.stringify(attachment.objectKey).slice(0, 120)} — ${(err as Error)?.message ?? err}`);
    }

    // Delete the attachment record
    await this.prisma.attachment.delete({
      where: { id: attachmentId },
    });

    // Rebuild stage analysis cache — remove only the deleted file's entry（共享层，按轮）
    if (attachment.projectManagementStageId) {
      const stage = await this.prisma.projectManagementStage.findUnique({
        where: { id: attachment.projectManagementStageId },
        select: { stageKey: true, id: true, round: true },
      });
      if (stage) {
        // 删除的是采购文件主文件——/tmp 文本缓存一并失效（防止提取继续读已删内容）
        if (stage.stageKey === 'TENDER_DOCUMENT' && isTenderMainFile(attachment.fileName)) {
          await this.invalidateTenderTextCache(projectId);
        }
        // 终结节点附件被删 → 复核归档待办（与上传侧 onTerminalAttachmentUploaded 对称；
        // 误传的定标/合同附件删掉后，触发过的「项目流程终结，待归档」随之消解）
        if (stage.stageKey === 'AWARD_DECISION' || stage.stageKey === 'CONTRACT') {
          void this.archiveFlow.onTerminalAttachmentRemoved(projectId);
        }
        const round = stage.round ?? 1;
        const cacheKey = pmStageAnalysisCacheKey(projectId, stage.stageKey, round);
        const legacyPath = round <= 1 ? getStageAnalysisCachePath(projectId, stage.stageKey) : undefined;
        const cached = await this.readPmiCacheJson<{
          fingerprint?: string;
          files?: Array<{
            objectKey: string;
            fileName: string;
            stageMatch: string;
            contentSummary: string;
          }>;
        }>(cacheKey, legacyPath);
        if (cached && Array.isArray(cached.files)) {
          const remainingFiles = cached.files.filter(
            (f) => f.objectKey !== attachment.objectKey,
          );
          if (remainingFiles.length > 0) {
            const remainingAttachments = await this.prisma.attachment.findMany({
              where: {
                projectManagementStageId: stage.id,
                id: { not: attachmentId },
              },
              select: { objectKey: true, fileSize: true, createdAt: true },
            });
            const newFingerprint = buildStageAnalysisFingerprint(
              stage.stageKey,
              remainingAttachments,
            );
            await this.writePmiCacheJson(cacheKey, { fingerprint: newFingerprint, files: remainingFiles });
          } else {
            await this.deletePmiCache(cacheKey, legacyPath);
          }
        }

        // Clear extracted info fields based on stage
        const clearData: Record<string, null> = {};
        if (stage.stageKey === 'INITIATION') {
          clearData.initiationDate = null;
        } else if (stage.stageKey === 'TENDER_DOCUMENT') {
          clearData.evaluationMethod = null;
          clearData.projectOverview = null;
          clearData.bidOpeningTime = null;
        } else if (stage.stageKey === 'EXPERT_SELECTION') {
          clearData.expertInfo = null;
          clearData.biddingUnits = null;
          clearData.awardedSupplier = null;
        } else if (stage.stageKey === 'CONTRACT') {
          clearData.contractAmount = null;
          // Only clear awardedSupplier if no award_decision stage has it
          const awardStage = await this.prisma.projectManagementStage.findFirst({
            where: { projectManagementItemId: projectId, stageKey: 'AWARD_DECISION' },
            include: { attachments: true },
          });
          if (!awardStage || awardStage.attachments.length === 0) {
            clearData.awardedSupplier = null;
          }
        }

        if (Object.keys(clearData).length > 0) {
          await this.prisma.projectManagementItem.update({
            where: { id: projectId },
            data: clearData,
          });
        }
      }
    }

    return { success: true };
  }

  /** 识别入口文件类型闸（2026-11-11 用户裁定：不再限 PDF，放开 Word/TXT）：
 *  documentParser 原生支持 pdf/docx/doc/txt——按扩展名或 MIME 双判白名单，
 *  其余类型（压缩包/可执行等）拒绝，防走错解析器 */
  private assertExtractFileKind(file: Express.Multer.File): void {
    const name = (file.originalname || '').toLowerCase();
    const byName = /\.(pdf|docx|doc|txt)$/.test(name);
    const mime = file.mimetype || '';
    const byMime =
      mime.includes('pdf') ||
      mime.includes('msword') ||
      mime.includes('officedocument.wordprocessingml') ||
      mime.includes('text/plain');
    if (!byName && !byMime) {
      throw new BadRequestException('仅支持 PDF、Word（doc/docx）、TXT 文件。');
    }
  }

  /** 《直接采购商谈报告》内容判定：提取文本（空白归一）命中 ≥3 项模板标记即认定
   *  （全 4 项为数字 docx/PDF 基线；扫描件 OCR 允许 1 项误识容错） */
  private looksLikeDirectTalkReport(text: string): boolean {
    const normalized = (text || '').replace(/\s+/g, '');
    if (!normalized) return false;
    const hits = DIRECT_TALK_REPORT_MARKERS.filter((m) => normalized.includes(m)).length;
    return hits >= 3;
  }

  /** 直接采购商谈报告闸（2026-11-19 用户裁定）：开标评标步骤附件中须存在内容为
   *  《直接采购商谈报告》的文件——逐件提取文本判定（docx/PDF 数字层/扫描 OCR），
   *  单件缺失或解析失败跳过看下一件；一件都不是才拦截。不以文件名判定。 */
  private async assertDirectTalkReportUploaded(stageId: string): Promise<void> {
    const attachments = await this.prisma.attachment.findMany({
      where: { projectManagementStageId: stageId },
      select: { fileName: true, objectKey: true, mimeType: true },
    });
    for (const att of attachments) {
      const filePath = await this.ensureAttachmentLocal(att.objectKey);
      if (!filePath) continue; // 双轨皆失（2026-11-20）：跳过该附件，维持识别流程可用
      const text = await this.extractFileText(
        filePath,
        att.mimeType,
        att.fileName,
      );
      if (this.looksLikeDirectTalkReport(text)) return;
    }
    throw new BadRequestException({
      error:
        '尚未上传《直接采购商谈报告》：请先在「开标确认 → 填写商谈报告」生成并上传（线下签字版可扫描上传 PDF），再标记本阶段完成。',
      code: 'DIRECT_TALK_REPORT_REQUIRED',
    });
  }

  private async extractFileText(
    filePath: string,
    mimeType: string,
    fileName: string,
    /** 返回文本的截长上限；默认 8000 与既有各段提取一致 */
    maxChars = 8000,
  ): Promise<string> {
    try {
      const buffer = await readFile(filePath);
      const text = await this.documentParser.parse(buffer, mimeType, fileName, undefined, { source: OCR_SOURCES.pmiAttachment });
      // 乱码率（U+FFFD 替换符占比）：pdf-parse 对部分中文 PDF 产出「长但含替换符」
      // 的文本——此前仅 <50 字符才走 OCR，这类文本长度可观被直接放行（实测
      // 项目概况入库含 「调试��正常」）。≥0.5% 视为编码失败，走 OCR 兜底。
      const garbled = (text.match(/\uFFFD/g) || []).length;
      const garbledRatio = garbled / Math.max(1, text.length);
      // If text extraction yielded meaningful content, return it
      if (text.trim().length > 50 && garbledRatio < 0.005) {
        return text.slice(0, maxChars);
      }
      // Text too sparse or garbled — fall back to OCR
      if (garbledRatio >= 0.005) {
        this.logger.log(`Text from ${fileName} garbled (${(garbledRatio * 100).toFixed(2)}% U+FFFD, ${garbled} chars), trying OCR fallback`);
      } else {
        this.logger.log(`Text too sparse from ${fileName} (${text.trim().length} chars), trying OCR fallback`);
      }
      const ocrText = await this.documentParser.parseWithOcr(buffer, mimeType, fileName, undefined, { source: OCR_SOURCES.pmiAttachment });
      const ocrGarbledRatio = (ocrText.match(/\uFFFD/g) || []).length / Math.max(1, ocrText.length);
      if (ocrText.trim().length > text.trim().length && ocrGarbledRatio <= garbledRatio) {
        return ocrText.slice(0, maxChars);
      }
      return text.slice(0, maxChars);
    } catch (error) {
      this.logger.error(`Failed to extract text from ${fileName}:`, error);
      // Last resort: try OCR even on parse failure
      try {
        const buffer = await readFile(filePath);
        const ocrText = await this.documentParser.parseWithOcr(buffer, mimeType, fileName, undefined, { source: OCR_SOURCES.pmiAttachment });
        return ocrText.slice(0, maxChars);
      } catch {
        return '';
      }
    }
  }

  private async extractFileTextWithOcr(
    buffer: Buffer,
    mimeType: string,
    fileName: string,
  ): Promise<string> {
    try {
      const text = await this.documentParser.parseWithOcr(buffer, mimeType, fileName, undefined, { source: OCR_SOURCES.pmiAttachment });
      return text.slice(0, 8000);
    } catch (error) {
      this.logger.error(`Failed to extract text with OCR from ${fileName}:`, error);
      return '';
    }
  }

  /** 双轨提取（2026-11-20）：本地 miss 回退 MinIO 副本；双失返回空串（维持静默降级语义）。 */
  private async attachmentExtractedText(attachment: {
    objectKey: string;
    mimeType: string | null;
    fileName: string;
  }): Promise<string> {
    const buffer = await readAttachmentBuffer(attachment.objectKey);
    if (!buffer) {
      this.logger.warn(`[attachmentExtractedText] 附件双轨皆失，文本提取为空: ${attachment.objectKey}`);
      return '';
    }
    return this.extractFileTextWithOcr(buffer, attachment.mimeType ?? '', attachment.fileName);
  }

  private normalizeInitiationText(text: string) {
    return text
      .replace(/\r/g, '\n')
      .replace(/需求申请\s*人/g, '需求申请人')
      .replace(/申请采购\s*事项名称/g, '申请采购事项名称')
      .replace(/申请立项\s*事由/g, '申请立项事由')
      .replace(/对供方的\s*主要要求/g, '对供方的主要要求')
      .replace(/采购预算\s*价格\(元\)/g, '采购预算价格(元)')
      .replace(/拟采购方\s*式/g, '拟采购方式')
      .replace(/采购组织\s*形式/g, '采购组织形式')
      .replace(/是否属于\s*年度预算/g, '是否属于年度预算');
  }

  private collectSection(lines: string[], label: string, stopLabels: string[]) {
    const startIndex = lines.findIndex((line) => line.includes(label));
    if (startIndex < 0) {
      return [];
    }

    const values: string[] = [];
    for (let index = startIndex + 1; index < lines.length; index += 1) {
      const line = lines[index];
      if (stopLabels.some((stopLabel) => line.includes(stopLabel))) {
        break;
      }
      values.push(line);
    }
    return values;
  }

  // 「采购文件获取时间」提取三件套（正则/AI 提取/AI 归一化）已随字段退役删除
  // （2026-11-20 用户裁定：采购文件获取时间概念整体下线，公示期限改「发布时+N 天」快捷件）。
  // 同源孤儿方法 actInlineValue（原 extractInlineValue 被 HEAD 既有编辑损伤截名、零调用方）一并清理。

  private findFollowingValue(
    lines: string[],
    label: string,
    stopLabels: string[],
  ) {
    const section = this.collectSection(lines, label, stopLabels);
    return section.find((line) => !isLabelLine(line)) ?? '';
  }

  private findRequesterNameFromLayout(lines: string[]) {
    // Look for pattern: short name (2-4 chars) followed by department line
    for (let i = 0; i < lines.length - 1; i++) {
      const currentLine = lines[i];
      const nextLine = lines[i + 1];
      // Skip if current line is a label
      if (
        currentLine.includes('需求申请') ||
        currentLine.includes('申请人') ||
        currentLine.includes('采购') ||
        currentLine.includes('审核') ||
        currentLine.includes('其他') ||
        currentLine.includes('意见')
      ) {
        continue;
      }
      // Name is typically 2-4 Chinese characters, followed by a department line
      if (
        currentLine.length >= 2 &&
        currentLine.length <= 10 &&
        /^[一-龥]+$/.test(currentLine) &&
        (nextLine.includes('分院') ||
          nextLine.includes('部门') ||
          nextLine.includes('公司'))
      ) {
        return currentLine;
      }
    }
    return '';
  }

  private findRequesterDepartmentFromLayout(lines: string[]) {
    // Find requester name first, then get department from next line
    for (let i = 0; i < lines.length - 1; i++) {
      const currentLine = lines[i];
      const nextLine = lines[i + 1];
      // Skip if current line is a label
      if (
        currentLine.includes('需求申请') ||
        currentLine.includes('申请人') ||
        currentLine.includes('采购') ||
        currentLine.includes('审核') ||
        currentLine.includes('其他') ||
        currentLine.includes('意见')
      ) {
        continue;
      }
      // Name is typically 2-4 Chinese characters, followed by a department line
      if (
        currentLine.length >= 2 &&
        currentLine.length <= 10 &&
        /^[一-龥]+$/.test(currentLine) &&
        (nextLine.includes('分院') ||
          nextLine.includes('部门') ||
          nextLine.includes('公司'))
      ) {
        const deptLine = nextLine;
        const subDeptLine = lines[i + 2] || '';
        // Check if next line is a sub-department like "综合室" or "地质室"
        if (
          subDeptLine.length <= 10 &&
          subDeptLine.length >= 2 &&
          (subDeptLine.includes('室') || subDeptLine.includes('部')) &&
          !subDeptLine.includes('分院') &&
          !subDeptLine.includes('采购') &&
          !/^1[.、]/.test(subDeptLine)
        ) {
          return deptLine + ' ' + subDeptLine;
        }
        return deptLine;
      }
    }
    return '';
  }

  private findValueAfterAnchor(
    lines: string[],
    anchor: string,
    candidates: string[],
  ) {
    const startIndex = lines.findIndex((line) => line.includes(anchor));
    if (startIndex < 0) {
      return '';
    }

    for (let index = startIndex + 1; index < lines.length; index += 1) {
      const candidate = candidates.find((item) => lines[index].includes(item));
      if (candidate) {
        return candidate;
      }
    }

    return '';
  }

  private findConfirmedValueAfterAnchor(
    lines: string[],
    anchor: string,
    candidates: string[],
  ) {
    const startIndex = lines.findIndex((line) => line.includes(anchor));
    if (startIndex < 0) {
      return '';
    }

    const matches: string[] = [];
    for (let index = startIndex + 1; index < lines.length; index += 1) {
      const candidate = candidates.find((item) => lines[index].includes(item));
      if (candidate && !matches.includes(candidate)) {
        matches.push(candidate);
      }
      if (matches.length > 1) {
        return '';
      }
    }

    return matches[0] ?? '';
  }

  private findAnnualBudgetFlag(lines: string[]) {
    const startIndex = lines.findIndex((line) =>
      line.includes('是否属于年度预算'),
    );
    if (startIndex < 0) {
      return false;
    }

    const endIndex = lines.findIndex(
      (line, index) => index > startIndex && line.includes('流转意见'),
    );
    const section = lines.slice(
      startIndex + 1,
      endIndex > startIndex ? endIndex : startIndex + 35,
    );
    return section.includes('是');
  }

  private findExactValueAfterAnchor(
    lines: string[],
    anchor: string,
    candidates: string[],
  ) {
    const startIndex = lines.findIndex((line) => line.includes(anchor));
    if (startIndex < 0) {
      return '';
    }

    for (let index = startIndex + 1; index < lines.length; index += 1) {
      if (candidates.includes(lines[index])) {
        return lines[index];
      }
    }

    return '';
  }

  private findSupplierRequirementsFromLayout(lines: string[]) {
    // Strategy 1: Look for supplier requirements after requester info
    // Find requester info pattern: name followed by department (e.g., "戴金旅" then "测绘分院/测绘分院")
    let requesterInfoEndIndex = -1;
    for (let i = 0; i < lines.length - 2; i++) {
      const currentLine = lines[i];
      const nextLine = lines[i + 1];
      // Skip if current line is a label
      if (
        currentLine.includes('需求申请') ||
        currentLine.includes('申请人') ||
        currentLine.includes('采购') ||
        currentLine.includes('审核') ||
        currentLine.includes('其他') ||
        currentLine.includes('意见')
      ) {
        continue;
      }
      // Name is typically 2-4 Chinese characters, followed by a department line
      if (
        currentLine.length >= 2 &&
        currentLine.length <= 10 &&
        /^[一-龥]+$/.test(currentLine) &&
        (nextLine.includes('分院') ||
          nextLine.includes('部门') ||
          nextLine.includes('公司'))
      ) {
        requesterInfoEndIndex = i + 2; // After name and department
        // Check if there's a third line like "综合室" or "地质室"
        const thirdLine = lines[i + 2] || '';
        if (
          thirdLine.length <= 10 &&
          thirdLine.length >= 2 &&
          (thirdLine.includes('室') || thirdLine.includes('部')) &&
          !thirdLine.includes('分院') &&
          !thirdLine.includes('采购') &&
          !/^1[.、]/.test(thirdLine)
        ) {
          requesterInfoEndIndex = i + 3;
        }
        break;
      }
    }

    if (requesterInfoEndIndex >= 0) {
      // Look for requirement content starting with "1." or "1、" after requester info
      const searchEndIndex = lines.findIndex(
        (line, index) =>
          index > requesterInfoEndIndex && KNOWN_CATEGORIES.includes(line),
      );
      const endIdx =
        searchEndIndex > requesterInfoEndIndex ? searchEndIndex : lines.length;

      for (let i = requesterInfoEndIndex; i < endIdx; i++) {
        const line = lines[i].trim();
        if (/^1[.、]/.test(line)) {
          const requirementLines: string[] = [];
          for (let j = i; j < endIdx; j++) {
            const currentLine = lines[j].trim();
            if (
              KNOWN_CATEGORIES.includes(currentLine) ||
              currentLine.startsWith('2025/') ||
              currentLine.includes('采购立项申请表')
            ) {
              break;
            }
            requirementLines.push(currentLine);
          }
          if (requirementLines.length > 0) {
            return requirementLines.join('\n').trim();
          }
          break;
        }
      }
    }

    // Strategy 2: Look for requirements after "拟采购方式" section (fallback for first PDF pattern)
    const procurementMethodIndex = lines.findIndex(
      (line) => line.includes('拟采购方') || line.includes('采购方式'),
    );

    if (procurementMethodIndex >= 0) {
      const methodOptionsIndex = lines.findIndex(
        (line, index) =>
          index > procurementMethodIndex &&
          (line.includes('公开招标') ||
            line.includes('邀请招标') ||
            line.includes('谈判采购')),
      );

      const searchEnd =
        methodOptionsIndex > 0 ? methodOptionsIndex : lines.length;

      for (let i = procurementMethodIndex + 1; i < searchEnd; i++) {
        const line = lines[i];
        if (/^1[.、]/.test(line.trim())) {
          const requirementLines: string[] = [];
          for (let j = i; j < searchEnd; j++) {
            const currentLine = lines[j].trim();
            if (
              currentLine.includes('公开招标') ||
              currentLine === '其他' ||
              currentLine.startsWith('2025/') ||
              currentLine.includes('采购组织形式')
            ) {
              break;
            }
            requirementLines.push(currentLine);
          }
          if (requirementLines.length > 0) {
            return requirementLines.join('\n').trim();
          }
          break;
        }
      }
    }

    return '';
  }

  /**
   * 从采购文件正文中提取开标/投标截止/商谈时间。procurementMethod 用于适配不同采购方式的时间表述。
   * 2026-12-16 起非招标文书（公告与采购文件同）的时间行标签为「开启时间」——占位符填的仍是开标时间
   * （平台投标截止比开标早 10 分钟，不写「提交响应文件截止时间」）；直接采购 2026-12-14 起模板标签为
   * 「递交截止及商谈时间」「商谈时间」。旧标签（开标时间、递交和谈判时间等）全保留，正则新旧都认。
   */
  private extractBidOpeningTimeFromText(text: string, procurementMethod?: string): string | null {
    const isDirect = procurementMethod === '直接采购';
    const isNegotiationOrInquiry = procurementMethod === '谈判采购' || procurementMethod === '询比采购';

    // 直接采购：2026-12-14 起模板标签为「递交截止及商谈时间」「商谈时间」（2026-09-09～12-14 为「开标时间」，
    // 更早为「递交和谈判时间」——「谈判」改「商谈」以与谈判采购区隔），正则新旧标签都认，存量文档仍要解析；
    // 2026-12-16 起非招标文书通用标签「开启时间」也认（直接采购公告经单模板出此标签的情形）
    // 非直接采购：谈判/询比/竞价 2026-12-16 起模板时间行为「开启时间：{{开标时间}}」，招标两份仍是「开标时间」；
    // 更早的"递交及谈判时间"、"响应截止及谈判时间"等保留
    const patterns: RegExp[] = isDirect
      ? [
          /开启时间[：:]\s*(\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日[\s\d:时分]*)/,
          /递交截止及商谈时间[：:]\s*(\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日[\s\d:时分]*)/,
          /商谈时间[：:]\s*(\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日[\s\d:时分]*)/,
          /开标时间[：:]\s*(\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日[\s\d:时分]*)/,
          /递交[及和]谈判时间[：:]\s*(\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日[\s\d:时分]*)/,
          /谈判时间[：:]\s*(\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日[\s\d:时分]*)/,
          /递交时间[：:]\s*(\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日[\s\d:时分]*)/,
          /响应文件[^。\n]{0,8}递交[及和]谈判[^。\n]{0,8}[：:]\s*(\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日[\s\d:时分]*)/,
          // 兜底：在文本中找"递交"+"谈判"附近的时间
          /递交[^。\n]{0,30}谈判[^。\n]{0,10}[：:]{0,1}\s*(\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日[\s\d:时分]*)/,
        ]
      : [
          /开启时间[：:]\s*(\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日[\s\d:时分]*)/,
          /开标时间[：:]\s*(\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日[\s\d:时分]*)/,
          /投标截止时间[：:]\s*(\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日[\s\d:时分]*)/,
          /响应文件[^。]{0,6}截止时间[：:]\s*(\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日[\s\d:时分]*)/,
          /提交[^。]{0,10}截止[：:]\s*(\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日[\s\d:时分]*)/,
          /投标截止[：:]\s*(\d{4}\s*[年月]\s*\d{1,2}\s*[月]\s*\d{1,2}\s*日[\s\d:时分]*)/,
        ];

    for (const pattern of patterns) {
      const match = text.match(pattern);
      if (match?.[1]) {
        return match[1].replace(/\s+/g, '');
      }
    }

    // Fallbacks: 适配不同采购方式的关键词（2026-12-16 起三段开头都补「开启时间」——非招标文书通用标签；
    // 直接采购 2026-12-14 起模板标签为「递交截止及商谈时间」「商谈时间」，原「开标时间」「递交和谈判时间」新旧都认）
    const timeKeywords = isDirect
      ? '开启时间|递交截止及商谈时间|商谈时间|开标时间|递交和谈判时间|递交及谈判时间|谈判时间|递交时间'
      : (isNegotiationOrInquiry
        ? '开启时间|递交[及和]谈判|谈判时间|递交时间|开标时间|投标截止|响应文件提交截止'
        : '开启时间|开标时间|投标截止时间|响应文件提交截止时间');

    // Fallback 1: standalone date pattern near time keyword
    const contextMatch = text.match(new RegExp(`(${timeKeywords})[：:][^。\\n]{0,50}`));
    if (contextMatch) {
      const dateMatch = contextMatch[0].match(/(\d{4}\s*[年月]\s*\d{1,2}\s*[月]\s*\d{1,2}\s*日)/);
      if (dateMatch?.[1]) return dateMatch[1].replace(/\s+/g, '');
    }

    // Fallback 2: 时间关键词附近 80 字符窗口内找日期+时分
    const looserMatch = text.match(new RegExp(`(?:${timeKeywords})[^\\n]{0,40}?(\\d{4}\\s*年\\s*\\d{1,2}\\s*月\\s*\\d{1,2}\\s*日\\s*\\d{1,2}[：:]\\d{2})`));
    if (looserMatch?.[1]) return looserMatch[1].replace(/\s+/g, '');

    // Fallback 3: 含时间关键词的行 + 相邻行的日期
    const lines = text.split('\n');
    const keywordList = timeKeywords.split('|');
    for (let i = 0; i < lines.length; i++) {
      if (keywordList.some(kw => lines[i].includes(kw))) {
        for (let j = i; j < Math.min(lines.length, i + 3); j++) {
          const dm = lines[j].match(/(\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日(?:\s*\d{1,2}[：:]\d{2})?)/);
          if (dm?.[1]) return dm[1].replace(/\s+/g, '');
        }
      }
    }

    return null;
  }

  /**
   * 从采购文件正文中提取"采购文件获取时间"（供应商可获取采购文件的时间窗口）。
   * 常见表述：采购文件获取时间 / 文件获取时间 / 领取时间 / 报名及文件获取，
   * 取值通常是日期或日期区间（如"2026年8月1日至8月5日"）。精确匹配失败时回退到标签附近窗口。
   */

  /** 最小限度优化：仅修正标点符号和语言不一致，不改变内容、不改编句子结构。 */
  private async aiMinimalPolish(text: string): Promise<string> {
    if (!text || text.length < 10) return text;
    try {
      const systemPrompt =
        '你是一位资深公文校对员。对以下文本进行最小限度的修正：' +
        '仅更正标点符号错误（中英文标点混用、缺失顿号/句号等）、' +
        '纠正语序不通顺或语法小错误，以及将不合适的用词调整为更正式、更准确的表达。' +
        '不得添加、删除或改写任何实质性内容，不得改变段落结构，不得增加任何解释或说明。' +
        '直接输出修正后的文本。';
      // 预算上限：v4-flash 为推理模型，默认 180s 超时×2 重试会让左栏「AI 提取」
      // 转圈十几分钟无反馈；此处收紧为 60s×1 重试（输出 ≤500 字，2048 token 充裕）
      const result = await this.aiService.chat(systemPrompt, text, 0.2, undefined, undefined, {
        maxTokens: 2048, timeoutMs: 60_000, retries: 1,
      });
      if (result && result.trim().length >= text.length * 0.6) {
        return result.trim();
      }
      return text;
    } catch {
      return text; // AI 不可用时直接返回原文
    }
  }

  /**
   * 规范化开标时间：统一为"YYYY年M月D日H:MM"格式（24小时制）。
   * 保留原文时分；若无时分，含"下午/午后"线索补 14:00，否则补 9:00。
   */
  /** AI 从采购文件文本中提取「开标时间」（规则/关键词提取失败时的兜底）。
   *  文档标签随采购方式各异（开标时间/递交和谈判时间/投标截止时间等），规则覆盖不全时由此兜底。 */
  private async aiExtractBidOpeningTime(text: string): Promise<string | null> {
    try {
      const systemPrompt =
        '从以下采购文件文本中提取"开标时间"（开标/递交响应文件/谈判开始的具体日期时间，字段名可能是"开标时间""递交和谈判时间""投标截止时间"等），' +
        '必须保留日期与时分（如09:00、14:00）。只输出一个日期时间（如"2026年9月20日14:00"），不要其他说明。' +
        '如果文本中没有该信息，输出"无"。';
      const result = await this.aiService.chat(systemPrompt, text.slice(0, 4000), 0.1, undefined, undefined, {
        maxTokens: 512, timeoutMs: 30_000, retries: 1,
      });
      const cleaned = result?.trim();
      if (cleaned && cleaned !== '无' && /\d{4}年/.test(cleaned)) {
        return cleaned;
      }
      return null;
    } catch {
      return null;
    }
  }

  private async aiNormalizeBidOpeningTime(text: string): Promise<string> {
    if (!text) return text;
    try {
      const systemPrompt =
        '你是开标时间规范化助手。把输入的开标时间文本规范化为"YYYY年M月D日H:MM"格式（24小时制，分钟两位）。' +
        '规则：① 保留原文的日期与时分；② 若原文只有日期没有具体时分，按线索补全：含"下午/午后"补 14:00、含"上午"补 9:00、无线索默认补 9:00；' +
        '③ 把"X时X分""X点X分"统一为"H:MM"；④ 直接输出规范化结果，不要解释、引号或前后缀。' +
        '示例：输入"2026年7月25日"→"2026年7月25日9:00"；输入"2026.7.25 下午两点"→"2026年7月25日14:00"；输入"2026-07-25 14:00"→"2026年7月25日14:00"。';
      const result = await this.aiService.chat(systemPrompt, text, 0.2, undefined, undefined, {
        maxTokens: 512, timeoutMs: 30_000, retries: 1,
      });
      const cleaned = result?.trim().replace(/^["'"，。.\s]+|["'"，。.\s]+$/g, '');
      if (cleaned && /\d{4}年\d{1,2}月\d{1,2}日\s*\d{1,2}:\d{2}/.test(cleaned)) {
        return cleaned.replace(/\s+/g, '');
      }
      return text; // AI 输出不合格式时回退原文
    } catch {
      return text;
    }
  }

  /** AI 从采购文件文本中提取"项目概况/采购内容"（正则/关键词提取失败时的兜底）。
   *  procurementMethod 用于适配不同采购方式的段落结构。 */
  /** 公告字段 AI 提取（2026-12-07 变更弹窗）：工期要求/供应商资格条件及采购文件获取（栏目名
   *  2026-12-14 按术语基线第 8 节改名，原「报名方式及条件」——提示词两个名字都认，存量文档照旧提得出）
   *  ——散文段落 AI 直提，无稳定正则；口径同 aiExtractProjectOverview（"无"→null、长度硬闸、60s×1 重试） */
  private async aiExtractAnnouncementField(
    text: string,
    field: 'scheduleRequirements' | 'registrationMethod',
  ): Promise<string | null> {
    try {
      const systemPrompt = field === 'scheduleRequirements'
        ? '从以下采购文件文本中提取工期/供货期限/服务期限/交货期要求，' +
          '只写期限本身（如"自合同签订之日起60日内完成供货、安装调试及操作培训"或起止日期区间），' +
          '用一两句话完整转述，保留天数、日期等关键数字，不改写、不引申。' +
          '不要输出章节编号或标题，不要添加解释。如果文本中没有明确的期限要求，输出"无"。'
        : '从以下采购文件文本中提取"供应商资格条件及采购文件获取"（即供应商的资格条件，以及获取采购文件、' +
          '参与采购的方式；存量文档里这一栏可能叫"报名方式及条件"或"报名方式及报名条件"），' +
          '内容涵盖：如何获取采购文件、需满足的资格条件、需提交的资料等；' +
          '按原文实质完整转述为一段话（80-200字），不逐字照抄条款编号，不添加解释或评价。' +
          '如果文本中没有资格条件及采购文件获取的内容，输出"无"。';
      const result = await this.aiService.chat(systemPrompt, text.slice(0, 8000), 0.2, undefined, undefined, {
        maxTokens: 2048, timeoutMs: 60_000, retries: 1,
      });
      const cleaned = result?.trim();
      if (cleaned && cleaned !== '无' && cleaned.length >= 5) {
        return cleaned.slice(0, 600);
      }
      return null;
    } catch {
      return null;
    }
  }

  private async aiExtractProjectOverview(text: string, procurementMethod?: string): Promise<string | null> {
    try {
      const isDirect = procurementMethod === '直接采购';
      const isNegotiationOrInquiry = procurementMethod === '谈判采购' || procurementMethod === '询比采购';
      const systemPrompt = isDirect
        ? '从以下直接采购文件文本中提取"采购内容"部分的实质描述，' +
          '限定范围：仅提取采购标的名称、规格型号、数量、技术参数等描述"买什么"的信息。' +
          '严格排除以下内容："供应商资格要求""商务要求""技术要求""供货要求""验收标准""付款条件""合同条款"以及任何对供方的资质/业绩/能力门槛要求。' +
          '将提取到的实质内容概括改写为80-200字的简介：一两句话点明采购事项，核心采购内容（标的/品类/数量级）可写但只作概括，不逐项罗列参数、型号、批次清单，不整段照抄原文。不要保留章节编号、不要输出"采购内容"标题本身、不要添加解释或评价。' +
          '如果文本中没有实质性的采购内容描述，输出"无"。'
        : isNegotiationOrInquiry
          ? '从以下采购文件文本中提取"采购内容/采购需求"部分的实质描述，' +
            '限定范围：仅提取采购标的名称、规格、数量、质量要求等描述"买什么"的信息。' +
            '严格排除："供应商资格条件""商务条款""技术门槛""供货期限""验收方式""付款方式"以及对供方的资质要求。' +
            '将提取到的实质内容概括改写为80-200字的简介：一两句话点明采购事项，核心采购内容（标的/品类/数量级）可写但只作概括，不逐项罗列参数、型号、批次清单，不整段照抄原文。不要保留章节编号、不要输出标题、不要添加解释或评价。' +
            '如果文本中没有实质性的采购内容描述，输出"无"。'
          : '从以下采购文件文本中提取"项目概况"部分的实质描述，' +
            '限定范围：仅提取项目背景、采购范围、建设规模、采购标的等描述"买什么/建什么"的信息。' +
            '严格排除："投标人资格要求""供应商资格条件""技术规格要求""商务条款""评审办法"以及任何对投标方的资质/业绩门槛。' +
            '将提取到的实质内容概括改写为80-200字的简介：一两句话点明项目背景与采购事项，核心采购内容（标的/品类/规模）可写但只作概括，不逐项罗列参数、型号、批次清单，不整段照抄原文。不要保留章节编号、不要输出"项目概况"标题本身、不要添加解释或评价。' +
            '如果文本中没有项目概况内容，输出"无"。';
      // 预算上限：8k 字输入对推理型模型属重负载，默认 180s×2 重试会让「AI 提取项目概况」
      // 长时间转圈无反馈；60s×1 重试 + 2048 token（输出 80-200 字概括，思维链另有余量）
      const result = await this.aiService.chat(systemPrompt, text.slice(0, 8000), 0.2, undefined, undefined, {
        maxTokens: 2048, timeoutMs: 60_000, retries: 1,
      });
      const cleaned = result?.trim();
      if (cleaned && cleaned !== '无' && cleaned.length >= 20) {
        // 出口硬闸：prompt 字数约束是软约束，模型超长输出兜底截断（2026-10-16 稳健性加固）
        return capOverviewLength(cleaned);
      }
      return null;
    } catch {
      return null;
    }
  }


  /**
   * 读取项目管理阶段附件文本：本地优先，缺失时回退对象存储副本（兼容容器重建后只剩副本的附件）。
   * 路径只出自 ensureAttachmentLocal——它经 resolveLocalAttachmentPath 过白名单；键不在白名单内时抛 400，
   * 不再按原始全键去对象存储取（2026-12 审计第 2 处：此前那一步桶内任意对象都读得出）。
   * 调用点（分析与归档）都包着 try/catch，遇到这种键只跳过这一个文件。
   */

  private async readAttachmentText(objectKey: string, mimeType?: string | null, fileName?: string): Promise<string> {
    const localPath = await this.ensureAttachmentLocal(objectKey);
    if (!localPath) {
      throw new NotFoundException({
        error: '附件文件缺失（本地与对象存储均未找到）',
        code: 'ATTACHMENT_FILE_MISSING',
      });
    }
    const storedName = objectKey.split('/').pop() ?? objectKey;
    const buffer = await readFile(localPath);
    // 出口剔除替换符（2026-10-15 公告乱码实录）：解析器偶发产出含 U+FFFD 的文本，
    // 直接落 text 缓存后每次提取都带着乱码进字段/公告
    return stripMojibake(await this.documentParser.parse(buffer, mimeType ?? '', fileName ?? storedName, undefined, { source: OCR_SOURCES.pmiAttachment }));
  }

  private async persistUploadedFile(
    file: Express.Multer.File,
    prefix: string,
    uploadedById?: string,
  ) {
    const uploadDir = getUploadDir();
    await mkdir(uploadDir, { recursive: true });

    const normalizedFileName = normalizeUploadedFileName(
      file.originalname,
    );
    const storedFileName = `${Date.now()}-${prefix}-${sanitizeFileName(normalizedFileName)}`;
    const absolutePath = resolve(uploadDir, storedFileName);

    await writeFile(absolutePath, file.buffer);

    const attachment = {
      fileName: normalizedFileName,
      objectKey: `project-management/${storedFileName}`,
      mimeType: file.mimetype,
      fileSize: file.size,
      uploadedById,
      sha256: createHash('sha256').update(file.buffer).digest('hex'),
    } satisfies StoredAttachment;

    // 双轨制（2026-11-20）：本地主轨写成功后 best-effort 落 MinIO 副本，失败不阻断
    const copied = await writeAttachmentCopy(attachment.objectKey, file.buffer, file.mimetype);
    if (!copied) {
      this.logger.warn(`[persistUploadedFile] MinIO 副本失败（不阻断）: ${attachment.objectKey}`);
    }

    return { absolutePath, attachment };
  }

  async getProjectAttributions(user?: AuthenticatedUser, requestedCompanyId?: string) {
    // 0. 公司隔离（2026-10-27 用户裁定：项目归属不同公司不互通）——归属库由 PMI 聚合
    //    派生，隔离在聚合源上注入（数据库层过滤，非全量算完再减）；admin 默认全量、
    //    ?companyId= 过滤，非 admin 强制本人公司（写侧天然隔离：归属随 PMI.companyId 落快照）
    const scopeWhere = this.companyScope.filter(
      await this.companyScope.resolveScope(user, requestedCompanyId),
    );
    // 1. 全量项目聚合（2026-10-23 用户口径：确认归属即入库——原只聚 ARCHIVED，
    //    新建项目的归属永不进库，后续创建下拉里只剩「其他」）
    const archivedProjects = await this.prisma.projectManagementItem.findMany({
      where: {
        demandProject: { not: null },
        // 回收站/已终止项目不入库不计数（回收站=已删除归属污染选项；已终止=2026-11-16
        // 用户裁定「计数不计入已终止的项目」——终止项目不再贡献使用次数）
        status: { notIn: ['RECYCLED', 'TERMINATED'] },
        ...scopeWhere,
      },
      select: {
        demandProject: true,
        demandContractNumber: true,
        contractNumber: true,
      },
    });

    // 2. 聚合统计：按项目归属分组，计算使用次数，取最常用的合同编号
    const attributionMap = new Map<string, { count: number; contractNumber: string | null }>();

    for (const project of archivedProjects) {
      if (!project.demandProject) continue;
      const effectiveContractNumber = project.contractNumber || project.demandContractNumber;
      const existing = attributionMap.get(project.demandProject);
      if (existing) {
        existing.count++;
        // 保留非空的合同编号
        if (!existing.contractNumber && effectiveContractNumber) {
          existing.contractNumber = effectiveContractNumber;
        }
      } else {
        attributionMap.set(project.demandProject, {
          count: 1,
          contractNumber: effectiveContractNumber,
        });
      }
    }

    // 3. 转换为数组并按使用次数降序排序
    const result = Array.from(attributionMap.entries())
      .map(([name, data]) => ({
        name,
        contractNumber: data.contractNumber,
        usageCount: data.count,
      }))
      .sort((a, b) => b.usageCount - a.usageCount);

    return result;
  }

  /** 全项目同文件查重（2026-11-26 用户需求）：按内容 sha256 比对本项目已上传的全部附件
   *  （跨步骤/轮次，非仅名称相同）。新上传行建行时已落指纹；存量行懒回填（本地主轨→
   *  MinIO 副本物化后计算，回填失败/文件缺失跳过——无法核验不当重复）。只读，不动可变性。 */
  async checkDuplicateAttachments(
    projectId: string,
    sha256s: string[],
  ): Promise<
    Array<{
      sha256: string;
      duplicates: Array<{
        id: string;
        fileName: string;
        stageKey: string | null;
        stageName: string | null;
        round: number | null;
        createdAt: Date;
      }>;
    }>
  > {
    const attachments = await this.prisma.attachment.findMany({
      where: {
        OR: [
          { projectManagementItemId: projectId },
          { projectManagementStage: { projectManagementItemId: projectId } },
        ],
      },
      select: {
        id: true,
        fileName: true,
        objectKey: true,
        sha256: true,
        createdAt: true,
        projectManagementStage: { select: { stageKey: true, stageName: true, round: true } },
      },
    });
    const wanted = new Set(sha256s);
    const byHash = new Map<
      string,
      Array<{ id: string; fileName: string; stageKey: string | null; stageName: string | null; round: number | null; createdAt: Date }>
    >();
    for (const a of attachments) {
      let hash = a.sha256;
      if (!hash) {
        // 懒回填：物化文件后流式计算指纹并落列（流式——500MB 上限件不整读进内存）；
        // 任一步失败跳过该行（不视为重复）
        const local = await this.ensureAttachmentLocal(a.objectKey).catch(() => null);
        if (!local) continue;
        try {
          const digest = createHash('sha256');
          for await (const chunk of createReadStream(local)) digest.update(chunk as Buffer);
          hash = digest.digest('hex');
        } catch {
          continue;
        }
        await this.prisma.attachment
          .update({ where: { id: a.id }, data: { sha256: hash } })
          .catch(() => undefined);
      }
      if (!hash || !wanted.has(hash)) continue;
      const list = byHash.get(hash) ?? [];
      list.push({
        id: a.id,
        fileName: a.fileName,
        stageKey: a.projectManagementStage?.stageKey ?? null,
        stageName: a.projectManagementStage?.stageName ?? null,
        round: a.projectManagementStage?.round ?? null,
        createdAt: a.createdAt,
      });
      byHash.set(hash, list);
    }
    return sha256s.map((s) => ({ sha256: s, duplicates: byHash.get(s) ?? [] }));
  }

  /** 获取 DOCX 附件中所有段落的文本结构（供编辑器分段落展示，含 HTML 保留格式）。 */
  async getAttachmentParagraphs(attachmentId: string): Promise<{
    fileName: string;
    paragraphs: Array<{ index: number; text: string; html: string; style: string; rawRange: { from: number; to: number } }>;
  }> {
    const attachment = await this.prisma.attachment.findUnique({
      where: { id: attachmentId },
      select: { id: true, fileName: true, objectKey: true },
    });
    if (!attachment) throw new NotFoundException('未找到对应附件');

    const filePath = await this.ensureAttachmentLocal(attachment.objectKey);
    if (!filePath) {
      throw new NotFoundException({
        error: '附件文件缺失（本地与对象存储均未找到）',
        code: 'ATTACHMENT_FILE_MISSING',
      });
    }
    const buffer = await readFile(filePath);
    const zip = await JSZip.loadAsync(buffer);
    const docXml = await zip.file('word/document.xml')?.async('string');
    if (!docXml) throw new NotFoundException('无法解析 DOCX 文档');

    // 提取 styles.xml 用于字号映射
    const styleSizeMap: Record<string, string> = {};
    try {
      const stylesXml = await zip.file('word/styles.xml')?.async('string');
      if (stylesXml) {
        const styleRegex = /<w:style[^>]*w:styleId="([^"]+)"[^>]*>[\s\S]*?<w:sz[^>]*w:val="(\d+)"[\s\S]*?<\/w:style>/g;
        let sm;
        while ((sm = styleRegex.exec(stylesXml)) !== null) {
          styleSizeMap[sm[1]] = sm[2];
        }
      }
    } catch {}

    // 第一步：提取每段的纯文本 + HTML
    const rawParagraphs: Array<{ text: string; html: string; style: string; origIdx: number }> = [];
    const pRegex = /<w:p[\s>][\s\S]*?<\/w:p>/g;
    let match;

    while ((match = pRegex.exec(docXml)) !== null) {
      const pXml = match[0];

      // 提取样式名和段级别字号
      let styleName = '';
      let fontSizePt = '';
      const styleMatch = pXml.match(/<w:pStyle w:val="([^"]+)"/);
      if (styleMatch) {
        styleName = styleMatch[1];
        if (styleSizeMap[styleName]) fontSizePt = (parseInt(styleSizeMap[styleName], 10) / 2).toFixed(0);
      }

      // 若样式没给字号，从第一个 run 读取
      if (!fontSizePt) {
        const firstSz = pXml.match(/<w:sz[^>]*w:val="(\d+)"/);
        if (firstSz) fontSizePt = (parseInt(firstSz[1], 10) / 2).toFixed(0);
      }

      const isBold = /<w:b\b/.test(pXml);

      // heading 判定：自定义章样式或粗体≥14pt（Normal 样式≥14pt不算，那是章节内子标题）
      let isHeading = false;
      if (/[Hh]eading|^TOC|题目|标题|章标题|目录|摘要|前言|致谢|^Style\d+$/.test(styleName)) {
        isHeading = true;
      } else if (isBold && styleName === '') {
        // 无样式名的粗体大字号（国产文档常见，如页眉章名）
        const pt = parseInt(fontSizePt, 10) || 0;
        if (pt >= 14) isHeading = true;
      }
      const style = isHeading ? 'heading' : 'body';

      // Extract text WITH formatting via runs — handle <w:br/> as line break
      const runs: string[] = [];
      const rRegex = /<w:r[\s>][\s\S]*?<\/w:r>|<w:br[^>]*\/?>/g;
      let rMatch;
      while ((rMatch = rRegex.exec(pXml)) !== null) {
        const rXml = rMatch[0];

        // line break → <br/>
        if (rXml.startsWith('<w:br')) {
          runs.push('<br/>');
          continue;
        }
        // run properties
        let bold = false, cssExtra = '';
        const rPrMatch = rXml.match(/<w:rPr[\s>][\s\S]*?<\/w:rPr>/);
        if (rPrMatch) {
          const rPr = rPrMatch[0];
          if (/<w:b\b/.test(rPr)) bold = true;
          const szMatch = rPr.match(/<w:sz[^>]*w:val="(\d+)"/);
          if (szMatch) fontSizePt = (parseInt(szMatch[1], 10) / 2).toFixed(0);
          if (rPr.match(/<w:i\b/)) cssExtra += 'font-style:italic;';
          if (rPr.match(/<w:u\b/)) cssExtra += 'text-decoration:underline;';
          const colorMatch = rPr.match(/<w:color[^>]*w:val="([^"]+)"/);
          if (colorMatch) cssExtra += `color:#${colorMatch[1]};`;
        }
        // text content
        const tMatches = rXml.match(/<w:t[^>]*>([\s\S]*?)<\/w:t>/g);
        if (tMatches) {
          for (const t of tMatches) {
            const txt = decodeXmlText(t.replace(/<[^>]+>/g, ''));
            if (!txt) continue;
            const tag = bold ? 'strong' : 'span';
            let inline = '';
            if (fontSizePt) inline += `font-size:${fontSizePt}px;`;
            inline += cssExtra;
            runs.push(`<${tag}${inline ? ` style="${inline}"` : ''}>${txt}</${tag}>`);
          }
        }
      }
      const html = runs.length > 0 ? runs.join('') : '';

      // plain text (for save/AI) — 换行保留：<w:br/> → \n
      const withLineBreaks = pXml.replace(/<w:br[^>]*\/?>/g, '\n');
      const textContent = decodeXmlText(withLineBreaks.replace(/<[^>]+>/g, '')).trim();
      if (textContent.length > 0) {
        rawParagraphs.push({ text: textContent, html, style, origIdx: rawParagraphs.length });
      }
    }

    // 1.5：后处理 ─ 去噪、去重、识别章标题
    const CHAPTER_TITLE_PATTERN = /^第[一二三四五六七八九十百零\d]+章\b/;
    const deduped = rawParagraphs.filter((p, i) => {
      // 纯数字/页码 跳过
      if (/^\d{4,}$/.test(p.text)) return false;
      // TOC 目录残留 PAGEREF/TOC 指令
      if (/PAGEREF\b|^TOC\s/i.test(p.text)) return false;
      // 连续相同段落（目录镜像），只保留第一个
      if (i > 0 && p.text === rawParagraphs[i - 1].text) return false;
      return true;
    });

    // 章标题识别：①文本含"第X章" ②style=heading 且有章名特征（非封面，短文本）
    const COVER_PARAS = 6; // 前6段视为封面/目录
    for (let i = 0; i < deduped.length; i++) {
      const p = deduped[i];
      if (p.style !== 'heading') continue;
      const isChapterByText = CHAPTER_TITLE_PATTERN.test(p.text);
      // 封面或目录区域的 heading 只保留"第X章"格式
      if (i < COVER_PARAS && !isChapterByText) { p.style = 'body'; continue; }
      // 非封面区：style=heading + 短文本(<40字，不含目录字样) = 章标题
      const isChapterByStyle = p.text.length <= 40 && !/^(目录|目\s*录)/.test(p.text);
      if (!isChapterByText && !isChapterByStyle) {
        p.style = 'body';
      }
    }

    // 第二步：AI 语义分析章节结构，回退到纯规则
    const resultParagraphs: Array<{ index: number; text: string; html: string; style: string; rawRange: { from: number; to: number } }> = [];

    try {
      const labeledLines = deduped.map((p, i) =>
        `[${i}]${p.style === 'heading' ? '[H]' : ''}${p.text.slice(0, 120)}`,
      );
      const aiInput = labeledLines.join('\n');

      const aiResult = await Promise.race([
        this.aiService.chat(
          `你是采购文件结构化分析助手。以下是 Word 文档去噪后的段落列表（带[H]的是已标记的章标题）。\n\n` +
          `请按章标题（[H]）将内容分组。每章由一个[H]标题开始，后续所有内容（直到下一个[H]之前）为该章的正文。第一个[H]之前的段落合并为封面/目录区块。\n\n` +
          `返回严格 JSON 数组，每项：{ "from": 起始段落编号, "to": 结束段落编号 }\n\n` +
          `要求：\n` +
          `1. from/to 必须是实际编号，区间连续全覆盖无遗漏无重叠\n` +
          `2. 每章从 [H] 开始，到下一个 [H]-1 结束\n` +
          `3. 只用 JSON 数组作答，不要任何解释`,
          aiInput,
          0.2,
        ),
        new Promise<string>((_, reject) =>
          setTimeout(() => reject(new Error('AI_GROUPING_TIMEOUT')), 8000),
        ),
      ]);

      const cleaned = aiResult.replace(/```(?:json)?\s*|\s*```/g, '').trim();
      const blocks: Array<{ from: number; to: number; title?: string }> = JSON.parse(cleaned);

      if (!Array.isArray(blocks) || blocks.length === 0) throw new Error('AI returned empty blocks');

      for (const block of blocks) {
        if (typeof block.from !== 'number' || typeof block.to !== 'number') continue;
        const from = Math.max(0, block.from);
        const to = Math.min(deduped.length - 1, block.to);
        if (from > to) continue;

        const blockParas = deduped.slice(from, to + 1);
        if (blockParas.length === 0) continue;
        const text = blockParas.map(p => p.text).join('\n\n');
        const html = blockParas.map(p => `<div>${p.html}</div>`).join('');
        const hasHeading = blockParas.some(p => p.style === 'heading');

        resultParagraphs.push({
          index: resultParagraphs.length,
          text,
          html,
          style: hasHeading ? 'heading' : 'body',
          rawRange: { from: blockParas[0].origIdx, to: blockParas[blockParas.length - 1].origIdx },
        });
      }

      this.logger.log(`AI chapter grouping: ${blocks.length} chapters from ${deduped.length} paragraphs`);
    } catch (err: any) {
      this.logger.warn(`AI grouping failed (${err?.message || err}), using rule-based fallback`);
      // fallback：遇 [H] 即切章
      let blockStart = 0;
      for (let i = 1; i <= deduped.length; i++) {
        const isChapterBoundary = i === deduped.length || deduped[i].style === 'heading';
        if (!isChapterBoundary) continue;

        const blockParas = deduped.slice(blockStart, i);
        if (blockParas.length === 0) { blockStart = i; continue; }

        const text = blockParas.map(p => p.text).join('\n\n');
        const html = blockParas.map(p => `<div>${p.html}</div>`).join('');
        const isChapter = blockParas[0].style === 'heading';
        const splitSize = isChapter ? 2500 : 1500;

        if (text.length <= splitSize) {
          resultParagraphs.push({
            index: resultParagraphs.length, text, html,
            style: isChapter ? 'heading' : 'body',
            rawRange: { from: blockParas[0].origIdx, to: blockParas[blockParas.length - 1].origIdx },
          });
        } else {
          let subFrom = 0, acc = 0;
          for (let j = 0; j < blockParas.length; j++) {
            acc += blockParas[j].text.length;
            if (acc >= splitSize || j === blockParas.length - 1) {
              const sub = blockParas.slice(subFrom, j + 1);
              resultParagraphs.push({
                index: resultParagraphs.length, text: sub.map(p => p.text).join('\n\n'),
                html: sub.map(p => `<div>${p.html}</div>`).join(''),
                style: (isChapter && subFrom === 0) ? 'heading' : 'body',
                rawRange: { from: sub[0].origIdx, to: sub[sub.length - 1].origIdx },
              });
              subFrom = j + 1; acc = 0;
            }
          }
        }
        blockStart = i;
      }
    }

    return { fileName: attachment.fileName, paragraphs: resultParagraphs };
  }

  /** 对选中的文本段进行 AI 辅助修改（仅润色，不改变实质性内容）。 */
  async aiPolishAttachmentSelection(
    _projectId: string,
    dto: { text: string; instruction: string },
  ): Promise<{ polished: string }> {
    const systemPrompt =
      '你是招标/采购文件编写助手。请根据用户的修改要求，对以下文本段进行修改。' +
      '仅修改用户要求的部分，不要改动其他内容，不要添加解释。直接输出修改后的文本。';
    const userPrompt = `原文：\n${dto.text}\n\n修改要求：${dto.instruction}`;
    const polished = await this.aiService.chat(systemPrompt, userPrompt, 0.3);
    return { polished: polished.trim() || dto.text };
  }

  /** 用修改后的段落文本覆盖 DOCX 文件中的文字，保留原始格式。 */
  async saveAttachmentParagraphs(
    projectId: string,
    dto: {
      attachmentId: string;
      paragraphs: Array<{ index: number; text: string; rawRange?: { from: number; to: number } }>;
    },
    uploadedById?: string,
  ) {
    await this.assertPmiMutable(projectId);
    const oldAttachment = await this.prisma.attachment.findUnique({
      where: { id: dto.attachmentId },
      select: { id: true, fileName: true, objectKey: true, projectManagementItemId: true, projectManagementStageId: true },
    });
    if (!oldAttachment) throw new NotFoundException('未找到对应附件');
    await this.assertStageAttachmentMutable(projectId, oldAttachment); // 属主+旧轮闸（2026-10-26 补漏，此前两查皆无）

    const filePath = await this.ensureAttachmentLocal(oldAttachment.objectKey);
    if (!filePath) {
      throw new NotFoundException({
        error: '附件文件缺失（本地与对象存储均未找到）',
        code: 'ATTACHMENT_FILE_MISSING',
      });
    }
    const buffer = await readFile(filePath);
    const zip = await JSZip.loadAsync(buffer);
    const docXml = await zip.file('word/document.xml')?.async('string');
    if (!docXml) throw new NotFoundException('无法解析 DOCX 文档');

    // 第一步：提取所有非空 <w:p>（含在 docXml 中的字节起止位置）
    const rawParas: Array<{ xml: string; text: string; start: number; end: number }> = [];
    const pRegex = /<w:p[\s>][\s\S]*?<\/w:p>/g;
    let pm;
    while ((pm = pRegex.exec(docXml)) !== null) {
      const xml = pm[0];
      const text = extractPlainText(xml);
      if (text.length > 0) {
        rawParas.push({ xml, text, start: pm.index, end: pm.index + xml.length });
      }
    }

    // 第二步：为每个编辑段构建编辑指令（仅修改前端发送的段落）
    const edits: Array<{ start: number; end: number; newXml: string }> = [];
    let skippedCount = 0;

    for (const ep of dto.paragraphs) {
      const range = ep.rawRange;
      if (!range || range.from > range.to || range.from >= rawParas.length) {
        skippedCount++;
        this.logger.warn(
          `段落[${ep.index}] rawRange 无效或越界，已跳过 — ` +
          `rawRange=${JSON.stringify(range)}, rawParas.length=${rawParas.length}`,
        );
        continue;
      }
      const to = Math.min(range.to, rawParas.length - 1);
      const fromText = rawParas[range.from].text.slice(0, 60);

      this.logger.log(
        `即将替换段落[${ep.index}] rawRange=[${range.from}..${to}] rawParas[${range.from}].text 前60字="${fromText}" → newText 前60字="${ep.text.slice(0, 60)}"`,
      );

      if (range.from === to) {
        // 单段落：保留 <w:r>/<w:rPr>，按比例分配文字
        edits.push({
          start: rawParas[range.from].start,
          end: rawParas[range.from].end,
          newXml: applyTextToParagraphXml(rawParas[range.from].xml, ep.text),
        });
      } else {
        // 多段落合并：全文写入第一段，其余清空
        edits.push({
          start: rawParas[range.from].start,
          end: rawParas[range.from].end,
          newXml: applyTextToParagraphXml(rawParas[range.from].xml, ep.text),
        });
        for (let i = range.from + 1; i <= to; i++) {
          edits.push({
            start: rawParas[i].start,
            end: rawParas[i].end,
            newXml: applyTextToParagraphXml(rawParas[i].xml, ''),
          });
        }
      }
    }

    // 如果前端发了段落但全部被跳过，说明提取不一致，直接报错方便定位
    if (dto.paragraphs.length > 0 && edits.length === 0) {
      this.logger.error(
        `全部 ${dto.paragraphs.length} 个段落 rawRange 都越界或无效！` +
        ` rawParas.length=${rawParas.length}, rawRanges=${JSON.stringify(dto.paragraphs.map(p => ({ idx: p.index, range: p.rawRange })))}`,
      );
      throw new BadRequestException(
        `无法定位修改位置：文件解析产生了 ${rawParas.length} 个段落，` +
        `但修改引用了越界的段落索引。请关闭编辑器后重新打开。`,
      );
    }

    this.logger.log(`保存 saveAttachmentParagraphs：${edits.length} 个编辑指令，${skippedCount} 个跳过`);

    // 第三步：从后往前应用编辑（保证位置索引不被前序修改偏移）
    edits.sort((a, b) => b.start - a.start);
    let modifiedXml = docXml;
    for (const edit of edits) {
      modifiedXml = modifiedXml.slice(0, edit.start) + edit.newXml + modifiedXml.slice(edit.end);
    }

    zip.file('word/document.xml', modifiedXml);
    const newBuffer = await zip.generateAsync({ type: 'nodebuffer' });

    // 先持久化新文件，成功后再删除旧文件
    const persistResult = await this.persistUploadedFile(
      {
        fieldname: 'file', originalname: oldAttachment.fileName, encoding: '7bit',
        mimetype: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        buffer: Buffer.from(newBuffer), size: newBuffer.length,
        stream: null as any, destination: '', filename: '', path: '',
      } as Express.Multer.File,
      `${projectId}-tender-document`, uploadedById,
    );

    // 创建新 Attachment 数据库记录（persistUploadedFile 只写文件到磁盘，不写 DB）
    const newAttachment = await this.prisma.attachment.create({
      data: {
        projectManagementStageId: oldAttachment.projectManagementStageId,
        attachmentType: 'SUPPORTING_MATERIAL',
        fileName: persistResult.attachment.fileName,
        objectKey: persistResult.attachment.objectKey,
        mimeType: persistResult.attachment.mimeType,
        fileSize: persistResult.attachment.fileSize,
        uploadedById: persistResult.attachment.uploadedById,
        sha256: persistResult.attachment.sha256,
      },
    });

    // 删除旧附件记录和文件
    await this.prisma.attachment.delete({ where: { id: oldAttachment.id } });
    try { await unlink(filePath); } catch {}
    await removeAttachmentCopy(oldAttachment.objectKey); // MinIO 副本双清（内部吞错）——终审 I1 补第五删除点

    // 采购文件主文件段落内容已变——失效 /tmp 文本缓存（同 saveAttachmentHtml 口径）
    if (oldAttachment.projectManagementStageId) {
      const stage = await this.prisma.projectManagementStage.findUnique({
        where: { id: oldAttachment.projectManagementStageId },
        select: { stageKey: true },
      });
      if (stage?.stageKey === 'TENDER_DOCUMENT' && isTenderMainFile(oldAttachment.fileName)) {
        await this.invalidateTenderTextCache(projectId);
      }
    }

    this.logger.log(
      `附件替换成功：${oldAttachment.id} → ${newAttachment.id}, stage=${oldAttachment.projectManagementStageId}`,
    );

    return { success: true, attachmentId: newAttachment.id };
  }

  /** 两个文本的相似度（0-1），用于段落匹配。 */
  private textSimilarity(a: string, b: string): number {
    if (a === b) return 1;
    if (!a || !b) return 0;
    const minLen = Math.min(a.length, b.length);
    let prefixMatch = 0;
    for (let i = 0; i < minLen && a[i] === b[i]; i++) prefixMatch++;
    const prefixRatio = prefixMatch / minLen;
    const as = new Set(a), bs = new Set(b);
    let overlap = 0;
    for (const ch of as) if (bs.has(ch)) overlap++;
    const charRatio = overlap / Math.max(as.size, bs.size, 1);
    return prefixRatio * 0.6 + charRatio * 0.4;
  }

  /** 双轨读（2026-11-20）：本地优先；miss 则从 MinIO 副本物化回本地后返回路径；两轨皆失返 null。 */
  private async ensureAttachmentLocal(objectKey: string): Promise<string | null> {
    // 路径只出自解析函数（2026-12 审计第 2 处）：键不在三个白名单前缀内、形态不安全，一律 400，两轨都不碰
    const localPath = resolveLocalAttachmentPath(objectKey);
    // M5 防御：stat 抛错或返回非 Promise（测试桩未配置）都按 miss 走，不炸 TypeError
    const st = await Promise.resolve(stat(localPath)).catch(() => null);
    if (st && typeof (st as { isFile?: () => boolean }).isFile === 'function' && (st as { isFile: () => boolean }).isFile()) {
      return localPath;
    }
    const buffer = await readAttachmentBuffer(objectKey); // 内部会再探本地（廉价），miss 探 MinIO 副本
    if (!buffer) return null;
    await mkdir(dirname(localPath), { recursive: true });
    // M1：临时文件 + 原子 rename 落位——并发物化同一附件时读端不可能读到半文件
    const tmpPath = `${localPath}.tmp-${process.pid}-${Date.now()}`;
    try {
      await writeFile(tmpPath, buffer);
      await rename(tmpPath, localPath);
    } catch (err) {
      await unlink(tmpPath).catch(() => undefined);
      throw err;
    }
    return localPath;
  }

  /**
   * 直接返回附件原始文件（供 iframe 查看模式使用）。
   * mimeType 是按文件头识别的结果（认不出为 application/octet-stream），不回库里声明的类型——
   * 那是上传时的自报，存量行可能把网页脚本存成了「PDF」（审计第 2 处 N9-1）。
   */
  async getAttachmentFile(attachmentId: string): Promise<{ buffer: Buffer; mimeType: string; fileName: string }> {
    const attachment = await this.prisma.attachment.findUnique({
      where: { id: attachmentId },
      select: { id: true, fileName: true, objectKey: true, mimeType: true },
    });
    if (!attachment) throw new NotFoundException('未找到对应附件');
    const filePath = await this.ensureAttachmentLocal(attachment.objectKey);
    if (!filePath) {
      throw new NotFoundException({
        error: '附件文件缺失（本地与对象存储均未找到），请重新上传',
        code: 'ATTACHMENT_FILE_MISSING',
      });
    }
    const buffer = await readFile(filePath);
    return {
      buffer,
      mimeType: detectMimeByMagic(buffer.subarray(0, 4096)) ?? 'application/octet-stream',
      fileName: attachment.fileName,
    };
  }

  /** 获取项目附件文件的纯文本内容（保留供旧代码兼容）。 */
  async getAttachmentTextContent(attachmentId: string): Promise<{ text: string; fileName: string }> {
    const attachment = await this.prisma.attachment.findUnique({
      where: { id: attachmentId },
      select: { id: true, fileName: true, objectKey: true, mimeType: true },
    });
    if (!attachment) throw new NotFoundException('未找到对应附件');

    const filePath = await this.ensureAttachmentLocal(attachment.objectKey);
    if (!filePath) {
      throw new NotFoundException({
        error: '附件文件缺失（本地与对象存储均未找到），请重新上传',
        code: 'ATTACHMENT_FILE_MISSING',
      });
    }
    let text = await this.extractFileText(filePath, attachment.mimeType, attachment.fileName);

    // Fallback: 若 documentParser 解析 DOCX 失败，直接用 JSZip 提取 word/document.xml 的原始文本
    if (!text.trim() && attachment.fileName.toLowerCase().endsWith('.docx')) {
      try {
        const buffer = await readFile(filePath);
        const zip = await JSZip.loadAsync(buffer);
        const docXml = await zip.file('word/document.xml')?.async('string');
        if (docXml) {
          text = docXml.replace(/<[^>]+>/g, ' ').replace(/&\w+;/g, ' ').replace(/\s+/g, ' ').trim();
          this.logger.log(`[getAttachmentTextContent] DOCX fallback extracted ${text.length} chars`);
        }
      } catch (err) {
        this.logger.warn(`[getAttachmentTextContent] DOCX fallback also failed: ${err}`);
      }
    }

    return { text, fileName: attachment.fileName };
  }

  /** 用修改后的文本替换附件文件并重新上传到同一阶段。 */
  async replaceAttachmentWithText(
    projectId: string,
    attachmentId: string,
    text: string,
    fileName: string,
    uploadedById?: string,
  ) {
    await this.assertPmiMutable(projectId);
    const oldAttachment = await this.prisma.attachment.findUnique({
      where: { id: attachmentId },
      select: { id: true, fileName: true, objectKey: true, projectManagementItemId: true, projectManagementStageId: true },
    });
    if (!oldAttachment) throw new NotFoundException('未找到对应附件');
    await this.assertStageAttachmentMutable(projectId, oldAttachment); // 属主+旧轮闸（2026-10-26 补漏，此前两查皆无）

    // 构造 Multer-like file 对象并持久化
    const { attachment: newAttachment } = await this.persistUploadedFile(
      {
        originalname: Buffer.from(fileName, 'latin1'),
        buffer: Buffer.from(text, 'utf-8'),
        mimetype: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      } as unknown as Express.Multer.File,
      `${projectId}-tender-document`,
      uploadedById,
    );

    // 删除旧附件并连接新附件到同一阶段
    await this.prisma.attachment.delete({ where: { id: oldAttachment.id } });
    // 旧附件的两轨文件交 removeAttachmentFiles（本地路径只出自解析函数）
    try {
      await removeAttachmentFiles(oldAttachment.objectKey);
    } catch (err) {
      this.logger.warn(`[replaceAttachmentWithText] 旧附件文件清理失败: ${JSON.stringify(oldAttachment.objectKey).slice(0, 120)} — ${(err as Error)?.message ?? err}`);
    }

    // 找到刚创建的附件记录并关联到原阶段
    const createdAttachment = await this.prisma.attachment.findFirst({
      where: { objectKey: newAttachment.objectKey },
      orderBy: { createdAt: 'desc' },
    });
    if (createdAttachment) {
      await this.prisma.attachment.update({
        where: { id: createdAttachment.id },
        data: { projectManagementStageId: oldAttachment.projectManagementStageId },
      });
    }

    // 采购文件被文本替换——旧或新文件名命中主文件判定即失效 /tmp 文本缓存
    if (oldAttachment.projectManagementStageId) {
      const stage = await this.prisma.projectManagementStage.findUnique({
        where: { id: oldAttachment.projectManagementStageId },
        select: { stageKey: true },
      });
      if (
        stage?.stageKey === 'TENDER_DOCUMENT' &&
        (isTenderMainFile(oldAttachment.fileName) || isTenderMainFile(fileName))
      ) {
        await this.invalidateTenderTextCache(projectId);
      }
    }

    return { success: true };
  }

  /** patcher 默认启用；仅当显式设置 TENDER_DOCX_PATCHER_ENABLED=false 时回退 mammoth 旧路径。 */
  private get patcherEnabled(): boolean {
    return process.env.TENDER_DOCX_PATCHER_ENABLED !== 'false';
  }

  async getAttachmentHtml(
    attachmentId: string,
  ): Promise<{ fileName: string; html: string; originalHash: string }> {
    const attachment = await this.prisma.attachment.findUnique({
      where: { id: attachmentId },
      select: { id: true, fileName: true, objectKey: true },
    });
    if (!attachment) throw new NotFoundException('未找到对应附件');

    const filePath = await this.ensureAttachmentLocal(attachment.objectKey);
    if (!filePath) {
      throw new NotFoundException({
        error: '附件文件缺失（本地与对象存储均未找到）',
        code: 'ATTACHMENT_FILE_MISSING',
      });
    }
    const buffer = await readFile(filePath);

    if (!this.patcherEnabled) {
      const result = await this.convertDocxToHtmlLegacy(buffer);
      const unrecognized = result.messages.filter(
        (m) => m.type === 'warning' && /Unrecognised/i.test(m.message),
      );
      if (unrecognized.length > 0) {
        this.logger.warn(`mammoth 未识别样式: ${unrecognized.map((m) => m.message).join('; ')}`);
      }
      return { fileName: attachment.fileName, html: result.value, originalHash: '' };
    }

    const { html, originalHash } = await convertDocxToHtmlPatched(buffer);
    return { fileName: attachment.fileName, html, originalHash };
  }

  /** 导入审阅版 DOCX：提取修订/批注/高亮并内嵌到 HTML 中。 */
  async importReviewFile(file: Express.Multer.File): Promise<{ html: string; annotationCount: number }> {
    const buffer = file.buffer;

    // 每条标注：{ fingerprint: 标注文字, type, note?: 批注内容 }
    interface InlineAnnotation { fingerprint: string; type: 'insertion' | 'deletion' | 'comment' | 'highlight'; note?: string }
    const inlineAnnotations: InlineAnnotation[] = [];

    try {
      const zip = await JSZip.loadAsync(buffer);
      const docXml = await zip.file('word/document.xml')?.async('string');

      // 提取 XML 文本的辅助函数
      const xmText = (xml: string) => xml.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/\s+/g, ' ').trim();

      // 1. 提取批注引用范围 <w:commentRangeStart>/<w:commentRangeEnd>
      // 同时读取 comments.xml 获取批注文本
      const commentNotes: Map<number, string> = new Map();
      try {
        const commentsXml = await zip.file('word/comments.xml')?.async('string');
        if (commentsXml) {
          const commentRegex = /<w:comment\s+[^>]*w:id="(\d+)"[^>]*>([\s\S]*?)<\/w:comment>/g;
          let cm: RegExpExecArray | null;
          while ((cm = commentRegex.exec(commentsXml)) !== null) {
            const cid = parseInt(cm[1], 10);
            const note = xmText(cm[0]);
            if (note) commentNotes.set(cid, note);
          }
        }
      } catch {}

      if (docXml) {
        // 批注范围标记
        const rangeStarts = new Map<number, { idx: number; endIdx?: number }>();
        const rsRegex = /<w:commentRangeStart[^>]*w:id="(\d+)"[^>]*\/>/g;
        let rsm: RegExpExecArray | null;
        while ((rsm = rsRegex.exec(docXml)) !== null) {
          rangeStarts.set(parseInt(rsm[1], 10), { idx: rsm.index });
        }
        const reRegex = /<w:commentRangeEnd[^>]*w:id="(\d+)"[^>]*\/>/g;
        let rem: RegExpExecArray | null;
        while ((rem = reRegex.exec(docXml)) !== null) {
          const existing = rangeStarts.get(parseInt(rem[1], 10));
          if (existing) existing.endIdx = rem.index;
        }

        // 对每个批注范围，取首个有意义的短文本片段作为指纹（跨段落时 mammoth 会拆分，长文本无法精确匹配）
        for (const [cid, range] of rangeStarts) {
          if (!range.endIdx) continue;
          const middle = docXml.slice(range.idx, range.endIdx);
          const fullText = xmText(middle);
          if (fullText.length === 0) continue;
          // 仅用前 35 个字符做指纹（mammoth 输出中更易精确匹配，且跨段时不会因断行而丢失匹配）
          const shortFp = fullText.length > 35 ? fullText.slice(0, 35) + '…' : fullText;
          inlineAnnotations.push({
            fingerprint: shortFp,
            type: 'comment',
            note: commentNotes.get(cid),
          });
        }

        // 2. 提取高亮 run
        // mammoth 会丢弃 <w:highlight>，所以要对含高亮的 <w:r> 取其 <w:t> 文本作为指纹
        const highlightRegex = /<w:r[^>]*>[\s\S]*?<w:highlight[^>]*w:val="([^"]+)"[^>]*\/>[\s\S]*?<w:t[^>]*>([\s\S]*?)<\/w:t>[\s\S]*?<\/w:r>/g;
        let hm: RegExpExecArray | null;
        while ((hm = highlightRegex.exec(docXml)) !== null) {
          const color = hm[1];
          if (color === 'none') continue;
          const fp = hm[2].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").trim();
          if (fp.length >= 2) {
            inlineAnnotations.push({ fingerprint: fp, type: 'highlight' });
          }
        }

        // 3. 提取修订插入 <w:ins>
        for (const m of docXml.matchAll(/<w:ins[\s>][\s\S]*?<\/w:ins>/g)) {
          const fp = xmText(m[0]);
          if (fp.length >= 2) inlineAnnotations.push({ fingerprint: fp, type: 'insertion' });
        }

        // 4. 提取修订删除 <w:del>
        for (const m of docXml.matchAll(/<w:del[\s>][\s\S]*?<\/w:del>/g)) {
          const fp = xmText(m[0]);
          if (fp.length >= 2) inlineAnnotations.push({ fingerprint: fp, type: 'deletion' });
        }
      }

      this.logger.log(`审阅文件解析完成：${inlineAnnotations.length} 条内嵌标注`);
    } catch (e: any) {
      this.logger.warn(`审阅文件标注提取失败: ${e?.message}`);
    }

    // mammoth 转换（审阅版渲染专用：annotation 后处理依赖 mammoth 的 HTML 结构）
    const result = await this.convertDocxToHtmlLegacy(buffer);

    let html = result.value;

    // 后处理：在 HTML 中为每条标注包裹 <mark class="tfe-review-xxx">
    // 为每条标注的文字指纹在 HTML 中查找对应位置，包裹标注标签
    for (const anno of inlineAnnotations) {
      let fp = anno.fingerprint;
      // 指纹可能带"…"省略尾缀：先完整匹配，未中且以"…"结尾则去尾再试；须为纯文本匹配（不在标签内）
      let searchStart = 0;
      let found = false;
      while (!found) {
        let idx = html.indexOf(fp, searchStart);
        if (idx === -1 && fp.endsWith('…')) {
          fp = fp.slice(0, -1);
          idx = html.indexOf(fp, searchStart);
        }
        if (idx === -1) break;
        // 确保不在 HTML 标签内（前面没有未闭合的 <）
        const before = html.slice(Math.max(0, idx - 200), idx);
        if (before.includes('<') && before.lastIndexOf('<') > before.lastIndexOf('>')) {
          // 匹配点在标签属性内，跳过
          searchStart = idx + 1;
          continue;
        }

        // 找到后，按类型包裹
        let className: string;
        let extraAttrs = '';
        if (anno.type === 'insertion') {
          className = 'tfe-review-insertion';
          extraAttrs = 'title="修订：新增"';
        } else if (anno.type === 'deletion') {
          className = 'tfe-review-deletion';
          extraAttrs = 'title="修订：删除"';
        } else if (anno.type === 'comment') {
          className = 'tfe-review-comment';
          const note = (anno.note || '（未填写批注内容）').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
          extraAttrs = `data-comment="${note}" title="批注 · 点击查看内容"`;
        } else {
          className = 'tfe-review-highlight';
          extraAttrs = 'title="高亮"';
        }

        html = html.slice(0, idx) +
          `<mark class="${className}" ${extraAttrs}>${fp}</mark>` +
          html.slice(idx + fp.length);
        found = true;
      }
    }

    return { html, annotationCount: inlineAnnotations.length };
  }

  /** 统一的 mammoth DOCX→HTML 转换，保证所有视图格式一致。 */
  /** 旧路径：mammoth DOCX→HTML（有损），patcher 关闭时回退使用。 */
  private async convertDocxToHtmlLegacy(buffer: Buffer) {
    const styleMap = [
      "p[style-name='标题 1'] => h1:fresh",
      "p[style-name='标题 2'] => h2:fresh",
      "p[style-name='标题 3'] => h3:fresh",
      "p[style-name='标题 4'] => h4:fresh",
      "p[style-name='Heading 1'] => h1:fresh",
      "p[style-name='Heading 2'] => h2:fresh",
      "p[style-name='Heading 3'] => h3:fresh",
      "p[style-name='Heading 4'] => h4:fresh",
      "p[style-name='TOC 标题'] => h2:fresh",
      "p[style-name='TOC Heading'] => h2:fresh",
      "p[style-name='章标题'] => h1:fresh",
      "p[style-name='节标题'] => h2:fresh",
      "p[style-name='条标题'] => h3:fresh",
      "p[style-name='Style1'] => h1:fresh",
      "p[style-name='Style2'] => h2:fresh",
      "p[style-name='Style3'] => h3:fresh",
      "p[style-name='题目'] => h1:fresh",
      "p[style-name='正文'] => p",
      "r[style-name='页眉'] => span",
      "r[style-name='页脚'] => span",
      "r[style-name='页码'] => span",
    ];
    return mammoth.convertToHtml(
      { buffer },
      {
        styleMap,
        convertImage: mammoth.images.imgElement((image: any) =>
          Promise.resolve({ src: `data:${image.contentType};base64,${Buffer.from(image.buffer).toString('base64')}` }),
        ),
      },
    );
  }

  /** 将编辑后的 HTML 转回 DOCX 并保存替换原附件。patcher 路径定点补丁、哈希守卫、归档旧版本。 */
  async saveAttachmentHtml(
    projectId: string,
    dto: { attachmentId: string; html: string; originalHash?: string },
    uploadedById?: string,
  ) {
    await this.assertPmiMutable(projectId);
    const oldAttachment = await this.prisma.attachment.findUnique({
      where: { id: dto.attachmentId },
      select: { id: true, fileName: true, objectKey: true, projectManagementItemId: true, projectManagementStageId: true },
    });
    if (!oldAttachment) throw new NotFoundException('未找到对应附件');
    await this.assertStageAttachmentMutable(projectId, oldAttachment); // 属主+旧轮闸（2026-10-26 补漏，此前两查皆无）

    // 冻结锁（2026-09-27）：已完成的 03 正式盖章版不可替换内容
    await this.assertAttachmentNotFrozen(oldAttachment);

    const oldPath = await this.ensureAttachmentLocal(oldAttachment.objectKey);
    if (!oldPath) {
      throw new NotFoundException({
        error: '附件文件缺失（本地与对象存储均未找到）',
        code: 'ATTACHMENT_FILE_MISSING',
      });
    }
    const usePatcher = this.patcherEnabled && !!dto.originalHash;
    let newBuffer: Buffer;

    if (usePatcher) {
      const oldBuffer = await readFile(oldPath);
      const oldHash = createHash('sha256').update(oldBuffer).digest('hex');
      if (dto.originalHash !== oldHash) {
        throw new ConflictException('文件已被他人修改，请刷新重载');
      }
      try {
        newBuffer = await patchDocx(oldBuffer, dto.html, dto.originalHash!);
      } catch (e) {
        if (e instanceof ConcurrentEditError) throw new ConflictException(e.message);
        throw e;
      }
      // 生成变更摘要（旧 HTML vs 新 HTML 的差异行概要，供前端"修改历史"弹窗展示）
      const changeSummary = await summarizeHtmlDiff(oldBuffer, dto.html);
      // 归档旧版本（回滚保险）+ 记录变更摘要
      await this.archiveAttachmentVersion(
        oldAttachment.id, oldAttachment.objectKey, oldBuffer.length, oldHash, uploadedById, changeSummary,
      );
    } else {
      // legacy 回退：整体重建
      const children = htmlToDocxChildren(dto.html);
      const doc = new Document({ sections: [{ properties: {}, children }] });
      newBuffer = (await Packer.toBuffer(doc)) as Buffer;
    }

    // 上传新文件，更新现有 attachment 记录（不删除 DB 记录，避免外键问题）
    const persistResult = await this.persistUploadedFile(
      {
        fieldname: 'file', originalname: oldAttachment.fileName, encoding: '7bit',
        mimetype: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        buffer: Buffer.from(newBuffer), size: newBuffer.length,
        stream: null as any, destination: '', filename: '', path: '',
      } as Express.Multer.File,
      `${projectId}-tender-document`, uploadedById,
    );

    await this.prisma.attachment.update({
      where: { id: oldAttachment.id },
      data: {
        objectKey: persistResult.attachment.objectKey,
        fileSize: persistResult.attachment.fileSize,
        uploadedById: persistResult.attachment.uploadedById,
        // 文件内容已整体替换——提取文本懒缓存同步失效（AI 提取/OCR 按新内容重跑）
        extractedText: null,
        extractedTextAt: null,
      },
    });

    // 清理旧物理文件（patcher 路径已在归档步骤复制到 tender-doc-versions/）
    try { await unlink(oldPath); } catch {}
    await removeAttachmentCopy(oldAttachment.objectKey); // MinIO 副本双清（内部吞错）

    // 采购文件主文件内容已整体替换——失效 /tmp 文本缓存。
    // （上面 extractedText 置空只覆盖 DB 懒缓存；/tmp 缓存不清，
    //  左栏「AI 提取」仍命中旧文本，提出旧的开标时间/获取时间/项目概况）
    if (oldAttachment.projectManagementStageId) {
      const stage = await this.prisma.projectManagementStage.findUnique({
        where: { id: oldAttachment.projectManagementStageId },
        select: { stageKey: true },
      });
      if (stage?.stageKey === 'TENDER_DOCUMENT' && isTenderMainFile(oldAttachment.fileName)) {
        await this.invalidateTenderTextCache(projectId);
      }
    }

    this.logger.log(
      `HTML 附件保存成功（${usePatcher ? 'patcher' : 'legacy'}）：${oldAttachment.id}`,
    );
    return { success: true, attachmentId: oldAttachment.id };
  }

  /** 归档当前 DOCX 到 tender-doc-versions/ 并写一条 AttachmentVersion 记录（含变更摘要）。 */
  private async archiveAttachmentVersion(
    attachmentId: string,
    objectKey: string,
    fileSize: number,
    originalHash: string,
    userId?: string,
    changeSummary?: string,
  ) {
    // 源文件与修订版本的目标路径都只出自解析函数：源键不合规时 400，不去读别的文件
    const src = resolveLocalAttachmentPath(objectKey);
    const data = await readFile(src);
    const versionKey = `tender-doc-versions/${objectKey}-${Date.now()}.docx`;
    const dest = resolveLocalAttachmentPath(versionKey);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, data);
    await this.prisma.attachmentVersion.create({
      data: {
        attachmentId, objectKey: versionKey, fileSize, originalHash,
        createdById: userId,
        ...(changeSummary ? { changeSummary } : {}),
      },
    });
  }

  async listAttachmentVersions(attachmentId: string) {
    return this.prisma.attachmentVersion.findMany({
      where: { attachmentId },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        objectKey: true,
        fileSize: true,
        originalHash: true,
        createdAt: true,
        createdById: true,
        changeSummary: true,
        createdBy: { select: { username: true, displayName: true } },
      },
    });
  }

  /** 解析项目的 TENDER_DOCUMENT .docx 附件，用 AI 提取公告字段值供预填 */
  async parseAnnouncementFields(projectId: string): Promise<{ fields: Record<string, string>; extractedText: string } | null> {
    const stage = await this.prisma.projectManagementStage.findFirst({
      where: { projectManagementItemId: projectId, stageKey: 'TENDER_DOCUMENT' },
      // 最新上传优先（与 extractTenderFields 同口径）
      include: { attachments: { orderBy: { createdAt: 'desc' } } },
    });
    if (!stage) return null;
    const docxAttachment = stage.attachments.find((a) =>
      a.fileName.toLowerCase().endsWith('.docx'),
    );
    if (!docxAttachment) return null;

    // 双轨（终审 I2）：本地 miss 回退 MinIO 副本——此前容器重建后公告字段预填静默 null
    const buffer = await readAttachmentBuffer(docxAttachment.objectKey);
    if (!buffer) {
      this.logger.warn(`parseAnnouncementFields: 源文件双轨皆失 ${docxAttachment.objectKey}`);
      return null;
    }

    let extractedText: string;
    try {
      const mammothResult = await mammoth.extractRawText({ buffer });
      extractedText = (mammothResult.value || '').slice(0, 12000);
    } catch {
      this.logger.warn('parseAnnouncementFields: mammoth 解析失败');
      return null;
    }

    const fields: Record<string, string> = {};
    try {
      const aiResponse = await this.aiService.chatJson<Record<string, string>>(
        '你是采购公告字段提取助手。从招标文件原文中提取以下字段，输出严格的 JSON 对象（key 为字段名，value 为提取值）。只包含能提取到的字段，不确定的字段不要输出。字段：projectName(项目名称)、projectOverview(项目概况/采购内容简介，概括为80-200字，不逐项罗列参数细目)、maxPriceNumeric(预算金额/最高限价)、contactName(联系人)、contactPhone(联系电话)、contactEmail(联系邮箱)、qualificationRequirements(供应商资格要求)、bidOpeningTime(开标时间)。' +
        '注意：bidOpeningTime 必须是「开标」的时刻，严禁把「投标/响应文件递交截止时间」「递交及截止时间」当作开标时间（采购文件中两者常同时出现且相差24小时）——优先取明确标注「开标时间」的字段值。',
        extractedText,
        0.1,
      );
      if (aiResponse && typeof aiResponse === 'object') {
        for (const [k, v] of Object.entries(aiResponse)) {
          if (typeof v === 'string' && v.trim()) fields[k] = v.trim();
        }
      }
    } catch (e) {
      this.logger.warn(`parseAnnouncementFields: AI 提取失败 ${(e as Error).message}`);
    }

    // 开标时间权威覆盖：PMI 项目基本信息已有规则引擎从同一采购文件提取的开标时间
    // （extractTenderFields，含 AI 归一化），AI 提取偶发把「递交截止」（=开标−24h，
    // 同文出现）误当开标时间（2026-10-12 实录：公告草稿被灌入开标−24h 值）——
    // 有项目值时直接覆盖 AI 结果，杜绝时间漂移
    const item = await this.prisma.projectManagementItem.findUnique({
      where: { id: projectId },
      select: { bidOpeningTime: true },
    });
    if (item?.bidOpeningTime?.trim()) {
      fields.bidOpeningTime = item.bidOpeningTime.trim();
    }

    return { fields, extractedText };
  }
}

