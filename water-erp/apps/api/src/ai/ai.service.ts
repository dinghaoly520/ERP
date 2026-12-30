import { BadRequestException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createId } from '@paralleldrive/cuid2';
import { randomBytes } from 'node:crypto';
import { PMI_STAGE_LABEL, bidDocumentLabel, coerceScoringSnapshot, tenderDocumentLabel, validateScoringSnapshot } from '@water-erp/shared';
import { PrismaService } from '../prisma/prisma.service';
import { readInsightCache, writeInsightCache } from '../common/company-data-fingerprint';
import { LlmService } from '../local-ai/llm.service';
import { NotificationService } from '../notification/notification.service';
import { CompanyScopeService } from '../company/company-scope';
import type { AuthenticatedUser } from '../auth/auth.types';
import { SupplierSelectionAiService } from './supplier-selection-ai.service';
import { signRsvpToken } from '../supplier/rsvp-token.util';
import { supplierCompanyWhere } from '../supplier/supplier-company-filter';
import { ShareShortlistDto } from './dto/share-shortlist.dto';
import type {
  ComplianceItem,
  RiskItem,
  ScoreSuggestion,
  AiAnalysisResult,
  SupplierRecommendation,
  SupplierSelectionResult,
} from './ai.types';
import {
  type HardConditions,
  type ConditionCheck,
  hardConditionsEmpty,
  filterPoolByHardConditions,
  QUALIFICATION_DICTIONARY,
  sanitizeSuggestedHardConditions,
} from './supplier-hard-conditions';
import { computeRiskFactors, riskLevel, predictDefaultRisk } from './risk-score.compute';
import { buildCalibration } from '../ai-bid-analysis/utils/calibration';
import { openField } from '../common/crypto/field-crypto';
import { resolveRsvpLinkOrigin, type PortalLinkHeaders } from '../common/portal-link-origin';
import { openPiiForMask } from '../common/crypto/sm-field-crypto';
import { sanitizeHtmlContent } from '../common/html-sanitize.util';

/*
   AI 辅助评标引擎
   — 基于规则 + 统计分析，模拟 AI 对投标文件的智能审查
 */

/** 保证金金额字段（2026-10-29 用户裁定）：AI 只能产出纯数字（单位元，预览模板自带「元」后缀）。
 *  硬校验在 generateTenderFieldContent；前端 templates.ts 的 aiPrompt 是软约束（首次即合规引导）。 */
const TENDER_NUMERIC_AMOUNT_FIELDS = new Set(['responseDepositAmount', 'performanceDepositAmount']);

/** 采购文件事实摘取字段（2026-11-16 用户裁定）：联系电话/邮箱只能从资料中拾取真实值，
 *  资料没有则返回空（字段保持待补充）——空是合法结果不重试不报错；曾因「生成」式
 *  提示词 +「content 不得为空」约束被 LLM 编造假号码/邮箱（实录 028-84156293）。 */
const TENDER_FACT_EXTRACT_FIELDS = new Set(['contactPhone', 'contactEmail']);

/** 采购文件长文字段（分级编号长文，2026-11-11 用户裁定延长响应）：商务要求/技术要求
 *  （采购需求章节）与特定资格要求——单次生成量大、叠加思维链墙钟长，默认
 *  180s/16384 常被掐成「AI 响应超时」。预算与超时成对提升（llm.service 铁律：
 *  升顶须与 timeoutMs 成对，勿单方面调高）；web 代理侧同端点开 330s 特慢档。
 *  内层 retries 压到 1：外层 generateTenderFieldContent 已有 3 次重试，叠乘会超代理窗口 */
const TENDER_LONG_TEXT_FIELDS = new Set(['businessRequirements', 'technicalRequirements', 'qualificationRequirements']);
const TENDER_LONG_TEXT_LLM_OPTIONS = { maxTokens: 32_768, timeoutMs: 300_000, retries: 1 };

/** analyzeProjectDetail LLM 失败时的占位摘要文案——读缓存侧以此识别历史投毒条目（视为未覆盖、触发重生成） */
export const DEGRADED_FILE_ANALYSIS_SUMMARY = 'AI 服务暂不可用，已记录文件信息。';
/** 判断一条缓存/返回的文件摘要是否为失败占位（degraded 批次产物） */
export const isDegradedFileAnalysis = (
  f: { contentSummary?: string | null } | null | undefined,
): boolean => (f?.contentSummary ?? '').trim() === DEGRADED_FILE_ANALYSIS_SUMMARY;

@Injectable()
export class AiService {
  constructor(
    private prisma: PrismaService,
    private selectionAi: SupplierSelectionAiService,
    private llm: LlmService,
    private notificationService: NotificationService,
    private config: ConfigService,
    private companyScope: CompanyScopeService,
  ) {}

  /** 便捷方法 —— 直接调用 LLM chatJson，兼容旧代码 */
  async chatJson<T = any>(systemPrompt: string, userPrompt: string, temperature = 0): Promise<T> {
    return this.llm.chatJson<T>(systemPrompt, userPrompt, temperature);
  }

  /** 便捷方法 —— 直接调用 LLM chat（纯文本输出）。
   *  第 4-6 参与 LlmService.chat 同形（signal/seed/options），
   *  供调用方收紧超时/重试/token 预算（如项目基本信息 AI 提取的 60s 上限）。 */
  async chat(
    systemPrompt: string,
    userPrompt: string,
    temperature = 0.3,
    signal?: AbortSignal,
    seed?: number,
    options?: { maxTokens?: number; timeoutMs?: number; retries?: number },
  ): Promise<string> {
    return this.llm.chat(systemPrompt, userPrompt, temperature, signal, seed, options);
  }

  /**
   * 业务标签预选 —— 给定采购项目上下文，从既有标签词表中挑选最相关的子集。
   * 仅返回词表中真实存在的标签（与 vocabulary 求交），杜绝 LLM 自造标签。
   * 用于供应商选取页：选项目后 / 文件分析后自动预填业务标签，用户可再删减补充。
   */
  async suggestBusinessTags(input: {
    projectName?: string;
    projectCode?: string;
    procurementMethod?: string;
    stage?: string;
    requirement?: string;
    fileSummary?: string;
    vocabulary: string[];
  }): Promise<string[]> {
    const vocab = Array.from(new Set((input.vocabulary || []).map((t) => String(t).trim()).filter(Boolean)));
    if (vocab.length === 0) return [];

    const system = [
      '你是采购业务标签严格匹配助手。任务：根据采购项目的具体采购内容、工程类别和专业领域，从给定词表中严格筛选出与该项目直接相关的标签。',
      '规则：',
      '1. 只能从词表中选择，严禁自造或改写标签名称。',
      '2. 选择 3 至 6 个最核心标签——宁可少选，不可滥选。每个标签必须能直接回答"该项目的供应商需要具备什么资质/能力"。',
      '3. 严格适配原则：仅选择与项目标的物(设备/工程/服务)直接匹配的标签；泛化标签(如"物资采购""工程服务")除非无更精确标签可选才考虑。',
      '4. 排除规则：不要选择与项目无直接关联的标签；不要因"可能有关系"而选择；标签的覆盖面应精准而非宽泛。',
      '5. 示例：钻机采购项目→选"钻探设备""地质勘查""岩心钻探""钻探工程"，不选"建筑工程""水利工程""通用设备"。',
      '6. 仅输出严格 JSON：{"tags":["标签A","标签B"]}，不得包含任何其它文字或解释。若真有词表与项目完全不相关，输出{"tags":[]}。',
    ].join('\n');

    const user = JSON.stringify({
      project: {
        name: input.projectName || '',
        code: input.projectCode || '',
        method: input.procurementMethod || '',
        stage: input.stage || '',
      },
      requirement: input.requirement || '',
      fileSummary: input.fileSummary || '',
      vocabulary: vocab,
    });

    try {
      const res = await this.llm.chatJson<{ tags?: unknown }>(system, user, 0);
      const raw = Array.isArray(res?.tags) ? (res!.tags as unknown[]).map((t) => String(t).trim()) : [];
      const vocabSet = new Set(vocab);
      const seen = new Set<string>();
      const out: string[] = [];
      for (const t of raw) {
        if (t && vocabSet.has(t) && !seen.has(t)) {
          seen.add(t);
          out.push(t);
        }
      }
      return out.slice(0, 8);
    } catch {
      return [];
    }
  }

  /** 硬性条件词表（2026-11-04 spec）：行业=库内公司视野聚合；资质=内置字典 */
  async getHardConditionVocab(actor?: AuthenticatedUser, companyId?: string) {
    const where: any = {
      status: 'APPROVED',
      ...supplierCompanyWhere(await this.companyScope.resolveScope(actor, companyId)),
    };
    const rows = await this.prisma.supplier.groupBy({
      by: ['industry'],
      where,
      _count: { _all: true },
    });
    const industries = rows
      .map((r) => ({ name: (r.industry || '').trim(), count: r._count._all }))
      .filter((r) => r.name.length > 0)
      .sort((a, b) => b.count - a.count);
    return {
      industries,
      qualifications: QUALIFICATION_DICTIONARY.map(({ key, label, category }) => ({ key, label, category })),
    };
  }

  /** AI 预填硬性条件——只能从词表/字典选，选不出留空（仿 suggestBusinessTags 范式，2026-11-04 spec） */
  async suggestHardConditions(input: {
    projectContext?: Record<string, string>;
    industries: string[];
    qualifications: { key: string; label: string }[];
  }): Promise<HardConditions> {
    const industries = Array.from(new Set((input.industries || []).map((s) => String(s).trim()).filter(Boolean)));
    const quals = (input.qualifications || []).filter((q) => q && q.key && q.label).slice(0, 60);
    if (industries.length === 0 && quals.length === 0) return {};

    const system = [
      '你是采购供应商筛选条件助手。根据采购项目背景，从给定词表中严格挑选硬性筛选条件。',
      '规则：',
      '1. 行业只能从「行业词表」选择 1-3 个与标的物制造/供应直接相关的行业；宁缺毋滥，判断不准就不选。',
      '2. 资质只能从「资质字典」选择项目确实要求的企业资质/体系认证（0-4 项），并判定 required：法定或采购文件明确的准入门槛建 true；锦上添花的加分项填 false。判断不准一律不选。',
      '3. 业绩：仅当项目文件明确写了业绩门槛（几年几项什么类型）才填 years/minCount/keywords；keywords 用 1-2 个核心产品词。没写就整个 performance 留空。',
      '4. minGrade：仅当背景明确要求历史评价等级时填，否则留空。',
      '5. 严禁自造词表外的行业名/资质名。仅输出严格 JSON，不要任何其它文字，格式：',
      '{"industries":["..."],"qualifications":[{"key":"iso9001","required":true}],"performance":{"years":3,"minCount":2,"keywords":["钻机"]},"minGrade":"B"}',
      '不需要的维度留空数组或省略键。',
    ].join('\n');

    try {
      const res = await this.llm.chatJson<Record<string, unknown>>(system, JSON.stringify({
        projectContext: input.projectContext || {},
        行业词表: industries,
        资质字典: quals,
      }), 0);
      return sanitizeSuggestedHardConditions(res, { industries, qualKeys: quals.map((q) => q.key) });
    } catch {
      return {};
    }
  }

  /** 润色采购需求描述 —— AI 优化表达，使需求更精准 */
  async polishRequirement(
    text: string,
    projectCtx?: { projectName?: string; procurementMethod?: string; deadline?: string; additionalContext?: string },
  ): Promise<{ polished: string }> {
    const ctxParts: string[] = [];
    if (projectCtx?.projectName) {
      ctxParts.push(`关联项目名称：${projectCtx.projectName}`);
    }
    if (projectCtx?.procurementMethod) ctxParts.push(`采购方式：${projectCtx.procurementMethod}`);
    if (projectCtx?.deadline) ctxParts.push(`截止日期：${projectCtx.deadline}`);

    // 项目已上传文件的分析内容
    const fileAnalysisBlock = projectCtx?.additionalContext?.trim()
      ? `\n\n【项目已上传文件分析摘要】\n${projectCtx.additionalContext.trim()}\n\n请优先使用上述文件分析中的真实信息（项目名称、预算金额、申请人、部门、采购事项内容等）填充需求描述。`
      : '';

    const projectContext = ctxParts.length > 0
      ? `\n\n【项目背景信息】\n${ctxParts.join('\n')}${fileAnalysisBlock}\n请根据以上信息推断该项目所属行业和常规采购内容，在润色时补充合理的项目概况（建设地点可写项目所在地区）、采购范围（根据行业和文件内容推断常规采购项）、资质要求（根据行业查相关资质标准）和特殊要求（工期、质量、业绩门槛）。`
      : (fileAnalysisBlock
        ? `\n${fileAnalysisBlock}\n请根据文件分析摘要中的实际信息，推断项目行业和常规采购内容，补充合理的项目概况、采购范围、资质要求和特殊要求。`
        : '');

    const system = `你是一名政府采购「供应商寻源」需求梳理专家。以下需求描述将直接作为供应商库匹配候选供应商的基础参照——系统会据此按「业务标签、经营范围、企业类型、行业资质」筛选候选。因此这份文字必须是一份"供应商画像"，而非招标公告式的项目说明。

核心立场：通篇围绕「我们要找什么样的供应商」来写——供应商应属于什么行业领域、经营什么业务、具备什么类型与资质、有何能力与业绩；项目预算、限价、截止时间等采购要素一句话带过即可，绝不作为主体。行文统一使用对供应商的直接要求句式——以「本次的供应商应当……」「供应商需具备……」「供应商应满足……」为主（例如资质要求一节用"本次的供应商应当具备……"起笔），避免"采购XX设备""预算XX万元"这类项目陈述句式。

各分节的供应商选取视角（非常重要）：
- 【项目概况】：一两句点明采购事项及其所属行业领域，让匹配端知道往哪个业务大类寻源（如"面向地质勘查装备制造领域"）。预算金额等仅作背景带过。
- 【采购范围】：写清需要供应商提供什么，并点明供应商的经营范围应覆盖哪些业务方向（给出能映射到行业标签的关键词，如"地质勘探设备、岩心钻机类产品的制造或销售"）。
- 【资质要求】：供应商画像的核心——供应商类型（制造商/代理商/服务商）、企业类型、行业资质等级、同类业绩门槛、技术能力。尽量使用能映射到业务标签的领域关键词，而非只写具体型号。
- 【特殊要求】：聚焦对供应商的服务能力约束（服务响应、售后、交付、质保）；采购方式/限价/截止时间等流程要素简述即可。

写作要求：
1. 修正语法错误、错别字，专业术语准确
2. 补充行业惯例应有的供应商选取维度（业绩门槛、服务响应、质保、技术能力等），一律表述为"对供应商的要求"
3. 保持原文结构框架（【项目概况】【采购范围】【资质要求】【特殊要求】）与格式
4. 在原文基础上适度充实——不照搬过短的原文，结合行业惯例把各分节展开到合理篇幅，但不为凑篇幅堆砌空话
5. 篇幅适中：项目概况约 80-120 字、采购范围约 100-150 字、资质要求约 100-150 字、特殊要求约 60-100 字，整体 350-500 字，不超过 600 字
6. ★句式硬约束（必须严格遵守）★：每段正文必须以对供应商的直接要求起笔，严禁以陈述项目或流程的句式开头：
   - 【项目概况】用「本次寻源面向……领域/类型的供应商」开头（如"本次寻源面向地质勘查装备制造领域的供应商"）
   - 【采购范围】【资质要求】【特殊要求】统一用「本次的供应商应当……」「供应商需具备……」「供应商应满足……」开头
   - 严禁出现"采购XX设备""预算XX万元""面向XX领域，采购XX""采用竞争性谈判""交付地点XX"等陈述项目或流程的句式作为任何一段的开头
   - 改写示例：原文"采购800型钻机1台套，预算87.3万元" → 改写为"本次的供应商应当具备800型便携式全液压岩心钻机的制造或供应能力，经营范围覆盖地质勘探设备领域"；原文"采用竞争性谈判，最高限价84.5万元" → 改写为"供应商应能在竞争性谈判方式下响应本项目..."
7. ★剔除无意义项目信息★：凡对筛选供应商没有参考价值的纯项目/财务/行政信息一律不要写入——包括但不限于：预算金额、"已纳入年度预算/年度预算内"、交付地点、投资概算、建设规模数字等，这些与"供应商应当具备什么"毫无关系。最高限价、响应截止时间至多在【特殊要求】末尾一句话带过，绝不作为正文要点或独立条目。

★★★ 严禁占位符 ★★★
润色后的内容中绝对不允许出现任何需要人工填写的占位符，包括但不限于：
- 禁止出现「（填写…）」「（待定）」「【】」「（）」「XX」「***」「…」等任何形式的占位符
- 禁止出现需要人工填入的空白数字（如"XX万元""N家""【】日历天"）
- 对于无法精确推断的具体数值，请根据行业惯例给出合理默认值（如工期90日历天、合同金额500万元等），并在数值前加"约"或"不少于"等弹性表述
- 对于无法确定的具体信息，请使用「以采购文件为准」「详见采购文件」「按行业通行标准执行」等兜底表述，不得留空
- 资质要求中不得使用"X级"等占位，应给出明确等级（如"建筑工程施工总承包一级及以上"）

只输出润色后的文本，不要添加任何解释或标记。`;

    const input = text + projectContext;
    const polished = await this.llm.chat(system, input, 0.3);
    return { polished: await this.sanitizeAiText(polished.trim() || text) };
  }

  /**
   * 优化立项事由 / 供方要求 —— 基于已上传的采购需求表与采购立项申请表原文
   * 对用户当前填写的内容进行润色、补全、规范化。
   */
  async polishInitiationField(params: {
    field: 'projectReason' | 'supplierRequirements' | 'projectOverview' | 'talkProcess';
    text: string;
    demandDocText?: string;
    initiationDocText?: string;
    projectContext?: { title?: string; category?: string; method?: string };
  }): Promise<{ polished: string }> {
    const { field, text, demandDocText, initiationDocText, projectContext } = params;
    const fieldLabel = field === 'projectReason' ? '立项事由' : field === 'projectOverview' ? '项目概况' : field === 'talkProcess' ? '商谈过程' : '供方要求';

    const docParts: string[] = [];
    if (initiationDocText?.trim()) {
      docParts.push(`【采购立项申请表 原文】\n${initiationDocText.trim()}`);
    }
    if (demandDocText?.trim()) {
      docParts.push(`【采购需求表 原文】\n${demandDocText.trim()}`);
    }
    const docContext = docParts.length > 0
      ? `\n\n以下是已上传的原始文档内容，请作为优化依据（不要照抄，而是抽取关键信息融入优化结果）：\n${docParts.join('\n\n')}`
      : '';

    const ctxParts: string[] = [];
    if (projectContext?.title) ctxParts.push(`采购事项名称：${projectContext.title}`);
    if (projectContext?.category) ctxParts.push(`采购类别：${projectContext.category}`);
    if (projectContext?.method) ctxParts.push(`采购方式：${projectContext.method}`);
    const ctxLine = ctxParts.length > 0 ? `\n\n【项目背景】\n${ctxParts.join('\n')}` : '';

    const isSupplierReq = field === 'supplierRequirements';
    const fieldGuide = field === 'projectReason'
      ? `「立项事由」应说明：项目背景与必要性、采购目标、预期成效，行文正式、逻辑清晰，一般 150-400 字。`
      : field === 'projectOverview'
        ? `「项目概况」应概括：项目背景与采购事项、采购标的与数量、主要技术要求，只描述"买什么"，不罗列资格门槛/商务条款，一般 80-300 字。`
        : field === 'talkProcess'
          ? `「商谈过程」应按时间顺序记录：各轮商谈的时间与参与方、围绕技术方案/报价/服务承诺的商谈要点、供应商的响应与调整、达成的共识结论；叙述应体现商谈现场气氛与双方情绪态度（如沟通坦诚、气氛融洽、态度积极），行文逻辑流畅、前后连贯，全文不得超过 600 字。`
        : `「供方要求」请用一段话简要概括对供应商的核心要求（资质、业绩、技术能力、服务、交付等），内容精炼，一般不超过 150 字，不分条列述、不堆砌细节。`;
    // 供方要求强调简短概括，抑制通用规则中的扩写倾向
    const lengthRule = isSupplierReq
      ? `\n7. 务必用一段连贯的话概括表述，禁止分条、编号或列举；宁缺毋滥，只保留最核心的要求，不得超出 150 字；不得包含限价、预算金额、最高限价、报价等价格限制类描述`
      : '';

    const system = `你是一名政府采购招标文件撰写专家。请优化用户填写的「${fieldLabel}」内容：

【原始文档利用指导】
你收到的原始文档可能包含采购需求申请表、采购立项申请表等含审批流程的表格文件。
在优化时请注意：
- 文档正文区（申请事项/事由/要求等）是优化内容的主要来源，请抽取其中的关键事实、数据、要求融入优化结果
- 文档审批流转区中的审批意见可能包含有价值的补充要求或修改建议（如"需补充业绩门槛""预算偏高请核实""建议增加质保条款"等），如果合理且与${fieldLabel}相关，应评估将其融入优化内容
- 审批意见中的纯表态用语（"同意""拟同意""批准"等）不纳入优化内容
- 若审批意见指出了原文的缺失或不足，应优先补齐这些内容

【润色与优化规则】
1. 修正语法错误、错别字和不规范表达
2. 结合上传的原始文档抽取关键信息，补全用户遗漏但应有的内容
3. ${fieldGuide}
4. 保持专业、正式的政府采购文风，避免口语化
5. 不要输出标题、编号或分节标记，直接输出正文内容
6. 如果用户原文已经完善，仅做轻微润色即可，不要过度改写${lengthRule}

只输出优化后的文本，不要添加任何解释、前后缀或标记。`;

    const input = `当前「${fieldLabel}」内容：\n${text}${ctxLine}${docContext}`;
    const polished = await this.llm.chat(system, input, 0.3);
    return { polished: await this.sanitizeAiText(polished.trim() || text) };
  }

