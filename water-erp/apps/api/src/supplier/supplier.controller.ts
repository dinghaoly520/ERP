import { Controller, Get, Post, Put, Patch, Delete, Body, Param, Query, UseGuards, UseInterceptors, UploadedFile, Request, BadRequestException, ForbiddenException, Res, StreamableFile } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiTags, ApiOperation, ApiCookieAuth } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { SupplierService } from './supplier.service';
import { OwnerGuard } from './owner.guard';
import { SupplierScopeGuard, SupplierChangeScopeGuard } from './supplier-scope.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { Public } from '../common/decorators/public.decorator';
import { AnyRole } from '../common/decorators/any-role.decorator';
import { RegisterSupplierDto } from './dto/register-supplier.dto';
import { CorrectionRequestDto, CorrectionVerifyDto, CorrectionSubmitDto, WithdrawRequestDto, WithdrawSubmitDto } from './dto/correction-request.dto';
import { RevealSupplierFieldDto } from './dto/reveal-supplier-field.dto';
import { CreateInvitationDto } from './dto/create-invitation.dto';
import { RegisterTemporarySupplierDto } from './dto/register-temporary-supplier.dto';
import { AddSupplierRecordDto } from './dto/add-supplier-record.dto';
import { CompareProfilesDto } from './dto/compare-profiles.dto';
import { UpdateContactPersonnelDto } from './dto/update-contact-personnel.dto';
import { UpdateSupplierStatusDto } from './dto/update-supplier-status.dto';
import { ApproveSupplierDto } from './dto/approve-supplier.dto';
import { CreateChangeRequestDto } from './dto/create-change-request.dto';
import { ApproveChangeDto } from './dto/approve-change.dto';
import { CreateQualificationDto } from './dto/create-qualification.dto';
import { CreateEvaluationDto } from './dto/create-evaluation.dto';
import { NotifySuppliersDto } from './dto/notify-suppliers.dto';
import { NegotiationConfigDto } from './dto/negotiation-config.dto';

import { PrismaService } from '../prisma/prisma.service';
import { SupplierLinkService } from './supplier-link.service';
import { ParticipationReportPdfService } from './participation-report-pdf.service';
import { ApproveLinkDto, RejectLinkDto } from './dto/company-link.dto';
import { BidIntentOversightService } from './bid-intent-oversight.service';

@ApiTags('供应商管理')
@ApiCookieAuth('token')
@Controller('supplier')
export class SupplierController {
  constructor(
    private supplierService: SupplierService,
    private prisma: PrismaService,
    private linkService: SupplierLinkService,
    private intentOversight: BidIntentOversightService,
    private participationPdf: ParticipationReportPdfService,
  ) {}

