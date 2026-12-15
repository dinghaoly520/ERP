import { Controller, Get, Post, Put, Patch, Delete, Body, Param, Query, Req, Request, Res, UseInterceptors, UploadedFile, BadRequestException } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiTags, ApiOperation, ApiCookieAuth, ApiConsumes } from '@nestjs/swagger';
import { FileInterceptor } from '@nestjs/platform-express';
import { BidService } from './bid.service';
import { PrismaService } from '../prisma/prisma.service';
import { getScoringExportStatus } from './scoring-export-fingerprint.util';
import { portalSourceOf } from '../common/portal-source.util';
import type { SunshineAwardResultConfigDto } from '../announcement/sunshine-push.service';
import { BondLedgerService } from './bond-ledger.service';
import { BidBondService } from './bid-bond.service';
import { BidEvaluationResultsService } from './bid-evaluation-results.service';
import { BidOpeningRecordService } from './bid-opening-record.service';
import { BidDecryptService } from './bid-decrypt.service';
import { WorkTemplateService } from './work-template.service';
import { verifyKmsHealth } from '../common/crypto/envelope-crypto';
import { ScorePointExtractorService } from './score-point-extractor.service';
import { BidBackupService } from '../bid-backup/bid-backup.service';
import { BidSignPacketService } from './bid-sign-packet.service';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../auth/current-user.decorator';
import { portalFromRequest } from '../auth/portal-cookie';
import { CreateBidProjectDto } from './dto/create-bid-project.dto';
import { UpdateBidProjectDto } from './dto/update-bid-project.dto';
import { ManualConfirmDto } from './dto/manual-confirm.dto';
import { RejectExpertVerificationDto, RetractExpertVerificationDto, VerifyExpertIdentityDto, UnverifyExpertIdentityDto } from './dto/expert-verification-actions.dto';
import { CreateClarificationDto } from './dto/create-clarification.dto';
import { ReplyClarificationDto } from './dto/reply-clarification.dto';
import { StartOpeningDto } from './dto/start-opening.dto';
import { NotifyOpeningDecisionDto } from './dto/notify-opening-decision.dto';
import { StartEvaluationDto } from './dto/start-evaluation.dto';
import { AssignHostDto } from './dto/assign-host.dto';
import { ArchiveAllDto } from './dto/archive-all.dto';
import { DecryptOuterDto } from './dto/decrypt-outer.dto';
import { AdjudicateDecryptFaultDto } from './dto/adjudicate-decrypt-fault.dto';
import { CreateScoreItemDto } from './dto/create-score-item.dto';
import { UpdateScoreItemDto } from './dto/update-score-item.dto';
import { CreateScorePointDto } from './dto/create-score-point.dto';
import { UpdateScorePointDto } from './dto/update-score-point.dto';
import { BatchCreateScorePointsDto } from './dto/batch-create-score-points.dto';
import { ExtractScorePointsDto } from './dto/extract-score-points.dto';
import { UpdateLinkedRequirementsDto } from './dto/update-linked-requirements.dto';
import { CreateOpeningRecordDto } from './dto/create-opening-record.dto';
import { UpdateOpeningFieldConfigDto } from './dto/update-opening-field-config.dto';
import { ResolveOpeningDisputeDto } from './dto/resolve-opening-dispute.dto';
import { ResolveExpertDisputeDto } from './dto/resolve-expert-dispute.dto';
import { UseGuards } from '@nestjs/common';
import { BidCompanyScopeGuard } from './bid-company-scope.guard';
import { AssignedHostGuard } from './assigned-host.guard';
import { BidProjectConfigOwnerGuard } from './bid-project-config-owner.guard';
import { UpsertSupervisionAnnotationDto } from './dto/upsert-supervision-annotation.dto';
import { RetryAiBiddersDto } from './dto/retry-ai-bidders.dto';
import { ExtendEvaluationDto } from './dto/extend-evaluation.dto';
import { ReopenExpertScoringDto } from './dto/reopen-expert-scoring.dto';
import { UpsertBondLedgerDto } from './dto/bond-ledger.dto';
import { ReportNotesDto } from './dto/report-notes.dto';
import { SupplierBondReturnDto } from './dto/supplier-bond-return.dto';

@ApiTags('开评标管理')
@ApiCookieAuth('token')
@Controller('bid')
@Roles('admin', 'bid_host', 'leader', 'staff')
@UseGuards(BidCompanyScopeGuard) // 公司隔离：projects/:id/* 端点跨公司内部角色 403（admin/:3007 被指派人除外）
// 裁定2（2026-11-19 三门户审查，用户认可）：主持执行权分档——A 档纯 :3007 现场动作挂
// AssignedHostGuard（清单锁见 bid.controller.assigned-host-coverage.spec.ts）；B 档双端复用明文豁免：
// abortBidProject（:3005 开标前流标 AbortDialog + :3007 评标中流标，阶段语义分流+书面理由+审计兜底）、
// startOpening（:3005「按时开标」共用）、openSubmission（项目级编排动作，非主持现场执行权）。
// 新增主持类端点须在覆盖锁 spec 登记分档，防「改造只覆盖旧面」复发（c3af126b8 教训）。
export class BidController {
  constructor(
    private readonly bidService: BidService,
    private readonly scorePointExtractor: ScorePointExtractorService,
    private readonly bidBackup: BidBackupService,
    private readonly bondLedger: BondLedgerService,
    private readonly signPacket: BidSignPacketService,
    private readonly bond: BidBondService,
    private readonly evalResults: BidEvaluationResultsService,
    private readonly openingRecord: BidOpeningRecordService,
    private readonly decrypt: BidDecryptService,
    private readonly workTemplates: WorkTemplateService,
    private readonly prisma: PrismaService,
  ) {}

  @Get('projects')
  @ApiOperation({ summary: '项目列表（bid portal 仅看派给自己的）' })
  listProjects(
    @Query('stage') stage?: string | string[],
    @CurrentUser('sub') userId?: string,
    @Req() req?: any,
  ) {
    const stages = stage
      ? (Array.isArray(stage) ? stage : [stage])
      : undefined;
    const actor = userId && req?.user?.role ? { id: userId, role: req.user.role } : undefined;
    const portal = portalFromRequest(req);
    return this.bidService.listProjects(stages, actor, portal);
  }

  @Get('projects/dashboard')
  @ApiOperation({ summary: '任务板聚合（仅看派给自己的）' })
  getProjectsDashboard(
    @CurrentUser('sub') userId?: string,
    @Req() req?: any,
  ) {
    const actor = userId && req?.user?.role ? { id: userId, role: req.user.role } : undefined;
    const portal = portalFromRequest(req);
    return this.bidService.getProjectsDashboard(actor, portal, portalSourceOf(req));
  }

  @Get('hosts')
  @Roles('leader', 'staff', 'admin')
  @ApiOperation({ summary: '列出可指派的开标主持人（:3005 选择器；候选=项目公司内 bid_host/leader/staff，2026-10-15 口径）' })
  listHosts(@Query('projectId') projectId?: string, @CurrentUser('sub') userId?: string, @Req() req?: any) {
    const actor = userId && req?.user?.role ? { id: userId, role: req.user.role } : undefined;
    return this.bidService.listHosts(projectId, actor);
  }

  @Patch('projects/:id/assigned-host')
  @Roles('leader', 'staff', 'admin')
  @ApiOperation({ summary: '指派/改派开标主持人（OpeningSession 存在前可改）' })
  assignHost(
    @Param('id') id: string,
    @Body() body: AssignHostDto,
    @CurrentUser('sub') actorId: string,
  ) {
    return this.bidService.assignHost(id, body.userId ?? null, actorId);
  }

  @Get('projects/:id/ai-adoption')
  @ApiOperation({ summary: 'P1-E：项目级 AI 建议采纳率（专家 vs AI 评分 delta）' })
  getAiAdoption(@Param('id') id: string) { return this.bidService.getAiAdoption(id); }

  @Post('projects')
  @ApiOperation({ summary: '创建项目' })
  createProject(@Body() dto: CreateBidProjectDto, @CurrentUser('sub') sub?: string, @Req() req?: any) {
    const operator = sub && req?.user?.role ? { sub, role: req.user.role } : undefined;
    return this.bidService.createProject(dto, operator);
  }