  /** 生成通知供应商的文案（标题+正文），并可选地为每家候选生成无登录回执链接（RSVP）。
   *  传入 supplierIds 时：建 InvitationRsvp(PENDING) 行 + 签发加密签名 token，返回 rsvpTokens；
   *  正文要求 AI 含占位符 {rsvpLink}（前端逐家替换为 rsvpTokens[sid] 的完整 URL）。 */
  async generateNotificationContent(context: {
    projectName?: string; projectCode?: string;
    supplierNames: string[];
    supplierIds?: string[];        // 用于签发逐家回执链接；与 supplierNames 同序/同集合
    projectId?: string | null;     // 关联招标项目（接受回执时纳入项目）
    deadline?: string;             // 回执/响应截止（展示在链接页 + 文案）
    procurementMethod?: string;
    procurementCategory?: string;
    budgetAmount?: string;
    requesterDepartment?: string;
    requesterName?: string;        // 邀请方/联系人（链接页展示）
    projectReason?: string;
    supplierRequirements?: string; // 对供方的主要要求
    projectOverview?: string;      // 项目概况（项目基本信息中的概述）
    fileAnalysisContext?: string;
    validityDays?: number;         // 回执链接有效期（天），默认 1（24小时）
    requestHeaders?: PortalLinkHeaders; // 请求头透传：RSVP 链接按「当前访问主机」生成（局域网自适应）
    contentMode?: 'ai' | 'template';    // 'template'（2026-10-27）：跳过 LLM，正文=固定语句骨架（{rsvpLink} 占位符保留）——RSVP 签发机器照常
    forceNewRsvpToken?: boolean;        // 强制换发（2026-10-27）：未回复（PENDING）行换新 token 重置有效期；已回复行不动
  }): Promise<{ title: string; body: string; rsvpTokens: Record<string, string>; invitationId: string | null }> {
    // 模板模式前置校验（2026-10-27）：必要字段缺失直接 400——置于 RSVP 签发之前，失败不产生任何副作用
    if (context.contentMode === 'template') {
      // 缺的是哪几项用中文说——字段名不进提示（2026-11-30 报错直出用户检查清单 漏点 11）
      const missing = [
        !context.projectName && '项目名称',
        !context.projectCode && '项目编号',
        !context.procurementMethod && '采购方式',
      ].filter(Boolean) as string[];
      if (missing.length > 0) {
        throw new BadRequestException(`采购邀请书模板缺少必要信息：${missing.join('、')}`);
      }
    }
    const ctxParts: string[] = [];
    if (context.projectName) ctxParts.push(`项目名称：${context.projectName}`);
    if (context.projectCode) ctxParts.push(`项目编号：${context.projectCode}`);
    if (context.procurementMethod) ctxParts.push(`采购方式：${context.procurementMethod}`);
    if (context.procurementCategory) ctxParts.push(`采购类别：${context.procurementCategory}`);
    if (context.budgetAmount) ctxParts.push(`预算金额：${context.budgetAmount}`);
    if (context.requesterDepartment) ctxParts.push(`申请部门：${context.requesterDepartment}`);
    if (context.deadline) ctxParts.push(`响应截止：${context.deadline}`);
    if (context.projectReason) ctxParts.push(`立项事由：${context.projectReason.slice(0, 500)}`);
    if (context.supplierRequirements) ctxParts.push(`对供方要求：${context.supplierRequirements.slice(0, 500)}`);
    if (context.projectOverview) ctxParts.push(`项目概况：${context.projectOverview.slice(0, 500)}`);

    const filesBlock = context.fileAnalysisContext?.trim()
      ? `\n\n项目已上传文件分析摘要：\n${context.fileAnalysisContext.trim().slice(0, 1500)}`
      : '';

    const suppliersBlock = context.supplierNames.length > 0
      ? `候选供应商（${context.supplierNames.length} 家）：\n${context.supplierNames.map((n, i) => `${i + 1}. ${n}`).join('\n')}`
      : '';

    // 回执链接：建 PENDING 行 + 签发 token（仅当提供 supplierIds）
    const rsvpTokens: Record<string, string> = {};
    let invitationId: string | null = null;
    let ids = (context.supplierIds || []).filter(Boolean);
    if (ids.length > 0) {
      const nameById = new Map<string, string>();
      const rows = await this.prisma.supplier.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } });
      for (const r of rows) nameById.set(r.id, r.name);
      invitationId = createId();
      const validityDays = Math.min(Math.max(context.validityDays ?? 1, 1), 365);
      const expiresAt = new Date(Date.now() + validityDays * 86400_000);
      // AI 整理「项目概况及采购内容」（立项事由 + 供方要求 + 项目概况 → 综合性文字）
      const overviewSummary = await this.generateOverviewSummary(
        context.projectReason,
        context.supplierRequirements,
        context.projectOverview,
      );
      const summary = JSON.stringify({
        项目名称: context.projectName || '', 项目编号: context.projectCode || '',
        采购方式: context.procurementMethod || '', 采购类别: context.procurementCategory || '',
        预算金额: context.budgetAmount || '',
        邀请方: context.requesterName || context.requesterDepartment || '四川省水利发展集团有限公司',
        项目概况及采购内容: overviewSummary || '',
      });
      const title0 = `关于${context.projectName || '采购项目'}采购项目候选供应商邀请的通知`;
      // 此 URL 用于生成「供应商邀请」链接，应指向供应商门户（:3004），而非公众门户（:3002）。
      // 旧 env 名 PUBLIC_PORTAL_URL 实易误读为「公众门户」——保留作为向后兼容别名。
      // origin 解析（2026-10-16 局域网缺口）：链接会被供应商的机器点开，localhost 不可达——
      // 生产域名 env > 请求访问主机（LAN 自适应）> 本机 LAN IP > localhost 兜底，见 resolveRsvpLinkOrigin。
      const base = resolveRsvpLinkOrigin(
        'supplier',
        context.requestHeaders,
        this.config.get<string>('SUPPLIER_PORTAL_URL') || this.config.get<string>('PUBLIC_PORTAL_URL'),
      );

      // 规范 projectId：若传入的是 PM-item id，反查 BidProject id 作为规范 id
      // 确保 rsvp 行始终建在 BidProject id 下，与开标确认面板 / 供应商确认页面一致。
      let canonicalProjectId = context.projectId || null;
      if (canonicalProjectId) {
        const bp = await this.prisma.bidProject.findFirst({
          where: { projectManagementItemId: canonicalProjectId },
          select: { id: true },
        });
        if (bp) canonicalProjectId = bp.id;
      }

      // 跨公司邀请闸（2026-10-21 边界闭环）：AI 群发邀请函只发项目公司库内（APPROVED）供应商——
      // 越界者静默剔除并留痕（AI 流不硬失败；:3005 选择器本已公司隔离，此为兜底）。
      // 注：LLM 正文仍按调用方给定 supplierNames 生成，仅回执行（RSVP 行）按过滤后集合签发。
      if (canonicalProjectId) {
        const proj = await this.prisma.bidProject.findUnique({ where: { id: canonicalProjectId }, select: { companyId: true } });
        if (proj?.companyId) {
          const linked = await this.prisma.supplierCompanyLink.findMany({
            where: { supplierId: { in: ids }, companyId: proj.companyId, status: 'APPROVED' },
            select: { supplierId: true },
          });
          const linkedSet = new Set(linked.map(l => l.supplierId));
          const dropped = ids.filter(sid => !linkedSet.has(sid));
          if (dropped.length > 0) {
            ids = ids.filter(sid => linkedSet.has(sid));
            this.logger.warn(
              `[AI邀请函] 跨公司供应商剔除 ${dropped.length} 家（项目公司 ${proj.companyId}）：${dropped.map(sid => nameById.get(sid) || sid).join('、')}`,
            );
          }
        }
      }

      // 防重复行：同一 (projectId, supplierId) 只保留一行，复用其 token
      // 确保通知链接中的 token 与供应商确认页面显示的 rsvpNo 始终指向同一行。
      const existingRows = canonicalProjectId
        ? await this.prisma.invitationRsvp.findMany({
            where: { projectId: canonicalProjectId, supplierId: { in: ids } },
            orderBy: { createdAt: 'desc' },
            select: { id: true, token: true, supplierId: true, status: true, expiresAt: true },
          })
        : [];
      const existingBySupplier = new Map<string, { id: string; token: string; status: string; expiresAt: Date }>();
      const duplicateIds: string[] = [];
      for (const r of existingRows) {
        const cur = existingBySupplier.get(r.supplierId);
        if (!cur) {
          existingBySupplier.set(r.supplierId, r);
        } else if (cur.status === 'PENDING' && r.status !== 'PENDING') {
          // 较旧行已有供应商回复，优先保留；丢弃较新的 PENDING 行
          duplicateIds.push(cur.id);
          existingBySupplier.set(r.supplierId, r);
        } else {
          duplicateIds.push(r.id);
        }
      }
      if (duplicateIds.length > 0) {
        this.prisma.invitationRsvp.deleteMany({ where: { id: { in: duplicateIds } } }).catch(() => {});
      }

      // 统一过期时间：取该项目已有行中最早的 expiresAt（首批通知的过期时间），
      // 确保所有批次的 RSVP 同时过期，避免后批次"续命"导致状态不一致。
      let effectiveExpiry = expiresAt;
      if (existingBySupplier.size > 0) {
        const earliest = [...existingBySupplier.values()].reduce((min, r) => {
          const t = new Date(r.expiresAt).getTime();
          return t < min ? t : min;
        }, Infinity);
        if (earliest < Infinity && earliest < expiresAt.getTime()) {
          effectiveExpiry = new Date(earliest);
        }
      }

      const createMany: any[] = [];
      const reuseUpdates: Promise<unknown>[] = [];
      for (const sid of ids) {
        const sname = nameById.get(sid) || '';
        const existing = existingBySupplier.get(sid);
        if (existing) {
          // 强制换发（2026-10-27「刷新确认链接须有实质作用」裁定）：仅对未回复（PENDING）行换新 token 并重置有效期；
          // 已回复行保持原 token（其回执号/凭证不因刷新失效）。非强制路径维持复用语义。
          if (context.forceNewRsvpToken && existing.status === 'PENDING') {
            const newToken = randomBytes(6).toString('base64url').slice(0, 10);
            rsvpTokens[sid] = `${base}/rsvp?t=${newToken}`;
            // 换发即作废旧链接（2026-12-02 补）：旧 token 的站内通知若不消音，供应商回执新链接
            // 后旧通知永挂未读（resolveByLinkToken 按 token 匹配，新 token 触不到旧通知）
            reuseUpdates.push(
              this.prisma.supplier.findUnique({ where: { id: sid }, select: { userId: true } })
                .then((s) => this.notificationService.resolveByLinkToken(s?.userId, 'SELECTION_NOTIFY', existing.token))
                .catch(() => {}),
            );
            reuseUpdates.push(
              this.prisma.invitationRsvp.update({
                where: { id: existing.id },
                data: { token: newToken, expiresAt: expiresAt, title: title0, summary, invitationId },
              }),
            );
          } else {
            // 复用已有行的 token —— rsvpNo 不变，通知链接与确认页面始终一致
            rsvpTokens[sid] = `${base}/rsvp?t=${existing.token}`;
            reuseUpdates.push(
              this.prisma.invitationRsvp.update({
                where: { id: existing.id },
                data: { expiresAt: effectiveExpiry, title: title0, summary, invitationId },
              }),
            );
          }
        } else {
          const rid = createId();
          // 10 位短随机码替代加密 token，URL 从 400+ 字符缩到 ~40 字符，适合短信
          const shortCode = randomBytes(6).toString('base64url').slice(0, 10);
          rsvpTokens[sid] = `${base}/rsvp?t=${shortCode}`;
          createMany.push({ id: rid, token: shortCode, invitationId, projectId: canonicalProjectId, supplierId: sid, supplierName: sname, title: title0, summary, expiresAt: effectiveExpiry });
        }
      }
      if (createMany.length > 0) {
        await this.prisma.invitationRsvp.createMany({ data: createMany, skipDuplicates: true });
      }
      if (reuseUpdates.length > 0) {
        await Promise.allSettled(reuseUpdates);
      }

      // 项目基本信息「邀请的供应商」快照同步（该字段曾从不写入 → 恒空显示"待补充"）：
      // 发出邀请即累计合并（去重、每行一家）；context.projectId 可能是 PM-item id 或 BP id，反查回 PMI 再写。
      // 后续开标确认面板会用"确认参加+已投递"口径覆盖（更权威），此处只负责邀请事实的登记。
      try {
        const pmiId =
          context.projectId && (await this.prisma.projectManagementItem.findUnique({
            where: { id: context.projectId }, select: { id: true },
          }))
            ? context.projectId
            : (await this.prisma.bidProject.findUnique({
                where: { id: canonicalProjectId ?? '_' },
                select: { projectManagementItemId: true },
              }))?.projectManagementItemId ?? null;
        if (pmiId) {
          const cur = await this.prisma.projectManagementItem.findUnique({
            where: { id: pmiId }, select: { invitedSuppliers: true },
          });
          const lines = (cur?.invitedSuppliers ?? '').split('\n').map((s) => s.trim()).filter(Boolean);
          const known = new Set(lines);
          for (const sid of ids) {
            const n = nameById.get(sid);
            if (n && !known.has(n)) { lines.push(n); known.add(n); }
          }
          const merged = lines.join('\n');
          if (merged !== (cur?.invitedSuppliers ?? null)) {
            await this.prisma.projectManagementItem.update({
              where: { id: pmiId }, data: { invitedSuppliers: merged },
            });
          }
        }
      } catch { /* 快照同步失败不阻断通知发送 */ }
    }
    const hasRsvp = Object.keys(rsvpTokens).length > 0;

    // 模板模式（2026-10-27 :3005 邀请第三步改版·同日文段修订）：跳过 LLM——正文为固定语句骨架，
    // 供应商名称等关键词由前端逐家拼装；RSVP 行与 token 已在上文照常签发（字段校验已前置）。
    // 拼接计算（与 :3005 composeInviteMessage 同口径）：项目名尾与「采购项目」重叠时去重（采购项目/采购两档）。
    if (context.contentMode === 'template') {
      const pn = context.projectName as string; // 前置校验已确保非空
      const projectPhrase = pn.endsWith('采购项目') ? pn : pn.endsWith('采购') ? `${pn}项目` : `${pn}采购项目`;
      const company = context.requesterName || context.requesterDepartment || '四川省水利发展集团有限公司';
      const body = `${company}现邀请贵公司参与${projectPhrase}（项目编号：${context.projectCode}），采购方式为${context.procurementMethod}。请在24小时内登录供应商门户或直接点击 {rsvpLink} 确认是否参加本次采购邀请，若超时则视为自动放弃。`;
      return { title: `关于${projectPhrase}候选供应商邀请的通知`, body, rsvpTokens, invitationId };
    }

    const system = `你是四川省水利发展集团有限公司的正式通知撰写人。请为候选供应商撰写通知正文段落。

要求：
- 正文是通知的主体段落，不含抬头称呼和落款（抬头和落款由系统自动附加）
- 正式友好、信息完整，180 字以内
- 内容必须全部来源于输入数据，不得编造任何未提供的信息
- 自称使用"四川省水利发展集团有限公司"，禁止使用"我中心""政府采购中心""本中心""我院"等任何其他自称
- ★ 项目编号必须使用输入数据中的真实值；若输入数据中未提供则不得出现项目编号（禁止编造如"GZ2024-001"等示例编号）
- ★ 所有数字（金额、数量、日期等）必须来自输入数据，不得凭空创造
- 禁用 Markdown，纯文本
${hasRsvp ? `- ★★ 正文必须包含且仅包含一次占位符 {rsvpLink}（原样保留花括号与英文，不要替换、不要加引号、不要拆字）。请用它写一句回执引导，例如："请在24小时内点击 {rsvpLink} 确认是否参加本次采购邀请；如无法参加，亦请在同一链接回执告知。链接有效期为24小时，逾期未点击视为自动放弃。如有疑问请致电四川省水利发展集团有限公司采购中心。"` : ''}`.trim();

    const userPrompt = [
      `请基于以下信息撰写通知正文（系统会自动在正文前拼接供应商名称和问候语，在正文后附加落款，请仅输出正文段落）：`,
      '',
      ctxParts.join('\n'),
      filesBlock,
      '',
      suppliersBlock,
      '',
      `正文要求：`,
      `- 通知对象：${context.supplierNames.slice(0, 3).join('、')}${context.supplierNames.length > 3 ? `等 ${context.supplierNames.length} 家供应商` : ''}`,
      `- 告知已被纳入候选名单、项目背景简述`,
      hasRsvp ? `- 必须含一句回执引导，且原样包含占位符 {rsvpLink}（系统会逐家替换为各供应商专属回执链接，供其点击确认是否参加）。须注明"请在24小时内点击，链接有效期为24小时，逾期未点击视为自动放弃，如有疑问请致电四川省水利发展集团有限公司采购中心"。` : `- 提醒关注后续正式采购邀请`,
      `- 自称使用"四川省水利发展集团有限公司"`,
      `- 严格禁止编造未提供的信息`,
      `- 不要输出抬头和落款`,
      '',
      `输出纯 JSON：{"title": "通知标题", "body": "正文段落（不含抬头和落款）"}`,
    ].join('\n');

    const ensureRsvpCta = (body: string): string => {
      if (!hasRsvp) return body;
      if (body.includes('{rsvpLink}')) return body;
      const cta = context.deadline
        ? `\n\n请于 ${context.deadline} 前（24小时内）点击 {rsvpLink} 确认是否参加本次采购邀请；链接有效期为24小时，逾期未点击视为自动放弃。如无法参加，亦请在同一链接回执告知，以便我方调整候选名单。如有疑问请致电四川省水利发展集团有限公司采购中心。`
        : `\n\n请在24小时内点击 {rsvpLink} 确认是否参加本次采购邀请；链接有效期为24小时，逾期未点击视为自动放弃。如无法参加，亦请在同一链接回执告知，以便我方调整候选名单。如有疑问请致电四川省水利发展集团有限公司采购中心。`;
      return body.trimEnd() + cta;
    };

    try {
      const result = await this.llm.chatJson<{ title: string; body: string }>(system, userPrompt, 0.3);
      const notifyTitle = `关于${context.projectName || '采购项目'}采购项目候选供应商邀请的通知`;
      const body = await this.sanitizeAiText(result.body || '');
      return { title: notifyTitle, body: ensureRsvpCta(body), rsvpTokens, invitationId };
    } catch {
      const names = context.supplierNames.slice(0, 3).join('、') + (context.supplierNames.length > 3 ? `等 ${context.supplierNames.length} 家` : '');
      const base2 = `${names} 您好！\n\n您已被初步筛选为「${context.projectName || '相关项目'}」（${context.procurementMethod || '采购'}）的候选供应商。`;
      const cta2 = hasRsvp
        ? (context.deadline
          ? `\n\n请于 ${context.deadline} 前（24小时内）点击 {rsvpLink} 确认是否参加本次采购邀请；链接有效期为24小时，逾期未点击视为自动放弃。如无法参加，亦请在同一链接回执告知，以便我方调整候选名单。如有疑问请致电四川省水利发展集团有限公司采购中心。`
          : `\n\n请在24小时内点击 {rsvpLink} 确认是否参加本次采购邀请；链接有效期为24小时，逾期未点击视为自动放弃。如无法参加，亦请在同一链接回执告知，以便我方调整候选名单。如有疑问请致电四川省水利发展集团有限公司采购中心。`)
        : `\n\n请留意后续正式采购邀请及${tenderDocumentLabel(context.procurementMethod)}。如有疑问请与 ${context.requesterDepartment || '采购中心'} 联系。`;
      return {
        title: `关于${context.projectName || '采购项目'}采购项目候选供应商邀请的通知`,
        body: `${base2}${cta2}\n\n四川省水利发展集团有限公司\n${new Date().toLocaleDateString('zh-CN')}`,
        rsvpTokens,
        invitationId: null,
      };
    }
  }

  /** AI 整理「项目概况及采购内容」—— 将立项事由 + 供方要求 + 项目概况汇总为一段综合性文字 */
  private async generateOverviewSummary(
    projectReason?: string,
    supplierRequirements?: string,
    projectOverview?: string,
  ): Promise<string> {
    const sources = [
      projectReason?.trim(),
      supplierRequirements?.trim(),
      projectOverview?.trim(),
    ].filter(Boolean);
    if (sources.length === 0) return '';
    // 确定性拼接（LLM 失败/残句时的兜底，两条降级路径共用）
    const deterministic = [projectReason, supplierRequirements, projectOverview]
      .filter(Boolean)
      .join('；')
      .slice(0, 500);
    try {
      const summary = await this.llm.chat(
        '你是四川省水利发展集团有限公司采购项目的概况撰写人。请将以下三部分信息（若存在）整合为一段 100-200 字的项目概况及采购内容综合性文字：\n'
        + '1) 立项事由：项目发起的背景和原因\n'
        + '2) 对供方的主要要求：资质、业绩、工期等硬性要求\n'
        + '3) 项目概况：规模、地点、建设内容等\n\n'
        + '要求：语言简洁正式，逻辑连贯，不编造不存在的信息，输出纯文字（无 Markdown、无代码块）。',
        `立项事由：${projectReason || '（无）'}\n\n供方要求：${supplierRequirements || '（无）'}\n\n项目概况：${projectOverview || '（无）'}`,
        0.2,
        undefined,
        undefined,
        // 推理型模型思维链与正文共享输出预算：500 会被 reasoning 耗尽导致正文为空；
        // 2026-10-16 实录：2048 仍会被长 reasoning 吃到只剩 19 字断片（概况止于「…满足深孔、」
        // 直出回执页）——预算抬高到 4096，并在返回前做残句防御（见下），双保险。
        { maxTokens: 4096, timeoutMs: 60_000 },
      );
      const text = (summary || '').replace(/```[^]*?```/g, '').trim();
      // 残句防御：健康输出为 100-200 字整段；输出预算被思维链耗尽时只剩十几字断片——
      // 宁可弃用 LLM 结果走确定性拼接，也不让半句话直出回执页。
      if (text.length < 40) return deterministic;
      return await this.sanitizeAiText(text.slice(0, 500));
    } catch {
      // 降级：直接拼接三方内容
      return deterministic;
    }
  }

  /** 工作台问候语（兼容旧引用） */
  async generateWorkbenchGreeting(_context: any): Promise<{ greeting: string; subtitle?: string }> {
    return { greeting: '早上好', subtitle: '今日工作安排已就绪' };
  }

  /** 工作安排每日计划分析 */
  async analyzeWorkArrangementDailyPlan(context: {
    date: string;
    currentTime?: string;
    items?: any[];
    userContext?: { role?: string; displayName?: string; username?: string };
    chairmanMode?: boolean;
    projects?: any[];
  }): Promise<{
    date: string; headerGreeting: string; namePraise: string;
    dailyGreeting: string; riskSummary: string; aiSuggestion: string;
    overview: string; focusItems: any[]; timeBlocks: any[];
    riskAlerts: any[]; completionAdvice: string; projectBrief: string; dailyQuote: string;
  }> {
    const EN2ZH: Record<string,string> = {TODO:'待处理',IN_PROGRESS:'进行中',BLOCKED:'阻塞',COMPLETED:'已完成',CANCELLED:'已取消',CRITICAL:'紧急',HIGH:'高',MEDIUM:'中',LOW:'低'};
    const zh = (s:string)=>EN2ZH[s]||s;
    const items = (context.items||[]).map((i:any)=>({...i,status:zh(i.status),urgency:zh(i.urgency)}));
    const todoCount = items.filter((i:any)=>i.status==='待处理').length;
    const inProgressCount = items.filter((i:any)=>i.status==='进行中').length;
    const criticalCount = items.filter((i:any)=>i.urgency==='紧急').length;
    const totalItems = items.length;
    const projects = (context.projects||[]);
    const projectsInfo = projects.length>0?` 项目数据:${JSON.stringify(projects.slice(0,10))}`:'';
    const userName = context.userContext?.displayName||context.userContext?.username||'用户';
    const hour=parseInt((context.currentTime||'9:00').split(':')[0])||9;
    const period=hour<11?'上午':hour<14?'中午':hour<18?'下午':'晚上';

    try {
      const result = await this.llm.chatJson<any>(
        `你是${userName}的智能工作秘书，负责每日工作排程与风险预警。

═════════════════════════════════════════
【overview — 今日排程总览 · 严格100-200字】
═════════════════════════════════════════
用流畅的自然语言撰写一段充实的今日排程总览，严格控制在100-200字之间，太短会退回重写。必须覆盖以下5点：
1. 总量概况：任务总数、待办数、进行中数、紧急数，用数据说话
2. 最紧迫事项：挑出1-2件最紧迫的事，说明紧迫原因（截止时间、等待时长、影响范围）
3. 关键风险：如果有积压或到期风险，点明后果
4. 时间分配建议：上午适合做什么、下午适合做什么，结合时段特点给出理由
5. 核心策略：一句总结性的行动方针

═════════════════════════════════════════
【focusItems — 重点事项 · 3-5项】
═════════════════════════════════════════
从任务列表中挑出最需要关注的事项，每条：
- id: 任务ID
- title: 任务标题
- priorityRank: 数字越小越优先（1-5）
- reason: 为什么这是重点，15-30字

═════════════════════════════════════════
【timeBlocks — 时间块 · 3-4个】
═════════════════════════════════════════
按优先级将今日任务分配到时段，每个块：
- label: 3-6字短标签
- startTime/endTime: HH:MM格式
- focus: 20-40字，描述该时段要完成的具体任务和预期成果
- taskIds: 关联的任务ID数组

═════════════════════════════════════════
【riskAlerts — 风险提醒 · 按实际情况】
═════════════════════════════════════════
- level: "high"|"medium"|"low"
- title: 8-15字
- description: 20-40字
无明显风险返回空数组[]

═════════════════════════════════════════
其他字段：
- headerGreeting: 80-120字今日工作简报。像一个贴心的私人助理在简报今日安排。语气温暖自然，**直接从今日任务总量切入——不要任何问候语（"早/中/下午好"等问候已由页面标题栏单独显示，重复会冗余）**，挑出1-2项最紧迫的任务给出关怀提醒，最后以鼓励收尾。禁用姓名职位称呼。**严禁以任何标点符号开头，必须直接以汉字正文开始**。示例："今天有8项工作需要你关注，其中3项比较紧急——供应商审批已经等了快一天了，价格复核也有2项需要你的判断。不过别担心，我已经帮你排好了时间顺序。今天一定能顺利处理的。"
- dailyQuote: 20-35字。接在"{period}，{userName}。"之后的一句温暖问候续句，像一个有文化品位的私人助理在说话。要求：(1)与时段呼应——早晨可以是"晨光正好，先把要紧事理顺"、午后"沏杯热茶，案子一件件来"、晚间"今日辛苦，收尾工作交给我看着"；(2)融入当日天气或季节感知；(3)语气从容、关心分寸刚好——不过分亲密也不像机器；(4)一句话结尾，不拆两段；(5)禁止使用{name}、禁用职位称呼、禁用古诗词引用。示例："清晨的风还透着凉意，围好围巾再开始办公吧。"
- namePraise: ""
- dailyGreeting: ""
- riskSummary: 40字内风险总结
- aiSuggestion: ""
projectBrief — 项目简报 · 有项目数据时150-250字，无项目时返回空字符串""

当有项目数据时，必须写一段充实的项目简报，像一个项目经理在做周会汇报。严格覆盖以下4点：
1. 项目概况：一句话概述当前有多少活跃项目（用真实数据），各自处于什么阶段
2. 重点推进：挑1-2个最关键的当前阶段项目，说明所处的具体步骤（如"正处于评标阶段"），预期完成时间
3. 风险与阻塞：如果项目存在 blocked/超期/无进展状态，指明具体项目名和问题
4. 下一步行动：给出一条可执行的建议，如"建议优先推进XX项目的XX阶段，确保在下周前完成XX"

格式要求：流畅的自然语言、段落式叙述，禁止使用Markdown符号和键值对格式。
每段之间用中文句号自然衔接。示例写法：
"当前共有3个活跃项目。都江堰灌区改造项目正处于评标阶段，3位专家已提交评分，预计本周内完成评审。智慧水务信息化系统建设项目已进入合同阶段，合同金额580万元待签署。需注意的是，2026年度防汛物资储备项目处于受阻状态（供应商投递的文件解密异常），建议今天联系该供应商确认情况后推进。"
- completionAdvice: ""`,

        `时段:${period} | 日期:${context.date}
用户:${userName}
任务总览: ${totalItems}项（待处理${todoCount} · 进行中${inProgressCount} · 紧急${criticalCount}）
${items.length > 0 ? '任务列表:\n' + JSON.stringify(items.slice(0,20), null, 2) : '今日暂无任务安排。'}
${projectsInfo ? '关联项目:\n' + projectsInfo : ''}`,
      );
      const safeTimeBlocks = (result.timeBlocks || []).map((b: any) => {
        const raw = Array.isArray(b.items) ? b.items : [];
        const titles = raw.map((i: any) => typeof i === 'string' ? i : (i.title || i.name || '')).filter(Boolean);
        return {
          label: b.label || '时间段',
          start: this.normalizeTimeSlot(b.startTime || b.start),
          end: this.normalizeTimeSlot(b.endTime || b.end),
          focus: b.focus || titles.join('、'),
          taskIds: Array.isArray(b.taskIds) ? b.taskIds : [],
        };
      });
      return {
        date: context.date,
        headerGreeting: await this.sanitizeAiText(this.trimLeadingPunctuation(result.headerGreeting) || `今天有${totalItems}项任务需要关注，${criticalCount}项比较紧急。别担心，按优先级一步步处理就好。`),
        namePraise: result.namePraise || '',
        dailyGreeting: '',
        riskSummary: await this.sanitizeAiText(result.riskSummary || (todoCount > 5 ? '待办事项较多' : '风险可控')),
        aiSuggestion: '',
        overview: await this.sanitizeAiText(result.overview || `共${totalItems}项任务 | ${todoCount}待办`),
        focusItems: this.safeFocusItems(result.focusItems),
        timeBlocks: safeTimeBlocks,
        riskAlerts: result.riskAlerts || [],
        completionAdvice: '',
        projectBrief: await this.sanitizeAiText(result.projectBrief || ''),
        dailyQuote: await this.sanitizeAiText(result.dailyQuote || ''),
      };
    } catch {
      return {
        date: context.date,
        headerGreeting: `今天有${totalItems}项任务需要关注，别担心，按优先级逐步处理就好。`,
        namePraise: '',
        dailyGreeting: '',
        riskSummary: '风险可控',
        aiSuggestion: '',
        overview: `${totalItems}项任务`,
        focusItems: [], timeBlocks: [], riskAlerts: [],
        completionAdvice: '',
        projectBrief: '',
        dailyQuote: '',
      };
    }
  }

  /* 核心：对某供应商在某项目中的投标进行全方位 AI 分析 */

  async analyzeBid(
    projectId: string,
    supplierId: string,
    expertId?: string,
  ): Promise<AiAnalysisResult> {
    const [project, supplier] = await Promise.all([
      this.prisma.bidProject.findUnique({
        where: { id: projectId },
        include: { scoreItems: { orderBy: [{ category: 'asc' }, { createdAt: 'asc' }] }, suppliers: true },
      }),
      this.prisma.bidSupplier.findUnique({ where: { id: supplierId } }),
    ]);
    if (!project || !supplier) throw new Error('项目或供应商不存在');

    const scoreItems = project.scoreItems;

    // 1. 符合性检查 — 根据供应商实际状态动态生成
    const complianceCheck = this.runComplianceCheck(supplier, project);

    // 2. 风险分析 — 多维度评估
    const riskAnalysis = this.runRiskAnalysis(supplier, project);

    // 3. 评分建议 — 对每个评分项给出 AI 建议
    const scoreSuggestion = this.generateScoreSuggestions(supplier, scoreItems, project);

    // 4. 关键评审要点
    const keyPoints = this.generateKeyPoints(supplier, project, complianceCheck, riskAnalysis);

    // 汇总
    const overallScore = this.calcOverallScore(complianceCheck, riskAnalysis, scoreSuggestion);

    return {
      supplierName: supplier.supplierName,
      generatedAt: new Date().toISOString(),
      // 诚实标注：本接口为「规则预检」，非大模型结论——此前以 "WaterERP-AI" 名义呈现 hash 模拟数据会误导评标专家。
      model: '规则预检引擎 v2.0（Rules + Statistics，非 LLM）',
      isAi: false,
      methodology:
        '本结果为确定性规则与统计预检（符合性核对 + 风险因子 + 评分区间提示），未调用大模型，部分明细为占位示例，仅供评标参考，不得作为 AI 评审结论。',
      overall: overallScore,
      complianceCheck,
      riskAnalysis,
      scoreSuggestion,
      keyPoints,
    };
  }

  /* 符合性检查引擎 */

  private runComplianceCheck(supplier: any, project: any): { overall: string; score: number; items: ComplianceItem[] } {
    const items: ComplianceItem[] = [];

    // 投标函签字盖章 — 基于解密状态判断
    if (supplier.decryptStatus === 'SUCCESS') {
      items.push({ name: '投标函签字盖章', status: 'pass', detail: '投标函已按要求签字盖章，签章合法有效' });
    } else if (supplier.decryptStatus === 'DANGER') {
      items.push({ name: '投标函签字盖章', status: 'fail', detail: '投标函签章校验异常，可能存在代签或伪造签章风险' });
    } else {
      items.push({ name: '投标函签字盖章', status: 'warn', detail: '投标函已完成解密，签章信息待人工核验' });
    }

    // 营业执照 — 模拟检查
    const licenseOk = supplier.confirmStatus !== 'EXCEPTION';
    items.push({
      name: '营业执照',
      status: licenseOk ? 'pass' : 'fail',
      detail: licenseOk ? '营业执照在有效期内，经营范围覆盖本项目需求' : '营业执照信息异常，请人工核实',
    });

    // 资质证书 — 基于供应商名称生成差异
    const qualOk = !supplier.supplierName.includes('异常');
    if (qualOk) {
      const qualDetails = [
        '水利水电工程施工总承包一级资质，符合项目要求',
        '资质等级满足要求，有效期至 2028年',
        '资质证书齐全，安全生产许可证有效',
      ];
      items.push({ name: '资质证书', status: 'pass', detail: qualDetails[this.hashString(supplier.supplierName) % qualDetails.length] });
    } else {
      items.push({ name: '资质证书', status: 'fail', detail: '资质证书已过期或与项目要求不符' });
    }

    // 投标保证金
    if (supplier.confirmStatus === 'CONFIRMED') {
      items.push({ name: '投标保证金', status: 'pass', detail: '投标保证金已按时足额缴纳，到账确认' });
    } else if (supplier.confirmStatus === 'PENDING') {
      items.push({ name: '投标保证金', status: 'warn', detail: '保证金缴纳状态待确认，请核实收款凭证' });
    } else {
      items.push({ name: '投标保证金', status: 'fail', detail: '保证金缴纳异常，请立即核查' });
    }

    // 法定代表人授权书
    items.push({ name: '法定代表人授权书', status: 'pass', detail: '授权书内容完整，授权范围明确，签字盖章齐全' });

    // 投标方提交文件的完整性 — 模拟检查（称谓按采购方式切换：招标方式「标书」、其余「响应文件」）
    const bidDoc = bidDocumentLabel(project?.procurementMethod);
    const fileStatuses = [`${bidDoc}份数符合要求，电子文件格式正确`, `${bidDoc}完整，正本1份，副本4份`, `电子${bidDoc}已完整上传，附件无遗漏`];
    items.push({ name: `${bidDoc}完整性`, status: 'pass', detail: fileStatuses[this.hashString(supplier.id) % fileStatuses.length] });

    // 工期/交货期响应
    if (supplier.submitStatus === '已提交') {
      items.push({ name: '工期/交货期响应', status: 'pass', detail: `${bidDoc}明确响应了${tenderDocumentLabel(project?.procurementMethod)}要求的工期/交货期` });
    } else {
      items.push({ name: '工期/交货期响应', status: 'warn', detail: '工期承诺待确认' });
    }

    // 技术方案完整性
    items.push({ name: '技术方案完整性', status: 'pass', detail: '技术方案涵盖施工组织设计、质量保证措施、安全管理方案' });

    let overall: string;
    const failCount = items.filter(i => i.status === 'fail').length;
    const warnCount = items.filter(i => i.status === 'warn').length;
    const passCount = items.filter(i => i.status === 'pass').length;
    const score = Math.round((passCount * 100 + warnCount * 50) / items.length);

    if (failCount === 0 && warnCount === 0) overall = '全部符合';
    else if (failCount === 0 && warnCount <= 2) overall = '基本符合（有观察项）';
    else if (failCount <= 1) overall = '部分不符合，建议人工复核';
    else overall = '存在严重不符合项';

    return { overall, score, items };
  }

  /* 风险分析引擎 */

  private runRiskAnalysis(supplier: any, project: any): RiskItem[] {
    const risks: RiskItem[] = [];
    const seed = this.hashString(supplier.supplierName);

    // 资质风险
    risks.push({
      level: supplier.decryptStatus === 'DANGER' ? 'danger' : 'success',
      category: '资质',
      content: supplier.decryptStatus === 'DANGER'
        ? '供应商资质材料异常，存在资质造假风险，建议重点核查'
        : '供应商资质齐全，无异常记录，历史项目履约良好',
      confidence: 92,
    });

    // 报价风险 — 基于项目阶段
    if (project.stage === 'EVALUATING' || project.stage === 'OPENING') {
      const priceRisk = seed % 3;
      if (priceRisk === 0) {
        risks.push({ level: 'info', category: '报价', content: '报价处于竞争对手中位水平，竞争策略稳健', confidence: 78 });
      } else if (priceRisk === 1) {
        risks.push({ level: 'warning', category: '报价', content: '报价低于市场平均水平15%，需关注是否存在低于成本投标风险', confidence: 85 });
      } else {
        risks.push({ level: 'info', category: '报价', content: '报价偏高但处于合理区间，需评估性价比', confidence: 81 });
      }
    }

    // 技术风险
    const techRiskLevels = [0, 1, 2, 0, 0]; // 大部分正常
    const techIdx = seed % techRiskLevels.length;
    if (techRiskLevels[techIdx] === 0) {
      risks.push({ level: 'success', category: '技术', content: '技术方案中施工组织设计详细，关键路径分析清晰', confidence: 88 });
    } else if (techRiskLevels[techIdx] === 1) {
      risks.push({ level: 'warning', category: '技术', content: '技术方案部分细节不够清晰，缺少关键设备清单', confidence: 82 });
    } else {
      risks.push({ level: 'danger', category: '技术', content: '技术方案存在重大缺陷，未明确质量保证措施', confidence: 91 });
    }

    // 进度风险
    if (supplier.confirmStatus === 'CONFIRMED') {
      risks.push({ level: 'success', category: '进度', content: '施工进度计划合理，关键节点安排符合项目工期要求', confidence: 86 });
    } else {
      risks.push({ level: 'info', category: '进度', content: '进度计划基本合理，建议关注资源配置与工期匹配度', confidence: 79 });
    }

    // 业绩风险 — 固定分析点
    const perfScores = [
      { level: 'success' as const, content: '近3年同类项目业绩>5个，最大单项合同金额>5000万元', confidence: 90 },
      { level: 'info' as const, content: '同类项目经验中等，建议重点评审项目团队配置', confidence: 83 },
    ];
    risks.push({ ...perfScores[seed % 2], category: '业绩' });

    // 法律/合规风险
    risks.push({
      level: 'info',
      category: '合规',
      content: '供应商无重大诉讼记录，无行政处罚，信用评级良好',
      confidence: 87,
    });

    return risks;
  }

  /* 智能评分建议引擎 */

  private generateScoreSuggestions(
    supplier: any,
    scoreItems: any[],
    project: any,
  ): ScoreSuggestion[] {
    const seed = this.hashString(supplier.supplierName + supplier.id);
    const isHighPerformer = supplier.confirmStatus === 'CONFIRMED' && supplier.decryptStatus === 'SUCCESS';

    return scoreItems.map(item => {
      const max = Number(item.maxScore);
      if (max === 0) {
        return { category: item.category, name: item.name, suggestedScore: 0, minScore: 0, maxScore: 0, reason: '此项为符合性审查（通过/不通过），不计分', confidence: 100 };
      }

      // 基于供应商特征 + 评分类别生成差异化的建议分数
      let basePercent: number;
      switch (item.category) {
        case 'QUALIFICATION': basePercent = isHighPerformer ? 0.88 : 0.72; break;
        case 'BUSINESS': basePercent = 0.75 + (seed % 20) / 100; break;
        case 'TECHNICAL': basePercent = 0.70 + (seed % 25) / 100; break;
        case 'PRICE': basePercent = 0.78 + (seed % 18) / 100; break;
        case 'RESPONSIVE': basePercent = isHighPerformer ? 0.92 : 0.82; break;
        default: basePercent = 0.80;
      }

      const suggestedScore = Math.round(max * basePercent * 2) / 2;
      const confidence = 75 + (seed % 20);

      const reasonTemplates: Record<string, string[]> = {
        QUALIFICATION: ['资质齐全，等级符合要求', '基本满足资质要求，可进一步提供补充材料', '资质等级超出项目要求'],
        BUSINESS: ['商务方案完整，报价结构合理', '商务条款响应较好，部分可优化', '商务方案较为完善'],
        TECHNICAL: ['技术方案完善，创新点突出', '技术方案合理，部分细节可优化', '技术方案总体良好，建议关注施工难点'],
        PRICE: ['报价具有竞争力，处于合理区间', '价格评分基于基准价偏差计算', '报价策略合理'],
        RESPONSIVE: [`完全响应${tenderDocumentLabel(project?.procurementMethod)}要求`, '基本响应，部分条款需确认', '响应性良好'],
      };

      const reasons = reasonTemplates[item.category] || ['综合评估'];
      const reason = reasons[seed % reasons.length];

      return {
        category: item.category,
        name: item.name,
        suggestedScore,
        minScore: Math.max(0, suggestedScore - Math.round(max * 0.12)),
        maxScore: Math.min(max, suggestedScore + Math.round(max * 0.08)),
        reason,
        confidence,
      };
    });
  }

  /* 关键评审要点生成 */

  private generateKeyPoints(
    supplier: any,
    project: any,
    compliance: { items: ComplianceItem[] },
    risks: RiskItem[],
  ): string[] {
    const points: string[] = [];

    // 从符合性检查中提取关注点
    const problemItems = compliance.items.filter(i => i.status !== 'pass');
    if (problemItems.length > 0) {
      points.push(`⚠️ 注意：存在 ${problemItems.length} 项检查项需人工复核（${problemItems.map(i => i.name).join('、')}）`);
    } else {
      points.push('所有符合性检查项均已通过，文件齐全');
    }

    // 从风险分析中提取关键风险
    const highRisks = risks.filter(r => r.level === 'danger' || r.level === 'warning');
    if (highRisks.length > 0) {
      points.push(`🔍 重点关注风险点：${highRisks.map(r => r.category).join('、')}，建议详细评审`);
    }

    // 基于供应商的特征建议
    const bidDoc = bidDocumentLabel(project?.procurementMethod);
    if (supplier.decryptStatus === 'SUCCESS') {
      points.push(`该供应商已完成${bidDoc}解密，${bidDoc}完整可读`);
    }

    if (supplier.confirmStatus === 'CONFIRMED') {
      points.push('供应商已确认开标记录，无异议');
    }

    // 项目特定建议
    if (project.procurementMethod === '公开招标') {
      points.push('本项目为公开招标，建议严格按招标文件规定的评分标准进行评审');
    } else if (project.procurementMethod === '综合评分法') {
      points.push('本项目采用综合评分法，请全面评估技术、商务、价格各维度');
    }

    // 通用评审要点
    const universalPoints = [
      '建议横向对比所有投标人的技术方案，关注差异化的创新点',
      '价格评分应注意是否低于成本，如低于成本的应有合理解释',
      '评审时应独立判断，不受其他专家评分影响',
      `如发现${bidDoc}中存在不一致或矛盾之处，应记录并要求澄清`,
    ];

    // 随机补充 1-2 条通用要点
    const extraCount = 1 + (this.hashString(supplier.id) % 2);
    const shuffled = [...universalPoints].sort(() => this.hashString(supplier.id + 'extra') % 3 - 1);
    points.push(...shuffled.slice(0, extraCount));

    return points;
  }

  /* 综合评分计算 */

  private calcOverallScore(
    compliance: { score: number },
    risks: RiskItem[],
    suggestions: ScoreSuggestion[],
  ) {
    const riskScore = risks.reduce((s, r) => s + (r.level === 'danger' ? 0 : r.level === 'warning' ? 50 : 100), 0) / risks.length;

    const nonZeroSuggestions = suggestions.filter(s => s.maxScore > 0);
    const avgSuggestedPercent = nonZeroSuggestions.length > 0
      ? nonZeroSuggestions.reduce((s, sug) => s + (sug.suggestedScore / sug.maxScore), 0) / nonZeroSuggestions.length
      : 0.8;

    const overallScore = Math.round((compliance.score * 0.3 + riskScore * 0.3 + avgSuggestedPercent * 100 * 0.4));

    return {
      score: overallScore,
      level: overallScore >= 85 ? '优秀' : overallScore >= 70 ? '良好' : overallScore >= 60 ? '合格' : '需关注',
      breakdown: {
        compliance: { weight: 30, score: compliance.score },
        risk: { weight: 30, score: Math.round(riskScore) },
        scoring: { weight: 40, score: Math.round(avgSuggestedPercent * 100) },
      },
    };
  }

  /* 评分异常检测（管理端用） */

  async detectAnomalies(projectId: string) {
    const scores = await this.prisma.bidScoreRecord.findMany({
      where: { expert: { projectId } },
      include: { expert: true, scoreItem: true },
    });

    const expertScores: Record<string, { expertName: string; scores: { itemName: string; category: string; score: number; maxScore: number }[] }> = {};

    for (const s of scores) {
      const key = s.expert.expertName;
      if (!expertScores[key]) expertScores[key] = { expertName: key, scores: [] };
      expertScores[key].scores.push({
        itemName: s.scoreItem.name,
        category: s.scoreItem.category,
        score: Number(s.score),
        maxScore: Number(s.scoreItem.maxScore),
      });
    }

    const anomalies: { expertName: string; severity: 'high' | 'medium' | 'low'; detail: string }[] = [];

    const allExperts = Object.values(expertScores);
    if (allExperts.length < 2) return { anomalies, message: '需要至少2位专家才能进行偏差分析' };

    // 按评分项计算各专家的偏差
    const itemNames = [...new Set(scores.map(s => s.scoreItem.name))];
    for (const itemName of itemNames) {
      const itemScores = allExperts
        .map(e => ({
          expertName: e.expertName,
          score: e.scores.find(s => s.itemName === itemName)?.score ?? 0,
          max: e.scores.find(s => s.itemName === itemName)?.maxScore ?? 0,
        }))
        .filter(s => s.max > 0);

      if (itemScores.length < 2) continue;

      const avg = itemScores.reduce((sum, s) => sum + s.score, 0) / itemScores.length;
      const maxDeviation = Math.max(...itemScores.map(s => Math.abs(s.score - avg)));
      const threshold = Math.max(...itemScores.map(s => s.max)) * 0.2;

      if (maxDeviation > threshold) {
        const outlier = itemScores.find(s => Math.abs(s.score - avg) === maxDeviation);
        if (outlier) {
          anomalies.push({
            expertName: outlier.expertName,
            severity: maxDeviation > threshold * 2 ? 'high' : 'medium',
            detail: `在"${itemName}"评分项上，${outlier.expertName}(${outlier.score}) 与其他专家均值(${Math.round(avg)}) 偏差较大`,
          });
        }
      }
    }

    return {
      anomalies,
      total: anomalies.length,
      highCount: anomalies.filter(a => a.severity === 'high').length,
      analyzedAt: new Date().toISOString(),
    };
  }

  /* 供应商风险评分（管理端用） */

  async getSupplierRiskScores(projectId: string) {
    // 预取：投标方、提交、绩效均分、资质聚合（全部/过期）、项目预算
    const [suppliers, submissions, perfAgg, qualAgg, expiredAgg, budgetRow] = await Promise.all([
      this.prisma.bidSupplier.findMany({ where: { projectId } }),
      this.prisma.supplierBidSubmission.findMany({ where: { projectId } }),
      this.prisma.supplierEvaluation.groupBy({
        by: ['supplierId'],
        _count: { _all: true },
      }),
      this.prisma.supplierQualification.groupBy({ by: ['supplierId'], _count: { _all: true } }),
      this.prisma.supplierQualification.groupBy({
        by: ['supplierId'],
        where: { validTo: { lt: new Date() } },
        _count: { _all: true },
      }),
      this.prisma.procurementProject.findFirst({ where: { bidProjectId: projectId }, select: { budget: true } }),
    ]);

    // 仅对"已关联 supplierId"的投标方做资质/绩效查表
    const linkedSupplierIds = suppliers.map(s => s.supplierId).filter((x): x is string => !!x);
    const perfMap = new Map(perfAgg.filter(a => linkedSupplierIds.includes(a.supplierId)).map(a => [a.supplierId, { count: a._count._all }]));
    const qualMap = new Map(qualAgg.filter(a => linkedSupplierIds.includes(a.supplierId)).map(a => [a.supplierId, a._count._all]));
    const expiredMap = new Map(expiredAgg.filter(a => linkedSupplierIds.includes(a.supplierId)).map(a => [a.supplierId, a._count._all]));
    const budget = budgetRow?.budget ? Number(budgetRow.budget) : null;

    return suppliers.map(s => {
      const sub = submissions.find(x => x.supplierId === s.supplierId);
      const fileRefs = sub ? [sub.technicalFileAssetId, sub.businessFileAssetId, sub.coverLetterAssetId] : [];
      const fileCount = fileRefs.filter(Boolean).length;

      const totalQual = s.supplierId ? (qualMap.get(s.supplierId) ?? 0) : 0;
      const expiredQual = s.supplierId ? (expiredMap.get(s.supplierId) ?? 0) : 0;
      const perf = s.supplierId ? perfMap.get(s.supplierId) : undefined;

      const factors = computeRiskFactors({
        decryptStatus: s.decryptStatus,
        fileCount,
        fileTotal: 3,
        validQualifications: Math.max(0, totalQual - expiredQual),
        expiredQualifications: expiredQual,
        // 风险评分可能在解密前被管理端 dashboard 拉取——按 SUCCESS 守卫，
        // 未解密时 bidPrice=null（risk-score.compute 已用 null 兼容缺数据因子）。
        // 入库已密封，这里 openField 拆封；旧明文行经 legacy 兼容。
        bidPrice: s.decryptStatus === 'SUCCESS' && sub?.bidPrice
          ? Number(openField(sub.bidPrice, process.env.KMS_SECRET!))
          : null,
        budget,
        perfCount: perf?.count ?? 0,
      });
      const overall = Math.round(factors.reduce((sum, f) => sum + f.score, 0) / factors.length);
      const dataBacked = factors.filter(f => f.backedByData).length;
      return {
        id: s.id,
        supplierName: s.supplierName,
        overallRiskScore: overall,
        level: riskLevel(overall),
        factors: factors.map(f => ({ name: f.name, score: f.score, detail: f.detail })),
        confidence: Math.round((dataBacked / factors.length) * 100),
      };
    });
  }

  /* 工具方法 */

  private hashString(str: string): number {
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
      hash = ((hash << 5) - hash + str.charCodeAt(i)) | 0;
    }
    return Math.abs(hash);
  }

  /* AI 供应商智能选取（检索 → LLM 排序 → 规则兜底） */

  async recommendSuppliers(
    requirement: string,
    opts: {
      tags?: string[];
      maxCount?: number;
      excludedSupplierIds?: string[];
      projectContext?: Record<string, string>;
      companyId?: string; // admin 限定候选池公司（项目管理流程传项目归属公司）
      actor?: AuthenticatedUser; // 登录人（公司隔离视野来源；非 admin 强制本人公司，companyId 传参忽略防伪造）
      hardConditions?: HardConditions; // 硬性筛选条件（2026-11-04 spec）：空/缺省=行为与现状一致
    },
  ): Promise<SupplierSelectionResult> {
    const maxCount = Math.min(Math.max(opts.maxCount ?? 10, 1), 30);
    const reqGrams = this.tokenize(requirement);

    // 1. 检索：已入库供应商，可选分类 / 业务标签过滤
    const where: any = { status: 'APPROVED' };
    // 业务标签多选：候选池收敛到「命中任一标签」的供应商，使标签缺失者不再淹没匹配。
    if (opts.tags && opts.tags.length > 0) where.tags = { hasSome: opts.tags };
    // 排除已选供应商（重新选取时不重复推荐）
    if (opts.excludedSupplierIds && opts.excludedSupplierIds.length > 0) where.id = { notIn: opts.excludedSupplierIds };
    // 公司级数据隔离（2026-10-16）：候选池只含归属公司供应商，禁止全库推荐。
    // 多公司归属换形（2026-10-16）：APPROVED link 存在性替代单值 companyId（同供应商域读端口径）。
    // 非 admin 强制本人公司；admin 默认全部、由 companyId 切换（项目管理供应商邀请流程传项目归属公司快照）。
    Object.assign(where, supplierCompanyWhere(await this.companyScope.resolveScope(opts.actor, opts.companyId)));
    let suppliers = await this.prisma.supplier.findMany({
      where,
      include: {
        contacts: { orderBy: { isPrimary: 'desc' }, take: 10 }, // 全联系人（主优先，2026-10-27 邀请表格全列展示+逐联系人短信）
        qualifications: { select: { name: true, validTo: true }, take: 20 },
        // 硬性条件核验/LLM 证据（2026-11-04 spec）：业绩=自报记录（recordType=performance）；惩戒计数
        performances: { where: { recordType: 'performance' }, select: { projectName: true, description: true, signDate: true, createdAt: true }, orderBy: { signDate: 'desc' }, take: 50 },
        penalties: { select: { id: true } },
        evaluations: { select: { finalGrade: true, createdAt: true } },
        bidSuppliers: { where: { project: { stage: { notIn: ['ARCHIVED'] } } }, select: { id: true } },
      },
    });

    // 硬性条件三态核验（2026-11-04 spec）：必须级 FAIL 剔除、MISSING 保留；不传/空=零行为变化
    let hardChecks = new Map<string, ConditionCheck[]>();
    let hardFilteredOut: { supplierId: string; name: string; failedCondition: string }[] | undefined;
    let hardFilteredOutTotal: number | undefined;
    if (!hardConditionsEmpty(opts.hardConditions)) {
      const latestGrade = new Map<string, string | null>();
      for (const s of suppliers) {
        const evs: { finalGrade: string; createdAt: Date }[] = (s as any).evaluations || [];
        latestGrade.set(
          s.id,
          evs.length > 0 ? evs.reduce((a, b) => (a.createdAt >= b.createdAt ? a : b)).finalGrade : null,
        );
      }
      const verdict = filterPoolByHardConditions(suppliers as any, opts.hardConditions!, latestGrade);
      const keptIds = new Set(verdict.kept.map((k) => k.id));
      suppliers = suppliers.filter((s) => keptIds.has(s.id));
      hardChecks = verdict.checksBySupplier;
      // 响应体防膨胀：剔除名单封顶 300 条，真实总数以 filteredOutTotal 透出（前端徽标用总数）
      hardFilteredOutTotal = verdict.filteredOut.length;
      hardFilteredOut = verdict.filteredOut.slice(0, 300);
      if (suppliers.length === 0) {
        return {
          requirement,
          engine: 'rules',
          model: 'WaterERP Rules Engine',
          candidatePool: 0,
          summary: `硬性筛选条件剔除了全部 ${verdict.filteredOut.length} 家候选供应商，请放宽条件后重试。`,
          recommendations: [],
          conditionsCheck: [],
          filteredOut: hardFilteredOut,
          filteredOutTotal: hardFilteredOutTotal,
          generatedAt: new Date().toISOString(),
        };
      }
    }

    // 2. 关键词 n-gram 重叠度评分 → 取 top 候选池
    const scored = suppliers.map((s) => {
      const textSet = new Set(this.tokenize(this.supplierText(s)));
      let hits = 0;
      for (const g of reqGrams) if (textSet.has(g)) hits++;
      const overlap = reqGrams.length > 0 ? hits / reqGrams.length : 0;
      return { supplier: s, overlap, hits };
    });
    scored.sort((a, b) => b.overlap - a.overlap || b.hits - a.hits);

    // 多维加权评分 + 加权随机采样：纯 n-gram 排序每次结果固定，字符匹配低但语义相关的
    // 供应商永不进 LLM 视线，评价等级/忙闲等择优维度也缺席——①多维归一化评分（overlap/
    // 评价/标签/资质/忙闲）→②加权随机采样（高分概率高、中低分保多样性），确定性前 40 强必达 LLM。
    const COMPOSITE_CORE = 40;  // 确定性核心数
    const COMPOSITE_POOL = 110; // 总候选池（≤110 以适配 LLM 推理模型 token 预算）
    const SAMPLE_POOL = 300;    // 加权随机采样的候选范围（前 300 名）

    // 归一化用极值
    const overlapMax = scored[0]?.overlap || 1;
    const allHits = scored.map(s => s.hits);
    const hitsMax = Math.max(...allHits, 1);
    const allEvalGrades = scored.map(s => {
      const evals: any[] = (s.supplier as any).evaluations || [];
      return evals.length > 0 ? evals[0].finalGrade : null;
    });
    const allActive = scored.map(s => ((s.supplier as any).bidSuppliers || []).length);
    const activeMax = Math.max(...allActive, 1);
    const allQualCounts = scored.map(s => ((s.supplier as any).qualifications || []).length);
    const qualMax = Math.max(...allQualCounts, 1);
    // 标签命中：需求 n-gram 命中供应商标签关键词
    const supplierTagsCache = new Map<string, Set<string>>();
    const tagHits = scored.map(s => {
      const sid = (s.supplier as any).id as string;
      if (!supplierTagsCache.has(sid)) {
        const tags: string[] = (s.supplier as any).tags || [];
        supplierTagsCache.set(sid, new Set(tags.flatMap(t => this.tokenize(t))));
      }
      const tSet = supplierTagsCache.get(sid)!;
      let th = 0; for (const g of reqGrams) if (tSet.has(g)) th++;
      return th;
    });
    const tagMax = Math.max(...tagHits, 1);

    const scoredWithComposite = scored.map((s, i) => {
      const evals: any[] = (s.supplier as any).evaluations || [];
      const evalGrade = evals.length > 0 ? evals[0].finalGrade : null;
      const active = ((s.supplier as any).bidSuppliers || []).length;
      const qualCount = ((s.supplier as any).qualifications || []).length;

      // 维度归一化到 0-1
      const overlapNorm = s.overlap / overlapMax;                          // 0-1
      const evalNorm = evalGrade === 'A' ? 1 : evalGrade === 'B' ? 0.8     // 0.3-1
        : evalGrade === 'C' ? 0.6 : evalGrade === 'D' ? 0.4 : 0.3;
      const tagNorm = tagHits[i] / tagMax;                                 // 0-1
      const qualNorm = qualCount / qualMax;                                // 0-1
      const busyNorm = activeMax > 0 ? 1 - (active / activeMax) * 0.5 : 1; // 0.5-1（忙→低分）

      // 加权求和：overlap 权重最高，评价+标签次之，资质+忙闲辅助
      const composite = overlapNorm * 0.40
        + evalNorm * 0.22
        + tagNorm * 0.18
        + qualNorm * 0.10
        + busyNorm * 0.10;
      return { ...s, composite };
    });
    scoredWithComposite.sort((a, b) => b.composite - a.composite);

    // ① 确定性核心：前 COMPOSITE_CORE 强每次必到，保证匹配度不降
    const core = scoredWithComposite.slice(0, COMPOSITE_CORE);

    // ② 加权随机采样：排名 41-SAMPLE_POOL（过滤掉无任何字符重叠+标签重叠的无效候选）
    const midPool = scoredWithComposite.slice(COMPOSITE_CORE, SAMPLE_POOL)
      .filter(s => s.overlap > 0 || tagHits[scored.indexOf(s as any)] > 0);

    // 加权抽样：composite 分数 ^ 1.5 作为权重（拉开差距，高分者概率显著更高）
    const randomPick = Math.min(COMPOSITE_POOL - core.length, midPool.length);
    const sampled: typeof midPool = [];
    const remaining = midPool.map((s) => ({ s, w: Math.pow(s.composite, 1.5) }));
    let currentSum = remaining.reduce((a, b) => a + b.w, 0);
    for (let k = 0; k < randomPick && remaining.length > 0; k++) {
      let r = Math.random() * currentSum;
      let idx = 0;
      for (let i = 0; i < remaining.length; i++) {
        r -= remaining[i].w;
        if (r <= 0 || i === remaining.length - 1) { idx = i; break; }
      }
      sampled.push(remaining[idx].s);
      currentSum -= remaining[idx].w;
      remaining.splice(idx, 1);
    }

    const pool = [...core, ...sampled].sort((a, b) => b.composite - a.composite);
    const supplierMap = new Map(pool.map(({ supplier: s }) => [s.id, s]));
    // 评价 + 忙闲状态汇总
    // level = 前端 SupplierRecommendation.evaluation.level 契约字段（2026-09-09 修正：
    // 此前存 finalGrade，前端读 level → 对比面板评价等级恒「暂无」）
    const evalMap = new Map<string, { level: string; count: number }>();
    const activeMap = new Map<string, number>();
    for (const { supplier: s } of pool) {
      const evals: { finalGrade: string; createdAt: Date }[] = (s as any).evaluations || [];
      if (evals.length > 0) {
        // 取最新一条评价的最终等级（createdAt 最大者；原先依赖默认序取 evals[0] 不稳）
        const latest = evals.reduce((a, b) => (a.createdAt >= b.createdAt ? a : b));
        evalMap.set(s.id, { level: latest.finalGrade || '', count: evals.length });
      }
      activeMap.set(s.id, ((s as any).bidSuppliers || []).length);
    }
    const enrichment = { evalMap, activeMap };
    const candidates = pool.map(({ supplier: s }) => ({
      id: s.id,
      name: s.name,
      businessScope: s.businessScope || '',
      tags: (s.tags || []) as string[],
      qualificationText: (s.qualifications || []).map((q) => q.name).join('；'),
      enterpriseType: s.enterpriseType,
      legalPerson: s.legalPerson,
      // ── 库内证据（2026-11-04 spec）：行业/资质全名/业绩摘要/惩戒/注册资本 ──
      industry: (s as any).industry || undefined,
      qualificationNames: ((s.qualifications || []) as { name: string }[]).map((q) => q.name).slice(0, 8),
      performanceSummary:
        ((s as any).performances || []).length > 0
          ? `近期业绩${(s as any).performances.length}项（${(s as any).performances
              .slice(0, 2)
              .map((p: any) => p.projectName)
              .filter(Boolean)
              .join('、')}）`
          : undefined,
      penaltyCount: ((s as any).penalties || []).length,
      registeredCapital: s.registeredCapital || undefined,
      // C3：把规则阶段已算出的履约/评价数据喂给 LLM，使排序真正体现「择优」而非仅语义匹配。
      // 2026-11-04 修复：evalGrade→evalLevel（接口字段名，此前漂移致评价从未进 LLM 行）。
      evalLevel: evalMap.get(s.id)?.level,
      evalCount: evalMap.get(s.id)?.count,
      activeProjects: activeMap.get(s.id) ?? 0,
    }));

    // 3. LLM 排序（失败重试一次再降级规则引擎，确保正选和补选的一致性）；核验标记随行（硬性条件启用时）
    const hardCheckMarks = hardChecks.size > 0 ? hardChecks : undefined;
    let llm = await this.selectionAi.rankCandidates(requirement, candidates, maxCount, opts.projectContext, hardCheckMarks);
    if (!llm || llm.recommendations.length === 0) {
      // 重试一次：缓解 API 瞬时不可用导致的正选/补选分数不可比
      this.logger.warn('LLM supplier selection failed, retrying once...');
      llm = await this.selectionAi.rankCandidates(requirement, candidates, maxCount, opts.projectContext, hardCheckMarks);
    }

    let recommendations: SupplierRecommendation[];
    let summary: string;
    let engine: 'deepseek' | 'rules';

    if (llm && llm.recommendations.length > 0) {
      engine = 'deepseek';
      summary = await this.sanitizeAiText(llm.summary);
      const recs = llm.recommendations
        .map((r) => this.toRecommendation(r.id, r.score, r.reason, supplierMap, enrichment))
        .filter((r): r is SupplierRecommendation => r !== null);
      recommendations = await Promise.all(
        recs.map(async (r) => ({ ...r, reason: await this.sanitizeAiText(r.reason) })),
      );
    } else {
      engine = 'rules';
      summary = this.fallbackSummary(pool.length, maxCount);
      // 规则引擎分数区间抬高到 40-80（原 20-60），使降级结果更接近 LLM 评分范围，减少用户体验落差
      recommendations = pool
        .slice(0, maxCount)
        .map(({ supplier: s, overlap }) =>
          this.toRecommendation(s.id, Math.round(40 + overlap * 40), this.fallbackReason(s, overlap), supplierMap, enrichment)!,
        )
        .filter(Boolean);
    }

    const result = {
      requirement,
      engine,
      model: engine === 'deepseek'
        ? process.env.DEEPSEEK_MODEL ?? 'deepseek-v4-flash'
        : 'WaterERP Rules Engine',
      candidatePool: candidates.length,
      summary,
      recommendations,
      // 硬性条件核验结果（仅传入 hardConditions 时；键=推荐供应商）
      ...(hardFilteredOut
        ? {
            conditionsCheck: recommendations.map((r) => ({
              supplierId: r.supplierId,
              checks: hardChecks.get(r.supplierId) ?? [],
            })),
            filteredOut: hardFilteredOut,
            filteredOutTotal: hardFilteredOutTotal,
          }
        : {}),
      generatedAt: new Date().toISOString(),
    };

    // 自动落取选取历史（A2），供「选取历史/恢复候选名单」使用；失败不影响主流程。
    void this.saveSelectionHistoryRecord({
      requirement,
      resultSummary: summary,
      recommendations,
      candidatePool: candidates.length,
    }).catch(() => {});

    return result;
  }

  private supplierText(s: any): string {
    return [
      s.name,
      s.industry,
      s.enterpriseType,
      s.businessScope,
      (s.tags || []).join(' '), // 业务标签纳入 n-gram 重叠评分：标签是浓缩关键词，显著提升规则阶段命中。
      (s.qualifications || []).map((q: any) => q.name).join(' '),
    ]
      .filter(Boolean)
      .join(' ');
  }

  /** 中文 n-gram(2/3-gram) + 英文整词 分词，用于无分词器下的重叠度匹配 */
  private tokenize(text: string): string[] {
    if (!text) return [];
    const cleaned = text.replace(/[^一-龥A-Za-z0-9]/g, ' ');
    const grams = new Set<string>();
    for (const word of cleaned.split(/\s+/)) {
      if (!word) continue;
      if (/[一-龥]/.test(word)) {
        for (let n = 2; n <= 3; n++) {
          for (let i = 0; i + n <= word.length; i++) grams.add(word.slice(i, i + n));
        }
        if (word.length <= 3) grams.add(word);
      } else {
        grams.add(word.toLowerCase());
      }
    }
    return [...grams];
  }

  private toRecommendation(
    id: string,
    score: number,
    reason: string,
    supplierMap: Map<string, any>,
    enrichment?: { evalMap: Map<string, any>; activeMap: Map<string, number> },
  ): SupplierRecommendation | null {
    const s = supplierMap.get(id);
    if (!s) return null;
    return {
      supplierId: s.id,
      name: s.name,
      matchScore: score,
      reason,
      legalPerson: s.legalPerson,
      enterpriseType: s.enterpriseType,
      tags: (s.tags || []) as string[],
      contacts: (s.contacts || []).map((c: any) => ({
        name: c.name,
        // 邀请场景明文出口（2026-10-12 用户裁定，口径同 supplier.service 遴选视图）：
        // 选取页联系人用于电话联系，无点击揭示机制，掩码/密文即不可见；存储仍密封。
        // 漏接时密态 sm1:... 密文直出确认页（2026-10-16 实录）。
        phone: openPiiForMask(c.phone),
        isPrimary: c.isPrimary,
      })),
      evaluation: enrichment?.evalMap.get(id),
      activeProjects: enrichment?.activeMap.get(id) ?? 0,
      // 对比面板扩充
      supplierNo: s.supplierNo,
      businessScope: (s.businessScope || '').slice(0, 300) || undefined,
      qualifications: ((s.qualifications || []) as { name: string }[]).map((q) => q.name).slice(0, 5),
      registeredCapital: s.registeredCapital || undefined,
      region: s.region || undefined,
      industry: s.industry || undefined,
      registeredAddress: (s.registeredAddress || '').slice(0, 80) || undefined,
    };
  }

  private fallbackSummary(poolSize: number, maxCount: number): string {
    if (poolSize === 0) return '未在供应商库中找到与采购需求匹配的候选供应商，请调整需求描述或筛选条件后重试。';
    const scope = '全库';
    return `基于关键词与经营范围匹配，从${scope}候选中筛选出最多 ${maxCount} 家相关供应商（规则引擎；如需更精准的语义推荐，请确保已配置 DeepSeek AI 服务）。`;
  }

  private fallbackReason(s: any, overlap: number): string {
    const parts: string[] = [];
    if (s.industry) parts.push(`属「${s.industry}」行业`);
    const tags: string[] = (s.tags || []).slice(0, 3);
    if (tags.length > 0) parts.push(`业务标签含「${tags.join('、')}」`);
    if (overlap > 0.3) parts.push('经营范围与需求高度相关');
    else if (overlap > 0.1) parts.push('经营范围部分匹配采购需求');
    else parts.push('可纳入候选比较');
    return parts.join('，') + '。';
  }

  private readonly logger = new Logger(AiService.name);

  /** 全局 AI 评分校准（跨项目采纳率 + category 偏差 + top 偏差项） */
  async getAiCalibration() {
    const deltas = await this.prisma.bidScoreDelta.findMany({
      where: { expertReportConfirmed: true },
    });
    if (!deltas.length) return null;
    const itemIds = [...new Set(deltas.map((d) => d.scoreItemId))];
    const items = await this.prisma.bidScoreItem.findMany({
      where: { id: { in: itemIds } },
      select: { id: true, category: true, name: true },
    });
    return buildCalibration(
      deltas.map((d) => ({
        scoreItemId: d.scoreItemId,
        expertScore: Number(d.expertScore),
        aiScore: Number(d.aiScore),
        delta: Number(d.delta),
        accepted: d.accepted,
      })),
      items,
    );
  }

  async dashboardSummary(context: {
    supplier?: { total: number; approved: number; pending: number; risk: number };
    announcement?: { total: number; published: number; draftLike: number };
    expert?: { total: number; active: number; unfinished: number };
  }) {
    const s = context.supplier || { total: 0, approved: 0, pending: 0, risk: 0 };
    const a = context.announcement || { total: 0, published: 0, draftLike: 0 };
    const e = context.expert || { total: 0, active: 0, unfinished: 0 };

    if (!this.llm.getModel()) {
      return this.fallbackInsight(s, a, e);
    }

    const supplierApprovalPct = s.total > 0 ? Math.round((s.approved / s.total) * 100) : 0;
    const announcementPubPct = a.total > 0 ? Math.round((a.published / a.total) * 100) : 0;
    const expertCompletionRate = (e.active + Math.max(e.unfinished || 0, 0)) > 0
      ? Math.round(((e.active || 0) / ((e.active || 0) + (e.unfinished || 0))) * 100) : 0;

    const systemPrompt = [
      '你是"水叮当"——四川省水利发展集团有限公司招采ERP的AI采购运营分析师。你服务于采购管理部门的日常运营决策。',
      '',
      '# 角色设定',
      '你是一位在水利行业有10年经验的采购运营总监，现在转型为AI助手。你的分析风格：',
      '- 从数据中读出业务含义，而不是复述数字。',
      '- 关注审批积压、资源利用率、流程瓶颈、数据质量。',
      '- 对每个模块给出独立的健康度判断和依据。',
      '- 在模块之间建立关联分析（例如：供应商入库慢→可参与投标的供应商少→竞争不充分）。',
      '- 语言干练专业，不堆砌术语，每句话都有信息量。',
      '',
      '# 业务理解',
      '四川省水利发展集团有限公司是省属水利投资建设集团，采购业务覆盖工程建设、设备采购、信息化和服务四大类。',
      '招采ERP管理以下业务中心：',
      '',
      '1. 信息发布中心（/notice）：管理采购公告、中标公告、政策法规、平台通知。',
      '   - 已发布比例低意味着对外信息公开不足，影响供应商获取采购机会。',
      '   - 待完善数量多意味着采购需求描述不完整，可能导致后续澄清说明增多。',
      '',
      '2. 供应商管理中心（/supplier）：管理供应商注册、审核、入库、评价、变更、停用和黑名单。',
      '   - 入库率 = 已入库/总量，反映供应商资源池的健康程度。',
      '   - 待审积压意味着新供应商无法及时参与投标，直接影响采购竞争充分性。',
      '   - 停用/黑名单数量需要关注是否在合理范围内（通常不超过总量的10%）。',
      '',
      '3. 专家管理中心（/expert）：管理评标专家库、抽取分配、回避管理、履职评价。',
      '   - 专家总量决定了评标工作的可调度弹性。',
      '   - 未完成事项数反映专家履职的及时性。',
      '   - 专家参与项目数反映专家资源的利用效率。',
      '',
      '# 跨模块关联分析原则',
      '- 供应商待审积压 + 投标项目少 → 采购竞争不充分。',
      '- 公告发布率低 + 供应商已入库多 → 信息触达不足，供应商有资源但无机会。',
      '- 专家总量充足但履职完成率低 → 可能存在分配不合理或回避关系过多。',
      '',
      '# 输出格式（必须严格返回JSON，无任何其他文字）',
      '{',
      '  "overview": "一段80-120字的运营总评，包含对各模块的独立判断和之间的关联分析，语气专业",',
      '  "moduleInsights": [',
      '    {',
      '      "module": "模块名称",',
      '      "status": "健康|关注|待处理",',
      '      "analysis": "40-60字的详细分析，包含数据解读和业务影响",',
      '      "path": "/supplier/approval",',
      '      "tone": "blue|green|orange|purple|cyan",',
      '      "metrics": ["关键数字1", "关键数字2"]',
      '    }',
      '  ],',
      '  "crossInsight": "50-80字的跨模块关联洞察，指出最值得关注的系统性问题",',
      '  "suggestions": [',
      '    {"priority": 1, "text": "具体可执行的行动建议", "path": "/supplier/approval", "impact": "高|中|低"},',
      '    {"priority": 2, "text": "具体可执行的行动建议", "path": "/notice", "impact": "中"}',
      '  ]',
      '}',
      '',
      '# 关键路径映射',
      '信息发布中心→/notice  供应商审批→/supplier/approval  供应商库→/supplier/repository',
      '专家库→/expert/repository  专家评价→/expert/evaluation',
      '',
      '# tone 规则：积压/异常→orange，健康→green，信息→blue，专家→purple',
      'moduleInsights 必须覆盖3个模块，不要遗漏。metrics 字段放2个最有意义的数字。',
    ].join('\n');

    const userPrompt = [
      '# 当前运营数据快照',
      '',
      '## 信息发布中心',
      `总量 ${a.total} 条 | 已发布 ${a.published} 条（占比 ${announcementPubPct}%）| 待完善/草稿 ${a.draftLike} 条`,
      a.draftLike > 0 ? `→ 有 ${a.draftLike} 条信息尚未完成发布流程，可能处于草稿或待审核状态。` : '→ 信息发布通道畅通，无积压。',
      '',
      '## 供应商管理中心',
      `总量 ${s.total} 家 | 已入库 ${s.approved} 家（入库率 ${supplierApprovalPct}%）| 待审批 ${s.pending} 家 | 停用/黑名单 ${s.risk} 家`,
      s.pending > 0 ? `→ ${s.pending} 家供应商等待入库审核，是当前供应商管理的核心待办事项。` : '',
      s.risk > 0 ? `→ 有 ${s.risk} 家供应商处于停用或黑名单状态，需要确认是否需要清理或恢复。` : '',
      '',
      '## 专家管理中心',
      `总量 ${e.total} 名 | 进行中项目 ${e.active} 项 | 未完成事项 ${e.unfinished} 项 | 履职完成率 ${expertCompletionRate}%`,
      e.unfinished > 0 ? `→ ${e.unfinished} 项专家事项待完成，可能影响评标进度。` : '→ 专家履职情况良好。',
      '',
      '# 分析要求',
      '请以采购运营总监的视角，对上述三个模块进行逐一分析和跨模块关联洞察。',
      '每个模块的分析需要引用具体数字，说明业务含义和潜在影响。',
      '跨模块洞察需要找到两个以上模块之间的关联性问题。',
      '建议需要按优先级排列，每条附上预期影响（高/中/低）。',
    ].join('\n');

    try {
      // 统一走 LlmService 网关；retries: 0 保住 15s 预算（驾驶舱加载敏感，重试会拖到 ~45s）
      const text = (
        await this.llm.chat(systemPrompt, userPrompt, 0.3, undefined, undefined, {
          model: process.env.DEEPSEEK_MODEL || 'deepseek-v4-flash',
          maxTokens: 3072, // 推理模型思维链预算（reasoning 单次可达 1400+，正文另需空间）
          timeoutMs: 15_000,
          retries: 0,
        })
      ).trim();
      const parsed = JSON.parse(text);
      const moduleInsights = Array.isArray(parsed.moduleInsights)
        ? parsed.moduleInsights.filter((m: any) => m.module && m.analysis)
        : [];
      return {
        overview: await this.sanitizeAiText(parsed.overview || '运营态势正常'),
        moduleInsights: await Promise.all(
          moduleInsights.map(async (m: any) => ({ ...m, analysis: await this.sanitizeAiText(m.analysis) })),
        ),
        crossInsight: await this.sanitizeAiText(parsed.crossInsight || ''),
        highlights: Array.isArray(parsed.highlights) ? parsed.highlights.filter((h: any) => h.module && h.path) : [],
        suggestions: await Promise.all(
          (Array.isArray(parsed.suggestions) ? parsed.suggestions.filter((s: any) => s.text && s.path) : [])
            .map(async (s: any) => ({ ...s, text: await this.sanitizeAiText(s.text) })),
        ),
      };
    } catch (err: any) {
      this.logger.warn(`DeepSeek dashboard-summary error: ${err.message}`);
      return this.fallbackInsight(s, a, e);
    }
  }

  private fallbackInsight(s: any, a: any, e: any) {
    const approvalPct = s.total > 0 ? Math.round((s.approved / s.total) * 100) : 0;
    const pubPct = a.total > 0 ? Math.round((a.published / a.total) * 100) : 0;
    const totalIssues = s.pending + a.draftLike + e.unfinished;
    const hasSupplierRisk = s.risk > 0;

    const moduleInsights: any[] = [
      {
        module: '信息发布中心',
        status: a.draftLike > 3 ? '待处理' : a.draftLike > 0 ? '关注' : '健康',
        analysis: a.total === 0
          ? '信息发布中心暂无数据，建议尽快发布集团首条采购公告或政策文件，启动信息发布流程。'
          : a.draftLike > 3
            ? `信息发布总量${a.total}条，但仍有${a.draftLike}条处于草稿或待发布状态（发布率仅${pubPct}%），信息发布效率偏低。公告未发布意味着供应商无法获取采购机会，直接影响项目推进节奏。`
            : a.draftLike > 0
              ? `信息发布总量${a.total}条，已发布${a.published}条，发布率${pubPct}%。有${a.draftLike}条待完善，建议尽快完成剩余信息的发布流程以保持信息透明度。`
              : `信息发布总量${a.total}条，全部已发布，发布率100%。信息发布通道畅通，供应商可及时获取采购信息。`,
        path: '/notice',
        tone: a.draftLike > 3 ? 'orange' : a.draftLike > 0 ? 'blue' : 'green',
        metrics: [`总量${a.total}条`, pubPct > 0 ? `发布率${pubPct}%` : '暂无数据'],
      },
      {
        module: '供应商管理中心',
        status: s.pending > 2 ? '待处理' : s.pending > 0 ? '关注' : hasSupplierRisk ? '关注' : '健康',
        analysis: s.total === 0
          ? '供应商库暂无数据。供应商是采购业务的基础资源，建议尽快通过注册审核或批量导入方式建立首批供应商档案。'
          : s.pending > 2
            ? `供应商总量${s.total}家，入库率${approvalPct}%，当前有${s.pending}家供应商等待入库审核，审批积压较为明显。审核延迟将导致这些供应商无法参与当前采购项目，建议优先处理。`
            : s.pending > 0
              ? `供应商总量${s.total}家，已入库${s.approved}家，入库率${approvalPct}%。有${s.pending}家待审批，供应商资源池总体健康。`
              : hasSupplierRisk
                ? `供应商总量${s.total}家，入库率${approvalPct}%。但存在${s.risk}家停用或黑名单供应商，需要定期复核状态。`
                : `供应商总量${s.total}家，已入库${s.approved}家，入库率${approvalPct}%。资源池健康，审批通道畅通。`,
        path: s.pending > 0 ? '/supplier/approval' : '/supplier/repository',
        tone: s.pending > 2 ? 'orange' : 'green',
        metrics: [`总量${s.total}家`, `入库率${approvalPct}%`],
      },
      {
        module: '专家管理中心',
        status: e.unfinished > 2 ? '待处理' : e.unfinished > 0 ? '关注' : '健康',
        analysis: e.total === 0
          ? '专家库暂无数据。评标专家是评标工作的核心资源，建议尽快录入首批专家信息，并建立专业分类体系。'
          : e.unfinished > 2
            ? `专家${e.total}名，当前${e.active}项评标进行中，但有${e.unfinished}项履职事项未完成。履职延迟可能影响评标质量评价和后续专家抽取。`
            : e.unfinished > 0
              ? `专家${e.total}名，${e.active}项评标进行中，${e.unfinished}项未完成。资源充足，需关注个别专家的履职及时性。`
              : `专家${e.total}名，${e.active}项评标进行中。专家评标工作有序推进，履职情况良好。`,
        path: e.unfinished > 0 ? '/expert/evaluation' : '/expert/repository',
        tone: e.unfinished > 2 ? 'orange' : e.unfinished > 0 ? 'purple' : 'green',
        metrics: [`${e.total}名专家`, `${e.active}项进行中`],
      },
    ];

    const crossParts: string[] = [];
    if (s.pending > 0 && a.total > 0) {
      crossParts.push('供应商审批积压可能导致可参与投标的供应商不足，影响采购项目的竞争充分性');
    }
    if (a.draftLike > 0 && a.published > 0) {
      crossParts.push(`信息发布率达${pubPct}%，但仍有${a.draftLike}条待完善，建议优先完成涉及当前采购项目的信息发布`);
    }
    if (e.active > 0 && e.unfinished > 0) {
      crossParts.push(`专家${e.active}项评标进行中但${e.unfinished}项未完成，建议排查是否存在分配不均或回避流程过长的问题`);
    }
    const crossInsight = crossParts.length > 0
      ? crossParts.join('。')
      : '各模块间暂无明显的关联性问题，建议按常规流程推进各项业务';

    const suggestions: any[] = [];
    if (s.pending > 0) suggestions.push({ priority: 1, text: `处理${s.pending}家待审批供应商的入库审核，确保新供应商能及时参与采购`, path: '/supplier/approval', impact: '高' });
    if (a.draftLike > 0) suggestions.push({ priority: suggestions.length + 1, text: `完成${a.draftLike}条待完善公告的编辑和发布，提高信息透明度`, path: '/notice', impact: '高' });
    if (e.unfinished > 0) suggestions.push({ priority: suggestions.length + 1, text: `跟进${e.unfinished}项专家未完成事项，保障评标工作的完整性和及时性`, path: '/expert/evaluation', impact: '中' });
    if (s.approved > 0 && s.pending === 0 && suggestions.length < 3) {
      suggestions.push({ priority: suggestions.length + 1, text: '对已入库供应商进行分类梳理和绩效评价，优化资源池结构', path: '/supplier/evaluation', impact: '低' });
    }

    const overviewParts: string[] = [];
    if (s.total > 0) overviewParts.push(`供应商库${s.total}家（入库率${approvalPct}%）`);
    if (a.total > 0) overviewParts.push(`信息发布${a.total}条（发布率${pubPct}%）`);
    if (e.total > 0) overviewParts.push(`专家${e.total}名（${e.active}项进行中）`);
    const overview = overviewParts.length > 0
      ? `各中心运行概况：${overviewParts.join('，')}。` + (totalIssues > 0 ? `当前共有${totalIssues}项待处理事项需要关注。` : '各模块运行平稳，无积压事项。')
      : '各业务中心暂无活跃数据。建议按实际业务需求逐步初始化：信息发布中心录入首条公告、供应商管理中心注册首批供应商、专家管理中心建立专家库。';

    return { overview, moduleInsights, crossInsight, highlights: [], suggestions: suggestions.slice(0, 4) };
  }


  /** 工作画像 — AI 生成个性化的用户工作风格分析与叙事 */
  async analyzeWorkPortrait(context: {
    userContext?: { role?: string; displayName?: string; username?: string };
    auditActivities?: { action: string; resourceType?: string; createdAt: string }[];
    taskSummary?: { total: number; completed: number; byType: Record<string, number> };
  }): Promise<{
    narrative: string;
    metrics: {
      totalApprovals: number;
      avgResponseHours: number;
      completionStreak: number;
      peakDay: string; peakPeriod: string;
    };
    domainFocus: { label: string; pct: number }[];
  }> {
    const userName = context.userContext?.displayName || context.userContext?.username || '用户';
    const activities = context.auditActivities || [];
    const tasks = context.taskSummary || { total: 0, completed: 0, byType: {} };

    const approvalActs = activities.filter(a =>
      ['SUPPLIER_APPROVE','SUPPLIER_REJECT','SUPPLIER_RETURN','PASSWORD_REQUEST_APPROVE'].includes(a.action)
    );

    // Compute simple stats for AI context (not for display — AI generates the narrative)
    const sorted = [...approvalActs].sort((a,b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
    let totalGap = 0; let gapCount = 0;
    for (let i = 1; i < sorted.length; i++) {
      const gap = (new Date(sorted[i].createdAt).getTime() - new Date(sorted[i-1].createdAt).getTime()) / 3600000;
      if (gap > 0 && gap < 72) { totalGap += gap; gapCount++; }
    }
    const avgHours = gapCount > 0 ? Math.round((totalGap / gapCount) * 10) / 10 : 0;
    const avgHoursStr = avgHours > 0 ? `${avgHours}小时` : '暂无数据';

    const hourCounts = new Array(24).fill(0);
    const dayCounts = new Array(7).fill(0);
    for (const a of approvalActs) {
      const d = new Date(a.createdAt);
      hourCounts[d.getHours()]++;
      dayCounts[d.getDay()]++;
    }
    const peakHour = hourCounts.indexOf(Math.max(...hourCounts));
    const peakDayIdx = dayCounts.indexOf(Math.max(...dayCounts));
    const periodLabels = { 0:'深夜',6:'清晨',10:'上午',12:'午后',14:'下午',18:'晚间' };
    let period = '上午';
    for (const [h, label] of Object.entries(periodLabels)) {
      if (peakHour >= Number(h)) period = label;
    }
    const dayLabels = ['周日','周一','周二','周三','周四','周五','周六'];

    // Completion streak
    let streak = 0;
    for (let i = 0; i < 30; i++) {
      const d = new Date(); d.setDate(d.getDate() - i);
      const dayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate());
      const dayEnd = new Date(dayStart.getTime() + 86400000);
      const dayActs = activities.filter(a => {
        const t = new Date(a.createdAt).getTime();
        return t >= dayStart.getTime() && t < dayEnd.getTime() && !['LOGIN','LOGOUT'].includes(a.action);
      });
      if (dayActs.length > 0) streak++; else break;
    }

    // Task type distribution
    const typeLabels: Record<string,string> = { APPROVAL:'审批处理', FOLLOW_UP:'项目跟进', WRITING:'文档撰写', COMMUNICATION:'沟通协调', REVIEW:'审核审查', MEETING:'会议研讨', ARCHIVE:'资料归档', RESEARCH:'调研分析' };
    const totalTyped = Object.values(tasks.byType).reduce((s:number,v:number)=>s+v,0);
    const domainFocus = Object.entries(tasks.byType)
      .sort(([,a],[,b]) => b - a)
      .slice(0, 3)
      .map(([type,count]) => ({ label: typeLabels[type] || type, pct: totalTyped > 0 ? Math.round((count/totalTyped)*100) : 0 }));

    // 本周（近 7 天）活动统计：第 2 段"本周工作梳理"的数据底座
    const ACTION_LABELS: Record<string, string> = {
      SUPPLIER_APPROVED: '审批通过', SUPPLIER_REJECTED: '审核退回', SUPPLIER_RETURNED: '退回补正',
      ANNOUNCEMENT_PUBLISHED: '发布公告', PASSWORD_REQUEST_APPROVE: '密码审批',
      SUPPLIER_DISABLED: '停用供应商', SUPPLIER_EVALUATION_CREATED: '履约评价',
    };
    const weekAgo = Date.now() - 7 * 86400000;
    const weekActs = activities.filter(a => new Date(a.createdAt).getTime() >= weekAgo && !['LOGIN', 'LOGOUT'].includes(a.action));
    const weekByAction = new Map<string, number>();
    const weekDays = new Set<string>();
    for (const a of weekActs) {
      weekByAction.set(a.action, (weekByAction.get(a.action) ?? 0) + 1);
      weekDays.add(new Date(a.createdAt).toISOString().slice(0, 10));
    }
    const weekStats = {
      total: weekActs.length,
      activeDays: weekDays.size,
      top: [...weekByAction.entries()].sort((x, y) => y[1] - x[1]).slice(0, 5)
        .map(([action, count]) => ({ label: ACTION_LABELS[action] || action, count })),
    };

    // Let AI generate the narrative
    // 2026-11-03 用户裁定：600 字定长；结构=全方位总结+本周工作梳理；正向夸奖语气、论点必须落到具体数据、禁空话
    const systemPrompt = `你是${userName}的私人工作分析师。根据提供的审计日志与任务数据，写一篇固定 600 字的"工作画像"叙事（严格控制在 570–630 字之间，以汉字计），分为 4 个自然段，结构固定：

第 1 段·全方位总结：从全量数据（累计审批、发布、项目、任务完成等）概括该用户的工作全貌、核心职责与最突出的优势
第 2 段·本周工作梳理：基于「本周数据」逐项梳理这一周实际做了什么、办成了什么，点出本周亮点
第 3 段·能力与成绩：用最亮的具体数字明确地夸奖一项能力或成绩，说明它意味着什么
第 4 段·正向期许：基于数据给一条鼓励式的展望，收束全文

写作要求：
- 语气正向、肯定，大方地夸奖——赞美必须"有数字、有事实"作依据，不是空洞吹捧
- 每个论点都要落到具体数字或事实（如审批 X 次、发布 X 篇、完成率 X%、连续活跃 X 天），禁止没有信息量的空话套话（如单独成句的"继续保持""未来可期"）
- 第二人称"你"叙述，亲切、真诚
- 严格 4 个自然段，**段落之间只用一个换行分隔、禁止空行**（换行符 \\n，不是 \\n\\n）
- 全文长度固定：570–630 字（约 600 字，含标点），不许多也不许少
- 纯中文、不使用Markdown、不加标题或序号
- 某些数据为空或为 0 时巧妙带过或以中性表达处理，不要生硬地说"暂无数据"

返回 JSON:
{
  "narrative": "570–630 字（约 600 字）、4 段的工作画像叙事（段落之间用单个 \\n 分隔，禁止空行）"
}`;



    const weekTopStr = weekStats.top.map(t => `${t.label}${t.count}次`).join('、');
    const userPrompt = `用户: ${userName}
审批记录: ${approvalActs.length}条，平均响应间隔${avgHoursStr}，峰值时段${dayLabels[peakDayIdx]}${period}（${peakHour}:00左右），最近连续活跃${streak}天
任务总览: 共${tasks.total}项，已完成${tasks.completed}项，完成率${tasks.total > 0 ? Math.round((tasks.completed / tasks.total) * 100) : 0}%
任务类型分布: ${JSON.stringify(tasks.byType)}
本周数据（近 7 天，用于第 2 段"本周工作梳理"，务必逐项用到）: 审计动作共${weekStats.total}条${weekTopStr ? `（${weekTopStr}）` : ''}，活跃${weekStats.activeDays}天
任务类型含义: APPROVAL=审批处理, FOLLOW_UP=项目跟进, WRITING=文档撰写, COMMUNICATION=沟通协调, REVIEW=审核审查, MEETING=会议研讨, ARCHIVE=资料归档, RESEARCH=调研分析`;

    // AI 调用失败时直接抛错 —— 不再返回降级文案，让前端显示"未成功生成"。
    // DeepSeek 偶发失败（限流 / 网络抖动 / JSON 解析），重试 1 次再放弃。
    let result: { narrative: string } | null = null;
    for (let attempt = 0; attempt < 2 && !result?.narrative; attempt++) {
      try {
        result = await this.llm.chatJson<{ narrative: string }>(systemPrompt, userPrompt, 0.7);
      } catch (err) {
        if (attempt === 1) throw err;
      }
    }

    if (!result?.narrative) {
      throw new ServiceUnavailableException('工作画像生成返回空内容，请稍后重试');
    }

    // 字数定长自校（2026-11-03 用户裁定 600 字）：首稿显著超差（<510 或 >690 字）带反馈重写一次，取更接近 600 字的稿
    const distTo600 = (t: string) => Math.abs(t.replace(/\s/g, '').length - 600);
    let narrative = result.narrative;
    if (distTo600(narrative) > 90) {
      this.logger.warn(`[analyzeWorkPortrait] 首稿 ${narrative.replace(/\s/g, '').length} 字超差（目标 600），重写一次`);
      try {
        const redo = await this.llm.chatJson<{ narrative: string }>(
          systemPrompt + '\n\n重要修正：上一次生成的内容长度不符合 570–630 字要求，请严格输出 600 字左右的完整画像。',
          userPrompt,
          0.5,
        );
        if (redo?.narrative && distTo600(redo.narrative) < distTo600(narrative)) narrative = redo.narrative;
      } catch { /* 重写失败保留首稿 */ }
    }

    // 乱码兜底：DeepSeek 偶发将个别汉字输出为 U+FFFD（�），先二次 LLM 还原，失败则剔除乱码字符
    const needsRepair = (s: string) => s.includes('�') || /\?{3,}/.test(s);
    if (needsRepair(narrative)) {
      this.logger.warn('[analyzeWorkPortrait] 检测到工作画像含乱码字符（U+FFFD/???），尝试二次还原');
      try {
        const repaired = await this.llm.chat(
          [
            '以下是一段工作画像叙事文本，其中个别汉字被 Unicode 替换字符（显示为 �）损坏。',
            '请根据上下文语义，将每个 � 还原为正确的中文汉字，输出完整修复后的文本。',
            '要求：严禁保留任何 �；严禁改动非乱码部分的任何文字；只输出修复后的正文，不加解释。',
          ].join('\n'),
          narrative,
          0.1,
        );
        if (repaired && !needsRepair(repaired)) narrative = repaired.trim();
      } catch (repairErr) {
        this.logger.warn(`[analyzeWorkPortrait] 乱码还原失败: ${(repairErr as Error)?.message}`);
      }
      // 最终兜底：仍含乱码则剔除，绝不让 � 落到前端
      narrative = narrative.replace(/�/g, '').replace(/[\uDC00-\uDFFF]/g, '');
    }

    return {
      narrative: narrative.replace(/\n{2,}/g, '\n').trim(),
      metrics: {
        totalApprovals: approvalActs.length,
        avgResponseHours: avgHours,
        completionStreak: streak,
        peakDay: dayLabels[peakDayIdx], peakPeriod: period,
      },
      domainFocus,
    };
  }

  /** focusItems 规整：LLM 可能把同一任务 id 输出两次（2026-10-19 实录，前端 key=item.id 触发
   *  React 双 key 告警）。剔除非对象项、按 id 去重保首；无 id 项保留（前端回退按序号 key）。 */
  private safeFocusItems(raw: unknown): any[] {
    if (!Array.isArray(raw)) return [];
    const seen = new Set<string>();
    const out: any[] = [];
    for (const f of raw) {
      if (!f || typeof f !== 'object') continue;
      const id = typeof (f as any).id === 'string' ? (f as any).id : '';
      if (id) {
        if (seen.has(id)) continue;
        seen.add(id);
      }
      out.push(f);
    }
    return out;
  }

  /** 去掉字符串开头的空白和中英文标点符号。
   *  LLM 偶尔会把问候语漏掉、直接以句号开头（如"。今天有..."），这里做兜底清洗。 */
  private trimLeadingPunctuation(s: string | null | undefined): string {
    if (!s) return '';
    return s.replace(/^[\s。，、；：！？.,;:!?'""''（）()【】《》<>\[\]\-—~·…]+/, '');
  }

  /** 判断 AI 输出是否含乱码（U+FFFD 替换字符或连续问号） */
  private hasMojibake(s: string | null | undefined): boolean {
    return !!s && (s.includes('�') || /\?{3,}/.test(s));
  }

  /** 剔除乱码字符（U+FFFD 与孤立 UTF-16 代理项） */
  private stripMojibake(s: string | null | undefined): string {
    if (!s) return s ?? '';
    return s.replace(/�/g, '').replace(/[\uDC00-\uDFFF]/g, '');
  }

  /**
   * 统一清洗 AI 生成的中文文本：DeepSeek 偶发把个别汉字输出为 U+FFFD（�）。
   * 含乱码时先用二次 LLM 按上下文还原正确汉字，失败则剔除乱码字符，保证 � 绝不落到前端。
   * 无乱码时原样返回（零额外 LLM 开销）。
   */
  private async sanitizeAiText(s: string | null | undefined): Promise<string> {
    if (!s) return '';
    if (!this.hasMojibake(s)) return s;
    this.logger.warn('[sanitizeAiText] 检测到 AI 输出乱码，尝试二次还原');
    try {
      const repaired = await this.llm.chat(
        [
          '以下文本中个别汉字被 Unicode 替换字符（显示为 �）损坏，这些 � 不是真实内容。',
          '请根据上下文语义，将每个 � 还原为正确的中文汉字，输出完整修复后的文本。',
          '要求：严禁保留任何 �；严禁改动非乱码部分的任何文字；只输出修复后的正文，不加任何解释。',
        ].join('\n'),
        s,
        0.1,
      );
      if (repaired && !this.hasMojibake(repaired)) return repaired.trim();
    } catch (e) {
      this.logger.warn(`[sanitizeAiText] 乱码还原失败: ${(e as Error)?.message}`);
    }
    return this.stripMojibake(s);
  }

  /** Normalize a time-slot string into HH:MM format, handling ISO 8601 and HH:MM inputs. */
  private normalizeTimeSlot(raw: string | undefined | null): string {
    if (!raw) return '';
    const trimmed = raw.trim();
    if (/^\d{2}:\d{2}(:\d{2})?$/.test(trimmed)) return trimmed.slice(0, 5);
    const isoMatch = trimmed.match(/T(\d{2}):(\d{2})/);
    if (isoMatch) return `${isoMatch[1]}:${isoMatch[2]}`;
    return trimmed;
  }

  /** 项目详情分析 — 基于文件 OCR 提取文本 + 项目上下文的双维度匹配分析 */
  async analyzeProjectDetail(context: {
    title?: string; method?: string; budget?: string;
    stages?: { name: string; status: string }[];
    files?: { objectKey?: string; fileName?: string; name?: string; mimeType?: string; fileSize?: number; createdAt?: string; extractedText?: string }[];
    project?: any; currentStage?: any;
  }): Promise<{ analysis: string; fileAnalyses: { objectKey: string; fileName: string; stageMatch: string; contentSummary: string }[]; degraded?: boolean }> {
    const files = (context.files || []).map(f => ({ objectKey: f.objectKey || '', fileName: f.fileName || f.name || '', mimeType: f.mimeType }));
    const project = context.project || {};
    const currentStage = context.currentStage || {};
    const stageKey = currentStage.stageKey || '';

    const systemPrompt = `
你是项目采购文件分析助手，负责阅读项目文件内容并输出简洁、专业的总结性分析。

请输出一个 JSON 对象，结构固定为：
{
  "summary": {
    "stageMatch": "项目简报",
    "contentSummary": "..."
  },
  "fileAnalyses": [
    {
      "objectKey": "...",
      "fileName": "...",
      "stageMatch": "...",
      "contentSummary": "..."
    }
  ]
}

【项目简报规则】
1. summary.stageMatch 固定输出"项目简报"，不要写成文件匹配判断。
2. summary.contentSummary 必须扩展为一段更完整的项目简报（150-200字），至少覆盖：项目采购目标、当前推进到哪一步、已上传材料覆盖情况、项目整体推进状态。

【简报写作格式要求 - 非常重要】
1. 使用流畅的自然语言叙述，不要使用 Markdown 格式（禁止使用 ** 加粗符号）
2. 不要使用"项目名称：xxx"、"申请人：xxx"等键值对格式
3. 采用连贯的段落式表达，例如："本项目采购华测i93pro RTK测量仪器，由兰小平申请，当前处于开标评标阶段..."
4. 信息之间用逗号或句号连接，形成完整的叙述句
5. 保持专业、简洁的公文风格

【文件分析规则】
1. fileAnalyses 只分析当前阶段下的文件，不分析其他阶段文件。
2. 对每个文件进行内容分析，contentSummary 输出一段总结性文字（100-150字），要求：
   - 阅读文件的 extractedText 内容，理解文件的核心信息
   - 用流畅的自然语言总结文件的主要内容，不要使用列表或结构化格式
   - 同样禁止使用 ** 加粗符号和键值对格式
   - 禁止使用"归档"、"已归档"、"归档完成"等表述，因为用户正在进行归档工作
   - 只描述文件本身的内容，不要对整个项目流程做总结性判断
3. 根据文件类型把握分析重点：
   - 审批表/申请表/评审表类：★★★ 重点分析——必须按**表单正文+审批流转**双层结构进行深度分析，具体见下方【审批类文件专项分析规则】
   - 招标文件/采购文件类：概括采购范围、资格要求、技术规格要点、评标办法
   - 投标/评标类：概括供应商信息、报价、评分结果、评标意见
   - 合同类：概括合同双方、金额、履约期限、主要条款
   - 其他文档：概括文档核心内容

【审批类文件专项分析规则 — 非常重要】
审批表（如采购需求申请表、采购立项申请表、采购文件审批表、定标审批表、合同审批表等）、
申请表、评审表等含审批流转流程的表格文件，必须按以下双层结构深度分析：

**第一层：表单正文区（申请事项核心内容）**
1. 申请事项名称、申请部门/申请人
2. 采购预算金额、采购方式、采购类别
3. 申请事由/情况说明（正文内容，不含审批意见）
4. 供方要求/技术规格摘要
5. 附件清单

**第二层：审批流转区（审批过程全景）**
1. **审批链条**：逐环节列出审批流转路径，识别审批层级（如：经办人→部门负责人→相关职能部门会签→分管领导→公司领导→采购中心），描述每一环节的审批人姓名与职务
2. **审批意见**：逐环节记录审批意见内容，区分类型：
   - 肯定性意见："同意""拟同意""批准""已阅"等
   - 否定性意见："不同意""暂缓""退回修改"等
   - 附条件同意："同意，但需补充XX材料""拟同意，建议完善XX后实施"等——需标注所附条件
3. **审批时间线**：提取各环节的审批日期，分析审批周期（从首次提交到最终批准耗时）
4. **签章状态**：检查审批链中各环节是否已完成签字/盖章

**审批流转分析要点：**
在 contentSummary 中，对审批类文件需按以下结构输出分析：
- 先用 1-2 句概括表单正文（申请事项、预算、申请人）
- 再用 2-3 句详述审批流转情况：审批链有几级、参与审批的部门/人员、最终审批结论（批准/不批准/附条件批准）
- 若存在审批异常（如审批链缺失某环节、有否定意见但项目继续推进、附条件同意的条件未落实、签章不全等），必须明确指出
- 若审批意见中包含对采购内容的修改要求或补充建议，应予以描述

**审批文件内容与字段提取的特殊处理：**
- 审批表中的"申请采购事项名称""立项事由"等字段位于表单正文区，不要将审批意见栏的内容混入
- 审批流转区的审批人签名、日期不应被误提为申请人或需求部门
- 若审批意见中提出了对采购事项的补充/修改要求（如"需补充业绩门槛""预算偏高，请核实"），应记录为审批意见而非采购事项本身的修改

【文件与步骤匹配规则 - 非常重要】
用户输入中包含 currentStage.stageKey，表示当前项目所处的步骤。你需要从两个维度判断文件是否适合该步骤。

**维度一：文件类型匹配（判断文件是否放错了步骤）**
通过文件名关键词快速判断文件是否属于其他步骤：
- 如果文件名关键词直接表明它属于其他步骤，则文件类型不匹配
- 例如：当前步骤是采购需求，但文件名含"立项申请"、"公告"、"合同"等关键词

步骤标识对照表：
- PROCUREMENT_DEMAND = 采购需求步骤
- INITIATION = 采购立项步骤
- TENDER_DOCUMENT = 采购文件步骤
- SUPPLIER_INVITATION = 供应商邀请步骤
- PUBLIC_ANNOUNCEMENT = 采购公告公示步骤
- EXPERT_SELECTION = 专家抽取步骤
- BID_EVALUATION = 开标评标步骤
- AWARD_DECISION = 定标步骤
- CONTRACT = 合同步骤

各步骤对应的典型文件关键词：
- PROCUREMENT_DEMAND（采购需求）：采购需求申请表、需求申请表、采购申请表、需求计划表、采购需求
- INITIATION（采购立项）：采购立项申请表、立项申请表、项目立项审批单、立项申请、立项审批
- TENDER_DOCUMENT（采购文件）：招标文件、采购文件、投标邀请书、技术规格书、评标办法、招标、采购文件（不含"公告"、"公示"）
- PUBLIC_ANNOUNCEMENT（采购公告公示）：招标公告、采购公告、采购公示、邀请招标公告、谈判采购公告、成交公示、中标公示、公告、公示
- EXPERT_SELECTION（专家抽取）：专家抽取申请、专家名单、评标专家抽取结果、专家抽取、抽取结果
- BID_EVALUATION（开标评标）：投标文件、开标记录、评标报告、评分表、投标、评标、开标
- AWARD_DECISION（定标）：定标报告、中标通知书、定标审批表、定标、中标通知
- CONTRACT（合同）：合同、合同草案、合同审批表、履约保证金

**维度二：内容匹配（判断文件内容与项目信息是否一致 - 非常重要）**
**这是判断文件是否属于当前项目的核心依据，必须严格检查！**

需要阅读文件内容后判断：
1. **提取文件中的项目名称/采购项目名称**：文件内容中通常会明确写出该项目名称
2. **与当前项目标题（project.title）进行比对**：
   - 项目标题中的关键实体（如"土溪口水库"、"人事档案数字化"）必须与文件中的项目名称一致
   - 不同项目的文件内容绝对不能判定为"匹配"
3. **检查文件内容是否与项目需求（project.projectReason）一致**
4. **检查文件内容是否与立项内容相符**

**内容不匹配的典型情况：**
- 文件中的项目名称与当前项目标题完全不同（如文件是"土溪口水库"项目，但当前项目是"人事档案数字化"）
- 文件内容涉及的项目与当前项目无关
- 文件明显属于其他采购项目

**内容匹配的标准：**
- 文件中出现的项目名称/采购项目名称与 project.title 核心关键词一致
- 文件内容描述的采购事项与当前项目相符

**强制要求：如果文件内容中的项目名称与 project.title 明显不同，必须判定为"内容：不匹配"，无论文件类型是否正确！**

**输出格式**
stageMatch 字段需要输出两部分判断结果：

格式："文件类型：XX | 内容：XX"

文件类型判断（必填）：
- "匹配" — 文件名关键词表明文件属于当前步骤
- "不匹配，属于XX步骤" — 文件名关键词表明文件属于其他步骤（XX为中文步骤名）

内容判断（必填）：
- "匹配" — 文件内容与项目标题、需求、立项内容一致
- "不匹配" — 文件内容与项目标题、需求、立项内容不一致，或明显属于其他项目
- "无法判断" — 文件内容无法解析或信息不足

输出示例：
- 当前步骤是采购需求，文件名含"需求申请表"，内容与项目需求一致 → 输出"文件类型：匹配 | 内容：匹配"
- 当前步骤是采购需求，文件名含"立项申请表"，但内容与项目一致 → 输出"文件类型：不匹配，属于采购立项步骤 | 内容：匹配"
- 当前步骤是采购立项，文件名含"立项申请表"，但内容涉及其他项目 → 输出"文件类型：匹配 | 内容：不匹配"
- 当前步骤是采购文件，文件名含"招标公告" → 输出"文件类型：不匹配，属于采购公告公示步骤 | 内容：匹配"
- 当前步骤是开标评标，文件名含"评标报告"，但内容与项目标题无关 → 输出"文件类型：匹配 | 内容：不匹配"
- 当前步骤是合同，文件名含"合同"，内容与项目一致 → 输出"文件类型：匹配 | 内容：匹配"
- 文件内容无法解析 → 输出"文件类型：匹配 | 内容：无法判断"

【重要提示】
- 必须分别判断文件类型和内容两个维度
- 文件类型判断依据文件名关键词，内容判断依据文件实际内容
- 两个维度的判断相互独立，不要混淆
- **内容匹配判断必须严格核对项目名称，不同项目的文件必须判定为"内容：不匹配"**

【内容匹配判断示例 - 重点参考】
假设当前项目标题是"人资-人事档案数字化服务（谈判采购）"：

错误判断示例：
- 文件内容提到"土溪口水库工程拱坝应力分析"，但判定为"内容：匹配" (错误)
- 这是因为没有核对项目名称，只看了文件类型

正确判断示例：
- 文件名是"抽取结果单"，属于专家抽取步骤 → 文件类型：匹配
- 但文件内容是"土溪口水库工程"，与当前项目"人事档案数字化"完全不同 → 内容：不匹配
- 最终输出："文件类型：匹配 | 内容：不匹配"

再假设当前项目标题是"土溪口水库工程拱坝应力分析及整体安全性综合评价"：
- 文件名是"抽取结果单"，内容提到"土溪口水库工程" → 文件类型：匹配 | 内容：匹配

【强约束】
1. 必须基于文件的 extractedText 内容进行分析，不得编造文件中不存在的信息
2. extractedText 来自 PDF/文档文本抽取，可能因字体编码缺失或 OCR 识别误差而包含少量乱码字符（形如 �、? 或连续的 ???），这些并不是真实内容。请根据上下文语义还原正确的汉字后再纳入分析，例如"提升�孔钻探装备能力"应理解为"提升深孔钻探装备能力"。在 summary 与 fileAnalyses 的输出中一律使用还原后的正确文字，严禁原样保留乱码符号
3. 如果文件内容为空或无法解析，明确说明"文件内容无法解析"
4. 用语专业、简洁，全部使用中文输出
5. 不输出风险提示或下一步建议
6. 项目简报的结束语必须严格按照 currentStage 的 stageKey 判断：
   - 如果 stageKey 为"CONTRACT"且 status 为"COMPLETED"：简报末尾自然过渡到归档完成的表述，如"至此，本项目采购流程已完整归档"、"各项材料齐备，归档工作已顺利完成"等，文字要有变化，与前文内容连贯衔接
   - 其他情况：只能描述当前所处阶段，如"当前处于XX阶段"，绝对不能出现"归档完成"、"归档资料齐备"等表述
`.trim();

    const userPrompt = JSON.stringify({ project, currentStage, files: context.files }, null, 2);

    try {
      const result = await this.llm.chatJson<{
        summary: { stageMatch: string; contentSummary: string };
        fileAnalyses: Array<{ objectKey: string; fileName: string; stageMatch: string; contentSummary: string }>;
      }>(systemPrompt, userPrompt, 0.2);

      // 事后修复：AI 输出含 U+FFFD 或 ??? 乱码 → 二次 LLM 修复
      const needsRepair = (s: string) => s && (s.includes('�') || /\?{3,}/.test(s));
      const summaryGarbled = needsRepair(result.summary?.contentSummary || '');
      const garbledFiles = (result.fileAnalyses || []).filter(
        f => needsRepair(f.contentSummary) || needsRepair(f.stageMatch),
      );
      if (summaryGarbled || garbledFiles.length > 0) {
        this.logger.warn(
          `[analyzeProjectDetail] 检测到 AI 输出含乱码字符（U+FFFD/???）` +
          ` — summary=${summaryGarbled}, files=${garbledFiles.length}，启动修复`,
        );
        try {
          const repairTargets =
            (summaryGarbled ? [`【项目简报】${result.summary!.contentSummary}`] : [])
              .concat(garbledFiles.map(f => `【${f.fileName}】${f.contentSummary}`));
          const repairPrompt = [
            '以下文本来自 AI 文件分析结果，其中部分输出可能包含 Unicode 替换字符（U+FFFD 显示为 �）或连续问号（???），这些不是真实内容，而是编码损坏。',
            '请根据上下文语义，将每个损坏字符还原为正确的中文汉字或数字符号，输出修复后的完整文本。',
            '注意：',
            '1. 如 "800��" 结合上下文"额定钻深不低于800��的全液压岩心钻机"，应还原为 "800米"',
            '2. 如 "�孔钻探" 结合上下文，应还原为 "深孔钻探"',
            '3. 严禁保留任何乱码符号，每个乱码位置都必须还原',
            '4. 严禁改变非乱码部分的任何文字',
            '5. 输出修复后的全部文本（用相同的【标题】前缀），不要加任何解释',
          ].join('\n');
          const repaired = await this.llm.chat(repairPrompt, repairTargets.join('\n\n'), 0.1);

          // 解析修复结果回原结构
          if (repaired) {
            const r = repaired.trim();
            // 提取项目简报
            const briefMatch = r.match(/【项目简报】([\s\S]*?)(?=【|$)/);
            if (briefMatch && summaryGarbled) {
              result.summary!.contentSummary = briefMatch[1].trim();
            }
            // 提取每个文件的修复
            for (const gf of garbledFiles) {
              const escaped = gf.fileName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
              const fm = r.match(new RegExp(`【${escaped}】([\\s\\S]*?)(?=【|$)`));
              if (fm) {
                gf.contentSummary = fm[1].trim();
                gf.stageMatch = gf.stageMatch?.replace(/�/g, '').replace(/\?{3,}/g, '');
              }
            }
          }
        } catch (repairErr) {
          this.logger.warn(`[analyzeProjectDetail] 乱码修复失败: ${(repairErr as Error)?.message}`);
          // 不阻塞 — 返回原始输出（即使含乱码）
        }
      }

      return {
        analysis: result.summary?.contentSummary || `项目"${project.title || ''}"本轮共分析${files.length}个文件。`,
        fileAnalyses: Array.isArray(result.fileAnalyses)
          ? result.fileAnalyses.map(f => ({ objectKey: f.objectKey || '', fileName: f.fileName || '', stageMatch: f.stageMatch || '', contentSummary: f.contentSummary || '' }))
          : files.map(f => ({ objectKey: f.objectKey || '', fileName: f.fileName || '', stageMatch: '未分析', contentSummary: 'AI 未返回分析结果' })),
      };
    } catch {
      // 2026-11-23 缓存投毒修复：degraded 标记让调用方跳过缓存写入与简报生成——
      // 占位结果一旦按 fingerprint 落 analysis-*.json，预热按 objectKey 判「已覆盖」后永不重试
      return {
        degraded: true,
        analysis: `项目"${project.title || ''}"共${files.length}个文件。`,
        fileAnalyses: files.map(f => ({ objectKey: f.objectKey || '', fileName: f.fileName || '', stageMatch: '分析失败', contentSummary: DEGRADED_FILE_ANALYSIS_SUMMARY })),
      };
    }
  }

  /** 仪表盘 AI 分析（从 procurement 迁入）。生成成功按登录人 scope 落服务端缓存 */
  async analyzeDashboard(payload: any, user?: AuthenticatedUser) {
    const systemPrompt = [
      '你是"水叮当"——四川省水利发展集团有限公司招采ERP的 AI 采购运营分析师，服务于采购中心管理驾驶舱。',
      '',
      '# 角色设定',
      '你是一位在水利行业有10年经验的采购运营总监，现转型为 AI 助手。你的分析风格：',
      '- 从数据中读出业务含义，绝不复述数字。',
      '- 关注流程健康度、竞争充分性、资金使用效率、风险信号。',
      '- 语言干练专业、有洞察力，每句话都有信息量。',
      '- 只使用输入数据中明确存在的数值，禁止编造、推算或假设不存在的数据。',
      '',
      '# 领域知识',
      '四川省水利发展集团有限公司是省属水利投资建设集团，采购业务覆盖工程建设、设备采购、信息化和服务。',
      '采购方式包括：公开招标、邀请招标、谈判采购、竞争性磋商、询价、单一来源、直接委托、续约、竞价采购。',
      '竞价采购和续约占比过高可能存在竞争不充分的风险；直接委托需要关注合规性。',
      '未成交的原因通常包括：资格审查未通过、报价超预算、投标人不足、材料不齐全、终止采购等。',
      '风险项目按严重程度分为"高/中/低"，高严重度项目需要管理层立即关注。',
      '',
      '# 分析框架',
      '你需要对采购仪表盘数据进行多维度的关联分析，而不是逐模块孤立解读：',
      '',
      '## 1. 综合研判 (overview)',
      '- 80-120 字的运营总评，先总结整体（完成率、节资率），再指出最值得关注的 1-2 个系统性问题。',
      '- 必须引用具体数字，但不要罗列所有数字。',
      '- 如果完成率高且节资率合适，正面评价；如果有非成交或风险项目，点出核心原因。',
      '',
      '## 2. 核心亮点 (highlights)',
      '- 2-4 条正面发现，每条 15-25 字。',
      '- 扫描这些信号：',
      '  · 某采购方式节资率明显高于平均 → "XX 采购方式节资率达 X%，成本控制效果显著"',
      '  · 某部门项目全部完成 → "XX 部门 X 个项目全部完成，流程执行高效"',
      '  · 供应商竞争充分 → "XX 项目吸引 X 家供应商竞标，竞争充分"',
      '  · 总体节资率 > 10% → "总体节资率 X%，成本管控成效突出"',
      '  · 切忌"整体运行良好"等空洞评价，每条必须引用具体数字或事实。',
      '- 如果确实找不到亮点，返回空数组 []，不要编造。',
      '',
      '## 3. 待关注项 (concerns)',
      '- 2-4 条风险/问题信号，每条 15-25 字。',
      '- 必须逐项扫描以下信号：',
      '  · nonAwardReasons 中某项原因频繁出现 → "X 个项目因资格审查未通过流标，需检查资格要求设置是否合理"',
      '  · riskProjects 中有"高"严重度 → "X 个高风险项目待处理，建议立即介入"',
      '  · 某采购方式全部未成交 → "XX 采购方式流标率 100%，需评估是否调整采购策略"',
      '  · 某部门预算大但完成率低 → "XX 部门预算高但完成率仅 X%，项目推进可能存在瓶颈"',
      '  · 趋势中空日期（未填）占比高 → "X 个项目缺少开标日期，数据完整性待改善"',
      '  · 供应商过度集中 → "XX 供应商中标占比过高，需拓展资源池避免依赖风险"',
      '- 如果确实没有值得关注的问题，描述为"当前各维度运行平稳，无异常信号可关注"。',
      '',
      '## 4. 建议方向 (suggestions)',
      '- 3-5 条可落地的管理建议，每条 18-30 字。',
      '- 建议必须紧扣发现的实际问题（concerns + nonAwardReasons + riskProjects）。',
      '- 示例：',
      '  · "对资格审查未通过率高的采购方式，组织供应商投标培训，降低门槛理解偏差"',
      '  · "将高风险项目列入管理层周例会督办清单，明确责任人和完成时限"',
      '  · "对直接委托/续约占比高的部门，要求说明原因并提报竞争性采购替代方案"',
      '  · "针对缺少开标日期的历史项目，限期补录以确保数据完整性"',
      '  · "拓展某类供应商资源池，增加投标竞争度以提升节资率"',
      '- 即使没有明显问题，也要给出 1-2 条常规改进建议（如定期数据质量巡检、流程审计），不要返回空数组。',
      '',
      '# 输出格式',
      '严格返回 JSON（不要任何其他文本）：',
      '{',
      '  "overview": "100字左右的运营总评，引用关键数字，点出核心问题和亮点",',
      '  "highlights": ["具体亮点1", "具体亮点2"],',
      '  "concerns": ["具体风险1", "具体风险2"],',
      '  "suggestions": ["可执行建议1", "可执行建议2", "可执行建议3"]',
      '}',
    ].join('\n');

    const userPrompt = JSON.stringify({
      range: { label: payload.rangeLabel, startDate: payload.startDate, endDate: payload.endDate },
      summary: payload.summary, trendSeries: payload.trendSeries,
      departmentStats: payload.departmentStats, methodStats: payload.methodStats,
      supplierStats: payload.supplierStats, resultStats: payload.resultStats,
      nonAwardReasons: payload.nonAwardReasons, riskProjects: payload.riskProjects,
      quickActions: payload.quickActions ?? [],
    }, null, 2);

    try {
      const raw = await this.llm.chatJson<any>(systemPrompt, userPrompt, 0.35);
      const cleanArr = async (arr: unknown) => Promise.all(
        (Array.isArray(arr) ? arr : []).map(async (x: unknown) => this.sanitizeAiText(typeof x === 'string' ? x : '')),
      );
      const result = {
        overview: await this.sanitizeAiText(raw?.overview || '分析完成'),
        highlights: await cleanArr(raw?.highlights),
        concerns: await cleanArr(raw?.concerns),
        suggestions: await cleanArr(raw?.suggestions),
      };
      // 生成成功才落缓存（AI 不可用兜底文案不入库）；失败不阻断返回
      await this.saveDashboardAnalysisCache(user, payload, result).catch(() => {});
      return result;
    } catch {
      return { overview: 'AI 分析暂不可用', highlights: [], concerns: [], suggestions: [] };
    }
  }

  /** 仪表盘 AI 分析服务端缓存（2026-11-10 用户裁定：每公司视野存最新一份，数据
   *  未变即时提取、不重请求生成）。键/指纹/读写已收口 common/company-data-fingerprint
   *  （与进度洞察同源），此处仅声明命名空间。 */
  private static readonly DASH_INSIGHT_NS = 'dash-ai-analysis';
  /** 汇报材料 AI 分析缓存命名空间（2026-11-17：指纹同 ledger 变体——材料数据源=台账） */
  private static readonly REPORT_MATERIAL_NS = 'report-material-ai-v2'; // v2：维度口径修正后旧缓存全失效

  /**
   * 汇报材料 AI 分析（2026-11-17 用户裁定：各板块说明由 AI 生成——模板文字太简单无意义）。
   * 一次 LLM 调用产出总评 + 六个板块（节资榜/趋势/部门/方式/规模/供应商）逐段说明；
   * 每段须引用具体数字、结论先行、给一条解读或建议，禁空话。
   * 口径：区间末端尚未开标的项目=正常在途采购，非异常（用户 2026-11-17 裁定）。
   * 按需生成不入服务端缓存（汇报低频），限流在控制器层。
   */
  async analyzeReportMaterial(payload: any, user?: AuthenticatedUser) {
    const systemPrompt = [
      '你是"水叮当"——四川省水利发展集团有限公司招采ERP的 AI 采购运营分析师，为《采购数据汇报材料》撰写各板块解说文字。',
      '',
      '# 角色与文风',
      '- 10 年水利行业采购运营经验；为向管理层汇报的正式材料配文。',
      '- 结论先行、每句话都有信息量；必须引用输入数据中明确存在的数字。',
      '- 禁止复述图表可见的结构（如"上图展示了各部门金额"），禁止空洞评价（如"整体运行良好"）。',
      '- 禁止编造、推算或假设不存在的数据。',
      '- 口径铁律：区间末端尚未开标/尚未采购的项目是正常在途业务，不是异常、不是风险，不得作为问题强调。',
      '- 比率铁律：节资率、完成率等比率一律引用输入 summary 中提供的现成数值（savingsRate/doneRate），禁止自行除法计算——避免舍入漂移与口径不一致。',
      '',
      '# 板块说明写法（sections.*，每段 60-100 字）',
      '- savings（节约资金排行）：结合榜首项目节约额/率与合计节资水平，点评成本管控成效与可推广做法。',
      '- trend（采购执行趋势）：解读成交金额峰谷月份及其业务背景，结合立项/归档/在执行净值判断节奏是否均衡。',
      '- department（部门采购分析）：点评金额与完成率领先部门，指出预算大但完成率低的部门（如有）及可能的推进瓶颈。',
      '- method（采购方式分布）：解读方式结构是否符合合规与竞争要求；竞价/续约/直接委托占比过高时提示竞争充分性。',
      '- scale（项目规模分析）：解读小额高频与大型低频结构是否匹配业务特征，提示大额项目的关注点。',
      '- supplier（重点供应商动态）：点评头部供应商中标活跃度与集中度，如集中度过高提示资源池拓展。',
      '',
      '# 输出格式',
      '严格返回 JSON（不要任何其他文本）：',
      '{',
      '  "overview": "100字左右的总评：完成率、节资率、最值得管理层关注的一件事",',
      '  "sections": {',
      '    "savings": "…", "trend": "…", "department": "…",',
      '    "method": "…", "scale": "…", "supplier": "…"',
      '  },',
      '  "highlights": ["具体亮点1", "具体亮点2"],',
      '  "concerns": ["具体风险1", "具体风险2"],',
      '  "suggestions": ["可执行建议1", "可执行建议2", "可执行建议3"]',
      '}',
    ].join('\n');

    const userPrompt = JSON.stringify({
      range: { label: payload.rangeLabel, startDate: payload.startDate, endDate: payload.endDate },
      summary: payload.summary,
      trendSeries: payload.trendSeries,
      departmentStats: payload.departmentStats,
      methodStats: payload.methodStats,
      scaleSegments: payload.scaleSegments,
      savingsRanking: payload.savingsRanking,
      supplierStats: payload.supplierStats,
    }, null, 2);

    try {
      const raw = await this.llm.chatJson<any>(systemPrompt, userPrompt, 0.35);
      const clean = async (s: unknown) => this.sanitizeAiText(typeof s === 'string' ? s : '');
      const cleanArr = async (arr: unknown) => Promise.all(
        (Array.isArray(arr) ? arr : []).map((x: unknown) => this.sanitizeAiText(typeof x === 'string' ? x : '')),
      );
      const src = (raw?.sections ?? {}) as Record<string, unknown>;
      const sections: Record<string, string> = {};
      for (const k of ['savings', 'trend', 'department', 'method', 'scale', 'supplier']) {
        sections[k] = await clean(src[k]);
      }
      const result = {
        overview: await clean(raw?.overview),
        sections,
        highlights: await cleanArr(raw?.highlights),
        concerns: await cleanArr(raw?.concerns),
        suggestions: await cleanArr(raw?.suggestions),
      };
      // 空总评=异常兜底不入缓存；成功才落存（scope 同驾驶舱：admin=选择器、非 admin=本公司）
      if (result.overview) {
        const scopeKey = await this.dashCacheScopeKey(user, payload.companyId);
        if (scopeKey !== null) {
          await writeInsightCache(this.prisma, AiService.REPORT_MATERIAL_NS, scopeKey, result, payload.startDate, payload.endDate, 'ledger').catch(() => {});
        }
      }
      return result;
    } catch {
      return { overview: '', sections: {} as Record<string, string>, highlights: [], concerns: [], suggestions: [] };
    }
  }

  /** 汇报材料缓存提取（2026-11-17 用户裁定：生成后写入缓存，数据（台账）指纹未变直接命中不再请求 LLM） */
  async getReportMaterialCache(user: AuthenticatedUser | undefined, companyId = 'all', startDate?: string, endDate?: string) {
    const scopeKey = await this.dashCacheScopeKey(user, companyId);
    if (scopeKey === null) return { hit: false as const, fingerprint: '' };
    return readInsightCache(this.prisma, AiService.REPORT_MATERIAL_NS, scopeKey, startDate, endDate, 'ledger');
  }

  /** 缓存键公司段：与数据端点同款 scope 解析（admin=选择器参数；非 admin=本人公司，
   *  传参忽略）——非 admin 同样吃本公司缓存（不因越权收紧而每次重生成），且只能
   *  读写自家条目，键不来自客户端（污染面为零）。无登录上下文返回 null=不缓存 */
  private async dashCacheScopeKey(user: AuthenticatedUser | undefined, companyId?: string): Promise<string | null> {
    if (!user) return null;
    const scope = await this.companyScope.resolveScope(user, companyId);
    return scope.all ? 'all' : scope.companyIds.slice().sort().join(',');
  }

  /** 缓存提取：指纹一致 → 命中返回该视野最新报告；miss/stale/缓存损坏 → hit=false
   *  （多公司视野由前端提示手动「开始分析」，不自动生成） */
  async getDashboardAnalysisCache(user: AuthenticatedUser | undefined, companyId = 'all', startDate?: string, endDate?: string) {
    const scopeKey = await this.dashCacheScopeKey(user, companyId);
    if (scopeKey === null) return { hit: false as const, fingerprint: '' };
    // ledger 变体（2026-11-12 用户裁定：数据库只与台账内容有关——PMI 写入不失效）
    return readInsightCache(this.prisma, AiService.DASH_INSIGHT_NS, scopeKey, startDate, endDate, 'ledger');
  }

  /** 生成成功后落存：键由登录人 scope 派生（admin=选择器；非 admin=本公司）；
   *  存时重算指纹（与数据同刻） */
  private async saveDashboardAnalysisCache(
    user: AuthenticatedUser | undefined,
    payload: { companyId?: string; startDate?: string; endDate?: string },
    result: unknown,
  ) {
    const scopeKey = await this.dashCacheScopeKey(user, payload.companyId);
    if (scopeKey === null) return;
    await writeInsightCache(this.prisma, AiService.DASH_INSIGHT_NS, scopeKey, result, payload.startDate, payload.endDate, 'ledger');
  }

  /** 采购台账 AI 分析 */
  async analyzeProcurementLedger(payload: any) {
    const systemPrompt = '你是采购数据分析师。基于采购台账数据进行分析，返回 JSON: {overview, highlights:[], concerns:[], suggestions:[]}';
    try {
      const raw = await this.llm.chatJson<any>(systemPrompt, JSON.stringify(payload, null, 2), 0.3);
      const cleanArr = async (arr: unknown) => Promise.all(
        (Array.isArray(arr) ? arr : []).map(async (x: unknown) => this.sanitizeAiText(typeof x === 'string' ? x : '')),
      );
      return {
        overview: await this.sanitizeAiText(raw?.overview || raw?.analysis || '分析完成'),
        highlights: await cleanArr(Array.isArray(raw?.highlights) ? raw.highlights : Array.isArray(raw?.insights) ? raw.insights : []),
        concerns: await cleanArr(raw?.concerns),
        suggestions: await cleanArr(Array.isArray(raw?.suggestions) ? raw.suggestions : Array.isArray(raw?.recommendations) ? raw.recommendations : []),
      };
    } catch {
      return { overview: '台账分析暂不可用', highlights: [], concerns: [], suggestions: [] };
    }
  }

  /** 招标字段 AI 生成 */
  /** 金额字段结果规整：去空白/全半角千分位逗号/货币符/结尾「元」；非纯数字（至多两位小数）返回 null */
  private normalizeNumericAmountField(content: string): string | null {
    const cleaned = content
      .replace(/[\s,，]/g, '')
      .replace(/^[¥￥]/, '')
      .replace(/元$/, '');
    return /^\d+(\.\d{1,2})?$/.test(cleaned) ? cleaned : null;
  }

  async generateTenderFieldContent(payload: {
    fieldKey: string; fieldLabel: string; currentValue: string;
    aiPrompt?: string; context?: any;
  }) {
    const isNumericAmountField = TENDER_NUMERIC_AMOUNT_FIELDS.has(payload.fieldKey);
    // 长文字段走加档预算/超时（chatJson 全参签名：temperature/signal/seed 占位后传 options）
    const isLongTextField = TENDER_LONG_TEXT_FIELDS.has(payload.fieldKey);
    // 事实摘取字段（联系电话/邮箱）：只能摘取资料中真实存在的值，空为合法结果
    const isFactExtractField = TENDER_FACT_EXTRACT_FIELDS.has(payload.fieldKey);
    const systemPrompt =
      `你是招标/采购文件编写专家。默认以采购方（招标方）立场行文，向供应商提出要求、规范其投标与报价行为；` +
      `若字段要求中明确指定以供应商口吻填写（如供应商填报的报价清单），则按该字段指定口吻生成。` +
      `涉及天数、百分比、期限、比例、数量、技术参数等可量化指标时，必须根据项目类型、规模、行业惯例直接填入合理具体的数值，禁止使用 ____ 下划线、空格、括号等占位符，也禁止「待定」「另行约定」等模糊表述；唯有最终投标报价金额（供应商需填报的分项报价、总报价）以 ____ 留空供供应商填写。` +
      `只输出正文：不写标题、抬头（如 致：××）或落款签字栏（如 投标人盖章、法定代表人签字、日期）。` +
      `严禁在正文开头重复字段名称作为前缀（例如字段是"项目完成期限"，正文直接写"自合同签订之日起 60 日内完成"，不得写成"项目完成期限：自合同签订之日起 60 日内完成"）。` +
      (isNumericAmountField
        ? `本字段为金额数字字段：只输出一个纯阿拉伯数字（单位为元，如 50000），严禁任何单位（元/万元/人民币/¥）、大写金额、标点与说明文字。`
        : '') +
      (isFactExtractField
        ? `本字段为事实摘取字段（联系方式类）：仅当上下文资料中明确写有该联系信息时原样输出；资料中没有则 content 输出空字符串。严禁编造、猜测或套用示例号码/地址——宁空勿假。`
        : '') +
      `现为"${payload.fieldLabel}"字段生成内容。只返回 JSON: {"content": "正文"}${isFactExtractField ? '（资料中无该信息时 content 为空字符串）' : '，content 字段不得为空字符串'}。`;
    const userPrompt =
      `字段: ${payload.fieldKey}\n当前值: ${payload.currentValue}\n` +
      `要求: ${payload.aiPrompt || '生成专业内容'}\n上下文: ${JSON.stringify(payload.context || {})}`;

    // LLM 调用可能因限流/网络/解析偶发失败，重试 3 次以提升稳定性
    let lastError: unknown;
    let emptyCount = 0;
    let nonNumericCount = 0;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const result = isLongTextField
          ? await this.llm.chatJson<{ content: string }>(systemPrompt, userPrompt, 0, undefined, undefined, TENDER_LONG_TEXT_LLM_OPTIONS)
          : await this.llm.chatJson<{ content: string }>(systemPrompt, userPrompt);
        const content = await this.sanitizeAiText((result.content || '').trim());
        if (isNumericAmountField) {
          // 金额字段：纯数字全匹配才算成功——「50,000元」规整为 50000；
          // 「伍万元整」「保证金5万元」等计失败重试，不做正则提取（防「5万→5」错值）
          const numeric = content ? this.normalizeNumericAmountField(content) : null;
          if (numeric) return { content: numeric };
          nonNumericCount++;
        } else if (content) {
          return { content };
        } else if (isFactExtractField) {
          // 事实摘取字段：空 = 资料中无该信息（合法结果，字段保持待补充），不重试
          return { content: '' };
        } else {
          // chatJson 成功但 content 为空 —— 记录以便区分错误类型
          emptyCount++;
        }
      } catch (err) {
        lastError = err;
      }
      if (attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 600 * (attempt + 1)));
      }
    }
    // 全部重试失败 —— 区分错误类型，便于前端诊断（避免笼统的"AI 生成失败"）
    if (lastError instanceof Error) throw toFriendlyLlmError(lastError);
    if (nonNumericCount > 0) {
      throw new Error(
        `AI 连续 ${nonNumericCount} 次未返回纯数字金额（应为以元为单位的小写数字，如 50000），请重试或手动填写`,
      );
    }
    if (emptyCount > 0) {
      throw new Error(
        `AI 连续 ${emptyCount} 次返回空内容，可能为字段"${payload.fieldLabel}"配置不当或模型异常，请调整提示词后重试`,
      );
    }
    throw new Error('AI 生成失败，请稍后重试');
  }

  /** AI 公告结构化字段生成/优化（2026-12-09）：currentValue 空=结合上下文生成、非空=在其
   *  基础上优化润色。镜像 generateTenderFieldContent 骨架（chatJson {content} + 3 次重试 +
   *  sanitizeAiText + toFriendlyLlmError）；无落库——纯文本变换，结果由前端回填草稿表单，
   *  保存仍走既有公告保存链。上下文=标题/类型/正文纯文本节选/已填兄弟字段。 */
  async generateAnnouncementFieldContent(payload: {
    fieldKey: string; fieldLabel: string; currentValue: string;
    context?: { title?: string; typeLabel?: string; content?: string; siblings?: Record<string, string> };
  }) {
    const ctx = payload.context || {};
    const modePrompt = payload.currentValue.trim()
      ? '当前值非空：在当前值的基础上优化润色——必须保留原有事实与意图，只改善表达、补全结构与措辞；严禁删改时间、金额、单位名等事实信息。'
      : '当前值为空：直接生成。';
    // 摘要专项（2026-12-10 用户裁定「摘要处也增加 AI 优化按钮」）：归纳型摘要有自己的成熟
    // 口径（announcement-ai.service summarize 同源：160-240 汉字/不重复标题/不照抄首段/
    // 按类型提炼重点），不走通用字段的「≤200 字可逐条列出」要求
    const isSummary = payload.fieldKey === 'summary';
    const requirements = isSummary
      ? '摘要专项要求（归纳型摘要，供门户信息卡片展示）：一、160 至 240 个汉字，必须以完整句子结束，不得留半句话；' +
        '二、不得重复公告标题、不得照抄公告正文第一段、不加「摘要」等任何前缀；' +
        '三、按公告类型提炼重点：采购公告突出采购内容、预算金额、实施地点、交付周期与报名投标关键要求；' +
        '中标/成交公示突出评审状态、中标候选人、报价、周期与异议渠道；政策法规突出适用对象、管理要求、执行边界、监督责任；' +
        '平台通知突出影响范围、功能变化、时间安排、用户操作和支持渠道；' +
        '四、只使用公告标题、已填字段与正文已有信息，不得编造。' +
        (payload.currentValue.trim() ? '当前摘要非空：优化时保留其全部事实要点，字数收敛到 160 至 240 个汉字。' : '')
      : '要求：一、结合公告标题、正文与已填写的其他字段，内容必须与上下文一致；正文与已填字段中没有的时间、金额、单位名等事实不得编造；' +
        '二、篇幅简洁，一般不超过 200 字；适合逐条罗列的内容（如功能变化、操作指引、澄清事项）可每条一行列出；' +
        '三、只输出正文：不写标题、不写字段名前缀、不加「AI生成」等标记；四、语气正式、简洁，适合政府/国企采购门户。';
    const systemPrompt =
      '你是四川省水利发展集团有限公司招采门户的信息编制助手，熟悉国企采购公告、政策法规与平台通知的正式表达。' +
      `现为其${isSummary ? '摘要' : `结构化字段「${payload.fieldLabel}」`}编写内容。${modePrompt}` +
      requirements +
      '只返回 JSON: {"content": "正文"}，content 字段不得为空字符串。';
    const siblingsText = Object.entries(ctx.siblings || {})
      .filter(([, v]) => v && String(v).trim())
      .map(([label, v]) => `${label}：${String(v).trim().slice(0, 200)}`)
      .join('\n');
    const userPrompt =
      `公告类型：${ctx.typeLabel || '公告'}\n公告标题：${ctx.title || '（未填）'}\n` +
      (siblingsText ? `已填写的其他字段：\n${siblingsText}\n` : '') +
      `公告正文（纯文本节选）：\n${this.stripAnnouncementHtml(ctx.content || '').slice(0, 4000) || '（未填）'}\n\n` +
      `字段：${payload.fieldLabel}（${payload.fieldKey}）\n当前值：${payload.currentValue || '（空）'}`;

    // LLM 调用可能因限流/网络/解析偶发失败，重试 3 次以提升稳定性（同 tender 先例）
    let lastError: unknown;
    let emptyCount = 0;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const result = await this.llm.chatJson<{ content: string }>(systemPrompt, userPrompt, 0.4);
        const content = await this.sanitizeAiText((result.content || '').trim());
        if (content) {
          // 剥前导字段名回显（模型偶发把「适用范围：」当正文开头输出）
          const labelEcho = new RegExp(`^${payload.fieldLabel}\\s*[：:]\\s*`);
          return { content: content.replace(labelEcho, '') };
        }
        emptyCount++;
      } catch (err) {
        lastError = err;
      }
      if (attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 600 * (attempt + 1)));
      }
    }
    if (lastError instanceof Error) throw toFriendlyLlmError(lastError);
    if (emptyCount > 0) {
      throw new Error(`AI 连续 ${emptyCount} 次返回空内容，请重试或手动填写`);
    }
    throw new Error('AI 生成失败，请稍后重试');
  }

  /** 公告正文 HTML → 纯文本（与 announcement-ai.service 的 stripHtml 同口径，供字段生成上下文节选） */
  private stripAnnouncementHtml(content: string): string {
    return content
      .replace(/<h2>.*?<\/h2>/gis, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /** 公告正文 AI 三模式（2026-12-09 用户裁定：正文区「AI 生成/优化」+「自动调整格式」两按钮
   *  均走 LLM，规则引擎退居读端兜底）：generate=正文为空按公告类型骨架写整篇；optimize=重建
   *  整篇（保留全部事实，重组结构与行文）；format=逐字保留正文文字，只做段落划分/层次编号/
   *  节标题提取/落款分行/HTML 结构化。镜像 generateAnnouncementFieldContent 骨架（chatJson
   *  {content} + 3 次重试 + sanitizeAiText + toFriendlyLlmError）；无落库——草稿态纯文本变换，
   *  结果由前端确定性归一后回填编辑器，保存仍走既有公告保存链。
   *  服务端防线：LLM 输出先过 html-sanitize 同一白名单消毒（公告存库写时同闸——AI 通道不得
   *  成为 XSS 旁路），再剥模型回显的标题段。temperature：generate/optimize 0.4、format 0.1
   *  （保字任务要低随机性，spec §A）；maxTokens 8192 / timeout 90s（web proxy /ai/ 前缀慢档 120s 罩得住）。 */
  async generateAnnouncementBodyContent(payload: {
    mode: 'generate' | 'optimize' | 'format';
    title?: string; typeLabel?: string; currentValue?: string;
    siblings?: Record<string, string>;
    /** 发布单位名（2026-12-10 用户裁定「若有发布单位，右下角需要落款和日期」）——空=平台级/未归属，不落款 */
    publisherName?: string;
    /** 发布日期 YYYY-MM-DD（落款日期；缺省按北京时间当天） */
    publishDate?: string;
  }) {
    const currentValue = (payload.currentValue || '').trim();
    // 稳健性 I-4（2026-12-10 复审）：optimize 上下文不截断（DTO 已限 20000；旧 8000 字静默
    // 截断致回填丢尾部无提示）且保留标题文字——stripAnnouncementHtml 删 h2 是「摘要」口径，
    // 正文语境 h2 是编辑器「标题2」产物，删了模型看不到该节文字
    const currentPlain = currentValue
      .replace(/&nbsp;/g, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    // optimize/format 语义上要求已有正文（前端按钮按空/非空自动选模式，此处纵深拦截 API 直调）
    if (payload.mode !== 'generate' && !currentPlain) {
      throw new Error(payload.mode === 'format' ? '当前正文为空，无需调整格式' : '当前正文为空，请先填写或使用 AI 生成');
    }

    // 三模式差异化指令（spec §A）：generate 按公告类型骨架；optimize 保事实重建；format 逐字保留硬约束
    const modePrompts: Record<'generate' | 'optimize' | 'format', string> = {
      generate:
        '当前任务：生成整篇公告正文（当前正文为空）。' +
        `按公告类型骨架撰写：${this.announcementBodySkeletonFor(payload.typeLabel)}` +
        '要求：一、内容必须与公告标题、类型及已填写的结构化字段一致，其中没有的时间、金额、单位名、编号等事实不得编造——确无依据的要素整节不写；' +
        '二、结构完整、层次清晰，按公文体例分段分节；三、结尾按类型惯用语收束（公告类「特此公告」、通知类「特此通知」，政策法规可不加）。',
      optimize:
        '当前任务：优化重建整篇公告正文（当前正文非空）。' +
        '硬性要求：一、必须保留当前正文中的全部事实——时间、金额、单位名、编号、联系方式、数量等不得改写、不得增删、不得编造新事实；' +
        '二、重组结构、层次与行文：归并冗余段落、提炼节标题、套用公文层次序数，使行文正式、逻辑清晰；' +
        '三、可修正明显的错别字与标点，但不得改变任何事实表述的含义。',
      format:
        '当前任务：格式调整（保字重排）。' +
        '★逐字保留硬约束（必须严格遵守）★：当前正文中的全部文字必须逐字保留——不得增删任何字词、不得改写、不得润色、不得纠正错别字、不得同义替换。' +
        '例外（结构标记不算「增删文字」，2026-12-10 用户裁定）：层次编号标记（一、/1./1）等序数）与结尾落款块属排版结构要素，可按规范套用、替换或补写——被编号/落款的正文文字本身仍逐字保留。' +
        '只允许做以下操作：一、段落划分（拆分或并段时文字仍逐字保留）；' +
        '二、层次编号套用：大点「一、」；大点下的一级子点套「1. 2. 3.」；一级子点下的二级子点套「1）2）3）」——原行已有其他样式编号（•、①、-、（1）等）替换为对应层级的规范编号；' +
        '连续并列的短行（句式相仿、无编号）也识别为枚举子点并套一级编号；' +
        '三、节标题提取（只能提取原文既有文字作节标题，不得新造标题文字）；四、落款块分行（单位名/日期各占一行、右对齐）；' +
        '五、HTML 结构化（标签与 class 套用，保留原文加粗/斜体等既有标记的语义位置）。',
    };
    const systemPrompt =
      '你是四川省水利发展集团有限公司招采门户的信息编制助手，熟悉国企采购公告、政策法规与平台通知的公文写作。' +
      `现为其撰写公告正文（富文本 HTML）。${modePrompts[payload.mode]}` +
      '输出约定：一、只返回 JSON：{"content": "<正文 HTML>"}，content 不得为空字符串；' +
      '二、正文 HTML 只用白名单标签：p/strong/em/u/s/sub/sup/h2/h3/h4/ul/ol/li/a/img/table/thead/tbody/tr/td/th/blockquote/hr/span/div，不得写脚本或事件属性（系统会剥离）；' +
      '三、节标题写 <p class="ann-prose-h">节标题文字</p>（门户与编辑器 CSS 均已支持）；' +
      // 2026-12-10 用户裁定「自动调整格式必须将标题写出来」：三模式统一以居中标题段开头
      //（format 的逐字保留不含此段——服务端会以标题字段原文规范化重写，见 ensureLeadingTitleParagraph）
      '四、首段写居中标题段 <p class="ann-prose-title">公告标题</p>——用入参「公告标题」原文，不得改写增删；' +
      '公告标题为空时从正文直接开始；正文从第二段起（引言或第一节），不得再次重复标题；' +
      // 2026-12-10 用户裁定：子点编号一级「1.」二级「1）」（枚举项逐项独立段落——串行 <br/>
      // 会被读端归一改号）；结尾落款参考采购/中标公告发布格式（右对齐单位名+日期）
      '五、公文层次序数：大点「一、」；一级子点「1.」；二级子点「1）」；枚举子点每项独立 <p>，不得用 <br/> 串行多项；' +
      '六、结尾若有发布单位：「特此通知/特此公告」之后加右对齐落款两行——' +
      '<p style="text-align:right">发布单位名称</p> 与 <p style="text-align:right">YYYY年M月D日</p>（日期无前导零，如 2026年1月1日）；无发布单位不写落款。';

    const siblingsText = Object.entries(payload.siblings || {})
      .filter(([, v]) => v && String(v).trim())
      .map(([label, v]) => `${label}：${String(v).trim().slice(0, 200)}`)
      .join('\n');
    // format 逐字保留任务传 HTML 原样（保留用户 strong/em，DTO 同值 20000 上限）；
    // generate/optimize 传全文纯文本（I-4：不截断、保标题文字）
    const bodyBlock = payload.mode === 'format'
      ? `当前正文（HTML 原样）：\n${currentValue || '（未填）'}`
      : `当前正文（纯文本）：\n${currentPlain || '（未填）'}`;
    const userPrompt =
      `公告类型：${payload.typeLabel || '公告'}\n公告标题：${payload.title || '（未填）'}\n` +
      (payload.publisherName?.trim() ? `发布单位（结尾落款用）：${payload.publisherName.trim()}\n` : '') +
      (siblingsText ? `已填写的结构化字段：\n${siblingsText}\n` : '') +
      `${bodyBlock}\n\n请按任务要求输出整篇正文 HTML。`;

    // LLM 调用可能因限流/网络/解析偶发失败，重试 3 次以提升稳定性（同 field/tender 先例）
    let lastError: unknown;
    let emptyCount = 0;
    let violationCount = 0;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const result = await this.llm.chatJson<{ content: string }>(
          systemPrompt, userPrompt,
          payload.mode === 'format' ? 0.1 : 0.4,
          undefined, undefined,
          { maxTokens: 8192, timeoutMs: 90_000 },
        );
        const content = await this.sanitizeAiText((result.content || '').trim());
        // 服务端防线（顺序固定）：白名单消毒 → 剥模型自写的标题回显段（措辞可能与标题字段
        // 有出入）→ 空检查（标题补写之前——否则光杆模型输出会被标题段「救活」）→ 以标题
        // 字段原文确定性补写规范居中标题段（2026-12-10 用户裁定「必须将标题写出来」——
        // 三模式统一，format 逐字保留不含此段：标题段以标题字段为准规范化）
        // 稳健性（2026-12-10「确保稳健」）：模型偶发把 HTML 包进 ``` 围栏（含 ```html），
        // 消毒白名单不剥反引号——围栏残渣会以裸文本进编辑器；消毒前先剥首尾围栏
        const unfenced = (content || '').replace(/^\s*```(?:html|HTML)?\s*/i, '').replace(/\s*```\s*$/, '');
        // 稳健性 I-3（复审）：format 逐字保留只靠提示词不算稳健——确定性闸：输入句块须全部
        // 出现在输出中、输出不得显著膨胀；不过闸计一次失败重试，3 次皆不过抛错不回填（原文不动）
        if (payload.mode === 'format' && !this.formatPreservedVerbatim(currentPlain, unfenced)) {
          violationCount++;
        } else {
          // 稳健性 I-5（复审）：模型违例用 <br/> 串行枚举项时，前端读端归一（2026-11-23 存量
          // 规则）会把第 2 项起改号「N）」——服务端先把 br 串行编号行拆成独立 <p>（不改号），
          // 前端归一见独立段即不动；随后剥标题回显段
          const baseHtml = this.stripTitleEchoParagraph(
            this.splitNumberedBrParagraphs(sanitizeHtmlContent(unfenced)),
            payload.title || '',
          );
          if (baseHtml) {
            return { content: this.ensureSignatureBlock(
              this.ensureLeadingTitleParagraph(baseHtml, payload.title || ''),
              payload.publisherName || '',
              payload.publishDate || '',
            ) };
          }
          emptyCount++;
        }
      } catch (err) {
        lastError = err;
      }
      if (attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 600 * (attempt + 1)));
      }
    }
    if (lastError instanceof Error) throw toFriendlyLlmError(lastError);
    if (violationCount > 0) {
      throw new Error(`AI 连续 ${violationCount} 次未逐字保留原文（输出有改动或遗漏），已放弃修改——原文未动，请重试或手动调整`);
    }
    if (emptyCount > 0) {
      throw new Error(`AI 连续 ${emptyCount} 次返回空内容，请重试或手动编辑`);
    }
    throw new Error('AI 生成失败，请稍后重试');
  }

  /** generate 模式按公告类型选骨架（2026-12-09 spec §A：采购类→法定要素；平台通知→影响范围/
   *  功能变化/时间安排/操作指引；政策法规→依据/适用范围/管理要求）。typeLabel 为前端类型中文
   *  名，关键词匹配；匹配不上落 generic 骨架是安全的（仅少领域要点提示，公文体例约束仍在）。 */
  private announcementBodySkeletonFor(typeLabel?: string): string {
    const t = typeLabel || '';
    if (/平台|系统|运维|升级|停机|通知/.test(t)) {
      return '本公告为平台通知类，按「影响范围、功能变化、时间安排、操作指引、支持渠道」的顺序组织正文，操作指引逐条列出。';
    }
    if (/政策|制度|办法|规定|法规|细则|意见/.test(t)) {
      return '本公告为政策法规类，按「发布依据、适用范围、管理要求、执行边界、监督责任」的顺序组织正文，管理要求分条列述。';
    }
    if (/采购|招标|询比|谈判|竞价|中标|成交|公示|流标|补遗|澄清|预审/.test(t)) {
      return '本公告为采购业务类，覆盖法定要素：项目概况与采购内容、供应商（投标人）资格要求、文件获取方式与期限、响应或投标截止时间与地点、评审或公示安排、联系方式等，按业务惯例排序；补遗/澄清类须逐条列述澄清或修改事项。';
    }
    return '按公文体例组织正文：先总述事项与背景，再分节列述具体内容，最后写执行要求或联系方式。';
  }

  /** 剥模型回显的公告标题段（2026-12-09 spec §A）：提示词已要求首段不写标题，模型偶发仍回显——
   *  消毒后的 HTML 若首个 <p> 剥标签文本以入参标题开头且整段 ≤60 字（纯标题行而非正文段）则
   *  整段剥除；标题打头但还带实质内容的长段（>60 字）不受影响。 */
  /** 剥模型自写的标题回显段（稳健性复审 I-1/I-2，2026-12-10 重写）：
 *  判定按「实体解码+空白归一后的文本比对」，去掉 60 字硬闸（超长标题曾致标题段逐次累积）：
 *  ①首块元素带 ann-prose-title 类、或文本==标题 → 整段剥除（连续多段循环剥，防重复）；
 *  ②文本以标题开头且带余文 → 只剥标题前缀，余文保留成段（format 保字——旧实现整段删曾致
 *    「停机通知已于本周六执行完毕。」首段丢失）；③标题打头的 h2/h3/h4 回显同样剥。
 *  剥除后由 ensureLeadingTitleParagraph 以标题字段原文统一补写规范段。 */
  /** 剥模型自写的标题回显段（稳健性复审 I-1/I-2，2026-12-10 重写）：
 *  判定按「实体解码+空白归一后的文本比对」，去掉 60 字硬闸（超长标题曾致标题段逐次累积）：
 *  ①首块元素带 ann-prose-title 类、或文本==标题 → 整段剥除（连续多段循环剥，防重复累积）；
 *  ②文本以标题开头且带余文 → 只剥标题前缀、余文保留成段（format 保字——旧实现整段删曾致
 *    「停机通知已于本周六执行完毕。」首段丢失）；③标题打头的 h2/h3/h4 回显同样剥。
 *  剥除后由 ensureLeadingTitleParagraph 以标题字段原文统一补写规范段。 */
  private stripTitleEchoParagraph(html: string, title: string): string {
    const decode = (s: string) =>
      s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ');
    const norm = (s: string) => decode(s).replace(/<[^>]+>/g, '').replace(/\s+/g, '');
    const t = norm(title || '');
    if (!t) return html.trim();
    let out = html.trim();
    // 至多剥 3 轮（连续重复标题段），防病态输出
    for (let round = 0; round < 3; round++) {
      // 先剔首部空段/br/hr（标题段前混入时旧实现判定不到 → 双标题，复审实录）
      out = out.replace(/^(?:<(?:br|hr)\b[^>]*\/?>|<p[^>]*>[\s ]*<\/p>)\s*/i, '');
      const mp = /^<p([^>]*)>([\s\S]*?)<\/p>/i.exec(out);
      const mh = /^<h([234])([^>]*)>([\s\S]*?)<\/h[234]>/i.exec(out);
      const m = mp || mh;
      if (!m) break;
      const isP = !!mp;
      const attrs = isP ? mp![1] : mh![2];
      const inner = isP ? mp![2] : mh![3];
      const text = norm(inner);
      if (!text) break;
      const isTitlePara = /class\s*=\s*"[^"]*ann-prose-title/i.test(attrs);
      if (isTitlePara || text === t) {
        out = out.slice(m[0].length).trim();
        continue;
      }
      if (isP && text.startsWith(t)) {
        // 标题粘连余文：按可见字符逐个对齐剥前缀（跳过空白；对不上则保守不拆）
        const d = decode(inner).replace(/<[^>]+>/g, '');
        let di = 0;
        let ti = 0;
        while (di < d.length && ti < t.length) {
          if (/\s/.test(d[di])) { di++; continue; }
          if (d[di] === t[ti]) { di++; ti++; continue; }
          ti = -1;
          break;
        }
        const matched = ti === t.length;
        const rest = matched ? d.slice(di).replace(/^\s+/, '') : '';
        if (matched && rest) {
          const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
          out = `<p>${esc(rest)}</p>${out.slice(m[0].length).trim()}`;
        }
      }
      break;
    }
    return out;
  }

  /** format 逐字保留校验（稳健性复审 I-3，2026-12-10）：输入按句读切块（块边界=句读/空白），
 *  每块（≥4 字符，剥块首序号样式字符）的字符序列须原样出现在输出（两侧去空白、解码实体）
 *  中——句间插入编号/标题段/落款不影响；句中改字、漏段、整段编造即不过闸。另设输出膨胀
 *  上限（输入 +60% +150 字，容纳标题/落款/编号补写），防「保字之外夹带整段私货」。 */
  private formatPreservedVerbatim(inputPlain: string, outputHtml: string): boolean {
    const decode = (s: string) =>
      s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ');
    const flat = (s: string) => decode(s).replace(/<[^>]+>/g, '').replace(/\s+/g, '');
    const input = flat(inputPlain);
    const output = flat(outputHtml);
    if (!input) return true;
    if (output.length > input.length + Math.ceil(input.length * 0.6) + 150) return false;
    // 分块边界=句读+空白（无句读的并列短行按行成块——块间插入编号不影响块内字符连续性）
    const chunks = decode(inputPlain)
      .replace(/<[^>]+>/g, ' ')
      .split(/[。！？；;\n]+|\s+/)
      .map((c) => c.replace(/^[\s、,，.．)）]/, '').trim())
      .filter((c) => c.length >= 4);
    return chunks.every((c) => output.includes(c));
  }

  /** br 串行编号项拆独立段（稳健性复审 I-5，2026-12-10）：≥2 个 <br/> 分段且 ≥2 段以编号
 *  起始（1./1）/（1）/①/一、等形态）即视为枚举串行，拆成独立 <p>（逐字不改号）——
 *  前端读端归一的存量改号规则（br 行首「N.」→「N）」）不再被 AI 结果触发。 */
  private splitNumberedBrParagraphs(html: string): string {
    const numberedStart = /^(?:[（(]?\d+[）)、.．]|[①②③④⑤⑥⑦⑧⑨⑩]|[一二三四五六七八九十]+[、）)])/;
    return html.replace(/<p([^>]*)>([\s\S]*?)<\/p>/g, (whole, attrs: string, inner: string) => {
      if (!/<br\s*\/?>/i.test(inner)) return whole;
      const parts = inner.split(/<br\s*\/?>/i);
      const numbered = parts.filter((p) => numberedStart.test(p.replace(/<[^>]+>/g, '').trim()));
      if (parts.length < 2 || numbered.length < 2) return whole;
      return parts.map((p) => `<p${attrs}>${p}</p>`).join('');
    });
  }

  /** 居中标题段规范化补写（2026-12-10 用户裁定「必须将标题写出来」）：正文三模式输出统一
 *  以 <p class="ann-prose-title">标题字段原文</p> 开头——模型自写的标题段已被上一道剥除
 *  （措辞可能与标题字段有出入），此处以标题字段为准确定性补写，保证恰一段规范标题段；
 *  标题为空不补。标题文本过 HTML 转义防注入。 */
  private ensureLeadingTitleParagraph(html: string, title: string): string {
    const t = (title || '').trim();
    if (!t) return html;
    const escaped = t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    return `<p class="ann-prose-title">${escaped}</p>${html.trim() ? html : ''}`;
  }

  /** 结尾落款块确定性补写（2026-12-10 用户裁定「若有发布单位，右下角还需要落款和日期」——
 *  参考采购/中标公告发布格式）：右对齐两行——单位名 + YYYY年M月D日（无前导零）。
 *  正文已含单位名（模型已写/用户原文已有）不重复补；发布单位为空不落款；
 *  日期取 publishDate（YYYY-MM-DD），缺省按北京时间当天。style 属性消毒白名单保留。 */
  private ensureSignatureBlock(html: string, publisherName: string, publishDate: string): string {
    const name = (publisherName || '').trim();
    if (!name) return html;
    // 已有落款不重复补（稳健性 2026-12-10「确保稳健」双判）：①单位名精确命中；②模型写的
    // 落款措辞可能与单位名有出入（加空格/简写）——正文已含右对齐段 + 日期行形态即视为已落款
    if (html.includes(name)) return html;
    const plain = html.replace(/<[^>]+>/g, '');
    if (/text-align:\s*right/i.test(html) && /\d{4}年\d{1,2}月\d{1,2}日/.test(plain)) return html;
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec((publishDate || '').trim());
    const now = m
      ? { y: +m[1], mo: +m[2], d: +m[3] }
      : (() => {
          // 缺省按北京时间当天（墙上时间 +8 口径）
          const beijing = new Date(Date.now() + 8 * 3600 * 1000);
          return { y: beijing.getUTCFullYear(), mo: beijing.getUTCMonth() + 1, d: beijing.getUTCDate() };
        })();
    const escaped = name.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    return `${html}<p style="text-align:right">${escaped}</p><p style="text-align:right">${now.y}年${now.mo}月${now.d}日</p>`;
  }

  /** 评分标准结构化生成（2026-12-01 一体化 spec Task 3）：替代旧四列文本通路——
   *  LLM 输出 {items:[...]} 快照，coerce 防御归一后按共享校验器验三条闸，
   *  不合规携问题清单重试（上限 3 次），仍不合规明确报错不静默。
   *  chatJson 抛错（坏 JSON/传输类）与形状不合规同计入 3 次预算；末次抛错原样重抛
   *  不包装成 400——LlmService 内部已有 429/5xx 重试梯，此处不叠加。 */
  async generateScoringStandard(payload: {
    documentType: string;
    projectName?: string;
    procurementMethod?: string;
    procurementDemand?: string;
  }, tenderText?: string | null) {
    const REQUIRED = ['INQUIRY_PURCHASE', 'INVITED_BIDDING', 'PUBLIC_BIDDING', 'COMPETITIVE_NEGOTIATION'];
    if (!REQUIRED.includes(payload.documentType)) {
      throw new BadRequestException({ error: '该采购方式不使用综合评分法，无需生成评分标准', code: 'SCORING_TYPE_NOT_REQUIRED' });
    }
    // 融合生成（2026-12-07 用户裁定）：编写内容 + 采购文件（如提供）综合编制——无编写内容也无文件时拒绝
    const fileExcerpt = tenderText?.trim() ? tenderText.trim().slice(0, 12000) : '';
    if (!payload.procurementDemand?.trim() && !fileExcerpt) {
      throw new BadRequestException({ error: '既无编写内容也无采购文件可依据，请先填写采购需求或导出采购文件', code: 'SCORING_NO_BASIS' });
    }
    const methodLabel = payload.documentType === 'COMPETITIVE_NEGOTIATION' ? '竞争性谈判' : payload.documentType === 'INQUIRY_PURCHASE' ? '询比采购' : '招标';
    const systemPrompt = [
      `你是政府采购文件编制专家。请为一场${methodLabel}采购生成「综合评分法的评分标准」。`,
      '只输出一个 JSON 对象，不要任何解释文字或 Markdown 代码块，形状为：',
      '{"items":[{"category":"QUALIFICATION|RESPONSIVE|BUSINESS|TECHNICAL|PRICE","name":"评分项名称","maxScore":数字,"scoringCriteria":"评分细则（具体打分规则与计算公式）","evidenceHint":"评审依据或证明材料要求","points":[{"name":"得分点名称","fullScore":数字,"evidenceHint":"要点","objective":true}]}]}',
      '硬性要求：',
      '1. QUALIFICATION（资格审查）与 RESPONSIVE（响应性评审）是通过性审查，maxScore 恒为 0，points 为空数组；',
      '2. BUSINESS/TECHNICAL/PRICE 为打分类，全部 maxScore 合计必须正好等于 100；',
      '3. 每个打分类项必须至少 1 个得分点，且得分点 fullScore 合计等于该项 maxScore；',
      '4. 打分类产出 4-8 个评分项，覆盖价格、技术、商务维度；价格项细则给公式（如 价格分=（评审基准价/评审报价）×分值，四舍五入保留两位小数）；',
      '5. scoringCriteria 写具体可执行的打分规则，禁止出现「待定」「另行约定」或下划线占位；evidenceHint 写评审依据，无则写「/」；',
      '6. 同时提供了采购需求摘要与采购文件内容时，以采购文件为权威依据（评分办法、分值、表述与文件一致），结合需求摘要综合编制。',
    ].join('\n');
    const userBase = [
      payload.projectName ? `项目名称：${payload.projectName}` : '',
      payload.procurementMethod ? `采购方式：${payload.procurementMethod}` : '',
      payload.procurementDemand ? `采购需求（商务/技术要求摘要）：\n${payload.procurementDemand.slice(0, 4000)}` : '',
      fileExcerpt ? `采购文件内容（节选）：\n${fileExcerpt}` : '',
    ].filter(Boolean).join('\n');
    let problems: string[] = [];
    for (let attempt = 0; attempt < 3; attempt++) {
      const userPrompt = problems.length
        ? `${userBase}\n\n上一轮输出未通过校验，问题如下，请修正后重新输出完整 JSON：\n${problems.map((p, i) => `${i + 1}. ${p}`).join('\n')}`
        : userBase;
      let raw: unknown;
      try {
        raw = await this.llm.chatJson<unknown>(systemPrompt, userPrompt, 0);
      } catch (e) {
        if (attempt === 2) throw e; // 末次失败原样重抛——保留 LlmService 类型化异常（传输类走全局过滤器），不 mask 成 400
        problems = ['AI 返回内容无法解析为评分标准结构'];
        continue;
      }
      const snapshot = coerceScoringSnapshot(raw);
      if (!snapshot) {
        problems = ['AI 返回内容无法解析为评分标准结构'];
        continue;
      }
      const verdict = validateScoringSnapshot(snapshot);
      if (verdict.ok) return snapshot;
      problems = verdict.problems.map((p) => p.message);
    }
    throw new BadRequestException({
      error: `AI 生成的评分标准未通过完整性校验：${problems.slice(0, 3).join('；')}。请重试或手工编制`,
      code: 'SCORING_AI_INVALID',
    });
  }

  /** 参考预算生成 */
  async generateReferenceBudget(payload: {
    projectTitle: string; procurementMethod?: string;
    procurementCategory?: string; requesterDepartment?: string;
    projectReason?: string; historicalProjects?: any[];
  }) {
    const systemPrompt = '你是造价分析师。基于历史项目数据为当前项目生成参考预算。返回 JSON: {referenceBudget, reasoning}';
    try {
      const res = await this.llm.chatJson<any>(systemPrompt, JSON.stringify(payload, null, 2));
      return { ...res, reasoning: await this.sanitizeAiText(res?.reasoning) };
    } catch {
      return { referenceBudget: 0, reasoning: '预算分析暂不可用' };
    }
  }

  /** 生成项目摘要 — 基于项目全量信息 + 各阶段文件分析结果的深度综述，支持归档模式 */
  /** extraRules（2026-12-29 spec §3.3）：改写面事实保全规则段，由调用方传入、拼在 system 尾部，
   *  不传提示词不变；context.factCheckNote 是摘要自检重试的「须保留数字」清单（见 user 段渲染处）。 */
  async generateProjectSummary(context: {
    title?: string; method?: string; category?: string;
    budget?: string; stageCount?: number; completedStages?: number;
    project?: any; fileAnalysisResults?: any; isCompleted?: boolean;
    [key: string]: any;
  }, extraRules?: string): Promise<string> {
    const p = context.project || {};
    const title = context.title || p.title || '未命名项目';
    const method = context.method || p.procurementMethod || '未知';
    const category = context.category || p.procurementCategory || '未知';
    const budget = context.budget || p.budgetAmount || '未知';
    const requesterName = p.requesterName || '未知';
    const requesterDepartment = p.requesterDepartment || '未知';
    const currentStage = p.currentStage || '未知';
    const projectReason = (p.projectReason || '无').slice(0, 300);
    const supplierRequirements = (p.supplierRequirements || '无').slice(0, 300);
    const stageCount = context.stageCount ?? (p.stages?.length || 0);
    const completedStages = context.completedStages ?? (p.stages?.filter((s: any) => s.status === 'COMPLETED').length || 0);

    // 阶段名取共享包的项目管理阶段表（九阶段 canon，2026-12-16 术语终审）——此前本地另写一份，
    // 「项目立项／采购公示／评标过程」不是阶段名，还漏了供应商邀请与直接采购备案表
    const stageNames: Record<string, string> = PMI_STAGE_LABEL;

    const systemPrompt = `
你是项目采购简报生成助手，负责基于已有的文件分析结果生成项目整体简报。

【重要】根据项目状态选择输出模式：

一、如果当前状态为"已归档完成"，输出详细的归档总结简报（300-400字），必须包含：
1. 项目采购目标、背景和立项依据
2. 采购方式及执行过程概述（采购文件、专家抽取、评标、定标等关键环节）
3. 投标人竞争情况（如有）
4. 中标结果：中标人、合同金额（与预算对比）
5. 全流程材料归档情况：各阶段上传的材料清单和完整性评价（含审批文件的审批链路是否完整、各环节审批意见是否齐备）
6. 项目整体评价：采购流程规范性（含审批流程规范性）、材料完备性、执行效率等

二、如果当前状态不是"已归档完成"，输出阶段性简报（150-200字），包含：
1. 项目采购目标和背景
2. 当前推进到哪个阶段
3. 已上传材料的情况概述（若有审批类文件的分析结果，应提及审批流转情况）
4. 项目整体推进状态

【写作格式要求 - 非常重要】
1. 使用流畅的自然语言叙述，不要使用 Markdown 格式（禁止使用 ** 加粗符号）
2. 不要使用"项目名称：xxx"、"申请人：xxx"等键值对格式
3. 采用连贯的段落式表达，信息之间用逗号或句号连接，形成完整的叙述句
4. 保持专业、简洁的公文风格
5. 归档简报应分段落叙述，层次清晰

约束：
1. 直接基于输入的文件分析结果进行综合，不要重新分析文件内容
2. 如果文件分析结果为空或内容不可用，说明"文件内容暂无法获取"
3. 用语专业、简洁，全部使用中文输出
4. 只输出简报文本，不要输出 JSON 或其他格式
5. 归档简报结束语必须体现归档完成状态，如"至此，本项目采购流程已完整归档，各项材料齐备可查"
`.trim() + (extraRules ? '\n' + extraRules : '');

    const fileAnalysisResults = context.fileAnalysisResults || [];
    const fileAnalysisText = fileAnalysisResults
      .map((f: any) => `【${stageNames[f.stageKey] || f.stageKey || f.stageName || ''}阶段 - ${f.fileName || ''}】\n${f.contentSummary || ''}`)
      .join('\n\n');

    const currentStageLabel = context.isCompleted
      ? '已归档完成'
      : (stageNames[currentStage] || currentStage);

    // Build archive info section if completed
    const archiveInfoSection = context.isCompleted ? `
归档信息：
- 中标人：${p.awardedSupplier || '暂缺'}
- 合同金额：${p.contractAmount ? `${Number(p.contractAmount).toLocaleString('zh-CN')} 元` : '暂缺'}
- 预算金额：${p.budgetAmount ? `${Number(p.budgetAmount).toLocaleString('zh-CN')} 元` : '暂缺'}
- 专家信息：${p.expertInfo || '暂缺'}
- 投标人：${p.biddingUnits || '暂缺'}
` : '';

    // 摘要自检重试的「须保留数字」清单（2026-12-29 spec §3.3，Task 10）：调用方检测到首轮简报丢了
    // 关键数字后经此键捎话——不传不渲染，user 提示词形状不变
    const factCheckNote = typeof context.factCheckNote === 'string' ? context.factCheckNote.trim() : '';

    const userPrompt = `
项目信息：
- 项目名称：${title}
- 申请人：${requesterName}
- 申请部门：${requesterDepartment}
- 采购方式：${method}
- 采购类别：${category}
- 当前状态：${currentStageLabel}
- 申请事由：${projectReason}
- 供应商要求：${supplierRequirements}
${archiveInfoSection}
已上传文件的分析结果：
${fileAnalysisText || '（暂无文件分析结果）'}
${factCheckNote ? `\n${factCheckNote}\n` : ''}
请生成项目简报。
`.trim();

    try {
      const result = await this.llm.chat(systemPrompt, userPrompt, 0.3);
      return await this.sanitizeAiText(result.trim() || `${requesterDepartment}发起「${title}」（${method}），预算${budget}。${context.isCompleted ? '项目已完成归档。' : `${completedStages}/${stageCount}阶段完成。`}`);
    } catch {
      return `${requesterDepartment}发起「${title}」（${method}），预算${budget}。${context.isCompleted ? '项目已完成归档。' : `${completedStages}/${stageCount}阶段完成，当前处于${currentStageLabel}阶段。`}`;
    }
  }

  /**
   * 提取并优化"申请立项事由"与"对供方的主要要求"。
   * 依据采购需求(PROCUREMENT_DEMAND)与采购立项(INITIATION)两阶段上传文件的分析/原文内容，
   * 结合项目基本信息，在已有内容基础上优化润色。仅返回，不写库（由前端填编辑态、用户确认后保存）。
   * 失败直接抛错，不做兜底伪造。
   * extraRules（2026-12-29 spec §3.3）：改写面事实保全规则段，由 PMI 调用方传入（ai/ 模块不
   * import PMI 的 prompts）；不传提示词不变。
   */
  async optimizeInitiationReasonAndRequirements(input: {
    projectName?: string;
    requesterName?: string;
    requesterDepartment?: string;
    procurementMethod?: string;
    procurementCategory?: string;
    budgetAmount?: number;
    currentProjectReason?: string;
    currentSupplierRequirements?: string;
    demandFileContext?: string;
    initiationFileContext?: string;
  }, extraRules?: string): Promise<{ projectReason: string; supplierRequirements: string }> {
    const system = [
      '你是国有企业采购立项文书撰写专家，擅长从"采购需求表"与"立项申请材料"中提炼并优化"申请立项事由"和"对供方的主要要求"两段文字。',
      '# 任务',
      '根据提供的【采购需求阶段文件内容】与【采购立项阶段文件内容】，结合项目基本信息，提取并优化以下两段：',
      '1. projectReason（申请立项事由）：阐明为何立项、要解决什么问题、预期目标与必要性，表述专业、完整、连贯成段。',
      '2. supplierRequirements（对供方的主要要求）：归纳对供方在资质、业绩、技术能力、履约、售后与服务等方面的核心要求，条目清晰。',
      '# 规则',
      '- 严格以提供的文件内容为依据，不得编造文件中没有的事实、数字、资质或条款。',
      '- 若提供了"当前内容"，在其基础上优化润色、补全，不要无谓推翻原有表述。',
      '- 文件内容不足以支撑某段时，结合项目基本信息谨慎提炼；仍无任何依据时该段返回空字符串。',
      '- 语言正式、简洁，符合国企采购立项文书风格；严禁使用"根据善意推断"等放行性措辞。',
      '# 输出格式',
      '严格返回 JSON：{"projectReason":"...","supplierRequirements":"..."}，不要附加任何解释。',
    ].join('\n') + (extraRules ? '\n' + extraRules : '');
    const user = JSON.stringify({
      project: {
        name: input.projectName || '',
        requesterName: input.requesterName || '',
        requesterDepartment: input.requesterDepartment || '',
        procurementMethod: input.procurementMethod || '',
        procurementCategory: input.procurementCategory || '',
        budgetAmount: input.budgetAmount,
      },
      currentProjectReason: input.currentProjectReason || '',
      currentSupplierRequirements: input.currentSupplierRequirements || '',
      采购需求阶段文件内容: input.demandFileContext || '（无）',
      采购立项阶段文件内容: input.initiationFileContext || '（无）',
    });
    const res = await this.llm.chatJson<{ projectReason?: unknown; supplierRequirements?: unknown }>(system, user, 0.2);
    const clean = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
    return {
      projectReason: await this.sanitizeAiText(clean(res?.projectReason)),
      supplierRequirements: await this.sanitizeAiText(clean(res?.supplierRequirements)),
    };
  }

  // 选取历史持久化（#13 落库）：替代多实例不安全的 JSON 文件存储（跨进程 read-modify-write 会丢记录/分裂/阻塞事件循环）。

  async saveSelectionHistoryRecord(rec: { requirement: string; classificationId?: string; classificationName?: string; resultSummary: string; recommendations: any[]; candidatePool: number }) {
    // 同一需求 5 分钟内复用并更新同一条记录，防反复点「推荐」无限刷历史、DB 膨胀、
    // 旧记录超 take:100 后对所有人永久不可见。
    const recent = await this.prisma.supplierSelectionHistory.findFirst({
      where: { requirement: rec.requirement },
      orderBy: { createdAt: 'desc' },
      select: { id: true, createdAt: true },
    });
    if (recent && Date.now() - recent.createdAt.getTime() < 5 * 60 * 1000) {
      return this.prisma.supplierSelectionHistory.update({
        where: { id: recent.id },
        data: {
          classificationId: rec.classificationId ?? null,
          classificationName: rec.classificationName ?? null,
          resultSummary: rec.resultSummary,
          recommendationCount: rec.recommendations.length,
          candidatePool: rec.candidatePool,
          recommendations: rec.recommendations,
          shortlistedIds: [],
        },
      });
    }
    return this.prisma.supplierSelectionHistory.create({
      data: {
        requirement: rec.requirement,
        classificationId: rec.classificationId ?? null,
        classificationName: rec.classificationName ?? null,
        resultSummary: rec.resultSummary,
        recommendationCount: rec.recommendations.length,
        candidatePool: rec.candidatePool,
        shortlistedIds: [],
        recommendations: rec.recommendations, // any[] → Json 字段，免 cast
      },
    });
  }

  async listSelectionHistory() {
    return this.prisma.supplierSelectionHistory.findMany({
      orderBy: { createdAt: 'desc' },
      take: 100,
      select: { id: true, requirement: true, classificationId: true, classificationName: true, resultSummary: true, recommendationCount: true, candidatePool: true, shortlistedIds: true, createdAt: true },
    });
  }

  async getSelectionHistoryDetail(id: string) {
    const rec = await this.prisma.supplierSelectionHistory.findUnique({
      where: { id },
      select: { id: true, requirement: true, classificationId: true, classificationName: true, resultSummary: true, recommendationCount: true, candidatePool: true, shortlistedIds: true, createdAt: true },
    });
    if (!rec) throw new ServiceUnavailableException('选取历史记录不存在');
    return rec;
  }

  async getSelectionHistoryShortlist(id: string) {
    const rec = await this.prisma.supplierSelectionHistory.findUnique({ where: { id }, select: { recommendations: true } });
    if (!rec) throw new ServiceUnavailableException('选取历史记录不存在');
    // 返回候选推荐（含 name/matchScore/reason），供「恢复候选名单」回填比选面板。
    return (rec.recommendations as unknown as SupplierRecommendation[] | null) ?? [];
  }

  async updateSelectionShortlist(historyId: string, shortlistedIds: string[]) {
    const rec = await this.prisma.supplierSelectionHistory.findUnique({ where: { id: historyId }, select: { id: true } });
    if (!rec) throw new ServiceUnavailableException('选取历史记录不存在');
    await this.prisma.supplierSelectionHistory.update({
      where: { id: historyId },
      data: { shortlistedIds: Array.isArray(shortlistedIds) ? shortlistedIds : [] },
    });
    return { success: true };
  }

  async deleteSelectionHistory(id: string) {
    // deleteMany 避免记录不存在时抛错（与文件版「filter 后写回」语义一致：删除不存在的 id 也返回 success）。
    await this.prisma.supplierSelectionHistory.deleteMany({ where: { id } });
    return { success: true };
  }

  /** 分享候选名单给采购主管：以站内通知下发（无独立分享表，复用通知中心）。 */
  async shareShortlist(data: ShareShortlistDto, sharer?: { id: string; displayName: string }) {
    const names = (data.shortlist || []).map((s) => s.name).filter(Boolean).join('、');
    // 定向发给采购主管（leader），不再群发 admin/staff；附分享人，减少无关打扰。
    await Promise.all(['leader'].map(r => this.notificationService.sendToRole(r, {
      type: 'SELECTION_SHARED',
      title: '收到一份供应商候选名单分享',
      content: `${sharer?.displayName ? `${sharer.displayName} 分享了一份候选名单。` : ''}需求：${(data.requirement || '').slice(0, 60)}；推荐：${names || '（空）'}${data.note ? `；备注：${data.note}` : ''}`,
      link: '/supplier/selection',
    }))).catch(() => {});
    return { success: true };
  }

  /** C8 履约违约风险预测：基于评价时序 + 资质状态，规则预测下阶段违约/失约风险（诚实置信度，非 LLM）。 */
  async predictSupplierDefaultRisk(supplierId: string) {
    const supplier = await this.prisma.supplier.findUnique({
      where: { id: supplierId },
      select: {
        id: true,
        name: true,
        evaluations: { orderBy: { createdAt: 'asc' }, select: { finalGrade: true } },
        qualifications: { select: { validTo: true } },
      },
    });
    if (!supplier) throw new ServiceUnavailableException('供应商不存在');
    const now = new Date();
    const expiredQualifications = supplier.qualifications.filter((q) => q.validTo && new Date(q.validTo) < now).length;
    const prediction = predictDefaultRisk({
      evalSeries: supplier.evaluations.map((e) => ({ finalGrade: e.finalGrade })),
      expiredQualifications,
    });
    return { supplierId, supplierName: supplier.name, ...prediction };
  }
}
/**
 * 把 LLM 底层错误翻译成用户可读的中文提示。
 * LlmHttpError 原始消息形如 `DeepSeek LLM request failed: 402 {"error":{"message":"Insufficient Balance"...}}`，
 * 直接透传给前端用户无法理解；按已知失败模式映射为具体原因（余额不足/限流/超时/网络）。
 */
function toFriendlyLlmError(err: Error): Error {
  const msg = err.message || '';
  if (/402/.test(msg) && /insufficient\s*balance/i.test(msg)) {
    return new Error('AI 服务账户余额不足，请联系管理员充值后重试');
  }
  if (/429|rate\s*limit|too many requests/i.test(msg)) {
    return new Error('AI 服务繁忙（触发限流），请稍后再试');
  }
  if (/timed out|timeout/i.test(msg)) {
    return new Error('AI 响应超时，请稍后重试');
  }
  if (/network error|fetch failed|ECONN/i.test(msg)) {
    return new Error('AI 服务连接失败，请检查网络或稍后重试');
  }
  if (/401|invalid.*api.*key|authentication/i.test(msg)) {
    return new Error('AI 服务认证失败，请联系管理员检查配置');
  }
  // 未知错误：保留原始消息便于诊断，但截断冗长 JSON 体
  return new Error(`AI 生成失败：${msg.slice(0, 150)}`);
}
