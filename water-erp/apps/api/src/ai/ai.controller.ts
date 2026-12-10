import { Controller, Get, Post, Patch, Delete, Body, Param, Query, Request, BadRequestException } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiCookieAuth } from '@nestjs/swagger';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../auth/current-user.decorator';
import type { AuthenticatedUser } from '../auth/auth.types';
import { Public } from '../common/decorators/public.decorator';
import { AiService } from './ai.service';
import { SupplierEvaluationAnalysisService } from './supplier-evaluation-analysis.service';
import { SupplierPortraitAnalysisService } from './supplier-portrait-analysis.service';
import { SupplierQualificationMatchService } from './supplier-qualification-match.service';
import { InvitationLetterService } from './invitation-letter.service';
import { ShareShortlistDto } from './dto/share-shortlist.dto';
import { DashboardAnalysisDto } from './dto/dashboard-analysis.dto';
import { ReportMaterialDto } from './dto/report-material.dto';
import { MobileBriefService } from './mobile-brief.service';
import { portalSourceOf } from '../common/portal-source.util';
import { ProcurementAnalysisDto } from './dto/procurement-analysis.dto';
import { TenderFieldGenerateDto } from './dto/tender-field-generate.dto';
import { AnnouncementFieldGenerateDto } from './dto/announcement-field-generate.dto';
import { AnnouncementBodyGenerateDto } from './dto/announcement-body-generate.dto';
import { ReferenceBudgetDto } from './dto/reference-budget.dto';
import { ScoringStandardGenerateDto } from './dto/scoring-standard-generate.dto';
import { Throttle } from '@nestjs/throttler';
import { sanitizeHardConditions } from './supplier-hard-conditions';
import { TenderTextService } from '../local-ai/tender-text.service';
import { PrismaService } from '../prisma/prisma.service';

/** BidProject.procurementMethod → 编写侧 documentType（别名同映射：谈判采购=竞争性谈判）。
 *  无映射（直接采购/竞价采购等）→ undefined → 服务端按「不使用综合评分法」拒绝。 */
const PROCUREMENT_METHOD_TO_DOCUMENT_TYPE: Record<string, string> = {
  '询比采购': 'INQUIRY_PURCHASE',
  '邀请招标': 'INVITED_BIDDING',
  '公开招标': 'PUBLIC_BIDDING',
  '竞争性谈判': 'COMPETITIVE_NEGOTIATION',
  '谈判采购': 'COMPETITIVE_NEGOTIATION',
};

@ApiTags('AI辅助评标')
@ApiCookieAuth('token')
@Controller('ai')
// P0-13：所有 AI 路由默认限流 20/min/用户，防脚本刷爆 DeepSeek 账单；重路由再单独收紧到 10/min。
@Throttle({ default: { limit: 20, ttl: 60_000 } })
export class AiController {
  constructor(
    private aiService: AiService,
    private supplierEvalAnalysis: SupplierEvaluationAnalysisService,
    private supplierPortraitAnalysis: SupplierPortraitAnalysisService,
    private qualificationMatch: SupplierQualificationMatchService,
    private invitationLetter: InvitationLetterService,
    private mobileBrief: MobileBriefService,
    private tenderText: TenderTextService,
    private prisma: PrismaService,
  ) {}

  /* mobile-greeting 端点已退役（2026-11-18 用户裁定「AI 感太重」：欢迎语抒情句
   * 撤销，改为前端事实行——姓名/角色/实时时间，不再调 LLM） */

