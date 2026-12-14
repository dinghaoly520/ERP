import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Query,
  Body,
  Param,
  Req,
  Res,
  UseInterceptors,
  UploadedFile,
  BadRequestException,
  ConflictException,
  Logger,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Request, Response } from 'express';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import { renderErrorPage, wantsHtmlPage } from '@water-erp/config';
import { CurrentUser } from '../auth/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { ExpertService } from './expert.service';
import { ExpertAdminService } from './expert-admin.service';
import { ExpertMemoService } from './expert-memo.service';
import { TenderClarificationService } from '../tender-clarification/tender-clarification.service';
import { BatchScoreDto } from './dto/batch-score.dto';
import { UpdateExpertProfileDto } from './dto/update-profile.dto';
import { ConfirmContactDto } from './dto/confirm-contact.dto';
import { CreateExpertClarificationDto } from './dto/create-expert-clarification.dto';
import { UpsertRequirementReviewDto } from './dto/upsert-requirement-review.dto';
import { ConfirmReportDto } from './dto/confirm-report.dto';
import { PairingPhotoDto } from './dto/expert-pairing.dto';
import { ConfirmAvoidanceDto } from './dto/confirm-avoidance.dto';
import { SignInDto } from './dto/sign-in.dto';
import { BindExpertCertDto } from './dto/expert-cert.dto';
import { ExpertEsignDto } from './dto/expert-esign.dto';
import { UpdateAgreementsDto } from './dto/update-agreements.dto';
import { CreateMemoDto } from './dto/create-memo.dto';
import { UpdateMemoDto } from './dto/update-memo.dto';
import { PrismaService } from '../prisma/prisma.service';
import { BidGateway } from '../bid/bid.gateway';
import { Public } from '../common/decorators/public.decorator';
import { Throttle } from '@nestjs/throttler';
import { rsvpTtlLabel } from './expert-extraction-ai.service';

/**
 * N6：RSVP 过期文案与实际 TTL 同源（EXPERT_RSVP_TTL_HOURS，默认 0.25 小时=15 分钟）。
 * rsvpTtlLabel 定义在 expert-extraction-ai.service（无环依赖方向），此处复用之。
 */
@ApiTags('专家评审')
@Controller('expert')
@Roles('bid_expert')
export class ExpertController {
  private readonly logger = new Logger(ExpertController.name);

  constructor(
    private expertService: ExpertService,
    private expertAdminService: ExpertAdminService,
    private memoService: ExpertMemoService,
    private clarifications: TenderClarificationService,
    private prisma: PrismaService,
    private bidGateway: BidGateway,
  ) {}

  /* ── 个人资料 ── */
  /* ══ 平板配对码（TAB-SYNC-01；2026-09-22 迁移制演进为配对制）：票据免闸4解锁 + 密码重证 + 留档照证据 ══ */

  @Post('projects/:projectId/pairing-ticket')
  @Roles('bid_expert')
  @ApiOperation({ summary: '平板配对码签发（桌面端）：核验全齐+口令已验+有活动会话；90s 单次（Redis 原子）' })
  issuePairingTicket(@Param('projectId') projectId: string, @CurrentUser('sub') userId: string) {
    return this.expertService.issuePairingTicket(userId, projectId);
  }

  @Get('pairing-ticket/:ticketId/status')
  @Public()
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @ApiOperation({ summary: '配对码状态轮询（桌面 QR 弹窗 pending→paired；ticketId 随机短时效，仅暴露 pending/paired/expired）' })
  pairingTicketStatus(@Param('ticketId') ticketId: string) {
    return this.expertService.pairingTicketStatus(ticketId);
  }

  @Get('projects/:projectId/pairing-photo-status')
  @Roles('bid_expert')
  @ApiOperation({ summary: '配对留档照状态（严版 2026-09-23）：pair 页轮询主持人豁免解锁' })
  pairingPhotoStatus(@Param('projectId') projectId: string, @CurrentUser('sub') userId: string) {
    return this.expertService.pairingPhotoStatus(userId, projectId);
  }

  @Post('projects/:projectId/pairing-photo')
  @Roles('bid_expert')
  @ApiOperation({ summary: '配对后留档照登记（检测级证据；skipped 跳过如实留痕）' })
  recordPairingPhoto(
    @Param('projectId') projectId: string,
    @CurrentUser('sub') userId: string,
    @Body() dto: PairingPhotoDto,
  ) {
    return this.expertService.recordPairingPhoto(userId, projectId, dto);
  }

  /* ══ 平板配对管理（TAB-SYNC-01）：桌面全量会话专用——GET 查活动配对（已配对徽章数据源）、
   *  DELETE 解除配对（平板下一请求 401 PAIRING_REVOKED）。均不入 PAIRING_ALLOWED 白名单：
   *  PairingScopeGuard 对 scoped 请求默认拒绝（GET pairing 虽被只读全集 /^\/expert\/projects/
   *  覆盖，但 DELETE 无白名单条目恒拒——配对生命周期归桌面端裁决）。══ */

