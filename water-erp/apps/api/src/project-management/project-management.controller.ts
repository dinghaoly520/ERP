import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Put,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UploadedFile,
  UploadedFiles,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor, FilesInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import type { Request, Response } from 'express';
import { CurrentUser } from '../auth/current-user.decorator';
import type { AuthenticatedUser } from '../auth/auth.types';
import { CompleteProjectDto } from './dto/complete-project.dto';
import { ApplyImportFieldsDto } from './dto/apply-import-fields.dto';
import { CreateProjectFromInitiationDto } from './dto/create-project-from-initiation.dto';
import { QueryProjectManagementDto } from './dto/query-project-management.dto';
import { ReprocDto } from './dto/reproc.dto';
import { UpdateExtractedInfoDto } from './dto/update-extracted-info.dto';
import { TerminateProjectDto } from './dto/terminate-project.dto';
import { RegisterChangeDto, BindChangeAnnouncementDto } from './dto/register-change.dto';
import { ProjectChangeService } from './change.service';
import { SelectOfficialTenderDto } from './dto/select-official-tender.dto';
import { UpdateProjectStageDto } from './dto/update-project-stage.dto';
import { ContractVerifyConfirmDto, ContractVerifyDto, ContractVerifyManualPassDto } from './dto/contract-verify.dto';
import { CreateTenderDraftVersionDto, SaveTenderDraftDto } from './dto/tender-draft.dto';
import { ReplaceAttachmentTextDto } from './dto/replace-attachment-text.dto';
import { TimelineService } from './timeline.service';
import { TenderDraftService } from './tender-draft.service';
import { ProjectManagementService } from './project-management.service';
import { Roles } from '../common/decorators/roles.decorator';
import { UseGuards } from '@nestjs/common';
import { CompanyScopeService } from '../company/company-scope';
import { PmiOwnershipGuard } from './pmi-ownership.guard';
import { PmiPending } from './pmi-pending.interceptor';
import { PmiStageUploadService } from './pmi-stage-upload.service';
import { isInlineAttachmentMime } from '../upload/file-content-policy';
import { ApiOperation } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { ExtractQualificationClausesDto } from './dto/extract-qualification-clauses.dto';
import { QualificationClauseExtractService } from './qualification-clause-extract.service';

@Roles('leader', 'admin', 'staff')
@UseGuards(PmiOwnershipGuard) // 读写分级（2026-10-10）：读=创建人+本公司 leader+admin；写=仅创建人
@Controller('project-management')
export class ProjectManagementController {
  constructor(
    private readonly projectManagementService: ProjectManagementService,
    private readonly companyScope: CompanyScopeService,
    private readonly timelineService: TimelineService,
    private readonly tenderDraftService: TenderDraftService,
    private readonly changeService: ProjectChangeService,
    private readonly stageUpload: PmiStageUploadService,
    private readonly qualificationClauseExtractService: QualificationClauseExtractService,
  ) {}

  // ── 变更体系（2026-11-11 spec）：基本信息唯一人工编辑通道=变更登记；写=仅创建人（类级守卫），读=创建人+本公司 leader+admin ──

  @Post(':id/changes')
  @ApiOperation({ summary: '登记项目变更' })
  registerChange(
    @Param('id') id: string,
    @Body() dto: RegisterChangeDto,
    @CurrentUser() user: AuthenticatedUser | undefined,
  ) {
    return this.changeService.register(id, user?.sub ?? '', user?.name ?? '', {
      type: dto.type,
      reason: dto.reason,
      fields: dto.fields ?? {},
    });
  }

  @Get(':id/changes')
  @ApiOperation({ summary: '项目变更列表' })
  listChanges(@Param('id') id: string) {
    return this.changeService.list(id);
  }

  @Patch(':id/changes/:recordId/announcement')
  @ApiOperation({ summary: '绑定变更公告' })
  bindChangeAnnouncement(@Param('recordId') recordId: string, @Body() dto: BindChangeAnnouncementDto) {
    // 路由含 :id（2026-11-12 安全修复）：PmiOwnershipGuard 按写口径校验——
    // 原裸 /changes/:recordId 无 :id 参数，守卫自动放行=任何人可回填任意记录
    return this.changeService.bindAnnouncement(recordId, dto.announcementId);
  }