  @Get('projects/:id')
  @ApiOperation({ summary: '项目详情（bid portal 仅可访问指派给自己的项目）' })
  getProject(
    @Param('id') id: string,
    @CurrentUser('sub') userId?: string,
    @Req() req?: any,
  ) {
    const actor = userId && req?.user?.role ? { id: userId, role: req.user.role } : undefined;
    const portal = portalFromRequest(req);
    return this.bidService.getProject(id, actor, portal);
  }

  @Get('projects/:id/publicity-status')
  @ApiOperation({ summary: 'A1: 公示状态（公示截止时间 + 是否可发中标通知书）' })
  getPublicityStatus(@Param('id') id: string) { return this.bidService.getPublicityStatus(id); }

  @Post('projects/:id/bond-return')
  @Roles('admin', 'bid_host', 'leader', 'staff')
  @ApiOperation({ summary: 'C4: 登记响应担保退还/不予退还（项目级·兼容保留——新代码请用逐家端点 bond-return-supplier；不予退还必填理由，记监督日志）' })
  markBondReturned(@Param('id') id: string, @Body() dto: { returned: boolean; reason?: string }) {
    return this.bond.markBondReturned(id, dto);
  }

  @Get('projects/:id/bond-returns')
  @Roles('admin', 'bid_host', 'leader', 'staff')
  @ApiOperation({ summary: 'A-105: 保证金逐家退还清单（花名册行 × 唱标 bondStatus × 退还态 × 中标标识）' })
  listBondReturns(@Param('id') id: string) { return this.bond.listBondReturns(id); }

  @Get('projects/:id/expert-verification')
  @Roles('admin', 'bid_host', 'leader', 'staff')
  @ApiOperation({ summary: '2026-09-18 身份核验 §4.5：核验矩阵（签到状态/留档照/遮挡检测结论/IP；host 态含核验人）——:3007 被动展示' })
  getExpertVerification(@Param('id') id: string) { return this.bidService.getExpertVerification(id); }

  @Post('projects/:id/expert-verification/:expertId/confirm-pairing-photo')
  @Roles('admin', 'bid_host', 'leader', 'staff')
  @UseGuards(AssignedHostGuard)
  @ApiOperation({ summary: '严版（2026-09-23；TAB-SYNC-01 随配对制改名）：主持人确认配对留档照豁免——摄像头不可用等现场判定，理由必填+监督留痕（中风险）' })
  confirmPairingPhotoExemption(
    @Param('id') id: string,
    @Param('expertId') expertId: string,
    @CurrentUser('sub') userId: string,
    @Req() req: any,
    @Body() dto: ManualConfirmDto,
  ) {
    return this.bidService.confirmPairingPhotoExemption(
      id, expertId,
      { id: userId, username: req?.user?.username ?? '未知' },
      dto.reason,
    );
  }

  @Post('projects/:id/expert-verification/:expertId/manual-confirm')
  @Roles('admin', 'bid_host', 'leader', 'staff')
  @UseGuards(AssignedHostGuard)
  @ApiOperation({ summary: 'R9（2026-09-20 spec §4.6）：主持人手动确认专家签到（摄像头故障等现场降级）——逐人+监督日志留痕' })
  manualConfirmExpertVerification(
    @Param('id') id: string,
    @Param('expertId') expertId: string,
    @CurrentUser('sub') userId: string,
    @Req() req: any,
    @Body() dto: ManualConfirmDto,
  ) {
    return this.bidService.manualConfirmExpertVerification(
      id, expertId,
      { id: userId, username: req?.user?.username ?? '未知' },
      dto,
    );
  }

  @Post('projects/:id/room-code/rotate')
  @Roles('admin', 'bid_host', 'leader', 'staff')
  @UseGuards(AssignedHostGuard)
  @ApiOperation({ summary: '评标室口令生成/轮换（2026-09-20 spec §4）：仅 EVALUATING——存量项目补开或评标中轮换（轮换即全员失效重验）' })
  rotateRoomCode(@Param('id') id: string, @CurrentUser('sub') userId: string, @Req() req: any) {
    return this.bidService.rotateRoomCode(id, { id: userId, username: req?.user?.username ?? '未知' });
  }

  @Get('projects/:id/room-code')
  @Roles('admin', 'bid_host', 'leader', 'staff')
  @UseGuards(AssignedHostGuard)
  @ApiOperation({ summary: '评标室口令查询（2026-09-20 spec §4）：:3007 主持人矩阵展示（明文仅主持人/管理员可见）' })
  getRoomCode(@Param('id') id: string) {
    return this.bidService.getRoomCode(id);
  }

  @Post('projects/:id/expert-verification/:expertId/release-login-lock')
  @Roles('admin', 'bid_host', 'leader', 'staff')
  @UseGuards(AssignedHostGuard)
  @ApiOperation({ summary: '闸4 阀门（2026-09-20 spec）：解除专家评标期登录锁定（换设备场景）——现场核身后清 webSessionId 放行重登' })
  releaseLoginLock(
    @Param('id') id: string,
    @Param('expertId') expertId: string,
    @CurrentUser('sub') userId: string,
    @Req() req: any,
    @Body() dto: { reason?: string },
  ) {
    return this.bidService.releaseLoginLock(
      id, expertId,
      { id: userId, username: req?.user?.username ?? '未知' },
      dto?.reason ?? '',
    );
  }

  @Post('projects/:id/expert-verification/:expertId/verify')
  @Roles('admin', 'bid_host', 'leader', 'staff')
  @UseGuards(AssignedHostGuard)
  @ApiOperation({ summary: 'P3（2026-09-20 spec §4.2）：主持人核验登记（host 态签到前置；人↔证件↔名单三对照后登记）' })
  verifyExpertIdentity(
    @Param('id') id: string,
    @Param('expertId') expertId: string,
    @CurrentUser('sub') userId: string,
    @Req() req: any,
    @Body() dto: VerifyExpertIdentityDto,
  ) {
    return this.bidService.verifyExpertIdentity(
      id, expertId,
      { id: userId, username: req?.user?.username ?? '未知' },
      dto,
    );
  }

  @Post('projects/:id/expert-verification/:expertId/unverify')
  @Roles('admin', 'bid_host', 'leader', 'staff')
  @UseGuards(AssignedHostGuard)
  @ApiOperation({ summary: 'P3（2026-09-20 spec §4.2）：撤销误登记（原因必填；已签到 409 VERIFY_LOCKED 防证据回退）' })
  unverifyExpertIdentity(
    @Param('id') id: string,
    @Param('expertId') expertId: string,
    @CurrentUser('sub') userId: string,
    @Req() req: any,
    @Body() dto: UnverifyExpertIdentityDto,
  ) {
    return this.bidService.unverifyExpertIdentity(
      id, expertId,
      { id: userId, username: req?.user?.username ?? '未知' },
      dto,
    );
  }

  @Post('projects/:id/expert-verification/:expertId/reject')
  @Roles('admin', 'bid_host', 'leader', 'staff')
  @ApiOperation({ summary: 'R5（2026-09-20 spec §4.4）：核验异常登记（纯留痕高风险事件；leader/staff 可登——监督身份多为此角色，纯留痕低风险）' })
  rejectExpertVerification(
    @Param('id') id: string,
    @Param('expertId') expertId: string,
    @CurrentUser('sub') userId: string,
    @Req() req: any,
    @Body() dto: RejectExpertVerificationDto,
  ) {
    return this.bidService.rejectExpertVerification(
      id, expertId,
      { id: userId, username: req?.user?.username ?? '未知' },
      dto,
    );
  }

  @Post('projects/:id/expert-verification/:expertId/unreject')
  @Roles('admin', 'bid_host', 'leader', 'staff')
  @ApiOperation({ summary: 'R5 闭环修复（2026-09-20）：撤销异常登记——误报可更正，追加更正日志不删原记录' })
  retractExpertVerification(
    @Param('id') id: string,
    @Param('expertId') expertId: string,
    @CurrentUser('sub') userId: string,
    @Req() req: any,
    @Body() dto: RetractExpertVerificationDto,
  ) {
    return this.bidService.retractExpertVerification(
      id, expertId,
      { id: userId, username: req?.user?.username ?? '未知' },
      dto,
    );
  }

  @Post('projects/:id/bond-return-supplier')
  @Roles('admin', 'bid_host', 'leader', 'staff')
  @ApiOperation({ summary: 'A-105: 逐家登记保证金退还/不予退还（同步开标记录 bondStatus，记监督日志；不予退还必填理由）' })
  markSupplierBondReturned(@Param('id') id: string, @Body() dto: SupplierBondReturnDto) {
    return this.bond.markSupplierBondReturned(id, dto);
  }

