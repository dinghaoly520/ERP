import { Injectable, BadRequestException, ConflictException, ForbiddenException, Optional, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { evaluateBondCompliance, bidDocumentLabel } from '@water-erp/shared';
import { canonicalJson } from '@water-erp/ukey';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationService } from '../notification/notification.service';
import { BidGateway } from './bid.gateway';
import { stripOpeningConfirmSignature } from '../supplier-portal/opening-confirm-signature.util';
import { openField } from '../common/crypto/field-crypto';
import { CreateOpeningRecordDto } from './dto/create-opening-record.dto';
import { ResolveOpeningDisputeDto } from './dto/resolve-opening-dispute.dto';
import { assertPriceMatchesSealed, assertPeriodMatchesSubmitted } from './opening-record-assert.util';
import { resolveOpeningAmountUnitMap, DUAL_V2_AMOUNT_UNIT } from './opening-amount-unit.util';
import { assertBidProjectNotPastRound } from './bid-past-round.util';
import {
  OpeningFieldDef,
  STATUTORY_OPENING_KEYS,
  resolveOpeningFieldConfig,
  assertValidOpeningFieldConfig,
  sanitizeDraftCustomFields,
} from './opening-field-config.util';

/** A-113：唱标字段配置锁定阶段——开标已开始后改配置会造成既有唱标记录历史列漂移 */
const OPENING_FIELD_CONFIG_LOCKED_STAGES = ['OPENING', 'EVALUATING', 'ARCHIVED'];

/** 开标记录与异议处理。唱标校验共用 opening-record-assert.util。 */
@Injectable()
export class BidOpeningRecordService {
  constructor(
    private prisma: PrismaService,
    private notificationService: NotificationService,
    @Optional() private readonly gateway?: BidGateway,
  ) {}

  private readonly logger = new Logger(BidOpeningRecordService.name);

  // A-114：唱标总表（主持端）——确认签名剥壳为摘要（完整证据走本人视图与文件包）
  async listOpeningRecords(projectId: string) {
    const [records, unitMap] = await Promise.all([
      this.prisma.bidOpeningRecord.findMany({ where: { projectId } }),
      // dual-v2 报价以万元入库——单位标记经单一来源解析（2026-09-14 起主持端/供应商端共用）
      resolveOpeningAmountUnitMap(this.prisma, projectId),
    ]);
    return records.map((r) => ({
      ...r,
      amountUnit: (r.bidSupplierId ? unitMap.get(r.bidSupplierId) : null) ?? null,
      confirmSignature: stripOpeningConfirmSignature(r),
    }));
  }