  @Get()
  @ApiOperation({ summary: '项目管理项 项目列表' })
  list(
    @Query() query: QueryProjectManagementDto,
    @CurrentUser() user: AuthenticatedUser | undefined,
  ) {
    return this.projectManagementService.list(query, user);
  }

  // 删除留痕（spec 2026-11-12 §4.5）：静态路由须在 :id 子路径路由之前声明（本控制器无裸
  // @Get(':id')，此处前置属双保险）。继承类级 @Roles，无写端点——记录天然不可删。
  @Get('deletion-records')
  @ApiOperation({ summary: '删除留痕列表' })
  listDeletionRecords(
    @Query('companyId') companyId?: string,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.projectManagementService.listDeletionRecords({ companyId }, user);
  }

  @Get('project-attributions')
  @ApiOperation({ summary: '项目归属库列表' })
  getProjectAttributions(
    @Query('companyId') companyId?: string,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    // 公司隔离（2026-10-27 用户裁定：归属库不同公司不互通）——admin 全量+?companyId= 过滤，非 admin 强制本公司
    return this.projectManagementService.getProjectAttributions(user, companyId);
  }

  /** 按公司分组项目计数（公司下拉语境化计数：数据库/台账=已完成 ARCHIVED、进度=进行中 ACTIVE） */
  @Get('company-counts')
  @ApiOperation({ summary: '项目按公司分组计数' })
  getCompanyCounts(@Query('status') status?: 'ACTIVE' | 'ARCHIVED', @CurrentUser() user?: AuthenticatedUser) {
    // 可见性收口（2026-10-28）：与 list() 同口径（leader/admin 公司视野、staff 本人）
    return this.projectManagementService.companyCounts(status, user);
  }

