import { Controller, Get, Post, Put, Patch, Delete, Body, Param, Query, Request, Res, UseInterceptors, UploadedFiles, ForbiddenException, BadRequestException, ConflictException } from '@nestjs/common';
import { ApiOperation } from '@nestjs/swagger';
import { FileFieldsInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import { SupplierPortalService, type DecryptUploadFile } from './supplier-portal.service';
import { createDiskUploadStorage, unlinkQuietly } from '../common/upload-tmp.util';
import { TenderClarificationService } from '../tender-clarification/tender-clarification.service';
import { AskClarificationDto } from '../tender-clarification/dto/ask-clarification.dto';
import { BidDocumentService } from '../announcement/bid-document.service';
import { AnnouncementService } from '../announcement/announcement.service';
import { CreateContactDto } from '../supplier/dto/create-contact.dto';
import { UpdateContactDto } from '../supplier/dto/update-contact.dto';
import { CreateQualificationDto } from '../supplier/dto/create-qualification.dto';
import { CreateChangeRequestDto } from '../supplier/dto/create-change-request.dto';
import { ConvertToRegularDto } from './dto/convert-to-regular.dto';
import { SaveBidDraftDto, SubmitBidDto, SignReceiptDto } from './dto/bid-submission.dto';
import { OpeningConfirmDto } from './dto/opening-confirm.dto';
import { SubmitQuoteDto } from './dto/submit-quote.dto';
import type { EnvelopeRole } from '@water-erp/ukey';
import { ReactivateDto } from './dto/reactivate.dto';
import { ClarificationReplyDraftDto, SubmitClarificationReplyDto } from './dto/clarification-reply.dto';
import { Public } from '../common/decorators/public.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { ObjectionService } from './objection.service';
import { CreateObjectionDto } from './dto/create-objection.dto';
import { PrequalService } from '../prequal/prequal.service';
import { FrameworkService } from '../framework/framework.service';
import { PerformanceService } from '../performance/performance.service';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationService } from '../notification/notification.service';
import { SupplierLinkService } from '../supplier/supplier-link.service';
import { ApplyCompanyLinkDto, ApplyCompanyLinkLeaveDto } from '../supplier/dto/company-link.dto';
import { getClientIp } from '../common/client-ip.util';
import { ConfirmIntentDto } from './dto/confirm-intent.dto';
import { SupplierQualificationClauseService } from './qualification-clause.service';

@Controller('supplier-portal')
@Roles('supplier')
export class SupplierPortalController {
  constructor(
    private portalService: SupplierPortalService,
    private prisma: PrismaService,
    private bidDocumentService: BidDocumentService,
    private announcementService: AnnouncementService,
    private clarifications: TenderClarificationService,
    private objectionService: ObjectionService,
    private prequalService: PrequalService,
    private frameworkService: FrameworkService,
    private performanceService: PerformanceService,
    private notificationService: NotificationService,
    private linkService: SupplierLinkService,
    private portalQualificationService: SupplierQualificationClauseService,
  ) {}

  private async getSupplierId(userId: string): Promise<string> {
    const supplier = await this.prisma.supplier.findUnique({
      where: { userId },
      select: { id: true },
    });
    if (!supplier) throw new BadRequestException({ error: '供应商信息不存在', code: 'SUPPLIER_NOT_FOUND' });
    return supplier.id;
  }