  @Get('projects/:projectId/pairing')
  @Roles('bid_expert')
  @ApiOperation({ summary: '当前活动配对（桌面全量会话专用）：{ device, pairedAt } | { device: null, pairedAt: null }' })
  getPairing(@Param('projectId') projectId: string, @CurrentUser('sub') userId: string) {
    return this.expertService.getPairing(userId, projectId);
  }

  @Delete('projects/:projectId/pairing')
  @Roles('bid_expert')
  @ApiOperation({ summary: '桌面端主动解除配对（幂等）：吊销活动配对 + 监督日志；桌面会话不受影响' })
  unpair(@Param('projectId') projectId: string, @CurrentUser('sub') userId: string) {
    return this.expertService.unpair(userId, projectId);
  }

  @Get('profile')
  @ApiOperation({ summary: '专家个人资料' })
  getProfile(@CurrentUser('sub') userId: string) {
    return this.expertService.getProfile(userId);
  }

  @Patch('profile')
  @ApiOperation({ summary: '更新专家个人资料' })
  updateProfile(@CurrentUser('sub') userId: string, @Body() dto: UpdateExpertProfileDto) {
    return this.expertService.updateProfile(userId, dto);
  }

  @Get('profile/contact-check')
  @ApiOperation({ summary: '联系方式核验状态' })
  getContactCheck(@CurrentUser('sub') userId: string) {
    return this.expertService.getContactCheck(userId);
  }

  @Post('profile/confirm-contact')
  @ApiOperation({ summary: '确认联系方式' })
  confirmContact(@CurrentUser('sub') userId: string, @Body() dto: ConfirmContactDto) {
    return this.expertService.confirmContact(userId, dto);
  }

  /* 统计概览 */
  @Get('statistics')
  @ApiOperation({ summary: '专家统计概览' })
  getStatistics(@CurrentUser('sub') userId: string) {
    return this.expertService.getStatistics(userId);
  }

  /* 项目列表 */
  @Get('projects')
  @ApiOperation({ summary: '专家项目列表' })
  listProjects(@CurrentUser('sub') userId: string, @Req() req?: any) {
    // TAB-SYNC-01：scoped（平板配对）会话的项目宇宙收口——service 过滤为仅配对项目
    return this.expertService.listProjects(userId, req?.pairingScope);
  }

  /* 评审邀请确认（通知链接落地页用，专家操作本人邀请） */
  @Get('projects/:projectId/invitation')
  @ApiOperation({ summary: '我的评审邀请' })
  getMyInvitation(@CurrentUser('sub') userId: string, @Param('projectId') projectId: string) {
    return this.expertService.getMyInvitation(userId, projectId);
  }

  @Post('projects/:projectId/invitation/confirm')
  @ApiOperation({ summary: '确认评审邀请' })
  confirmMyInvitation(@CurrentUser('sub') userId: string, @Param('projectId') projectId: string) {
    return this.expertAdminService.selfConfirmInvitation(projectId, userId);
  }

  @Post('projects/:projectId/invitation/decline')
  @ApiOperation({ summary: '婉拒评审邀请' })
  declineMyInvitation(@CurrentUser('sub') userId: string, @Param('projectId') projectId: string) {
    return this.expertAdminService.declineInvitation(projectId, userId);
  }