  /** 导出供应商参标情况（2026-11-18，开标确认面板）：邀请制（谈判/直接采购）含选取
   *  设置条件、邀请批次与多轮补选回执明细；公告类含意向确认/获取文件/投递状态表 */
  @Get('participation-export/:bidProjectId')
  @Roles('admin', 'leader', 'staff')
  @ApiOperation({ summary: '导出供应商参标情况（PDF 证明材料，按采购方式自动分轨）' })
  async participationExport(@Param('bidProjectId') bidProjectId: string, @Res({ passthrough: true }) res: any) {
    const { buffer, filename } = await this.participationPdf.build(bidProjectId);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(filename)}"; filename*=UTF-8''${encodeURIComponent(filename)}`);
    return new StreamableFile(buffer);
  }

  @Post('register')
  @Public()
  @ApiOperation({ summary: '供应商注册' })
  async register(@Body() dto: RegisterSupplierDto) {
    return this.supplierService.register(dto);
  }

  // 业务标签库：注册页选择制（库内选择 + 自创待审）

  @Get('tags')
  @Public()
  @ApiOperation({ summary: '公开：注册可选的业务标签（仅已审核入池）' })
  async listApprovedTags() {
    return this.supplierService.listApprovedBusinessTags();
  }

  @Get('admin/tags')
  @Roles('admin', 'leader', 'staff')
  @ApiOperation({ summary: '采购管理工作台：业务标签列表（可按状态过滤；公司隔离，admin 可 ?companyId= 切公司）' })
  async listTags(@Query('status') status?: 'PENDING' | 'APPROVED' | 'REJECTED', @Query('companyId') companyId?: string, @Request() req: any = {}) {
    return this.supplierService.listBusinessTags(status, req.user, companyId);
  }

  @Post('admin/tags/:id/approve')
  @Roles('admin', 'leader', 'staff')
  @ApiOperation({ summary: '审核通过自创标签（入池，后续注册可选；越权他司标签 403）' })
  async approveTag(@Param('id') id: string, @Request() req: any) {
    return this.supplierService.approveBusinessTag(id, req.user?.sub, req.user);
  }

  @Post('admin/tags/:id/reject')
  @Roles('admin', 'leader', 'staff')
  @ApiOperation({ summary: '审核拒绝自创标签（不入池；越权他司标签 403）' })
  async rejectTag(@Param('id') id: string, @Request() req: any) {
    return this.supplierService.rejectBusinessTag(id, req.user?.sub, req.user);
  }

  @Post('compare-profiles')
  @Roles('admin', 'leader', 'staff')
  @ApiOperation({ summary: '候选供应商对比：按 ID 批量取库内实时资料（公司视野过滤，admin 可 ?companyId= 切公司）' })
  compareProfiles(@Body() dto: CompareProfilesDto, @Query('companyId') companyId?: string, @Request() req: any = {}) {
    return this.supplierService.compareProfiles(dto.ids, req.user, companyId);
  }

  @Post('register/temporary')
  @Public()
  @ApiOperation({ summary: '临时供应商注册（凭邀请码）' })
  async registerTemporary(@Body() dto: RegisterTemporarySupplierDto) {
    return this.supplierService.registerTemporary(dto);
  }

  // ── 临时供应商邀请码（采购端管理）──
  @Post('invitations')
  @Roles('admin', 'leader') // 邀请码：admin + leader（2026-10-16 用户裁定放开 leader；staff 仍不放行）
  @ApiOperation({ summary: '生成临时供应商邀请码（30/180/360 天）' })
  async createInvitation(@Body() dto: CreateInvitationDto, @Request() req: any) {
    return this.supplierService.createInvitation(dto, req.user.sub);
  }

  @Get('invitations')
  @Roles('admin', 'leader') // 邀请码 admin + leader
  @ApiOperation({ summary: '邀请码列表（非 admin 按创建人公司隔离，仅本司）' })
  async listInvitations(
    @Request() req: any,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
    @Query('status') status?: string,
  ) {
    return this.supplierService.listInvitations({
      page: page ? Number(page) : 1,
      pageSize: pageSize ? Number(pageSize) : 20,
      status: status || undefined,
      actor: req.user,
    });
  }

  @Post('invitations/:id/revoke')
  @Roles('admin', 'leader') // 邀请码 admin + leader
  @ApiOperation({ summary: '作废邀请码' })
  async revokeInvitation(@Param('id') id: string, @Request() req: any) {
    return this.supplierService.revokeInvitation(id, req.user.sub, req.user);
  }

  @Get('invitations/verify')
  @Public()
  @ApiOperation({ summary: '公开校验邀请码（临时注册前）' })
  async verifyInvitation(@Query('code') code?: string) {
    if (!code) throw new BadRequestException('请提供邀请码');
    return this.supplierService.verifyInvitationCode(code);
  }

  @Post('approval-attachments/resolve')
  @Roles('admin', 'leader', 'staff') // 审批中心 stepper/历史附件展示（2026-09-30）
  @ApiOperation({ summary: '审批留痕附件解析：FileAsset id → 文件名/大小' })
  async resolveApprovalAttachments(@Body() dto: { ids: string[] }) {
    return this.supplierService.resolveApprovalAttachments(dto.ids ?? []);
  }

  @Get('approval-records/all')
  @Roles('admin') // 全量审批记录仅管理员可见（2026-09-30 用户裁定）
  @ApiOperation({ summary: '全量审批记录（admin）：跨供应商全流程（三级通过+驳回+退回补正）' })
  async listAllApprovalRecords() {
    return this.supplierService.listAllApprovalRecords();
  }

  @Get(':id/approval-history')
  @UseGuards(SupplierScopeGuard)
  @Roles('admin', 'leader', 'staff')
  @ApiOperation({ summary: '供应商审核历史（不可变留痕）' })
  async getApprovalHistory(@Param('id') id: string) {
    return this.supplierService.getApprovalHistory(id);
  }

  @Get(':id/correction-diff')
  @UseGuards(SupplierScopeGuard)
  @Roles('admin', 'leader', 'staff') // 补正变更清单：审批读口径，同 :id/approval-history
  @ApiOperation({ summary: '本次补正变更清单（退回时点快照 vs 当前申请自动比对）' })
  async getCorrectionDiff(@Param('id') id: string) {
    return this.supplierService.getCorrectionDiff(id);
  }

  @Get(':id/participation')
  @UseGuards(SupplierScopeGuard)
  @Roles('admin', 'leader', 'staff') // 参与情况（履约）：供应商库读口径，同 :id/approval-history
  @ApiOperation({ summary: '供应商参与情况（履约闭环）：拟参与/回执/投递/未投递事故聚合（2026-11-12）' })
  async getParticipation(@Param('id') id: string) {
    return this.intentOversight.getParticipation(id);
  }

  @Get('register/status')
  @AnyRole()
  @ApiOperation({ summary: '查询供应商注册状态（按登录用户自查；未登录走 /public 变体）' })
  async getRegisterStatus(@Request() req: any) {
    return this.supplierService.getRegisterStatus(req.user.sub);
  }

  // 公开（无需登录）：注册后、审批前，供应商凭统一社会信用代码或企业名称查询审核进度。
  // 仅回传 name/status/进度标签/RETURNED 补正说明，不泄漏敏感字段；均为精确匹配、不可模糊枚举。
  // 名称入口（2026-10-14）：唯一命中附 creditCode（公开工商信息，供催促按钮）；同名多条回打码候选。
  @Get('register/status/public')
  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } }) // 防信用代码/名称枚举爬取
  @ApiOperation({ summary: '凭信用代码或企业名称公开查询注册审核进度' })
  async getRegisterStatusPublic(@Query('creditCode') creditCode?: string, @Query('name') name?: string) {
    const code = (creditCode ?? '').trim();
    const companyName = (name ?? '').trim();
    if (code) return this.supplierService.getRegisterStatusByCreditCode(code);
    if (companyName) return this.supplierService.getRegisterStatusByName(companyName);
    throw new BadRequestException({ error: '请提供统一社会信用代码或企业名称', code: 'MISSING_CREDIT_CODE' });
  }

  @Post('register/urge-review')
  @Public()
  @Throttle({ default: { limit: 3, ttl: 300_000 } }) // 催促审核：5 分钟 3 次，防骚扰刷屏
  @ApiOperation({ summary: '供应商催促审核（公开，凭信用代码）' })
  async urgeReview(@Body('creditCode') creditCode?: string) {
    const code = (creditCode ?? '').trim();
    if (!code) throw new BadRequestException({ error: '请提供统一社会信用代码', code: 'MISSING_CREDIT_CODE' });
    return this.supplierService.urgeReview(code);
  }

  // ── 退回补正回填（2026-10-14）：RETURNED 申请凭公司名+信用代码定位，短信验证码
  //    发主联系人手机换发一次性补正 token，凭 token 拉取已填资料回填并重新提交。──

  @Post('register/correction/request')
  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @ApiOperation({ summary: '退回补正：凭公司名+信用代码向主联系人手机发验证码' })
  async requestCorrection(@Body() dto: CorrectionRequestDto, @Request() req: any) {
    return this.supplierService.requestCorrection(dto.name, dto.creditCode, req.ip ?? '');
  }

  @Post('register/correction/verify')
  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: '退回补正：校验验证码换发一次性补正 token' })
  async verifyCorrection(@Body() dto: CorrectionVerifyDto) {
    return this.supplierService.verifyCorrection(dto.name, dto.creditCode, dto.code);
  }

  @Get('register/correction/draft')
  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: '退回补正：凭 token 拉取已填资料（解封回填）+ 退回原因' })
  async getCorrectionDraft(@Query('token') token?: string, @Query('name') name?: string, @Query('creditCode') creditCode?: string) {
    if (!token || !name || !creditCode) {
      throw new BadRequestException({ error: '请提供补正 token、公司名称与统一社会信用代码', code: 'MISSING_CORRECTION_PARAMS' });
    }
    return this.supplierService.getCorrectionDraft(token, name, creditCode);
  }

  @Post('register/correction/submit')
  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: '退回补正：补正后重新提交（原位更新，creditCode 锁定）' })
  async submitCorrection(@Body() dto: CorrectionSubmitDto) {
    return this.supplierService.submitCorrection(dto);
  }

  // ── 供应商撤销申请（2026-11-25 spec）：审核中/补正中可自撤（限 3 次），撤回壳保留数据供信用代码回填 ──

  @Post('register/withdraw/request')
  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @ApiOperation({ summary: '撤回申请：凭公司名+信用代码+注册手机号核验后向该手机发验证码（不符不发码、同形响应）' })
  async requestWithdraw(@Body() dto: WithdrawRequestDto, @Request() req: any) {
    return this.supplierService.requestWithdraw(dto.name, dto.creditCode, dto.phone, req.ip ?? '');
  }

  @Post('register/withdraw/verify')
  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: '撤回申请：校验验证码换发一次性撤回 token' })
  async verifyWithdraw(@Body() dto: CorrectionVerifyDto) {
    return this.supplierService.verifyWithdraw(dto.name, dto.creditCode, dto.code);
  }

  @Post('register/withdraw/submit')
  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: '撤回申请：确认撤回（PENDING/RETURNED → WITHDRAWN，计数+1）' })
  async submitWithdraw(@Body() dto: WithdrawSubmitDto) {
    return this.supplierService.withdrawSubmit(dto.token, dto.name, dto.creditCode);
  }

  @Get('register/withdraw/draft')
  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: '撤销申请：凭 token 拉取撤回前已填资料（解封回填）' })
  async getWithdrawDraft(@Query('token') token?: string, @Query('name') name?: string, @Query('creditCode') creditCode?: string) {
    if (!token || !name || !creditCode) {
      throw new BadRequestException({ error: '请提供撤回 token、公司名称与统一社会信用代码', code: 'MISSING_WITHDRAW_PARAMS' });
    }
    return this.supplierService.getWithdrawDraft(token, name, creditCode);
  }

  // 注册前查重（公开）：统一社会信用代码重复=硬拦截；法人/联系人身份证号、手机号重复=软提示。
  @Get('register/check-duplicate')
  @Public()
  @Throttle({ default: { limit: 20, ttl: 60_000 } }) // 防身份证号/信用代码/手机号枚举爬取
  @ApiOperation({ summary: '注册前查重（信用代码[带临时过期事实+他司已注册事实]/法人身份证/联系人身份证/手机号）' })
  async checkDuplicate(
    @Query('creditCode') creditCode?: string,
    @Query('legalPersonIdCard') legalPersonIdCard?: string,
    @Query('contactIdCard') contactIdCard?: string,
    @Query('phone') phone?: string,
    @Query('companyId') companyId?: string,
    @Query('companyName') companyName?: string,
  ) {
    return this.supplierService.checkDuplicate({ creditCode, legalPersonIdCard, contactIdCard, phone, companyId, companyName });
  }

  // ── 供应商多公司归属（2026-10-16；公司侧仅审批与库内停用——零检索面，不提供邀请/搜索端点）──

  @Get('company-links')
  @Roles('leader', 'staff', 'admin') // 列表按公司视野隔离（admin 可 ?companyId= 切单公司，同 :3005 供应商库）
  @ApiOperation({ summary: '本公司加入审批/归属列表（admin 可 ?companyId= 切公司视野）' })
  async listCompanyLinks(
    @Query('status') status?: string,
    @Query('reviewStage') reviewStage?: string,
    @Query('companyId') companyId?: string,
    @Request() req: any = {},
  ) {
    return this.linkService.listForCompany(req.user, { status, reviewStage, companyId });
  }

  @Post('company-links/:id/approve')
  @Roles('leader', 'staff', 'admin') // 三级审批：service 按级断言（staff 初审/leader 复审/admin 终审，同注册审批口径）
  @ApiOperation({ summary: '加入申请逐级审批通过（staff/leader 级须填同意缘由）' })
  async approveCompanyLink(@Param('id') id: string, @Body() dto: ApproveLinkDto, @Request() req: any) {
    return this.linkService.approveLink(id, req.user?.sub, dto.reason);
  }

  @Post('company-links/:id/reject')
  @Roles('leader', 'staff', 'admin') // 任一级可驳回（终态，须填原因）
  @ApiOperation({ summary: '加入申请驳回（任一级，填原因）' })
  async rejectCompanyLink(@Param('id') id: string, @Body() dto: RejectLinkDto, @Request() req: any) {
    return this.linkService.rejectLink(id, req.user?.sub, dto.reason);
  }

  @Post('company-links/:id/disable')
  @Roles('leader') // 库内停用属公司治理动作，收窄 leader（软移出，不影响其他公司）；service 内再断言本公司 link（I1 终审：跨公司 403）
  @ApiOperation({ summary: '本公司库内停用该供应商（软移出，不影响其他公司）' })
  async disableCompanyLink(@Param('id') id: string, @Request() req: any) {
    return this.linkService.setDisabled(id, req.user, true);
  }

  @Post('company-links/:id/enable')
  @Roles('leader')
  @ApiOperation({ summary: '恢复已停用的库内供应商' })
  async enableCompanyLink(@Param('id') id: string, @Request() req: any) {
    return this.linkService.setDisabled(id, req.user, false);
  }

  @Get('approvals/my-pending-count')
  @Roles('admin', 'leader', 'staff') // 三级审批角标：按当前人角色/公司算「待我审」数
  @ApiOperation({ summary: '审批中心角标：待我审的注册数与信息更新数' })
  async myPendingReviewCount(@Request() req: any, @Query('companyId') companyId?: string) {
    return this.supplierService.myPendingReviewCount(req.user, companyId ?? null);
  }

  @Get('changes/pending')
  @Roles('admin', 'leader', 'staff')
  @ApiOperation({ summary: '审批中心：全部待审的供应商资料变更（跨供应商）' })
  async listPendingChanges() {
    return this.supplierService.listPendingChanges();
  }

  @Get('stats')
  @Roles('admin', 'leader', 'staff')
  @ApiOperation({ summary: '供应商统计数据（Dashboard用；公司隔离，admin 可 ?companyId= 切单公司）' })
  async getStats(@Query('companyId') companyId?: string, @Request() req: any = {}) {
    return this.supplierService.getStats(req.user, companyId);
  }

  @Get('company-counts')
  @Roles('admin', 'leader', 'staff')
  @ApiOperation({ summary: '按公司分组全量计数（admin 全部公司视图分组标题，与列表同筛选）' })
  async companyCounts(
    @Request() req: any = {},
    @Query('status') status?: string,
    @Query('search') search?: string,
    @Query('enterpriseTypes') enterpriseTypes?: string,
    @Query('isTemporary') isTemporary?: string,
    @Query('companyId') companyId?: string, // 仅 admin 生效：切换查看单公司
  ) {
    return this.supplierService.companyCounts({
      status, search,
      enterpriseTypes: enterpriseTypes ? enterpriseTypes.split(',').filter(Boolean) : undefined,
      isTemporary: isTemporary === 'true' ? true : undefined,
    }, req.user);
  }

  // ── 业务标签：词表（选取/邀请页多选） + 全量回填（规则引擎，写 tags）──
  @Get('tag-vocabulary')
  @Roles('admin', 'leader', 'staff')
  @ApiOperation({ summary: '业务标签词表（按频次降序，供选取/邀请页标签多选）' })
  async getTagVocabulary(@Query('limit') limit?: string) {
    return this.supplierService.getTagVocabulary(limit ? Number(limit) : undefined);
  }

  @Get('list')
  @Roles('admin', 'leader', 'staff', 'supplier') // 补角色白名单：杜绝 bid_expert/mall 拖全库+PII；supplier 由 service 的 scopeUserId 收敛到本企业
  @ApiOperation({ summary: '供应商库列表（supplier 角色仅见本企业，杜绝枚举他企与主联系人 PII）' })
  async list(
    @Request() req: any,
    @Query('status') status?: string,
    @Query('search') search?: string,
    @Query('page') page?: number,
    @Query('pageSize') pageSize?: number,
    @Query('sort') sort?: 'completeness' | 'createdAt',
    @Query('enterpriseTypes') enterpriseTypes?: string,
    @Query('dateFrom') dateFrom?: string,
    @Query('dateTo') dateTo?: string,
    @Query('evalLevel') evalLevel?: string,
    @Query('qualificationStatus') qualificationStatus?: string,
    @Query('isTemporary') isTemporary?: string,
    @Query('reviewStage') reviewStage?: string, // 三级审批当前级筛选（2026-09-30）：STAFF/LEADER/ADMIN
    @Query('companyId') companyId?: string, // 仅 admin 生效：切换查看单公司
  ) {
    // #18 status 枚举校验：非法值会让 Prisma/raw cast 抛 500；支持 `exclude:A,B` 形式。
    if (status) {
      const VALID = new Set(['PENDING', 'RETURNED', 'APPROVED', 'REJECTED', 'DISABLED', 'BLACKLIST']);
      const vals = status.startsWith('exclude:') ? status.slice('exclude:'.length).split(',') : [status];
      if (vals.some(v => !VALID.has(v))) {
        throw new BadRequestException({ error: 'status 取值非法', code: 'INVALID_STATUS' });
      }
    }
    return this.supplierService.list({
      status, search, page, pageSize, sort,
      enterpriseTypes: enterpriseTypes ? enterpriseTypes.split(',').filter(Boolean) : undefined,
      dateFrom, dateTo, evalLevel, qualificationStatus,
      // 临时供应商筛选：仅 'true' 视为真，其余（'false'/缺省）均不加该过滤，避免误判。
      reviewStage: ['STAFF', 'LEADER', 'ADMIN'].includes(reviewStage ?? '') ? reviewStage : undefined,
      isTemporary: isTemporary === 'true' ? true : undefined,
      scopeUserId: req?.user?.role === 'supplier' ? req.user.sub : undefined,
      companyId,
      actor: req?.user?.role === 'supplier' ? undefined : req.user,
    });
  }

  // 静态路由（必须在动态 :id 路由之前，否则会被吞掉）

  @Public()
  @Get('bigscreen')
  @ApiOperation({ summary: '大屏供应商统计（公开，仅计数；详细须鉴权）' })
  async getBigscreenStats() {
    return this.supplierService.getBigscreenStats();
  }

  @Get('evaluations/stats')
  @Roles('admin', 'leader', 'staff')
  @ApiOperation({ summary: '评价统计（公司隔离，admin 可 ?companyId= 切公司）' })
  async getEvaluationStats(@Query('companyId') companyId?: string, @Request() req: any = {}) {
    return this.supplierService.getEvaluationStats(req.user, companyId);
  }

  @Get('classifications')
  @Roles('admin', 'leader', 'staff')
  @ApiOperation({ summary: '行业分布（派生自注册「所属国民经济行业」，公司隔离，admin 可 ?companyId= 切公司）' })
  async listClassifications(@Query('companyId') companyId?: string, @Request() req: any = {}) {
    return this.supplierService.listClassifications(req.user, companyId);
  }

  @Post('notify')
  @Roles('admin', 'leader', 'staff')
  @ApiOperation({ summary: '向指定供应商发送通知（站内+短信；公司视野过滤出视野目标，admin 可 ?companyId= 切公司）' })
  async notifySuppliers(
    @Body() dto: NotifySuppliersDto,
    @Query('companyId') companyId?: string,
    @Request() req: any = {},
  ) {
    return this.supplierService.notifySuppliers(dto.supplierIds, dto.channels, { type: dto.type, title: dto.title, content: dto.content, link: dto.link }, req.user, companyId);
  }

  @Post('negotiation-config')
  @Roles('admin', 'leader', 'staff')
  @ApiOperation({ summary: '谈判采购配置下发（时间/附件/下载方式 → Redis，供应商门户读取）' })
  async sendNegotiationConfig(@Body() dto: NegotiationConfigDto) {
    return this.supplierService.sendNegotiationConfig(dto);
  }

  @Get('negotiation-config/:projectId')
  @Roles('supplier')
  @ApiOperation({ summary: '供应商门户读取谈判采购配置' })
  async getNegotiationConfig(@Param('projectId') projectId: string) {
    return this.supplierService.getNegotiationConfig(projectId);
  }

  @Get('qualification-alerts')
  @Roles('admin', 'leader', 'staff')
  @ApiOperation({ summary: '资质到期预警看板（公司隔离，admin 可 ?companyId= 切公司）' })
  async getQualificationAlerts(@Query('companyId') companyId?: string, @Request() req: any = {}) {
    return this.supplierService.getQualificationAlerts(req.user, companyId);
  }

  @Post('qualification-alerts/:qid/notify')
  @Roles('admin', 'leader', 'staff')
  @ApiOperation({ summary: '发送资质维护提醒通知到供应商门户（公司视野断言，防直打 id 越权发送）' })
  async notifyQualificationAlert(@Param('qid') qid: string, @Request() req: any) {
    return this.supplierService.notifyQualificationAlert(qid, req.user?.sub, req.user);
  }

  @Get('favorites/list')
  @Roles('admin', 'leader', 'staff')
  @ApiOperation({ summary: '获取当前用户收藏列表（公司隔离，admin 可 ?companyId= 切公司）' })
  async getFavorites(@Query('companyId') companyId?: string, @Request() req: any = {}) {
    return this.supplierService.getFavorites(req.user?.sub, req.user, companyId);
  }

  @Get('recent-activities')
  @Roles('admin', 'leader', 'staff')
  @ApiOperation({ summary: '近期动态（公司隔离，admin 可 ?companyId= 切公司）' })
  async getRecentActivities(@Query('companyId') companyId?: string, @Query('limit') limit?: number, @Request() req: any = {}) {
    return this.supplierService.getRecentActivities(limit ?? 15, req.user, companyId);
  }

  @Get('audit-logs')
  @Roles('admin', 'leader', 'staff')
  @ApiOperation({ summary: '供应商操作历史（审计留痕，只读；公司隔离，admin 可 ?companyId= 切公司）' })
  async listSupplierAuditLogs(
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
    @Query('supplierId') supplierId?: string,
    @Query('action') action?: string,
    @Query('dateFrom') dateFrom?: string,
    @Query('dateTo') dateTo?: string,
    @Query('companyId') companyId?: string,
    @Query('search') search?: string,
    @Request() req: any = {},
  ) {
    return this.supplierService.listSupplierAuditLogs({
      page: page ? Number(page) : 1,
      pageSize: pageSize ? Number(pageSize) : 20,
      supplierId,
      action,
      dateFrom,
      dateTo,
      ...(search?.trim() ? { search: search.trim() } : {}),
    }, req.user, companyId);
  }

  @Get('evaluations/dimension-stats')
  @Roles('admin', 'leader', 'staff')
  @ApiOperation({ summary: '评价五维度统计（公司隔离，admin 可 ?companyId= 切公司）' })
  async getDimensionStats(@Query('companyId') companyId?: string, @Request() req: any = {}) {
    return this.supplierService.getEvaluationDimensionStats(req.user, companyId);
  }

  @Get('enterprise-type-distribution')
  @Roles('admin', 'leader', 'staff')
  @ApiOperation({ summary: '企业类型分布（系统聚合，供看板；公司隔离）' })
  async getEnterpriseTypeDistribution(@Query('companyId') companyId?: string, @Request() req: any = {}) {
    return this.supplierService.getEnterpriseTypeDistribution(req.user, companyId);
  }

  // 动态路由

  @Post(':id/reveal')
  @UseGuards(SupplierScopeGuard)
  @Roles('admin', 'leader', 'staff') // 密评最小授权：明文揭示仅工作台角色（supplier 本人自视明文走 get）
  @ApiOperation({ summary: '供应商 PII 明文揭示（默认掩码，明文走此处；SensitiveAccessLog 留痕）' })
  async reveal(@Param('id') id: string, @Body() dto: RevealSupplierFieldDto, @Request() req: any) {
    return this.supplierService.revealField(id, dto, req?.user, req.ip);
  }

  @Get(':id')
  @UseGuards(SupplierScopeGuard)
  @Roles('admin', 'leader', 'staff', 'supplier') // 补角色白名单；supplier 归属校验在方法体内
  @ApiOperation({ summary: '供应商详情（supplier 角色仅见本企业，防跨企枚举与联系人 PII 泄露）' })
  async get(@Param('id') id: string, @Request() req: any) {
    const detail = await this.supplierService.get(id, req?.user);
    // get() 用 include 返回关联 user，供应商归属 userId 在 detail.user.id（标量 userId 不在 select 顶层）。
    if (req?.user?.role === 'supplier' && detail?.user?.id && detail.user.id !== req.user.sub) {
      throw new ForbiddenException({ error: '只能查看本企业详情', code: 'FORBIDDEN' });
    }
    return detail;
  }

  @Post(':id/approve')
  @UseGuards(SupplierScopeGuard)
  @Roles('admin', 'leader', 'staff') // 三级审批（2026-09-29）：service 按级断言（staff 初审/leader 复审/admin 终审）
  @ApiOperation({ summary: '三级审核通过（按当前级推进；staff/leader 须填同意缘由）' })
  async approve(@Param('id') id: string, @Body() dto: ApproveSupplierDto, @Request() req: any) {
    return this.supplierService.approve(id, req.user?.sub, dto.reason, dto.attachmentIds);
  }

  @Post(':id/reject')
  @UseGuards(SupplierScopeGuard)
  @Roles('admin', 'leader', 'staff') // 同 approve：按级断言，任一级可驳回
  @ApiOperation({ summary: '审核不通过' })
  async reject(@Param('id') id: string, @Body() dto: UpdateSupplierStatusDto, @Request() req: any) {
    return this.supplierService.reject(id, dto.reason, req.user?.sub, dto.attachmentIds);
  }

  @Post(':id/return')
  @UseGuards(SupplierScopeGuard)
  @Roles('admin', 'leader', 'staff') // 同 approve：归属公司管理账号
  @ApiOperation({ summary: '退回补正' })
  async return(@Param('id') id: string, @Body() dto: UpdateSupplierStatusDto, @Request() req: any) {
    return this.supplierService.return(id, dto.reason, req.user?.sub, dto.attachmentIds);
  }

  @Patch(':id/status')
  @UseGuards(SupplierScopeGuard)
  @Roles('admin', 'leader', 'staff')
  @ApiOperation({ summary: '更新供应商状态（停用/黑名单）' })
  async updateStatus(
    @Param('id') id: string,
    @Query('status') status: 'DISABLED' | 'BLACKLIST',
    @Body() dto: UpdateSupplierStatusDto,
    @Request() req: any,
  ) {
    // 运行时枚举校验：@Query 无 class-validator 校验，非法值会让 Prisma 抛 500。
    if (status !== 'DISABLED' && status !== 'BLACKLIST') {
      throw new BadRequestException({ error: 'status 仅可为 DISABLED 或 BLACKLIST', code: 'INVALID_STATUS' });
    }
    return this.supplierService.updateStatus(id, status, dto.reason, req.user?.sub);
  }

  @Post(':id/restore')
  @UseGuards(SupplierScopeGuard)
  @Roles('admin', 'leader', 'staff')
  @ApiOperation({ summary: '恢复/解禁供应商（停用或黑名单 → 已入库；一律须填理由留痕）' })
  async restoreStatus(@Param('id') id: string, @Body() body: { reason?: string }, @Request() req: any) {
    return this.supplierService.restoreStatus(id, req.user?.sub, body?.reason);
  }

  @Post(':id/reactivate')
  @UseGuards(SupplierScopeGuard)
  @Roles('admin') // 复活被拒申请属注册审批链路，同收紧
  @ApiOperation({ summary: '复活被拒绝的供应商（REJECTED → PENDING）' })
  async reactivate(@Param('id') id: string, @Request() req: any) {
    return this.supplierService.reactivate(id, req.user?.sub);
  }

  @Post(':id/resubmit')
  @UseGuards(SupplierScopeGuard)
  @Roles('supplier') // 供应商补正后重新提交（RETURNED → PENDING）；归属校验在 service 内
  @ApiOperation({ summary: '供应商补正后重新提交（RETURNED → PENDING）' })
  async resubmit(@Param('id') id: string, @Body() body: { note?: string }, @Request() req: any) {
    return this.supplierService.resubmit(id, req.user.sub, body?.note);
  }

  @Get(':id/changes')
  @UseGuards(OwnerGuard, SupplierScopeGuard)
  @Roles('admin', 'leader', 'staff', 'supplier') // 杜绝 bid_expert/mall 越权读他企变更（含 oldValue/newValue PII）
  @ApiOperation({ summary: '变更记录列表' })
  async listChanges(@Param('id') id: string) {
    return this.supplierService.listChanges(id);
  }

  @Post(':id/changes')
  @UseGuards(OwnerGuard, SupplierScopeGuard)
  @Roles('admin', 'leader', 'staff', 'supplier')
  @ApiOperation({ summary: '提交变更申请' })
  async createChangeRequest(@Param('id') id: string, @Body() dto: CreateChangeRequestDto, @Request() req: any) {
    return this.supplierService.createChangeRequest(id, req.user.sub, dto);
  }

  @Post('changes/:changeId/approve')
  @UseGuards(SupplierChangeScopeGuard)
  @Roles('admin', 'leader', 'staff')
  @ApiOperation({ summary: '审核变更通过' })
  async approveChange(@Param('changeId') changeId: string, @Request() req: any) {
    return this.supplierService.approveChange(changeId, req.user.sub);
  }

  @Post('changes/:changeId/reject')
  @UseGuards(SupplierChangeScopeGuard)
  @Roles('admin', 'leader', 'staff')
  @ApiOperation({ summary: '拒绝变更' })
  async rejectChange(@Param('changeId') changeId: string, @Body() dto: ApproveChangeDto, @Request() req: any) {
    return this.supplierService.rejectChange(changeId, req.user.sub, dto.rejectReason ?? '');
  }

  @Get(':id/qualifications')
  @UseGuards(OwnerGuard, SupplierScopeGuard)
  @Roles('admin', 'leader', 'staff', 'supplier') // 资质记录含 fileUrl（身份证/营业执照），杜绝跨角色读取
  @ApiOperation({ summary: '资质材料列表' })
  async listQualifications(@Param('id') id: string) {
    return this.supplierService.listQualifications(id);
  }

  @Post(':id/qualifications')
  @UseGuards(OwnerGuard, SupplierScopeGuard)
  @Roles('admin', 'leader', 'staff', 'supplier')
  @ApiOperation({ summary: '上传资质材料（supplier 仅本企业；他角色须采购侧）' })
  async addQualification(@Param('id') id: string, @Body() dto: CreateQualificationDto, @Request() req: any) {
    if (req.user.role === 'supplier') {
      const supplier = await this.prisma.supplier.findUnique({ where: { userId: req.user.sub } });
      if (!supplier || supplier.id !== id) {
        // 抛真实 403，而非 HTTP200+body403，使前端拦截器能统一捕获。
        throw new ForbiddenException({ error: '只能上传自己的资质材料', code: 'FORBIDDEN' });
      }
    }
    return this.supplierService.addQualification(id, dto);
  }

  @Delete(':id/qualifications/:qid')
  @UseGuards(OwnerGuard, SupplierScopeGuard)
  @Roles('admin', 'leader', 'staff', 'supplier')
  @ApiOperation({ summary: '删除资质材料（supplier 仅本企业；他角色须采购侧）' })
  async deleteQualification(@Param('id') id: string, @Param('qid') qid: string) {
    return this.supplierService.deleteQualification(id, qid);
  }

  @Get(':id/evaluation-projects')
  @UseGuards(SupplierScopeGuard)
  @Roles('admin', 'leader', 'staff')
  @ApiOperation({ summary: '供应商真实参评项目列表（BidSupplier 实数据 + 评标结果对照；评价「关联项目」下拉数据源）' })
  async listEvaluationProjects(@Param('id') id: string) {
    return this.supplierService.listEvaluationProjects(id);
  }

  @Get(':id/evaluations')
  @UseGuards(SupplierScopeGuard)
  @Roles('admin', 'leader', 'staff') // 补角色白名单，防 bid_expert/mall 读他企评价
  @ApiOperation({ summary: '评价记录列表（关联项目附项目名）' })
  async listEvaluations(@Param('id') id: string) {
    return this.supplierService.listEvaluations(id);
  }

  @Post(':id/evaluations')
  @UseGuards(SupplierScopeGuard)
  @Roles('admin', 'leader', 'staff')
  @ApiOperation({ summary: '发起评价（采购侧角色；supplier 角色禁止评价，杜绝自评刷分）' })
  async createEvaluation(@Param('id') id: string, @Body() dto: CreateEvaluationDto, @Request() req: any) {
    return this.supplierService.createEvaluation(id, req.user.sub, dto, req.user.role);
  }

  @Get(':id/portrait')
  @UseGuards(SupplierScopeGuard)
  @Roles('admin', 'leader', 'staff') // 补角色白名单，防跨角色读他企画像
  @ApiOperation({ summary: '供应商画像' })
  async getPortrait(@Param('id') id: string) {
    return this.supplierService.getSupplierPortrait(id);
  }

  // CTS A-213/215/216 投标人信息资源库
  @Post(':id/blacklist')
  @UseGuards(SupplierScopeGuard)
  @Roles('admin', 'leader')
  @ApiOperation({ summary: 'CTS A-215 拉入黑名单（原因必填，通知供应商）' })
  async blacklist(@Param('id') id: string, @Body() body: { reason: string }, @Request() req: any) {
    return this.supplierService.blacklistSupplier(id, body.reason, req.user);
  }

  @Post(':id/unblacklist')
  @UseGuards(SupplierScopeGuard)
  @Roles('admin', 'leader')
  @ApiOperation({ summary: 'CTS A-215 解除黑名单（恢复入库，解除原因必填）' })
  async unblacklist(@Param('id') id: string, @Body() body: { reason: string }, @Request() req: any) {
    return this.supplierService.unblacklistSupplier(id, body.reason, req.user);
  }

  @Post(':id/records')
  @UseGuards(SupplierScopeGuard)
  @Roles('admin', 'leader', 'staff')
  @ApiOperation({ summary: 'CTS A-213 录入奖惩记录' })
  async addRecord(@Param('id') id: string, @Body() dto: AddSupplierRecordDto) {
    return this.supplierService.addSupplierRecord(id, dto);
  }

  @Get(':id/records')
  @UseGuards(SupplierScopeGuard)
  @Roles('admin', 'leader', 'staff')
  @ApiOperation({ summary: 'CTS A-213 奖惩记录列表（?recordType=reward|punishment）' })
  async listRecords(@Param('id') id: string, @Query('recordType') recordType?: string) {
    return this.supplierService.listSupplierRecords(id, recordType);
  }

  @Patch('contacts/:contactId/personnel')
  @Roles('admin', 'leader', 'staff')
  @ApiOperation({ summary: 'CTS A-216 标注联系人人员类别/执业证书' })
  async updateContactPersonnel(@Param('contactId') contactId: string, @Body() dto: UpdateContactPersonnelDto) {
    return this.supplierService.updateContactPersonnel(contactId, dto);
  }

  @Get(':id/timeline')
  @UseGuards(SupplierScopeGuard)
  @Roles('admin', 'leader', 'staff')
  @ApiOperation({ summary: '供应商生命周期时间线' })
  async getTimeline(@Param('id') id: string, @Request() req: any) {
    return this.supplierService.getSupplierTimeline(id, req.user);
  }

  @Patch(':id/tags')
  @UseGuards(SupplierScopeGuard)
  @Roles('admin', 'leader', 'staff')
  @ApiOperation({ summary: '管理员修改供应商业务标签（直接生效，不走变更审批）' })
  async updateTags(@Param('id') id: string, @Body() body: { tags: string[] }, @Request() req: any) {
    return this.supplierService.updateTags(id, body.tags, req.user?.sub);
  }

  @Post(':id/favorite')
  @UseGuards(SupplierScopeGuard)
  @Roles('admin', 'leader', 'staff')
  @ApiOperation({ summary: '切换供应商收藏' })
  async toggleFavorite(@Param('id') id: string, @Request() req: any) {
    return this.supplierService.toggleFavorite(id, req.user?.sub);
  }

  @Get(':id/communications')
  @UseGuards(SupplierScopeGuard)
  @Roles('admin', 'leader', 'staff')
  @ApiOperation({ summary: '供应商沟通记录' })
  async getCommunications(@Param('id') id: string) {
    return this.supplierService.getSupplierCommunications(id);
  }

  @Get(':id/documents')
  @UseGuards(SupplierScopeGuard)
  @Roles('admin', 'leader', 'staff')
  @ApiOperation({ summary: '供应商文件档案列表' })
  async listDocuments(@Param('id') id: string) {
    return this.supplierService.listDocuments(id);
  }

  @Post(':id/documents')
  @Roles('admin', 'leader', 'staff')
  @ApiOperation({ summary: '上传供应商文件' })
  async uploadDocument(@Param('id') id: string, @Body() body: { type: string; name: string; fileUrl: string; fileSize?: number; note?: string }, @Request() req: any) {
    return this.supplierService.uploadDocument(id, body, req.user?.sub);
  }

  @Delete(':id/documents/:docId')
  @Roles('admin', 'leader', 'staff')
  @ApiOperation({ summary: '删除供应商文件' })
  async deleteDocument(@Param('id') id: string, @Param('docId') docId: string) {
    return this.supplierService.deleteDocument(id, docId);
  }
}