  // Profile

  
  /** W11-①（A-101）：取投标回执待签负载（canonical 字符串供 U盾签名） */
  @Get('bid-submissions/:submissionId/receipt-payload')
  @ApiOperation({ summary: '获取投标回执待签负载' })
  async getReceiptPayload(@Param('submissionId') submissionId: string, @Request() req: any) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.portalService.getReceiptPayloadFor(submissionId, supplierId);
  }

  /** W11-①（A-101）：提交回执签名（服务端验签存档，幂等；dual-v3 P7 强签走 operationId+signP7） */
  @Post('bid-submissions/:submissionId/receipt-signature')
  @ApiOperation({ summary: '提交投标回执签名' })
  async signReceipt(@Param('submissionId') submissionId: string, @Body() body: SignReceiptDto, @Request() req: any) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.portalService.signSubmissionReceipt(submissionId, supplierId, body?.signature ?? '', body);
  }

  /** W11-①（A-101）：回执重验签——对存档签名负载只读复验，供核验面板显示结论徽标 */
  @Get('bid-submissions/:submissionId/receipt-verify')
  @ApiOperation({ summary: '投标回执验签' })
  async verifyReceipt(@Param('submissionId') submissionId: string, @Request() req: any) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.portalService.verifySubmissionReceipt(submissionId, supplierId);
  }

  @Post('projects/:id/clarifications')
  @ApiOperation({ summary: '供应商提出澄清问题' })
  async askClarification(
    @Param('id') id: string,
    @Body() dto: AskClarificationDto,
    @Request() req: any,
  ) {
    const supplier = await this.prisma.supplier.findUnique({
      where: { userId: req.user.sub },
      select: { id: true, name: true },
    });
    if (!supplier) throw new ForbiddenException('非供应商账号');
    return this.clarifications.askQuestion(id, supplier, dto);
  }

  /** A-85/A-86：下载澄清文件（下载即回执） */
  @Post('projects/:id/clarification-docs/:docId/download')
  @ApiOperation({ summary: '下载澄清文件' })
  async downloadClarificationDoc(
    @Param('id') id: string,
    @Param('docId') docId: string,
    @Request() req: any,
  ) {
    const supplier = await this.prisma.supplier.findUnique({
      where: { userId: req.user.sub },
      select: { id: true, name: true },
    });
    if (!supplier) throw new ForbiddenException('非供应商账号');
    return this.clarifications.downloadDoc(id, docId, supplier);
  }

  /** 供应商视角的澄清问答与澄清文件列表。 */
  @Get('projects/:id/clarifications')
  @ApiOperation({ summary: '供应商澄清问答列表' })
  async listClarifications(@Param('id') id: string, @Request() req: any) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.clarifications.listForSupplier(id, supplierId);
  }

  // A-143：评标澄清在线答复（编辑+附件+SM2 电子签名）

  /** 寻址本司的评标澄清列表（仅本人可见；EVALUATING 可答，ARCHIVED 只读） */
  @Get('projects/:id/bid-clarifications')
  @ApiOperation({ summary: '评标澄清列表（寻址本司）' })
  async listBidClarifications(@Param('id') id: string, @Request() req: any) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.portalService.listBidClarificationsForSupplier(id, supplierId);
  }

  /** 取待签 canonical 串（前端 U盾直接对此串签名；无状态） */
  @Post('projects/:id/bid-clarifications/:cid/reply-payload')
  @ApiOperation({ summary: '评标澄清答复待签负载' })
  async getClarificationReplyPayload(
    @Param('id') id: string, @Param('cid') cid: string,
    @Body() dto: ClarificationReplyDraftDto, @Request() req: any,
  ) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.portalService.getClarificationReplyPayload(id, cid, supplierId, req.user, dto);
  }

  /** 提交签名答复（服务端重算 canonical + SM2 验签 + 归档 + WS） */
  @Post('projects/:id/bid-clarifications/:cid/reply')
  @ApiOperation({ summary: '提交评标澄清答复' })
  async submitClarificationReply(
    @Param('id') id: string, @Param('cid') cid: string,
    @Body() dto: SubmitClarificationReplyDto, @Request() req: any,
  ) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.portalService.submitClarificationReply(id, cid, supplierId, req.user, dto);
  }

  @Get('profile')
  @ApiOperation({ summary: '供应商个人资料' })
  async getProfile(@Request() req: any) {
    return this.portalService.getMyProfile(req.user.sub);
  }

  @Get('status')
  @ApiOperation({ summary: '供应商账户状态' })
  async getStatus(@Request() req: any) {
    return this.portalService.getMyStatus(req.user.sub);
  }

  @Get('dashboard-stats')
  @ApiOperation({ summary: '供应商工作台统计' })
  async getDashboardStats(@Request() req: any) {
    return this.portalService.getDashboardStats(req.user.sub);
  }

  // CA 证书绑定（双信封 v2：DN↔企业名校验）

  // 管理方加密证书公钥公开端点（投递端取用；类级 @Roles('supplier') 已覆盖）
  @Get('admin-cert')
  @ApiOperation({ summary: '管理方加密证书公钥' })
  async getAdminCert() {
    return this.portalService.getActiveAdminCert();
  }

  @Get('profile/cert')
  @ApiOperation({ summary: '我的证书列表' })
  async listMyCerts(@Request() req: any) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.portalService.listMyCerts(supplierId);
  }

  /** 绑定 PoP 挑战：下发一次性 nonce（Redis 300s TTL），客户端 adapter.sign 后随绑定请求回传 */
  @Get('profile/cert/challenge')
  @ApiOperation({ summary: '证书绑定挑战（nonce）' })
  async issueCertBindChallenge(@Request() req: any) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.portalService.issueCertBindChallenge(supplierId);
  }

  @Post('profile/cert')
  @ApiOperation({ summary: '绑定数字证书' })
  async bindCert(
    @Request() req: any,
    @Body() body: {
      certSn?: string; certDn?: string; publicKey?: string; alg?: string; notBefore?: string; expiresAt?: string;
      rawCert?: string; popNonce?: string; popSignature?: string;
    },
  ) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.portalService.bindCert(supplierId, body);
  }

  @Delete('profile/cert/:id')
  @ApiOperation({ summary: '撤销数字证书' })
  async revokeCert(@Request() req: any, @Param('id') id: string) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.portalService.revokeCert(supplierId, id);
  }

  // Contacts

  @Get('contacts')
  @ApiOperation({ summary: '联系人列表' })
  async listContacts(@Request() req: any) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.portalService.listContacts(supplierId);
  }

  @Post('contacts')
  @ApiOperation({ summary: '新增联系人' })
  async addContact(@Request() req: any, @Body() dto: CreateContactDto) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.portalService.addContact(supplierId, dto);
  }

  @Put('contacts/:contactId')
  @ApiOperation({ summary: '更新联系人' })
  async updateContact(
    @Request() req: any,
    @Param('contactId') contactId: string,
    @Body() dto: UpdateContactDto,
  ) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.portalService.updateContact(supplierId, contactId, dto);
  }

  @Delete('contacts/:contactId')
  @ApiOperation({ summary: '删除联系人' })
  async deleteContact(@Request() req: any, @Param('contactId') contactId: string) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.portalService.deleteContact(supplierId, contactId);
  }

  // Qualifications

  @Get('qualifications')
  @ApiOperation({ summary: '资质列表' })
  async listQualifications(@Request() req: any) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.portalService.listQualifications(supplierId);
  }

  @Post('qualifications')
  @ApiOperation({ summary: '新增资质' })
  async addQualification(@Request() req: any, @Body() dto: CreateQualificationDto) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.portalService.addQualification(supplierId, dto);
  }

  @Delete('qualifications/:qualificationId')
  @ApiOperation({ summary: '删除资质' })
  async deleteQualification(@Request() req: any, @Param('qualificationId') qualificationId: string) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.portalService.deleteQualification(supplierId, qualificationId);
  }

  // Change Requests

  @Get('change-records')
  @ApiOperation({ summary: '变更记录列表' })
  async listChangeRecords(@Request() req: any) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.portalService.listChangeRecords(supplierId);
  }

  @Post('change-requests')
  @ApiOperation({ summary: '提交变更申请' })
  async createChangeRequest(@Request() req: any, @Body() dto: CreateChangeRequestDto) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.portalService.createChangeRequest(supplierId, req.user.sub, dto);
  }

  @Post('convert-request')
  @ApiOperation({ summary: '临时转正式申请' })
  async convertToRegular(@Request() req: any, @Body() dto: ConvertToRegularDto) {
    return this.portalService.convertToRegular(req.user.sub, dto);
  }

  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @Post('reactivate')
  @ApiOperation({ summary: '重新激活临时账号（公开）' })
  @Public()
  async reactivate(@Body() dto: ReactivateDto) {
    return this.portalService.reactivateTemporary(dto);
  }

  // C6：异议/投诉（GB/T 43711 4.2.2 供应商在线提交）

  @Get('objections')
  @ApiOperation({ summary: '我的异议列表' })
  async listMyObjections(
    @Request() req: any,
    @Query() q: { page?: string; pageSize?: string; status?: string },
  ) {
    const supplierId = await this.getSupplierId(req.user.sub);
    // 非数字/NaN 一律回退默认（Number('abc')=NaN 会穿透 Math.max/min 钳制成 Prisma 500）
    const toInt = (raw: string | undefined): number | undefined => {
      if (!raw) return undefined;
      const n = Number(raw);
      return Number.isFinite(n) ? Math.trunc(n) : undefined;
    };
    return this.objectionService.listMine(supplierId, {
      page: toInt(q.page),
      pageSize: toInt(q.pageSize),
      status: q.status && q.status !== 'all' ? q.status : undefined,
    });
  }

  @Post('objections')
  @ApiOperation({ summary: '提交异议' })
  async createObjection(@Request() req: any, @Body() dto: CreateObjectionDto) { // P3-6：DTO 化（whitelist 生效，attachments 结构白名单）
    const supplier = await this.prisma.supplier.findUnique({
      where: { userId: req.user.sub },
      select: { id: true, name: true, userId: true },
    });
    if (!supplier) throw new BadRequestException({ error: '供应商信息不存在', code: 'SUPPLIER_NOT_FOUND' });
    return this.objectionService.create(dto, supplier);
  }

  // B3：资格预审（GB/T 43711 7.2.3 供应商侧）

  @Get('prequals')
  @ApiOperation({ summary: '资格预审列表' })
  async listPrequals(@Request() req: any) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.prequalService.listForSupplier(supplierId);
  }

  @Post('prequals/:id/apply')
  @ApiOperation({ summary: '资格预审报名' })
  async applyPrequal(@Request() req: any, @Param('id') id: string, @Body() dto: { note?: string }) {
    const supplier = await this.prisma.supplier.findUnique({
      where: { userId: req.user.sub },
      select: { id: true, name: true, userId: true },
    });
    if (!supplier) throw new BadRequestException({ error: '供应商信息不存在', code: 'SUPPLIER_NOT_FOUND' });
    return this.prequalService.apply(id, supplier, dto.note);
  }

  // E1（第 9.2 条）：供应商满意度简表

  // B4：我的框架协议（GB/T 43711 附录 D 供应商侧）

  @Get('framework-agreements')
  @ApiOperation({ summary: '我的框架协议' })
  async myFrameworks(@Request() req: any) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.frameworkService.listForSupplier(supplierId);
  }

  // C3：我的合同（GB/T 43711 7.5.4/7.6 供应商侧）

  @Get('contracts')
  @ApiOperation({ summary: '我的合同' })
  async myContracts(@Request() req: any) {
    const supplierId = await this.getSupplierId(req.user.sub);
    const contracts = await this.prisma.contract.findMany({
      where: {
        supplierId,
        status: { in: ['approved_for_signing', 'signed', 'performing', 'accepted', 'terminated'] },
      },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        contractCode: true,
        projectCode: true,
        companyName: true, // 转主体业绩预填客户名（采购人=归属公司）
        contractType: true,
        status: true,
        amount: true,
        signedAt: true,
        signedAssetId: true,
        createdAt: true,
        fulfillments: {
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            contractId: true,
            type: true,
            title: true,
            dueDate: true,
            doneDate: true,
            amount: true,
            status: true,
            proofAssetId: true,
            note: true,
            createdAt: true,
            updatedAt: true,
          },
        },
      },
    });
    // 履约证明文件名（2026-10-30 转主体业绩用）：ContractFulfillment 无 proofAsset 关系
    // （裸 proofAssetId 列），此处批量反查补 proofAsset 元数据——业绩证明文件列表需真实文件名
    const proofIds = [...new Set(contracts.flatMap(c => c.fulfillments.map(f => f.proofAssetId).filter((v): v is string => !!v)))];
    const proofAssets = proofIds.length
      ? await this.prisma.fileAsset.findMany({
        where: { id: { in: proofIds } },
        select: { id: true, originalName: true },
      })
      : [];
    const proofNameOf = new Map(proofAssets.map(a => [a.id, a.originalName]));
    // 防存量脏数据：待签署状态绝不暴露已预挂的签署件/签署时间。
    return contracts.map((contract) => contract.status === 'approved_for_signing'
      ? { ...contract, signedAt: null, signedAssetId: null, fulfillments: [] }
      : {
        ...contract,
        fulfillments: contract.fulfillments.map(f => ({
          ...f,
          proofAsset: f.proofAssetId ? { id: f.proofAssetId, originalName: proofNameOf.get(f.proofAssetId) ?? null } : null,
        })),
      });
  }

  /** 供应商上传履约/验收证明（先走 /upload 拿 fileAssetId，再挂到履行节点） */
  @Post('contracts/:id/fulfillments/:fid/proof')
  @ApiOperation({ summary: '上传履约证明' })
  async attachFulfillmentProof(@Request() req: any, @Param('id') id: string, @Param('fid') fid: string, @Body() dto: { proofAssetId: string }) {
    return this.portalService.attachContractFulfillmentProof(req.user.sub, id, fid, dto.proofAssetId);
  }

  // Evaluations

  @Get('evaluations')
  @ApiOperation({ summary: '我的评价' })
  async listEvaluations(@Request() req: any) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.portalService.listMyEvaluations(supplierId);
  }

  @Get('evaluation-stats')
  @ApiOperation({ summary: '评价统计' })
  async getEvaluationStats(@Request() req: any) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.portalService.getEvaluationStats(supplierId);
  }

  // Bid Projects (投标机会)

  @Get('bid-projects')
  @ApiOperation({ summary: '投标机会列表' })
  async listBidProjects(
    @Request() req: any,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
    @Query('search') search?: string,
    @Query('scope') scope?: string,
  ) {
    const supplierId = await this.getSupplierId(req.user.sub).catch(() => undefined);
    return this.portalService.listBidProjects(
      page ? parseInt(page, 10) : 1,
      pageSize ? parseInt(pageSize, 10) : 20,
      { search, scope },
      supplierId,
    );
  }

  @Get('bid-projects/:id')
  @ApiOperation({ summary: '投标机会详情' })
  async getBidProject(@Request() req: any, @Param('id') id: string) {
    return this.portalService.getBidProject(id, await this.getSupplierId(req.user?.sub));
  }

  // 资格条件条款（2026-12-11 资格条款流转）：拟参与「逐条确认」的数据面——条款取公告确认稿
  @Get('bid-projects/:id/qualification-clauses')
  @ApiOperation({ summary: '拟参与·资格条件条款（公告确认稿）' })
  async getQualificationClauses(@Request() req: any, @Param('id') id: string) {
    const supplierId = await this.getSupplierId(req.user?.sub);
    const set = await this.portalQualificationService.resolveClausesForSupplier(supplierId, id);
    return { announcementId: set?.announcementId ?? null, clauses: set?.clauses ?? [] };
  }

  // AI 检验只作提示：模型不可用或回的不合格，一律回 degraded，由供应商自行逐条核对——不阻断拟参与
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  @Post('bid-projects/:id/qualification-clauses/check')
  @ApiOperation({ summary: '拟参与·资格条件条款 AI 检验（失败降级）' })
  async checkQualificationClauses(@Request() req: any, @Param('id') id: string) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.portalQualificationService.checkClauses(supplierId, id);
  }

  // 确认参与意向（2026-11-12 履约闭环）：仅公开项目；幂等；开标前 24 小时前可取消（2026-12-11）
  // 公告带资格条件条款时，首次确认须带逐条勾选（2026-12-11）；不带 body 的旧调用照旧可用
  @Post('bid-projects/:id/confirm-intent')
  @ApiOperation({ summary: '确认参与（公告带资格条件条款时须带逐条勾选）' })
  async confirmBidIntent(@Request() req: any, @Param('id') id: string, @Body() body: ConfirmIntentDto) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.portalService.confirmBidIntent(supplierId, id, getClientIp(req), body?.clauseAcks);
  }

  @Post('bid-projects/:id/cancel-intent')
  @ApiOperation({ summary: '取消参与（开标前 24 小时前、未投递）' })
  async cancelBidIntent(@Request() req: any, @Param('id') id: string) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.portalService.cancelBidIntent(supplierId, id);
  }

  @Get('bid-projects/:id/overview')
  @ApiOperation({ summary: '投标机会概览' })
  async getBidProjectOverview(@Request() req: any, @Param('id') id: string) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.portalService.getBidProjectOverview(id, supplierId);
  }

  @Get('bid-projects/:id/my-outcome')
  @ApiOperation({ summary: '已完结项目的我的结果（详情页结果卡：中标/已投递未中标/流标 + 金额；进行中 outcome=null）' })
  async getMyProjectOutcome(@Request() req: any, @Param('id') id: string) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.portalService.getMyOutcome(supplierId, id);
  }

  @Get('bid-projects/:id/bid-document')
  @ApiOperation({ summary: '采购文件信息' })
  async getBidProjectDocument(@Request() req: any, @Param('id') id: string) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.portalService.getBidProjectDocument(id, supplierId);
  }

  @Get('bid-projects/:id/negotiation-files')
  @ApiOperation({ summary: '谈判采购文件列表' })
  async getNegotiationFiles(@Request() req: any, @Param('id') id: string) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.portalService.getNegotiationFiles(id, supplierId);
  }

  // 谈判采购文件逐个下载（PMI 附件 + FileAsset 兼容轨；受邀 + 获取窗口 + 解密密码三闸在服务内）
  @Get('bid-projects/:id/negotiation-files/:fileId/download')
  @ApiOperation({ summary: '下载谈判采购文件' })
  async downloadNegotiationFile(
    @Request() req: any,
    @Param('id') id: string,
    @Param('fileId') fileId: string,
    @Query('password') password: string | undefined,
    @Res() res: any,
  ) {
    const supplierId = await this.getSupplierId(req.user.sub);
    await this.portalService.downloadNegotiationFile(id, fileId, supplierId, res, password);
  }

  // A-87 招标文件要点端点已删（2026-09-29 SUP-P3-03：前后端零消费死代码，详情页 2026-09-11 已拍板移除该板块）

  // Bid Submissions

  @Get('completed-projects')
  @ApiOperation({ summary: '已完成项目列表' })
  async listCompletedProjects(@Request() req: any) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.portalService.listCompletedProjects(supplierId);
  }

  @Get('bid-submissions')
  @ApiOperation({ summary: '我的投标记录（默认全阶段——异议页口径；includeFinished=false 排除已归档/流标，供「进行中」视图防与已完成双列）' })
  async listBidSubmissions(@Request() req: any, @Query('includeFinished') includeFinished?: string) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.portalService.getMySubmissions(supplierId, {
      includeFinished: includeFinished !== 'false',
    });
  }

  @Get('bid-submissions/:projectId')
  @ApiOperation({ summary: '投标记录详情' })
  async getBidSubmission(@Request() req: any, @Param('projectId') projectId: string) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.portalService.getSubmission(supplierId, projectId);
  }

  // A-94：草稿/递交 body 由 DTO 做 class-validator 格式校验（whitelist 防字段注入/剥落见 dto 注释）
  @Post('bid-submissions/:projectId/draft')
  @ApiOperation({ summary: '保存投标草稿' })
  async saveBidDraft(
    @Request() req: any,
    @Param('projectId') projectId: string,
    @Body() dto: SaveBidDraftDto,
  ) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.portalService.saveBidDraft(supplierId, projectId, dto);
  }

  /** A-88：删除未递交的投标草稿（已提交走撤回） */
  @Delete('bid-submissions/:projectId/draft')
  @ApiOperation({ summary: '删除投标草稿' })
  async deleteBidDraft(@Request() req: any, @Param('projectId') projectId: string) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.portalService.deleteBidDraft(supplierId, projectId);
  }

  // A-94：递交在草稿字段之上增加双信封 v2 信封与证书签名（服务层验签）
  @Post('bid-submissions/:projectId/submit')
  @ApiOperation({ summary: '投递标书／响应文件' })
  async submitBid(
    @Request() req: any,
    @Param('projectId') projectId: string,
    @Body() dto: SubmitBidDto,
  ) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.portalService.submitBid(supplierId, projectId, dto, getClientIp(req));
  }

  @Post('bid-submissions/:submissionId/withdraw')
  @ApiOperation({ summary: '撤回投标' })
  async withdrawSubmission(@Request() req: any, @Param('submissionId') submissionId: string) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.portalService.withdrawSubmission(supplierId, submissionId);
  }

  // 双信封 v2 开标解密（供应商解内层）

  /** 取开标解密包：C_inner 下载凭证 + K_self + sealedFields + 窗口状态（记 packageFetchedAt 归因锚点） */
  @Get('bid-submissions/:projectId/opening-package')
  @ApiOperation({ summary: '获取开标解密包' })
  async getOpeningPackage(@Request() req: any, @Param('projectId') projectId: string) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.portalService.getOpeningPackage(supplierId, projectId);
  }

  /** dual-v3 补传锚点下发（阶段2.5 T1）——roles 明文哈希+sealedFields 自版本快照 */
  /** dual-v3 补传（阶段2.5 T2）：六闸+CAS 版本推进+解密状态重置 */
  @Post('bid-submissions/:projectId/reupload-v3')
  @ApiOperation({ summary: '补传标书／响应文件（双信封）' })
  @Roles('supplier')
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  async reuploadV3(@Param('projectId') projectId: string, @Body() body: { operationId?: string; signatureFormat?: string; signP7?: string; baseRevision?: number }, @Request() req: any) {
    const supplierId = await this.getSupplierId(req.user.sub);
    if (!body?.operationId || body?.signatureFormat !== 'scca-pkcs7-base64' || !body?.signP7) {
      throw new BadRequestException({ error: '补传须携带操作标识与盾内 P7 签名，请重试或联系管理员', code: 'BAD_PARAMS' });
    }
    return this.portalService.reuploadBidV3(supplierId, projectId, {
      operationId: body.operationId, signatureFormat: body.signatureFormat, signP7: body.signP7, baseRevision: body.baseRevision,
    });
  }
  @Get('bid-submissions/:projectId/reupload-context')
  @ApiOperation({ summary: '补传上下文（dual-v3 锚点）' })
  async getReuploadContext(@Param('projectId') projectId: string, @Request() req: any) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.portalService.getReuploadContext(supplierId, projectId);
  }

  /** 解密上传：各角色解密明文（file_* 四文件 optional）+ F+nonce 承诺（fieldsJson/nonce）——服务端双闸校验 */
  @Post('bid-submissions/:projectId/decrypt-upload')
  @ApiOperation({ summary: '开标解密上传' })
  @Throttle({ default: { ttl: 60000, limit: 5 } }) // 与新版补传同一档的请求频率限制，防刷拦截路径灌监督日志。
  @UseInterceptors(FileFieldsInterceptor([
    { name: 'file_technical', maxCount: 1 },
    { name: 'file_business', maxCount: 1 },
    { name: 'file_coverLetter', maxCount: 1 },
    { name: 'file_bond', maxCount: 1 },
  // 2026-12-13（P0-2c）：diskStorage 落专属临时目录，消除 20×4×500MB 并发回传内存驻留；finally 立即清理
  ], { storage: createDiskUploadStorage(), limits: { fileSize: 500 * 1024 * 1024 } }))
  async decryptUpload(
    @Request() req: any,
    @Param('projectId') projectId: string,
    @UploadedFiles() uploaded: {
      file_technical?: Express.Multer.File[];
      file_business?: Express.Multer.File[];
      file_coverLetter?: Express.Multer.File[];
      file_bond?: Express.Multer.File[];
    },
    @Body() body: { fieldsJson?: string; nonce?: string },
  ) {
    const FIELD_ROLE_MAP: ReadonlyArray<readonly [string, EnvelopeRole]> = [
      ['file_technical', 'technical'],
      ['file_business', 'business'],
      ['file_coverLetter', 'coverLetter'],
      ['file_bond', 'bond'],
    ];
    const tmpPaths: string[] = [];
    const files: Partial<Record<EnvelopeRole, DecryptUploadFile>> = {};
    for (const [field, role] of FIELD_ROLE_MAP) {
      const f = (uploaded as any)?.[field]?.[0] as (Express.Multer.File & { path?: string }) | undefined;
      if (!f) continue;
      if (f.path) {
        tmpPaths.push(f.path);
        files[role] = { path: f.path, size: f.size, length: f.size };
      } else if (f.buffer) {
        files[role] = f.buffer;
      }
    }
    try {
      const supplierId = await this.getSupplierId(req.user.sub);
      // dual-v3（Task9）：multipart body 附带 P7 解密证明（operationId/signP7/signatureFormat）
      return await this.portalService.decryptUpload(supplierId, projectId, files, body?.fieldsJson ?? '', body?.nonce ?? '', {
        operationId: (body as any)?.operationId,
        signatureFormat: (body as any)?.signatureFormat,
        signP7: (body as any)?.signP7,
      });
    } finally {
      for (const p of tmpPaths) {
        await unlinkQuietly(p);
      }
    }
  }

  // 开标确认（供应商侧）

  @Get('bid-submissions/:projectId/opening-record')
  @ApiOperation({ summary: '我的开标记录' })
  async getMyOpeningRecord(@Request() req: any, @Param('projectId') projectId: string) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.portalService.getMyOpeningRecord(supplierId, projectId);
  }

  @Get('bid-submissions/:projectId/opening-records')
  @ApiOperation({ summary: '开标记录列表' })
  async listOpeningRecords(@Request() req: any, @Param('projectId') projectId: string) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.portalService.listOpeningRecords(supplierId, projectId);
  }

  /** W-A114：取开标确认待签负载（记录待确认，或已确认未签名供补签） */
  @Get('bid-submissions/:projectId/opening-confirm-payload')
  @ApiOperation({ summary: '开标确认待签负载' })
  async getOpeningConfirmPayload(@Request() req: any, @Param('projectId') projectId: string) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.portalService.getOpeningConfirmPayload(supplierId, projectId);
  }

  // A-114：确认/补签单端点双语义（purpose 由记录态派生）——body 签名必填（DTO whitelist 防剥落）
  @Post('bid-submissions/:projectId/opening-confirm')
  @ApiOperation({ summary: '开标确认' })
  async confirmOpening(
    @Request() req: any,
    @Param('projectId') projectId: string,
    @Body() dto: OpeningConfirmDto,
  ) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.portalService.confirmOpening(supplierId, projectId, dto.signature ?? "", dto);
  }

  @Post('bid-submissions/:projectId/opening-dispute')
  @ApiOperation({ summary: '开标异议' })
  async disputeOpening(
    @Request() req: any,
    @Param('projectId') projectId: string,
    @Body() body: { reason: string },
  ) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.portalService.disputeOpening(supplierId, projectId, body.reason);
  }

  // 供应商自有档案（合同/框架协议自建留存）

  @Get('own-archives')
  @ApiOperation({ summary: '我的自有档案（category=contract|framework）' })
  async listOwnArchives(@Request() req: any, @Query('category') category?: 'contract' | 'framework') {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.portalService.listOwnArchives(supplierId, category);
  }

  @Post('own-archives')
  @ApiOperation({ summary: '新增自有档案（上传留存的合同/协议记录）' })
  async createOwnArchive(@Request() req: any, @Body() dto: any) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.portalService.createOwnArchive(supplierId, dto);
  }

  @Patch('own-archives/:id')
  @ApiOperation({ summary: '修改自有档案' })
  async updateOwnArchive(@Request() req: any, @Param('id') id: string, @Body() dto: any) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.portalService.updateOwnArchive(supplierId, id, dto);
  }

  @Delete('own-archives/:id')
  @ApiOperation({ summary: '删除自有档案' })
  async deleteOwnArchive(@Request() req: any, @Param('id') id: string) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.portalService.deleteOwnArchive(supplierId, id);
  }

  // Password

  @Post('change-password')
  @ApiOperation({ summary: '修改密码' })
  async changePassword(
    @Request() req: any,
    @Body() body: { oldPassword: string; newPassword: string },
  ) {
    if (!body.oldPassword || !body.newPassword) {
      throw new BadRequestException({ error: '请填写完整信息', code: 'MISSING_FIELDS' });
    }
    // SUP-P3-09：强度口径与注册轨对齐（≥8 位且含字母与数字）——此前门户自建通道 6 位、
    // 注册轨 8 位字母+数字，同一账号两套强度
    if (body.newPassword.length < 8 || !/[A-Za-z]/.test(body.newPassword) || !/\d/.test(body.newPassword)) {
      throw new BadRequestException({ error: '新密码不少于8位，且须同时包含字母与数字', code: 'INVALID_PASSWORD' });
    }
    return this.portalService.changePassword(req.user.sub, body.oldPassword, body.newPassword);
  }

  /** 公告中心（2026-09-29 spec）：供应商视角——公开公告 ∪ 定向命中本供应商（RESTRICTED） */
  @Get('announcements')
  @ApiOperation({ summary: '供应商公告中心：公开 ∪ 定向命中本供应商（定向公告仅被选供应商可见）' })
  async listAnnouncements(
    @Request() req: any,
    @Query('type') type?: string,
    @Query('search') search?: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
  ) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.announcementService.supplierList(
      { type, search, page: page ? Number(page) : undefined, pageSize: pageSize ? Number(pageSize) : undefined },
      supplierId,
    );
  }

  // 招标文件（加密 + 受控下载）

  @Get('bid-documents/:announcementId')
  @ApiOperation({ summary: '采购文件信息（加密）' })
  async getBidDocument(@Request() req: any, @Param('announcementId') announcementId: string) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.bidDocumentService.getForSupplier(announcementId, supplierId);
  }

  @Post('bid-documents/:announcementId/pay')
  @ApiOperation({ summary: '支付采购文件费用' })
  async payBidDocument(@Request() req: any, @Param('announcementId') announcementId: string, @Body() body: { paymentRef?: string }) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.bidDocumentService.initiatePayment(announcementId, supplierId, body.paymentRef);
  }

  @Get('bid-documents/:announcementId/download')
  @ApiOperation({ summary: '下载采购文件' })
  async downloadBidDocument(@Request() req: any, @Param('announcementId') announcementId: string, @Query('password') password: string | undefined, @Res() res: any) {
    const supplierId = await this.getSupplierId(req.user.sub);
    // W9-②（A-215）：黑名单主体禁止下载招标文件
    const self = await this.prisma.supplier.findUnique({ where: { id: supplierId }, select: { status: true } });
    if (self?.status === 'BLACKLIST') {
      throw new ForbiddenException({ error: '贵单位已被列入黑名单，无法获取采购文件', code: 'SUPPLIER_BLACKLISTED' });
    }
    const { buffer, fileName, mimeType } = await this.bidDocumentService.downloadForSupplier(announcementId, supplierId, password, getClientIp(req));
    res.setHeader('Content-Type', mimeType || 'application/octet-stream');
    res.setHeader('Content-Length', String(buffer.length));
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(fileName)}"`);
    res.end(buffer);
  }

  // A3: 中标通知书签收

  @Get('award-letters')
  @ApiOperation({ summary: '中标通知书列表' })
  async listAwardLetters(@Request() req: any) {
    return this.portalService.listMyAwardLetters(req.user.sub);
  }

  @Post('award-letters/:id/sign')
  @ApiOperation({ summary: '中标通知书签字' })
  async signAwardLetter(
    @Request() req: any,
    @Param('id') id: string,
    @Body() dto: { letterAssetId: string; deliveredAt: string },
  ) {
    return this.portalService.signAwardLetter(req.user.sub, id, dto.letterAssetId, dto.deliveredAt);
  }

  @Post('award-letters/:id/received')
  @ApiOperation({ summary: '确认中标通知书签收' })
  async markAwardLetterReceived(
    @Request() req: any,
    @Param('id') id: string,
    @Body() dto: { letterAssetId: string; deliveredAt: string },
  ) {
    return this.portalService.markAwardLetterReceived(req.user.sub, id, dto.letterAssetId, dto.deliveredAt);
  }

  // P2c: 多轮报价(供应商端)

  @Get('projects/:projectId/my-bid-supplier')
  @ApiOperation({ summary: '我的投标信息' })
  async getMyBidSupplier(@Request() req: any, @Param('projectId') projectId: string) {
    const supplierId = await this.getSupplierId(req.user.sub);
    const bs = await this.prisma.bidSupplier.findFirst({
      where: { projectId, supplierId },
      select: { id: true },
    });
    if (!bs) throw new BadRequestException({ error: '未参与该项目', code: 'NOT_PROJECT_MEMBER' });
    return bs;
  }

  @Get('projects/:projectId/rounds')
  @ApiOperation({ summary: '项目报价轮次列表' })
  async listProjectRounds(@Request() req: any, @Param('projectId') projectId: string) {
    const supplierId = await this.getSupplierId(req.user.sub);
    const member = await this.prisma.bidSupplier.findFirst({
      where: { projectId, supplierId },
      select: { id: true },
    });
    if (!member) throw new ForbiddenException({ error: '未参与该项目', code: 'NOT_PROJECT_MEMBER' });
    return this.prisma.bidRound.findMany({
      where: { projectId },
      orderBy: { roundNo: 'asc' },
      select: { id: true, roundNo: true, roundType: true, status: true, deadline: true },
    });
  }

  @Get('projects/:projectId/my-quotes')
  @ApiOperation({ summary: '我的报价' })
  async getMyQuotes(@Request() req: any, @Param('projectId') projectId: string) {
    const supplierId = await this.getSupplierId(req.user.sub);
    const member = await this.prisma.bidSupplier.findFirst({
      where: { projectId, supplierId },
      select: { id: true },
    });
    if (!member) throw new ForbiddenException({ error: '未参与该项目', code: 'NOT_PROJECT_MEMBER' });
    return this.prisma.bidQuote.findMany({
      where: { bidSupplierId: member.id },
      select: { id: true, roundId: true, quotePrice: true, submittedAt: true, status: true },
      orderBy: { submittedAt: 'desc' },
    });
  }

  @Post('projects/:projectId/rounds/:roundId/quote')
  @ApiOperation({ summary: '提交报价' })
  async submitQuote(@Request() req: any, @Param('projectId') projectId: string, @Param('roundId') roundId: string, @Body() body: SubmitQuoteDto) {
    // SUP-P2-04：DTO 校验（正数+两位小数）后规整，防 0/负数/多位小数入库参与排名
    body.quotePrice = Math.round(body.quotePrice * 100) / 100;
    // 验证供应商属于该项目且属于当前登录用户
    const supplierTableId = await this.getSupplierId(req.user.sub);
    const bidSupplier = await this.prisma.bidSupplier.findFirst({
      where: { id: body.bidSupplierId, projectId, supplierId: supplierTableId },
    });
    if (!bidSupplier) throw new ForbiddenException({ error: '无权报价', code: 'FORBIDDEN' });

    // 项目阶段闸（2026-10-19）：报价仅限开标/评标阶段——轮次忘关不应让已归档/流标
    // 项目仍可落报价（与 createRound 阶段守卫同口径，补齐提交侧镜像）。
    const project = await this.prisma.bidProject.findUnique({ where: { id: projectId }, select: { stage: true } });
    if (!project || (project.stage !== 'OPENING' && project.stage !== 'EVALUATING')) {
      throw new ConflictException({ error: '项目不在可报价阶段', code: 'PROJECT_NOT_ACTIVE' });
    }
    // 结果冻结闸（2026-10-19）：评标结果已生成=最终价已冻结（syncMultiRoundPrices 在生成时
    // 已跑完），迟到的报价永不同步、与结果/中标通知书脱钩——拒绝；如确需新一轮须走
    // 数据修正流程重开结果（结果清零后本闸自然放行）。
    const resultCount = await this.prisma.bidEvaluationResult.count({ where: { projectId } });
    if (resultCount > 0) {
      throw new ConflictException({ error: '评标结果已生成，报价窗口已关闭', code: 'RESULTS_FROZEN' });
    }

    // 验证轮次开放
    const round = await this.prisma.bidRound.findUnique({ where: { id: roundId } });
    if (!round || round.projectId !== projectId) throw new BadRequestException({ error: '轮次不存在', code: 'NOT_FOUND' });
    if (round.status !== 'open') throw new ForbiddenException({ error: '轮次不在开放状态', code: 'ROUND_NOT_OPEN' });
    if (round.deadline && new Date(round.deadline) < new Date()) throw new BadRequestException({ error: '报价已截止', code: 'ROUND_DEADLINE_PASSED' });

    // 校验供应商在轮次合格名单中（legacy 兼容：空数组=不限制）
    if (round.eligibleSupplierIds?.length > 0 && !round.eligibleSupplierIds.includes(body.bidSupplierId)) {
      throw new ForbiddenException({ error: '您不在本轮可参与名单中', code: 'NOT_ELIGIBLE_FOR_ROUND' });
    }
    // 废标供应商不可报价
    if (bidSupplier.bidValidity === 'invalid') {
      throw new ForbiddenException({ error: '已废标，不可报价', code: 'SUPPLIER_DISQUALIFIED' });
    }

    // C4: 严格一报制——try-create-catch（原子操作，消除 TOCTOU 竞态）
    try {
      const quote = await this.prisma.bidQuote.create({
        data: { roundId, bidSupplierId: body.bidSupplierId, quotePrice: body.quotePrice },
      });
      await this.notificationService.resolveActionableForUser(
        req.user.sub,
        'BID_ROUND_OPEN',
        `/bids/${projectId}/round-quote`,
      ).catch(() => {
        // 报价已成功落库；待办清理失败由轮询/运维补偿，不回滚有效报价。
      });
      return quote;
    } catch (e: any) {
      if (e?.code === 'P2002') throw new BadRequestException({ error: '本轮已提交报价，不可修改', code: 'ALREADY_QUOTED' });
      throw e;
    }
  }

  @Get('projects/:projectId/rounds/:roundId/quotes')
  @ApiOperation({ summary: '轮次报价列表（脱敏）' })
  async getRoundQuotes(@Request() req: any, @Param('projectId') projectId: string, @Param('roundId') roundId: string) {
    // 供应商只能看 published/closed 轮次的报价
    const round = await this.prisma.bidRound.findUnique({ where: { id: roundId } });
    if (!round || round.projectId !== projectId) return [];
    if (round.status !== 'published' && round.status !== 'closed') return [];
    const supplierId = await this.getSupplierId(req.user.sub);
    const myBidSupplier = await this.prisma.bidSupplier.findFirst({ where: { projectId, supplierId }, select: { id: true } });
    // P2-2（2026-11-20 全链路审查）：成员闸——原实现非成员不抛错继续返回全量报价（仅身份脱敏），
    // 任意供应商拿 roundId 即可读他人项目全部价格；对照 listProjectRounds/getMyQuotes 同口径收口。
    if (!myBidSupplier) {
      throw new ForbiddenException({ error: '您未参与该项目投标，无权查看报价', code: 'NOT_PROJECT_MEMBER' });
    }
    // M1: 脱敏——非 self 的 bidSupplierId 替换为序号，防止跨轮次关联竞争对手
    const quotes = await this.prisma.bidQuote.findMany({ where: { roundId }, orderBy: { quotePrice: 'asc' } });
    let seq = 0;
    return quotes.map(q => ({
      ...q,
      bidSupplierId: q.bidSupplierId === myBidSupplier.id ? q.bidSupplierId : `competitor_${++seq}`,
    }));
  }

  // ── 公司归属管理（多公司归属 2026-10-16；唯一通道=供应商自主申请）──

  @Get('company-links')
  @ApiOperation({ summary: '我的公司归属列表（主归属+各公司库内状态）' })
  async myCompanyLinks(@Request() req: any) {
    const rows = await this.linkService.myLinks(req.user.sub);
    // HTTP 出参边界：仅暴露供应商可见字段——supplierId / reviewedById / reviewedAt / updatedAt 不出参
    return rows.map((l: any) => ({
      id: l.id,
      companyId: l.companyId,
      companyName: l.companyName,
      status: l.status,
      reviewStage: l.reviewStage,
      note: l.note,
      rejectReason: l.rejectReason,
      isPrimary: l.isPrimary,
      appliedAt: l.appliedAt,
      createdAt: l.createdAt,
    }));
  }

  @Post('company-links/apply')
  @ApiOperation({ summary: '申请加入公司（走该公司三级审批）' })
  async applyCompanyLink(@Body() dto: ApplyCompanyLinkDto, @Request() req: any) {
    return this.linkService.apply(req.user.sub, dto);
  }

  @Post('company-links/apply-leave')
  @ApiOperation({ summary: '申请退库（退出某家已在库公司，同款三级审批；2026-11-10）' })
  async applyCompanyLinkLeave(@Body() dto: ApplyCompanyLinkLeaveDto, @Request() req: any) {
    return this.linkService.applyLeave(req.user.sub, dto);
  }
}