  @PmiPending('extract-initiation')
  @Post('extract-initiation')
  @ApiOperation({ summary: '上传立项文件提取信息' })
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      limits: { fileSize: 500 * 1024 * 1024 }, // 单文件统一 500MB（2026-11-05 用户裁定，对齐 upload/attachment-rules.ts 服务层闸）
    }),
  )
  async extractInitiation(
    @UploadedFile() file: Express.Multer.File | undefined,
    @CurrentUser() user: AuthenticatedUser | undefined,
  ) {
    if (!file) {
      throw new BadRequestException('请上传立项 PDF 文件。');
    }

    return this.projectManagementService.extractInitiationFromUploadedFile(
      file,
      user?.sub,
    );
  }

  @PmiPending('extract-demand')
  @Post('extract-demand')
  @ApiOperation({ summary: '上传采购需求表提取信息' })
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      limits: { fileSize: 500 * 1024 * 1024 }, // 单文件统一 500MB（2026-11-05 用户裁定，对齐 upload/attachment-rules.ts 服务层闸）
    }),
  )
  async extractDemand(
    @UploadedFile() file: Express.Multer.File | undefined,
    @CurrentUser() user: AuthenticatedUser | undefined,
  ) {
    if (!file) {
      throw new BadRequestException('请上传采购需求表 PDF 文件。');
    }

    return this.projectManagementService.extractDemandFromUploadedFile(
      file,
      user?.sub,
    );
  }

  /** 历史数据导入（2026-11-30 台账向导）：识别文件提取台账字段草稿（不落盘，
   * 正式持久化在终步经阶段附件端点进行）。同步长操作穿 :3005 代理 15 秒时限必 504
   * ——202+后台任务+轮询（照 knowledge reindex 先例），此处只做同步校验后立即返 taskId。 */
  @Post('extract-import-fields')
  @HttpCode(202)
  @UseInterceptors(
    FilesInterceptor('files', 4, {
      storage: memoryStorage(),
      limits: { fileSize: 500 * 1024 * 1024 }, // 单文件统一 500MB（对齐 upload/attachment-rules.ts）
    }),
  )
  startImportExtract(@UploadedFiles() files: Express.Multer.File[] = []) {
    return this.projectManagementService.startImportExtract(files);
  }

  /** 识别任务轮询读端（向导持 taskId 轮询至 done/failed） */
  @Get('import-extract/:taskId')
  getImportExtract(@Param('taskId') taskId: string) {
    return this.projectManagementService.getImportExtract(taskId);
  }

  @Post()
  @ApiOperation({ summary: '新建项目' })
  async create(
    @Body() dto: CreateProjectFromInitiationDto,
    @CurrentUser() user: AuthenticatedUser | undefined,
  ) {
    // 公司归属从登录人后端取（写时快照），不信任前端传入
    const stamp = await this.companyScope.stampFor(user);
    // 创建人与附件认领都以登录人为准（2026-12 审计第 2 处）：请求体不再带创建人，
    // 前端 fetchCurrentUser 没加载完时曾把项目建成无主，隔离过滤下谁都看不到
    return this.projectManagementService.createFromInitiation(dto, stamp, user?.sub);
  }

  /** 历史数据导入专用建项目口（2026-12-13 评审跟进）：importedAt 标记在此服务端派生——
   *  普通 POST /project-management 不再收 isHistoricalImport（任何建项目角色都能自报标记、
   *  再经 allowIncomplete 带过归档写 AWARDED 轮次）。向导（台账·历史导入）是唯一调用方；
   *  走这条口是一个显式、单独入操作日志的动作。 */
  @Post('import')
  @ApiOperation({ summary: '历史数据导入·建项目（打历史导入标记；普通新建不带标记）' })
  async createImported(
    @Body() dto: CreateProjectFromInitiationDto,
    @CurrentUser() user: AuthenticatedUser | undefined,
  ) {
    const stamp = await this.companyScope.stampFor(user);
    return this.projectManagementService.createFromInitiation(dto, stamp, user?.sub, { historicalImport: true });
  }

  @PmiPending('ai-identify-field')
  @Post('ai-identify-field')
  @ApiOperation({ summary: 'AI 识别字段' })
  aiIdentifyField(@Body() dto: { fieldName: string; documentText: string; topK?: number }) {
    return this.projectManagementService.aiIdentifyField(dto);
  }

  @PmiPending('update-stage')
  @Patch(':id/stages/:stageKey')
  @ApiOperation({ summary: '更新项目阶段' })
  updateStage(
    @Param('id') id: string,
    @Param('stageKey') stageKey: string,
    @Body() dto: UpdateProjectStageDto,
  ) {
    return this.projectManagementService.updateStage(id, stageKey, dto);
  }

  /** 重开已完成步骤：该步骤→进行中，后续步骤→待解锁；文件与分析内容保留。 */
  @Post(':id/stages/:stageKey/reopen')
  @ApiOperation({ summary: '重开项目阶段' })
  reopenStage(
    @Param('id') id: string,
    @Param('stageKey') stageKey: string,
    @Query('round') round?: string,
  ) {
    const roundNum = round != null && round !== '' ? Number(round) : undefined;
    return this.projectManagementService.reopenStage(
      id,
      stageKey,
      Number.isNaN(roundNum as number) ? undefined : roundNum,
    );
  }

  /** 标记正式盖章版采购文件（2026-09-26）：03 完成向导 Step1 选定即落指针——
   *  指针即真相（不限文件类型），完成闸 OFFICIAL_TENDER_REQUIRED 读此指针 */
  @Post(':id/stages/:stageKey/official-tender')
  @ApiOperation({ summary: '标记正式盖章版采购文件' })
  selectOfficialTender(
    @Param('id') id: string,
    @Param('stageKey') stageKey: string,
    @Body() dto: SelectOfficialTenderDto,
  ) {
    return this.projectManagementService.selectOfficialTender(id, stageKey, dto);
  }

  /** 合同校验（2026-12-22 spec docs/superpowers/specs/2026-12-22-contract-verify-design.md）：选合同正本 →
   *  单次模型判定签字盖章终版＋核对双方单位，结论按轮落库，不写基本信息。模型 60 秒预算＋扫描件识别，
   *  照项目管理慢接口契约限时等待：等不到回 202 转后台，前端凭单号重取（封装层自动，调用方不改）。 */
  @PmiPending('contract-verify')
  @Throttle({ default: { limit: 6, ttl: 60_000 } })
  @Post(':id/contract-verify')
  @ApiOperation({ summary: '合同校验：AI 判定签字盖章终版并核对双方单位' })
  verifyContract(
    @Param('id') id: string,
    @Body() dto: ContractVerifyDto,
    @CurrentUser() user: AuthenticatedUser | undefined,
  ) {
    return this.projectManagementService.verifyContract(id, dto, user);
  }

  @Post(':id/contract-verify/confirm')
  @ApiOperation({ summary: '合同校验确认写入（合同编号、金额、支付及履约内容）' })
  confirmContractVerify(
    @Param('id') id: string,
    @Body() dto: ContractVerifyConfirmDto,
    @CurrentUser() user: AuthenticatedUser | undefined,
  ) {
    return this.projectManagementService.confirmContractVerify(id, dto, user);
  }

  @Post(':id/contract-verify/manual-pass')
  @ApiOperation({ summary: '合同校验人工确认通过（填写理由留痕）' })
  manualPassContractVerify(
    @Param('id') id: string,
    @Body() dto: ContractVerifyManualPassDto,
    @CurrentUser() user: AuthenticatedUser | undefined,
  ) {
    return this.projectManagementService.manualPassContractVerify(id, dto, user);
  }

  @Get(':id/contract-verify')
  @ApiOperation({ summary: '合同校验结论（当前轮）' })
  getContractVerify(@Param('id') id: string) {
    return this.projectManagementService.getContractVerify(id);
  }

  /** 阶段附件上传（2026-11-25 上传拆段）：落盘并建好附件记录即返回成功，正文提取限时等一会儿，等不到转后台。
   *  不标 @PmiPending：三种结局都是 201，操作日志照旧在响应时记。 */
  @Post(':id/stages/:stageKey/attachments')
  @ApiOperation({ summary: '上传阶段附件' })
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      limits: { fileSize: 500 * 1024 * 1024 }, // 单文件统一 500MB（2026-11-05 用户裁定，对齐 upload/attachment-rules.ts 服务层闸）
    }),
  )
  uploadStageAttachment(
    @Param('id') id: string,
    @Param('stageKey') stageKey: string,
    @UploadedFile() file: Express.Multer.File | undefined,
    @CurrentUser() user: AuthenticatedUser | undefined,
    /** 轮次（R6-1 修复）：多轮项目每轮各有一行同 stageKey 阶段，不带 round 会错挂
     *  任意行（实测 round-2 上传必落 round-1，selectOfficialTender 校验必拒→死锁）。
     *  缺省时后端按 item.currentRound 定位（兼容存量调用）。文件拦截器跑完后请求体一定在，只是可能没有 round。 */
    @Body() body: { round?: number },
    /** 请求到达时刻由全局中间件打在请求上（request-arrival.middleware）：等待预算从请求到达起算 */
    @Req() req: Request,
  ) {
    if (!file) {
      throw new BadRequestException('请上传阶段文件。');
    }

    return this.stageUpload.upload(
      id,
      stageKey,
      file,
      user?.sub,
      // R6 终审 P1-2：multipart 文本字段到达时是字符串 "2"——typeof number 恒 false，
      // 显式 round 被静默丢弃（详情面板/向导传的 round 全部失效）。Number()+NaN 守卫。
      Number.isFinite(Number(body?.round)) && Number(body?.round) > 0 ? Number(body?.round) : undefined,
      { ownerId: user?.sub, arrivedAt: (req as Request & { arrivedAt?: number }).arrivedAt },
    );
  }

  @PmiPending('analyze')
  @Post(':id/analyze')
  @ApiOperation({ summary: 'AI 分析项目' })
  analyzeProject(
    @Param('id') id: string,
    @Query('stageKey') stageKey?: string,
    @Query('refresh') refresh?: string,
  ) {
    return this.projectManagementService.analyzeProject(id, stageKey, refresh === 'true');
  }

  @PmiPending('analyze-step')
  @Post(':id/analyze-step')
  @ApiOperation({ summary: 'AI 分析项目步骤' })
  analyzeStep(
    @Param('id') id: string,
    @Query('stageKey') stageKey: string,
    @Query('refresh') refresh?: string,
    @Query('round') round?: string,
  ) {
    // 2026-10-28 二轮隔离：前端按选中轮传参，步骤分析只看该轮；缺省=当前轮（存量调用不受影响）
    return this.projectManagementService.analyzeStep(id, stageKey, refresh === 'true', round ? Number(round) : undefined);
  }

  @PmiPending('parse-announcement-fields')
  @Post(':id/parse-announcement-fields')
  @ApiOperation({ summary: '解析公告字段' })
  parseAnnouncementFields(@Param('id') id: string) {
    return this.projectManagementService.parseAnnouncementFields(id);
  }

  /** AI 提取资格条件条款（2026-12-11 资格条款流）：公告向导预览步右侧面板消费；
   *  只读分析（不落库），@PmiPending 慢接口契约。 */
  @PmiPending('extract-qualification-clauses')
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  @Post(':id/qualification-clauses/extract')
  @ApiOperation({ summary: 'AI 提取资格条件条款（公告向导预览步）' })
  extractQualificationClauses(@Param('id') id: string, @Body() body: ExtractQualificationClausesDto) {
    return this.qualificationClauseExtractService.extract(id, body?.sourceAttachmentId);
  }

  /** 开标确认：获取（必要时创建）指定轮次的 BidProject */
  @Get(':id/bid-project')
  @ApiOperation({ summary: '获取投标项目（必要时创建）' })
  getBidProject(@Param('id') id: string, @Query('round') round?: string) {
    const roundNum = round != null && round !== '' ? Number(round) : undefined;
    return this.projectManagementService.ensureBidProject(id, Number.isNaN(roundNum as number) ? undefined : roundNum);
  }

  /** 只读：按轮解析 PMI 关联的 BidProject（不创建；创建仅经 ensureBidProject/公告/邀请流。
   *  抽屉级展示专用——误用 ensure 会在公告发布前批量误建 SUBMIT 项目，方案 v2 P0-1） */
  @Get(':id/bid-project-refs')
  @ApiOperation({ summary: '投标项目引用列表（按轮）' })
  getBidProjectRefs(@Param('id') id: string) {
    return this.projectManagementService.listBidProjectRefs(id);
  }

  /** 流标后再次采购：按采购方式在定标后插入新一轮"采购文件→定标"阶段 */
  @PmiPending('extract-tender-fields')
  @Post(':id/extract-tender-fields')
  @ApiOperation({ summary: '提取采购文件字段' })
  extractTenderFields(@Param('id') id: string, @Query('field') field?: string, @Query('dryRun') dryRun?: string) {
    return this.projectManagementService.extractTenderFields(id, field, dryRun === 'true');
  }

  /** 直接采购 03（谈判文件）完成前综合分析（2026-11-18 用户裁定）：需求/立项/谈判文件
   *  三步骤当轮全部附件 → AI 写项目概况+开标时间；只返回不落库，确认弹窗展示可改 */
  @PmiPending('analyze-direct-procurement')
  @Post(':id/analyze-direct-procurement')
  @ApiOperation({ summary: '直接采购综合分析' })
  analyzeDirectProcurement(@Param('id') id: string, @Query('round') round?: string) {
    return this.projectManagementService.analyzeDirectProcurementCompletion(id, round ? Number(round) : undefined);
  }

  /** 直接采购：读取项目各阶段文档，AI 推荐 3-5 家供应商供用户选择 */
  @PmiPending('recommend-suppliers')
  @Post(':id/recommend-suppliers')
  @ApiOperation({ summary: 'AI 推荐供应商' })
  recommendSuppliersForProject(@Param('id') id: string) {
    return this.projectManagementService.recommendSuppliersForProject(id);
  }

  /** 拟定供应商核对：重解析采购文件提取当前供应商名，与项目已存值比对（只读） */
  @PmiPending('check-supplier-change')
  @Post(':id/check-supplier-change')
  @ApiOperation({ summary: '拟定供应商核对' })
  checkSupplierChange(@Param('id') id: string) {
    return this.projectManagementService.checkSupplierChange(id);
  }

  @PmiPending('optimize-initiation')
  @Post(':id/optimize-initiation')
  @ApiOperation({ summary: 'AI 优化立项信息' })
  optimizeInitiation(@Param('id') id: string) {
    return this.projectManagementService.optimizeInitiationFields(id);
  }

  @Post(':id/reproc')
  @ApiOperation({ summary: '再次采购（插入新一轮）' })
  reproc(@Param('id') id: string, @Body() dto: ReprocDto) {
    return this.projectManagementService.reproc(id, dto);
  }

  @Get('archive/:procurementRoundId')
  @ApiOperation({ summary: '归档详情' })
  getArchiveDetail(@Param('procurementRoundId') procurementRoundId: string) {
    return this.projectManagementService.getArchiveDetail(procurementRoundId);
  }

  @Get('archive-file/:procurementRoundId/:stageKey/:fileIndex')
  @ApiOperation({ summary: '下载归档文件' })
  async getArchiveFile(
    @Param('procurementRoundId') procurementRoundId: string,
    @Param('stageKey') stageKey: string,
    @Param('fileIndex') fileIndex: string,
    @Res() res: Response,
    @Query('round') round?: string,
  ) {
    return this.projectManagementService.serveArchiveFile(
      procurementRoundId,
      stageKey,
      parseInt(fileIndex, 10),
      res,
      round != null && Number.isFinite(Number(round)) ? Number(round) : undefined,
    );
  }

  /** B3（A-204）：项目时间信息轴——十类节点聚合（立项/公告发布/获取文件/截止/开标/评标结束/中标·流标公告/签约/归档） */
  @Get(':id/timeline')
  @ApiOperation({ summary: '项目时间轴' })
  getTimeline(@Param('id') id: string) {
    return this.timelineService.getTimeline(id);
  }

  @Get(':id/summary')
  @ApiOperation({ summary: '项目摘要' })
  getProjectSummary(@Param('id') id: string) {
    return this.projectManagementService.getProjectSummary(id);
  }

  // 采购文件编写·项目草稿（跨设备同步，2026-09-09）
  // 草稿从 localStorage 迁至服务器：同一账号在任何设备打开均一致；
  // 越权由类级 PmiOwnershipGuard 拦截（与项目其余 :id 端点同语义）。
  // 2026-10-28 二轮隔离：六端点带可选 round（缺省=当前轮）——新一轮编写不回读旧轮草稿。

  @Get(':id/tender-draft')
  @ApiOperation({ summary: '获取采购文件草稿' })
  getTenderDraft(
    @Param('id') id: string,
    @Query('round') round?: string,
  ) {
    return this.tenderDraftService.getDraft(id, round ? Number(round) : undefined);
  }

  @Put(':id/tender-draft')
  @ApiOperation({ summary: '保存采购文件草稿' })
  saveTenderDraft(
    @Param('id') id: string,
    @Body() dto: SaveTenderDraftDto,
    @CurrentUser() user: AuthenticatedUser | undefined,
    @Query('round') round?: string,
  ) {
    return this.tenderDraftService.saveDraft(id, dto, user, round ? Number(round) : undefined);
  }

  @Delete(':id/tender-draft')
  @ApiOperation({ summary: '清除采购文件草稿' })
  clearTenderDraft(
    @Param('id') id: string,
    @Query('round') round?: string,
  ) {
    return this.tenderDraftService.clearDraft(id, round ? Number(round) : undefined);
  }

  @Get(':id/tender-draft/versions')
  @ApiOperation({ summary: '草稿版本列表' })
  listTenderDraftVersions(
    @Param('id') id: string,
    @Query('round') round?: string,
  ) {
    return this.tenderDraftService.listVersions(id, round ? Number(round) : undefined);
  }

  @Post(':id/tender-draft/versions')
  @ApiOperation({ summary: '新增草稿版本' })
  addTenderDraftVersion(
    @Param('id') id: string,
    @Body() dto: CreateTenderDraftVersionDto,
    @Query('round') round?: string,
  ) {
    return this.tenderDraftService.addVersion(id, dto, round ? Number(round) : undefined);
  }

  @Delete(':id/tender-draft/versions')
  @ApiOperation({ summary: '清除草稿版本' })
  clearTenderDraftVersions(
    @Param('id') id: string,
    @Query('round') round?: string,
  ) {
    return this.tenderDraftService.clearVersions(id, round ? Number(round) : undefined);
  }

  @Delete(':id/tender-draft/versions/:versionId')
  @ApiOperation({ summary: '删除草稿版本' })
  deleteTenderDraftVersion(
    @Param('id') id: string,
    @Param('versionId') versionId: string,
    @Query('round') round?: string,
  ) {
    return this.tenderDraftService.deleteVersion(id, versionId, round ? Number(round) : undefined);
  }

  @PmiPending('refresh-summary')
  @Post(':id/refresh-summary')
  @ApiOperation({ summary: '刷新项目摘要' })
  refreshProjectSummary(@Param('id') id: string) {
    return this.projectManagementService.refreshProjectAnalysis(id);
  }

  @Post(':id/terminate')
  @ApiOperation({ summary: '终止项目' })
  terminate(
    @Param('id') id: string,
    @Body() dto: TerminateProjectDto,
    @CurrentUser() user: AuthenticatedUser | undefined,
  ) {
    return this.projectManagementService.terminateProject(id, dto, user?.sub, user);
  }

  @Delete(':id')
  @ApiOperation({ summary: '永久删除项目' })
  deletePermanently(
    @Param('id') id: string,
    @CurrentUser() user: AuthenticatedUser | undefined,
  ) {
    return this.projectManagementService.deletePermanently(id, user);
  }

  @Post(':id/complete')
  @ApiOperation({ summary: '完成项目（归档）' })
  complete(
    @Param('id') id: string,
    @Body() dto: CompleteProjectDto,
    @CurrentUser() user: AuthenticatedUser | undefined,
  ) {
    return this.projectManagementService.completeProject(id, dto, user?.sub);
  }

  @Delete(':id/attachments/:attachmentId')
  @ApiOperation({ summary: '删除项目附件' })
  deleteAttachment(
    @Param('id') id: string,
    @Param('attachmentId') attachmentId: string,
  ) {
    return this.projectManagementService.deleteAttachment(id, attachmentId);
  }

  /** 全项目同文件查重（2026-11-26 用户需求）：内容 sha256 比对（跨步骤/轮次，非名称）——
   *  前端选文件后先查，命中弹「文件相同」确认框（提示核对所属步骤）再继续上传。
   *  POST 被类级 PmiOwnershipGuard 按写口径（仅创建人）拦截——查重只在创建人上传
   *  流可达（前端 actionsDisabled 已挡），语义一致无越权面 */
  @Post(':id/attachments/check-duplicate')
  @ApiOperation({ summary: '项目附件查重' })
  checkDuplicateAttachments(
    @Param('id') id: string,
    @Body() body?: { sha256s?: unknown },
  ) {
    const sha256s = Array.isArray(body?.sha256s)
      ? body.sha256s.filter(
          (s): s is string => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s),
        )
      : [];
    if (sha256s.length === 0) {
      throw new BadRequestException('请提供待查重文件的内容指纹。');
    }
    return this.projectManagementService.checkDuplicateAttachments(id, sha256s);
  }

  @Patch(':id/extracted-info')
  @ApiOperation({ summary: '更新提取信息' })
  updateExtractedInfo(
    @Param('id') id: string,
    @Body() dto: UpdateExtractedInfoDto,
  ) {
    return this.projectManagementService.updateExtractedInfo(id, dto);
  }

  /** 历史数据导入（2026-11-30 台账向导）终步回填：仅 importedAt 标记项目放行 */
  @Post(':id/import-fields')
  applyImportFields(
    @Param('id') id: string,
    @Body() dto: ApplyImportFieldsDto,
  ) {
    return this.projectManagementService.applyImportFields(id, dto);
  }

  /** 直接返回附件原始文件（供 iframe 查看模式展示 Word 文档） */
  @Get(':id/attachment-file/:attachmentId')
  @ApiOperation({ summary: '获取附件原始文件' })
  async serveAttachmentFile(
    @Param('id') _id: string,
    @Param('attachmentId') attachmentId: string,
    @Res() res: Response,
  ) {
    const data = await this.projectManagementService.getAttachmentFile(attachmentId);
    // 类型只认服务按文件头识别的结果：PDF 与图片内联预览，其余一律按附件下发、类型统一为 octet-stream；
    // 恒带 nosniff，浏览器不得自行嗅探（审计第 2 处 N9-1）
    const inline = isInlineAttachmentMime(data.mimeType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Type', inline ? data.mimeType : 'application/octet-stream');
    res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${encodeURIComponent(data.fileName)}"`);
    res.send(data.buffer);
  }

  /** 获取 DOCX 附件中的段落列表（分段落结构化展示） */
  @Get(':id/attachment-paragraphs/:attachmentId')
  @ApiOperation({ summary: '获取附件段落列表' })
  getAttachmentParagraphs(
    @Param('id') _id: string,
    @Param('attachmentId') attachmentId: string,
  ) {
    return this.projectManagementService.getAttachmentParagraphs(attachmentId);
  }

  /** AI 辅助修改选中段落文本。suggestion=true 表示这次是要一条修改方向建议（不超过 30 字），不是润色——
   *  提示词不带事实保全规则段；响应的 drift／lengthRatio 只对润色有意义 */
  @PmiPending('attachment-ai-polish')
  @Post(':id/attachment-ai-polish')
  @ApiOperation({ summary: 'AI 润色附件段落' })
  aiPolishAttachmentSelection(
    @Param('id') projectId: string,
    @Body() dto: { text: string; instruction: string; suggestion?: boolean },
  ) {
    return this.projectManagementService.aiPolishAttachmentSelection(projectId, dto);
  }

  /** 保存修改后的段落并替换原文件（保留 Word 格式） */
  @Post(':id/save-paragraphs')
  @ApiOperation({ summary: '保存修改后的段落' })
  saveAttachmentParagraphs(
    @Param('id') projectId: string,
    @Body() dto: { attachmentId: string; paragraphs: Array<{ index: number; text: string; rawRange?: { from: number; to: number } }> },
    @CurrentUser() user: AuthenticatedUser | undefined,
  ) {
    return this.projectManagementService.saveAttachmentParagraphs(
      projectId,
      dto,
      user?.sub,
    );
  }

  /** 获取 DOCX 附件的完整 HTML（mammoth 转换，图片 base64 内嵌），用于全文档预览编辑。 */
  @Get(':id/attachment-html/:attachmentId')
  @ApiOperation({ summary: '获取附件完整 HTML' })
  getAttachmentHtml(
    @Param('id') _id: string,
    @Param('attachmentId') attachmentId: string,
  ) {
    return this.projectManagementService.getAttachmentHtml(attachmentId);
  }

  /** 将编辑后的 HTML 转回 DOCX 并保存替换原附件（patcher 路径需带 originalHash）。 */
  @Post(':id/save-attachment-html')
  @ApiOperation({ summary: '保存编辑后的附件 HTML' })
  saveAttachmentHtml(
    @Param('id') projectId: string,
    @Body() dto: { attachmentId: string; html: string; originalHash?: string },
    @CurrentUser() user: AuthenticatedUser | undefined,
  ) {
    return this.projectManagementService.saveAttachmentHtml(
      projectId,
      dto,
      user?.sub,
    );
  }

  /** 列出某附件的历史版本（patcher 保存前的旧版本归档）。 */
  @Get(':id/attachment/:attachmentId/versions')
  @ApiOperation({ summary: '附件历史版本列表' })
  listAttachmentVersions(@Param('attachmentId') attachmentId: string) {
    return this.projectManagementService.listAttachmentVersions(attachmentId);
  }

  /** 导入审阅版 DOCX，返回带标注的 HTML 用于双屏对比。 */
  @Post(':id/import-review-file')
  @ApiOperation({ summary: '导入审阅版文档' })
  @UseInterceptors(FileInterceptor('file'))
  importReviewFile(
    @Param('id') _projectId: string,
    @UploadedFile() file: Express.Multer.File,
  ) {
    if (!file) throw new BadRequestException('请选择要导入的审阅文件');
    return this.projectManagementService.importReviewFile(file);
  }

  /** 获取项目附件中文件的纯文本内容，供编辑修改使用 */
  @Get(':id/attachment-text/:attachmentId')
  @ApiOperation({ summary: '获取附件纯文本内容' })
  getAttachmentTextForEditing(
    @Param('id') _id: string,
    @Param('attachmentId') attachmentId: string,
  ) {
    return this.projectManagementService.getAttachmentTextContent(attachmentId);
  }

  /** 用修改后的文本替换附件中的文件内容 */
  @Post(':id/replace-attachment-text')
  @ApiOperation({ summary: '替换附件文本内容' })
  replaceAttachmentText(
    @Param('id') projectId: string,
    @Body() dto: ReplaceAttachmentTextDto,
    @CurrentUser() user: AuthenticatedUser | undefined,
  ) {
    return this.projectManagementService.replaceAttachmentWithText(
      projectId,
      dto.attachmentId,
      dto.text,
      dto.fileName,
      user?.sub,
    );
  }
}