  @Get('mobile-brief')
  @ApiOperation({ summary: '移动驾驶舱（:3011）今日关注条——一行事实句（风险/拥堵事项），无事 focus:null 零 LLM；数据指纹缓存数据变才变' })
  /* 路由级放宽（2026-11-16）：类级 20/min 是 LLM 成本闸；brief 已有指纹缓存（命中仅
   * 三表聚合+SystemConfig 读），且 :3011 每次挂载/切Tab/下拉都重取（dev StrictMode
   * 双发），20/min 会被正常浏览打满 → 429 风暴「点击不再更新」。120/min 防失控即可，
   * LLM 成本由指纹闸兜底（同指纹只有首请求触达 LLM） */
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  @Roles('admin', 'leader', 'staff')
  getMobileBrief(
    @CurrentUser() user: AuthenticatedUser,
    @Request() req: any = {},
    @Query('companyId') companyId?: string,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
    @Query('rangeKey') rangeKey?: string,
  ) {
    // 日期裸 string 直入 new Date() 会产出 Invalid Date → Prisma 校验错 500；
    // 形状（ISO）+ 日历有效性双校验——「2026-13-45」形状合法但 Invalid Date（评审 F9）；
    // new Date('2026-02-30') 不报无效、顺延成 3 月 2 日（检查清单 5.4 第 5 条），
    // 故按年月日分量构造再对照原值，对不上即「日」溢出
    const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
    const assertValidDate = (label: string, v?: string) => {
      if (v == null || v === '') return;
      const m = ISO_DATE.exec(v);
      if (!m) {
        throw new BadRequestException(`${label}格式不正确，应写成 2026-01-31 这样的日期`);
      }
      const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
      const dt = new Date(year, month - 1, day);
      if (dt.getFullYear() !== year || dt.getMonth() !== month - 1 || dt.getDate() !== day) {
        throw new BadRequestException(`${label}不是有效日期，请核对后重试`);
      }
    };
    assertValidDate('开始日期', startDate);
    assertValidDate('结束日期', endDate);
    return this.mobileBrief.getBrief(user, companyId, startDate, endDate, rangeKey, portalSourceOf(req));
  }

  @Get('projects/:projectId/analyze/:supplierId')
  @ApiOperation({ summary: 'AI全方位分析供应商投标' })
  @Roles('admin', 'bid_expert', 'bid_host', 'leader', 'staff')
  async analyzeBid(
    @Param('projectId') projectId: string,
    @Param('supplierId') supplierId: string,
  ) {
    return this.aiService.analyzeBid(projectId, supplierId);
  }

  @Get('projects/:projectId/anomalies')
  @ApiOperation({ summary: 'AI评分异常检测' })
  @Roles('admin', 'bid_host', 'leader', 'staff')
  async detectAnomalies(@Param('projectId') projectId: string) {
    return this.aiService.detectAnomalies(projectId);
  }

  @Get('projects/:projectId/risk-scores')
  @ApiOperation({ summary: 'AI供应商风险评分' })
  @Roles('admin', 'bid_host', 'leader', 'staff')
  async getSupplierRiskScores(@Param('projectId') projectId: string) {
    return this.aiService.getSupplierRiskScores(projectId);
  }