  @Get('projects/:id/report-notes')
  @Roles('admin', 'bid_host', 'leader', 'staff')
  @UseGuards(AssignedHostGuard)
  @ApiOperation({ summary: 'A-151: 评标报告章节附注读取（未设置回空数组）' })
  getReportNotes(@Param('id') id: string) { return this.bidService.getReportNotes(id); }

  @Put('projects/:id/report-notes')
  @Roles('admin', 'bid_host', 'leader', 'staff')
  @UseGuards(AssignedHostGuard)
  @ApiOperation({ summary: 'A-151: 评标报告章节附注编辑（一~十白名单、空数组=清空，记监督日志；签字包重新生成取最新值）' })
  setReportNotes(@Param('id') id: string, @Body() dto: ReportNotesDto, @CurrentUser('sub') actorId?: string) {
    return this.bidService.setReportNotes(id, dto, actorId);
  }

  @Get('projects/:id/bond-ledger')
  @Roles('admin', 'bid_host', 'leader', 'staff')
  @ApiOperation({ summary: 'A-102: 保证金到账台账列表' })
  listBondLedger(@Param('id') id: string) { return this.bondLedger.list(id); }

  @Put('projects/:id/bond-ledger')
  @Roles('admin', 'bid_host', 'leader', 'staff')
  @ApiOperation({ summary: 'A-102: 登记保证金到账（缴纳人/金额/到账时间/账户/支付形式；一家一条幂等，记监督日志）' })
  upsertBondLedger(@Param('id') id: string, @Body() dto: UpsertBondLedgerDto, @CurrentUser('sub') actorId: string) {
    return this.bondLedger.upsert(id, dto, actorId);
  }

  @Delete('projects/:id/bond-ledger/:ledgerId')
  @Roles('admin', 'bid_host', 'leader', 'staff')
  @ApiOperation({ summary: 'A-102: 删除错登的到账记录（高风险留痕）' })
  removeBondLedger(@Param('id') id: string, @Param('ledgerId') ledgerId: string) { return this.bondLedger.remove(id, ledgerId); }

  @Post('projects/:id/qualification-review')
  @Roles('admin', 'bid_host', 'leader', 'staff')
  @ApiOperation({ summary: 'B3（7.2.3.6）：资格后审复核结果登记（登记制）' })
  registerQualificationReview(@Param('id') id: string, @Body() dto: { result: string }) {
    return this.bidService.registerQualificationReview(id, dto.result);
  }

  @Post('projects/:id/archive-transfer')
  @Roles('admin', 'bid_host', 'leader', 'staff')
  @ApiOperation({ summary: 'D2（4.1.5.2）：档案移交登记（清单快照+签收留痕）' })
  registerArchiveTransfer(
    @Param('id') id: string,
    @Body() dto: { receivedByName: string; note?: string; confirm?: boolean },
    @Req() req: any,
  ) {
    return this.bidService.registerArchiveTransfer(id, dto, { userId: req.user.sub, username: req.user.username });
  }

  @Post('archive-transfers/:transferId/confirm')
  @Roles('admin', 'bid_host', 'leader', 'staff')
  @ApiOperation({ summary: 'D2：移交接收确认（二次确认制）' })
  confirmArchiveTransfer(@Param('transferId') transferId: string, @Req() req: any) {
    return this.bidService.confirmArchiveTransfer(transferId, { userId: req.user.sub, username: req.user.username });
  }

  @Get('projects/:id/regulatory-timeline')
  @Roles('admin', 'bid_host', 'leader', 'staff')
  @ApiOperation({ summary: 'D3（8.2/8.3）：监管数据时间线（监督+审计+操作日志聚合）' })
  supervisionTimeline(@Param('id') id: string) {
    return this.bidService.supervisionTimeline(id);
  }