  /**
   * 唱标预填草稿：聚合项目级质量目标 + 投标提交的报价/工期/质量承诺 + 已有开标记录的保证金状态。
   * 质量承诺口径：优先供应商投递的质量承诺（qualityCommitment），未填写回退项目级
   * qualityRequirement——唱标不再凭空增项。
   * 仅 OPENING 阶段且该供应商解密成功才返回真实数据（canView=true），
   * 保证金凭证（bidBondAssetId）同样仅此时可见，供主持人核对。
   */
  async getOpeningRecordDraft(projectId: string, bidSupplierId: string) {
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { stage: true, qualityRequirement: true, bondRequired: true, bondAmount: true, deadline: true, openingFieldConfig: true },
    });
    // A-113：唱标字段配置随草稿下发（null 配置=默认四字段）；customFields 为既有记录动态字段回读
    const fieldConfig = resolveOpeningFieldConfig(project);
    const empty = { canView: false, amount: null, period: null, qualityTarget: null, bondStatus: null, bidBondAssetId: null, bondNotApplicable: false, bondCompliance: null, customFields: null, customFieldsReadOnly: false, fieldConfig };
    if (!project || project.stage !== 'OPENING') return { ...empty, qualityTarget: project?.qualityRequirement ?? null };

    const bidSupplier = await this.prisma.bidSupplier.findFirst({
      where: { id: bidSupplierId, projectId },
      select: { id: true, decryptStatus: true, supplierId: true, supplierName: true },
    });
    if (!bidSupplier || bidSupplier.decryptStatus !== 'SUCCESS') return empty;

    const submission = bidSupplier.supplierId
      ? await this.prisma.supplierBidSubmission.findUnique({
          where: { supplierId_projectId: { supplierId: bidSupplier.supplierId, projectId } },
          select: { bidPrice: true, decryptedPrice: true, deliveryPeriod: true, bidBondAssetId: true, qualityCommitment: true, envelopeVersion: true, decryptedAssets: true, customFields: true },
        })
      : null;

    const existingRecord = await this.prisma.bidOpeningRecord.findFirst({
      where: { projectId, bidSupplierId },
      select: { bondStatus: true, customFields: true, amountUnit: true },
    });

    // §5.4a：双信封（dual-v2/v3 同轨，对齐 opening-record-assert.util isDualTrack）保证金凭证下发
    // decryptedAssets['bond'] 明文资产（C_outer 密文已被下载端拒收）
    const isDualTrack = submission?.envelopeVersion === 'dual-v2' || submission?.envelopeVersion === 'dual-v3';
    const customFieldsReadOnly = Boolean(
      submission?.envelopeVersion === 'dual-v3'
      && submission.customFields !== null
      && submission.customFields !== undefined,
    );
    const bondAssetId = isDualTrack && submission?.decryptedAssets
      ? ((submission.decryptedAssets as Record<string, unknown>)['bond'] as string | undefined) ?? null
      : (submission?.bidBondAssetId ?? null);

    // A-104：到账台账按（projectId, supplierName 名册自然键）取唯一行，无台账=「未登记到账台账」
    const ledger = project.bondRequired
      ? await this.prisma.bidBondLedger.findUnique({
          where: { projectId_supplierName: { projectId, supplierName: bidSupplier.supplierName } },
        })
      : null;

    return {
      canView: true,
      // bidPrice 入库已密封；此处 canView=true 已保证 decryptStatus==='SUCCESS'，安全拆封。
      // 旧明文数据经 openField legacy 兼容原样返回。
      // 双信封（dual-v2/v3 同轨，2026-11-16 bug#60 评审 P1 补 v3）：报价改指 decryptedPrice
      // （解密上传经 fieldsCommit 承诺验证落库；新轨投递 bidPrice 列恒 null——v3 投递链从不写
      // 密封列，旧读法对真实 v3 行恒显「—」且保存死端）。
      amount: submission
        ? (isDualTrack
            ? (submission.decryptedPrice ?? null)
            : (submission.bidPrice ? openField(submission.bidPrice, process.env.KMS_SECRET!) : null))
        : null,
      // 双信封报价以万元为单位入库（投标表单口径），前端展示须带单位——裸数字会被
      // formatOpeningAmount 当「元」渲染（2026-09-11 实测显示「152.89 元」而非「152.89 万元」）。
      // 单位戳优先（唱标金额单位铁律：读端唯一入口取记录列），记录缺失兜底「万元」。
      amountUnit: isDualTrack ? (existingRecord?.amountUnit ?? '万元') : null,
      period: submission?.deliveryPeriod ?? null,
      qualityTarget: submission?.qualityCommitment || project.qualityRequirement,
      bondStatus: existingRecord?.bondStatus ?? null,
      customFields:
        (existingRecord?.customFields as Record<string, string> | null)
        ?? (submission?.customFields as Record<string, string> | null)
        ?? null,
      customFieldsReadOnly,
      fieldConfig,
      bidBondAssetId: bondAssetId,
      bondNotApplicable: !project.bondRequired,
      // A-104：保证金符合性自动比对（台账 × bondAmount/截标 × 唱标录入状态）——只提示不裁决
      bondCompliance: (() => {
        if (!project.bondRequired) return null;
        return { issues: evaluateBondCompliance({
          hasLedger: !!ledger,
          hasVoucher: !!bondAssetId, // A-104 凭证维：唱标预填上下文内核（bondAssetId 已在上方解析）
          amount: ledger ? Number(ledger.amount) : null,
          arrivedAt: ledger?.arrivedAt?.toISOString() ?? null,
          payMethod: ledger?.payMethod ?? null,
          requiredAmount: project.bondAmount != null ? Number(project.bondAmount) : null,
          deadline: project.deadline.toISOString(),
          bondStatus: existingRecord?.bondStatus ?? null,
        }) };
      })(),
    };
  }

  /**
   * 主持人录入唱标信息（报价/工期/质量目标/保证金）。
   * 解决"解密不落开标记录"的断链：解密仅做密文校验，唱标信息由主持人据解密内容补录，
   * 据此生成/更新 BidOpeningRecord（confirmStatus=待供应商确认），供供应商确认或异议。
   * 仅在 OPENING 阶段可录入；投标须已解密成功。按 bidSupplierId 幂等 upsert。
   */
  async enterOpeningRecord(projectId: string, dto: CreateOpeningRecordDto) {
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { stage: true, name: true, procurementMethod: true, openingFieldConfig: true },
    });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    if (project.stage !== 'OPENING') {
      throw new BadRequestException({ error: '唱标信息录入需在开标阶段进行', code: 'NOT_OPENING_STAGE' });
    }

    const bidSupplier = await this.prisma.bidSupplier.findFirst({
      where: { id: dto.bidSupplierId, projectId },
      select: { id: true, supplierId: true, supplierName: true, decryptStatus: true, confirmStatus: true },
    });
    if (!bidSupplier) throw new BadRequestException({ error: '投标记录不存在', code: 'BID_SUPPLIER_NOT_FOUND' });
    if (bidSupplier.decryptStatus !== 'SUCCESS') {
      throw new BadRequestException({ error: `${bidDocumentLabel(project.procurementMethod)}尚未解密成功，无法录入唱标信息`, code: 'NOT_DECRYPTED' });
    }
    // H11: 供应商已确认的记录禁止覆盖——否则记录回「待供应商确认」而供应商侧仍 CONFIRMED，
    // generateEvaluationResults 只看 bidSupplier.confirmStatus，主持人单方改报价会默认生效。
    if (bidSupplier.confirmStatus === 'CONFIRMED') {
      throw new ConflictException({ error: '该供应商已确认开标记录，禁止覆盖唱标信息', code: 'RECORD_ALREADY_CONFIRMED' });
    }

    // 单位戳+轨道判定（提前——dual 轨 MISMATCH 跳过判定依赖此值）
    const submission = bidSupplier.supplierId
      ? await this.prisma.supplierBidSubmission.findUnique({
          where: { supplierId_projectId: { supplierId: bidSupplier.supplierId, projectId } },
          select: { envelopeVersion: true, customFields: true },
        })
      : null;
    const isDualV3 = submission?.envelopeVersion === 'dual-v3';
    const amountUnit = submission?.envelopeVersion === 'dual-v2' || isDualV3 ? DUAL_V2_AMOUNT_UNIT : null;

    // dual-v3：值来自加密承诺（fieldsCommit），decrypt-upload 已自动预填记录——三法定字段
    // 与现记录一致即构造恒等（sealedPrice 与预填值同源），MISMATCH 闸门无意义。
    // 主持人 partial update（仅 bondStatus+customFields）不触发闸门。
    // 仅当主持人通过 API 传入与预填不一致的三法定字段值时才做比对（防绕过 UI 直接改值）。
    let priceNote: string | null = null;
    let periodNote: string | null = null;
    if (isDualV3) {
      const existing = await this.prisma.bidOpeningRecord.findFirst({
        where: { projectId, bidSupplierId: bidSupplier.id },
        select: { amount: true, period: true },
      });
      const fieldsMatch = existing
        && existing.amount === dto.amount
        && existing.period === dto.period;
      if (!fieldsMatch) {
        // 传入值与预填不一致——走正常 MISMATCH 闸门（防主持人或 API 直改）
        priceNote = await assertPriceMatchesSealed(this.prisma, projectId, bidSupplier.id, dto.amount, dto.confirmSealedPrice);
        periodNote = await assertPeriodMatchesSubmitted(this.prisma, projectId, bidSupplier.id, dto.period, dto.confirmSealedPeriod);
      }
    } else {
      // 旧轨/dual-v2：人工录入——完整 MISMATCH 闸门（不变）
      priceNote = await assertPriceMatchesSealed(this.prisma, projectId, bidSupplier.id, dto.amount, dto.confirmSealedPrice);
      periodNote = await assertPeriodMatchesSubmitted(this.prisma, projectId, bidSupplier.id, dto.period, dto.confirmSealedPeriod);
    }

    // A-113 & 2026-12-14：附加唱标项处理
    // 若为 dual-v3 且解密已揭示出加密承诺中的 customFields（非 null，含 {} 空对象），则由供应商加密承诺权威锁定：
    // 主持人省略 customFields 或原样回传时保留原值，尝试篡改任意动态项则拒 409 SEALED_CUSTOM_FIELDS_READONLY；
    // 存量旧信封（submission.customFields === null）或非 v3 仍放行主持人手录。
    const resolvedFields = resolveOpeningFieldConfig(project).fields;
    let customFields: Record<string, string> | null;
    if (isDualV3 && submission?.customFields !== null && submission?.customFields !== undefined) {
      const committed = sanitizeDraftCustomFields(resolvedFields, submission.customFields);
      if (dto.customFields !== undefined) {
        const incoming = sanitizeDraftCustomFields(resolvedFields, dto.customFields);
        if (canonicalJson(incoming) !== canonicalJson(committed)) {
          throw new ConflictException({
            error: '附加唱标项来自供应商加密承诺，不可修改',
            code: 'SEALED_CUSTOM_FIELDS_READONLY',
          });
        }
      }
      customFields = Object.keys(committed).length > 0 ? committed : null;
    } else {
      customFields = this.sanitizeCustomFields(resolvedFields, dto.customFields);
    }

    const payload = {
      amount: dto.amount,
      amountUnit,
      period: dto.period,
      qualityTarget: dto.qualityTarget,
      bondStatus: dto.bondStatus,
      decryptResult: '解密成功',
      confirmStatus: '待供应商确认',
      // 空对象落 JsonNull 防脏数据（重录语义=完整覆盖，不 merge 旧动态字段）
      customFields: customFields ?? Prisma.JsonNull,
    };

    // Wrap check-then-act + log in transaction to prevent duplicate record race
    const record = await this.prisma.$transaction(async (tx) => {
      // P3-10（2026-11-20 全链路审查）：记录行锁后复查——原 findFirst 状态门+无条件 upsert 与
      // 供应商 disputeOpening（条件置「供应商提出异议」）并发时，陈旧读会把异议态覆写回
      // 「待供应商确认」（objectionReason 残留、供应商卡 DISPUTED、resolve 恒 400）。行锁与
      // disputeOpening 的 BidProject 行锁共同把两侧窗口收窄为零（锁序：BidProject→Record 一致）。
      await tx.$queryRaw`SELECT id FROM "BidOpeningRecord" WHERE "projectId" = ${projectId} AND "bidSupplierId" = ${bidSupplier.id} FOR UPDATE`;
      const existing = await tx.bidOpeningRecord.findFirst({
        where: { projectId, bidSupplierId: bidSupplier.id },
      });
      // 状态门（Wave4a-I1）：已确认/异议/已处理的记录不得被唱标重录覆写——否则异议态记录被
      // 覆写回「待供应商确认」（objectionReason 残留）后 resolve 撞 R7 状态门 400，bidSupplier
      // 永久停留 DISPUTED 并被 generateEvaluationResults 静默排除（R7 引入的交互回归楔子）。
      const LOCKED = ['供应商已确认', '供应商提出异议', '异议已处理-确认', '异议已处理-退回'];
      if (existing && LOCKED.includes(existing.confirmStatus)) {
        throw new ConflictException({
          error: `开标记录处于「${existing.confirmStatus}」状态，不得重录唱标；请通过异议处理结果（维持/退回）完成闭环`,
          code: 'RECORD_LOCKED',
        });
      }
      // N1b：upsert（projectId+bidSupplierId 复合唯一兜底）——上面 findFirst 仅服务状态门，
      // 写入不再 check-then-act，并发双击不会双建记录。
      const rec = await tx.bidOpeningRecord.upsert({
        where: { projectId_bidSupplierId: { projectId, bidSupplierId: bidSupplier.id } },
        create: { projectId, supplierName: bidSupplier.supplierName, bidSupplierId: bidSupplier.id, ...payload },
        update: payload,
      });

      await tx.bidSupervisionLog.create({
        data: {
          projectId, time: new Date(), role: '开标主持人', target: bidSupplier.supplierName,
          action: '录入唱标信息', result: `报价 ${dto.amount} / 工期 ${dto.period}${priceNote ?? ''}${periodNote ?? ''}`, riskFlag: priceNote || periodNote ? '中' : '无',
        },
      });
      return rec;
    });

    this.gateway?.notifySupervisionLog(projectId, { role: '开标主持人', action: '录入唱标信息', target: bidSupplier.supplierName, result: `报价 ${dto.amount} / 工期 ${dto.period}${priceNote ?? ''}${periodNote ?? ''}`, riskFlag: priceNote || periodNote ? '中' : '无' });
    // 唱标记录已录入/更新 → project 房广播（合规口径：唱标自开标起向全体投标人公开，
    // 广播触发各家供应商「唱标记录（全部投标人）」公开表刷新——见 2026-08-17 计划，勿收口）。
    // supplierId 传 Supplier.id（payload 语义与其他供应商侧事件一致；旧实现误传 BidSupplier.id）
    this.gateway?.notifyOpeningRecordUpdated(projectId, {
      supplierId: bidSupplier.supplierId as string,
      supplierName: bidSupplier.supplierName,
      recordId: record.id,
      // X-P2-02：金额不带（dual-v2 万元裸数字易被按「元」误读）——读端 refresh 拉全量自含单位
      // A-113：广播带动态字段值，触发各家公开表动态列刷新（法定四列不在内）
      customFields,
    });
    return record;
  }

  /**
   * A-113：动态唱标字段净化——config.fields 中非法定键逐项校验（法定四键走专属列，跳过）：
   * required 且空 → 400 OPENING_FIELD_REQUIRED（文案含 label）；
   * type=number 且非数值串 → 400 OPENING_FIELD_INVALID；type=select 且值不在 options → 同 code；
   * dto.customFields 中未定义的键剥除。返回 null=无动态字段（落库 JsonNull）。
   */
  private sanitizeCustomFields(fields: OpeningFieldDef[], input?: Record<string, string>): Record<string, string> | null {
    const sanitized: Record<string, string> = {};
    for (const f of fields) {
      if ((STATUTORY_OPENING_KEYS as readonly string[]).includes(f.key)) continue;
      const raw = input?.[f.key];
      const value = typeof raw === 'string' ? raw.trim() : '';
      if (f.required && !value) {
        throw new BadRequestException({ error: `请填写「${f.label}」`, code: 'OPENING_FIELD_REQUIRED' });
      }
      if (!value) continue;
      if (f.type === 'number' && !/^-?\d+(\.\d+)?$/.test(value)) {
        throw new BadRequestException({ error: `「${f.label}」须为数值`, code: 'OPENING_FIELD_INVALID' });
      }
      if (f.type === 'select' && !(f.options ?? []).includes(value)) {
        throw new BadRequestException({ error: `「${f.label}」的值须在可选项内`, code: 'OPENING_FIELD_INVALID' });
      }
      sanitized[f.key] = value;
    }
    return Object.keys(sanitized).length > 0 ? sanitized : null;
  }

  /**
   * A-113：写入项目级唱标字段配置——PUT /bid/projects/:id/opening-field-config 与 WorkTemplate apply
   * 的唯一写径（公司隔离/阶段闸/校验/落库/监督日志在此一处，两端点复用）。
   * 公司隔离（R1）：apply 入口在 WorkTemplateController，无 BidCompanyScopeGuard 覆盖（该守卫读
   * params.id=模板 id 亦不适用）——写径内镜像守卫尾段语义：admin 放行；非 admin 须本人 companyId
   * 与项目一致（companyId 空的存量项目同守卫口径 403），杜绝跨公司 staff 经 apply 完成 PUT 被 403 的写入。
   * 阶段闸：OPENING/EVALUATING/ARCHIVED 拒改（409 OPENING_FIELDS_LOCKED）；形状校验经
   * assertValidOpeningFieldConfig（法定四键不可删/type 固定）。写后回显 { fields }。
   */
  async setOpeningFieldConfig(
    projectId: string,
    fields: OpeningFieldDef[],
    actor: { id: string; role?: string } | undefined,
    source: string,
  ) {
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { stage: true, name: true, companyId: true },
    });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    await assertBidProjectNotPastRound(this.prisma, projectId); // 旧轮只读（2026-12-07）：ABORTED 不在锁定阶段表，旧轮仍可写——此闸补上
    if (actor && actor.role !== 'admin') {
      const me = await this.prisma.user.findUnique({ where: { id: actor.id }, select: { companyId: true } });
      if (!me?.companyId || me.companyId !== project.companyId) {
        throw new ForbiddenException({ error: '该项目不属于本公司，无权修改唱标字段配置', code: 'COMPANY_SCOPE_FORBIDDEN' });
      }
    }
    if (OPENING_FIELD_CONFIG_LOCKED_STAGES.includes(project.stage)) {
      throw new ConflictException({ error: '开标已开始，唱标字段配置锁定', code: 'OPENING_FIELDS_LOCKED' });
    }
    assertValidOpeningFieldConfig(fields);

    // 2026-12-14：锁 BidProject 行序列化与供应商首投的并发窗口，并在事务内复查阶段与已提交投标数
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "BidProject" WHERE id = ${projectId} FOR UPDATE`;
      const fresh = await tx.bidProject.findUnique({
        where: { id: projectId },
        select: { stage: true, name: true },
      });
      if (!fresh) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
      if (OPENING_FIELD_CONFIG_LOCKED_STAGES.includes(fresh.stage)) {
        throw new ConflictException({ error: '开标已开始，唱标字段配置锁定', code: 'OPENING_FIELDS_LOCKED' });
      }
      const submittedCount = await tx.supplierBidSubmission.count({
        where: { projectId, status: 'submitted' },
      });
      if (submittedCount > 0) {
        throw new ConflictException({
          error: `已有 ${submittedCount} 家供应商提交投标，唱标字段配置已锁定`,
          code: 'OPENING_FIELDS_LOCKED',
        });
      }
      await tx.bidProject.update({
        where: { id: projectId },
        data: { openingFieldConfig: { fields } as unknown as Prisma.InputJsonValue },
      });
      // 操作人两列随行落下（2026-12-15）：此前只写角色展示名，事后查不到是谁改的；角色没传到就留空，不猜
      await tx.bidSupervisionLog.create({
        data: {
          projectId, time: new Date(), role: '采购管理员', target: fresh.name,
          action: '唱标字段配置更新', result: `${fields.length} 字段（来源：${source}）`, riskFlag: '无',
          operatorId: actor?.id ?? null, operatorRole: actor?.role ?? null,
        },
      });
      if (actor?.id) {
        // 资源按结构记：类型与编号各归各列（审计读端两种形态都认，见 AuditService.withResourceNames）
        await tx.auditLog.create({
          data: { userId: actor.id, action: 'BID_OPENING_FIELD_CONFIG_SET', resourceType: 'BidProject', resourceId: projectId, details: { projectId, fieldCount: fields.length, source } },
        });
      }
    });
    return { fields };
  }

  async resolveOpeningDispute(projectId: string, recordId: string, dto: ResolveOpeningDisputeDto, actorId?: string) {
    const record = await this.prisma.bidOpeningRecord.findFirst({ where: { id: recordId, projectId } });
    if (!record) throw new BadRequestException({ error: '开标记录不存在', code: 'NOT_FOUND' });

    // 阶段门控 — 仅在开标阶段可处理异议
    const project = await this.prisma.bidProject.findUnique({ where: { id: projectId } });
    if (!project || project.stage !== 'OPENING') {
      throw new BadRequestException({ error: '项目不在开标阶段，无法处理异议', code: 'PROJECT_NOT_OPENING' });
    }

    // R7：状态机门 — 仅「供应商提出异议」态记录可处理。旧实现不校验记录态：主持人可"处理"
    // 从未被异议的记录（翻转确认态）、对已处理记录反复覆盖。阶段门控之后、事务之前拦截。
    if (record.confirmStatus !== '供应商提出异议') {
      throw new BadRequestException({ error: '该记录不处于异议待处理状态', code: 'DISPUTE_NOT_PENDING' });
    }

    const now = new Date();
    // 退回→record 回「待供应商确认」（供应商可接受裁决并确认）；确认受理→终局
    const confirmStatus = dto.confirm ? '异议已处理-确认' : '待供应商确认';
    // Wave4a-M5：监督日志记态迁移（前态 → 后态：处理结果），便于监督端回放异议闭环
    const supervisionResult = `供应商提出异议 → ${confirmStatus}：${dto.result}`;

    // Wrap record update + supplier update + supervision log in transaction
    await this.prisma.$transaction(async (tx) => {
      // Wave4a-M4：事务内条件更新是并发防线——事务外的状态门基于 stale read，并发双处理都过门时
      // 仅首笔命中异议待处理行（count=1），第二笔 count=0 → 400，杜绝双落（与 R6 原子抢占同构）。
      // H6 并入：updateMany 同时写 handledBy 操作者留痕。
      const res = await tx.bidOpeningRecord.updateMany({
        where: { id: recordId, confirmStatus: '供应商提出异议' },
        data: { confirmStatus, handleResult: dto.result, handledAt: now, handledBy: actorId ?? null },
      });
      if (res.count === 0) {
        throw new BadRequestException({ error: '该异议已被处理', code: 'DISPUTE_NOT_PENDING' });
      }
      if (record.bidSupplierId) {
        // 2026-10-15 用户裁定：退回异议不排除供应商——record 回「待供应商确认」，
        // 供应商获「接受裁决并确认」按钮（办法§30 开标记录经投标人确认；
        // 善意异议不应导致被踢出评标；失联走主持人「缺席视为确认」）
        await tx.bidSupplier.update({
          where: { id: record.bidSupplierId },
          data: { confirmStatus: dto.confirm ? 'CONFIRMED' : 'PENDING' },
        });
      }
      // 全清 DISPUTED → 清除 disputedSince
      const remainingDisputed = await tx.bidSupplier.count({
        where: { projectId, confirmStatus: 'DISPUTED', submitStatus: { not: '已撤回' } },
      });
      if (remainingDisputed === 0) {
        await tx.bidOpeningSession.update({ where: { projectId }, data: { disputedSince: null } });
      }
      await tx.bidSupervisionLog.create({
        data: {
          projectId, time: now, role: '开标主持人', target: record.supplierName,
          action: '处理开标异议', result: supervisionResult, riskFlag: '中风险',
        },
      });
      // H6: 操作者留痕（开标异议处理是法定留痕环节）
      if (actorId) {
        await tx.auditLog.create({
          data: { userId: actorId, action: 'BID_DISPUTE_RESOLVE', resourceType: `BidOpeningRecord:${recordId}`, details: { projectId, confirm: dto.confirm, result: dto.result } },
        });
      }
    });

    this.gateway?.notifySupervisionLog(projectId, { role: '开标主持人', action: '处理开标异议', target: record.supplierName, result: supervisionResult, riskFlag: '中风险' });
    if (record.bidSupplierId) {
      const bs = await this.prisma.bidSupplier.findUnique({
        where: { id: record.bidSupplierId },
        select: { supplierId: true },
      });
      if (bs?.supplierId) {
        this.gateway?.notifyOpeningDisputeResolved(projectId, bs.supplierId, {
          projectId, supplierId: bs.supplierId, supplierName: record.supplierName,
          recordId, confirm: dto.confirm, result: dto.result, timestamp: Date.now(),
        });
        // 发送站内信通知供应商异议处理结果（fire-and-forget）
        try {
          const supplier = await this.prisma.supplier.findUnique({
            where: { id: bs.supplierId }, select: { userId: true },
          });
          if (supplier?.userId) {
            await this.notificationService.sendToUser(supplier.userId, ['in_app'], {
              type: 'BID_DISPUTE_RESOLVED',
              title: `开标异议已处理：${record.supplierName}`,
              content: dto.confirm
                ? `您的异议已确认受理：${dto.result}`
                : `您的异议已处理（退回）：${dto.result}。请返回开标大厅确认开标记录。`,
              link: `/my-bids/${projectId}/opening-hall`,
            });
          }
        } catch { /* 通知失败不阻塞异议处理 */ }
      }
    }
    return this.prisma.bidOpeningRecord.findUnique({ where: { id: recordId } });
  }

  /**
   * 强制裁决（监督人应急通道）。
   * 供应商 DISPUTED/EXCEPTION 导致项目卡死时，leader/admin 可强制覆盖确认态。
   * target='exception'（默认）: DISPUTED→EXCEPTION（排除供应商）
   * target='confirmed': DISPUTED/EXCEPTION→CONFIRMED（恢复供应商参评）
   * 要求提供书面理由（入 audit log），写高风险监督日志。
   */
  async overrideDispute(projectId: string, supplierId: string, reason: string, actorId?: string, target: 'confirmed' | 'exception' = 'exception') {
    if (!reason?.trim()) throw new BadRequestException({ error: '请填写强制裁决理由', code: 'MISSING_REASON' });

    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId }, select: { stage: true, name: true },
    });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    if (project.stage !== 'OPENING') {
      throw new BadRequestException({ error: '项目不在开标阶段', code: 'PROJECT_NOT_OPENING' });
    }

    const bidSupplier = await this.prisma.bidSupplier.findFirst({
      where: { projectId, id: supplierId },
      select: { id: true, supplierName: true, confirmStatus: true, decryptStatus: true },
    });
    if (!bidSupplier) throw new BadRequestException({ error: '供应商投标记录不存在', code: 'NOT_FOUND' });
    // P1-1（第三波）：解密成功但拒不/无法确认唱标（PENDING）→ 开标永久卡死的现场出口——
    // 「缺席视为无异议」确认通道（admin/leader + 书面理由 + 高风险留痕）。
    // 缺席只能视为无异议：不得反向定性异常（定性异常走 accept-danger 的既有语义）
    const isAbsentConfirm = bidSupplier.decryptStatus === 'SUCCESS' && bidSupplier.confirmStatus === 'PENDING';
    // 扩展接受 DISPUTED 和 EXCEPTION（CONFIRMED 无需覆盖）
    if (!['DISPUTED', 'EXCEPTION'].includes(bidSupplier.confirmStatus) && !isAbsentConfirm) {
      throw new BadRequestException({ error: '仅处于「异议中」或「解密异常」状态的供应商可被强制裁决', code: 'NOT_OVERRIDABLE' });
    }
    if (isAbsentConfirm && target !== 'confirmed') {
      throw new BadRequestException({ error: '解密成功但未确认的家只能视为无异议确认（缺席视为确认）；如需定性异常请走「确认接受解密失败」通道', code: 'ABSENT_CONFIRM_ONLY' });
    }

    const targetStatus = target === 'confirmed' ? 'CONFIRMED' : 'EXCEPTION';
    const recordConfirmStatus = target === 'confirmed' ? '异议已处理-确认' : '异议已处理-退回';
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      // 将关联的开标记录同步更新（如有）
      const record = await tx.bidOpeningRecord.findFirst({
        where: { projectId, bidSupplierId: supplierId },
      });
      if (isAbsentConfirm) {
        // 缺席视为确认：记录新态「缺席视为确认」（非供应商本意，法定留痕区分）
        if (record) {
          await tx.bidOpeningRecord.update({
            where: { id: record.id },
            data: { confirmStatus: '缺席视为确认', handleResult: `[缺席视为确认] ${reason}`, handledAt: now, handledBy: actorId ?? null },
          });
        }
      } else if (record && ['供应商提出异议', '异议已处理-退回', '异议已处理-确认'].includes(record.confirmStatus)) {
        await tx.bidOpeningRecord.update({
          where: { id: record.id },
          data: { confirmStatus: recordConfirmStatus, handleResult: `[强制裁决] ${reason}`, handledAt: now, handledBy: actorId ?? null },
        });
      }
      await tx.bidSupplier.update({
        where: { id: supplierId },
        data: { confirmStatus: targetStatus },
      });
      await tx.bidSupervisionLog.create({
        data: {
          projectId, time: now, role: '监督人', target: bidSupplier.supplierName,
          action: isAbsentConfirm ? `缺席视为确认→${targetStatus}` : `强制裁决→${targetStatus}`,
          result: isAbsentConfirm
            ? `供应商解密成功但未确认唱标（缺席/失联），经书面理由视为无异议：${reason}`
            : `${bidSupplier.confirmStatus}→${targetStatus}：${reason}`,
          riskFlag: '高风险',
        },
      });
      if (actorId) {
        await tx.auditLog.create({
          data: { userId: actorId, action: 'BID_DISPUTE_OVERRIDE', resourceType: `BidSupplier:${supplierId}`, details: { projectId, reason, target: targetStatus } },
        });
      }
      // 全清 DISPUTED → 清除 disputedSince
      const remaining = await tx.bidSupplier.count({ where: { projectId, confirmStatus: 'DISPUTED', submitStatus: { not: '已撤回' } } });
      if (remaining === 0) {
        await tx.bidOpeningSession.update({ where: { projectId }, data: { disputedSince: null } });
      }
    });

    this.gateway?.notifySupervisionLog(projectId, {
      role: '监督人', action: `强制裁决→${targetStatus}`, target: bidSupplier.supplierName,
      result: `${bidSupplier.confirmStatus}→${targetStatus}：${reason}`, riskFlag: '高风险',
    });

    return { overridden: true, supplierId, supplierName: bidSupplier.supplierName, confirmStatus: targetStatus };
  }
}