  /* 免登录 RSVP（token 链接，TTL=EXPERT_RSVP_TTL_HOURS，默认 0.25 小时=15 分钟） */
  @Public()
  @Get('rsvp/verify')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiOperation({ summary: '校验专家邀请链接（公开，返回项目信息+状态）' })
  async rsvpVerify(@Query('t') t?: string) {
    if (!t) throw new BadRequestException({ error: '缺少邀请凭证', code: 'MISSING_TOKEN' });
    const be = await this.prisma.bidExpert.findUnique({
      where: { rsvpToken: t },
      include: { project: { select: { procurementMethod: true, openTime: true, stage: true, companyId: true, company: { select: { name: true } } } } },
    });
    if (!be) throw new BadRequestException({ error: '邀请链接无效', code: 'RSVP_NOT_FOUND' });
    const expired = be.rsvpExpiresAt ? new Date(be.rsvpExpiresAt).getTime() < Date.now() : false;
    // 超时且未回复 → 自动弃权；正选席位空缺时自动递补候补（与 respond 路径同款正选守卫；失败静默不影响 verify 返回）
    if (expired && be.invitationStatus === 'pending') {
      // I2（2026-09-24 全链审计）：终态项目连 declined 写也拒（邀请状态机随项目终结）
      if (be.project.stage === 'ARCHIVED' || be.project.stage === 'ABORTED') {
        throw new ConflictException({ error: '项目已结束，无法操作邀请', code: 'PROJECT_CLOSED' });
      }
      // 守卫式更新防并发双写 + SYSTEM 作答方 + 轨迹（2026-10-21 留痕适配）
      const guard = await this.prisma.bidExpert.updateMany({
        where: { id: be.id, invitationStatus: 'pending' },
        data: { invitationStatus: 'declined', rsvpRespondedAt: new Date(), invitationActorType: 'SYSTEM' },
      });
      if (guard.count > 0) {
        await this.prisma.expertInvitationLog.create({
          data: {
            bidExpertId: be.id, projectId: be.projectId, userId: be.userId,
            action: 'AUTO_DECLINED', actorType: 'SYSTEM', fromStatus: 'pending', toStatus: 'declined',
            reason: `邀请链接超时（${rsvpTtlLabel()}），系统自动视为弃权`,
          },
        }).catch(() => { /* 轨迹失败不阻断 verify */ });
        // 连拒预警（2026-10-21）：超时弃权入账后计算连拒段
        await this.expertAdminService.maybeAlertExpertDeclineStreak(be.userId, be.expertName);
      }
      be.invitationStatus = 'declined';
      // F6（2026-12-03 用户裁定）：超时弃权不再自动递补——空缺留给补选/手动替换
    }
    // I7-1 后半（2026-12-11 评审补齐，报告建议原句「过期只回状态」）：链接已过期时不再吐
    // 专家姓名与项目四项——过期链接的持有人无需（也不应）再看到评标专家与项目的对应关系；
    // 只回状态位、过期时刻、回执号与作答方口径（过期提示页与已答快照够用）。
    if (expired) {
      return {
        status: be.invitationStatus,
        expired,
        expiresAt: be.rsvpExpiresAt,
        rsvpNo: be.id.slice(-8).toUpperCase(),
        respondedAt: be.rsvpRespondedAt,
        invitationActorType: (be.invitationActorType as string | null) ?? (be.rsvpRespondedAt ? 'EXPERT' : null),
        expertRespondedAt: be.expertRespondedAt ?? null,
        expertStatus: be.expertStatus ?? null,
      };
    }
    return {
      expertName: be.expertName,
      expertRole: be.expertRole,
      procurementMethod: be.project.procurementMethod,
      openTime: be.project.openTime,
      status: be.invitationStatus,
      expired,
      expiresAt: be.rsvpExpiresAt,
      // 2026-10-27 用户裁定：回执页信息卡四项=所属公司/开标时间/开标地点/采购方式
      // （删项目名称/编号/专家角色/专业/概况）；开标地点=该公司信息管理维护的开标地点（默认条目优先）。
      // I7-1（2026-12-11 用户裁定「按建议执行」）：四项裁定当时只改了页面，接口照吐——
      // 现按回执页消费面收窄，删 projectName/projectCode/major/isLead/projectScope
      // （连带不再查 PMI 编号、不再拼采购范围摘要）。
      companyName: be.project.company?.name ?? null,
      openLocation: be.project.companyId
        ? ((await this.prisma.companyPlace.findFirst({
            where: { companyId: be.project.companyId },
            orderBy: { isDefault: 'desc' },
            select: { address: true },
          }))?.address ?? null)
        : null,
      rsvpNo: be.id.slice(-8).toUpperCase(),
      respondedAt: be.rsvpRespondedAt,
      // 作答方口径（深检补齐 2026-10-21）：与供应商回执对齐——代回应/代变更的行不展示
      // 回执号；专家自答快照（时刻+原选择）供链接页双时刻展示
      invitationActorType: (be.invitationActorType as string | null) ?? (be.rsvpRespondedAt ? 'EXPERT' : null),
      expertRespondedAt: be.expertRespondedAt ?? null,
      expertStatus: be.expertStatus ?? null,
    };
  }