  @Get('projects/:id/regulatory-export')
  @Roles('admin', 'leader', 'staff')
  @ApiOperation({ summary: 'D3：监管数据包导出（JSON）' })
  async supervisionExport(@Param('id') id: string, @Res({ passthrough: true }) res: any) {
    const data = await this.bidService.supervisionExport(id);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="supervision-${id}.json"`);
    return data;
  }

  @Get('projects/:id/archive-template')
  @Roles('admin', 'bid_host', 'leader', 'staff')
  @ApiOperation({ summary: 'D1: 档案清单对标（GB/T 43711 4.1.5.1 标准 13 类满足度）' })
  getArchiveTemplate(@Param('id') id: string) {
    return this.bidService.getArchiveTemplate(id);
  }

  @Post('projects/:id/archive-manual-item')
  @Roles('admin', 'bid_host', 'leader', 'staff')
  @ApiOperation({ summary: 'D1: 人工登记档案材料（线下预审/争议文件等，幂等）' })
  registerManualArchiveItem(
    @Param('id') id: string,
    @Body() dto: { categoryKey: string; fileAssetId?: string; note?: string },
    @Req() req: any,
  ) {
    return this.bidService.registerManualArchiveItem(id, dto, { userId: req.user.sub, username: req.user.username });
  }

  @Get('projects/:id/award-letter/status')
  @ApiOperation({ summary: 'A3: 中标通知书签收状态' })
  getAwardLetterStatus(@Param('id') id: string) { return this.bidService.getAwardLetterStatus(id); }

  @Post('projects/:id/award-letter/deliver')
  @Roles('admin', 'bid_host', 'leader', 'staff')
  @ApiOperation({ summary: 'A3: 推送中标通知书给中标供应商（带 sunshineResult 即随发阳光采购中标结果）' })
  deliverAwardLetter(
    @Param('id') id: string,
    @Body() dto: {
      winnerName: string; winnerSupplierId?: string; content?: Record<string, unknown>; letterAssetId?: string;
      sunshineResult?: SunshineAwardResultConfigDto;
    },
    @CurrentUser('sub') userId?: string,
  ) { return this.bidService.deliverAwardLetter(id, dto, userId); }

  @Get('projects/:id/sunshine-award-result')
  @ApiOperation({ summary: '阳光采购中标结果（SCM0005）：区块预填数据与最近一次推送结果' })
  getSunshineAwardResult(@Param('id') id: string) { return this.bidService.getSunshineAwardResult(id); }

  @Post('projects/:id/sunshine-award-result/push')
  @ApiOperation({ summary: '阳光采购中标结果（SCM0005）：推送或重新推送（须已发出中标通知书）' })
  pushSunshineAwardResult(
    @Param('id') id: string,
    @Body() dto: SunshineAwardResultConfigDto,
    @CurrentUser('sub') userId?: string,
  ) { return this.bidService.pushSunshineAwardResult(id, dto, userId); }

  @Get('projects/:id/workspace')
  @ApiOperation({ summary: '项目工作台（供应商/标书/专家组聚合，开标准备判断）' })
  getWorkspace(@Param('id') id: string) { return this.bidService.getWorkspace(id); }

  @Patch('projects/:id/price-config')
  @UseGuards(BidProjectConfigOwnerGuard) // 项目配置仅立项创建人可写（归类锁见 bid.controller.config-owner-coverage.spec.ts）
  @Roles('admin', 'bid_host', 'leader', 'staff')
  @ApiOperation({ summary: 'P1: 设置最高限价 + 价格分公式配置 + 评标办法' })
  updatePriceConfig(
    @Param('id') id: string,
    @Body() dto: { ceilingPrice?: number; evaluationMethod?: string; priceFormulaConfig?: Record<string, unknown> | null; scoreTrimEnabled?: boolean },
    @CurrentUser('sub') userId?: string,
  ) { return this.bidService.updatePriceConfig(id, dto, userId); }

  // P2c: 多轮报价管理
  @Get('projects/:id/rounds')
  @ApiOperation({ summary: '查询报价轮次列表' })
  listRounds(@Param('id') id: string) { return this.bidService.listRounds(id); }

  @Post('projects/:id/rounds')
  @Roles('admin', 'bid_host', 'leader', 'staff')
  @UseGuards(AssignedHostGuard) // 裁定2 A 档：报价轮管理纯 :3007 现场动作
  @ApiOperation({ summary: '创建报价轮次' })
  createRound(@Param('id') id: string, @Body() dto: { roundType: string; deadline?: string; supplierIds?: string[] }, @CurrentUser('sub') userId?: string) {
    return this.bidService.createRound(id, dto.roundType, dto.deadline, userId, dto.supplierIds);
  }

  @Post('projects/:id/rounds/:roundId/seal')
  @Roles('admin', 'bid_host', 'leader', 'staff')
  @UseGuards(AssignedHostGuard) // 裁定2 A 档
  @ApiOperation({ summary: '截止报价(密封)' })
  sealRound(@Param('id') id: string, @Param('roundId') roundId: string, @CurrentUser('sub') userId?: string) {
    return this.bidService.sealRound(id, roundId, userId);
  }

  @Post('projects/:id/rounds/:roundId/publish')
  @Roles('admin', 'bid_host', 'leader', 'staff')
  @UseGuards(AssignedHostGuard) // 裁定2 A 档
  @ApiOperation({ summary: '公布报价(开标)' })
  publishRound(@Param('id') id: string, @Param('roundId') roundId: string, @CurrentUser('sub') userId?: string) {
    return this.bidService.publishRound(id, roundId, userId);
  }

  @Post('projects/:id/rounds/:roundId/close')
  @Roles('admin', 'bid_host', 'leader', 'staff')
  @UseGuards(AssignedHostGuard) // 裁定2 A 档
  @ApiOperation({ summary: '结束轮次(进入下一轮或评标)' })
  closeRound(@Param('id') id: string, @Param('roundId') roundId: string, @Body() dto: { proceedToEvaluation?: boolean }, @CurrentUser('sub') userId?: string) {
    return this.bidService.closeRound(id, roundId, dto.proceedToEvaluation ?? false, userId);
  }

  @Get('projects/:id/rounds/:roundId/quotes')
  @ApiOperation({ summary: '查询轮次报价' })
  getRoundQuotes(@Param('id') id: string, @Param('roundId') roundId: string, @Req() req: any) {
    return this.bidService.getRoundQuotes(id, roundId, req.user?.role ?? 'supplier');
  }

  @Patch('projects/:id')
  @UseGuards(BidProjectConfigOwnerGuard) // 项目配置仅立项创建人可写（归类锁见 bid.controller.config-owner-coverage.spec.ts）
  @ApiOperation({ summary: '更新项目' })
  updateProject(@Param('id') id: string, @Body() dto: UpdateBidProjectDto, @CurrentUser('sub') userId?: string) {
    return this.bidService.updateProject(id, dto, userId);
  }

  @Get('projects/:id/suppliers')
  @ApiOperation({ summary: '投标供应商列表' })
  listSuppliers(@Param('id') id: string) { return this.bidService.listSuppliers(id); }

  @Post('projects/:id/suppliers')
  @ApiOperation({ summary: '邀请供应商加入名册（仅发标/投标期，邀请招标用）' })
  @Throttle({ default: { ttl: 60000, limit: 10 } })
  inviteSuppliers(
    @Param('id') id: string,
    @Body() dto: { supplierIds?: string[] },
    @CurrentUser('sub') userId: string,
  ) { return this.bidService.inviteSuppliers(id, dto?.supplierIds ?? [], userId); }

  @Post('projects/:id/open-submission')
  @ApiOperation({ summary: '开放投递 (DOWNLOAD→SUBMIT)' })
  openSubmission(@Param('id') id: string, @CurrentUser('sub') userId: string) { return this.bidService.openSubmission(id, userId); }

  @Post('projects/:id/open')
  @ApiOperation({ summary: '启动开标' })
  startOpening(@Param('id') id: string, @Body() dto?: StartOpeningDto, @CurrentUser('sub') userId?: string) { return this.bidService.startOpening(id, dto, userId); }

  @Post('projects/:id/abort')
  @ApiOperation({ summary: '流标（SUBMIT/OPENING→ABORTED）' })
  abortBidProject(@Param('id') id: string, @CurrentUser('sub') userId?: string, @Body() body?: { reason?: string }) { return this.bidService.abortBidProject(id, userId, body?.reason); }

  @Post('projects/:id/disputes/:disputeId/resolve')
  @Roles('admin', 'bid_host', 'leader', 'staff')
  @UseGuards(AssignedHostGuard) // 裁定2 A 档：异议裁决纯 :3007 现场动作
  @ApiOperation({ summary: 'D2: 采购端裁决专家异议工单' })
  resolveExpertDispute(@Param('id') id: string, @Param('disputeId') disputeId: string, @Body() dto: ResolveExpertDisputeDto, @CurrentUser('sub') userId?: string) {
    return this.bidService.resolveExpertDispute(id, disputeId, dto, userId);
  }

  @Post('projects/:id/invalidate-bid/:supplierId')
  @Roles('admin', 'bid_host', 'leader', 'staff')
  @UseGuards(AssignedHostGuard) // 裁定2 A 档（复审追加）：最重主持动作，无前端调用者=API 应急通道同须指派
  @ApiOperation({ summary: 'B1: 手动标记废标(围标/串标/资质造假)' })
  manualMarkInvalidBid(@Param('id') id: string, @Param('supplierId') supplierId: string, @Body() dto: { reason: string }, @CurrentUser('sub') userId?: string) {
    return this.bidService.manualMarkInvalidBid(id, supplierId, dto.reason, userId);
  }

  @Post('projects/:id/reopen')
  @Roles('admin', 'leader')
  @ApiOperation({ summary: '从流标项目重启（创建新项目，复制基础信息，递增轮次）' })
  reopenBidProject(@Param('id') id: string, @CurrentUser('sub') userId?: string) { return this.bidService.reopenFromAborted(id, userId); }

  @Post('projects/:id/pause')
  @Roles('admin', 'bid_host', 'leader', 'staff')
  @UseGuards(AssignedHostGuard)
  @ApiOperation({ summary: '暂停开标（冻结解密窗口，拒绝解密操作）' })
  pauseOpening(@Param('id') id: string, @CurrentUser('sub') userId?: string, @Body() body?: { reason?: string }) { return this.bidService.pauseOpening(id, userId, body?.reason); }

  @Post('projects/:id/resume')
  @Roles('admin', 'bid_host', 'leader', 'staff')
  @UseGuards(AssignedHostGuard)
  @ApiOperation({ summary: '恢复开标（解冻窗口，补偿暂停时长）' })
  resumeOpening(@Param('id') id: string, @CurrentUser('sub') userId?: string) { return this.bidService.resumeOpening(id, userId); }

  @Post('projects/:id/start-evaluation')
  @UseGuards(AssignedHostGuard) // 裁定2 A 档：启动评标纯 :3007 现场动作（角色集走类级 @Roles）
  @ApiOperation({ summary: '启动评标 (OPENING→EVALUATING)；可选 evaluationHours 自定义评标时长（缺省 72h）' })
  startEvaluation(
    @Param('id') id: string,
    @Body() dto: StartEvaluationDto,
    @CurrentUser('sub') userId: string,
  ) { return this.bidService.startEvaluation(id, userId, dto?.evaluationHours); }

  @Post('projects/:id/complete-opening')
  @UseGuards(AssignedHostGuard) // 裁定2 A 档
  @ApiOperation({ summary: '完成开标·资料移交（生成开标文件包回传 :3005；幂等，不改 stage）' })
  completeOpening(@Param('id') id: string, @CurrentUser('sub') userId?: string) {
    return this.bidService.completeOpening(id, userId);
  }

  /** #114（2026-11-17 用户裁定）：开标文件包 zip 人工通道（镜像 #115 evidence-zip——
   *  json=机器通道/:3005 fetch 消费，人只触达 zip attachment 落盘）。 */
  @Get('projects/:id/opening-handover-zip')
  @Roles('admin', 'bid_host', 'leader', 'staff')
  @ApiOperation({ summary: '下载开标文件包（zip 人工通道：JSON 本体 + 校验指纹.txt）' })
  async downloadOpeningHandoverZip(@Param('id') id: string, @Res() res: any) {
    const { buffer, fileName } = await this.bidService.buildOpeningHandoverZip(id);
    const enc = encodeURIComponent(fileName);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Length', String(buffer.length));
    res.setHeader('Content-Disposition', `attachment; filename="${enc}"; filename*=UTF-8''${enc}`);
    res.send(buffer);
  }

  @Post('projects/:id/rerun-ai-analysis')
  @Roles('admin', 'bid_host', 'leader', 'staff')
  @ApiOperation({ summary: '重新触发 AI 辅助分析（B8/15.5）——清除旧结果并重新入队' })
  rerunAiAnalysis(@Param('id') id: string, @CurrentUser('sub') userId: string) { return this.bidService.rerunAiAnalysis(id, userId); }

  @Post('projects/:id/regenerate-ai-report')
  @Roles('admin', 'bid_host', 'leader', 'staff')
  @ApiOperation({ summary: '重新生成 AI 辅助分析报告（只用已入库的分析结果重拼报告，不调模型、不改分析结果）' })
  regenerateAiReport(@Param('id') id: string, @CurrentUser('sub') userId: string) { return this.bidService.regenerateAiReport(id, userId); }

  @Post('projects/:id/retry-ai-bidders')
  @Roles('admin', 'bid_host', 'leader', 'staff')
  @ApiOperation({ summary: 'AI 单家重试（重置 FAILED/卡住的 bidderResult 并重入队）' })
  retryAiBidders(@Param('id') id: string, @Body() dto: RetryAiBiddersDto, @CurrentUser('sub') userId: string) {
    return this.bidService.retryAiBidders(id, dto.bidderResultIds, userId);
  }

  @Post('projects/:id/suppliers/:supplierId/invalid-bid/revoke')
  @ApiOperation({ summary: '废标复核撤销（reportConfirmed 前可逆）' })
  revokeInvalidBid(
    @Param('id') id: string,
    @Param('supplierId') supplierId: string,
    @Body() body: { scoreItemId: string },
    @CurrentUser('sub') userId: string,
  ) { return this.bidService.revokeInvalidBid(id, supplierId, body.scoreItemId, userId); }

  @Post('projects/:id/suppliers/:supplierId/manual-invalid-bid/revoke')
  @ApiOperation({ summary: 'B1: 撤销手动废标（恢复供应商有效状态，reportConfirmed 前可逆）' })
  revokeManualInvalidBid(
    @Param('id') id: string,
    @Param('supplierId') supplierId: string,
    @CurrentUser('sub') userId: string,
  ) { return this.bidService.revokeManualInvalidBid(id, supplierId, userId); }

  @Post('projects/:id/nudge-suppliers')
  @ApiOperation({ summary: '催促供应商投标（站内信+Email 多通道）' })
  @Throttle({ default: { ttl: 60000, limit: 5 } })
  nudgeSuppliers(
    @Param('id') id: string,
    @Body() dto: { onlyUnsubmitted?: boolean },
    @CurrentUser('sub') userId: string,
  ) { return this.bidService.nudgeSuppliers(id, dto?.onlyUnsubmitted ?? true, userId); }

  // 催促未投递供应商 v2：逐家 AI 文案 + 自选渠道 + 一次性额度（人工/自动共用）
  @Get('projects/:id/supplier-nudge')
  @ApiOperation({ summary: '催促未投递供应商：当前状态/目标数/定时点' })
  getSupplierNudge(@Param('id') id: string) { return this.bidService.getNudgeStatus(id); }

  @Post('projects/:id/supplier-nudge/send')
  @ApiOperation({ summary: '催促未投递供应商：人工立即发送（一次性）' })
  @Throttle({ default: { ttl: 60000, limit: 5 } })
  sendSupplierNudge(
    @Param('id') id: string,
    @Body() dto: { channels: string[]; messages: Record<string, { title: string; body: string }> },
    @CurrentUser('sub') userId: string,
  ) { return this.bidService.sendNudgeNow(id, dto, userId); }

  @Post('projects/:id/supplier-nudge/schedule')
  @ApiOperation({ summary: '催促未投递供应商：定时发送（一次性；UI 默认定时点=开标前 2 小时）' })
  scheduleSupplierNudge(
    @Param('id') id: string,
    @Body() dto: { sendAt: string; channels: string[]; messages: Record<string, { title: string; body: string }> },
    @CurrentUser('sub') userId: string,
  ) { return this.bidService.scheduleNudge(id, dto, userId); }

  @Post('projects/:id/supplier-nudge/cancel')
  @ApiOperation({ summary: '催促未投递供应商：取消定时' })
  cancelSupplierNudge(@Param('id') id: string, @CurrentUser('sub') userId: string) {
    return this.bidService.cancelNudge(id, userId);
  }

  @Post('projects/:id/nudge-experts')
  @ApiOperation({ summary: '催促专家签到/评分（站内信+Email 多通道）' })
  @Throttle({ default: { ttl: 60000, limit: 5 } })
  nudgeExperts(
    @Param('id') id: string,
    @Body() dto: { reason?: 'signin' | 'score' },
    @CurrentUser('sub') userId: string,
  ) { return this.bidService.nudgeExperts(id, dto?.reason ?? 'signin', userId); }

  @Post('projects/:id/notify-schedule-change')
  @Throttle({ default: { ttl: 60000, limit: 5 } }) // 广播类端点节流，防滥用刷信
  @ApiOperation({ summary: '通知开标时间变更（向投标供应商 + 评标专家）' })
  notifyScheduleChange(
    @Param('id') id: string,
    @Body() dto: { openTime: string },
    @CurrentUser('sub') userId?: string,
  ) {
    return this.bidService.notifyScheduleChange(id, dto.openTime, userId);
  }

  @Post('projects/:id/notify-opening-decision')
  @Throttle({ default: { ttl: 60000, limit: 5 } }) // 广播类端点节流（同 notify-schedule-change 口径）
  @ApiOperation({ summary: '开标决策通知：按时/延时开标确认弹窗按配置渠道与文案通知供应商与专家' })
  notifyOpeningDecision(
    @Param('id') id: string,
    @Body() dto: NotifyOpeningDecisionDto,
    @CurrentUser('sub') userId?: string,
  ) {
    return this.bidService.notifyOpeningDecision(id, dto, userId);
  }

  @Post('projects/:id/opening/decrypt-outer')
  @Roles('admin', 'bid_host', 'leader', 'staff')
  @UseGuards(AssignedHostGuard)
  @ApiOperation({ summary: '主持端解外层（dual-v2/v3）：管理方私钥解 K_admin → C_inner 归属链落库；supplierId 缺省=批量' })
  @Throttle({ default: { ttl: 60000, limit: 60 } })
  decryptOuter(@Param('id') id: string, @Body() dto?: DecryptOuterDto, @CurrentUser('sub') userId?: string) {
    return this.decrypt.decryptOuter(id, dto?.supplierId, userId);
  }

  @Post('projects/:id/opening/decrypt-adjudge')
  @Roles('admin', 'bid_host', 'leader', 'staff')
  @UseGuards(AssignedHostGuard)
  @ApiOperation({ summary: '解密失败归因裁决（§5.5）：UNKNOWN 家落 BIDDER/PLATFORM 终局（须填原因，告知权利）；BIDDER→PLATFORM 改判；RESET_PENDING 重置解密机会' })
  @Throttle({ default: { ttl: 60000, limit: 5 } })
  adjudicateDecryptFault(
    @Param('id') id: string,
    @Body() dto: AdjudicateDecryptFaultDto,
    @CurrentUser('sub') userId?: string,
  ) {
    return this.decrypt.adjudicateDecryptFault(id, dto.supplierId, dto.attribution, dto.reason, userId);
  }

  @Get('projects/:id/backup-verify/:supplierId')
  @ApiOperation({ summary: '核验未解密投标文件备份（争议举证：三方哈希比对，只读，仅 admin/bid_host）' })
  @Roles('admin', 'bid_host', 'leader', 'staff')
  @UseGuards(AssignedHostGuard)
  verifyBackup(@Param('id') id: string, @Param('supplierId') supplierId: string, @CurrentUser('sub') userId?: string) {
    return this.bidBackup.verify(id, supplierId, userId);
  }

  @Get('projects/:id/opening-records')
  @ApiOperation({ summary: '开标记录' })
  listOpeningRecords(@Param('id') id: string) { return this.openingRecord.listOpeningRecords(id); }

  /** A-113：配置项目唱标字段（body 二选一 fields 直给 / fromTemplateId 取 opening_record 模板）；
   *  开标开始后 409 锁定（防既有唱标记录历史列漂移）。写径/阶段闸在 BidOpeningRecordService 一处。 */
  @Put('projects/:id/opening-field-config')
  @UseGuards(BidProjectConfigOwnerGuard) // 项目配置仅立项创建人可写（归类锁见 bid.controller.config-owner-coverage.spec.ts）
  @Roles('staff', 'leader', 'admin')
  @ApiOperation({ summary: 'A-113：配置项目唱标字段（fields 或 fromTemplateId；开标开始后锁定）' })
  async setOpeningFieldConfig(
    @Param('id') id: string,
    @Body() dto: UpdateOpeningFieldConfigDto,
    @CurrentUser('sub') userId: string,
    @CurrentUser('role') role?: string,
  ) {
    if (dto.fields && dto.fromTemplateId) {
      throw new BadRequestException({ error: '唱标字段配置与模板不能同时提交', code: 'OPENING_FIELD_CONFIG_BODY_INVALID' });
    }
    if (dto.fields) {
      return this.openingRecord.setOpeningFieldConfig(id, dto.fields, { id: userId, role }, '手工录入');
    }
    if (dto.fromTemplateId) {
      const tpl = await this.workTemplates.getOpeningFieldsFromTemplate(dto.fromTemplateId);
      return this.openingRecord.setOpeningFieldConfig(id, tpl.fields, { id: userId, role }, `模板「${tpl.name}」`);
    }
    throw new BadRequestException({ error: '请提供唱标字段配置或选择要应用的模板', code: 'OPENING_FIELD_CONFIG_BODY_INVALID' });
  }

  @Post('projects/:id/opening-records')
  @UseGuards(AssignedHostGuard) // 裁定2 A 档：唱标录入纯 :3007 现场动作
  @ApiOperation({ summary: '录入唱标信息（建/更新开标记录）' })
  enterOpeningRecord(@Param('id') id: string, @Body() dto: CreateOpeningRecordDto) {
    return this.openingRecord.enterOpeningRecord(id, dto);
  }

  @Get('projects/:id/suppliers/:supplierId/opening-draft')
  @ApiOperation({ summary: '唱标预填草稿（OPENING 阶段聚合报价/工期/质量目标/保证金凭证）' })
  getOpeningRecordDraft(@Param('id') id: string, @Param('supplierId') supplierId: string) {
    return this.openingRecord.getOpeningRecordDraft(id, supplierId);
  }

  @Post('projects/:id/opening-records/:recordId/resolve-dispute')
  @UseGuards(AssignedHostGuard) // 裁定2 A 档
  @ApiOperation({ summary: '处理开标异议' })
  resolveOpeningDispute(
    @Param('id') id: string,
    @Param('recordId') recordId: string,
    @Body() dto: ResolveOpeningDisputeDto,
    @CurrentUser('sub') userId: string,
  ) { return this.openingRecord.resolveOpeningDispute(id, recordId, dto, userId); }

  @Post('projects/:id/suppliers/:supplierId/override-dispute')
  @Roles('admin', 'leader')
  @ApiOperation({ summary: '强制裁决（监督人应急通道，DISPUTED/EXCEPTION→confirmed/exception）' })
  overrideDispute(
    @Param('id') id: string,
    @Param('supplierId') supplierId: string,
    @Body() dto: { reason: string; target?: 'confirmed' | 'exception' },
    @CurrentUser('sub') userId: string,
  ) { return this.openingRecord.overrideDispute(id, supplierId, dto.reason, userId, dto.target); }

  @Post('projects/:id/suppliers/:supplierId/accept-danger')
  @UseGuards(AssignedHostGuard) // 裁定2 A 档
  @ApiOperation({ summary: '主持人确认接受供应商解密失败（不可恢复）' })
  acceptSupplierDanger(
    @Param('id') id: string,
    @Param('supplierId') supplierId: string,
    @Body() dto: { reason: string },
    @CurrentUser('sub') userId: string,
  ) { return this.decrypt.acceptSupplierDanger(id, supplierId, dto.reason, userId); }

  @Get('projects/:id/experts')
  @ApiOperation({ summary: '评标专家列表' })
  listExperts(@Param('id') id: string, @CurrentUser('role') role?: string) {
    return this.bidService.listExperts(id, role);
  }

  @Get('projects/:id/evaluation-results')
  @ApiOperation({ summary: '评标结果汇总' })
  listEvaluationResults(@Param('id') id: string) { return this.evalResults.listEvaluationResults(id); }

  @Get('projects/:id/ai-analysis-progress')
  @ApiOperation({ summary: 'AI 辅助评标进度聚合（:3007 进度卡片轮询；异常判定在后端）' })
  getAiAnalysisProgress(@Param('id') id: string) { return this.bidService.getAiAnalysisProgress(id); }

  @Get('projects/:id/live-official-scores')
  @ApiOperation({ summary: 'F12：官方口径实时排名预览（未生成结果时排名区用；与生成同源聚合，只读无副作用）' })
  getLiveOfficialScores(@Param('id') id: string) { return this.bidService.getLiveOfficialScores(id); }

  @Post('projects/:id/evaluation-results/generate')
  @UseGuards(AssignedHostGuard) // 裁定2 A 档：生成结果纯 :3007 现场动作
  @ApiOperation({ summary: '生成评标结果与候选人（成功后自动生成评标签字包）' })
  async generateEvaluationResults(@Param('id') id: string, @CurrentUser('sub') userId: string) {
    const result = await this.evalResults.generateEvaluationResults(id, userId);
    // 签字包以评标结果为内容，此前须在 :3007 手动再点一次「生成签字包」，
    // API/流程驱动场景极易遗漏 → full 归档被「签字包未生成」挡下而降级 opening。
    // 此处串联自动生成（幂等：同轮重复生成会重建包并重置签字状态），失败不阻断结果返回。
    try {
      const packet = await this.signPacket.generate(id, userId);
      if (packet?.packet?.id) (result as Record<string, unknown>).signPacket = { id: packet.packet.id, sha256: packet.packet.sha256 };
    } catch {
      // 生成失败由调用方按原有 sign-packet/generate 端点重试，不视为结果生成失败
    }
    return result;
  }

  @Get('projects/:id/scores')
  @ApiOperation({ summary: '评分列表' })
  listScores(@Param('id') id: string) { return this.bidService.listScores(id); }

  @Patch('projects/:id/evaluation-results/winner')
  @UseGuards(AssignedHostGuard) // 与生成结果同口径：定标事实属 :3007 现场动作（2026-12-08 多家中标）
  @ApiOperation({ summary: '标记/取消并列中标（定标事实=winner 集合；中标公告已发布/通知书已发出后锁定 409）' })
  setEvaluationWinner(
    @Param('id') id: string,
    @Body() body: { supplierId: string; winner: boolean },
    @CurrentUser('sub') userId: string,
    @CurrentUser('username') username?: string,
  ) {
    return this.evalResults.setEvaluationWinner(id, body.supplierId, body.winner, { userId, username });
  }

  @Get('projects/:id/score-history')
  @ApiOperation({ summary: 'P5: 评分修订历史（防篡改取证）' })
  getScoreHistory(@Param('id') id: string) { return this.bidService.getScoreHistory(id); }

  @Get('projects/:id/score-items')
  @ApiOperation({ summary: '评分标准（评分项）列表' })
  listScoreItems(@Param('id') id: string) { return this.bidService.listScoreItems(id); }

  @Post('projects/:id/score-items')
  @UseGuards(BidProjectConfigOwnerGuard) // 项目配置仅立项创建人可写（归类锁见 bid.controller.config-owner-coverage.spec.ts）
  @ApiOperation({ summary: '新增评分项' })
  createScoreItem(
    @Param('id') id: string,
    @Body() dto: CreateScoreItemDto,
    @CurrentUser('sub') userId: string,
    @CurrentUser('role') role: string,
  ) {
    return this.bidService.createScoreItem(id, dto, { userId, role });
  }

  @Post('projects/:id/score-items/template')
  @UseGuards(BidProjectConfigOwnerGuard) // 项目配置仅立项创建人可写（归类锁见 bid.controller.config-owner-coverage.spec.ts）
  @ApiOperation({ summary: '应用标准评分模板（幂等）' })
  applyScoreItemTemplate(
    @Param('id') id: string,
    @CurrentUser('sub') userId: string,
    @CurrentUser('role') role: string,
  ) {
    return this.bidService.applyScoreItemTemplate(id, { userId, role });
  }

  @Post('projects/:id/score-items/publish')
  @UseGuards(BidProjectConfigOwnerGuard) // 项目配置仅立项创建人可写（归类锁见 bid.controller.config-owner-coverage.spec.ts）
  @ApiOperation({ summary: '发布评分标准(发布后只读)' })
  publishScoreStandard(@Param('id') id: string, @CurrentUser('sub') userId: string, @CurrentUser('role') role: string, @CurrentUser('username') username: string) {
    return this.bidService.publishScoreStandard(id, { userId, role, username });
  }

  /** 导出一致性状态（2026-12-07 用户裁定）：琥珀提示改读服务端指纹——跨浏览器/跨经办人可见。
   *  exportedAt=null 未导出过；matches=null 未导出过或记录不可解析；false=导出后已变更。 */
  @Get('projects/:id/scoring-export-status')
  @ApiOperation({ summary: '评分标准与最近导出采购文件的一致性状态' })
  getScoringExportStatus(@Param('id') id: string) {
    return getScoringExportStatus(this.prisma, id);
  }

  @Patch('projects/:id/score-items/:itemId')
  @UseGuards(BidProjectConfigOwnerGuard) // 项目配置仅立项创建人可写（归类锁见 bid.controller.config-owner-coverage.spec.ts）
  @ApiOperation({ summary: '更新评分项' })
  updateScoreItem(
    @Param('id') id: string,
    @Param('itemId') itemId: string,
    @Body() dto: UpdateScoreItemDto,
    @CurrentUser('sub') userId: string,
    @CurrentUser('role') role: string,
  ) {
    return this.bidService.updateScoreItem(id, itemId, dto, { userId, role });
  }

  @Delete('projects/:id/score-items/:itemId')
  @UseGuards(BidProjectConfigOwnerGuard) // 项目配置仅立项创建人可写（归类锁见 bid.controller.config-owner-coverage.spec.ts）
  @ApiOperation({ summary: '删除评分项' })
  deleteScoreItem(
    @Param('id') id: string,
    @Param('itemId') itemId: string,
    @CurrentUser('sub') userId: string,
    @CurrentUser('role') role: string,
  ) {
    return this.bidService.deleteScoreItem(id, itemId, { userId, role });
  }

  // 评分模板（整套评分标准的保存 / 列表 / 应用 / 删除）

  @Get('score-templates')
  @ApiOperation({ summary: '评分标准模板列表（自己 + 公共；可选按采购方式/项目类型过滤：通用(null)+精确匹配）' })
  listScoreTemplates(
    @CurrentUser('sub') userId?: string,
    @Query('procurementMethod') procurementMethod?: string,
    @Query('projectCategory') projectCategory?: string,
  ) {
    return this.bidService.listScoreTemplates(userId, procurementMethod, projectCategory);
  }

  @Post('score-templates')
  @ApiOperation({ summary: '保存当前项目评分标准为模板（含得分点）' })
  saveScoreTemplate(
    @Body() dto: { projectId: string; name: string },
    @CurrentUser('sub') userId?: string,
    @CurrentUser('username') username?: string,
  ) {
    return this.bidService.saveScoreTemplate(dto.projectId, dto.name, userId, username);
  }

  @Delete('score-templates/:templateId')
  @ApiOperation({ summary: '删除评分模板（私有仅创建者，公共仅管理员）' })
  deleteScoreTemplate(@Param('templateId') templateId: string, @CurrentUser('sub') userId?: string, @CurrentUser('role') role?: string) {
    return this.bidService.deleteScoreTemplate(templateId, userId, role);
  }

  @Post('projects/:id/apply-score-template/:templateId')
  @UseGuards(BidProjectConfigOwnerGuard) // 项目配置仅立项创建人可写（归类锁见 bid.controller.config-owner-coverage.spec.ts）
  @ApiOperation({ summary: '应用评分模板到项目（幂等：同名分项跳过）' })
  applyScoreTemplate(
    @Param('id') id: string,
    @Param('templateId') templateId: string,
    @CurrentUser('sub') userId: string,
    @CurrentUser('role') role: string,
  ) {
    return this.bidService.applyScoreTemplateById(id, templateId, { userId, role });
  }

  // 得分点（checklist 子项）CRUD
  @Get('projects/:id/score-items/:itemId/points')
  @ApiOperation({ summary: '列出某评分项的得分点' })
  listScorePoints(@Param('id') id: string, @Param('itemId') itemId: string) {
    return this.bidService.listScorePoints(id, itemId);
  }

  @Post('projects/:id/score-items/:itemId/points')
  @UseGuards(BidProjectConfigOwnerGuard) // 项目配置仅立项创建人可写（归类锁见 bid.controller.config-owner-coverage.spec.ts）
  @ApiOperation({ summary: '新增得分点' })
  createScorePoint(
    @Param('id') id: string,
    @Param('itemId') itemId: string,
    @Body() dto: CreateScorePointDto,
  ) {
    return this.bidService.createScorePoint(id, itemId, dto);
  }

  @Patch('projects/:id/score-items/:itemId/points/:pointId')
  @UseGuards(BidProjectConfigOwnerGuard) // 项目配置仅立项创建人可写（归类锁见 bid.controller.config-owner-coverage.spec.ts）
  @ApiOperation({ summary: '更新得分点' })
  updateScorePoint(
    @Param('id') id: string,
    @Param('itemId') itemId: string,
    @Param('pointId') pointId: string,
    @Body() dto: UpdateScorePointDto,
  ) {
    return this.bidService.updateScorePoint(id, itemId, pointId, dto);
  }

  @Delete('projects/:id/score-items/:itemId/points/:pointId')
  @UseGuards(BidProjectConfigOwnerGuard) // 项目配置仅立项创建人可写（归类锁见 bid.controller.config-owner-coverage.spec.ts）
  @ApiOperation({ summary: '删除得分点' })
  deleteScorePoint(
    @Param('id') id: string,
    @Param('itemId') itemId: string,
    @Param('pointId') pointId: string,
  ) {
    return this.bidService.deleteScorePoint(id, itemId, pointId);
  }

  @Throttle({ default: { ttl: 60000, limit: 3 } })
  @Post('projects/:id/score-items/:itemId/points/extract')
  @ApiOperation({ summary: 'AI 生成得分点建议（编写内容为主，有采购文件则读文件综合；同步不落库）' })
  extractScorePoints(
    @Param('id') id: string,
    @Param('itemId') itemId: string,
    @Body() dto: ExtractScorePointsDto,
  ) {
    return this.scorePointExtractor.extractScorePoints(
      id,
      itemId,
      dto?.sourceAttachmentId,
      dto ? { projectName: dto.projectName, procurementDemand: dto.procurementDemand } : undefined,
    );
  }

  @Throttle({ default: { ttl: 60000, limit: 3 } })
  @Post('projects/:id/score-items/points/extract-all')
  @ApiOperation({ summary: '一键 AI 提取全部评分项的得分点建议（同步，不落库；sourceAttachmentId 可指定提取源）' })
  extractAllScorePoints(@Param('id') id: string, @Body() dto: ExtractScorePointsDto) {
    return this.scorePointExtractor.extractAllScorePoints(id, dto?.sourceAttachmentId);
  }

  @Post('projects/:id/score-items/:itemId/points/batch')
  @UseGuards(BidProjectConfigOwnerGuard) // 项目配置仅立项创建人可写（归类锁见 bid.controller.config-owner-coverage.spec.ts）
  @ApiOperation({ summary: '批量导入得分点（管理员审核 AI 建议后）' })
  batchCreateScorePoints(
    @Param('id') id: string,
    @Param('itemId') itemId: string,
    @Body() dto: BatchCreateScorePointsDto,
  ) {
    return this.bidService.batchCreateScorePoints(id, itemId, dto);
  }

  @Patch('projects/:id/score-items/:itemId/points/:pointId/linked-requirements')
  @UseGuards(BidProjectConfigOwnerGuard) // 项目配置仅立项创建人可写（归类锁见 bid.controller.config-owner-coverage.spec.ts）
  @ApiOperation({ summary: 'Phase 1：得分点↔招标条款映射（独立于发布锁；前置：clauseDeriveEnabled 已开启）' })
  @Roles('leader', 'staff', 'admin')
  updateLinkedRequirements(
    @Param('id') id: string,
    @Param('itemId') itemId: string,
    @Param('pointId') pointId: string,
    @Body() dto: UpdateLinkedRequirementsDto,
  ) {
    return this.bidService.updateLinkedRequirements(id, itemId, pointId, dto.linkedRequirementIds);
  }

  @Get('projects/:id/tender-requirements')
  @ApiOperation({ summary: 'Phase 1：列出本项目招标条款（来源 AI 招标分析，与条款响应核对同源）' })
  listTenderRequirements(@Param('id') id: string) {
    return this.bidService.getTenderRequirements(id);
  }

  @Get('projects/:id/clarifications')
  @ApiOperation({ summary: '澄清记录' })
  listClarifications(@Param('id') id: string) { return this.bidService.listClarifications(id); }

  @Patch('projects/:id/clarifications/:cid/reply')
  @UseGuards(AssignedHostGuard) // 裁定2 A 档
  @ApiOperation({ summary: '回复澄清（type=question 答疑原样；type=clarification 仅离线答复登记）' })
  replyClarification(@Param('id') id: string, @Param('cid') cid: string, @Body() dto: ReplyClarificationDto, @Request() req: any) {
    return this.bidService.replyClarification(id, cid, req.user?.name ?? req.user?.username ?? '主持人', dto);
  }

  @Post('projects/:id/clarifications/:cid/verify-reply')
  @UseGuards(AssignedHostGuard) // 裁定2 A 档（复审追加）：仅 :3007 clarifications-block 调用
  @ApiOperation({ summary: 'A-143：核验供应商在线答复签名（重算 canonical + SM2 验签）' })
  verifyClarificationReply(@Param('id') id: string, @Param('cid') cid: string) {
    return this.bidService.verifyClarificationReply(id, cid);
  }

  @Post('projects/:id/clarifications')
  @UseGuards(AssignedHostGuard) // 裁定2 A 档：澄清发起纯 :3007 现场动作
  @ApiOperation({ summary: '发起澄清' })
  createClarification(@Param('id') id: string, @Body() dto: CreateClarificationDto, @CurrentUser('sub') userId?: string) { return this.bidService.createClarification(id, dto, userId); }

  // 澄清问题手动发起；回复内容可调用下方接口生成摘要。

  @Post('projects/:id/clarifications/:cid/summarize')
  @UseGuards(AssignedHostGuard) // 裁定2 A 档（复审追加）：仅 :3007 调用
  @ApiOperation({ summary: 'P1-F：AI 提炼回复要点 → aiSummary' })
  summarizeClarification(@Param('id') id: string, @Param('cid') cid: string) {
    return this.bidService.summarizeClarification(id, cid);
  }

  @Get('projects/:id/archives')
  @ApiOperation({ summary: '归档资料' })
  listArchives(@Param('id') id: string) { return this.bidService.listArchives(id); }

  @Get('projects/:id/archives/verify')
  @ApiOperation({ summary: '独立验证归档哈希链完整性' })
  verifyArchiveIntegrity(@Param('id') id: string) { return this.bidService.verifyArchiveIntegrity(id); }

  @Get('projects/:id/evaluation-handover')
  @ApiOperation({ summary: '获取评标完整性快照信息（指纹 + 下载链接）' })
  getEvaluationHandover(@Param('id') id: string) { return this.bidService.getEvaluationHandover(id); }

  @Post('projects/:id/archive-all')
  @ApiOperation({ summary: '一键归档（scope=opening 仅归档开标文件，不要求评标结果；full 完整归档）' })
  archiveAll(@Param('id') id: string, @Body() dto: ArchiveAllDto, @CurrentUser('sub') userId: string) {
    return this.bidService.archiveAll(id, userId, dto.scope ?? 'full');
  }

  // GET projects/:id/winner-notice（查询归档自动生成的预成交公示草稿）已删
  // （2026-11-20 用户裁定：归档不再生成 PRE_WIN 草稿，端点零前端消费方）

  // 2026-10-23 评审发现 2：escalated 通知会把该端点放大为跨公司触达向量——
  // 与 pause/decrypt 等现场执行端点同口径挂指派闸（admin 或被指派主持人本人；
  // :3007 读侧 L6 隔离本就只允许此二者进入监督视图，UI 零感知）
  @UseGuards(AssignedHostGuard)
  @Post('projects/:id/supervision-annotations')
  @ApiOperation({ summary: '创建或更新监督标注' })
  upsertSupervisionAnnotation(@Param('id') id: string, @Body() dto: UpsertSupervisionAnnotationDto) {
    return this.bidService.upsertSupervisionAnnotation(id, dto);
  }

  @Delete('projects/:id/supervision-annotations/:supplierId')
  @ApiOperation({ summary: '清除监督标注' })
  deleteSupervisionAnnotation(@Param('id') id: string, @Param('supplierId') supplierId: string) {
    return this.bidService.deleteSupervisionAnnotation(id, supplierId);
  }

  @Get('projects/:id/supervision-annotations')
  @ApiOperation({ summary: '查看项目监督标注列表' })
  listSupervisionAnnotations(@Param('id') id: string) {
    return this.bidService.listSupervisionAnnotations(id);
  }


  @Get('projects/:id/opening-session/time')
  @ApiOperation({ summary: '获取服务器当前时间及解密窗口剩余秒数' })
  async getSessionTime(@Param('id') id: string) {
    const session = await this.bidService.getOpeningSession(id);
    if (!session) throw new BadRequestException({ error: '开标会话不存在', code: 'NOT_FOUND' });
    const now = Date.now();
    const remaining = Math.max(0, Math.floor((new Date(session.decryptWindowEnd).getTime() - now) / 1000));
    return { serverTime: now, remainingSeconds: remaining, decryptWindowStart: session.decryptWindowStart, decryptWindowEnd: session.decryptWindowEnd };
  }

  @Get('projects/:id/archive-package/export')
  @ApiOperation({ summary: '导出归档包（JSON/CSV，可选 scope=summary|full，含哈希链）' })
  async exportArchivePackage(
    @Param('id') id: string,
    @Query('format') format?: string,
    @Query('scope') scope?: string,
    // passthrough：JSON 分支依赖 Nest 自动发送返回值；非 passthrough 的 @Res
    // 会使返回值被丢弃、请求永久挂起（预存 bug，验收 Phase 2 时发现）
    @Res({ passthrough: true }) res?: any,
  ) {
    const data = await this.bidService.exportArchivePackage(id, (format === 'csv' ? 'csv' : 'json'), (scope === 'summary' ? 'summary' : 'full'));
    if (format === 'csv') {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="archive-${id.slice(-12)}.csv"`);
      // F4：passthrough 模式下必须 return undefined——返回 res.send() 的返回值（Response 对象）
      // 会使 Nest 二次 apply → res.json(res) → 循环引用 TypeError（每次导出打全栈日志）。
      // 返回 undefined 时 Nest 的兜底是无参 res.send()，Express 5 中为无害 no-op。
      res.send(data);
      return;
    }
    return data;
  }

  @Post('projects/:id/swap-expert')
  @ApiOperation({ summary: '正选↔候补互换（开标确认页操作→替换）' })
  async swapExpert(@Param('id') id: string, @Body() body: { fromExpertId: string; toExpertId: string }) {
    return this.bidService.swapExpertRole(id, body.fromExpertId, body.toExpertId);
  }

  @Post('projects/:id/extend-evaluation')
  @Roles('admin', 'bid_host', 'leader', 'staff')
  @UseGuards(AssignedHostGuard) // 裁定2 A 档（复审追加）：唯一调用面=:3007 evaluation-view（仅被指派者/admin 可达，含被指派的 staff）；未来 :3005 审批面出现须重审分档（覆盖锁会拦）
  @ApiOperation({ summary: '审批延期评标（延长 evaluationDeadline）' })
  extendEvaluation(
    @Param('id') id: string,
    @Body() dto: ExtendEvaluationDto,
    @CurrentUser('sub') userId: string,
  ) {
    return this.bidService.extendEvaluationDeadline(id, dto.extendHours, dto.reason, userId);
  }

  @Post('projects/:id/reopen-expert-scoring')
  @Roles('admin', 'bid_host', 'leader', 'staff')
  @UseGuards(AssignedHostGuard)
  @ApiOperation({ summary: '重开专家评审确认（受控数据更正：解锁报告确认允许改分；书面理由+监督/审计留痕，评分历史保留）' })
  reopenExpertScoring(
    @Param('id') id: string,
    @Body() dto: ReopenExpertScoringDto,
    @CurrentUser('sub') userId: string,
  ) {
    return this.bidService.reopenExpertScoring(id, dto.reason, dto.expertId, userId);
  }
}