  @Post('supplier-selection')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'AI智能推荐供应商（按采购需求）' })
  @Roles('admin', 'bid_expert', 'bid_host', 'leader', 'staff')
  async recommendSuppliers(
    @Body() body: { requirement?: string; tags?: string[]; maxCount?: number; excludedSupplierIds?: string[]; projectContext?: Record<string, string>; companyId?: string; hardConditions?: unknown },
    @Request() req: any = {},
  ) {
    const requirement = (body?.requirement ?? '').trim();
    if (!requirement) {
      throw new BadRequestException({ error: '请填写采购需求', code: 'REQUIREMENT_REQUIRED' });
    }
    const tags = Array.isArray(body?.tags) ? body.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 20) : undefined;
    try {
      return await this.aiService.recommendSuppliers(requirement, {
        tags: tags && tags.length > 0 ? tags : undefined,
        maxCount: body.maxCount,
        excludedSupplierIds: Array.isArray(body.excludedSupplierIds) ? body.excludedSupplierIds.filter(Boolean) : undefined,
        projectContext: body.projectContext,
        // 公司级隔离：候选池限定登录人公司；admin 可传项目归属公司切换（非 admin 传参被 resolveScope 忽略）
        companyId: typeof body?.companyId === 'string' && body.companyId.trim() ? body.companyId.trim() : undefined,
        // 硬性筛选条件（2026-11-04 spec）：入参消毒（字典 key 白名单/数字夹取），空对象=行为与现状一致
        hardConditions: sanitizeHardConditions(body?.hardConditions),
        actor: req.user,
      });
    } catch (e: any) {
      throw new BadRequestException({ error: e?.message || '智能推荐服务暂时不可用，请稍后重试', code: 'RECOMMEND_FAILED' });
    }
  }

  @Get('hard-condition-vocab')
  @ApiOperation({ summary: '硬性条件词表（行业=库内公司视野聚合 + 资质字典）' })
  @Roles('admin', 'bid_expert', 'bid_host', 'leader', 'staff')
  async getHardConditionVocab(@Query('companyId') companyId?: string, @Request() req: any = {}) {
    return this.aiService.getHardConditionVocab(req.user, companyId);
  }

  @Post('suggest-hard-conditions')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'AI 按项目上下文从词表预填硬性筛选条件' })
  @Roles('admin', 'bid_expert', 'bid_host', 'leader', 'staff')
  async suggestHardConditions(
    @Body() body: { projectContext?: Record<string, string>; industries?: string[]; qualifications?: { key: string; label: string }[] },
  ) {
    const industries = Array.isArray(body?.industries)
      ? body.industries.filter((s) => typeof s === 'string').map((s) => s.trim()).filter(Boolean).slice(0, 40)
      : [];
    const qualifications = Array.isArray(body?.qualifications)
      ? body.qualifications
          .filter((q) => q && typeof q === 'object' && typeof (q as Record<string, unknown>).key === 'string')
          .map((q) => ({ key: String(q.key), label: String((q as Record<string, unknown>).label || '') }))
          .filter((q) => q.label)
          .slice(0, 60)
      : [];
    const hardConditions = await this.aiService.suggestHardConditions({
      projectContext: body?.projectContext,
      industries,
      qualifications,
    });
    return { hardConditions };
  }

  @Post('suggest-tags')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'AI 按项目上下文从词表预选业务标签（供应商选取页预填）' })
  @Roles('admin', 'bid_expert', 'bid_host', 'leader', 'staff')
  async suggestBusinessTags(
    @Body() body: {
      projectName?: string;
      projectCode?: string;
      procurementMethod?: string;
      stage?: string;
      requirement?: string;
      fileSummary?: string;
      vocabulary?: string[];
    },
  ) {
    const vocabulary = Array.isArray(body?.vocabulary)
      ? body.vocabulary.map((t) => String(t).trim()).filter(Boolean).slice(0, 200)
      : [];
    try {
      const tags = await this.aiService.suggestBusinessTags({
        projectName: body?.projectName,
        projectCode: body?.projectCode,
        procurementMethod: body?.procurementMethod,
        stage: body?.stage,
        requirement: body?.requirement,
        fileSummary: body?.fileSummary,
        vocabulary,
      });
      return { tags };
    } catch (e: any) {
      throw new BadRequestException({ error: e?.message || '标签预选服务暂时不可用', code: 'SUGGEST_TAGS_FAILED' });
    }
  }

  @Post('dashboard-analysis')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'AI采购仪表盘深度分析（从procurement迁入；生成结果按登录人 scope 落服务端缓存——每公司视野一份最新，admin=选择器、非 admin=本公司）' })
  @Roles('admin', 'bid_host', 'leader', 'staff')
  async dashboardAnalysis(@CurrentUser() user: AuthenticatedUser, @Body() payload: DashboardAnalysisDto) {
    return this.aiService.analyzeDashboard(payload, user);
  }

  @Post('report-material')
  @Throttle({ default: { limit: 6, ttl: 60_000 } })
  @ApiOperation({ summary: '汇报材料 AI 分析（2026-11-17）：总评 + 六板块（节资榜/趋势/部门/方式/规模/供应商）逐段说明——每段引用具体数字、结论先行；未开标=在途非异常口径。生成成功按登录人 scope 落服务端缓存' })
  @Roles('admin', 'bid_host', 'leader', 'staff')
  async reportMaterial(@CurrentUser() user: AuthenticatedUser, @Body() payload: ReportMaterialDto) {
    return this.aiService.analyzeReportMaterial(payload, user);
  }

  @Get('report-material/cache')
  @ApiOperation({ summary: '汇报材料 AI 分析缓存提取（2026-11-17 用户裁定）：按登录人 scope + 日期区间取最新一份，台账数据指纹未变即命中' })
  @Roles('admin', 'bid_host', 'leader', 'staff')
  async reportMaterialCache(
    @CurrentUser() user: AuthenticatedUser,
    @Query('companyId') companyId = 'all',
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
  ) {
    return this.aiService.getReportMaterialCache(user, companyId, startDate, endDate);
  }

  @Get('dashboard-analysis/cache')
  @ApiOperation({ summary: '仪表盘 AI 分析缓存提取（2026-11-10）：按登录人 scope（admin=选择器参数、非 admin=本公司，传参忽略）+日期区间取最新一份，数据指纹未变即命中' })
  @Roles('admin', 'bid_host', 'leader', 'staff')
  async dashboardAnalysisCache(
    @CurrentUser() user: AuthenticatedUser,
    @Query('companyId') companyId = 'all',
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
  ) {
    return this.aiService.getDashboardAnalysisCache(user, companyId, startDate, endDate);
  }

  @Post('procurement-analysis')
  @ApiOperation({ summary: 'AI采购台账分析' })
  @Roles('admin', 'leader', 'staff')
  async procurementAnalysis(@Body() payload: ProcurementAnalysisDto) {
    return this.aiService.analyzeProcurementLedger(payload);
  }

  @Post('tender-field-generate')
  @ApiOperation({ summary: 'AI招标字段内容生成' })
  @Roles('admin', 'bid_host', 'leader', 'staff')
  async tenderFieldGenerate(@Body() payload: TenderFieldGenerateDto) {
    // 供应商名称不允许 AI 生成（2026-10-16 用户裁定）：直接采购的供应商必须真实
    // 选定/手填，AI 会编造公司名——前端按钮已隐藏，此处纵深拦截 API 直调
    if (payload.fieldKey === 'supplierName') {
      throw new BadRequestException({ error: '供应商名称不支持 AI 生成', code: 'SUPPLIER_NAME_NO_AI' });
    }
    // 项目名称不允许 AI 生成（2026-10-30 实录）：名称的权威来源是 PMI 标题（打开弹窗
    // 即预填），LLM 拿到全套项目素材只会写出整段项目综述盖掉名称——与供应商名同款纵深拦截
    if (payload.fieldKey === 'projectName') {
      throw new BadRequestException({ error: '项目名称不支持 AI 生成——已按项目信息预填，如需调整请在编辑器中直接修改', code: 'PROJECT_NAME_NO_AI' });
    }
    return this.aiService.generateTenderFieldContent(payload);
  }

  /** 公告结构化字段 AI 生成/优化（2026-12-09）：草稿态纯文本变换，无落库无发布人闸——
   *  结果由前端回填表单，保存仍走既有公告保存链（链上有闸）。 */
  @Post('announcement-field-generate')
  @ApiOperation({ summary: 'AI公告结构化字段生成/优化（草稿态）' })
  @Roles('admin', 'bid_host', 'leader', 'staff')
  async announcementFieldGenerate(@Body() payload: AnnouncementFieldGenerateDto) {
    return this.aiService.generateAnnouncementFieldContent(payload);
  }

  /** 公告正文 AI 三模式（2026-12-09 用户裁定）：generate=空正文按类型骨架生成整篇 /
   *  optimize=保事实重建 / format=保字重排（只调格式不改字，同样走 LLM）。LLM 输出过
   *  服务端白名单消毒后返回，无落库——草稿态纯文本变换，保存仍走既有公告保存链（链上有消毒与闸）。 */
  @Post('announcement-body-generate')
  @ApiOperation({ summary: 'AI公告正文生成/优化/格式调整（草稿态）' })
  @Roles('admin', 'bid_host', 'leader', 'staff')
  async announcementBodyGenerate(@Body() payload: AnnouncementBodyGenerateDto) {
    return this.aiService.generateAnnouncementBodyContent(payload);
  }

  /** 融合生成（2026-12-07 用户裁定：一个「AI生成评分标准」入口）——编写内容为主，
   *  带 projectId 时读该轮「采购文件」附件（可指定 sourceAttachmentId）与编写内容综合生成。
   *  无文件仅按编写内容；documentType 可缺省（由 BP 采购方式推导）。 */
  @Throttle({ default: { ttl: 60_000, limit: 3 } })
  @Post('scoring-standard-generate')
  @ApiOperation({ summary: 'AI生成综合评分法评审标准（编写内容为主，有采购文件则综合文件生成）' })
  @Roles('admin', 'bid_host', 'leader', 'staff')
  async generateScoringStandard(@Body() payload: ScoringStandardGenerateDto) {
    let documentType = payload.documentType;
    let tenderText: string | null = null;
    if (payload.projectId) {
      // documentType 缺省由 BP 采购方式推导（项目详情·评分标准面板不掌握编写侧类型）
      if (!documentType) {
        const bp = await this.prisma.bidProject.findUnique({
          where: { id: payload.projectId },
          select: { procurementMethod: true },
        });
        documentType = PROCUREMENT_METHOD_TO_DOCUMENT_TYPE[bp?.procurementMethod ?? ''];
      }
      tenderText = await this.tenderText.getTenderText(payload.projectId, payload.sourceAttachmentId);
    }
    return this.aiService.generateScoringStandard({ ...payload, documentType: documentType! }, tenderText);
  }

  @Post('generate-notification')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'AI生成供应商通知文案' })
  @Roles('admin', 'bid_expert', 'bid_host', 'leader', 'staff')
  async generateNotificationContent(
    @Body() payload: {
      projectName?: string; projectCode?: string; supplierNames: string[];
      supplierIds?: string[]; projectId?: string | null; deadline?: string;
      procurementMethod?: string; procurementCategory?: string;
      budgetAmount?: string; requesterDepartment?: string; requesterName?: string;
      projectReason?: string; supplierRequirements?: string; projectOverview?: string;
      fileAnalysisContext?: string; validityDays?: number;
      contentMode?: 'ai' | 'template'; // 'template'（2026-10-27）：跳过 LLM，返回固定语句骨架（:3005 邀请第三步关键词设计）
      forceNewRsvpToken?: boolean; // 强制换发确认链接（未回复行换新 token；已回复行保持原链接）
    },
    @Request() req: any = {},
  ) {
    // 请求头透传：RSVP 回执链接按「当前访问主机」生成（局域网自适应，防 localhost 链接发给供应商）
    const { requestHeaders: _clientIgnored, ...context } = payload as typeof payload & { requestHeaders?: unknown };
    const h = (req.headers || {}) as Record<string, string>;
    return this.aiService.generateNotificationContent({
      ...context,
      requestHeaders: { origin: h.origin, referer: h.referer, 'x-forwarded-host': h['x-forwarded-host'], 'x-forwarded-proto': h['x-forwarded-proto'] },
    });
  }

  @Post('polish-requirement')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'AI润色采购需求描述' })
  @Roles('admin', 'bid_expert', 'leader', 'staff')
  async polishRequirement(@Body() payload: { text: string; projectName?: string; procurementMethod?: string; deadline?: string; additionalContext?: string }) {
    if (!payload.text?.trim()) throw new BadRequestException('请提供需求文本');
    // P1-24：截断超长文本，防 prompt 撑爆模型上下文与成本失控。
    const text = payload.text.trim().slice(0, 4000);
    return this.aiService.polishRequirement(text, {
      projectName: payload.projectName,
      procurementMethod: payload.procurementMethod,
      deadline: payload.deadline,
      additionalContext: payload.additionalContext,
    });
  }

  @Post('polish-initiation-field')
  @ApiOperation({ summary: 'AI优化立项事由/供方要求/项目概况（基于上传的需求表与立项表）' })
  @Roles('admin', 'leader', 'staff')
  async polishInitiationField(@Body() payload: {
    field: 'projectReason' | 'supplierRequirements' | 'projectOverview' | 'talkProcess';
    text: string;
    demandDocText?: string;
    initiationDocText?: string;
    projectContext?: { title?: string; category?: string; method?: string };
  }) {
    if (!payload.text?.trim()) throw new BadRequestException('请提供待优化的文本');
    if (!['projectReason', 'supplierRequirements', 'projectOverview', 'talkProcess'].includes(payload.field)) {
      throw new BadRequestException('field 必须是 projectReason、supplierRequirements 或 projectOverview');
    }
    return this.aiService.polishInitiationField({
      field: payload.field,
      text: payload.text.trim(),
      demandDocText: payload.demandDocText,
      initiationDocText: payload.initiationDocText,
      projectContext: payload.projectContext,
    });
  }

  @Post('supplier-evaluation-analysis')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'AI供应商评价维度分析' })
  @Roles('admin', 'bid_expert', 'leader', 'staff')
  async supplierEvaluationAnalysis(@Body() payload: { supplierId: string }) {
    if (!payload.supplierId) throw new BadRequestException('请提供 supplierId');
    return this.supplierEvalAnalysis.analyze(payload.supplierId);
  }

  @Post('supplier-portrait-analysis')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'AI供应商综合画像分析' })
  @Roles('admin', 'bid_expert', 'leader', 'staff')
  async getSupplierPortraitAnalysis(@Body() payload: { supplierId: string; bypassCache?: boolean }) {
    if (!payload.supplierId) throw new BadRequestException('请提供 supplierId');
    return this.supplierPortraitAnalysis.analyze(payload.supplierId, !!payload.bypassCache);
  }

  // ── A2 选取历史 / 候选名单 / 分享（此前路由缺失致前端死链）──
  @Get('selection-history')
  @ApiOperation({ summary: '选取历史列表' })
  @Roles('admin', 'leader', 'staff')
  async listSelectionHistory() { return this.aiService.listSelectionHistory(); }

  @Get('selection-history/:id')
  @ApiOperation({ summary: '选取历史详情' })
  @Roles('admin', 'leader', 'staff')
  async getSelectionHistory(@Param('id') id: string) { return this.aiService.getSelectionHistoryDetail(id); }

  @Get('selection-history/:id/shortlist')
  @ApiOperation({ summary: '恢复候选名单（返回该次推荐）' })
  @Roles('admin', 'leader', 'staff')
  async getSelectionShortlist(@Param('id') id: string) { return this.aiService.getSelectionHistoryShortlist(id); }

  @Patch('selection-history/:id/shortlist')
  @ApiOperation({ summary: '更新候选名单勾选' })
  @Roles('admin', 'leader', 'staff')
  async updateSelectionShortlist(@Param('id') id: string, @Body() body: { shortlistedIds: string[] }) {
    return this.aiService.updateSelectionShortlist(id, body?.shortlistedIds ?? []);
  }

  @Delete('selection-history/:id')
  @ApiOperation({ summary: '删除选取历史' })
  @Roles('admin', 'leader', 'staff')
  async deleteSelectionHistory(@Param('id') id: string) { return this.aiService.deleteSelectionHistory(id); }

  // ── 采购邀请书（供应商邀请·附件步骤：AI 起草九项 → 排版导出 Word） ──

  @Post('supplier-qualification-match')
  @ApiOperation({ summary: '供应商资格符合性分析：对照本项目资格条件逐条判定（LLM 不可用回退结构化粗判）' })
  @Roles('admin', 'leader', 'staff')
  async supplierQualificationMatch(@Body() body: { supplierId: string; projectId: string; requirementText?: string }) {
    if (!body?.supplierId || !body?.projectId) throw new BadRequestException('supplierId 与 projectId 必填');
    // requirementText=邀请页步骤1「供应商要求」全文（优先于项目/立项登记的资格条件）
    return this.qualificationMatch.analyze(body.supplierId, body.projectId, body.requirementText);
  }

  @Post('invitation-letter/generate')
  @ApiOperation({ summary: 'AI 根据项目已知信息起草采购邀请书公文体正文（LLM 不可用时回退结构化成稿）' })
  @Roles('admin', 'leader', 'staff')
  async generateInvitationLetter(@Body() body: {
    projectId: string;
    acquireStart?: string;
    acquireEnd?: string;
    bidAt?: string;
  }) {
    if (!body?.projectId) throw new BadRequestException('projectId 必填');
    return this.invitationLetter.generate(body.projectId, {
      acquireStart: body.acquireStart,
      acquireEnd: body.acquireEnd,
      bidAt: body.bidAt,
    });
  }

  @Post('invitation-letter/export')
  @ApiOperation({ summary: '公文排版导出采购邀请书 Word（落 MinIO 建 FileAsset，可直接加入附件清单）' })
  @Roles('admin', 'leader', 'staff')
  async exportInvitationLetter(@Body() body: {
    paragraphs: string[];
    project: { name: string; code: string };
  }, @Request() req: any) {
    return this.invitationLetter.exportDocx({
      paragraphs: body?.paragraphs ?? [],
      project: body?.project,
      uploaderId: req.user?.sub,
    });
  }
}