  @Public()
  @Post('rsvp/respond')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: '专家确认/婉拒邀请（公开，token 验证）' })
  async rsvpRespond(@Query('t') t: string, @Body() body: { status: 'confirmed' | 'declined' }) {
    if (!t) throw new BadRequestException({ error: '缺少邀请凭证', code: 'MISSING_TOKEN' });
    if (!body?.status) throw new BadRequestException({ error: '请选择操作', code: 'MISSING_STATUS' });
    const be = await this.prisma.bidExpert.findUnique({ where: { rsvpToken: t } });
    if (!be) throw new BadRequestException({ error: '邀请链接无效', code: 'RSVP_NOT_FOUND' });
    if (be.rsvpExpiresAt && new Date(be.rsvpExpiresAt).getTime() < Date.now()) {
      throw new BadRequestException({ error: `邀请链接已过期（${rsvpTtlLabel()}），请联系采购方`, code: 'RSVP_EXPIRED' });
    }
    if (be.invitationStatus !== 'pending') {
      throw new BadRequestException({ error: '您已回复过此邀请', code: 'ALREADY_RESPONDED' });
    }
    // I2（2026-09-24 全链审计）：终态项目婉拒 → declined 写也拒绝（邀请状态机随项目终结）
    if (body.status === 'declined') {
      const project = await this.prisma.bidProject.findUnique({ where: { id: be.projectId }, select: { stage: true } });
      if (project && (project.stage === 'ARCHIVED' || project.stage === 'ABORTED')) {
        throw new ConflictException({ error: '项目已结束，无法操作邀请', code: 'PROJECT_CLOSED' });
      }
    }
    // 自答落库（守卫式原子锁 + EXPERT 作答方 + 自答快照）+ 轨迹（2026-10-21 留痕适配）
    const guard = await this.prisma.bidExpert.updateMany({
      where: { id: be.id, invitationStatus: 'pending' },
      data: {
        invitationStatus: body.status, rsvpRespondedAt: new Date(),
        invitationActorType: 'EXPERT', invitationActorName: be.expertName,
        expertRespondedAt: new Date(), expertStatus: body.status,
      },
    });
    if (guard.count === 0) {
      throw new BadRequestException({ error: '您已回复过此邀请', code: 'ALREADY_RESPONDED' });
    }
    await this.prisma.expertInvitationLog.create({
      data: {
        bidExpertId: be.id, projectId: be.projectId, userId: be.userId,
        action: 'RESPONDED', actorType: 'EXPERT', actorName: be.expertName,
        fromStatus: 'pending', toStatus: body.status,
      },
    }).catch(() => { /* 轨迹失败不阻断回执 */ });
    // 连拒预警（2026-10-21）：链接自答婉拒入账后计算连拒段
    if (body.status === 'declined') {
      await this.expertAdminService.maybeAlertExpertDeclineStreak(be.userId, be.expertName);
    }
    // F6（2026-12-03 用户裁定）：自答婉拒不自动递补——空缺留给补选/手动替换（promoted 键恒不再返回）
    const rsvpNo = be.id.slice(-8).toUpperCase();
    const respondedAt = new Date().toISOString();
    return { success: true, status: body.status, rsvpNo, respondedAt };
  }

  @Get('projects/:projectId')
  @ApiOperation({ summary: '评标项目详情' })
  getProject(@CurrentUser('sub') userId: string, @Param('projectId') projectId: string, @Req() req: any) {
    // TAB-SYNC-02 ③：pairingScope 透传（scoped 平板核验死端引导数据面；照 listProjects 口径）
    return this.expertService.getProject(userId, projectId, req?.pairingScope);
  }

  /* 身份核验 */
  @Post('projects/:projectId/sign-in')
  @ApiOperation({ summary: '专家签到（身份核验）' })
  signIn(
    @CurrentUser('sub') userId: string,
    @Param('projectId') projectId: string,
    @Body() body?: SignInDto,
    @Req() req?: any,
  ) {
    return this.expertService.signIn(userId, projectId, {
      ip: req?.ip ?? req?.socket?.remoteAddress,
      userAgent: req?.headers?.['user-agent'] ?? null,
    }, body?.photoAssetId, body?.occlusion);
  }

  @Post('projects/:projectId/room-code/verify')
  @ApiOperation({ summary: '评标室口令校验（2026-09-20 spec §4）：通过记 roomVerifiedAt；连错 3 次锁 10 分钟+高风险告警' })
  verifyRoomCode(
    @CurrentUser('sub') userId: string,
    @Param('projectId') projectId: string,
    @Body() body: { code?: string },
  ) {
    return this.expertService.verifyRoomCode(userId, projectId, body?.code ?? '');
  }

  @Post('projects/:projectId/avoidance')
  @ApiOperation({ summary: '回避申报确认' })
  confirmAvoidance(@CurrentUser('sub') userId: string, @Param('projectId') projectId: string, @Body() body?: ConfirmAvoidanceDto) {
    return this.expertService.confirmAvoidance(userId, projectId, body?.conflictedSupplierIds);
  }

  @Post('projects/:projectId/ai-consent')
  @ApiOperation({ summary: 'AI 辅助评标知情同意确认' })
  confirmAiConsent(@CurrentUser('sub') userId: string, @Param('projectId') projectId: string) {
    return this.expertService.confirmAiConsent(userId, projectId);
  }

  @Patch('projects/:projectId/agreements')
  @ApiOperation({ summary: '签署保密承诺/评标纪律 (P4)' })
  updateAgreements(
    @CurrentUser('sub') userId: string,
    @Param('projectId') projectId: string,
    @Body() dto: UpdateAgreementsDto,
  ) {
    return this.expertService.updateAgreements(userId, projectId, dto);
  }

  /* 标书解密获取 */
  @Get('projects/:projectId/documents/:supplierId')
  @ApiOperation({ summary: '标书解密获取（按供应商）' })
  getDecryptedDocuments(
    @CurrentUser('sub') userId: string,
    @Param('projectId') projectId: string,
    @Param('supplierId') supplierId: string,
  ) {
    return this.expertService.getDecryptedDocuments(userId, projectId, supplierId);
  }

  /* 招标文件预览（专家独立核对原文） */

  @ApiOperation({ summary: '招标文件元信息（专家核对原文，无则 null）' })
  @Get('projects/:projectId/tender-document')
  getTenderDocument(@CurrentUser('sub') userId: string, @Param('projectId') projectId: string) {
    return this.expertService.getTenderDocument(userId, projectId);
  }

  @ApiOperation({ summary: '解密下载招标文件 PDF（inline 预览）' })
  @Get('projects/:projectId/tender-document/download')
  async downloadTenderDocument(
    @CurrentUser('sub') userId: string,
    @Param('projectId') projectId: string,
    @Res() res: Response,
  ) {
    const { buffer, fileName, mimeType } = await this.expertService.downloadTenderDocument(userId, projectId);
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(fileName)}"`);
    res.send(buffer);
  }

  /* 谈判采购文件（2026-10-20：谈判项目无 BidDocument 公告轨，采购文件经 Redis 配置交付——镜像供应商端 14f55c5f） */

  @ApiOperation({ summary: '谈判采购文件逐个下载（inline 预览；Attachment 主轨 + FileAsset 兼容轨，引用集越权闸）' })
  @Get('projects/:projectId/negotiation-files/:fileId/download')
  async downloadNegotiationFile(
    @CurrentUser('sub') userId: string,
    @Param('projectId') projectId: string,
    @Param('fileId') fileId: string,
    @Res() res: Response,
  ) {
    const { buffer, fileName, mimeType } = await this.expertService.downloadNegotiationFile(userId, projectId, fileId);
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(fileName)}"`);
    res.send(buffer);
  }

  /* A-136：澄清与修改文件（评委核对招标文件修改的法定输入） */

  @ApiOperation({ summary: '本项目已发布澄清/修改文件列表（本项目评委）' })
  @Get('projects/:projectId/clarification-docs')
  async listClarificationDocs(@CurrentUser('sub') userId: string, @Param('projectId') projectId: string) {
    return this.clarifications.listDocsForExpert(projectId, userId);
  }

  @ApiOperation({ summary: '专家下载澄清修改文件（附件流式直出 + 监督日志）' })
  @Post('projects/:projectId/clarification-docs/:docId/download')
  async downloadClarificationDoc(
    @CurrentUser('sub') userId: string,
    @Param('projectId') projectId: string,
    @Param('docId') docId: string,
    @Res() res: Response,
  ) {
    const { buffer, fileName, mimeType } = await this.clarifications.downloadDocForExpert(projectId, docId, userId);
    if (!buffer) {
      // 纯正文澄清（无附件）——列表端点已承载 content，此处无文件可下载
      res.status(204).end();
      return;
    }
    res.setHeader('Content-Type', mimeType ?? 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(fileName ?? 'clarification')}"`);
    res.send(buffer);
  }

  /* 投标文件解密下载（专家预览投标人 PDF） */
  @ApiOperation({ summary: '解密下载投标文件 PDF（inline 预览）' })
  @Get('projects/:projectId/suppliers/:supplierId/documents/:fileId/download')
  async downloadBidDocument(
    @CurrentUser('sub') userId: string,
    @Param('projectId') projectId: string,
    @Param('supplierId') supplierId: string,
    @Param('fileId') fileId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    // 条款核对页每点一条条款就重建 iframe，此前每次全量重取
    // 整份解密 PDF。加 ETag（以不变的 fileId 为凭）+ private 缓存：浏览器重载走本地缓存，
    // 带匹配 If-None-Match 时直接 304——不取 buffer、不进服务层、不写监督/审计日志。
    // 304 无响应体不泄露内容；缓存为浏览器私有，仅持有旧副本者（此前已通过鉴权）可再验证。
    const etag = `"${fileId}"`;
    if (req.headers['if-none-match'] === etag) {
      res.setHeader('ETag', etag);
      res.setHeader('Cache-Control', 'private, max-age=600');
      res.status(304).end();
      return;
    }
    const { stream, size, fileName, mimeType } = await this.expertService.openBidDocumentStream(
      userId,
      projectId,
      supplierId,
      fileId,
    );
    if (res.destroyed || req.destroyed) {
      if (typeof stream.destroy === 'function') stream.destroy();
      return;
    }
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(fileName)}"`);
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', 'private, max-age=600');
    if (size !== undefined && size > 0) {
      res.setHeader('Content-Length', size);
    }
    stream.on('error', (err) => {
      this.logger.warn(
        `专家流式下载标书失败 (projectId=${projectId}, fileId=${fileId}): ${err instanceof Error ? err.message : String(err)}`,
      );
      if (!res.headersSent && !res.destroyed) {
        // 清除预先设置的 Content-Length/缓存头，避免返回带旧大长度的畸形 502 挂住浏览器/反代
        res.removeHeader('Content-Length');
        res.removeHeader('Content-Type');
        res.removeHeader('Content-Disposition');
        res.removeHeader('ETag');
        res.removeHeader('Cache-Control');
        const message = '文件读取失败，请稍后重试';
        if (wantsHtmlPage(req.method, req.headers.accept)) {
          const host = req.headers.host;
          const homeHref = host && /^[A-Za-z0-9.-]+(?::\d{1,5})?$/.test(host) ? `//${host}/` : '/';
          res.status(502).type('html').send(renderErrorPage({ status: 502, message, homeHref }));
        } else {
          res.status(502).json({
            statusCode: 502,
            code: 'STORAGE_READ_FAILED',
            error: message,
            timestamp: new Date().toISOString(),
            path: req.path,
          });
        }
      } else if (!res.destroyed) {
        res.destroy();
      }
    });
    res.on('close', () => {
      if (!res.writableEnded) {
        stream.destroy();
      }
    });
    stream.pipe(res);
  }

  /* 辅助评标 */

  /** 跨供应商对比概览 — 必须在 :supplierId 路由前注册，否则 "compare" 会被当作 supplierId */
  @Get('projects/:projectId/assist/compare')
  @ApiOperation({ summary: '辅助评标跨供应商对比' })
  getAssistCompare(
    @CurrentUser('sub') userId: string,
    @Param('projectId') projectId: string,
  ) {
    return this.expertService.getAssistCompare(userId, projectId);
  }

  /** 多轮报价历史（专家只读，仅 published/closed 轮次） */
  @Get('projects/:projectId/quote-history')
  @ApiOperation({ summary: '多轮报价历史（专家只读）' })
  getQuoteHistory(
    @CurrentUser('sub') userId: string,
    @Param('projectId') projectId: string,
  ) {
    return this.expertService.getQuoteHistory(userId, projectId);
  }

  @Get('projects/:projectId/assist/:supplierId')
  @ApiOperation({ summary: '辅助评标数据（按供应商）' })
  getAssistData(
    @CurrentUser('sub') userId: string,
    @Param('projectId') projectId: string,
    @Param('supplierId') supplierId: string,
  ) {
    return this.expertService.getAssistData(userId, projectId, supplierId);
  }

  /* 招标条款标注（本人 CRUD） 子路径 reviews 必须在 assist/:supplierId 之后、
   * assist/compare 之前注册（assist/compare 已在更上方，此处不影响）。 */

  @ApiOperation({ summary: '本人条款标注列表（仅当前专家）' })
  @Get('projects/:projectId/assist/:supplierId/reviews')
  listReviews(
    @CurrentUser('sub') userId: string,
    @Param('projectId') projectId: string,
    @Param('supplierId') supplierId: string,
  ) {
    return this.expertService.listRequirementReviews(userId, projectId, supplierId);
  }

  @ApiOperation({ summary: '保存本人条款标注（幂等：同一 requirementId 覆盖）' })
  @Post('projects/:projectId/assist/:supplierId/reviews')
  upsertReview(
    @CurrentUser('sub') userId: string,
    @Param('projectId') projectId: string,
    @Param('supplierId') supplierId: string,
    @Body() dto: UpsertRequirementReviewDto,
  ) {
    return this.expertService.upsertRequirementReview(userId, projectId, supplierId, dto);
  }

  /* 专家打分 */
  @Post('projects/:projectId/scores')
  @ApiOperation({
    summary: '提交评分（按供应商批量）',
    description: '每次调用提交一个供应商的全部评分项。需提交全部可评类目（含资格性审查/符合性审查，可打 0 分）方可达到 progress=100% 并确认报告；**资格短路豁免（bug#140a）**：该专家对该供应商已判任一通过性项「不通过」时，其非通过性类目免评（不提交、不进进度分母与聚合）。supplierName 为供应商企业全称，scores 数组中每项包含 scoreItemId/supplierId/score/reason。',
  })
  async submitScores(
    @CurrentUser('sub') userId: string,
    @Param('projectId') projectId: string,
    @Body() dto: BatchScoreDto,
  ) {
    const result = await this.expertService.submitScores(userId, projectId, dto);
    // WS 广播评分提交里程碑（不含分数值）→ 同项目其他专家端自行刷新
    try {
      const expert = await this.prisma.bidExpert.findFirst({ where: { userId, projectId } });
      const supplierId = dto.scores?.[0]?.supplierId;
      if (expert && supplierId) {
        this.bidGateway.notifyScoresSubmitted(projectId, expert.id, supplierId);
      }
    } catch { /* WS 非关键路径——静默降级 */ }
    return result;
  }

  @Get('projects/:projectId/my-scores')
  @ApiOperation({ summary: '我的评分' })
  getMyScores(@CurrentUser('sub') userId: string, @Param('projectId') projectId: string) {
    return this.expertService.getMyScores(userId, projectId);
  }

  /* C1: 投票/合议/决议 */

  @Get('projects/:projectId/motions')
  @ApiOperation({ summary: '查询项目动议列表（含投票状态）' })
  listMotions(@CurrentUser('sub') userId: string, @Param('projectId') projectId: string) {
    return this.expertService.listMotions(userId, projectId);
  }

  @Post('projects/:projectId/motions')
  @ApiOperation({ summary: '发起动议（组长或任意专家）' })
  createMotion(@CurrentUser('sub') userId: string, @Param('projectId') projectId: string, @Body() dto: { type: string; title: string; description?: string }) {
    return this.expertService.createMotion(userId, projectId, dto);
  }

  /** B3（2026-11-12）：废标复议表决——组长对过半废标项发起委员会裁定动议 */
  @Post('projects/:projectId/invalid-bid-reviews')
  @ApiOperation({ summary: '发起废标复议表决（仅组长；过半废标项一致性讨论+最终裁定）' })
  createInvalidBidReviewMotion(@CurrentUser('sub') userId: string, @Param('projectId') projectId: string, @Body() dto: { invalidBidId: string; description?: string }) {
    return this.expertService.createInvalidBidReviewMotion(userId, projectId, dto);
  }

  @Post('motions/:motionId/vote')
  @ApiOperation({ summary: '投票（一票制，不可改投）' })
  castVote(@CurrentUser('sub') userId: string, @Param('motionId') motionId: string, @Body() dto: { vote: string; reason?: string }) {
    return this.expertService.castVote(userId, motionId, dto.vote, dto.reason);
  }

  @Post('motions/:motionId/close')
  @ApiOperation({ summary: '结束投票并统计结果（仅组长或动议发起人）' })
  closeMotion(@CurrentUser('sub') userId: string, @Param('motionId') motionId: string) {
    return this.expertService.closeMotion(userId, motionId);
  }

  /* D2: 专家异议工单 */

  @Get('projects/:projectId/disputes')
  @ApiOperation({ summary: '查询项目异议工单列表' })
  listDisputes(@CurrentUser('sub') userId: string, @Param('projectId') projectId: string) {
    return this.expertService.listDisputes(userId, projectId);
  }

  @Post('projects/:projectId/disputes')
  @ApiOperation({ summary: '提交专家异议工单' })
  createDispute(@CurrentUser('sub') userId: string, @Param('projectId') projectId: string, @Body() dto: { type: string; title: string; content: string }) {
    return this.expertService.createDispute(userId, projectId, dto);
  }

  /* C2: 组长末签 */

  @Post('projects/:projectId/leader-cosign')
  @ApiOperation({ summary: '组长末签——所有专家确认后,组长执行最终末签' })
  leaderCoSign(@CurrentUser('sub') userId: string, @Param('projectId') projectId: string) {
    return this.expertService.leaderCoSign(userId, projectId);
  }

  /* G3: 评分草稿持久化 */

  @Post('projects/:projectId/score-draft')
  @ApiOperation({ summary: '保存评分草稿' })
  async saveScoreDraft(
    @CurrentUser('sub') userId: string,
    @Param('projectId') projectId: string,
    @Body() draft: Record<string, unknown>,
    @Query('device') device?: string,
    @Req() req?: any,
  ) {
    // TAB-SYNC-01：平板配对受限令牌恒写 tablet 槽（service 层同款强制为纵深防御）
    const pairingScope: { projectId: string } | undefined = req?.pairingScope;
    const d = pairingScope ? 'tablet' : ((device === 'tablet' || device === 'desktop') ? device : 'desktop');
    const result = await this.expertService.saveScoreDraft(userId, projectId, draft, d, pairingScope);
    // WS 通知同项目其他专家端（自己的 device 不会收到——由客户端过滤）
    try {
      const expert = await this.prisma.bidExpert.findFirst({ where: { userId, projectId } });
      if (expert) this.bidGateway.notifyDraftSaved(projectId, expert.id, d);
    } catch { /* WS 非关键路径 */ }
    return result;
  }

  @Get('projects/:projectId/score-draft')
  @ApiOperation({ summary: '获取评分草稿' })
  getScoreDraft(
    @CurrentUser('sub') userId: string,
    @Param('projectId') projectId: string,
    @Query('device') device?: string,
    @Req() req?: any,
  ) {
    // TAB-SYNC-01：scoped 读同槽强制 tablet（读无害，与写同口径）；device 参数照旧透传，scope 下 service 再收口
    const pairingScope: { projectId: string } | undefined = req?.pairingScope;
    const d = (device === 'tablet' || device === 'desktop') ? device : undefined;
    return this.expertService.getScoreDraft(userId, projectId, d, pairingScope);
  }

  @Get('projects/:projectId/score-history')
  @ApiOperation({ summary: '评分历史（当前值 + 修改快照，按评分项分组）' })
  getScoreHistory(
    @CurrentUser('sub') userId: string,
    @Param('projectId') projectId: string,
    @Query('supplierId') supplierId: string,
  ) {
    return this.expertService.getScoreHistory(userId, projectId, supplierId);
  }

  /* E: 「去打分平板」跨设备联动（Redis focus hint） */

  @Post('projects/:projectId/focus-hint')
  @ApiOperation({ summary: '桌面端发送打分项定位到平板（Redis，TTL 120s）' })
  setFocusHint(
    @CurrentUser('sub') userId: string,
    @Param('projectId') projectId: string,
    @Body() body: { supplierId: string; scoreItemId?: string; pointId?: string },
  ) {
    return this.expertService.setFocusHint(userId, projectId, body);
  }

  @Get('projects/:projectId/focus-hint')
  @ApiOperation({ summary: '平板端轮询打分项定位（无则 null）' })
  getFocusHint(@CurrentUser('sub') userId: string, @Param('projectId') projectId: string) {
    return this.expertService.getFocusHint(userId, projectId);
  }

  @Get('projects/:projectId/focus-hint/ack')
  @ApiOperation({ summary: '桌面端查询平板是否已接收 focus hint（ACK 回执）' })
  getFocusHintAck(
    @CurrentUser('sub') userId: string,
    @Param('projectId') projectId: string,
    @Query('seq') seq: string,
  ) {
    return this.expertService.getFocusHintAck(userId, projectId, Number(seq));
  }

  /* 核对评分（draft → verified） */

  @Post('projects/:projectId/suppliers/:supplierId/score-review/verify')
  @ApiOperation({ summary: '核对评分（draft→verified，桌面核对关口）' })
  verifyScoreReview(
    @CurrentUser('sub') userId: string,
    @Param('projectId') projectId: string,
    @Param('supplierId') supplierId: string,
  ) {
    return this.expertService.verifyScoreReview(userId, projectId, supplierId);
  }

  /* 澄清答疑 */
  @Get('projects/:projectId/clarifications')
  @ApiOperation({ summary: '澄清答疑列表' })
  listClarifications(@CurrentUser('sub') userId: string, @Param('projectId') projectId: string) {
    return this.expertService.listClarifications(userId, projectId);
  }

  @Post('projects/:projectId/clarifications')
  @ApiOperation({ summary: '发起澄清答疑' })
  createClarification(
    @CurrentUser('sub') userId: string,
    @Param('projectId') projectId: string,
    @Body() dto: CreateExpertClarificationDto,
  ) {
    return this.expertService.createClarification(userId, projectId, dto);
  }

  // 澄清问题由专家手动填写并发起。

  /* 评审报告 */
  @Get('projects/:projectId/report')
  @ApiOperation({ summary: '评审报告' })
  getReport(@CurrentUser('sub') userId: string, @Param('projectId') projectId: string) {
    return this.expertService.getReport(userId, projectId);
  }

  @Post('projects/:projectId/report/confirm')
  @ApiOperation({ summary: '确认评审报告' })
  confirmReport(
    @CurrentUser('sub') userId: string,
    @Param('projectId') projectId: string,
    @Body() dto?: ConfirmReportDto,
  ) {
    return this.expertService.confirmReport(userId, projectId, dto?.comment);
  }

  /* 数字证书 + 评标报告电子签名（A-152） */

  @ApiOperation({ summary: '本人 ACTIVE 数字证书（无则 cert=null）' })
  @Get('cert')
  getMyCert(@CurrentUser('sub') userId: string) {
    return this.expertService.getMyCert(userId);
  }

  @ApiOperation({ summary: '绑定数字证书（公钥格式 + DN CN=专家姓名 + certSn 唯一；换证旧 ACTIVE 置 REVOKED）' })
  @Post('cert')
  bindCert(@CurrentUser('sub') userId: string, @Body() dto: BindExpertCertDto) {
    return this.expertService.bindCert(userId, dto);
  }

  @ApiOperation({ summary: '评标报告电子签名载荷（canonical 串，本人对此串 SM2 签名）' })
  @Get('projects/:projectId/esign-payload')
  getEsignPayload(@CurrentUser('sub') userId: string, @Param('projectId') projectId: string) {
    return this.expertService.getEsignPayload(userId, projectId);
  }

  @ApiOperation({ summary: '提交评标报告电子签名（验签 + 原子抢占 PENDING→SIGNED + 闭环判定同闸）' })
  @Post('projects/:projectId/esign')
  esignReport(
    @CurrentUser('sub') userId: string,
    @Param('projectId') projectId: string,
    @Body() dto: ExpertEsignDto,
  ) {
    return this.expertService.esignReport(userId, projectId, dto);
  }

  /* 评审备忘（手写备忘 CRUD + 墨迹原图上传 / 预签名下载） */

  @ApiOperation({ summary: '备忘列表（仅当前专家，可按供应商过滤）' })
  @Get('projects/:projectId/memos')
  listMemos(
    @CurrentUser('sub') userId: string,
    @Param('projectId') projectId: string,
    @Query('supplierId') supplierId?: string,
    @Query('scorePointId') scorePointId?: string,
    @Query('scoreItemId') scoreItemId?: string,
  ) {
    return this.memoService.getMemos(userId, projectId, supplierId, scorePointId, scoreItemId);
  }

  @ApiOperation({ summary: '创建备忘（支持 multipart 墨迹 PNG 上传，OCR 自动降级）' })
  @Post('projects/:projectId/memos')
  @UseInterceptors(FileInterceptor('ink', { limits: { fileSize: 10 * 1024 * 1024 } }))
  async createMemo(
    @CurrentUser('sub') userId: string,
    @Param('projectId') projectId: string,
    @Body() dto: CreateMemoDto,
    @UploadedFile() ink?: Express.Multer.File,
  ) {
    return this.memoService.createMemo(userId, projectId, {
      ...dto,
      inkBuffer: ink?.buffer,
      sourceDevice: dto.sourceDevice,
    });
  }

  @ApiOperation({ summary: '修改备忘文字内容' })
  @Patch('projects/:projectId/memos/:memoId')
  updateMemo(
    @CurrentUser('sub') userId: string,
    @Param('projectId') projectId: string,
    @Param('memoId') memoId: string,
    @Body() dto: UpdateMemoDto,
  ) {
    return this.memoService.updateMemo(userId, projectId, memoId, dto);
  }

  @ApiOperation({ summary: '删除备忘' })
  @Delete('projects/:projectId/memos/:memoId')
  deleteMemo(
    @CurrentUser('sub') userId: string,
    @Param('projectId') projectId: string,
    @Param('memoId') memoId: string,
  ) {
    return this.memoService.deleteMemo(userId, projectId, memoId);
  }

  @ApiOperation({ summary: '获取墨迹原图预签名 URL' })
  @Get('projects/:projectId/memos/:memoId/ink')
  getInkUrl(
    @CurrentUser('sub') userId: string,
    @Param('projectId') projectId: string,
    @Param('memoId') memoId: string,
  ) {
    return this.memoService.getInkUrl(userId, projectId, memoId);
  }

  /* 评审待办：跨项目聚合 */

  @Get('tasks')
  @ApiOperation({ summary: '汇总当前专家所有活跃项目的动议(投票中)与异议工单' })
  getMyTasks(@CurrentUser('sub') userId: string) {
    return this.expertService.getMyTasks(userId);
  }
}
