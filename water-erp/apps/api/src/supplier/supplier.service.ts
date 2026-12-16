import { Injectable, BadRequestException, ConflictException, ForbiddenException, NotFoundException, Inject, Logger } from '@nestjs/common';
import { hashSync } from 'bcryptjs';
import { Prisma, ExpertLevel, SupplierStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { buildSubjectCode, BID_DEADLINE_BEFORE_OPENING_MS, BID_SUBMIT_STATUS_LABEL, SUPPLIER_STATUS_LABEL } from '@water-erp/shared';
import { encryptPasswordVault } from '../auth/password-vault.util';
import { NotificationService } from '../notification/notification.service';
import type { AuthenticatedUser } from '../auth/auth.types';
import { VerificationService } from '../verification/verification.service';
import { RegisterSupplierDto } from './dto/register-supplier.dto';
import { CorrectionSubmitDto } from './dto/correction-request.dto';
import { buildCorrectionDiff } from './correction-diff.util';
import { SUPPLIER_WITHDRAW_LIMIT } from '@water-erp/shared';
import { CreateInvitationDto } from './dto/create-invitation.dto';
import { RegisterTemporarySupplierDto } from './dto/register-temporary-supplier.dto';
import { AddSupplierRecordDto } from './dto/add-supplier-record.dto';
import { UpdateContactPersonnelDto } from './dto/update-contact-personnel.dto';
import { CreateChangeRequestDto } from './dto/create-change-request.dto';
import { CreateQualificationDto } from './dto/create-qualification.dto';
import { CreateEvaluationDto } from './dto/create-evaluation.dto';
import { NegotiationConfigDto } from './dto/negotiation-config.dto';
import { isSupplierChangeAllowedField, parseHeadcountChangeValue, supplierChangeFieldLabel } from './supplier-change-fields';
import { validateConvertToRegularPayload, assertConvertDuplicates, assertConvertFilesOwned, type ConvertFullData } from './convert-to-regular.util';
import { assertNoPendingChange } from './change-request-duplicate.util';
import { buildSupplierResetCompanyWhere } from '../auth/supplier-reset-scope.util';
import { assertPerformanceChangeAcceptable, existingFromSnapshot, loadExistingPerformances, parsePerformanceChangeRows } from './performance-change-rules.util';
import { assertCompanyProfileAcceptable } from './company-profile-rule.util';
import { assertCreditCodeChangeable } from './credit-code-change.util';
import { buildSupplierPortrait } from './supplier-portrait.util';
import { generateBusinessTags, TAG_MAX, TAG_MIN } from './business-tags';
import { LlmService } from '../local-ai/llm.service';
import { CompanyScopeService, NO_COMPANY, scopeCompanyIds } from '../company/company-scope';
import { auditDetailSearchClauses } from '../common/audit-search.util';
import { formatLocalDate, formatBeijingDateTime } from '../common/local-date-format.util';
import { formatAmountWithUnit } from '../bid/opening-amount-unit.util';
import { supplierCompanyWhere } from './supplier-company-filter';
import * as XLSX from 'xlsx';
import { createHash } from 'crypto';
import { registrationAssetIdFromUrl, registrationUploadNamespace } from '../upload/registration-upload';
import { sealPii, openPii, blindIndexPii } from '../common/crypto/sm-field-crypto';
import { assertContactPhonesUnique, assertContactsArrayPhonesUnique, assertPrimaryContactMatchesAccount } from './contact-phone-unique';
import { isSealedFieldSm, openPiiForMask } from '../common/crypto/sm-field-crypto';
import { openField } from '../common/crypto/field-crypto';
import { logSensitiveAccess } from '../common/sensitive-access.util';
import { EVALUATION_COOLDOWN_MS, reevalAllowed, latestSupplierEvals } from '../common/evaluation-dedupe.util';
import { openChangeValue, maskChangeValue } from './change-record-pii';
import { captureChangeOldValue } from './change-old-value.util';
import { maskPhone, maskIdNumber, maskEmail, maskBankAccount } from '../common/pii-mask';
import { minioClient, MINIO_BUCKET } from '../upload/minio.client';

// 等级→数值映射（与 expert-admin.service.ts 共享语义，ExpertLevel: A=5 B=4 C=3 D=2 E=1）
const GRADE_SCORE: Record<ExpertLevel, number> = { A: 5, B: 4, C: 3, D: 2, E: 1 };
const SCORE_GRADE: Record<number, ExpertLevel> = { 5: 'A', 4: 'B', 3: 'C', 2: 'D', 1: 'E' };

function normalizeRegistrationTags(tags: string[]): string[] {
  return [...new Set((tags || []).map((tag) => tag.trim()).filter(Boolean))];
}

/** 加权计算综合等级：
 *  completeness(20%) + responsiveness(30%) + cooperation(20%) + compliance(20%) + comprehensive(10%)
 */
function computeFinalGrade(
  completeness: ExpertLevel,
  responsiveness: ExpertLevel,
  cooperation: ExpertLevel,
  compliance: ExpertLevel,
  comprehensive: ExpertLevel,
): ExpertLevel {
  const w =
    GRADE_SCORE[completeness] * 0.2 +
    GRADE_SCORE[responsiveness] * 0.3 +
    GRADE_SCORE[cooperation] * 0.2 +
    GRADE_SCORE[compliance] * 0.2 +
    GRADE_SCORE[comprehensive] * 0.1;
  return SCORE_GRADE[Math.round(w)];
}

@Injectable()
export class SupplierService {
  private readonly logger = new Logger(SupplierService.name);

  constructor(
    private prisma: PrismaService,
    private notificationService: NotificationService,
    @Inject('REDIS_CLIENT') private redis: any,
    private llm: LlmService,
    private verificationService: VerificationService,
    private readonly companyScope: CompanyScopeService,
  ) {}

  /**
   * 生成供应商编号 SUP-000001（6 位递增数字）。
   * 使用 PG 序列 supplier_no_seq 原子递增，并发注册安全。
   * 序列在迁移 20260807000000_supplier_no 中创建。
   */
  /** 审批人公司域守卫：admin 豁免；leader/staff 须与供应商归属公司一致。 */
  private async assertCompanyApprover(userId: string | undefined, supplierCompanyId: string | null) {
    if (!userId) return; // 系统触发（seed 等）不拦
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { role: true, companyId: true } });
    if (!user) return;
    if (user.role === 'admin') return;
    if ((user.role === 'leader' || user.role === 'staff') && supplierCompanyId && user.companyId === supplierCompanyId) return;
    throw new ForbiddenException({ error: '供应商审批仅限其归属公司的管理账号（或平台管理员）', code: 'COMPANY_APPROVER_ONLY' });
  }

  // ── 三级注册审批（2026-09-29 用户设计）：同公司 staff 初审 → 同公司 leader 复审 → 平台 admin 终审。
  //    Supplier.reviewStage 记录当前待审级；每级动作落 SupplierApprovalRecord（含 stage + 缘由），
  //    后级审批人可查看前级同意缘由；任一级可驳回（终态）或退回补正（补正后回到退回的那一级）。──

  static readonly REVIEW_STAGES = ['STAFF', 'LEADER', 'ADMIN'] as const;
  static readonly REVIEW_STAGE_LABELS: Record<string, string> = {
    STAFF: '初审',
    LEADER: '复审',
    ADMIN: '终审',
  };

  /** 补正重提待办通知（两处产生点共用——2026-10-29 文案治理收口防漂移；
   *  name=提交人企业名（临时补正用 dto.name 快照），note=补正说明（可选）） */
  static buildResubmitNotice(name: string, stage: string, note?: string | null) {
    return {
      type: 'SUPPLIER_PENDING' as const,
      title: '供应商补正后重新提交',
      content: `${name} 已补正资料重新提交${note?.trim() ? `（说明：${note.trim()}）` : ''}，请继续${SupplierService.REVIEW_STAGE_LABELS[stage] ?? '本级'}。`,
      link: '', // 由调用方覆写（两处均为审批中心深链）
    };
  }

  /** 公司内是否有指定角色的在编账号（IsActive 且未冻结）——用于无 staff/leader 公司的代审放行。
   *  稳健性（2026-11-20）：冻结账号（isFrozen，守卫恒 401）不算在编——否则公司唯一 staff 被
   *  冻结时探测仍认为有人在编，初审死锁、leader 代审可见性误判。 */
  private async companyHasActiveRole(role: 'staff' | 'leader', companyId: string | null): Promise<boolean> {
    if (!companyId) return false;
    const c = await this.prisma.user.count({ where: { role, isActive: true, isFrozen: false, companyId } });
    return c > 0;
  }

  /** 三级审批的级权限断言（2026-11-20 用户裁定：admin 禁代审）：
   *  STAFF 级 = 同公司 staff（公司无 staff 时同公司 leader 代初审——代审保留）
   *  LEADER 级 = 同公司 leader
   *  ADMIN 级 = 平台 admin（最终确认）
   *  唯一例外：未归属公司（companyId=null）孤儿件无公司级审批人，平台 admin 兜底可审任意级。 */
  private async assertStageApprover(
    stage: string | null,
    reviewer: { id: string; role: string; companyId: string | null } | null,
    supplierCompanyId: string | null,
  ): Promise<void> {
    if (!reviewer) return; // 系统触发（seed 等）不拦
    const sameCompany = reviewer.role !== 'admin' && !!supplierCompanyId && reviewer.companyId === supplierCompanyId;
    if (stage === 'STAFF') {
      if (reviewer.role === 'staff' && sameCompany) return;
      if (reviewer.role === 'leader' && sameCompany && !(await this.companyHasActiveRole('staff', supplierCompanyId))) return;
    } else if (stage === 'LEADER') {
      if (reviewer.role === 'leader' && sameCompany) return;
    } else if (stage === 'ADMIN') {
      if (reviewer.role === 'admin') return;
    }
    // 孤儿兜底：companyId=null 的件不属任何公司管理域，平台 admin 可审（推翻 2026-10-08/09 admin 代审，仅留此口）
    if (reviewer.role === 'admin' && !supplierCompanyId) return;
    throw new ForbiddenException({
      error: `当前为${SupplierService.REVIEW_STAGE_LABELS[stage ?? ''] ?? '本级'}，须由该级审批人操作`,
      code: 'REVIEW_STAGE_MISMATCH',
    });
  }

  /** 按级解析审批待办收件人（逐级流转：staff → leader；2026-11-20 裁定不再上浮 admin——
   *  admin 禁代审，发了待办也不能办；发现渠道=审批中心列表。孤儿件（companyId=null）→ 平台 admin。 */
  private async resolveStageApprovers(stage: string, companyId: string | null | undefined): Promise<string[]> {
    const pick = async (where: object) => (await this.prisma.user.findMany({ where, select: { id: true } })).map(u => u.id);
    if (companyId) {
      if (stage === 'STAFF') {
        const staff = await pick({ role: 'staff', isActive: true, isFrozen: false, companyId });
        if (staff.length) return staff;
        return pick({ role: 'leader', isActive: true, isFrozen: false, companyId }); // 无 staff → leader 代初审，止于此
      }
      if (stage === 'LEADER') {
        return pick({ role: 'leader', isActive: true, isFrozen: false, companyId }); // 无 leader → 空（建 leader 账号解决）
      }
    }
    return pick({ role: 'admin', isActive: true }); // ADMIN 级或孤儿件兜底
  }

  /** 按级发送审批待办（三级流转通知主入口） */
  private async notifyStageApprovers(
    stage: string,
    companyId: string | null | undefined,
    payload: { type: string; title: string; content: string; link: string },
  ): Promise<void> {
    const ids = await this.resolveStageApprovers(stage, companyId);
    await Promise.allSettled(ids.map(id => this.notificationService.create({ userId: id, ...payload })));
  }

  /** 归属公司审批人解析（2026-09-26 用户裁定：供应商审批归归属公司的管理权限账号）：
   *  该公司 leader+staff（IsActive）；公司无人可审时回退平台 admin（防待办悬空）。
   *  admin 不在主路径——平台 admin 只管管理端账号注册/修改。 */
  private async resolveCompanyApprovers(companyId: string | null | undefined): Promise<string[]> {
    if (companyId) {
      const approvers = await this.prisma.user.findMany({
        where: { role: { in: ['leader', 'staff'] }, isActive: true, companyId },
        select: { id: true },
      });
      if (approvers.length > 0) return approvers.map(u => u.id);
    }
    const admins = await this.prisma.user.findMany({
      where: { role: 'admin', isActive: true },
      select: { id: true },
    });
    return admins.map(u => u.id);
  }

  /** 按公司域发送审批待办（resolveCompanyApprovers + 逐人 create，保持 WS 推送与待办语义）。 */
  private async notifyCompanyApprovers(companyId: string | null | undefined, payload: { type: string; title: string; content: string; link: string }) {
    const ids = await this.resolveCompanyApprovers(companyId);
    await Promise.allSettled(ids.map(id => this.notificationService.create({ userId: id, ...payload })));
  }

  /** 供应商公司归属解析（账号管理分组）：companyId 无效时静默未归属，不阻断注册。 */
  /** 归属公司解析（2026-09-17）：companyId 命中主数据 → 用之；否则按 companyName
   *  归一化 upsert 建档（注册页改用集团 62 家名单选择，多数不在既有主数据；与工作人员注册的自动建档同型）。 */
  private async resolveSupplierCompany(companyId?: string, companyName?: string): Promise<{ id: string | null; name: string | null }> {
    if (companyId) {
      const c = await this.prisma.company.findUnique({ where: { id: companyId }, select: { id: true, name: true } });
      if (c) return { id: c.id, name: c.name };
    }
    const name = (companyName ?? '').trim();
    if (!name) throw new BadRequestException({ error: '归属公司不存在，请重新选择', code: 'COMPANY_NOT_FOUND' });
    const up = await this.prisma.company.upsert({
      where: { name },
      update: {},
      create: { name },
      select: { id: true, name: true },
    });
    return { id: up.id, name: up.name };
  }

  private async generateSupplierNo(tx: Prisma.TransactionClient): Promise<string> {
    const [row] = await tx.$queryRaw<Array<{ supplier_no: string }>>`
      SELECT 'SUP-' || lpad(nextval('supplier_no_seq')::text, 6, '0') AS supplier_no
    `;
    return row.supplier_no;
  }

  /** 只读公司解析（查重分流用）：companyId 优先、companyName 兜底，均查不到返回 null——不建档（区别于 resolveSupplierCompany） */
  private async findCompanyRef(companyId?: string, companyName?: string): Promise<{ id: string; name: string } | null> {
    if (companyId) {
      const c = await this.prisma.company.findUnique({ where: { id: companyId }, select: { id: true, name: true } });
      if (c) return c;
    }
    const name = (companyName ?? '').trim();
    if (!name) return null;
    return this.prisma.company.findUnique({ where: { name }, select: { id: true, name: true } });
  }

  async register(dto: RegisterSupplierDto) {
    // 注册实名核验——主联系人手机号验证前置校验。内部批量导入用哨兵码跳过（管理端已实名核验的建档渠道）。
    // 双轨（2026-10-09）：token 轨=步骤 0 已消费验证码换发的注册会话；旧轨=验证码非消费校验（最终消费）。
    const isInternalImport = dto.registrationCode === '__INTERNAL_IMPORT__';
    if (!isInternalImport) {
      if (dto.registrationToken) {
        const session = await this.verificationService.assertRegistrationSession(dto.registrationToken);
        if (session.phone !== dto.registrationPhone.trim()) {
          throw new BadRequestException({
            error: '验证会话与注册手机号不一致',
            code: 'REGISTRATION_PHONE_SESSION_MISMATCH',
          });
        }
      } else {
        await this.verificationService.assertRegistrationCodeForUpload(dto.registrationPhone, dto.registrationCode);
      }

      const primaryContacts = (dto.contacts ?? []).filter((contact) => contact.isPrimary);
      if (primaryContacts.length !== 1) {
        throw new BadRequestException({
          error: '正式注册须指定且只能指定一名主要联系人',
          code: 'REGISTRATION_PRIMARY_CONTACT_REQUIRED',
        });
      }
      if (primaryContacts[0].phone.trim() !== dto.registrationPhone.trim()) {
        throw new BadRequestException({
          error: '主要联系人手机号须与短信验证手机号一致',
          code: 'REGISTRATION_PHONE_CONTACT_MISMATCH',
        });
      }

      const businessLicense = (dto.qualifications ?? []).find(
        (qualification) => qualification.type.trim() === '营业执照',
      );
      if (!businessLicense?.fileUrl) {
        throw new BadRequestException({
          error: '正式注册须上传营业执照',
          code: 'REGISTRATION_LICENSE_REQUIRED',
        });
      }
    }

    // ★ 用户名强制 = 统一社会信用代码（机构代码）：忽略调用方传入的 username。
    //   creditCode 唯一 → 登录用户名天然唯一。
    const creditCode = dto.creditCode.trim();
    const username = creditCode;

    // 信用代码命中：REJECTED 壳（驳回数据最小化留壳，2026-10-14）→ 走壳重开复用原行；
    // WITHDRAWN 撤回壳（2026-11-25）同待遇——重开复用原行；
    // PENDING/RETURNED → 硬拦截（重复提交）；已入库（APPROVED/DISABLED/BLACKLIST）→ 多公司归属分流（2026-10-16）。
    const existingSupplier = await this.prisma.supplier.findUnique({
      where: { creditCode },
    });
    if (existingSupplier && existingSupplier.status !== 'REJECTED' && existingSupplier.status !== 'WITHDRAWN') {
      if (existingSupplier.status === 'PENDING' || existingSupplier.status === 'RETURNED') {
        throw new BadRequestException({ error: '统一社会信用代码已存在', code: 'DUPLICATE_CREDIT_CODE' });
      }
      // 多公司归属（2026-10-16）：已有平台账号（APPROVED/DISABLED/BLACKLIST）——
      // 本公司已入=纯重复；否则不拦死，引导用原账号登录走「申请加入」
      const candidate = await this.findCompanyRef(dto.companyId, dto.companyName);
      if (candidate) {
        const link = await this.prisma.supplierCompanyLink.findUnique({
          where: { supplierId_companyId: { supplierId: existingSupplier.id, companyId: candidate.id } },
          select: { status: true },
        });
        if (link?.status === 'APPROVED') {
          throw new BadRequestException({ error: '统一社会信用代码已存在', code: 'DUPLICATE_CREDIT_CODE' });
        }
      }
      throw new BadRequestException({
        error: '该企业已有平台账号，请使用原账号登录，在「公司归属管理」中申请加入贵公司',
        code: 'ACCOUNT_EXISTS_JOIN_INSTEAD',
      });
    }

    // 公司名允许重复，不再按名称查重；唯一标识由统一社会信用代码（creditCode）承担（上方已查重）

    // 检查用户名（统一社会信用代码）是否被非供应商角色占用（信用代码唯一性已由上方校验）。
    // 壳重开例外：驳回清洗（purgeRejectedSupplier）保留 username/role，壳自身残存的 User 行会命中
    // 本查重——命中的正是 existingSupplier.userId 时放行，事务内复用该行原位覆盖。
    const existingUser = await this.prisma.user.findFirst({
      where: { username, role: 'supplier' },
    });
    if (existingUser && existingUser.id !== existingSupplier?.userId) {
      throw new BadRequestException({ error: '该统一社会信用代码已被注册为登录账号', code: 'DUPLICATE_USERNAME' });
    }

    // 法定代表人身份证号查重（软约束：同一法人身份证号不允许重复注册）
    // F1（2026-10-14）：存量 REJECTED 壳（驳回清洗功能上线前被驳回、数据未清洗）的
    // legalPersonIdCardIdx 仍残存——查重须自排除壳自身，否则壳重开被自己的旧数据拦死。
    // 存量壳补清洗脚本：apps/api/scripts/purge-existing-rejected-suppliers.ts
    if (dto.legalPersonIdCard) {
      const existingLegal = await this.prisma.supplier.findFirst({
        where: {
          legalPersonIdCardIdx: blindIndexPii(dto.legalPersonIdCard) ?? undefined, // 密文列等值查重走盲索引
          ...(existingSupplier ? { NOT: { id: existingSupplier.id } } : {}),
        },
        select: { id: true },
      });
      if (existingLegal) {
        throw new BadRequestException({ error: '该法定代表人身份证号已用于其他供应商注册', code: 'DUPLICATE_LEGAL_ID_CARD' });
      }
    }

    // 手机号唯一绑定（2026-10-14）：主联系人手机号 = 短信验证手机号，盲索引查重（User.phoneIdx 唯一约束双保险）
    // F1：存量壳的 User 行 phoneIdx 未清洗仍残存——自排除壳自身 User。
    // 撤回/驳回壳不占用手机号（2026-11-30 用户裁定：撤回 = 没注册成功）——按壳状态整体排除，他人壳持有的号也不拦。
    const registerPhoneIdx = blindIndexPii(dto.registrationPhone.trim());
    if (registerPhoneIdx) {
      const existingPhone = await this.prisma.user.findFirst({
        where: {
          phoneIdx: registerPhoneIdx,
          supplier: { isNot: { status: { in: ['REJECTED', 'WITHDRAWN'] } } },
          ...(existingSupplier ? { NOT: { id: existingSupplier.userId } } : {}),
        },
        select: { id: true },
      });
      if (existingPhone) {
        throw new BadRequestException({ error: '该手机号已绑定其他供应商账号，请更换', code: 'DUPLICATE_PHONE' });
      }
    }

    // 联系人身份证号查重（软约束：同一联系人身份证号不允许重复注册）
    // F1：存量壳的联系人子表未清洗仍残存——自排除壳自身的联系人行。
    const contactIdCards = dto.contacts.map(c => c.idCard?.trim()).filter((x): x is string => !!x);
    if (contactIdCards.length > 0) {
      const existingContact = await this.prisma.supplierContact.findFirst({
        where: {
          idCardIdx: { in: contactIdCards.map(c => blindIndexPii(c)).filter((x): x is string => !!x) },
          ...(existingSupplier ? { NOT: { supplierId: existingSupplier.id } } : {}),
        },
        select: { id: true },
      });
      if (existingContact) {
        throw new BadRequestException({ error: '该联系人身份证号已用于其他供应商注册', code: 'DUPLICATE_CONTACT_ID_CARD' });
      }
    }

    // 联系人手机号供应商内去重（2026-10-14）：注册时供应商未建档，数组内查重即可；
    // 主联系人手机号全局唯一已由上方 User.phoneIdx 查重覆盖。
    assertContactsArrayPhonesUnique(dto.contacts);

    const registrationAssetRequirements = (() => {
      if (isInternalImport) return [];

      const submittedUrls = [
        ...(dto.logoUrl ? [{ url: dto.logoUrl, category: 'general' }] : []),
        ...(dto.qualifications ?? []).flatMap((qualification) => [
          { url: qualification.fileUrl, category: 'qualification' },
          ...((qualification.attachments ?? []).map((attachment) => ({
            url: attachment.url,
            category: 'qualification',
          }))),
        ]),
        ...((dto.performances ?? []).flatMap((performance) =>
          (performance.proofFiles ?? []).map((proof) => ({
            url: proof.url,
            category: 'qualification',
          })))),
      ];
      const parsedRequirements = submittedUrls.map(({ url, category }) => ({
        id: registrationAssetIdFromUrl(url),
        category,
      }));
      if (parsedRequirements.some(({ id }) => !id)) {
        throw new BadRequestException({
          error: '注册附件必须通过本页上传，不接受外部或伪造文件地址',
          code: 'REGISTRATION_ASSET_URL_INVALID',
        });
      }
      return parsedRequirements as Array<{ id: string; category: string }>;
    })();
    const registrationAssetIds = Array.from(new Set(
      registrationAssetRequirements.map(({ id }) => id),
    ));

    // 壳重开附件（2026-11-30）：撤回壳保留的旧附件已归壳 User（uploaderId=壳 userId）——注册页回填撤回前
    // 资料后原样提交须放行，对齐补正流 keepIds/claimIds 口径（旧附件保留、只认领新上传）；新上传仍走
    // 「匿名 + 本手机号命名空间」闸。两类都按 category 校验；他人账号已认领的资产两类都不命中 → 无效。
    const freshAssetScope = {
      uploaderId: null,
      key: { startsWith: `${registrationUploadNamespace(dto.registrationPhone)}/` },
    } as const;
    let assets: Array<{ id: string; category: string; uploaderId: string | null }> = [];
    if (registrationAssetIds.length > 0) {
      assets = await this.prisma.fileAsset.findMany({
        where: existingSupplier
          ? {
              id: { in: registrationAssetIds },
              category: { in: ['qualification', 'general'] },
              OR: [freshAssetScope, { uploaderId: existingSupplier.userId }],
            }
          : {
              id: { in: registrationAssetIds },
              category: { in: ['qualification', 'general'] },
              ...freshAssetScope,
            },
        select: { id: true, category: true, uploaderId: true },
      });
      const assetsById = new Map(assets.map((asset) => [asset.id, asset]));
      const hasInvalidAsset = registrationAssetRequirements.some(({ id, category }) =>
        assetsById.get(id)?.category !== category,
      );
      if (assets.length !== registrationAssetIds.length || hasInvalidAsset) {
        throw new BadRequestException({ error: '注册附件无效或不属于当前验证手机号', code: 'REGISTRATION_ASSET_INVALID' });
      }
    }
    // 仍匿名的子集才在事务内认领（旧附件已有主=本行复用的 User，不重复认领）
    const unclaimedAssetIds = assets.filter((asset) => !asset.uploaderId).map((asset) => asset.id);

    // 所有字段和附件通过校验后再消费验证凭据，减少校验错误导致凭据无谓失效。
    // token 轨消费注册会话（一次性）；旧轨消费短信码（e2e/兼容路径不变）。
    if (!isInternalImport) {
      if (dto.registrationToken) {
        await this.verificationService.consumeRegistrationSession(dto.registrationToken);
      } else {
        await this.verificationService.verifyRegistrationCode(dto.registrationPhone, dto.registrationCode);
      }
    }

    const companyRef = await this.resolveSupplierCompany(dto.companyId, dto.companyName);

    // 供应商写字段公共映射（正常创建与 REJECTED 壳重开两分支共用；含联系人 phoneIdx 盲索引）
    const supplierWriteData = {
      name: dto.name,
      normalizedName: dto.name.trim().toLowerCase(),
      creditCode: dto.creditCode,
      subjectCode: buildSubjectCode(dto.creditCode), // A1（B.4.2）：B+统一社会信用代码
      enterpriseType: dto.enterpriseType,
      legalPerson: dto.legalPerson,
      legalPersonIdCard: sealPii(dto.legalPersonIdCard || null) ?? null, // PII 国密密封（等保+密评）
      legalPersonPhone: sealPii(dto.legalPersonPhone || null) ?? null,
      legalPersonIdCardIdx: blindIndexPii(dto.legalPersonIdCard) ?? null,
      registeredAddress: dto.registeredAddress,
      detailedAddress: dto.detailedAddress || null,
      businessScope: dto.businessScope,
      logoUrl: dto.logoUrl || null,
      organizationCode: dto.creditCode.trim(), // 机构代码 = 统一社会信用代码
      country: dto.country || null,
      region: dto.region || null,
      registeredCapital: dto.registeredCapital || null,
      industry: dto.industry || null,
      establishedDate: dto.establishedDate ? new Date(dto.establishedDate) : null,
      companyProfile: dto.companyProfile || null,
      socialInsuranceHeadcount: dto.socialInsuranceHeadcount ?? null, // 企业信用步（2026-12-10）；Excel 导入无此列存空
      companyEmail: dto.companyEmail || null,
      companyWebsite: dto.companyWebsite || null,
      tags: dto.tags,
      companyId: companyRef.id,
      companyName: companyRef.name,
      contacts: {
        create: dto.contacts.map(c => ({
          name: c.name,
          gender: c.gender || null,
          phone: sealPii(c.phone) as string, // PII 国密密封（等保+密评）
          phoneIdx: blindIndexPii(c.phone) ?? null, // 联系人手机号盲索引（2026-10-14 唯一性查重）
          idCard: sealPii(c.idCard) ?? null,
          idCardIdx: blindIndexPii(c.idCard) ?? null,
          email: sealPii(c.email) ?? null,
          isPrimary: c.isPrimary,
          position: c.position,
        })),
      },
      qualifications: {
        create: dto.qualifications.map(q => ({
          type: q.type,
          name: q.name,
          fileUrl: q.fileUrl,
          attachments: (q as any).attachments ?? undefined,
          validFrom: q.validFrom ? new Date(q.validFrom) : undefined,
          validTo: q.validTo ? new Date(q.validTo) : undefined,
        })),
      },
      bankAccounts: dto.bankAccounts?.length ? {
        create: dto.bankAccounts.map(b => ({
          accountName: b.accountName,
          bankName: b.bankName,
          bankBranch: b.bankBranch || null,
          accountNo: sealPii(b.accountNo) as string, // 银行账号国密密封（等保+密评）
          isDefault: b.isDefault ?? false,
        })),
      } : undefined,
      performances: dto.performances?.length ? {
        create: dto.performances.map(p => ({
          projectName: p.projectName,
          clientName: p.clientName || null,
          contractAmount: p.contractAmount || null,
          signDate: p.signDate ? new Date(p.signDate) : undefined,
          description: p.description || null,
          proofFiles: p.proofFiles ?? [],
        })),
      } : undefined,
    };

    // 业务标签：库内标签直接用；非库标签自动创建 PENDING 自创标签，采购端审核通过后入池可选（事务外预算，两分支共用）
    const submittedTags = (dto.tags || []).map((t) => t.trim()).filter(Boolean);

    // 创建/重开用户与供应商 — 事务保证原子性。
    // REJECTED 壳重开（2026-10-14）：被驳回公司以同一信用代码重新注册时，复用原 User+Supplier 行
    // 原位覆盖（supplierNo 不变、SupplierApprovalRecord 留痕链延续），视同新申请从首级 STAFF 重新走审。
    const { user, supplier, customTags } = await this.prisma.$transaction(async (tx) => {
      if (existingSupplier) {
        // —— 壳重开分支：复用原 User+Supplier 行 ——
        // F4（2026-10-14）：乐观锁认领（对齐 submitCorrection 模式）——校验读与事务写之间壳可能被
        // 并发流转（如补正重提/他处重开），where 带 REJECTED 保证并发下仅一方成功，防 TOCTOU。
        const claimed = await tx.supplier.updateMany({
          where: { id: existingSupplier.id, status: { in: ['REJECTED', 'WITHDRAWN'] } },
          data: { status: 'PENDING' },
        });
        if (claimed.count === 0) {
          throw new BadRequestException({ error: '该信用代码的申请状态已变更，请刷新后重试', code: 'CONFLICT' });
        }

        const user = await tx.user.update({
          where: { id: existingSupplier.userId },
          data: {
            displayName: dto.displayName,
            email: sealPii(dto.email) ?? null, // PII 国密密封（等保+密评）
            passwordHash: hashSync(dto.password, 10),
            passwordVault: encryptPasswordVault(dto.password) ?? null,
            isActive: false, // 待审核后激活（phone/phoneIdx 不动：正式注册本就不写账号手机号，purge 已置 null）
          },
        });

        if (unclaimedAssetIds.length > 0) {
          const claimed = await tx.fileAsset.updateMany({
            where: { id: { in: unclaimedAssetIds }, uploaderId: null },
            data: { uploaderId: user.id },
          });
          if (claimed.count !== unclaimedAssetIds.length) {
            throw new ConflictException({ error: '注册附件已被其他申请占用，请重新上传', code: 'REGISTRATION_ASSET_ALREADY_CLAIMED' });
          }
        }

        // 删旧子表再按新申请重建（purge 已删空，防御性重删——联系人手机号有供应商内唯一 DB 约束）
        await tx.supplierContact.deleteMany({ where: { supplierId: existingSupplier.id } });
        await tx.supplierQualification.deleteMany({ where: { supplierId: existingSupplier.id } });
        await tx.supplierBankAccount.deleteMany({ where: { supplierId: existingSupplier.id } });
        await tx.supplierPerformance.deleteMany({ where: { supplierId: existingSupplier.id } });

        const supplier = await tx.supplier.update({
          where: { id: existingSupplier.id },
          data: {
            ...supplierWriteData,
            status: 'PENDING',
            reviewStage: 'STAFF', // 三级注册审批（2026-09-29）：壳重开从首级 STAFF 起走
            rejectReason: null,
            returnReason: null,
            urgedAt: null,
            isTemporary: false,
            temporaryExpiresAt: null,
          },
          include: {
            contacts: true,
            qualifications: true,
            bankAccounts: true,
            performances: true,
          },
        });
        const customTags = await this.persistRegistrationTags(tx, submittedTags, supplier.id);
        return { user, supplier, customTags };
      }

      // —— 正常创建分支 ——
      const user = await tx.user.create({
        data: {
          username, // = 机构代码
          displayName: dto.displayName,
          email: sealPii(dto.email) ?? null, // PII 国密密封（等保+密评）
          passwordHash: hashSync(dto.password, 10),
          passwordVault: encryptPasswordVault(dto.password) ?? null,
          role: 'supplier',
          isActive: false, // 待审核后激活
        },
      });

      if (unclaimedAssetIds.length > 0) {
        const claimed = await tx.fileAsset.updateMany({
          where: { id: { in: unclaimedAssetIds }, uploaderId: null },
          data: { uploaderId: user.id },
        });
        if (claimed.count !== unclaimedAssetIds.length) {
          throw new ConflictException({ error: '注册附件已被其他申请占用，请重新上传', code: 'REGISTRATION_ASSET_ALREADY_CLAIMED' });
        }
      }

      const supplierNo = await this.generateSupplierNo(tx);
      const supplier = await tx.supplier.create({
        data: {
          ...supplierWriteData,
          userId: user.id,
          // 三级注册审批（2026-09-29）：新注册从首级 STAFF 起走
          reviewStage: 'STAFF',
          supplierNo,
        },
        include: {
          contacts: true,
          qualifications: true,
          bankAccounts: true,
          performances: true,
        },
      });

      const customTags = await this.persistRegistrationTags(tx, submittedTags, supplier.id);
      return { user, supplier, customTags };
    });

    // 通知采购管理员：新供应商待审批（待办型，审批后自动 resolve）
    // 注意：绝不回传 passwordHash/passwordVault/PII 密文等敏感字段——公开注册响应白名单化
    //（2026-10-14 测试发现：原「仅剥 passwordHash」的展开写法会把 KMS 保险库与密封字段一并外发）。
    const safeUser = { id: user.id, username: user.username, displayName: user.displayName, role: user.role, isActive: user.isActive };

    // 三级审批：注册通知发首级（STAFF）审批人；后级由上一级通过时逐级流转
    await this.notifyStageApprovers('STAFF', supplier.companyId, {
      type: 'SUPPLIER_PENDING',
      title: '新供应商注册待初审',
      content: `${supplier.name} 提交了注册申请，信用代码 ${supplier.creditCode}，请前往初审。`,
      link: `/supplier/approval?supplierId=${supplier.id}`,
    });

    // 含自创业务标签时，额外提醒到供应商管理中心审核标签入池
    if (customTags.length) {
      await this.notifyCompanyApprovers(supplier.companyId, {
        type: 'SUPPLIER_PENDING',
        title: '新自创业务标签待审核',
        content: `${supplier.name} 注册时自创标签：${customTags.join('、')}，审核通过后将进入标签库供后续注册选择。`,
        link: '/supplier',
      });
    }

    return { user: safeUser, supplier };
  }

  /** 注册业务标签持久化（正常创建与 REJECTED 壳重开两分支共用）：
   *  库内标签直接用；非库标签自动创建 PENDING 自创标签，采购端审核通过后入池可选。 */
  private async persistRegistrationTags(tx: Prisma.TransactionClient, submittedTags: string[], supplierId: string): Promise<string[]> {
    const customTags: string[] = [];
    for (const t of submittedTags) {
      const persistedTag = await tx.businessTag.upsert({
        where: { name: t },
        create: { name: t, status: 'PENDING', source: 'supplier_register', createdBySupplierId: supplierId },
        update: {},
      });
      if (persistedTag.createdBySupplierId === supplierId) {
        customTags.push(t);
      }
    }
    return customTags;
  }

  
  //  临时供应商邀请码（采购端生成，有效期 30/180/360 天）
  
  // X-2：有效期档位可经 INVITATION_VALIDITY_DAYS env 配置（逗号分隔的正整数），默认 30/180/360
  static readonly INVITATION_VALIDITY_DAYS: readonly number[] = (process.env.INVITATION_VALIDITY_DAYS || '30,180,360')
    .split(',').map(s => parseInt(s.trim(), 10)).filter((n: number) => Number.isFinite(n) && n > 0);
  // 去除易混字符（O/0/I/1），保证人工抄录与口传无误
  private static readonly CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

  private async generateUniqueCode(): Promise<string> {
    const alphabet = SupplierService.CODE_ALPHABET;
    for (let attempt = 0; attempt < 12; attempt++) {
      let code = '';
      for (let i = 0; i < 8; i++) code += alphabet[Math.floor(Math.random() * alphabet.length)];
      const exists = await this.prisma.supplierInvitation.findUnique({ where: { code }, select: { id: true } });
      if (!exists) return code;
    }
    throw new BadRequestException({ error: '邀请码生成失败，请重试', code: 'CODE_GEN_FAILED' });
  }

  // 把已过期但仍为 ACTIVE 的邀请码标记为 EXPIRED（惰性同步，避免定时任务）
  private async syncExpiredStatus(): Promise<void> {
    await this.prisma.supplierInvitation.updateMany({
      where: { status: 'ACTIVE', expiresAt: { lt: new Date() } },
      data: { status: 'EXPIRED' },
    });
  }

  async createInvitation(dto: CreateInvitationDto, creatorId: string) {
    if (!(SupplierService.INVITATION_VALIDITY_DAYS as readonly number[]).includes(dto.validityDays)) {
      throw new BadRequestException({ error: '有效期仅支持 30/180/360 天', code: 'INVALID_VALIDITY' });
    }
    const code = await this.generateUniqueCode();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + dto.validityDays * 86400000);
    return this.prisma.supplierInvitation.create({
      data: {
        code,
        validityDays: dto.validityDays,
        note: dto.note?.trim() || null,
        boundCreditCode: dto.boundCreditCode?.trim() || null,
        createdById: creatorId,
        expiresAt,
      },
      include: {
        createdBy: { select: { id: true, displayName: true } },
      },
    });
  }

  async listInvitations(params: { page?: number; pageSize?: number; status?: string; actor?: any }) {
    await this.syncExpiredStatus();
    // 邀请码历史公司隔离（2026-10-16 用户裁定）：非 admin 仅看本司创建人生成的邀请码——
    // 邀请码表无公司列，经创建人 User.companyId 关联过滤（读时关联，不加列不迁移）；
    // admin 经 resolveScope 全量视角；无归属创建人（companyId=null）落入 NO_COMPANY 哨兵=空集。
    const scope = params.actor ? await this.companyScope.resolveScope(params.actor) : { all: true, companyIds: [] };
    const where: any = {
      ...(params.status ? { status: params.status as any } : {}),
      ...(scope.all ? {} : { createdBy: this.companyScope.filter(scope) }),
    };
    const page = params.page ?? 1;
    const pageSize = Math.min(params.pageSize ?? 20, 100);
    const [items, total] = await Promise.all([
      this.prisma.supplierInvitation.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
        include: {
          createdBy: { select: { id: true, displayName: true } },
          usedBy: { select: { id: true, name: true } },
        },
      }),
      this.prisma.supplierInvitation.count({ where }),
    ]);
    return { items, total, page, pageSize };
  }

  async revokeInvitation(id: string, userId: string, actor?: any) {
    // 公司隔离同口径（2026-10-16）：列表已按创建人公司过滤，作废按 :id 也要越权 403——
    // 否则 leader 可凭枚举 id 作废他司邀请码（真隔离=where 注入+:id 越权 403）。
    const inv = await this.prisma.supplierInvitation.findUnique({ where: { id }, include: { createdBy: { select: { companyId: true } } } });
    if (!inv) throw new NotFoundException('邀请码不存在');
    if (actor) {
      this.companyScope.assertInScope(inv.createdBy?.companyId ?? null, await this.companyScope.resolveScope(actor));
    }
    if (inv.status === 'USED') throw new BadRequestException({ error: '已使用的邀请码不可作废', code: 'ALREADY_USED' });
    if (inv.status === 'REVOKED') throw new BadRequestException({ error: '邀请码已作废', code: 'ALREADY_REVOKED' });
    if (inv.status === 'EXPIRED') throw new BadRequestException({ error: '已过期邀请码不可作废', code: 'ALREADY_EXPIRED' });
    return this.prisma.supplierInvitation.update({
      where: { id },
      data: { status: 'REVOKED', revokedAt: new Date(), revokedById: userId },
    });
  }

  // 公开校验邀请码（临时注册前用）——仅回 valid + validityDays + expiresAt，不泄漏创建者/使用者
  async verifyInvitationCode(rawCode: string) {
    await this.syncExpiredStatus();
    const code = rawCode.toUpperCase().trim();
    const inv = await this.prisma.supplierInvitation.findUnique({
      where: { code },
      select: { validityDays: true, status: true, expiresAt: true },
    });
    if (!inv) return { valid: false, reason: '邀请码不存在' };
    if (inv.status === 'USED') return { valid: false, reason: '该邀请码已被使用（每个邀请码仅可注册一次）；若贵司已注册请直接登录，临时资格过期请到登录页凭新邀请码续期' };
    if (inv.status === 'REVOKED') return { valid: false, reason: '邀请码已作废' };
    if (inv.status === 'EXPIRED' || inv.expiresAt < new Date()) return { valid: false, reason: '邀请码已过期' };
    return { valid: true, validityDays: inv.validityDays, expiresAt: inv.expiresAt };
  }

  
  //  临时供应商注册（凭邀请码，极简字段；审批通过后由供应商补全资料）
  
  async registerTemporary(dto: RegisterTemporarySupplierDto) {
    const submittedTags = normalizeRegistrationTags(dto.tags);
    if (submittedTags.length < TAG_MIN || submittedTags.length > TAG_MAX) {
      throw new BadRequestException({
        error: `业务标签须选择 ${TAG_MIN} 至 ${TAG_MAX} 项`,
        code: 'INVALID_BUSINESS_TAGS',
      });
    }

    const code = dto.invitationCode.toUpperCase().trim();
    await this.syncExpiredStatus();
    const inv = await this.prisma.supplierInvitation.findUnique({ where: { code } });
    if (!inv) throw new BadRequestException({ error: '邀请码不存在', code: 'INVITATION_NOT_FOUND' });
    if (inv.status === 'USED') throw new BadRequestException({ error: '该邀请码已被使用（每个邀请码仅可注册一次）；若贵司已注册请直接登录，临时资格过期请到登录页凭新邀请码续期', code: 'INVITATION_USED' });
    if (inv.status === 'REVOKED') throw new BadRequestException({ error: '邀请码已作废', code: 'INVITATION_REVOKED' });
    if (inv.status === 'EXPIRED' || inv.expiresAt < new Date()) throw new BadRequestException({ error: '邀请码已过期', code: 'INVITATION_EXPIRED' });
    // R-3：若邀请码绑定了信用代码，校验注册企业必须匹配（防码泄漏被任意企业使用）
    if (inv.boundCreditCode && inv.boundCreditCode !== dto.creditCode.trim()) {
      throw new BadRequestException({ error: '该邀请码已绑定其他企业，无法使用', code: 'INVITATION_BOUND_MISMATCH' });
    }

    const normalizedName = dto.name.trim().toLowerCase();
    // ★ 用户名强制 = 机构代码（与正式注册一致）
    const creditCode = dto.creditCode.trim();
    const username = creditCode; // 用户名强制 = 统一社会信用代码（机构代码）
    const existingCredit = await this.prisma.supplier.findUnique({ where: { creditCode: dto.creditCode.trim() } });
    if (existingCredit) throw new BadRequestException({ error: '统一社会信用代码已存在', code: 'DUPLICATE_CREDIT_CODE' });
    const existingUser = await this.prisma.user.findFirst({ where: { username, role: 'supplier' } });
    if (existingUser) throw new BadRequestException({ error: '该机构代码已被注册为登录账号，请更换', code: 'DUPLICATE_USERNAME' });

    // 手机号唯一绑定（2026-10-14）：盲索引查重，防临时注册/转正引入重复手机号（User.phoneIdx 唯一约束双保险）
    // 撤回/驳回壳的 User 不算占用（2026-11-30：撤回 = 没注册成功）
    const phoneIdx = blindIndexPii(dto.phone);
    if (phoneIdx) {
      const existingPhone = await this.prisma.user.findFirst({
        where: { phoneIdx, supplier: { isNot: { status: { in: ['REJECTED', 'WITHDRAWN'] } } } },
        select: { id: true },
      });
      if (existingPhone) throw new BadRequestException({ error: '该手机号已绑定其他供应商账号，请更换', code: 'DUPLICATE_PHONE' });
    }
    // 法定代表人身份证号查重（对齐正式注册：同一法人身份证号不允许重复注册）
    const legalIdCardIdx = blindIndexPii(dto.legalPersonIdCard.trim());
    if (legalIdCardIdx) {
      const existingLegal = await this.prisma.supplier.findFirst({ where: { legalPersonIdCardIdx: legalIdCardIdx }, select: { id: true } });
      if (existingLegal) throw new BadRequestException({ error: '该法定代表人身份证号已用于其他供应商注册', code: 'DUPLICATE_LEGAL_ID_CARD' });
    }

    // 手机验证：事务前仅非消费校验（防错码进事务）；消费移到事务成功后——事务失败不烧码，
    // 修复「首次提交失败→重试验证码已过期」的连带（2026-10-14 用户报告）。
    await this.verificationService.assertRegistrationCodeForUpload(dto.phone, dto.registrationCode);

    const companyRef = await this.resolveSupplierCompany(dto.companyId, dto.companyName);

    const { user, supplier, customTags } = await this.prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          username,
          displayName: dto.displayName,
          phone: sealPii(dto.phone) as string, // PII 国密密封（等保+密评）
          phoneIdx: blindIndexPii(dto.phone) ?? null,
          passwordHash: hashSync(dto.password, 10),
          passwordVault: encryptPasswordVault(dto.password) ?? null,
          role: 'supplier',
          isActive: false, // 仍需审核
        },
      });
      const supplier = await tx.supplier.create({
        data: {
          userId: user.id,
          // 三级注册审批（2026-09-29）：临时注册同样从 STAFF 起走（仍需审核）
          reviewStage: 'STAFF',
          name: dto.name,
          normalizedName,
          creditCode: dto.creditCode.trim(),
          subjectCode: buildSubjectCode(dto.creditCode.trim()), // A1（B.4.2）
          organizationCode: dto.creditCode.trim(), // 机构代码 = 统一社会信用代码
          supplierNo: await this.generateSupplierNo(tx),
          // 临时注册 2.0：法人三件套与地址随注册写入（此前留空串占位）；
          // enterpriseType/businessScope 仍留空，审批通过后由供应商在企业信息中自行补全。
          legalPerson: dto.legalPerson.trim(),
          legalPersonIdCard: sealPii(dto.legalPersonIdCard.trim()) as string, // PII 国密密封（等保+密评）
          legalPersonIdCardIdx: blindIndexPii(dto.legalPersonIdCard.trim()) ?? null,
          registeredAddress: dto.registeredAddress?.trim() || '',
          region: dto.region?.trim() || null,
          enterpriseType: '',
          businessScope: '',
          tags: submittedTags,
          isTemporary: true,
          temporaryExpiresAt: inv.expiresAt,
          companyId: companyRef.id,
          companyName: companyRef.name,
          invitation: { connect: { id: inv.id } },
          contacts: { create: [{ name: dto.displayName, phone: sealPii(dto.phone) as string, phoneIdx: blindIndexPii(dto.phone) ?? null, email: sealPii(dto.email || null) ?? null, isPrimary: true, position: '联系人' }] },
        },
        include: { contacts: true },
      });

      // 与正式注册保持一致：库外标签进入待审核池，并在事务完成后触发管理员提醒。
      const customTags: string[] = [];
      for (const tag of submittedTags) {
        const persistedTag = await tx.businessTag.upsert({
          where: { name: tag },
          create: {
              name: tag,
              status: 'PENDING',
              source: 'supplier_register',
              createdBySupplierId: supplier.id,
          },
          update: {},
        });
        if (persistedTag.createdBySupplierId === supplier.id) {
          customTags.push(tag);
        }
      }
      // 邀请码消费原子化：并发同码双注册时仅一方能把 status 从 ACTIVE 置 USED，
      // 另一方 count=0 → 事务回滚（其 user/supplier 创建一并撤销），杜绝孤儿 supplier 与占位冲突。
      const claimedInv = await tx.supplierInvitation.updateMany({
        where: { id: inv.id, status: 'ACTIVE' },
        data: { status: 'USED', usedById: supplier.id, usedAt: new Date() },
      });
      if (claimedInv.count === 0) {
        throw new BadRequestException({ error: '邀请码已被使用或已失效', code: 'INVITATION_CONFLICT' });
      }
      return { user, supplier, customTags };
    });

    // 事务成功后才消费验证码：失败已回滚、码未烧，用户可原码重试（消费失败仅告警，不阻断成功结果）
    try {
      await this.verificationService.verifyRegistrationCode(dto.phone, dto.registrationCode);
    } catch { /* 数据已落库；验证码残留由 TTL 兜底，不影响本次注册结果 */ }

    const expireLabel = inv.expiresAt.toISOString().slice(0, 10);
    // 响应白名单化（同正式注册，2026-10-14）：passwordVault/PII 密文不外发
    const safeUser = { id: user.id, username: user.username, displayName: user.displayName, role: user.role, isActive: user.isActive };
    await this.notifyStageApprovers('STAFF', supplier.companyId, {
      type: 'SUPPLIER_PENDING',
      title: '新临时供应商注册待初审',
      content: `${supplier.name}（临时供应商，有效期至 ${expireLabel}）提交了注册申请，请前往初审。`,
      link: `/supplier/approval?supplierId=${supplier.id}`,
    });

    // 含自创业务标签时，额外提醒到供应商管理中心审核标签入池
    if (customTags.length) {
      await this.notifyCompanyApprovers(supplier.companyId, {
        type: 'SUPPLIER_PENDING',
        title: '新自创业务标签待审核',
        content: `${supplier.name} 注册时自创标签：${customTags.join('、')}，审核通过后将进入标签库供后续注册选择。`,
        link: '/supplier',
      });
    }

    return { user: safeUser, supplier, temporaryExpiresAt: inv.expiresAt, validityDays: inv.validityDays };
  }

  /**
   * 候选供应商对比面板：按 ID 批量取供应商库实时资料。
   *
   * 背景：对比维度扩到 13 项后，此前数据取自推荐负载（快照）——旧会话恢复的
   * 推荐结果无扩充字段，对比页大面积「—」。改为面板打开时按 supplierId 实时
   * 抓取库内资料（与 ai.service 推荐组装同源 include），对比数据永远以库为准。
   */
  /** 候选对比（公司视野过滤 2026-10-19）：含明文联系人电话（遴选/邀请场景裁定）——
   *  出视野 id 静默丢弃（结果列缺席），不得向视野外供应商出口资料。 */
  async compareProfiles(ids: string[], actor?: AuthenticatedUser, companyId?: string): Promise<Record<string, unknown>> {
    const cleaned = [...new Set((ids ?? []).map((i) => String(i).trim()).filter(Boolean))].slice(0, 12);
    if (cleaned.length === 0) return {};

    const f = actor ? supplierCompanyWhere(await this.companyScope.resolveScope(actor, companyId)) : {};
    const suppliers = await this.prisma.supplier.findMany({
      where: { id: { in: cleaned }, ...f },
      include: {
        contacts: { where: { isPrimary: true }, take: 2 },
        qualifications: { select: { name: true, type: true, status: true, validTo: true }, take: 5, orderBy: { createdAt: 'asc' } },
        evaluations: { select: { finalGrade: true }, orderBy: { createdAt: 'desc' } },
        bidSuppliers: { where: { project: { stage: { notIn: ['ARCHIVED'] } } }, select: { id: true } },
      },
    });

    const result: Record<string, unknown> = {};
    for (const s of suppliers) {
      const evals = (s as any).evaluations ?? [];
      result[s.id] = {
        supplierId: s.id,
        name: s.name,
        supplierNo: s.supplierNo,
        enterpriseType: s.enterpriseType,
        legalPerson: s.legalPerson,
        registeredCapital: s.registeredCapital || undefined,
        region: s.region || undefined,
        industry: s.industry || undefined,
        businessScope: s.businessScope || undefined,
        registeredAddress: s.registeredAddress || undefined,
        tags: (s.tags ?? []) as string[],
        qualifications: ((s as any).qualifications ?? []).map(
          (q: { name: string; type: string; status: string; validTo: Date | null }) => ({
            name: q.name,
            type: q.type,
            status: q.status,
            validTo: q.validTo ? q.validTo.toISOString().slice(0, 10) : undefined,
          }),
        ),
        contacts: ((s as any).contacts ?? []).map((c: { name: string; phone: string; isPrimary: boolean }) => ({
          name: c.name,
          // 遴选/邀请场景明文出口（2026-10-12 用户裁定）：对比面板用于敲定邀请名单并电话联系，
          // 此处无点击揭示机制，掩码即不可见；存储仍密封
          phone: openPiiForMask(c.phone),
          isPrimary: c.isPrimary,
        })),
        evaluation: evals.length > 0 ? { level: evals[0].finalGrade || '', count: evals.length } : undefined,
        activeProjects: ((s as any).bidSuppliers ?? []).length,
      };
    }
    return result;
  }

  async list(params: { status?: string; search?: string; page?: number; pageSize?: number; sort?: 'completeness' | 'createdAt'; enterpriseTypes?: string[]; dateFrom?: string; dateTo?: string; evalLevel?: string; qualificationStatus?: string; isTemporary?: boolean; reviewStage?: string; scopeUserId?: string; companyId?: string; actor?: AuthenticatedUser }) {
    const page = params.page ?? 1;
    const pageSize = params.pageSize ?? 20;
    const skip = (page - 1) * pageSize;
    const sortMode = params.sort ?? 'completeness';

    const where: any = {};
    // 公司域已注入的公司 id 集（null=未注入/全部视野）——leader 代初审展开前提取值
    let scopedCompanyIds: string[] | null = null;
    // 数据隔离：supplier 角色只能看到自己企业，防止跨企枚举与主联系人 PII 泄露。
    if (params.scopeUserId) where.userId = params.scopeUserId;
    // 公司级数据隔离（2026-10-16 多公司归属换形）：APPROVED link 存在性替代 where.companyId——
    // B 公司库可见已加入供应商；存量由 backfill 脚本镜像为 APPROVED link，PENDING 审批件不受影响。
    // admin 可 ?companyId= 切单/多公司（默认全部）、非 admin 强制本公司；supplier 角色走 scopeUserId
    // 既有收敛，不叠加公司过滤。
    if (!params.scopeUserId && params.actor) {
      const scope = await this.companyScope.resolveScope(params.actor, params.companyId);
      scopedCompanyIds = scopeCompanyIds(scope);
      // 审批流上下文（C1 终审修复 2026-10-19）：reviewStage 显式给定，或 status 正向选定
      // PENDING/RETURNED/REJECTED 之一 → 审批中心注册列表。exclude: 形式（库「全部」标签
      // exclude:PENDING,RETURNED）与缺省均为库视图——exclude 语义是「排除待审」而非「选定待审」，
      // 不触发双谓词。新注册件提交即落 Supplier.companyId，但 APPROVED link 要到 ADMIN 终审才
      // upsert（approve·终审事务）——单用 link 谓词会「角标有数（myPendingReviewCount 按
      // companyId 计）、列表却空」。审批流面改双谓词：APPROVED link 在视野 OR 主归属在视野；
      // 库视图保持 APPROVED link-only 不动（Task 7 口径，spec 裁定）。
      const approvalFlow = !!params.reviewStage
        || (!!params.status
          && !params.status.startsWith('exclude:')
          && ['PENDING', 'RETURNED', 'REJECTED'].includes(params.status));
      if (scopedCompanyIds !== null) {
        if (approvalFlow) {
          // 双谓词须单组 OR（Prisma 顶层字段为 AND 语义），放 where.AND 组——与 search 的顶层
          // where.OR、代审展开的 AND 追加均不冲突（各自 conjunctive）
          where.AND = [...(Array.isArray(where.AND) ? where.AND : []), {
            OR: [
              { companyLinks: { some: { companyId: { in: scopedCompanyIds }, status: 'APPROVED' } } },
              { companyId: { in: scopedCompanyIds } },
            ],
          }];
        } else {
          const w = supplierCompanyWhere(scope);
          if (w.companyLinks) where.companyLinks = (w as any).companyLinks;
        }
      }
    }
    if (params.status) {
      // 支持「排除若干状态」语义：前端「全部」标签传 `exclude:PENDING,RETURNED`，使默认列表不含待审核/退回补正。
      if (params.status.startsWith('exclude:')) {
        const excl = params.status.slice('exclude:'.length).split(',').filter(Boolean);
        where.status = excl.length === 1 ? { not: excl[0] } : { notIn: excl };
      } else {
        where.status = params.status;
      }
    }
    if (params.enterpriseTypes?.length) where.enterpriseType = { in: params.enterpriseTypes };
    if (params.dateFrom || params.dateTo) {
      where.createdAt = {};
      if (params.dateFrom) where.createdAt.gte = new Date(params.dateFrom);
      if (params.dateTo) where.createdAt.lte = new Date(params.dateTo + 'T23:59:59.999Z');
    }
    if (params.evalLevel) {
      where.evaluations = { some: { finalGrade: params.evalLevel } };
    }
    // 资质状态筛选按 validTo 派生（2026-09-29 S4 终稿）：qualifications.status 字段
    // 自创建后无人回写（默认'有效'恒不变）——此前选"已过期/即将过期"恒空；与资质预警
    // 面板同口径（已过期=validTo<今；即将过期=今~+30天；有效=null 或 ≥+30天）
    if (params.qualificationStatus === '已过期') {
      where.qualifications = { some: { validTo: { lt: new Date() } } };
    } else if (params.qualificationStatus === '即将过期') {
      const soon = new Date(); soon.setDate(soon.getDate() + 30);
      where.qualifications = { some: { validTo: { gte: new Date(), lt: soon } } };
    } else if (params.qualificationStatus === '有效') {
      const soon = new Date(); soon.setDate(soon.getDate() + 30);
      where.qualifications = { some: { OR: [{ validTo: null }, { validTo: { gte: soon } }] } };
    }
    // 临时供应商筛选（凭邀请码注册、有效期由邀请码绑定）。与状态可叠加，如 isTemporary=true & status=APPROVED。
    if (params.isTemporary === true) where.isTemporary = true;
    // 三级审批当前级筛选（2026-09-29，审批中心分列）：STAFF / LEADER / ADMIN。
    // admin 查 ADMIN 级时同步带上未归属孤儿件（companyId=null，2026-11-20 裁定：admin 禁代审、
    // 仅终审+孤儿兜底；原「无在编 leader/无办公账号公司」代审展开已废）：raw 路径按 __orphanExpand
    // 标记翻译 SQL，ORM 路径在查询前展开并剥离标记（标记不得泄入 Prisma 参数）。
    const orphanExpand = params.actor?.role === 'admin' && params.reviewStage === 'ADMIN';
    // leader 查 LEADER 级时带上本公司 STAFF 级代初审件（2026-10-09，代审保留）：公司无在编 staff 时
    // leader 代初审——权限/通知/角标均已达成，唯列表不可见（角标有数、列表却空）。
    // 前提：公司域已注入（scopedCompanyIds 非 null；2026-10-16 换形后自 link 注入点取值），
    // 否则不展开——无归属 leader 不得拖全库 STAFF 件。leader 视野恒单公司，取首 id 判 staff。
    const leaderExpand = params.actor?.role === 'leader' && params.reviewStage === 'LEADER'
      && scopedCompanyIds !== null && !(await this.companyHasActiveRole('staff', scopedCompanyIds[0]));
    if (params.reviewStage && !orphanExpand && !leaderExpand) where.reviewStage = params.reviewStage;
    if (orphanExpand) (where as any).__orphanExpand = true; // raw 路径翻译为 SQL；ORM 路径在查询前展开并剥离
    if (leaderExpand) (where as any).__leaderExpand = true; // 同上（两级 OR）
    // 退回补正/已驳回可见性（2026-09-30 用户裁定）：admin 全见；同公司 leader（公司管理员）全见
    // （公司域由 companyScope 已注入）；同公司 staff 仅见自己经手的（退回/驳回动作 reviewer=本人）。
    if (
      (params.status === 'RETURNED' || params.status === 'REJECTED') &&
      !params.reviewStage
    ) {
      // admin 不可见（2026-09-30 用户裁定）：退回/驳回仅归公司管理账号（leader 全见、staff 见自己经手）
      if (params.actor?.role === 'admin') {
        where.id = { in: [] }; // 恒空
      } else if (params.actor && params.actor.role === 'staff') {
        where.approvalRecords = { some: { action: params.status, reviewerUserId: params.actor.sub } };
      }
    }
    if (params.search) {
      where.OR = [
        { name: { contains: params.search, mode: 'insensitive' } },
        { creditCode: { contains: params.search } },
        { normalizedName: { contains: params.search, mode: 'insensitive' } },
        { tags: { hasSome: [params.search] } },
      ];
    }

    // 资料完整度排序：关键字段填充计数降序，同分按时间降序
    if (sortMode === 'completeness') {
      const res = await this.listByCompleteness(where, { page, pageSize });
      if (orphanExpand) this.markDelegatedReview(res.items);
      else if (leaderExpand) this.markDelegatedReview(res.items, ['STAFF']);
      this.openContactsPhone(res.items);
      return res;
    }

    // 孤儿展开（2026-11-20 admin 禁代审后仅剩）：内部标记 → ORM where 的 AND/OR 结构
    const ormWhere: any = where;
    if ((where as any).__orphanExpand) {
      delete ormWhere.__orphanExpand;
      // 终审件 + 未归属孤儿件（结果内的 LEADER/STAFF 级=孤儿，由 markDelegatedReview 打标供前端亮「待我审」）
      ormWhere.AND = [...(Array.isArray(where.AND) ? where.AND : []), {
        OR: [{ reviewStage: 'ADMIN' }, { companyId: null }],
      }];
    } else if ((where as any).__leaderExpand) {
      // leader 代初审展开（2026-10-09）：LEADER（本职）OR STAFF（本公司无 staff 的代审件）；
      // 公司域由 companyScope 注入的 where.companyLinks 限定（2026-10-16 换形）
      delete ormWhere.__leaderExpand;
      ormWhere.AND = [...(Array.isArray(where.AND) ? where.AND : []), {
        OR: [{ reviewStage: 'LEADER' }, { reviewStage: 'STAFF' }],
      }];
    }

    const [total, items] = await Promise.all([
      this.prisma.supplier.count({ where: ormWhere }),
      this.prisma.supplier.findMany({
        where: ormWhere,
        skip,
        take: pageSize,
        orderBy: { createdAt: 'desc' },
        include: {
          contacts: { where: { isPrimary: true } },
          _count: { select: { evaluations: true, qualifications: true, contacts: true } },
          evaluations: {
            select: { finalGrade: true, comprehensiveGrade: true, evidence: true },
            orderBy: { createdAt: 'desc' },
            take: 1,
          },
        },
      }),
    ]);

    // 批量附平均评分
    await this.attachAvgScores(items);
    this.openContactsPhone(items);
    if (orphanExpand) this.markDelegatedReview(items);
    else if (leaderExpand) this.markDelegatedReview(items, ['STAFF']);

    return { total, page, pageSize, items };
  }

  /** 联系人电话明文出口（2026-10-30 修）：list() 消费方全为操作面——审批中心、选取/邀请补选
   *  （确认通知页直接展示供人工联系）、Excel 导出——密文（sm1:...）直出即不可用（口径同遴选视图
   *  getSupplierSummaries / AI toRecommendation 的 openPiiForMask 先例，2026-10-12 用户裁定：
   *  操作场景无点击揭示机制，掩码/密文即不可见→明文）。浏览面（供应商库列表）不展示电话，无回归；
   *  身份证/邮箱仍保持密文不在操作面展示，需要时走详情端点的掩码+揭示链路。 */
  private openContactsPhone(items: any[]) {
    for (const it of items) {
      if (Array.isArray(it?.contacts)) {
        it.contacts = it.contacts.map((c: any) => ({ ...c, phone: this.safeOpenPii(c.phone) }));
      }
    }
  }

  /** 宽容拆封：损坏密文/钥不匹配返回 null（显示为空）——批量出口不得因单条坏数据 500，也不回吐密文 */
  private safeOpenPii(v: string | null | undefined): string | null {
    try { return openPiiForMask(v); } catch { return null; }
  }

  /** 代审件标记（A 方案 2026-10-08；2026-10-09 扩 STAFF 孤儿/leader 代初审）：
   *  admin 展开（ADMIN 级 OR 无 leader 公司的 LEADER 级 OR 无 staff 无 leader 公司的 STAFF 级）
   *  命中的 LEADER/STAFF 级项即代审件；leader 展开（LEADER OR 本公司 STAFF）仅 STAFF 级为代审——
   *  where 已限定前提，前端据此亮「待我审」。 */
  private markDelegatedReview(items: any[], stages: string[] = ['LEADER', 'STAFF']) {
    for (const it of items) {
      if (stages.includes(it.reviewStage)) it.delegatedReview = true;
    }
  }

  /** 按资料完整度排序（PostgreSQL raw query — 4 项关键字段各计 1 分） */
  private async listByCompleteness(
    where: any,
    pagination: { page: number; pageSize: number },
  ): Promise<{ total: number; page: number; pageSize: number; items: any[] }> {
    const { page, pageSize } = pagination;
    const skip = (page - 1) * pageSize;

    // Build WHERE clause with Prisma.sql for safety
    const conditions: Prisma.Sql[] = [];
    // 数据隔离：supplier 角色仅见本企业（与 list() 的 Prisma 路径 where.userId 对齐，否则 raw 路径会丢弃该过滤）。
    if (where.userId) conditions.push(Prisma.sql`s."userId" = ${where.userId}`);
    // 公司级数据隔离（2026-10-16 多公司归属）：link 存在性翻译——与 ORM 路径 companyLinks.some 同口径，
    // raw 路径漏译即静默 no-op（历史事故病根），改形状必须同步本件。companyId 参数只可能是
    // string 或 { in: string[] }（supplierCompanyWhere 产 { in }；string 分支为容错），逐元素
    // 参数化入 IN——对象本体不得直接插参（jsonb 500，2026-10-15 事故）。
    // C1 终审修复（2026-10-19）加译审批流双谓词（ORM 侧形状 where.AND[].OR[]）：
    // (EXISTS APPROVED link OR s."companyId" IN 视野集)；状态改自 where 形状读取（不再硬编码
    // 'APPROVED'）且空 in 集 → 恒 false（不再静默跳过=丢公司过滤）。
    const toCompanyIdList = (co: string | { in: string[] }): string[] => (typeof co === 'string' ? [co] : (co.in ?? []));
    const linkExistsSql = (companyId: string | { in: string[] }, status?: string): Prisma.Sql => {
      const list = toCompanyIdList(companyId);
      if (list.length === 0) return Prisma.sql`false`;
      // SupplierLinkStatus 枚举列同 SupplierStatus：参数化后须显式 cast，否则 PG 报
      // operator does not exist: "SupplierLinkStatus" = text（旧硬编码字面量无此问题）
      return Prisma.sql`EXISTS (SELECT 1 FROM "SupplierCompanyLink" l WHERE l."supplierId" = s.id AND l."companyId" IN (${Prisma.join(list)}) AND l."status" = ${status ?? 'APPROVED'}::"SupplierLinkStatus")`;
    };
    if (where.companyLinks?.some?.companyId) {
      conditions.push(linkExistsSql(where.companyLinks.some.companyId, where.companyLinks.some.status));
    }
    // 审批流双谓词组（C1）：AND 组内同时含 companyLinks 分支与 companyId 分支的 OR 组才翻译
    //（代审展开的 AND 组仅 reviewStage 分支，不在此列）
    for (const andPart of Array.isArray(where.AND) ? where.AND : []) {
      const orGroup = (andPart as any)?.OR;
      if (!Array.isArray(orGroup)) continue;
      const linkBranch = orGroup.find((o: any) => o?.companyLinks?.some?.companyId);
      const companyBranch = orGroup.find((o: any) => o?.companyId);
      if (!linkBranch || !companyBranch) continue;
      const list = toCompanyIdList(companyBranch.companyId);
      conditions.push(list.length === 0
        ? Prisma.sql`false`
        : Prisma.sql`(${linkExistsSql(linkBranch.companyLinks.some.companyId, linkBranch.companyLinks.some.status)} OR s."companyId" IN (${Prisma.join(list)}))`);
    }
    // status 列是 SupplierStatus 枚举，参数需显式 cast，否则 PG 报 operator does not exist: SupplierStatus = text
    if (where.status) {
      if (where.status.notIn) {
        conditions.push(Prisma.sql`s."status" <> ALL(${where.status.notIn}::"SupplierStatus"[])`);
      } else if (where.status.not) {
        conditions.push(Prisma.sql`s."status" <> ${where.status.not}::"SupplierStatus"`);
      } else {
        conditions.push(Prisma.sql`s."status" = ${where.status}::"SupplierStatus"`);
      }
    }
      // 三级审批当前级（2026-09-30）：raw 路径须与 ORM 路径同口径（此前漏配致过滤失效）
      if (where.reviewStage) conditions.push(Prisma.sql`s."reviewStage" = ${where.reviewStage}`);
      // admin 孤儿展开（2026-11-20 admin 禁代审，推翻 2026-10-08/09 代审展开）：终审件 + 未归属
      // 孤儿件（companyId IS NULL）——与 list() ORM 路径同口径。
      if ((where as any).__orphanExpand) {
        conditions.push(Prisma.sql`(s."reviewStage" = 'ADMIN' OR s."companyId" IS NULL)`);
      }
      // leader 代初审展开（2026-10-09）：LEADER（本职）OR STAFF（本公司无 staff 的代审件）；
      // 公司域由 where.companyLinks 翻译的既有条件限定（2026-10-16 换形），无需重复判 staff
      if ((where as any).__leaderExpand) {
        conditions.push(Prisma.sql`(s."reviewStage" = 'LEADER' OR s."reviewStage" = 'STAFF')`);
      }
      // admin 对退回/驳回不可见（同 ORM 口径）：恒空条件
      if (where.id && Array.isArray(where.id.in) && where.id.in.length === 0) {
        conditions.push(Prisma.sql`false`);
      }
      // 退回/驳回经手过滤（同 ORM 路径口径；staff 仅见自己经手的）
      if (where.approvalRecords?.some) {
        const ar = where.approvalRecords.some;
        conditions.push(Prisma.sql`EXISTS (SELECT 1 FROM "SupplierApprovalRecord" r WHERE r."supplierId" = s.id AND r."action" = ${ar.action} AND r."reviewerUserId" = ${ar.reviewerUserId})`);
      }
    if (where.OR) {
      // search: name ILIKE or creditCode contains
      const search = where.OR[0].name.contains;
      conditions.push(Prisma.sql`("name" ILIKE ${'%' + search + '%'} OR "creditCode" ILIKE ${'%' + search + '%'} OR "normalizedName" ILIKE ${'%' + search + '%'} OR EXISTS (SELECT 1 FROM unnest(s."tags") t WHERE t ILIKE ${'%' + search + '%'}))`);
    }
    // 以下为默认 completeness 排序路径此前丢弃的筛选——必须与 list() 的 Prisma 路径行为一致，
    // 否则前端「高级筛选/企业类型/日期/评价等级/资质状态」在默认排序下形同虚设。
    if (where.enterpriseType) {
      if (where.enterpriseType.in) {
        conditions.push(Prisma.sql`s."enterpriseType" = ANY(${where.enterpriseType.in})`);
      } else {
        conditions.push(Prisma.sql`s."enterpriseType" = ${where.enterpriseType}`);
      }
    }
    if (where.createdAt) {
      if (where.createdAt.gte) conditions.push(Prisma.sql`s."createdAt" >= ${where.createdAt.gte}`);
      if (where.createdAt.lte) conditions.push(Prisma.sql`s."createdAt" <= ${where.createdAt.lte}`);
    }
    if (where.evaluations?.some?.level) {
      conditions.push(Prisma.sql`EXISTS (SELECT 1 FROM "SupplierEvaluation" e WHERE e."supplierId" = s.id AND e."finalGrade" = ${where.evaluations.some.level}::"ExpertLevel")`);
    }
    // 资质状态筛选（S4 终稿）：Prisma 路径产出的 validTo 派生形状三态翻译；
    // 旧 status 形状保留兜底。raw 路径漏译即静默 no-op（:4099 实测两口径同返 12 的病根）
    if (where.qualifications?.some) {
      const q = where.qualifications.some;
      if (q.validTo?.lt && !q.validTo.gte) {
        // 已过期
        conditions.push(Prisma.sql`EXISTS (SELECT 1 FROM "SupplierQualification" q WHERE q."supplierId" = s.id AND q."validTo" < ${q.validTo.lt})`);
      } else if (q.validTo?.gte && q.validTo?.lt) {
        // 即将过期（窗口 [gte, lt)）
        conditions.push(Prisma.sql`EXISTS (SELECT 1 FROM "SupplierQualification" q WHERE q."supplierId" = s.id AND q."validTo" >= ${q.validTo.gte} AND q."validTo" < ${q.validTo.lt})`);
      } else if (Array.isArray(q.OR)) {
        // 有效（validTo IS NULL OR validTo >= 阈值）
        const threshold = (q.OR.find((o: any) => o.validTo?.gte)?.validTo as any)?.gte;
        if (threshold) {
          conditions.push(Prisma.sql`EXISTS (SELECT 1 FROM "SupplierQualification" q WHERE q."supplierId" = s.id AND (q."validTo" IS NULL OR q."validTo" >= ${threshold}))`);
        }
      } else if (q.status) {
        conditions.push(Prisma.sql`EXISTS (SELECT 1 FROM "SupplierQualification" q WHERE q."supplierId" = s.id AND q."status" = ${q.status})`);
      }
    }
    if (where.isTemporary === true) {
      conditions.push(Prisma.sql`s."isTemporary" = TRUE`);
    }
    const whereSql = conditions.length > 0
      ? Prisma.sql`WHERE ${Prisma.join(conditions, ' AND ')}`
      : Prisma.empty;

    const result = await this.prisma.$queryRaw<Array<{ id: string; total_count: bigint }>>`
      SELECT s.id, COUNT(*) OVER()::int AS total_count
      FROM "Supplier" s
      ${whereSql}
      ORDER BY (
        CASE WHEN s."creditCode" IS NOT NULL AND s."creditCode" != '' THEN 1 ELSE 0 END +
        CASE WHEN s."businessScope" IS NOT NULL AND s."businessScope" != '' THEN 1 ELSE 0 END +
        CASE WHEN s."registeredAddress" IS NOT NULL AND s."registeredAddress" != '' THEN 1 ELSE 0 END +
        CASE WHEN s."industry" IS NOT NULL AND s."industry" != '' THEN 1 ELSE 0 END
      ) DESC, s."createdAt" DESC
      LIMIT ${pageSize} OFFSET ${skip}
    `;

    const total = result.length > 0 ? Number(result[0].total_count) : 0;
    const ids = result.map((r: any) => r.id);

    if (ids.length === 0) {
      return { total, page, pageSize, items: [] };
    }

    const items = await this.prisma.supplier.findMany({
      where: { id: { in: ids } },
      include: {
        contacts: { where: { isPrimary: true } },
        _count: { select: { evaluations: true, qualifications: true, contacts: true } },
        evaluations: {
          select: { finalGrade: true, comprehensiveGrade: true, evidence: true },
          orderBy: { createdAt: 'desc' },
          take: 1,
        },
      },
    });

    const idOrder = new Map(ids.map((id, i) => [id, i]));
    items.sort((a, b) => (idOrder.get(a.id) ?? 0) - (idOrder.get(b.id) ?? 0));

    await this.attachAvgScores(items);

    return { total, page, pageSize, items };
  }

  /** 批量附综合评价概览到每个 supplier item */
  private async attachAvgScores(items: any[]) {
    if (items.length === 0) return;
    const ids = items.map(i => i.id);
    // 统计闸（方案B 多次评价）：众数概览等级按槽位去重计算（单人刷多条只算一票）——
    // groupBy 无法行级去重，改 findMany + latestSupplierEvals
    const evals = latestSupplierEvals(await this.prisma.supplierEvaluation.findMany({
      where: { supplierId: { in: ids } },
      select: { supplierId: true, finalGrade: true, evaluatorId: true, projectId: true, evaluationSource: true, createdAt: true, updatedAt: true },
    })).reduce<Array<{ supplierId: string; finalGrade: any; _count: { finalGrade: number } }>>((acc, e) => {
      let row = acc.find(r => r.supplierId === e.supplierId && r.finalGrade === e.finalGrade);
      if (!row) { row = { supplierId: e.supplierId, finalGrade: e.finalGrade, _count: { finalGrade: 0 } }; acc.push(row); }
      row._count.finalGrade++;
      return acc;
    }, []);
    // 对每个 supplier 取出现最多的 finalGrade 作为概览等级
    const gradeMap = new Map<string, ExpertLevel>();
    const countMap = new Map<string, Map<string, number>>();
    for (const e of evals) {
      if (!countMap.has(e.supplierId)) countMap.set(e.supplierId, new Map());
      countMap.get(e.supplierId)!.set(e.finalGrade, e._count.finalGrade);
    }
    for (const [sid, grades] of countMap) {
      let best = 'C';
      let bestCount = 0;
      for (const [g, c] of grades) {
        if (c > bestCount) { best = g; bestCount = c; }
      }
      gradeMap.set(sid, best as ExpertLevel);
    }
    for (const item of items) {
      // 字段名 _avgGrade 与前端（供应商库 / 评价页）读取一致；此前误写 _avgScore 致评价页平均等级列恒空。
      item._avgGrade = gradeMap.get(item.id) ?? null;
      // 最近一次评价等级：evaluations 已在查询中 take:1，取首个即可
      item._latestEvalLevel = item.evaluations?.[0]?.finalGrade ?? null;
    }
  }

  /** 公司视野越权判定（多公司归属 2026-10-16）：任一 APPROVED/DISABLED link 在视野 或 主归属在视野（未回填兜底）。
   *  全部不命中 → 复用 assertInScope 的 403 语义。DISABLED 也放行（终审 I2 2026-10-19）：与本公司
   *  存在非终态关系的供应商可查看档案——否则本公司停用 link 后详情页 403，「恢复」按钮不可达（死锁）；
   *  库可见性（列表 supplierCompanyWhere）仍 APPROVED-only，不受本判定影响。 */
  private async assertSupplierInScope(supplier: { id: string; companyId: string | null }, actor: AuthenticatedUser) {
    const scope = await this.companyScope.resolveScope(actor);
    if (scope.all) return;
    const ids = scope.companyIds;
    if (supplier.companyId != null && ids.includes(supplier.companyId)) return;
    const links = await this.prisma.supplierCompanyLink.findMany({
      where: { supplierId: supplier.id, companyId: { in: ids }, status: { in: ['APPROVED', 'DISABLED'] } },
      select: { id: true },
      take: 1,
    });
    if (links.length > 0) return;
    this.companyScope.assertInScope(supplier.companyId, scope); // 403 COMPANY_SCOPE_FORBIDDEN
  }

  async get(id: string, actor?: AuthenticatedUser) {
    const supplier = await this.prisma.supplier.findUnique({
      where: { id },
      include: {
        user: { select: { id: true, username: true, displayName: true, email: true, role: true, isActive: true } },
        contacts: true,
        qualifications: true,
        bankAccounts: { orderBy: { createdAt: 'asc' } },
        performances: { orderBy: { createdAt: 'desc' } },
        evaluations: { orderBy: { createdAt: 'desc' }, take: 10 },
        changeRecords: { orderBy: { createdAt: 'desc' }, take: 10 },
      },
    });
    if (!supplier) {
      // 自愈：供应商已被删除（直删库等非常规途径）时，指向它的
      // 待审批通知成为孤儿——点开 404 且待办计数不减。此处顺带 resolve 掉，
      // 待办列表下次刷新即消失；审批/拒绝/退回路径本来就会 resolve，不经过这里。
      await this.notificationService
        .resolveActionable('SUPPLIER_PENDING', `/supplier/${id}`)
        .catch(() => undefined);
    }
    // 公司级数据隔离（2026-09-26）：非 admin 直调他人公司供应商详情 → 403（admin 全视野放行；
    // supplier 角色另有归属校验，不走此闸；多公司归属 2026-10-16 起视野含 APPROVED link 公司）
    if (actor && actor.role !== 'supplier' && supplier) {
      await this.assertSupplierInScope(supplier, actor);
    }
    if (!supplier) return null;
    // 供应商编号（2026-10-22 用户口径·重编）：{归属公司编码}-{同公司入库序号}（如 SWHI-0001），
    // 与专家编号同体系；多公司挂靠以主归属 companyId 为准；无归属公司回退平台序列 supplierNo。
    // 序号按 (createdAt,id) 稳定排名、不滤状态（状态流转不改号）；存库 supplierNo 不动（种子/CI 序列对齐）。
    // 入库时间（2026-10-22 用户口径）：首次审批通过（SupplierApprovalRecord 首条 APPROVED）时刻，
    // 无审批留痕（种子直载等）回退注册提交时间 createdAt——详情页替代「注册 N 天」展示
    let entryAt: Date = supplier.createdAt;
    const firstApproved = await this.prisma.supplierApprovalRecord.findFirst({
      where: { supplierId: supplier.id, action: 'APPROVED' },
      orderBy: { createdAt: 'asc' },
      select: { createdAt: true },
    }).catch(() => null);
    if (firstApproved) entryAt = firstApproved.createdAt;
    let companyNo: string | null = null;
    if (supplier.companyId) {
      const [company, rank] = await Promise.all([
        this.prisma.company.findUnique({ where: { id: supplier.companyId }, select: { code: true } }),
        this.prisma.supplier.count({
          where: {
            companyId: supplier.companyId,
            OR: [
              { createdAt: { lt: supplier.createdAt } },
              { createdAt: supplier.createdAt, id: { lt: supplier.id } },
            ],
          },
        }),
      ]);
      if (company?.code) companyNo = `${company.code.toUpperCase()}-${String(rank + 1).padStart(4, '0')}`;
    }
    // PII 出口（等保+密评）：supplier 本人自视明文（归属校验在 controller，跨企访问 403 于响应前拦截）；
    // 管理端（admin/leader/staff）默认脱敏，明文走 reveal 端点（SensitiveAccessLog 审计）。
    if (actor?.role === 'supplier') {
      return {
        ...supplier,
        companyNo,
        entryAt: entryAt.toISOString(),
        user: supplier.user ? { ...supplier.user, email: openPii(supplier.user.email) } : supplier.user,
        legalPersonIdCard: openPii(supplier.legalPersonIdCard),
        legalPersonPhone: openPii(supplier.legalPersonPhone),
        contacts: supplier.contacts.map(c => ({ ...c, phone: openPii(c.phone), idCard: openPii(c.idCard), email: openPii(c.email) })),
        bankAccounts: supplier.bankAccounts.map(b => ({ ...b, accountNo: openPii(b.accountNo) })),
        changeRecords: supplier.changeRecords.map(r => ({ ...r, fieldLabel: supplierChangeFieldLabel(r.fieldName, r.fieldLabel), oldValue: openChangeValue(r.fieldName, r.oldValue), newValue: openChangeValue(r.fieldName, r.newValue) })),
      };
    }
    return {
      ...supplier,
      companyNo,
      entryAt: entryAt.toISOString(),
      user: supplier.user ? { ...supplier.user, email: maskEmail(openPiiForMask(supplier.user.email)) } : supplier.user,
      legalPersonIdCard: maskIdNumber(openPiiForMask(supplier.legalPersonIdCard)),
      legalPersonPhone: maskPhone(openPiiForMask(supplier.legalPersonPhone)),
      contacts: supplier.contacts.map(c => ({ ...c, phone: maskPhone(openPiiForMask(c.phone)), idCard: maskIdNumber(openPiiForMask(c.idCard)), email: maskEmail(openPiiForMask(c.email)) })),
      bankAccounts: supplier.bankAccounts.map(b => ({ ...b, accountNo: maskBankAccount(openPiiForMask(b.accountNo)) })),
      changeRecords: supplier.changeRecords.map(r => ({ ...r, fieldLabel: supplierChangeFieldLabel(r.fieldName, r.fieldLabel), oldValue: maskChangeValue(r.fieldName, r.oldValue), newValue: maskChangeValue(r.fieldName, r.newValue) })),
    };
  }

  async getRegisterStatus(userId: string) {
    const supplier = await this.prisma.supplier.findUnique({
      where: { userId },
      select: { id: true, name: true, status: true, returnReason: true, rejectReason: true, reviewStage: true },
    });
    if (!supplier) {
      throw new BadRequestException({ error: '供应商不存在', code: 'NOT_FOUND' });
    }
    return { ...supplier, reviewStageLabel: supplier.reviewStage ? SupplierService.REVIEW_STAGE_LABELS[supplier.reviewStage] : null };
  }

  /** 公开：按统一社会信用代码查审核进度（注册后/审批前用）。不返回 id 等内部字段。 */
  async getRegisterStatusByCreditCode(creditCode: string) {
    const supplier = await this.prisma.supplier.findFirst({
      where: { creditCode },
      select: { id: true, name: true, status: true, rejectReason: true, returnReason: true, urgedAt: true, reviewStage: true, withdrawCount: true },
    });
    if (!supplier) {
      // 不区分「不存在」与「无记录」，避免被用于枚举信用代码是否注册。
      return { found: false as const, name: null, status: null, reason: null, reviewedAt: null, urgedAt: null };
    }
    return this.buildPublicRegisterStatus(supplier);
  }

  /** 公开进度查询（按企业名称，2026-10-14）：名称精确匹配，不做模糊检索（防公开端点枚举供应商库）。
   *  - 唯一命中：与信用代码查询同构返回，另附 creditCode（公开工商信息）供前端「催促审核」按钮复用；
   *  - 同名多条：ambiguous + 候选列表（信用代码打码 6+8+4），提示改用信用代码精确查询；
   *  - 零命中：found:false，与信用代码路径口径一致。 */
  async getRegisterStatusByName(name: string) {
    const suppliers = await this.prisma.supplier.findMany({
      where: { name },
      orderBy: { createdAt: 'desc' },
      select: { id: true, name: true, creditCode: true, status: true, returnReason: true, urgedAt: true, reviewStage: true, withdrawCount: true },
    });
    if (suppliers.length === 0) {
      return { found: false as const, name: null, status: null, reason: null, reviewedAt: null, urgedAt: null };
    }
    if (suppliers.length > 1) {
      return {
        found: false as const,
        ambiguous: true as const,
        candidates: suppliers.slice(0, 5).map((s) => ({
          name: s.name,
          creditCodeMasked: s.creditCode ? `${s.creditCode.slice(0, 6)}********${s.creditCode.slice(-4)}` : '—',
          status: s.status,
          reviewStage: s.status === 'PENDING' ? (s.reviewStage ?? null) : null,
        })),
      };
    }
    return { ...(await this.buildPublicRegisterStatus(suppliers[0])), creditCode: suppliers[0].creditCode };
  }

  /** 公开进度查询的单供应商投影（信用代码/名称两条入口共用）。 */
  private async buildPublicRegisterStatus(supplier: {
    id: string; name: string; status: string; returnReason: string | null; urgedAt: Date | null; reviewStage: string | null; withdrawCount: number;
  }) {
    // 审核时间 = 最近一次审核动作（approve/reject/return）的留痕时间；无留痕则回退 updatedAt（如退回补正）。
    const latest = await this.prisma.supplierApprovalRecord.findFirst({
      where: { supplierId: supplier.id, action: { in: ['APPROVED', 'REJECTED', 'RETURNED'] } },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true, action: true },
    });

    // 审核完成 3 日后停止公开查询（2026-10-15 用户裁定）：终态（APPROVED/REJECTED）自最近一次
    // 审核动作起算 3 天；RETURNED 为可行动状态（供应商须看补正原因）不受限。截止后仅回
    // closedAfterCompletion 标记，不再披露状态/时间线。
    const QUERY_RETENTION_MS = 3 * 24 * 60 * 60 * 1000;
    if (['APPROVED', 'REJECTED'].includes(supplier.status)) {
      const doneAt = latest?.createdAt ?? null;
      if (doneAt && Date.now() - doneAt.getTime() > QUERY_RETENTION_MS) {
        return {
          found: false as const,
          closedAfterCompletion: true as const,
          name: null, status: null, reason: null, reviewedAt: null, urgedAt: null,
        };
      }
    }

    // 审核节点时间线（2026-10-15）：全部审批留痕逐条可见（级/动作/时间）；reason 仅对
    // RETURNED 节点披露（与既有口径一致——REJECTED 缘由可能含审核员内部备注）。
    const records = await this.prisma.supplierApprovalRecord.findMany({
      where: { supplierId: supplier.id },
      orderBy: { createdAt: 'asc' },
      select: { stage: true, action: true, reason: true, createdAt: true },
    });
    const timeline = records.map((r) => ({
      stage: r.stage ?? null,
      action: r.action,
      at: r.createdAt,
      reason: r.action === 'RETURNED' ? (r.reason || null) : null,
    }));

    // 公开查询仅对 RETURNED 状态返回补正说明（供应商需知如何修改）；REJECTED 等原因可能含
    // 审核员内部备注，不对未登录公开，避免信息泄露与信用代码枚举爬取。
    const reason = supplier.status === 'RETURNED' ? (supplier.returnReason || null) : null;
    const reviewed = latest && supplier.status !== 'PENDING' ? { at: latest.createdAt, action: latest.action } : null;
    return {
      found: true as const,
      name: supplier.name,
      status: supplier.status,
      // 三级审批进度（2026-09-29）：在审返回当前级标签；已入库/被拒为 null
      reviewStage: supplier.status === 'PENDING' ? (supplier.reviewStage ?? null) : null,
      reviewStageLabel: supplier.status === 'PENDING' && supplier.reviewStage
        ? SupplierService.REVIEW_STAGE_LABELS[supplier.reviewStage]
        : null,
      timeline,
      reason,
      reviewedAt: reviewed?.at ?? null,
      reviewedAction: reviewed?.action ?? null,
      urgedAt: supplier.urgedAt ?? null,
      withdrawCount: supplier.withdrawCount ?? 0,
    };
  }

  /** 供应商催促审核：向归属公司（Company）的采购工作人员（staff/leader/admin）发站内通知。
   *  公开接口（无需登录，凭信用代码定位），防刷限流已由 controller @Throttle 承担。
   *  业务约束：仅允许催促一次——urgedAt 非空即已催过；再次调用须距上次 ≥4 小时。 */
  async urgeReview(creditCode: string) {
    const supplier = await this.prisma.supplier.findUnique({
      where: { creditCode },
      select: { id: true, name: true, status: true, companyId: true, companyName: true, urgedAt: true },
    });
    if (!supplier) {
      throw new BadRequestException({ error: '未找到该信用代码对应的注册记录', code: 'SUPPLIER_NOT_FOUND' });
    }
    if (supplier.status === 'APPROVED') {
      throw new BadRequestException({ error: '该申请已审核通过，无需催促', code: 'ALREADY_APPROVED' });
    }

    // 催促频控：已催过且距上次 < 4 小时 → 拒绝（前端可据此禁用按钮）
    const UGE_COOLDOWN_MS = 4 * 3600 * 1000;
    if (supplier.urgedAt) {
      const elapsed = Date.now() - supplier.urgedAt.getTime();
      if (elapsed < UGE_COOLDOWN_MS) {
        const minutesLeft = Math.ceil((UGE_COOLDOWN_MS - elapsed) / 60000);
        throw new BadRequestException({
          error: `已催促过审核，请等待 ${Math.max(1, Math.ceil(minutesLeft / 60))} 小时后再试`,
          code: 'URGE_TOO_FREQUENT',
        });
      }
    }

    // 收件人：归属公司的管理账号（leader+staff）；公司无人时回退平台 admin（2026-09-26 与审批权限同口径）
    const recipients = supplier.companyId
      ? await this.prisma.user.findMany({
          where: { role: { in: ['staff', 'leader'] }, isActive: true, companyId: supplier.companyId },
          select: { id: true },
        })
      : [];
    const targets = recipients.length > 0
      ? recipients
      : await this.prisma.user.findMany({
          where: { role: 'admin', isActive: true },
          select: { id: true },
        });

    // 先记 urgedAt（幂等：并发下 updateMany 只成功一次，避免重复发通知）
    const claimed = await this.prisma.supplier.updateMany({
      where: { id: supplier.id, urgedAt: supplier.urgedAt ?? null },
      data: { urgedAt: new Date() },
    });

    if (targets.length > 0) {
      const companyLabel = supplier.companyName ?? '未归属';
      await Promise.all(targets.map((u) =>
        this.notificationService.create({
          userId: u.id,
          type: 'SUPPLIER_REVIEW_URGE',
          title: '供应商催促审核',
          content: `供应商「${supplier.name}」（${creditCode}）催促审核，请尽快处理。所属公司：${companyLabel}`,
          link: `/supplier/repository?id=${supplier.id}`,
        }),
      ));
    }

    return { success: true, notified: targets.length, urgedAt: supplier.urgedAt ? null : new Date() };
  }

  // ── 退回补正回填（2026-10-14）：RETURNED 申请凭「公司名+信用代码」匹配，
  //    短信验证码发主联系人手机 → 换发一次性补正 token（复用注册会话轨）→
  //    凭 token 拉取已填资料回填（PII 解封·本人场景）→ 补正后原位更新重新提交。──

  /** 补正身份链：公司名+信用代码精确匹配 RETURNED 申请；含主联系人（供发码/比对）。 */
  private async findReturnedSupplier(name: string, creditCode: string) {
    const supplier = await this.prisma.supplier.findFirst({
      where: { name: name.trim(), creditCode: creditCode.trim(), status: 'RETURNED' },
      include: { contacts: { where: { isPrimary: true }, take: 1 } },
    });
    return supplier;
  }

  /** submit 专用：仅按 creditCode 匹配 RETURNED 申请。creditCode 锁定不可改 + token 已证主联系人
   *  手机控制权，信用代码即身份锚；公司名是补正中的**可改**字段（spec §5，同步 normalizedName）——
   *  若按提交名匹配，改名后提交会 CORRECTION_NOT_FOUND 死循环。含主联系人（手机比对仍要）。
   *  request/verify/draft 三端点保持 name+creditCode 双因子不变（那是防枚举身份链）。 */
  private async findByCreditCodeReturned(creditCode: string) {
    const supplier = await this.prisma.supplier.findFirst({
      where: { creditCode: creditCode.trim(), status: 'RETURNED' },
      include: { contacts: { where: { isPrimary: true }, take: 1 } },
    });
    return supplier;
  }

  async requestCorrection(name: string, creditCode: string, clientIp: string) {
    const supplier = await this.findReturnedSupplier(name, creditCode);
    if (!supplier || supplier.contacts.length === 0) {
      return { maskedPhone: null as string | null }; // 同形响应防枚举
    }
    const phone = openPii(supplier.contacts[0].phone) as string; // contacts.phone 列 NOT NULL，上方已拦空联系人
    await this.verificationService.sendRegistrationCode(phone, clientIp, 'supplier_registration');
    return { maskedPhone: maskPhone(phone) };
  }

  async verifyCorrection(name: string, creditCode: string, code: string) {
    const supplier = await this.findReturnedSupplier(name, creditCode);
    if (!supplier || supplier.contacts.length === 0) {
      throw new BadRequestException({ error: '未找到待补正的注册申请', code: 'CORRECTION_NOT_FOUND' });
    }
    const phone = openPii(supplier.contacts[0].phone) as string;
    const { token, expiresIn } = await this.verificationService.verifyAndStartRegistrationSession(phone, code);
    return { correctionToken: token, expiresIn };
  }

  async getCorrectionDraft(token: string, name: string, creditCode: string) {
    // 纵深防御：falsy token 进 assertRegistrationSession 会撞 hashToken(undefined) 的
    // crypto TypeError → 500（controller 已拦，此处兜住任何未来直调 service 的调用方）
    if (!token || !name || !creditCode) {
      throw new BadRequestException({ error: '请提供补正 token、公司名称与统一社会信用代码', code: 'MISSING_CORRECTION_PARAMS' });
    }
    const { phone } = await this.verificationService.assertRegistrationSession(token);
    const supplier = await this.findReturnedSupplier(name, creditCode);
    if (!supplier || supplier.contacts.length === 0) {
      throw new BadRequestException({ error: '未找到待补正的注册申请', code: 'CORRECTION_NOT_FOUND' });
    }
    const primaryPhone = openPii(supplier.contacts[0].phone);
    if (primaryPhone !== phone) {
      throw new BadRequestException({ error: '验证手机号与申请主联系人手机号不一致', code: 'CORRECTION_PHONE_MISMATCH' });
    }
    return this.buildCorrectionDraft(supplier.id);
  }

  /** 补正草稿：解封 PII（本人场景），形状对齐注册提交字段 + 补正原因/当前级。
   *  拆封走容错 openPiiForMask：存量未密封行（明文）原样回填，严格 openPii 会抛错 → 回填端点 500（2026-11-30）。 */
  private async buildCorrectionDraft(supplierId: string) {
    const full = await this.prisma.supplier.findUnique({
      where: { id: supplierId },
      include: {
        contacts: { orderBy: { isPrimary: 'desc' } },
        qualifications: true,
        bankAccounts: true,
        performances: true,
      },
    });
    if (!full) throw new BadRequestException({ error: '申请不存在', code: 'NOT_FOUND' });
    return {
      name: full.name,
      creditCode: full.creditCode,
      enterpriseType: full.enterpriseType,
      legalPerson: full.legalPerson,
      legalPersonIdCard: openPiiForMask(full.legalPersonIdCard),
      legalPersonPhone: full.legalPersonPhone ? openPiiForMask(full.legalPersonPhone) : undefined,
      registeredAddress: full.registeredAddress,
      detailedAddress: full.detailedAddress ?? undefined,
      businessScope: full.businessScope,
      logoUrl: full.logoUrl ?? undefined,
      country: full.country ?? undefined,
      region: full.region ?? undefined,
      registeredCapital: full.registeredCapital ?? undefined,
      industry: full.industry ?? undefined,
      establishedDate: full.establishedDate ? full.establishedDate.toISOString().slice(0, 10) : undefined,
      companyProfile: full.companyProfile ?? undefined,
      socialInsuranceHeadcount: full.socialInsuranceHeadcount ?? undefined,
      companyEmail: full.companyEmail ?? undefined,
      companyWebsite: full.companyWebsite ?? undefined,
      companyId: full.companyId ?? undefined,
      companyName: full.companyName ?? undefined,
      tags: full.tags,
      contacts: full.contacts.map((c) => ({
        name: c.name, gender: c.gender ?? undefined,
        phone: openPiiForMask(c.phone), idCard: c.idCard ? openPiiForMask(c.idCard) : undefined,
        email: c.email ? openPiiForMask(c.email) : undefined, position: c.position ?? undefined, isPrimary: c.isPrimary,
      })),
      qualifications: full.qualifications.map((q) => ({
        type: q.type, name: q.name, fileUrl: q.fileUrl,
        attachments: q.attachments ?? [], validFrom: q.validFrom ? q.validFrom.toISOString().slice(0, 10) : undefined,
        validTo: q.validTo ? q.validTo.toISOString().slice(0, 10) : undefined,
      })),
      bankAccounts: full.bankAccounts.map((b) => ({
        accountName: b.accountName, bankName: b.bankName, bankBranch: b.bankBranch ?? undefined,
        accountNo: openPiiForMask(b.accountNo), isDefault: b.isDefault,
      })),
      performances: full.performances.map((p) => ({
        projectName: p.projectName, clientName: p.clientName ?? undefined,
        contractAmount: p.contractAmount ?? undefined, signDate: p.signDate ? p.signDate.toISOString().slice(0, 10) : undefined,
        description: p.description ?? undefined, proofFiles: p.proofFiles ?? [],
      })),
      returnReason: full.returnReason,
      reviewStage: full.reviewStage,
    };
  }

  async submitCorrection(dto: CorrectionSubmitDto) {
    const { phone } = await this.verificationService.assertRegistrationSession(dto.token);
    // 匹配仅按 creditCode（锁定不可改=身份锚）：公司名在补正中可改，按提交名匹配会让改名后提交死循环
    const supplier = await this.findByCreditCodeReturned(dto.creditCode);
    if (!supplier || supplier.contacts.length === 0) {
      throw new BadRequestException({ error: '未找到待补正的注册申请', code: 'CORRECTION_NOT_FOUND' });
    }
    if (openPii(supplier.contacts[0].phone) !== phone) {
      throw new BadRequestException({ error: '验证手机号与申请主联系人手机号不一致', code: 'CORRECTION_PHONE_MISMATCH' });
    }

    // ── F3（2026-10-14）：补齐 register 的三道闸（补正重提=一次完整的注册资料重报，
    //    缺闸会让被退回的必填项缺失/撞重申请再次流入审批）──
    // 闸一：营业执照必传（照 register 口径）
    const businessLicense = (dto.qualifications ?? []).find(
      (qualification) => qualification.type.trim() === '营业执照',
    );
    if (!businessLicense?.fileUrl) {
      throw new BadRequestException({ error: '正式注册须上传营业执照', code: 'REGISTRATION_LICENSE_REQUIRED' });
    }
    // 闸二：有且仅一名主要联系人
    if ((dto.contacts ?? []).filter((contact) => contact.isPrimary).length !== 1) {
      throw new BadRequestException({
        error: '正式注册须指定且只能指定一名主要联系人',
        code: 'REGISTRATION_PRIMARY_CONTACT_REQUIRED',
      });
    }
    // 闸三：法人/联系人身份证查重（自排除本申请旧数据——旧行将被 deleteMany 重建，命中他司才拦）
    if (dto.legalPersonIdCard) {
      const existingLegal = await this.prisma.supplier.findFirst({
        where: { legalPersonIdCardIdx: blindIndexPii(dto.legalPersonIdCard) ?? undefined, NOT: { id: supplier.id } },
        select: { id: true },
      });
      if (existingLegal) {
        throw new BadRequestException({ error: '该法定代表人身份证号已用于其他供应商注册', code: 'DUPLICATE_LEGAL_ID_CARD' });
      }
    }
    const correctionContactIdCards = dto.contacts.map(c => c.idCard?.trim()).filter((x): x is string => !!x);
    if (correctionContactIdCards.length > 0) {
      const existingContact = await this.prisma.supplierContact.findFirst({
        where: {
          idCardIdx: { in: correctionContactIdCards.map(c => blindIndexPii(c)).filter((x): x is string => !!x) },
          NOT: { supplierId: supplier.id },
        },
        select: { id: true },
      });
      if (existingContact) {
        throw new BadRequestException({ error: '该联系人身份证号已用于其他供应商注册', code: 'DUPLICATE_CONTACT_ID_CARD' });
      }
    }

    // 联系人手机号唯一性（2026-10-14 并行会话口径，同 register）：数组内查重 +
    // 主联系人全局占用（User.phoneIdx / 他供应商主联系人）——旧联系人行将被 deleteMany
    // 释放自身 phoneIdx，此处只拦被「其他」账号/供应商占用的手机号，给出明确错误而非裸撞唯一约束。
    // 撤回/驳回壳不占用手机号（2026-11-30 用户裁定：撤回 = 没注册成功）——两处查重均按壳状态排除。
    assertContactsArrayPhonesUnique(dto.contacts);
    const primary = dto.contacts.find((c) => c.isPrimary);
    if (primary) {
      const primaryIdx = blindIndexPii(primary.phone.trim());
      if (primaryIdx) {
        const dupUser = await this.prisma.user.findFirst({
          where: {
            phoneIdx: primaryIdx,
            NOT: { id: supplier.userId },
            supplier: { isNot: { status: { in: ['REJECTED', 'WITHDRAWN'] } } },
          },
          select: { id: true },
        });
        if (dupUser) {
          throw new BadRequestException({ error: '该手机号已绑定其他供应商账号，请更换', code: 'DUPLICATE_PHONE' });
        }
        const dupPrimaryContact = await this.prisma.supplierContact.findFirst({
          where: { phoneIdx: primaryIdx, isPrimary: true, NOT: { supplierId: supplier.id }, supplier: { status: { notIn: ['REJECTED', 'WITHDRAWN'] } } },
          select: { id: true },
        });
        if (dupPrimaryContact) {
          throw new BadRequestException({ error: '该手机号已是其他供应商的主要联系人，请更换', code: 'DUPLICATE_CONTACT_PHONE' });
        }
      }
    }

    const companyRef = await this.resolveSupplierCompany(dto.companyId, dto.companyName);

    // 附件：keepIds=DTO 引用的全部资产 id（已认领旧附件 + 未认领新附件）——清理旧附件的保留白名单；
    // claimIds=其中仍无主的子集——事务内 claim。两集合拆开是防「保留的旧附件被当垃圾清理」：
    // register 提交即 claim（uploaderId=userId）、return() 不清附件，补正保留的旧附件必然已认领，
    // 若把 claimIds 当 keepIds 用，保留中的旧附件会落入 notIn 反集被 MinIO+DB 双删（不可逆）。
    const { keepIds, claimIds } = await this.collectCorrectionAssetIds(dto, supplier.id);

    await this.prisma.$transaction(async (tx) => {
      // 乐观锁认领：仅 RETURNED 可补正。认领（置 PENDING + 主档覆写）、子表重建、附件 claim
      // 同一事务——任一步失败整体回滚，不留「PENDING 半态 + 旧子表」的中间状态。
      const claimed = await tx.supplier.updateMany({
        where: { id: supplier.id, status: 'RETURNED' },
        data: {
          name: dto.name,
          normalizedName: dto.name.trim().toLowerCase(),
          enterpriseType: dto.enterpriseType,
          legalPerson: dto.legalPerson,
          legalPersonIdCard: sealPii(dto.legalPersonIdCard || null) ?? null,
          legalPersonPhone: sealPii(dto.legalPersonPhone || null) ?? null,
          legalPersonIdCardIdx: blindIndexPii(dto.legalPersonIdCard) ?? null,
          registeredAddress: dto.registeredAddress,
          detailedAddress: dto.detailedAddress || null,
          businessScope: dto.businessScope,
          logoUrl: dto.logoUrl || null,
          country: dto.country || null,
          region: dto.region || null,
          registeredCapital: dto.registeredCapital || null,
          industry: dto.industry || null,
          establishedDate: dto.establishedDate ? new Date(dto.establishedDate) : null,
          companyProfile: dto.companyProfile || null,
          socialInsuranceHeadcount: dto.socialInsuranceHeadcount ?? null, // 企业信用步（2026-12-10）；旧壳未带存空
          companyEmail: dto.companyEmail || null,
          companyWebsite: dto.companyWebsite || null,
          tags: dto.tags,
          companyId: companyRef.id,
          companyName: companyRef.name,
          status: 'PENDING', // reviewStage 保留 = 回到被退回的那一级
        },
      });
      if (claimed.count === 0) {
        throw new BadRequestException({ error: '申请状态已变更，请刷新后重试', code: 'CONFLICT' });
      }

      await tx.supplierContact.deleteMany({ where: { supplierId: supplier.id } });
      await tx.supplierQualification.deleteMany({ where: { supplierId: supplier.id } });
      await tx.supplierBankAccount.deleteMany({ where: { supplierId: supplier.id } });
      await tx.supplierPerformance.deleteMany({ where: { supplierId: supplier.id } });
      await tx.supplier.update({
        where: { id: supplier.id },
        data: {
          contacts: { create: dto.contacts.map((c) => ({ name: c.name, gender: c.gender || null, phone: sealPii(c.phone) as string, phoneIdx: blindIndexPii(c.phone) ?? null, idCard: sealPii(c.idCard) ?? null, idCardIdx: blindIndexPii(c.idCard) ?? null, email: sealPii(c.email) ?? null, isPrimary: c.isPrimary, position: c.position })) },
          qualifications: { create: dto.qualifications.map((q) => ({ type: q.type, name: q.name, fileUrl: q.fileUrl, attachments: (q as any).attachments ?? undefined, validFrom: q.validFrom ? new Date(q.validFrom) : undefined, validTo: q.validTo ? new Date(q.validTo) : undefined })) },
          bankAccounts: dto.bankAccounts?.length ? { create: dto.bankAccounts.map((b) => ({ accountName: b.accountName, bankName: b.bankName, bankBranch: b.bankBranch || null, accountNo: sealPii(b.accountNo) as string, isDefault: b.isDefault ?? false })) } : undefined,
          performances: dto.performances?.length ? { create: dto.performances.map((p) => ({ projectName: p.projectName, clientName: p.clientName || null, contractAmount: p.contractAmount || null, signDate: p.signDate ? new Date(p.signDate) : undefined, description: p.description || null, proofFiles: p.proofFiles ?? [] })) } : undefined,
        },
      });
      if (claimIds.length) {
        const claimedAssets = await tx.fileAsset.updateMany({
          where: { id: { in: claimIds }, uploaderId: null },
          data: { uploaderId: supplier.userId },
        });
        if (claimedAssets.count !== claimIds.length) {
          throw new ConflictException({ error: '注册附件已被其他申请占用，请重新上传', code: 'REGISTRATION_ASSET_ALREADY_CLAIMED' });
        }
      }
    });

    // 事务成功后才消费一次性补正 token（同 registerTemporary 口径）：事务失败已整体回滚、
    // 状态仍 RETURNED、token 未烧——用户可凭原 token 修正后原样重试。
    await this.verificationService.consumeRegistrationSession(dto.token);

    // 清理被替换的旧附件（best-effort；keepIds=全部引用集，保留的旧附件不在清理范围）
    await this.deleteStaleCorrectionAssets(supplier.id, supplier.userId, keepIds);

    const stage = supplier.reviewStage ?? 'STAFF';
    // F2（2026-10-14）：补正可改归属公司（事务内已落 companyRef）——审批权按新公司校验，
    // 待办也须发新公司（旧 supplier.companyId 是改名/改归属前的快照）；文案用提交名 dto.name
    //（补正中改名后 supplier.name 是旧名，避免通知/审计回退旧名快照）。
    await this.notifyStageApprovers(stage, companyRef.id, {
      ...SupplierService.buildResubmitNotice(dto.name, stage),
      link: `/supplier/approval?supplierId=${supplier.id}`,
    });
    await this.audit(supplier.userId, 'SUPPLIER_RESUBMITTED', supplier.id, { name: dto.name, note: '补正提交' });

    return { success: true };
  }

  /** 收集补正提交的附件 FileAsset id，按用途拆两集合：
   *  - keepIds：DTO 引用的全部资产 id（**含已认领的旧附件**）——deleteStaleCorrectionAssets
   *    的保留白名单（旧附件经 register 已 claim 到本 user，引用保留即不清理）；
   *  - claimIds：其中仍 uploaderId=null 的子集——事务内 claim（已有主的不重复 claim）。
   *  URL 解析失败的（外部/伪造地址）→ 400（与 register 同口径：先逐条判无效再去重——
   *  同一文件被多项资质引用是合法场景，按未去重计数比对会误伤）。 */
  private async collectCorrectionAssetIds(dto: CorrectionSubmitDto, supplierId: string): Promise<{ keepIds: string[]; claimIds: string[] }> {
    const urls: string[] = [
      ...(dto.logoUrl ? [dto.logoUrl] : []),
      ...(dto.qualifications ?? []).flatMap((q) => [q.fileUrl, ...((q as any).attachments ?? []).map((a: any) => a.url)]),
      ...((dto.performances ?? []).flatMap((p) => (p.proofFiles ?? []).map((f) => f.url))),
    ];
    const parsed = urls.map((u) => registrationAssetIdFromUrl(u));
    if (parsed.some((id) => !id)) {
      throw new BadRequestException({ error: '注册附件必须通过本页上传，不接受外部或伪造文件地址', code: 'REGISTRATION_ASSET_URL_INVALID' });
    }
    const keepIds = [...new Set(parsed)] as string[];
    const unclaimed = await this.prisma.fileAsset.findMany({
      where: { id: { in: keepIds }, uploaderId: null },
      select: { id: true },
    });
    return { keepIds, claimIds: unclaimed.map((a) => a.id) };
  }

  private async deleteStaleCorrectionAssets(supplierId: string, userId: string, keepIds: string[]) {
    const stale = await this.prisma.fileAsset.findMany({
      where: { uploaderId: userId, category: { in: ['qualification', 'general'] }, id: { notIn: keepIds } },
      select: { id: true, key: true, sealedPath: true },
    });
    for (const a of stale) {
      try { await minioClient.removeObject(MINIO_BUCKET, a.key); } catch { /* best-effort */ }
      if (a.sealedPath) { try { await minioClient.removeObject(MINIO_BUCKET, a.sealedPath); } catch { /* best-effort */ } }
    }
    if (stale.length) await this.prisma.fileAsset.deleteMany({ where: { id: { in: stale.map((a) => a.id) } } });
  }

  // ── 供应商撤销申请（2026-11-25 spec）：审核中/补正中可自撤（限 3 次），撤回壳保留
  //    完整业务数据供信用代码回填；仅清账号密码断登录。镜像补正流三段式。──

  /** 撤回会话候选定位（名称+信用代码双因子；request/verify 对 PENDING/RETURNED/WITHDRAWN
   *  均可用——撤回确认与前撤回壳回填共用同一短信会话链路；submit/draft 各自再收窄状态） */
  private async findWithdrawSessionSupplier(name: string, creditCode: string) {
    return this.prisma.supplier.findFirst({
      where: { creditCode: creditCode.trim(), name: name.trim(), status: { in: ['PENDING', 'RETURNED', 'WITHDRAWN'] } },
      include: { contacts: { where: { isPrimary: true }, take: 1 } },
    });
  }

  /** 发码前核验供应商填写的注册手机号（2026-11-30 用户裁定：凭注册时填写的手机号 + 短信验证码确认本人操作）。
   *  注册口径「主联系人手机号 = 短信验证手机号」（REGISTRATION_PHONE_CONTACT_MISMATCH 闸），故比对主联系人即可。
   *  不符/无联系人/未命中三者同形返回——对外不可区分，防枚举主联系人手机号。
   *  撤回链路拆封一律走容错 openPiiForMask（严格 openPii 遇存量未密封行会抛错 → 公开端点 500）；
   *  仅作比对/定位，不放宽任何闸。 */
  private resolveWithdrawContactPhone(supplier: { contacts: Array<{ phone: string }> } | null, phone: string) {
    if (!supplier || supplier.contacts.length === 0) return null;
    const contactPhone = openPiiForMask(supplier.contacts[0].phone) as string;
    return contactPhone === phone.trim() ? contactPhone : null;
  }

  async requestWithdraw(name: string, creditCode: string, phone: string, clientIp: string) {
    const supplier = await this.findWithdrawSessionSupplier(name, creditCode);
    const contactPhone = this.resolveWithdrawContactPhone(supplier, phone);
    if (!contactPhone) {
      return { maskedPhone: null as string | null }; // 同形响应防枚举
    }
    await this.verificationService.sendRegistrationCode(contactPhone, clientIp, 'supplier_registration');
    return { maskedPhone: maskPhone(contactPhone) };
  }

  async verifyWithdraw(name: string, creditCode: string, code: string) {
    const supplier = await this.findWithdrawSessionSupplier(name, creditCode);
    if (!supplier || supplier.contacts.length === 0) {
      throw new BadRequestException({ error: '未找到对应的注册申请', code: 'WITHDRAW_NOT_FOUND' });
    }
    const phone = openPiiForMask(supplier.contacts[0].phone) as string;
    const { token, expiresIn } = await this.verificationService.verifyAndStartRegistrationSession(phone, code);
    return { withdrawToken: token, expiresIn };
  }

  async withdrawSubmit(token: string, name: string, creditCode: string) {
    if (!token || !name || !creditCode) {
      throw new BadRequestException({ error: '请提供撤回 token、公司名称与统一社会信用代码', code: 'MISSING_WITHDRAW_PARAMS' });
    }
    const { phone } = await this.verificationService.assertRegistrationSession(token);
    const supplier = await this.findWithdrawSessionSupplier(name, creditCode);
    if (!supplier || supplier.contacts.length === 0 || !['PENDING', 'RETURNED'].includes(supplier.status)) {
      throw new BadRequestException({ error: '未找到可撤销的注册申请', code: 'WITHDRAW_NOT_FOUND' });
    }
    if (openPiiForMask(supplier.contacts[0].phone) !== phone) {
      throw new BadRequestException({ error: '验证手机号与申请主联系人手机号不一致', code: 'WITHDRAW_PHONE_MISMATCH' });
    }
    if ((supplier.withdrawCount ?? 0) >= SUPPLIER_WITHDRAW_LIMIT) {
      throw new BadRequestException({ error: '撤回次数已达上限，如有疑问请联系采购中心', code: 'WITHDRAW_LIMIT_REACHED' });
    }
    const stage = supplier.reviewStage ?? 'STAFF';
    const claimed = await this.prisma.supplier.updateMany({
      where: { id: supplier.id, status: { in: ['PENDING', 'RETURNED'] } },
      data: { status: 'WITHDRAWN', returnReason: null, withdrawCount: { increment: 1 } },
    });
    if (claimed.count === 0) {
      throw new BadRequestException({ error: '申请状态已变更，请刷新后重试', code: 'CONFLICT' });
    }
    await this.clearSupplierPendingTodos(supplier.id);
    await this.notifyStageApprovers(stage, supplier.companyId, {
      type: 'SUPPLIER_WITHDRAWN',
      title: '供应商撤回注册申请',
      content: `${supplier.name} 已主动撤回注册申请，本次审批终止；该企业重新注册时将从初审重新走审。`,
      link: '/supplier/approval',
    });
    await this.audit(supplier.userId, 'SUPPLIER_WITHDRAWN', supplier.id, {
      name: supplier.name, withdrawCount: (supplier.withdrawCount ?? 0) + 1,
    });
    await this.recordApproval(supplier.id, 'WITHDRAWN', supplier.userId, '供应商自行撤回申请', stage, []);
    // 账号清理（轻量，非 purge）：业务数据与子表保留（撤回后可凭信用代码回填），仅断登录
    await this.prisma.user.update({
      where: { id: supplier.userId },
      data: { passwordHash: null, passwordVault: null, isActive: false },
    }).catch((err: any) => console.error(`[withdraw] 账号清理失败 supplier=${supplier.id}`, err?.message ?? err));
    await this.verificationService.consumeRegistrationSession(token);
    return { success: true };
  }

  async getWithdrawDraft(token: string, name: string, creditCode: string) {
    if (!token || !name || !creditCode) {
      throw new BadRequestException({ error: '请提供撤回 token、公司名称与统一社会信用代码', code: 'MISSING_WITHDRAW_PARAMS' });
    }
    const { phone } = await this.verificationService.assertRegistrationSession(token);
    const supplier = await this.prisma.supplier.findFirst({
      where: { creditCode: creditCode.trim(), name: name.trim(), status: 'WITHDRAWN' },
      include: { contacts: { where: { isPrimary: true }, take: 1 } },
    });
    if (!supplier || supplier.contacts.length === 0) {
      throw new BadRequestException({ error: '未找到已撤回的申请', code: 'WITHDRAW_NOT_FOUND' });
    }
    if (openPiiForMask(supplier.contacts[0].phone) !== phone) {
      throw new BadRequestException({ error: '验证手机号与申请主联系人手机号不一致', code: 'WITHDRAW_PHONE_MISMATCH' });
    }
    return this.buildCorrectionDraft(supplier.id);
  }

  /** 查询供应商审核历史（不可变留痕，按时间倒序）。 */
  async getApprovalHistory(supplierId: string) {
    const records = await this.prisma.supplierApprovalRecord.findMany({
      where: { supplierId },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true, action: true, stage: true, reason: true, attachmentIds: true, snapshot: true, createdAt: true,
        // role（2026-10-08 A 方案）：LEADER 级被 admin 完成=代复审、STAFF 级被 leader 完成=代初审，
        // 留痕展示侧据此加徽标，杜绝「采购中心管理员担任复审」的误读。
        reviewer: { select: { id: true, displayName: true, username: true, role: true } },
      },
    });
    return records;
  }

  /** 补正变更清单（2026-11-24 spec）：退回时点快照 vs 当前申请自动比对。
   *  展示条件=存在 RETURNED 留痕且 status∈{RETURNED,PENDING}（注册流程未终局，三级续审人人可看）；
   *  退回原因取留痕记录 reason（权威）——Supplier.returnReason 列会被缺陷 approve 清空。 */
  async getCorrectionDiff(supplierId: string) {
    const supplier = await this.prisma.supplier.findUnique({
      where: { id: supplierId },
      select: { id: true, status: true },
    });
    if (!supplier) throw new NotFoundException('供应商不存在');
    if (!['RETURNED', 'PENDING'].includes(supplier.status)) return { hasRound: false };
    const lastReturned = await this.prisma.supplierApprovalRecord.findFirst({
      where: { supplierId, action: 'RETURNED' },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true, reason: true, snapshot: true },
    });
    if (!lastReturned) return { hasRound: false };
    return {
      hasRound: true,
      returnedAt: lastReturned.createdAt.toISOString(),
      returnReason: lastReturned.reason ?? null,
      sections: buildCorrectionDiff(lastReturned.snapshot as Record<string, unknown>, await this.buildApprovalSnapshot(supplierId) as Record<string, unknown>),
    };
  }

  /** 审批留痕附件解析（2026-09-30）：FileAsset id → 文件名/大小（历史与 stepper 展示用） */
  async resolveApprovalAttachments(ids: string[]) {
    if (!ids.length) return [];
    ids = [...new Set(ids)].slice(0, 200); // 加固：去重 + 上限
    const assets = await this.prisma.fileAsset.findMany({
      where: { id: { in: ids } },
      select: { id: true, originalName: true, size: true, mimeType: true },
    });
    const map = new Map(assets.map(a => [a.id, a]));
    return ids
      .map(id => map.get(id))
      .filter((a): a is { id: string; originalName: string; size: number; mimeType: string } => !!a)
      .map(a => ({ id: a.id, name: a.originalName, size: a.size, mimeType: a.mimeType }));
  }

  /** 全量审批记录（2026-09-30 用户裁定，admin only）：跨供应商全流程记录，
   *  含三级通过（STAFF/LEADER/ADMIN）+ 驳回 + 退回补正；倒序（最新在前）。 */
  async listAllApprovalRecords() {
    const records = await this.prisma.supplierApprovalRecord.findMany({
      orderBy: { createdAt: 'desc' },
      take: 500,
      select: {
        id: true, action: true, stage: true, reason: true, attachmentIds: true, createdAt: true,
        reviewer: { select: { id: true, displayName: true, username: true, role: true } },
        supplier: { select: { id: true, name: true, creditCode: true, status: true, reviewStage: true, companyName: true } },
      },
    });
    return records;
  }

  /** 注册前查重：统一社会信用代码（组织机构代码，硬拦截）、法定代表人身份证号、联系人身份证号（软提示）。
   *  公开端点，只回传「是否重复」布尔值，不回传命中的供应商名称/编号等敏感信息。 */
  async checkDuplicate(fields: { creditCode?: string; legalPersonIdCard?: string; contactIdCard?: string; phone?: string; companyId?: string; companyName?: string }) {
    // creditCodeIsTemporary/TemporaryExpired（2026-10-16）：临时过期不改 status（仍 APPROVED），
    // 前端凭这两个事实字段区分「临时已过期→引导登录页续期」与其他命中状态。
    const result: {
      creditCode: boolean;
      legalPersonIdCard: boolean;
      contactIdCard: boolean;
      phone: boolean;
      creditCodeStatus: string | null;
      creditCodeIsTemporary: boolean;
      creditCodeTemporaryExpired: boolean;
      registeredElsewhere: boolean;
    } = {
      creditCode: false,
      legalPersonIdCard: false,
      contactIdCard: false,
      phone: false,
      creditCodeStatus: null,
      creditCodeIsTemporary: false,
      creditCodeTemporaryExpired: false,
      registeredElsewhere: false,
    };

    const creditCode = (fields.creditCode ?? '').trim().toUpperCase();
    // 撤回/驳回壳（2026-11-30 用户裁定）：撤回 = 没注册成功——壳行保留的法人证号/联系人证号/手机号
    // 不算「已注册占用」，按信用代码命中的壳在下方三项查重里自排除（register 的 F1 自排除同口径）。
    // 撤回壳与驳回壳不同：purge 已清空驳回壳资料，撤回壳资料完整保留，不自排除必自命中。
    let reopenShell: { id: string } | null = null;
    if (creditCode) {
      const hit = await this.prisma.supplier.findFirst({
        where: { creditCode },
        select: { id: true, status: true, isTemporary: true, temporaryExpiresAt: true },
      });
      result.creditCode = !!hit;
      result.creditCodeStatus = hit?.status ?? null;
      result.creditCodeIsTemporary = !!hit?.isTemporary;
      result.creditCodeTemporaryExpired =
        !!hit?.isTemporary && !!hit?.temporaryExpiresAt && hit.temporaryExpiresAt < new Date();
      // 多公司归属（2026-10-16）：他司已有在库账号且本公司未入 → 提示走「申请加入」而非拦死。
      // 防公开端点枚举：只回布尔，不回公司名。
      if (hit && ['APPROVED', 'DISABLED', 'BLACKLIST'].includes(hit.status)) {
        const candidate = await this.findCompanyRef(fields.companyId, fields.companyName);
        const link = candidate
          ? await this.prisma.supplierCompanyLink.findUnique({
              where: { supplierId_companyId: { supplierId: hit.id, companyId: candidate.id } },
              select: { status: true },
            })
          : null;
        result.registeredElsewhere = link?.status !== 'APPROVED';
      }
      if (hit && ['REJECTED', 'WITHDRAWN'].includes(hit.status)) reopenShell = hit;
    }

    const legalPersonIdCard = (fields.legalPersonIdCard ?? '').trim();
    if (legalPersonIdCard) {
      const hit = await this.prisma.supplier.findFirst({
        where: {
          legalPersonIdCardIdx: blindIndexPii(legalPersonIdCard) ?? undefined, // 密文列等值查重走盲索引
          ...(reopenShell ? { NOT: { id: reopenShell.id } } : {}),
        },
        select: { id: true },
      });
      result.legalPersonIdCard = !!hit;
    }

    const contactIdCard = (fields.contactIdCard ?? '').trim();
    if (contactIdCard) {
      const hit = await this.prisma.supplierContact.findFirst({
        where: {
          idCardIdx: blindIndexPii(contactIdCard) ?? undefined,
          ...(reopenShell ? { NOT: { supplierId: reopenShell.id } } : {}),
        },
        select: { id: true },
      });
      result.contactIdCard = !!hit;
    }

    // 手机号查重（2026-10-16）：与提交口径同路数（registerTemporary/register 的 User.phoneIdx 盲索引查重），
    // 失焦预检用——公开端点，仅回布尔，靠限流兜底防枚举。
    // 撤回/驳回壳的 User 不算占用（其申请未成为账号；失焦预检不带信用代码无从自排除，按壳状态整体豁免）——
    // 真被他人账号占用仍由 register 的 F1 查重 400 兜底。
    const phone = (fields.phone ?? '').trim();
    if (phone) {
      const hit = await this.prisma.user.findFirst({
        where: {
          phoneIdx: blindIndexPii(phone) ?? undefined,
          supplier: { isNot: { status: { in: ['REJECTED', 'WITHDRAWN'] } } },
        },
        select: { id: true },
      });
      result.phone = !!hit;
    }

    return result;
  }

  private async audit(userId: string, action: string, resourceId: string, details?: any) {
    // 审计写入失败不应阻断业务流程，但必须可观测——静默吞错会让 DB 故障期的合规审计悄悄丢失。
    await this.prisma.auditLog.create({ data: { userId, action, resourceType: 'supplier', resourceId, details: details ?? {} } })
      .catch((err: any) => console.error(`[audit] 写入失败 action=${action} resource=${resourceId}`, err?.message ?? err));
  }

  /** 构建审核历史快照：审核时点申请全部信息（不可变留痕的数据源） */
  // 业务标签库

  /** 公开：注册页可选标签（仅 APPROVED，按名称排序） */
  async listApprovedBusinessTags() {
    return this.prisma.businessTag.findMany({
      where: { status: 'APPROVED' },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    });
  }

  /** 管理端：标签列表（默认全部，可按状态过滤），含自创来源供应商名。
   *  公司隔离（2026-11-20）：按来源供应商注入审批流双谓词（APPROVED link OR 注册主归属
   *  companyId）——注册/临时注册自创标签时供应商尚在三级审批、无 APPROVED link，只有
   *  companyId；变更引入的库外标签来自 APPROVED 供应商、走 link。无来源供应商的标签
   *  （SetNull/迁移件）仅 admin 可见，同注册审批「未归属归 admin 代审」口径。 */
  async listBusinessTags(status?: 'PENDING' | 'APPROVED' | 'REJECTED', actor?: AuthenticatedUser, companyId?: string) {
    const scope = actor ? await this.companyScope.resolveScope(actor, companyId) : null;
    const ids = scope ? scopeCompanyIds(scope) : null;
    return this.prisma.businessTag.findMany({
      where: {
        ...(status ? { status } : {}),
        ...(ids !== null ? {
          createdBySupplier: {
            OR: [
              { companyLinks: { some: { companyId: { in: ids }, status: 'APPROVED' } } },
              { companyId: { in: ids } },
            ],
          },
        } : {}),
      },
      select: {
        id: true, name: true, status: true, source: true, createdAt: true, reviewedAt: true,
        // id（2026-10-08）：审核面板按来源供应商合并分组的分组键
        createdBySupplier: { select: { id: true, name: true, supplierNo: true } },
        reviewedBy: { select: { displayName: true } },
      },
      orderBy: [{ status: 'asc' }, { createdAt: 'desc' }],
    });
  }

  /** 业务标签公司闸（:id 越权 403，2026-11-20）：标签来源供应商须在视野内（双谓词同
   *  listBusinessTags）；无来源供应商的标签归 admin。actor 缺省（脚本/内部调用）不设闸。 */
  private async assertBusinessTagInScope(tag: { createdBySupplierId: string | null }, actor?: AuthenticatedUser) {
    if (!actor) return;
    const scope = await this.companyScope.resolveScope(actor);
    if (scope.all) return;
    const ids = scopeCompanyIds(scope);
    if (ids === null) return;
    if (!tag.createdBySupplierId
      || !(await this.prisma.supplier.findFirst({
        where: {
          id: tag.createdBySupplierId,
          OR: [
            { companyLinks: { some: { companyId: { in: ids }, status: 'APPROVED' } } },
            { companyId: { in: ids } },
          ],
        },
        select: { id: true },
      }))) {
      throw new ForbiddenException({ error: '该数据不属于本公司，无权访问', code: 'COMPANY_SCOPE_FORBIDDEN' });
    }
  }

  /** 审核通过：PENDING → APPROVED（入池，后续注册可选） */
  async approveBusinessTag(id: string, reviewerUserId?: string, actor?: AuthenticatedUser) {
    const tag = await this.prisma.businessTag.findUnique({ where: { id } });
    if (!tag) throw new BadRequestException({ error: '标签不存在', code: 'NOT_FOUND' });
    if (tag.status !== 'PENDING') throw new BadRequestException({ error: '该标签不在待审核状态', code: 'INVALID_STATUS' });
    await this.assertBusinessTagInScope(tag, actor);
    const updated = await this.prisma.businessTag.update({
      where: { id },
      data: { status: 'APPROVED', reviewedById: reviewerUserId ?? null, reviewedAt: new Date() },
    });
    // 2026-09-27 待办闭环：标签入池通知（link=/supplier）随审批消音
    // 2026-11-12 举一反三收紧（与 PROFILE_CHANGE 2026-09-29 精确消音同款）：generic link
    // 行按供应商名归因——甲司标签审毕只清甲司的待办，并行在审的乙司不受牵连；此前
    // 无条件全清 generic 行，审批人关于其它在审标签的待办会凭空消失（漏审）。
    const tagSupplier = await this.prisma.supplier.findUnique({
      where: { id: tag.createdBySupplierId ?? '' },
      select: { name: true },
    }).catch(() => null);
    await this.notificationService.resolveActionableBySupplierName('SUPPLIER_PENDING', '/supplier', tagSupplier?.name).catch(() => {});
    return updated;
  }

  /** 审核拒绝：PENDING → REJECTED（不入池；供应商资料中已使用的标签文本不受影响） */
  async rejectBusinessTag(id: string, reviewerUserId?: string, actor?: AuthenticatedUser) {
    const tag = await this.prisma.businessTag.findUnique({ where: { id } });
    if (!tag) throw new BadRequestException({ error: '标签不存在', code: 'NOT_FOUND' });
    if (tag.status !== 'PENDING') throw new BadRequestException({ error: '该标签不在待审核状态', code: 'INVALID_STATUS' });
    await this.assertBusinessTagInScope(tag, actor);
    const updated = await this.prisma.businessTag.update({
      where: { id },
      data: { status: 'REJECTED', reviewedById: reviewerUserId ?? null, reviewedAt: new Date() },
    });
    // 同 approveBusinessTag：按供应商名归因消音（2026-11-12），不无条件全清 generic 行
    const tagSupplier = await this.prisma.supplier.findUnique({
      where: { id: tag.createdBySupplierId ?? '' },
      select: { name: true },
    }).catch(() => null);
    await this.notificationService.resolveActionableBySupplierName('SUPPLIER_PENDING', '/supplier', tagSupplier?.name).catch(() => {});
    return updated;
  }

  private async buildApprovalSnapshot(supplierId: string) {
    const supplier = await this.prisma.supplier.findUnique({
      where: { id: supplierId },
      include: {
        contacts: { orderBy: { isPrimary: 'desc' } },
        qualifications: true,
        bankAccounts: true,
        performances: true,
        user: { select: { username: true, displayName: true, email: true } },
      },
    });
    if (!supplier) return null;
    return {
      name: supplier.name,
      creditCode: supplier.creditCode,
      supplierNo: supplier.supplierNo,
      enterpriseType: supplier.enterpriseType,
      legalPerson: supplier.legalPerson,
      legalPersonIdCard: maskIdNumber(openPiiForMask(supplier.legalPersonIdCard)), // 审批快照出口脱敏（等保+密评）
      legalPersonPhone: maskPhone(openPiiForMask(supplier.legalPersonPhone)),
      registeredAddress: supplier.registeredAddress,
      detailedAddress: supplier.detailedAddress,
      businessScope: supplier.businessScope,
      logoUrl: supplier.logoUrl,
      organizationCode: supplier.organizationCode,
      country: supplier.country,
      region: supplier.region,
      registeredCapital: supplier.registeredCapital,
      industry: supplier.industry,
      companyEmail: supplier.companyEmail,
      companyWebsite: supplier.companyWebsite,
      // 补正可改、审批人需比对的变化面（2026-11-24 补正变更清单）：归属公司/成立日期/企业简介
      companyId: supplier.companyId,
      companyName: supplier.companyName,
      establishedDate: supplier.establishedDate ? supplier.establishedDate.toISOString().slice(0, 10) : null,
      companyProfile: supplier.companyProfile,
      socialInsuranceHeadcount: supplier.socialInsuranceHeadcount, // 企业信用步（2026-12-10）补正变化面
      tags: supplier.tags,
      isTemporary: supplier.isTemporary,
      account: { username: supplier.user?.username, displayName: supplier.user?.displayName, email: maskEmail(openPiiForMask(supplier.user?.email)) },
      contacts: supplier.contacts.map(c => ({ name: c.name, gender: c.gender, phone: maskPhone(openPiiForMask(c.phone)), idCard: maskIdNumber(openPiiForMask(c.idCard)), email: maskEmail(openPiiForMask(c.email)), position: c.position, isPrimary: c.isPrimary })),
      qualifications: supplier.qualifications.map(q => ({ type: q.type, name: q.name, fileUrl: q.fileUrl, attachments: q.attachments, validFrom: q.validFrom, validTo: q.validTo })),
      bankAccounts: supplier.bankAccounts.map(b => ({ id: b.id, accountName: b.accountName, bankName: b.bankName, bankBranch: b.bankBranch, accountNo: maskBankAccount(openPiiForMask(b.accountNo)), isDefault: b.isDefault })),
      performances: supplier.performances.map(p => ({ id: p.id, projectName: p.projectName, clientName: p.clientName, contractAmount: p.contractAmount, signDate: p.signDate, description: p.description, proofFiles: p.proofFiles })),
    };
  }

  /** 写入不可变审核历史（approve/reject/return 调用）。失败不阻断审核流程但记录告警。 */
  private async recordApproval(supplierId: string, action: 'APPROVED' | 'REJECTED' | 'RETURNED' | 'WITHDRAWN', reviewerUserId: string | undefined, reason?: string, stage?: string, rawAttachmentIds: string[] = []) {
    const snapshot = await this.buildApprovalSnapshot(supplierId);
    if (!snapshot) return;
    // 附件加固（2026-09-30）：去重 + 上限 10 + 校验 FileAsset 真实存在（防伪造 id 入留痕）
    const unique = [...new Set(rawAttachmentIds)].slice(0, 10);
    const attachmentIds = unique.length
      ? (await this.prisma.fileAsset.findMany({ where: { id: { in: unique } }, select: { id: true } })).map(a => a.id)
      : [];
    if (attachmentIds.length < unique.length) {
      this.logger.warn(`[approval-record] 附件 id 部分无效（${unique.length - attachmentIds.length} 个），已过滤`);
    }
    await this.prisma.supplierApprovalRecord.create({
      data: { supplierId, action, stage: stage ?? null, reviewerUserId: reviewerUserId ?? null, reason: reason ?? null, attachmentIds, snapshot },
    }).catch((err: any) => console.error(`[approval-record] 写入失败 supplier=${supplierId} action=${action}`, err?.message ?? err));
  }

  /** 三级注册审批·通过（2026-09-29）：
   *  reviewStage=STAFF（同公司 staff，通过须填同意缘由）→ LEADER（同公司 leader，可见 staff 缘由，须填缘由）
   *  → ADMIN（平台 admin 终审确认）→ APPROVED + 账号激活。
   *  STAFF/LEADER 通过仅推进级；ADMIN 通过才落终态。乐观锁按当前级防并发双审。 */
  async approve(id: string, userId?: string, reason?: string, attachmentIds: string[] = []) {
    const supplier = await this.prisma.supplier.findUnique({ where: { id }, include: { user: true } });
    if (!supplier) {
      throw new BadRequestException({ error: '供应商不存在', code: 'NOT_FOUND' });
    }
    // 补正中禁审（2026-11-23 用户裁定）：退回补正后须等供应商重提（status 回 PENDING）
    // 才能继续审——此前 RETURNED 可直接审（不等重提）且通过只推进级不改 status，
    // 产生 status=RETURNED+级已推进的悬挂态（生产实录 SUP-000016）。
    if (supplier.status === 'RETURNED') {
      throw new BadRequestException({ error: '该申请已退回补正，待供应商重新提交后才能审核', code: 'AWAITING_RESUBMISSION' });
    }
    if (supplier.status !== 'PENDING') {
      throw new BadRequestException({ error: '供应商状态不允许审核', code: 'INVALID_STATUS' });
    }

    const stage = supplier.reviewStage ?? 'STAFF'; // 存量无级数据兜底从首级走
    const reviewer = userId
      ? await this.prisma.user.findUnique({ where: { id: userId }, select: { id: true, role: true, companyId: true } })
      : null;
    await this.assertStageApprover(stage, reviewer, supplier.companyId);

    // staff/leader 通过须填同意缘由（后级审批依据）；admin 终审缘由可选
    const trimmed = (reason ?? '').trim();
    if (stage !== 'ADMIN' && !trimmed) {
      throw new BadRequestException({ error: `请填写${SupplierService.REVIEW_STAGE_LABELS[stage]}的同意缘由（后级审批人将据此复核）`, code: 'REVIEW_REASON_REQUIRED' });
    }

    if (stage === 'ADMIN') {
      // 终审通过：落终态 + 激活账号（三级闭环才入库）
      await this.prisma.$transaction(async (tx) => {
        const claimed = await tx.supplier.updateMany({
          where: { id, status: 'PENDING', reviewStage: supplier.reviewStage },
          data: { status: 'APPROVED', reviewStage: null, returnReason: null, rejectReason: null },
        });
        if (claimed.count === 0) {
          throw new BadRequestException({ error: '供应商状态已变更，请刷新后重试', code: 'CONFLICT' });
        }
        await tx.user.update({ where: { id: supplier.userId }, data: { isActive: true } });
        // 多公司归属（2026-10-16）：终审通过同步落 APPROVED link（幂等；未归属跳过）
        if (supplier.companyId) {
          await tx.supplierCompanyLink.upsert({
            where: { supplierId_companyId: { supplierId: id, companyId: supplier.companyId } },
            create: {
              supplierId: id, companyId: supplier.companyId,
              status: 'APPROVED', appliedAt: supplier.createdAt,
            },
            update: { status: 'APPROVED', reviewStage: null, rejectReason: null },
          });
        }
      });
      await this.clearSupplierPendingTodos(id);
      await this.notificationService.create({
        userId: supplier.userId,
        type: 'SUPPLIER_APPROVED',
        title: '供应商审核通过',
        content: `您的供应商注册申请已通过三级审核（初审/复审/终审）正式入库，企业名称：${supplier.name}`,
        link: `/dashboard`,
      });
      if (userId) await this.audit(userId, 'SUPPLIER_APPROVED', id, { name: supplier.name, stage, reason: trimmed || null });
      await this.recordApproval(id, 'APPROVED', userId, trimmed, stage, attachmentIds);
      return { success: true, stage: 'DONE' as const };
    }

    // STAFF/LEADER 通过：仅推进级，通知下一级审批人（乐观锁带当前级防越级/双审）
    const nextStage = stage === 'STAFF' ? 'LEADER' : 'ADMIN';
    const claimed = await this.prisma.supplier.updateMany({
      where: { id, status: 'PENDING', reviewStage: supplier.reviewStage },
      data: { reviewStage: nextStage, returnReason: null },
    });
    if (claimed.count === 0) {
      throw new BadRequestException({ error: '供应商状态已变更，请刷新后重试', code: 'CONFLICT' });
    }
    await this.clearSupplierPendingTodos(id);
    await this.notifyStageApprovers(nextStage, supplier.companyId, {
      type: 'SUPPLIER_PENDING',
      title: `供应商注册待${nextStage === 'LEADER' ? '复审' : '终审'}`,
      content: `${supplier.name} 已通过${SupplierService.REVIEW_STAGE_LABELS[stage]}（缘由：${trimmed}），请前往${nextStage === 'LEADER' ? '复审' : '终审确认'}。`,
      link: `/supplier/approval?supplierId=${id}`,
    });
    if (userId) await this.audit(userId, `SUPPLIER_REVIEW_PASSED_${stage}`, id, { name: supplier.name, reason: trimmed, nextStage });
    await this.recordApproval(id, 'APPROVED', userId, trimmed, stage, attachmentIds);
    return { success: true, stage: nextStage };
  }

  /** 清该供应商的注册审批待办（精确到本供应商，2026-09-30 稳健性修复：
   *  旧 resolveActionable('/supplier/approval') 是无 id 批量 updateMany，会把所有供应商
   *  待办一并标记已办——现改按带 supplierId 的 link 精确清零，保留旧 link 兜底。 */
  private async clearSupplierPendingTodos(id: string) {
    await this.notificationService.resolveActionable('SUPPLIER_PENDING', `/supplier/${id}`).catch(() => {});
    await this.notificationService.resolveActionable('SUPPLIER_PENDING', `/supplier/approval?supplierId=${id}`).catch(() => {});
  }

  /** 消解该供应商的资料变更审批待办（2026-11-20 修复「办结联动」：同公司两账号都收到
   *  变更待办，一人审批后另一人的待办仍挂——根因是创建/消解两侧 link 形态脱节，动作侧
   *  消解从未生效、全靠每日 sweep）。两轨：带 id 深链（2026-11-03 起创建形态）按
   *  type+link+供应商名精确消解；裸形态保留消 11-03 前存量。跨收件人一次办结。 */
  private async clearSupplierChangeTodos(supplierId: string) {
    try {
      const sup = await this.prisma.supplier.findUnique({
        where: { id: supplierId },
        select: { name: true },
      });
      await this.notificationService.resolveActionableBySupplierName(
        'SUPPLIER_CHANGE_PENDING',
        `/supplier/${supplierId}?tab=changes`,
        sup?.name,
      ).catch(() => {});
      await this.notificationService.resolveActionableBySupplierName(
        'SUPPLIER_CHANGE_PENDING',
        '/supplier?tab=changes',
        sup?.name,
      ).catch(() => {});
    } catch { /* 消解失败不阻塞审批结果（sweep 每日按 content 名单兜底） */ }
  }

  async reject(id: string, reason: string, userId?: string, attachmentIds: string[] = []) {
    const supplier = await this.prisma.supplier.findUnique({ where: { id } });
    if (!supplier) {
      throw new BadRequestException({ error: '供应商不存在', code: 'NOT_FOUND' });
    }
    // 三级审批（2026-09-29）：按当前级断言审批人（驳回可发生在任一级）
    const stage = supplier.reviewStage ?? 'STAFF';
    const reviewer = userId
      ? await this.prisma.user.findUnique({ where: { id: userId }, select: { id: true, role: true, companyId: true } })
      : null;
    await this.assertStageApprover(stage, reviewer, supplier.companyId);

    // 补正中禁审（2026-11-23 用户裁定，同 approve 口径）：退回补正后须等供应商重提回 PENDING
    if (supplier.status === 'RETURNED') {
      throw new BadRequestException({ error: '该申请已退回补正，待供应商重新提交后才能审核', code: 'AWAITING_RESUBMISSION' });
    }
    if (supplier.status !== 'PENDING') {
      throw new BadRequestException({ error: '供应商状态不允许审核', code: 'INVALID_STATUS' });
    }

    // 乐观锁：并发双审时仅一方成功——where 带当前级，防「通过已推进级」与「驳回」交错
    //（reviewStage 保留=记录被拒于哪一级）。
    const claimed = await this.prisma.supplier.updateMany({
      // where 用读到的原始 reviewStage（存量 null 匹配 null；stage 变量为断言用兜底值）
      where: { id, status: 'PENDING', reviewStage: supplier.reviewStage },
      data: { status: 'REJECTED', rejectReason: reason },
    });
    if (claimed.count === 0) {
      throw new BadRequestException({ error: '供应商状态已变更，请刷新后重试', code: 'CONFLICT' });
    }
    const result = await this.prisma.supplier.findUnique({ where: { id } });

    await this.clearSupplierPendingTodos(id);

    // 发送通知给供应商
    await this.notificationService.create({
      userId: supplier.userId,
      type: 'SUPPLIER_REJECTED',
      title: '供应商审核不通过',
      content: `您的供应商注册申请在${SupplierService.REVIEW_STAGE_LABELS[stage]}环节审核不通过，原因：${reason}`,
    });

    // F5（2026-10-14）：审计 payload 落 purged:true——驳回即触发数据最小化清洗，留痕与快照口径一致。
    if (userId) await this.audit(userId, 'SUPPLIER_REJECTED', id, { name: supplier.name, reason, stage, purged: true });
    await this.recordApproval(id, 'REJECTED', userId, reason, stage, attachmentIds);

    // F6（2026-10-14）：清洗失败不 500 驳回端点——驳回语义（REJECTED+留壳字段）已完整落库，
    // 清洗残留只是旧数据未抹除，吞错落 error 日志供运维跟进（残留可由补清洗脚本收敛）。
    try {
      await this.purgeRejectedSupplier(id, {
        userId: supplier.userId,
        name: supplier.name,
        creditCode: supplier.creditCode,
        supplierNo: supplier.supplierNo,
      });
    } catch (err) {
      this.logger.error(`驳回清洗失败（数据已驳回留壳，清洗未完成）supplier=${id}: ${(err as Error).message}`);
    }

    return result;
  }

  /**
   * 驳回数据最小化（2026-10-14）：清洗供应商业务字段、子表、User 敏感列、审批快照与附件。
   * 留壳（name/creditCode/supplierNo/status=REJECTED/rejectReason/reviewStage）供审计与「壳重开」。
   */
  private async purgeRejectedSupplier(
    supplierId: string,
    meta: { userId: string; name: string; creditCode: string | null; supplierNo: string },
  ) {
    await this.prisma.$transaction(async (tx) => {
      // ① 子表删空
      await tx.supplierContact.deleteMany({ where: { supplierId } });
      await tx.supplierQualification.deleteMany({ where: { supplierId } });
      await tx.supplierBankAccount.deleteMany({ where: { supplierId } });
      await tx.supplierPerformance.deleteMany({ where: { supplierId } });
      await tx.supplierClassificationLink.deleteMany({ where: { supplierId } });

      // ② Supplier 业务字段置空（NOT NULL 文本列置 ''；tags 置 []；urgedAt 置 null）
      await tx.supplier.update({
        where: { id: supplierId },
        data: {
          enterpriseType: '', legalPerson: '', registeredAddress: '', businessScope: '',
          legalPersonIdCard: null, legalPersonPhone: null, legalPersonIdCardIdx: null,
          detailedAddress: null, logoUrl: null, organizationCode: null,
          country: null, region: null, registeredCapital: null, industry: null,
          companyEmail: null, companyWebsite: null, establishedDate: null,
          companyProfile: null, socialInsuranceHeadcount: null, classificationId: null, urgedAt: null, tags: [],
        },
      });

      // ③ User 敏感列置 null（displayName 为 NOT NULL，置 ''；passwordHash=null 使登录天然拒绝）
      await tx.user.update({
        where: { id: meta.userId },
        data: {
          displayName: '', email: null, phone: null, phoneIdx: null,
          passwordHash: null, passwordVault: null,
        },
      });

      // ④ 审批快照最小化（全部 SupplierApprovalRecord）
      const records = await tx.supplierApprovalRecord.findMany({
        where: { supplierId },
        select: { id: true, action: true, stage: true, reason: true },
      });
      const purgedAt = new Date().toISOString();
      for (const r of records) {
        await tx.supplierApprovalRecord.update({
          where: { id: r.id },
          data: {
            snapshot: {
              purged: true, purgedAt,
              name: meta.name, creditCode: meta.creditCode, supplierNo: meta.supplierNo,
              action: r.action, stage: r.stage, reason: r.reason,
            },
          },
        });
      }
    });

    // ⑤ 附件：FileAsset 元数据（DB）+ MinIO 对象（best-effort，删除失败不阻断驳回）
    const assets = await this.prisma.fileAsset.findMany({
      where: { uploaderId: meta.userId, category: { in: ['qualification', 'general'] } },
      select: { id: true, key: true, sealedPath: true },
    });
    for (const a of assets) {
      try { await minioClient.removeObject(MINIO_BUCKET, a.key); } catch { /* best-effort */ }
      if (a.sealedPath) { try { await minioClient.removeObject(MINIO_BUCKET, a.sealedPath); } catch { /* best-effort */ } }
    }
    if (assets.length) {
      await this.prisma.fileAsset.deleteMany({ where: { id: { in: assets.map((a) => a.id) } } });
    }
  }

  async return(id: string, reason: string, userId?: string, attachmentIds: string[] = []) {
    const supplier = await this.prisma.supplier.findUnique({ where: { id } });
    if (!supplier) {
      throw new BadRequestException({ error: '供应商不存在', code: 'NOT_FOUND' });
    }
    if (supplier.status !== 'PENDING') {
      throw new BadRequestException({ error: '供应商状态不允许退回', code: 'INVALID_STATUS' });
    }

    // 三级审批（2026-09-29）：按当前级断言；退回不重置 reviewStage——补正后回到被退回的那一级
    const stage = supplier.reviewStage ?? 'STAFF';
    const reviewer = userId
      ? await this.prisma.user.findUnique({ where: { id: userId }, select: { id: true, role: true, companyId: true } })
      : null;
    await this.assertStageApprover(stage, reviewer, supplier.companyId);

    // P1-17 乐观锁：return 仅允许 PENDING→RETURNED，并发时仅一方成功。

    const claimed = await this.prisma.supplier.updateMany({
      where: { id, status: 'PENDING', reviewStage: supplier.reviewStage },
      data: { status: 'RETURNED', returnReason: reason },
    });
    if (claimed.count === 0) {
      throw new BadRequestException({ error: '供应商状态已变更，请刷新后重试', code: 'CONFLICT' });
    }
    const result = await this.prisma.supplier.findUnique({ where: { id } });

    await this.clearSupplierPendingTodos(id);

    // 发送通知给供应商
    await this.notificationService.create({
      userId: supplier.userId,
      type: 'SUPPLIER_RETURNED',
      title: '供应商注册退回补正',
      content: `您的供应商注册申请在${SupplierService.REVIEW_STAGE_LABELS[stage]}环节被退回补正，原因：${reason}；补正后将从该环节继续审核。`,
      link: `/profile`,
    });

    if (userId) await this.audit(userId, 'SUPPLIER_RETURNED', id, { name: supplier.name, reason, stage });
    await this.recordApproval(id, 'RETURNED', userId, reason, stage, attachmentIds);

    return result;
  }

  async updateStatus(id: string, status: 'DISABLED' | 'BLACKLIST', reason: string, userId?: string) {
    const supplier = await this.prisma.supplier.findUnique({ where: { id } });
    if (!supplier) {
      throw new BadRequestException({ error: '供应商不存在', code: 'NOT_FOUND' });
    }
    // 2026-11-16 用户裁定（两态收窄）：处置链单向「在库→停用→黑名单」——
    // 在库不可直接拉黑（先停用），停用不可重复停用；淘汰候选机制同日下线。
    const requiredFrom = status === 'DISABLED' ? 'APPROVED' : 'DISABLED';
    if (supplier.status !== requiredFrom) {
      throw new BadRequestException({
        error: status === 'DISABLED' ? '只有已入库供应商可以停用' : '只有已停用供应商可以列入黑名单（请先停用）',
        code: 'INVALID_STATUS',
      });
    }

    // B6：停用/拉黑原因写入独立字段 disableReason（不再错用 returnReason）。
    // 停用/黑名单必须联动账号停用——否则被拉黑的供应商仍可登录、仍能投标（最严重数据一致性洞）。
    // 乐观锁，并发时仅一方能转出。
    const claimed = await this.prisma.supplier.updateMany({
      where: { id, status: requiredFrom },
      data: { status, disableReason: reason, eliminatedAt: null },
    });
    if (claimed.count === 0) {
      throw new BadRequestException({ error: '供应商状态已变更，请刷新后重试', code: 'CONFLICT' });
    }
    await this.prisma.user.update({ where: { id: supplier.userId }, data: { isActive: false } });
    if (userId) await this.audit(userId, `SUPPLIER_${status}`, id, { name: supplier.name, reason });
    return this.prisma.supplier.findUnique({ where: { id } });
  }

  /** 恢复/解禁：把 DISABLED/BLACKLIST 的供应商重新置为 APPROVED（解决「停用/黑名单断头、无恢复入口」）。 */
  async restoreStatus(id: string, userId?: string, reason?: string) {
    const supplier = await this.prisma.supplier.findUnique({ where: { id }, select: { id: true, name: true, status: true, userId: true } });
    if (!supplier) throw new NotFoundException('供应商不存在');
    if (supplier.status !== 'DISABLED' && supplier.status !== 'BLACKLIST') {
      throw new BadRequestException({ error: '仅停用/黑名单供应商可恢复', code: 'INVALID_STATUS' });
    }
    // 2026-11-16 用户裁定：恢复（停用/黑名单同口径）一律必填理由留痕。
    if (!reason?.trim()) {
      throw new BadRequestException({ error: '恢复必须填写理由', code: 'MISSING_REASON' });
    }
    const claimed = await this.prisma.supplier.updateMany({
      where: { id, status: { in: ['DISABLED', 'BLACKLIST'] } },
      data: { status: 'APPROVED', disableReason: null, eliminatedAt: null },
    });
    if (claimed.count === 0) {
      throw new BadRequestException({ error: '供应商状态已变更，请刷新后重试', code: 'CONFLICT' });
    }
    // 恢复须同步重新激活账号。
    await this.prisma.user.update({ where: { id: supplier.userId }, data: { isActive: true } });
    if (userId) await this.audit(userId, 'SUPPLIER_RESTORED', id, { name: supplier.name, from: supplier.status, reason: reason ?? null });
    return { success: true };
  }

  /** 供应商补正后重新提交（RETURNED → PENDING），打通「退回补正」死胡同。 */
  async resubmit(supplierId: string, userId: string, note?: string) {
    const supplier = await this.prisma.supplier.findUnique({
      where: { id: supplierId },
      select: { id: true, name: true, status: true, userId: true, companyId: true, reviewStage: true },
    });
    if (!supplier) throw new NotFoundException('供应商不存在');
    if (supplier.userId !== userId) {
      throw new ForbiddenException({ error: '只能重新提交自己的申请', code: 'FORBIDDEN' });
    }
    if (supplier.status !== 'RETURNED') {
      throw new BadRequestException({ error: '仅被退回补正的申请可重新提交', code: 'INVALID_STATUS' });
    }
    const claimed = await this.prisma.supplier.updateMany({
      where: { id: supplierId, status: 'RETURNED' },
      data: { status: 'PENDING' },
    });
    if (claimed.count === 0) {
      throw new BadRequestException({ error: '状态已变更，请刷新后重试', code: 'CONFLICT' });
    }
    // 重新提交回到退回的那一级继续（reviewStage 未重置）；通知该级审批人
    const stage = supplier.reviewStage ?? 'STAFF';
    void this.notifyStageApprovers(stage, supplier.companyId, {
      ...SupplierService.buildResubmitNotice(supplier.name, stage, note),
      link: `/supplier/approval?supplierId=${supplierId}`,
    });
    await this.audit(userId, 'SUPPLIER_RESUBMITTED', supplierId, { name: supplier.name, note: note ?? null });
    return { success: true };
  }

  /** 管理员复活被拒绝的申请（REJECTED → PENDING），打通「拒绝」死胡同。 */
  async reactivate(id: string, userId?: string) {
    const supplier = await this.prisma.supplier.findUnique({
      where: { id },
      select: { id: true, name: true, status: true, companyId: true },
    });
    if (!supplier) throw new NotFoundException('供应商不存在');
    if (supplier.status !== 'REJECTED') {
      throw new BadRequestException({ error: '仅被拒绝的供应商可重新激活', code: 'INVALID_STATUS' });
    }
    const claimed = await this.prisma.supplier.updateMany({
      where: { id, status: 'REJECTED' },
      // 三级审批（2026-09-29）：复活重走全流程（首级 STAFF），并清理上次的拒绝原因
      data: { status: 'PENDING', reviewStage: 'STAFF', rejectReason: null },
    });
    if (claimed.count === 0) {
      throw new BadRequestException({ error: '状态已变更，请刷新后重试', code: 'CONFLICT' });
    }
    void this.notifyStageApprovers('STAFF', supplier.companyId, {
      type: 'SUPPLIER_PENDING',
      title: '供应商申请已复活，待初审',
      content: `${supplier.name} 的被拒申请已由管理员复活，重新进入三级审核。`,
      link: `/supplier/approval?supplierId=${id}`,
    });
    if (userId) await this.audit(userId, 'SUPPLIER_REACTIVATED', id, { name: supplier.name });
    return { success: true };
  }

  async listChanges(supplierId: string) {
    const rows = await this.prisma.supplierChangeRecord.findMany({
      where: { supplierId },
      orderBy: { createdAt: 'desc' },
    });
    // enrich 审批人姓名（S10 终稿，2026-09-29）：reviewedBy 存 user id（标量列），
    // 此前前端直出 cuid UUID——此处反查补 reviewedByName
    const reviewerIds = [...new Set(rows.map(r => r.reviewedBy).filter((v): v is string => !!v))];
    const users = reviewerIds.length
      ? await this.prisma.user.findMany({
        where: { id: { in: reviewerIds } },
        select: { id: true, displayName: true, username: true },
      })
      : [];
    const nameOf = new Map(users.map(u => [u.id, u.displayName || u.username]));
    // 管理端展示脱敏（等保+密评）：变更值 PII 拆封后掩码；字段名归一（存量英文键不透出）
    return rows.map(r => ({
      ...r,
      fieldLabel: supplierChangeFieldLabel(r.fieldName, r.fieldLabel),
      oldValue: maskChangeValue(r.fieldName, r.oldValue),
      newValue: maskChangeValue(r.fieldName, r.newValue),
      reviewedByName: r.reviewedBy ? nameOf.get(r.reviewedBy) ?? null : null,
    }));
  }

  /** 审批中心右上角角标（2026-09-29）：当前登录人「待我审」数量
   *  注册审批 = 我所在级的在审数（staff→STAFF 级·本公司；leader→LEADER 级·本公司 + 本公司无 staff 时的 STAFF 级；admin→ADMIN 级·全部）
   *  信息更新审批 = 待审变更数（办公权限：leader/staff·本公司；admin 全部可见）
   *  加入审批（多公司归属 2026-10-16）= SupplierCompanyLink 三级审批件，级/公司口径与注册审批同构（落在 link 表上） */
  async myPendingReviewCount(actor: AuthenticatedUser, companyIdFilter?: string | null): Promise<{ registration: number; changes: number; resets: number; joins: number }> {
    const regWhere: any = { status: 'PENDING' };
    let linkWhere: any = null; // null = 本角色无加入审批待办（supplier 等），不查 link 表
    let myCompanyId: string[] = [NO_COMPANY]; // 本人归属公司集：供应商密码重置角标按它收窄（与重置列表同口径；未归属=空集）
    if (actor.role === 'admin') {
      // admin 禁代审（2026-11-20 裁定，推翻 2026-10-08/09 A 方案）：待办 = 终审件 + 未归属孤儿件
      // （companyId=null——注册链路现恒落 companyId，纯防死锁兜底）。
      regWhere.AND = [{
        OR: [
          { reviewStage: 'ADMIN' },
          { companyId: null },
        ],
      }];
      if (companyIdFilter) regWhere.companyId = companyIdFilter;
      // 加入/退库审批（link 表）同口径：仅 ADMIN 级（link.companyId 必填外键，无孤儿分支）。
      linkWhere = {
        status: { in: ['PENDING', 'LEAVE_PENDING'] },
        reviewStage: 'ADMIN',
        ...(companyIdFilter ? { companyId: companyIdFilter } : {}),
      };
    } else if (actor.role === 'leader' || actor.role === 'staff') {
      // JWT payload 不携带 companyId（AuthenticatedUser 仅 sub/role/username）——查库取归属公司
      const me = await this.prisma.user.findUnique({ where: { id: actor.sub }, select: { companyId: true } });
      const myCompany = companyIdFilter ?? me?.companyId ?? null;
      if (!myCompany) return { registration: 0, changes: 0, resets: 0, joins: 0 }; // 无归属公司 → 无域内待审
      myCompanyId = [me?.companyId ?? NO_COMPANY];
      const stageList = ['LEADER'];
      if (actor.role === 'staff') {
        stageList.length = 0;
        stageList.push('STAFF');
      } else if (!(await this.companyHasActiveRole('staff', myCompany))) {
        stageList.push('STAFF'); // 本公司无 staff：leader 兼初审
      }
      regWhere.reviewStage = { in: stageList };
      regWhere.companyId = myCompany;
      linkWhere = { status: { in: ['PENDING', 'LEAVE_PENDING'] }, reviewStage: { in: stageList }, companyId: myCompany };
    } else {
      return { registration: 0, changes: 0, resets: 0, joins: 0 }; // supplier 等角色无审批待办
    }
    const registration = await this.prisma.supplier.count({ where: regWhere });
    // 资料变更角标与列表/审批动作同口径（2026-10-22 对齐修复）：变更列表
    // （listPendingChanges）全量、approveChange 无公司闸（供应商域不隔离）——
    // 原角标按公司过滤会漏报（他司变更待审时角标不亮、点进去却有事可办）
    const changes = await this.prisma.supplierChangeRecord.count({
      where: { status: 'PENDING' },
    });
    // 供应商密码重置待审（2026-10-15 并入「信息更新审批」角标——此前不计数，审批中心外无被动发现渠道）。
    // 公司条件与重置列表同源（审计第 6 处）：此前全量计数，他司供应商提了重置申请，
    // 本公司 staff 的角标会亮、点进去却是空表；admin 不限公司。
    const resets = await this.prisma.passwordResetRequest.count({
      where: { status: 'PENDING', ...buildSupplierResetCompanyWhere(actor.role === 'admin' ? null : myCompanyId) },
    });
    // 加入审批待办（多公司归属 2026-10-16）：供应商自主申请的三级审批件
    const joins = linkWhere ? await this.prisma.supplierCompanyLink.count({ where: linkWhere }) : 0;
    return { registration, changes, resets, joins };
  }

  /** 审批中心：全部待审的供应商资料变更（:3004 供应商门户提交，跨供应商） */
  async listPendingChanges() {
    const rows = await this.prisma.supplierChangeRecord.findMany({
      where: { status: 'PENDING' },
      orderBy: { createdAt: 'asc' },
      include: { supplier: { select: { id: true, name: true, supplierNo: true } } },
    });
    // 审批场景明文出口（PII 口径 2026-10 密评裁定）：待审列表原值/新值拆封展示——
    // 此前裸出 SM4 密文（2026-10-22 实录「审批中出现密文」），审批人无法核对；
    // 字段名归一（2026-10-29）：存量/异构英文键 label 不透出
    return rows.map(r => ({
      ...r,
      fieldLabel: supplierChangeFieldLabel(r.fieldName, r.fieldLabel),
      oldValue: openChangeValue(r.fieldName, r.oldValue),
      newValue: openChangeValue(r.fieldName, r.newValue),
    }));
  }

  async createChangeRequest(supplierId: string, userId: string, dto: CreateChangeRequestDto) {
    // 验证供应商状态
    const supplier = await this.prisma.supplier.findUnique({
      where: { id: supplierId },
    });
    if (!supplier) {
      throw new BadRequestException({ error: '供应商不存在', code: 'NOT_FOUND' });
    }
    if (supplier.status !== 'APPROVED') {
      throw new BadRequestException({ error: '只有已入库供应商可以提交变更', code: 'INVALID_STATUS' });
    }

    // 验证所有权
    if (supplier.userId !== userId) {
      throw new ForbiddenException({ error: '只能提交自己的变更申请', code: 'FORBIDDEN' });
    }

    // 字段白名单校验
    if (!isSupplierChangeAllowedField(dto.fieldName)) {
      throw new BadRequestException({ error: '该字段不允许通过变更申请修改', code: 'FIELD_NOT_ALLOWED' });
    }

    // 统一社会信用代码四闸（2026-11-10 放开变更）：格式/同值/全库查重/登录名占用——
    // username=信用代码为注册三处强制口径，新代码被占用若拖到审批时才发现则记录悬死
    if (dto.fieldName === 'creditCode') {
      await assertCreditCodeChangeable(this.prisma, supplier, dto.newValue);
    }

    // 同字段已有待审变更时拒绝——避免审核列表重复项 + 反复群发通知风暴。
    // 2026-12-10 收口到共用实现：门户路由此前漏了这道闸（用户裁定「拦下重复提交」），两条路由同一把尺、同码同话
    await assertNoPendingChange(this.prisma, supplierId, dto.fieldName);

    // 业绩变更口径（2026-12-10 用户裁定「新增按注册口径，存量不强制」）：提交时点按接口侧的尺校验，
    // 与门户路由同一把尺；审批时点用原值快照再校一遍
    if (dto.fieldName === 'performances') {
      assertPerformanceChangeAcceptable(parsePerformanceChangeRows(dto.newValue), await loadExistingPerformances(this.prisma, supplierId));
    }

    // 企业简介（2026-12-14 全链同尺）：新值提交即卡 trim 后 ≥50/≤1000——变更不能把简介改短到下限以下或清空
    if (dto.fieldName === 'companyProfile') assertCompanyProfileAcceptable(dto.newValue);

    // 聚合字段（关系表/数组列）取不到列值——改取当前行快照作原值（2026-12-02，见 util 注释）
    const oldValue = await captureChangeOldValue(this.prisma, supplierId, dto.fieldName, supplier[dto.fieldName as keyof typeof supplier]);

    const record = await this.prisma.supplierChangeRecord.create({
      data: {
        supplierId,
        fieldName: dto.fieldName,
        // 字段中文名服务端归一（2026-10-29）：不信任客户端透传——词表命中恒中文
        fieldLabel: supplierChangeFieldLabel(dto.fieldName, dto.fieldLabel),
        oldValue,
        newValue: dto.newValue,
        reason: dto.reason,
        status: 'PENDING',
      },
    });

    // 通知采购管理员：供应商变更申请待审核（待办型，审批后 resolve；此前提交变更无任何通知，
    // 管理员无感知。type/link 与门户轨（supplier-portal notifyChangeReviewers）同型——
    // 2026-11-20 修正：原 SUPPLIER_PENDING + 裸路径段是类型/link 双错配，审批侧消解
    // （SUPPLIER_CHANGE_PENDING + ?tab=changes）永不命中）。
    void this.notifyCompanyApprovers(supplier.companyId, {
      type: 'SUPPLIER_CHANGE_PENDING',
      title: '供应商变更申请待审核',
      content: `${supplier.name} 提交了变更申请（${supplierChangeFieldLabel(dto.fieldName, dto.fieldLabel)}），请前往审核。`,
      link: `/supplier/${supplierId}?tab=changes`,
    });

    return record;
  }

  async approveChange(changeId: string, reviewerId: string) {
    const change = await this.prisma.supplierChangeRecord.findUnique({
      where: { id: changeId },
    });
    if (!change) {
      throw new BadRequestException({ error: '变更记录不存在', code: 'NOT_FOUND' });
    }
    if (change.status !== 'PENDING') {
      throw new BadRequestException({ error: '变更记录已处理', code: 'INVALID_STATUS' });
    }

    // ★ 临时供应商转正申请：特殊处理（补全企业资料 + 创建联系人/资质 + 取消 isTemporary），
    //   不走普通字段变更白名单（convertToRegular 是聚合字段，非 supplier 实体列）
    if (change.fieldName === 'convertToRegular') {
      return this.approveConvertToRegular(change, reviewerId);
    }

    // 审批时再次校验白名单（不信任历史数据）
    if (!isSupplierChangeAllowedField(change.fieldName)) {
      throw new BadRequestException({ error: '该字段不允许通过变更申请修改', code: 'FIELD_NOT_ALLOWED' });
    }

    // #3 原子化：条件置位 + 应用字段变更并入同一事务。此前分两步，supplier.update 失败会留下
    // 「change 已 APPROVED 但字段未生效」且不可重试的不一致态。事务内 updateMany count=0 即冲突回滚。
    // #4 name 变更须同步 normalizedName 并查重，否则 register 按 normalizedName 查重失效→同名重复注册。
    let creditCodeSyncUserId: string | null = null; // 信用代码变更 → 事务后通知供应商登录名已跟改
    await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.supplierChangeRecord.updateMany({
        where: { id: changeId, status: 'PENDING' },
        data: { status: 'APPROVED', reviewedBy: reviewerId, reviewedAt: new Date() },
      });
      if (claimed.count === 0) {
        throw new BadRequestException({ error: '变更记录已被处理，请勿重复审批', code: 'CONFLICT' });
      }

      const data: Record<string, any> = { [change.fieldName]: change.newValue }; // PII 字段（法人身份证/电话）newValue 已密封落库，原样应用
      if (change.fieldName === 'legalPersonIdCard') {
        data.legalPersonIdCardIdx = blindIndexPii(openChangeValue('legalPersonIdCard', change.newValue)) ?? null;
      }
      // establishedDate 为 Date 列：newValue（ISO 字符串或空）须转换
      if (change.fieldName === 'establishedDate') {
        data.establishedDate = change.newValue ? new Date(change.newValue) : null;
      }
      // socialInsuranceHeadcount 为 Int 列（2026-12-10 企业信用步）：newValue（正整数字符串）须转换；
      // 审批时点再校验（不信任提交时点与存量脏值），非法即整单回滚
      if (change.fieldName === 'socialInsuranceHeadcount') {
        const headcount = parseHeadcountChangeValue(change.newValue);
        if (headcount === null) {
          throw new BadRequestException({ error: '社保参保人数须为正整数', code: 'INVALID_HEADCOUNT' });
        }
        data.socialInsuranceHeadcount = headcount;
      }
      if (change.fieldName === 'name') {
        // 公司名允许重复，不再按 normalizedName 查重；仅同步 normalizedName 与用户名（用户名仍须唯一，见下）
        const normalizedName = String(change.newValue).trim().toLowerCase();
        data.normalizedName = normalizedName;
        // S-2：企业名即登录用户名，同步 user.username（防改名后无法登录）
        const newName = String(change.newValue).trim();
        const supRow = await tx.supplier.findUnique({ where: { id: change.supplierId }, select: { userId: true } });
        if (supRow) {
          const userDup = await tx.user.findFirst({
            where: { username: newName, role: 'supplier', NOT: { id: supRow.userId } },
            select: { id: true },
          });
          if (userDup) throw new BadRequestException({ error: '新企业名与已有供应商登录名冲突', code: 'DUPLICATE_USERNAME' });
          await tx.user.update({ where: { id: supRow.userId }, data: { username: newName } });
        }
        // 136x：名册快照同步——BidSupplier 唯一键仅 [projectId, supplierName]，行内名字是邀请/
        // 回执时点快照；改名不同步会使谈判下载闸按新名查不到旧行（403 误拦）、后续「现名
        // upsert」落空造同 supplierId 重复行。源头一次 updateMany 全量刷齐。
        try {
          await tx.bidSupplier.updateMany({
            where: { supplierId: change.supplierId },
            data: { supplierName: newName },
          });
        } catch (e) {
          // 136x 评审建议3：存量重复行（同 supplierId 新旧名两行——历史 bug 形态）或同项目已有
          // 同名他行时，全量刷名会撞 [projectId, supplierName] 唯一键 → P2002 裸 500 滚回整笔审批。
          // 出可读错引导人工核对名册，不静默。
          if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
            throw new ConflictException({
              error: '名册快照同步撞名：该项目候选名册里已有同名行或该供应商存在新旧名重复行，请先在项目名册中清理后重试',
              code: 'ROSTER_NAME_SYNC_COLLISION',
            });
          }
          throw e;
        }
      }

      if (change.fieldName === 'creditCode') {
        // 统一社会信用代码变更（2026-11-10 放开）：审批时点再校验（不信任提交时点——期间他司
        // 可能已注册占用新代码；存量记录格式脏亦拦）。三处联动落库：
        // creditCode + organizationCode（建档三处冗余同源）+ user.username（注册三处强制口径）。
        const supRow = await tx.supplier.findUnique({
          where: { id: change.supplierId },
          select: { id: true, userId: true, creditCode: true },
        });
        if (!supRow) throw new BadRequestException({ error: '供应商不存在', code: 'NOT_FOUND' });
        const newCode = await assertCreditCodeChangeable(tx, supRow, change.newValue);
        data.creditCode = newCode;
        data.organizationCode = newCode;
        await tx.user.update({ where: { id: supRow.userId }, data: { username: newCode } });
        creditCodeSyncUserId = supRow.userId;
      }

      if (change.fieldName === 'tags') {
        try {
          const parsed = JSON.parse(change.newValue || '[]');
          if (!Array.isArray(parsed)) throw new Error();
          data.tags = parsed.filter((t: any) => typeof t === 'string' && t.trim()).slice(0, 8);
          if (data.tags.length < 2) throw new BadRequestException({ error: '业务标签至少保留 2 个', code: 'INVALID_TAGS' });
          // 与注册同语义（2026-10-14）：变更引入的库外标签进待审池（PENDING），审核通过入池供后续选择；
          // 命中既有记录（含曾被拒）原样保留，不重复进队列。待审在 :3005 审批中心「业务标签」tab 可见。
          for (const tag of data.tags as string[]) {
            await tx.businessTag.upsert({
              where: { name: tag },
              update: {},
              create: { name: tag, status: 'PENDING', source: 'supplier_change', createdBySupplierId: change.supplierId },
            });
          }
        } catch (e) {
          if (e instanceof BadRequestException) throw e;
          throw new BadRequestException({ error: '业务标签格式不正确', code: 'INVALID_TAGS' });
        }
      }

      // 聚合字段：JSON 整体替换子表（非 supplier 列，须从 data 中剔除）
      if (change.fieldName === 'bankAccounts') {
        let parsed: any[];
        try { parsed = JSON.parse(change.newValue || '[]'); if (!Array.isArray(parsed)) throw new Error(); }
        catch { throw new BadRequestException({ error: '银行账户格式不正确', code: 'INVALID_BANK_ACCOUNTS' }); }
        await tx.supplierBankAccount.deleteMany({ where: { supplierId: change.supplierId } });
        for (const b of parsed) {
          if (!b?.accountName || !b?.bankName || !b?.accountNo) {
            throw new BadRequestException({ error: '银行账户信息不完整（户名/开户银行/账号必填）', code: 'INVALID_BANK_ACCOUNTS' });
          }
          await tx.supplierBankAccount.create({
            data: {
              supplierId: change.supplierId,
              accountName: String(b.accountName),
              bankName: String(b.bankName),
              bankBranch: b.bankBranch ? String(b.bankBranch) : null,
              // JSON 内已密封（sealChangeValue）则透传；明文防御性补密封
              accountNo: isSealedFieldSm(String(b.accountNo)) ? String(b.accountNo) : sealPii(String(b.accountNo)) as string,
              isDefault: !!b.isDefault,
            },
          });
        }
        delete data[change.fieldName];
      }

      if (change.fieldName === 'performances') {
        let parsed: any[];
        try { parsed = JSON.parse(change.newValue || '[]'); if (!Array.isArray(parsed)) throw new Error(); }
        catch { throw new BadRequestException({ error: '业绩格式不正确', code: 'INVALID_PERFORMANCES' }); }
        // 业绩变更口径（2026-12-10 用户裁定「新增按注册口径，存量不强制」）：审批时点再校一遍——
        // 「存量」取提交时落的原值快照；没有快照的老记录判不出新增，只做最小校验
        // （项目名称必填、至少一份非汇款证明；此前只看证明材料有没有，汇款凭证单独一份也算）
        assertPerformanceChangeAcceptable(parsed, existingFromSnapshot(change.oldValue));
        // 只替换供应商自报业绩行（A-213 奖惩记录 recordType=reward/punishment 同表共存，
        // :3005 管理端录入）——此前 deleteMany 全表会把奖惩行随一次业绩变更审批静默抹掉
        await tx.supplierPerformance.deleteMany({ where: { supplierId: change.supplierId, recordType: 'performance' } });
        for (const p of parsed) {
          const proofFiles = Array.isArray(p.proofFiles) ? p.proofFiles : [];
          await tx.supplierPerformance.create({
            data: {
              supplierId: change.supplierId,
              projectName: String(p.projectName),
              clientName: p.clientName ? String(p.clientName) : null,
              contractAmount: p.contractAmount ? String(p.contractAmount) : null,
              signDate: p.signDate ? new Date(p.signDate) : null,
              description: p.description ? String(p.description) : null,
              proofFiles,
            },
          });
        }
        delete data[change.fieldName];
      }

      await tx.supplier.update({ where: { id: change.supplierId }, data });
    });

    // 信用代码变更落地 → 站内通知供应商登录账号已同步（改登录名必须主动告知；
    // 旧企业名仍可经登录别名反查登录——auth.service login OR[{creditCode},{name}]），
    // CA 绑定身份核对按 creditCode 比对（ca-binding I10 fail-closed），改码后旧证书失配须重绑。
    if (creditCodeSyncUserId) {
      await this.notificationService.create({
        userId: creditCodeSyncUserId,
        type: 'SUPPLIER_CHANGE_APPROVED',
        title: '统一社会信用代码已变更',
        content: '贵司统一社会信用代码变更已审核通过，登录账号已同步变更为新代码，下次登录请使用新统一社会信用代码（企业名称仍可登录）。如已绑定CA证书提示身份不一致，请重新绑定。',
        link: '/change-records',
      }).catch(() => {});
    }

    // 变更审批（敏感操作）补审计留痕。
    await this.audit(reviewerId, 'SUPPLIER_CHANGE_APPROVED', change.supplierId, { field: change.fieldName });

    // 待办清零（2026-11-20 修正）：变更审批通知为广播型（本公司全体审批人），按供应商名
    // 精确消解——甲办结不牵连并行在审的乙；带 id 深链（11-03 起创建形态）精确轨同查。
    await this.clearSupplierChangeTodos(change.supplierId);

    return { success: true };
  }

  // 临时供应商转正审批通过：补全企业资料 + 创建联系人/资质 + 取消 isTemporary
  private async approveConvertToRegular(change: any, reviewerId: string) {
    let payload: any = {};
    try {
      // PII 在 JSON 内密封落库——审批应用时拆封（校验/落列按明文口径，落列处再密封）
      payload = JSON.parse(openChangeValue('convertToRegular', change.newValue) ?? '{}');
    } catch {
      throw new BadRequestException({ error: '转正资料解析失败', code: 'INVALID_PAYLOAD' });
    }
    // 2026-12-10 用户裁定「转为正式供应商就必须提供完整数据」：当前版本载荷在审批时点按完整口径
    // 逐项复核（不信任提交时点），通过则六步资料整体落地；存量在审的旧形状记录（无 schemaVersion，
    // 只带旧弹窗那几项）按旧口径放行——「在审的申请不用管」，别让旧记录卡死在审批里。
    // 2026-12-16 用户裁定「照旧可批」：企业简介 ≥50 下限只对裁定生效前提交的在审记录豁免——以记录的
    // 提交时点为准；裁定日后的新记录提交与审批同尺
    const validation = validateConvertToRegularPayload(payload, { allowLegacy: true, submittedAt: change.createdAt });
    if (!validation.legacy) {
      await this.applyConvertFullData(change, reviewerId, validation.data!);
      return this.finishConvertToRegular(change, reviewerId);
    }
    const { enterpriseType, legalPerson, registeredAddress, businessScope, creditCode, contacts = [], qualifications = [], tags = [], legalPersonIdCard, legalIdFileUrl } = payload;

    await this.prisma.$transaction(async (tx) => {
      // 条件置位防并发双审
      const claimed = await tx.supplierChangeRecord.updateMany({
        where: { id: change.id, status: 'PENDING' },
        data: { status: 'APPROVED', reviewedBy: reviewerId, reviewedAt: new Date() },
      });
      if (claimed.count === 0) {
        throw new BadRequestException({ error: '变更记录已被处理，请勿重复审批', code: 'CONFLICT' });
      }

      // 0) 信用代码变更查重（转正时可修正临时注册时的错填）+ 登录名联动（2026-11-10 补：
      //    修正代码时须同步 user.username——注册口径 username=creditCode，不跟则转正后
      //    新旧代码并存认知混乱；同值转正不动登录名）
      if (creditCode) {
        const dup = await tx.supplier.findFirst({
          where: { creditCode: String(creditCode), NOT: { id: change.supplierId } },
          select: { id: true },
        });
        if (dup) throw new BadRequestException({ error: '该统一社会信用代码已被其他供应商占用', code: 'DUPLICATE_CREDIT_CODE' });
        const cur = await tx.supplier.findUnique({
          where: { id: change.supplierId },
          select: { userId: true, creditCode: true },
        });
        if (cur && String(creditCode) !== (cur.creditCode ?? '').trim()) {
          const userDup = await tx.user.findFirst({
            where: { username: String(creditCode), role: 'supplier', NOT: { id: cur.userId } },
            select: { id: true },
          });
          if (userDup) throw new BadRequestException({ error: '该统一社会信用代码已被其他账号占用为登录名', code: 'DUPLICATE_USERNAME' });
          await tx.user.update({ where: { id: cur.userId }, data: { username: String(creditCode) } });
        }
      }

      // 1) 补全企业资料 + 信用代码 + 取消临时标记
      await tx.supplier.update({
        where: { id: change.supplierId },
        data: {
          enterpriseType,
          legalPerson,
          // B2-4：转正补全法人身份证号（注册必传口径）；国密密封 + 盲索引
          legalPersonIdCard: sealPii(String(legalPersonIdCard)) as string,
          legalPersonIdCardIdx: blindIndexPii(String(legalPersonIdCard)) ?? null,
          registeredAddress,
          businessScope,
          // organizationCode=creditCode 冗余同源（建档三处口径，2026-11-10 补同步）
          ...(creditCode ? { creditCode: String(creditCode), organizationCode: String(creditCode) } : {}),
          isTemporary: false,
          temporaryExpiresAt: null,
          ...(Array.isArray(tags) && tags.length >= 2 ? { tags: tags.filter((t: any) => typeof t === 'string' && t.trim()).slice(0, 8) } : {}),
        },
      });

      // 2) 联系人：若新提交含主要联系人，先清除现有 primary（避免多个主要联系人）
      if (Array.isArray(contacts) && contacts.length > 0) {
        if (contacts.some((c: any) => c.isPrimary)) {
          await tx.supplierContact.updateMany({
            where: { supplierId: change.supplierId, isPrimary: true },
            data: { isPrimary: false },
          });
        }
        // 联系人手机号唯一性（2026-10-14）：主联系人全局唯一 + 额外联系人供应商内唯一
        await assertContactPhonesUnique(tx, {
          supplierId: change.supplierId,
          contacts: contacts.map((c: any) => ({ phone: String(c.phone ?? '').trim(), isPrimary: !!c.isPrimary })),
        });
        // 主联系人 = 账号（2026-10-14 稳健性）：换主联系人手机号须走资料变更，不随转正改账号手机号
        await assertPrimaryContactMatchesAccount(tx, {
          supplierId: change.supplierId,
          contacts: contacts.map((c: any) => ({ phone: String(c.phone ?? '').trim(), isPrimary: !!c.isPrimary })),
        });
        await tx.supplierContact.createMany({
          data: contacts.map((c: any) => ({
            supplierId: change.supplierId,
            name: String(c.name).trim(),
            phone: sealPii(String(c.phone).trim()) as string, // PII 国密密封（等保+密评）
            phoneIdx: blindIndexPii(String(c.phone).trim()) ?? null, // 联系人手机号盲索引
            email: c.email ? sealPii(String(c.email).trim()) as string : null,
            isPrimary: !!c.isPrimary,
            position: c.position ? String(c.position).trim() : null,
          })),
        });
      }

      // 3) 资质材料
      if (Array.isArray(qualifications) && qualifications.length > 0) {
        await tx.supplierQualification.createMany({
          data: qualifications
            .filter((q: any) => q && q.type && q.name)
            .map((q: any) => ({
              supplierId: change.supplierId,
              type: String(q.type).trim(),
              name: String(q.name).trim(),
              fileUrl: q.fileUrl || '',
              validFrom: q.validFrom ? new Date(q.validFrom) : null,
              validTo: q.validTo ? new Date(q.validTo) : null,
            })),
        });
      }
      // 3.1) B2-4：法定代表人身份证扫描件——与正式注册同款落资质行（type=法定代表人身份证）；
      //      payload 资质里已手动录入同类型行则跳过，防重复
      const hasLegalIdQual = Array.isArray(qualifications)
        && qualifications.some((q: any) => q && String(q.type).trim() === '法定代表人身份证');
      if (!hasLegalIdQual && legalIdFileUrl) {
        await tx.supplierQualification.create({
          data: {
            supplierId: change.supplierId,
            type: '法定代表人身份证',
            name: `${String(legalPerson).trim()}·身份证扫描件`,
            fileUrl: String(legalIdFileUrl).trim(),
          },
        });
      }
    });

    return this.finishConvertToRegular(change, reviewerId);
  }

  /**
   * 转正完整载荷落地（2026-12-10）：六步资料整体写回——主档全字段、联系人/资质/银行账户整体替换、
   * 主体业绩新增、信用材料与参保人数随行，与正式注册入库同形（PII 落列处密封、日期转 Date）。
   * 查重与材料文件归属在事务内复核（提交后状态可能漂移），任一步失败整单回滚、记录仍是待审。
   */
  private async applyConvertFullData(change: { id: string; supplierId: string }, reviewerId: string, data: ConvertFullData) {
    const supplierId = change.supplierId;
    await this.prisma.$transaction(async (tx) => {
      // 条件置位防并发双审
      const claimed = await tx.supplierChangeRecord.updateMany({
        where: { id: change.id, status: 'PENDING' },
        data: { status: 'APPROVED', reviewedBy: reviewerId, reviewedAt: new Date() },
      });
      if (claimed.count === 0) {
        throw new BadRequestException({ error: '变更记录已被处理，请勿重复审批', code: 'CONFLICT' });
      }

      const cur = await tx.supplier.findUnique({
        where: { id: supplierId },
        select: { userId: true, creditCode: true },
      });
      if (!cur) throw new BadRequestException({ error: '供应商不存在', code: 'NOT_FOUND' });
      await assertConvertDuplicates(tx, supplierId, data);
      await assertConvertFilesOwned(tx, cur.userId, data);

      // 1) 主档补全 + 信用代码 + 取消临时标记
      await tx.supplier.update({
        where: { id: supplierId },
        data: {
          enterpriseType: data.enterpriseType,
          legalPerson: data.legalPerson,
          legalPersonIdCard: sealPii(data.legalPersonIdCard) as string, // PII 国密密封 + 盲索引
          legalPersonIdCardIdx: blindIndexPii(data.legalPersonIdCard) ?? null,
          legalPersonPhone: data.legalPersonPhone ? sealPii(data.legalPersonPhone) ?? null : null,
          registeredAddress: data.registeredAddress,
          detailedAddress: data.detailedAddress,
          businessScope: data.businessScope,
          logoUrl: data.logoUrl,
          country: data.country,
          region: data.region,
          registeredCapital: data.registeredCapital,
          industry: data.industry,
          establishedDate: new Date(data.establishedDate),
          companyProfile: data.companyProfile,
          companyEmail: data.companyEmail, // 公司邮箱与注册入库同口径（不密封——读端按明文展示）
          companyWebsite: data.companyWebsite,
          socialInsuranceHeadcount: data.socialInsuranceHeadcount,
          tags: data.tags,
          // organizationCode=creditCode 冗余同源（建档三处口径）
          creditCode: data.creditCode,
          organizationCode: data.creditCode,
          isTemporary: false,
          temporaryExpiresAt: null,
        },
      });
      // 信用代码修正 → 登录名联动（username=信用代码口径，2026-11-10 补；同值不动登录名）
      if (data.creditCode !== (cur.creditCode ?? '').trim()) {
        await tx.user.update({ where: { id: cur.userId }, data: { username: data.creditCode } });
      }

      // 2) 联系人整体替换（完整口径：六项齐、须且只能 1 名主要联系人）
      await tx.supplierContact.deleteMany({ where: { supplierId } });
      await tx.supplierContact.createMany({
        data: data.contacts.map((c) => ({
          supplierId,
          name: c.name,
          gender: c.gender,
          phone: sealPii(c.phone) as string,
          phoneIdx: blindIndexPii(c.phone) ?? null,
          idCard: sealPii(c.idCard) ?? null,
          idCardIdx: blindIndexPii(c.idCard) ?? null,
          email: c.email ? sealPii(c.email) as string : null,
          position: c.position,
          isPrimary: c.isPrimary,
        })),
      });

      // 3) 资质整体替换：营业执照居首、法定代表人身份证正反面在同一行（主文件 + attachments）、
      //    信用材料随行——不再另插一条法人身份证行
      await tx.supplierQualification.deleteMany({ where: { supplierId } });
      await tx.supplierQualification.createMany({
        data: data.qualifications.map((q) => ({
          supplierId,
          type: q.type,
          name: q.name,
          fileUrl: q.fileUrl,
          attachments: q.attachments.length > 0 ? (q.attachments as unknown as Prisma.InputJsonValue) : undefined,
          validFrom: q.validFrom ? new Date(q.validFrom) : null,
          validTo: q.validTo ? new Date(q.validTo) : null,
        })),
      });

      // 4) 银行账户整体替换（选填块；账号密封）
      await tx.supplierBankAccount.deleteMany({ where: { supplierId } });
      if (data.bankAccounts.length > 0) {
        await tx.supplierBankAccount.createMany({
          data: data.bankAccounts.map((b) => ({
            supplierId,
            accountName: b.accountName,
            bankName: b.bankName,
            bankBranch: b.bankBranch,
            accountNo: sealPii(b.accountNo) as string,
            isDefault: b.isDefault,
          })),
        });
      }

      // 5) 主体业绩（临时供应商没有历史业绩行，直接新增；recordType=performance 与注册入库同口径）
      await tx.supplierPerformance.createMany({
        data: data.performances.map((p) => ({
          supplierId,
          projectName: p.projectName,
          clientName: p.clientName,
          contractAmount: p.contractAmount,
          signDate: new Date(p.signDate!),
          description: p.description,
          proofFiles: p.proofFiles as unknown as Prisma.InputJsonValue,
          recordType: 'performance',
        })),
      }
      );
    });
  }

  /** 转正通过后的收尾（新旧两种载荷共用）：消解待办 + 站内通知供应商 + 审计留痕 */
  private async finishConvertToRegular(change: { supplierId: string }, reviewerId: string) {
    // resolve 待办（转正亦为变更审批，2026-11-20 修正消解形态见 clearSupplierChangeTodos）
    // + 站内通知供应商转正成功
    await this.clearSupplierChangeTodos(change.supplierId);
    const supplier = await this.prisma.supplier.findUnique({
      where: { id: change.supplierId },
      select: { userId: true, name: true },
    });
    if (supplier) {
      await this.notificationService.create({
        userId: supplier.userId,
        type: 'SUPPLIER_APPROVED',
        title: '已转为正式供应商',
        content: `${supplier.name} 的转正申请已审核通过，临时权限限制已解除，可使用全部功能。`,
      }).catch(() => {});
    }
    await this.audit(reviewerId, 'SUPPLIER_CONVERTED_REGULAR', change.supplierId, { name: supplier?.name });
    return { success: true, converted: true };
  }

  async rejectChange(changeId: string, reviewerId: string, reason: string) {
    const change = await this.prisma.supplierChangeRecord.findUnique({
      where: { id: changeId },
    });
    if (!change) {
      throw new BadRequestException({ error: '变更记录不存在', code: 'NOT_FOUND' });
    }
    if (change.status !== 'PENDING') {
      throw new BadRequestException({ error: '变更记录已处理', code: 'INVALID_STATUS' });
    }

    // 并发双审防护：条件更新，affected=0 即已被他人处理。
    const claimed = await this.prisma.supplierChangeRecord.updateMany({
      where: { id: changeId, status: 'PENDING' },
      data: {
        status: 'REJECTED',
        reviewedBy: reviewerId,
        reviewedAt: new Date(),
        rejectReason: reason,
      },
    });
    if (claimed.count === 0) {
      throw new BadRequestException({ error: '变更记录已被处理，请勿重复审批', code: 'CONFLICT' });
    }

    // 变更拒绝补审计。
    await this.audit(reviewerId, 'SUPPLIER_CHANGE_REJECTED', change.supplierId, { field: change.fieldName, reason });

    // 待办清零（同 approveChange 口径，2026-11-20 修正消解形态）
    await this.clearSupplierChangeTodos(change.supplierId);

    return { success: true };
  }

  async listQualifications(supplierId: string) {
    return this.prisma.supplierQualification.findMany({
      where: { supplierId },
      orderBy: { createdAt: 'desc' },
    });
  }

  async addQualification(supplierId: string, dto: CreateQualificationDto) {
    const supplier = await this.prisma.supplier.findUnique({
      where: { id: supplierId },
    });
    if (!supplier) {
      throw new BadRequestException({ error: '供应商不存在', code: 'NOT_FOUND' });
    }

    return this.prisma.supplierQualification.create({
      data: {
        supplierId,
        type: dto.type,
        name: dto.name,
        fileUrl: dto.fileUrl,
        validFrom: dto.validFrom ? new Date(dto.validFrom) : undefined,
        validTo: dto.validTo ? new Date(dto.validTo) : undefined,
      },
    });
  }

  async deleteQualification(supplierId: string, qualificationId: string) {
    const qualification = await this.prisma.supplierQualification.findUnique({
      where: { id: qualificationId },
    });
    if (!qualification || qualification.supplierId !== supplierId) {
      throw new BadRequestException({ error: '资质材料不存在或不属于此供应商', code: 'NOT_FOUND' });
    }

    return this.prisma.supplierQualification.delete({
      where: { id: qualificationId },
    });
  }

  async listEvaluations(supplierId: string) {
    const evaluations = await this.prisma.supplierEvaluation.findMany({
      where: { supplierId },
      orderBy: { createdAt: 'desc' },
      include: {
        evaluator: { select: { id: true, displayName: true } },
      },
    });
    // SupplierEvaluation.projectId 为裸列（无 @relation），手工补项目名供前端历史展示
    const projectIds = [...new Set(evaluations.map(e => e.projectId).filter((p): p is string => !!p))];
    const projects = projectIds.length > 0
      ? await this.prisma.bidProject.findMany({ where: { id: { in: projectIds } }, select: { id: true, name: true, stage: true } })
      : [];
    const projectById = new Map(projects.map(p => [p.id, p]));
    return evaluations.map(e => ({ ...e, project: e.projectId ? projectById.get(e.projectId) ?? null : null }));
  }

  /**
   * 供应商真实参评项目列表（BidSupplier 实数据 + 评标结果对照；评价「关联项目」下拉数据源）。
   * 评标结果按 BidSupplier.id 匹配（与 generateEvaluationResults 写入口径一致）。
   */
  async listEvaluationProjects(supplierId: string) {
    const supplier = await this.prisma.supplier.findUnique({ where: { id: supplierId }, select: { id: true } });
    if (!supplier) throw new NotFoundException({ error: '供应商不存在', code: 'NOT_FOUND' });
    const bids = await this.prisma.bidSupplier.findMany({
      where: { supplierId },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true, projectId: true, downloadStatus: true, submitStatus: true, decryptStatus: true, confirmStatus: true,
        project: { select: { id: true, name: true, stage: true, procurementMethod: true, openTime: true, deadline: true } },
      },
    });
    const results = bids.length > 0
      ? await this.prisma.bidEvaluationResult.findMany({
        where: { supplierId: { in: bids.map(b => b.id) } },
        select: { supplierId: true, rank: true, recommended: true, winner: true, disqualified: true, bidPrice: true, generatedAt: true },
      })
      : [];
    const resultByBid = new Map(results.map(r => [r.supplierId, r]));
    return bids.map(b => {
      const r = resultByBid.get(b.id);
      return {
        projectId: b.projectId,
        project: b.project,
        downloadStatus: b.downloadStatus,
        submitStatus: b.submitStatus,
        decryptStatus: b.decryptStatus,
        confirmStatus: b.confirmStatus,
        result: r
          ? {
            rank: r.rank,
            recommended: r.recommended,
            // 定标事实（2026-12-08 多家中标；票 81a 透出）：recommended 是候选人标记，不等于中标
            winner: r.winner,
            disqualified: r.disqualified,
            bidPrice: r.bidPrice != null ? Number(r.bidPrice) : null,
            generatedAt: r.generatedAt,
          }
          : null,
      };
    });
  }

  async createEvaluation(supplierId: string, evaluatorId: string, dto: CreateEvaluationDto, evaluatorRole?: string) {
    // 防自评刷分/越权：supplier 角色不得创建评价（既不能评自己，也不能评他企）。
    // 评价只能由采购侧角色（admin/leader/staff）发起——controller 已加 @Roles 兜底。
    if (evaluatorRole === 'supplier') {
      throw new ForbiddenException({ error: '供应商不能参与评价打分', code: 'FORBIDDEN' });
    }

    // 验证供应商状态
    const supplier = await this.prisma.supplier.findUnique({
      where: { id: supplierId },
    });
    if (!supplier) {
      throw new BadRequestException({ error: '供应商不存在', code: 'NOT_FOUND' });
    }
    if (supplier.status !== 'APPROVED') {
      throw new BadRequestException({ error: '只能评价已入库供应商', code: 'INVALID_STATUS' });
    }

    // 关联项目校验：projectId 非空时项目须真实存在、且该供应商确实参与过（有 BidSupplier 记录），
    // 防虚构项目/未参与项目写评价污染画像与统计下游（对齐专家评价 EXPERT_NOT_ON_PROJECT 口径）。
    if (dto.projectId) {
      const project = await this.prisma.bidProject.findUnique({ where: { id: dto.projectId }, select: { id: true } });
      if (!project) throw new BadRequestException({ error: '评价关联的项目不存在', code: 'PROJECT_NOT_FOUND' });
      const bid = await this.prisma.bidSupplier.findFirst({ where: { projectId: dto.projectId, supplierId }, select: { id: true } });
      if (!bid) throw new BadRequestException({ error: '该供应商未参与此项目，不能对其发起项目关联评价', code: 'SUPPLIER_NOT_ON_PROJECT' });
    }

    // 方案B（2026-10-21 用户裁定：工作人员可多次评价）——提交闸+频次闸：
    // ①提交闸（防手滑）：同评价人×同供应商×同项目×同来源 7 天内已评价 → 覆盖更新（视为修改，不增条目）
    // ②频次闸（防恶意刷）：7 天内对该供应商已有其他评价 → 须 leader/admin 或填「复评事由」
    // ③统计闸（防失真）见 latestSupplierEvals——排名/画像按槽位取最新，单人只算一票
    const source = dto.evaluationSource === 'contract' ? 'contract' : 'procurement';
    const recent = await this.prisma.supplierEvaluation.findMany({
      where: { supplierId, evaluatorId, createdAt: { gte: new Date(Date.now() - EVALUATION_COOLDOWN_MS) } },
      orderBy: [{ updatedAt: 'desc' }, { createdAt: 'desc' }],
    });
    const sameSlot = recent.find(
      (e) => (e.projectId ?? null) === (dto.projectId ?? null) && (e.evaluationSource ?? 'procurement') === source,
    );
    if (!sameSlot && recent.length > 0 && !reevalAllowed(evaluatorRole, dto.reviewReason)) {
      throw new BadRequestException({
        error: '7 天内已评价过该供应商，再次评价须填写复评事由（或由领导、管理员发起）',
        code: 'EVALUATION_TOO_FREQUENT',
      });
    }

    // 加权计算综合等级
    const finalGrade = computeFinalGrade(
      dto.completenessGrade,
      dto.responsivenessGrade,
      dto.cooperationGrade,
      dto.complianceGrade,
      dto.comprehensiveGrade,
    );

    const evalData = {
      finalGrade,
      completenessGrade: dto.completenessGrade,
      responsivenessGrade: dto.responsivenessGrade,
      cooperationGrade: dto.cooperationGrade,
      complianceGrade: dto.complianceGrade,
      comprehensiveGrade: dto.comprehensiveGrade,
      comment: dto.comment,
      // A4（4.1.1.8）：区分采购过程评价与合同履约评价（C3 验收后触发后者）
      evaluationSource: source,
      evidence: dto.evidence ?? undefined,
      reviewReason: dto.reviewReason?.trim() || undefined,
    };

    // 提交闸命中：覆盖更新同槽位记录（视为修改，不增条目；统计面取最新一条本就如此取数）
    if (sameSlot) {
      const updated = await this.prisma.supplierEvaluation.update({
        where: { id: sameSlot.id },
        data: evalData,
      });
      await this.audit(evaluatorId, 'SUPPLIER_EVALUATION_UPDATED', supplierId, {
        finalGrade, projectId: dto.projectId ?? null, reviewReason: dto.reviewReason?.trim() || null, updated: true,
      });
      return updated;
    }

    const created = await this.prisma.supplierEvaluation.create({
      data: { supplierId, projectId: dto.projectId, evaluatorId, ...evalData },
    });

    // 评价影响画像，补审计。
    await this.audit(evaluatorId, 'SUPPLIER_EVALUATION_CREATED', supplierId, {
      finalGrade, projectId: dto.projectId ?? null, reviewReason: dto.reviewReason?.trim() || null,
    });

    // 决策 #3：不自动停用。淘汰候选机制已于 2026-11-16 下线（处置只余停用/黑名单两态、
    // 全人工），连续低分仅供画像参考。
    return created;
  }

  /* CTS A-213/215/216 投标人信息资源库 */

  /** A-215 拉黑：原因必填；审核完结状态才可拉黑；乐观锁防并发（操作留痕走全局 operation-log） */
  async blacklistSupplier(supplierId: string, reason: string, user?: AuthenticatedUser) {
    if (!user || !['admin', 'leader'].includes(user.role)) {
      throw new ForbiddenException({ error: '仅领导或管理员可执行黑名单操作', code: 'BLACKLIST_ROLE_FORBIDDEN' });
    }
    if (!reason?.trim()) throw new BadRequestException({ error: '拉黑必须填写原因', code: 'REASON_REQUIRED' });
    const supplier = await this.prisma.supplier.findUnique({
      where: { id: supplierId },
      select: { id: true, name: true, status: true, userId: true, companyId: true },
    });
    if (!supplier) throw new NotFoundException('供应商不存在');
    if (supplier.status === 'BLACKLIST') {
      throw new BadRequestException({ error: '该供应商已在黑名单中', code: 'ALREADY_BLACKLISTED' });
    }
    // 2026-11-16 两态裁定：拉黑仅接受停用态（在库须先停用；审核管线态/已拒绝不可直接拉黑）
    if (supplier.status !== 'DISABLED') {
      throw new BadRequestException({ error: '只有已停用供应商可以列入黑名单（请先停用）', code: 'INVALID_STATUS' });
    }
    const claimed = await this.prisma.supplier.updateMany({
      where: { id: supplierId, status: supplier.status },
      data: { status: 'BLACKLIST', disableReason: reason.trim() },
    });
    if (claimed.count === 0) {
      throw new ConflictException({ error: '供应商状态已变化，请刷新后重试', code: 'CONCURRENT_UPDATE' });
    }
    // 账号联动停用（与 updateStatus 同一不变式：黑名单供应商必须立刻丧失登录能力，
    // 否则被拉黑仍可登录/投标——本端点此前漏写，2026-10-15 复盘补上）
    await this.prisma.user.update({ where: { id: supplier.userId }, data: { isActive: false } });
    if (supplier.userId) {
      void this.notificationService
        .sendToUser(supplier.userId, ['in_app'], {
          type: 'SUPPLIER_BLACKLISTED',
          title: '账号已列入黑名单',
          content: `贵司已被列入供应商黑名单：${reason.trim()}。如有异议请联系采购中心。`,
          link: '/notifications',
        })
        .catch(() => undefined);
    }
    await this.audit(user!.sub, 'SUPPLIER_BLACKLIST', supplierId, { name: supplier.name, reason: reason.trim() });
    return this.prisma.supplier.findUnique({
      where: { id: supplierId },
      select: { id: true, name: true, status: true, disableReason: true },
    });
  }

  /** A-215 解除黑名单：恢复入库；解除原因必填（留痕走 operation-log） */
  async unblacklistSupplier(supplierId: string, reason: string, user?: AuthenticatedUser) {
    if (!user || !['admin', 'leader'].includes(user.role)) {
      throw new ForbiddenException({ error: '仅领导或管理员可执行黑名单操作', code: 'BLACKLIST_ROLE_FORBIDDEN' });
    }
    if (!reason?.trim()) throw new BadRequestException({ error: '解除黑名单必须填写原因', code: 'REASON_REQUIRED' });
    const supplier = await this.prisma.supplier.findUnique({
      where: { id: supplierId },
      select: { id: true, name: true, status: true, userId: true, companyId: true },
    });
    if (!supplier) throw new NotFoundException('供应商不存在');
    if (supplier.status !== 'BLACKLIST') {
      throw new BadRequestException({ error: '该供应商不在黑名单中', code: 'NOT_BLACKLISTED' });
    }
    const claimed = await this.prisma.supplier.updateMany({
      where: { id: supplierId, status: 'BLACKLIST' },
      data: { status: 'APPROVED', disableReason: null, eliminatedAt: null },
    });
    if (claimed.count === 0) {
      throw new ConflictException({ error: '供应商状态已变化，请刷新后重试', code: 'CONCURRENT_UPDATE' });
    }
    // 账号联动恢复（与 restoreStatus 同一不变式）：拉黑入口有两条——PATCH :id/status（停账号）
    // 与本端点 A-215。此前解禁只回滚供应商状态、不回滚账号，混合使用两条入口时
    // 「拉黑→解禁」后账号仍停用（isActive=false），供应商登录永返 ACCOUNT_PENDING（2026-10-15 实录）。
    await this.prisma.user.update({ where: { id: supplier.userId }, data: { isActive: true } });
    if (supplier.userId) {
      void this.notificationService
        .sendToUser(supplier.userId, ['in_app'], {
          type: 'SUPPLIER_UNBLACKLISTED',
          title: '黑名单已解除',
          content: `贵司黑名单已解除并恢复入库：${reason.trim()}。`,
          link: '/notifications',
        })
        .catch(() => undefined);
    }
    await this.audit(user!.sub, 'SUPPLIER_UNBLACKLIST', supplierId, { name: supplier.name, reason: reason.trim() });
    return this.prisma.supplier.findUnique({
      where: { id: supplierId },
      select: { id: true, name: true, status: true, disableReason: true },
    });
  }

  /** A-213 奖惩记录录入（复用 SupplierPerformance，recordType 区分） */
  async addSupplierRecord(supplierId: string, dto: AddSupplierRecordDto) {
    const supplier = await this.prisma.supplier.findUnique({
      where: { id: supplierId },
      select: { id: true },
    });
    if (!supplier) throw new NotFoundException('供应商不存在');
    if (!dto.recordNote?.trim()) {
      throw new BadRequestException({ error: '必须填写奖惩事由', code: 'RECORD_NOTE_REQUIRED' });
    }
    return this.prisma.supplierPerformance.create({
      data: {
        supplierId,
        projectName: dto.projectName.trim(),
        recordType: dto.recordType,
        recordNote: dto.recordNote.trim(),
        effectiveDate: dto.effectiveDate ? new Date(dto.effectiveDate) : null,
        clientName: dto.clientName?.trim() ?? null,
        contractAmount: dto.contractAmount != null ? String(dto.contractAmount) : null,
        proofFiles: [],
      },
    });
  }

  /** A-213 奖惩记录列表 */
  async listSupplierRecords(supplierId: string, recordType?: string) {
    const type =
      recordType === 'reward' || recordType === 'punishment' ? recordType : { in: ['reward', 'punishment'] };
    return this.prisma.supplierPerformance.findMany({
      where: { supplierId, recordType: type },
      orderBy: { createdAt: 'desc' },
    });
  }

  /** A-216 联系人人员类别/执业证书标注 */
  async updateContactPersonnel(contactId: string, dto: UpdateContactPersonnelDto) {
    const contact = await this.prisma.supplierContact.findUnique({ where: { id: contactId }, select: { id: true } });
    if (!contact) throw new NotFoundException('联系人不存在');
    return this.prisma.supplierContact.update({
      where: { id: contactId },
      data: {
        ...(dto.personnelType !== undefined && { personnelType: dto.personnelType || null }),
        ...(dto.certTitle !== undefined && { certTitle: dto.certTitle || null }),
      },
    });
  }

  /* 供应商画像（Track E §3.3） */

  /** 综合画像：参与次数、中标率、绩效均分/趋势、价格偏离度（数据可得时）。 */
  async getSupplierPortrait(supplierId: string) {
    const supplier = await this.prisma.supplier.findUnique({
      where: { id: supplierId },
      select: { id: true, name: true },
    });
    if (!supplier) throw new NotFoundException('供应商不存在');

    const [bidSuppliers, evaluations] = await Promise.all([
      this.prisma.bidSupplier.findMany({
        where: { supplierId },
        select: { id: true, projectId: true },
      }),
      // 统计闸：画像等级走势按槽位去重后取最近 10 条（方案B 多次评价不放大单人票权）
      this.prisma.supplierEvaluation.findMany({
        where: { supplierId },
        orderBy: { createdAt: 'desc' },
        select: { supplierId: true, finalGrade: true, createdAt: true, evaluatorId: true, projectId: true, evaluationSource: true, updatedAt: true },
      }).then(rows => latestSupplierEvals(rows).slice(0, 10)),
    ]);

    const participations: Array<{ won: boolean }> = [];
    for (const bs of bidSuppliers) {
      const result = await this.prisma.bidEvaluationResult.findFirst({
        where: { projectId: bs.projectId, supplierId: bs.id },
        // 只读定标事实 winner（多家中标，2026-12-08）：recommended 是「中标候选人」标记（默认前几名
        // 都有），按它数会把没中标的候选人也算成中标、又漏掉改标后中标的名次——这里漏选 winner
        // 的话读到的永远是 undefined，所以只许读这一列
        select: { winner: true },
      }).catch(() => null);
      participations.push({ won: result?.winner === true });
    }

    return buildSupplierPortrait({
      supplierId,
      name: supplier.name,
      participations,
      evaluations: evaluations.map(e => ({ finalGrade: e.finalGrade, createdAt: e.createdAt })),
    });
  }

  /* 资质到期预警看板（公司隔离 2026-10-15：与 stats 同口径——预警 KPI 卡不得跨视野计数） */
  async getQualificationAlerts(actor?: AuthenticatedUser, companyId?: string) {
    const now = Date.now();
    const in90 = new Date(now + 90 * 86400000);
    const f = actor ? supplierCompanyWhere(await this.companyScope.resolveScope(actor, companyId)) : {};
    // 取「已过期 或 90 天内到期」的资质（覆盖过期+即将过期两态，避免 status 字段未同步导致漏报）。
    // 预警是否展示完全由 validTo 决定：供应商维护更新资质后（validTo 移出 90 天窗口）自动从看板消失。
    // 统计口径（2026-10-28）：只数库内四态供应商（与 getStats 总数同口径）——PENDING/RETURNED/
    // REJECTED 审批流转件的资质不入库 KPI（注册审批详情页仍可见其过期资质，入库后自动进预警）。
    const items = await this.prisma.supplierQualification.findMany({
      where: { validTo: { not: null, lte: in90 }, supplier: { status: { in: ['APPROVED', 'DISABLED', 'BLACKLIST'] }, ...f } },
      include: {
        supplier: { select: { id: true, name: true } },
      },
      orderBy: { validTo: 'asc' },
    });
    const withStatus = items.map((q) => {
      const daysRemaining = q.validTo ? Math.ceil((new Date(q.validTo).getTime() - now) / 86400000) : null;
      // 状态以到期日派生，与前端 tab 口径一致。
      const derivedStatus = daysRemaining !== null && daysRemaining < 0 ? '已过期' : '即将过期';
      return {
        id: q.id,
        supplierId: q.supplierId,
        supplierName: q.supplier.name,
        type: q.type,
        name: q.name,
        validTo: q.validTo,
        status: derivedStatus,
        daysRemaining,
      };
    });
    return {
      items: withStatus,
      expiredCount: withStatus.filter((q) => q.status === '已过期').length,
      expiringCount: withStatus.filter((q) => q.status === '即将过期').length,
      affectedSupplierCount: new Set(withStatus.map((q) => q.supplierId)).size,
    };
  }

  /** 发送资质维护提醒通知：站内信触达供应商门户（link 指向 /profile 资质与证照 tab）。
   *  公司视野断言（2026-10-19）：此前可直打任意资质 id 向他司供应商发提醒。 */
  async notifyQualificationAlert(qualificationId: string, userId: string, actor?: AuthenticatedUser) {
    if (!userId) throw new ForbiddenException({ error: '未登录', code: 'UNAUTHORIZED' });
    const qual = await this.prisma.supplierQualification.findUnique({
      where: { id: qualificationId },
      select: { id: true, name: true, validTo: true, supplier: { select: { id: true, userId: true, companyId: true } } },
    });
    if (!qual) throw new NotFoundException('资质记录不存在');
    if (!qual.supplier?.userId) {
      throw new BadRequestException({ error: '该供应商尚未关联登录账号，无法发送通知', code: 'NO_SUPPLIER_ACCOUNT' });
    }
    if (actor && actor.role !== 'supplier') {
      await this.assertSupplierInScope(qual.supplier, actor);
    }

    const now = new Date();
    const date = qual.validTo ? formatLocalDate(new Date(qual.validTo)) : '';
    const daysLeft = qual.validTo ? Math.ceil((new Date(qual.validTo).getTime() - now.getTime()) / 86400000) : null;
    const expired = daysLeft !== null && daysLeft < 0;
    const content = expired
      ? `您的资质材料「${qual.name}」已于 ${date} 到期，请及时更新以免影响投标资格。`
      : `您的资质材料「${qual.name}」将于 ${date} 到期（剩 ${daysLeft} 天），请及时更新以免影响投标资格。`;

    await this.notificationService.create({
      userId: qual.supplier.userId,
      type: 'QUALIFICATION_EXPIRING',
      // 标题与自动扫描通道（scheduler buildExpiryNotification）统一——2026-10-29 文案治理
      title: '资质到期提醒',
      content,
      link: '/profile',
    });
    return { success: true };
  }

  /* 供应商生命周期时间线 */
  /** 管理员直接修改供应商业务标签（不走变更审批流程） */
  async updateTags(supplierId: string, tags: string[], reviewerId: string) {
    const supplier = await this.prisma.supplier.findUnique({ where: { id: supplierId }, select: { id: true, name: true, tags: true, status: true } });
    if (!supplier) throw new NotFoundException('供应商不存在');
    // 待审核 / 退回补正期间资料暂不可修改（业务标签属资料维护，须审核通过后）
    if (supplier.status === 'PENDING' || supplier.status === 'RETURNED') {
      throw new BadRequestException({ error: '待审核期间资料暂不可修改，请先完成审核', code: 'SUPPLIER_PENDING_REVIEW' });
    }
    const cleaned = tags.filter(t => typeof t === 'string' && t.trim()).slice(0, 8);
    if (cleaned.length < 2) throw new BadRequestException({ error: '业务标签至少保留 2 个', code: 'INVALID_TAGS' });
    await this.prisma.supplier.update({ where: { id: supplierId }, data: { tags: cleaned } });
    await this.audit(reviewerId, 'SUPPLIER_TAGS_UPDATED', supplierId, { before: supplier.tags, after: cleaned });
    return { tags: cleaned };
  }

  async getSupplierTimeline(supplierId: string, actor?: AuthenticatedUser) {
    const [supplier, auditLogs, evaluations, bidSuppliers, changeRecords, links] = await Promise.all([
      this.prisma.supplier.findUnique({
        where: { id: supplierId },
        select: { id: true, name: true, status: true, createdAt: true, updatedAt: true, isTemporary: true, industry: true },
      }),
      this.prisma.auditLog.findMany({
        where: { resourceType: 'supplier', resourceId: supplierId },
        orderBy: { createdAt: 'asc' },
        select: { action: true, details: true, createdAt: true, userId: true, user: { select: { displayName: true, role: true } } },
      }),
      this.prisma.supplierEvaluation.findMany({
        where: { supplierId },
        orderBy: { createdAt: 'asc' },
        // SupplierEvaluation.projectId 为裸列（无 @relation，同 listEvaluations）：项目名不能在
        // select 里联查，Promise.all 之后按 id 另查（见下方 evalProjectById）
        select: { finalGrade: true, createdAt: true, projectId: true, evaluator: { select: { displayName: true, role: true } } },
      }),
      this.prisma.bidSupplier.findMany({
        where: { supplierId },
        // id=报价轮（BidQuote）按名册行 id 集查；projectId+decryptStatus=投递报价拆封闸（见 #4.5）
        select: { id: true, projectId: true, decryptStatus: true, project: { select: { name: true, projectCode: true } }, submitStatus: true, lastDownloadAt: true, createdAt: true },
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.supplierChangeRecord.findMany({
        where: { supplierId },
        orderBy: { createdAt: 'asc' },
        select: { fieldName: true, fieldLabel: true, reason: true, createdAt: true },
      }),
      this.prisma.supplierCompanyLink.findMany({
        where: { supplierId },
        select: { id: true, companyId: true },
      }),
    ]);
    if (!supplier) throw new NotFoundException('供应商不存在');

    // 链审批事件按查看人公司收窄（2026-12-10 用户裁定）：非全视野只看本公司相关的链——被滤掉的链
    // 整条不出现（含审批人与缘由）；未传 actor 与全视野（admin）维持全量。只收窄链事件：
    // #2 审计环与 #4 参与项目不在裁定范围内
    const scope = actor ? await this.companyScope.resolveScope(actor) : null;
    const scopeIds = scope ? scopeCompanyIds(scope) : null;
    const visibleLinks = scopeIds === null ? links : links.filter((l) => scopeIds.includes(l.companyId));

    // 归属公司链审批审计（resourceType=supplier_company_link，resourceId=linkId——此前按
    // resourceId=supplierId 查询永远查不到，2026-12-10 补缺）+ 公司名联查
    const linkAudits = visibleLinks.length
      ? await this.prisma.auditLog.findMany({
          where: { resourceType: 'supplier_company_link', resourceId: { in: visibleLinks.map((l) => l.id) } },
          orderBy: { createdAt: 'asc' },
          select: { action: true, details: true, createdAt: true, user: { select: { displayName: true, role: true } } },
        })
      : [];
    const linkCompanyIds = new Set<string>([
      ...visibleLinks.map((l) => l.companyId),
      ...linkAudits.map((l) => (l.details as any)?.companyId).filter((v): v is string => typeof v === 'string'),
    ]);
    const companyNameById = new Map(
      (linkCompanyIds.size
        ? await this.prisma.company.findMany({ where: { id: { in: [...linkCompanyIds] } }, select: { id: true, name: true } })
        : []
      ).map((c) => [c.id, c.name.trim()]),
    );

    // 绩效评价关联项目名（2026-12-10）：评价事件 detail 由「评价人：…」改为关联项目名（评价人迁 actor 栏）；
    // projectId 为裸列（无 @relation，同 listEvaluations 口径），按 id 另查——无关联评价不查。
    // 孤儿审计条目（评价已删、#3 未配对兜底展示）的关联项目只剩审计 details.projectId 可查，一并并入查找集合
    const evalAudits = auditLogs.filter(l => l.action === 'SUPPLIER_EVALUATION_CREATED');
    const evalProjectIds = [...new Set([
      ...evaluations.map(e => e.projectId),
      ...evalAudits.map(l => (l.details as any)?.projectId),
    ].filter((p): p is string => typeof p === 'string' && !!p))];
    const evalProjects = evalProjectIds.length > 0
      ? await this.prisma.bidProject.findMany({ where: { id: { in: evalProjectIds } }, select: { id: true, name: true } })
      : [];
    const evalProjectById = new Map(evalProjects.map(p => [p.id, p.name]));

    // 全量行为域（2026-12-10 用户裁定「供应商的所有行为都需记录」）：
    // 邀请回执轨迹 / 参与意向 / 投递 / 报价轮 / 澄清 / 异议 / 评标结果 / 中标通知书 / 未投递事故。
    // 不按查看人公司收窄——与 #4 参与项目同口径（收窄裁定只覆盖链审批事件）
    const [bidIntents, submissions, quotes, evalResults, awardLetters, rsvpLogs, clarifications, objections, noShows] = await Promise.all([
      this.prisma.supplierBidIntent.findMany({
        where: { supplierId },
        select: { confirmedAt: true, project: { select: { name: true, projectCode: true } } },
      }),
      this.prisma.supplierBidSubmission.findMany({
        where: { supplierId, status: 'submitted' },
        select: { bidPrice: true, decryptedPrice: true, envelopeVersion: true, serverSubmittedAt: true, submittedAt: true, projectId: true, project: { select: { name: true, projectCode: true } } },
      }),
      this.prisma.bidQuote.findMany({
        where: { bidSupplierId: { in: bidSuppliers.map((b) => b.id) } },
        select: { quotePrice: true, submittedAt: true, status: true, round: { select: { roundNo: true, project: { select: { name: true, projectCode: true } } } } },
      }),
      this.prisma.bidEvaluationResult.findMany({
        where: { supplierId },
        select: { winner: true, rank: true, totalScore: true, disqualified: true, disqualifiedReason: true, bidPrice: true, generatedAt: true, project: { select: { name: true, projectCode: true } } },
      }),
      this.prisma.awardLetterDelivery.findMany({
        where: { supplierId },
        select: { deliveredAt: true, signedAt: true, project: { select: { name: true, projectCode: true } } },
      }),
      this.prisma.invitationRsvpLog.findMany({
        where: { supplierId },
        orderBy: { createdAt: 'asc' },
        select: { action: true, actorName: true, fromStatus: true, toStatus: true, reason: true, note: true, createdAt: true, rsvp: { select: { title: true } } },
      }),
      this.prisma.bidClarification.findMany({
        where: { supplierId },
        select: { question: true, status: true, reply: true, replyChannel: true, createdAt: true, updatedAt: true, project: { select: { name: true, projectCode: true } } },
      }),
      this.prisma.supplierObjection.findMany({
        where: { supplierId },
        orderBy: { createdAt: 'asc' },
        select: { title: true, projectCode: true, createdAt: true, answeredAt: true, answeredByName: true },
      }),
      this.prisma.supplierBidNoShow.findMany({
        where: { supplierId },
        select: { track: true, detectedAt: true, legacy: true, project: { select: { name: true, projectCode: true } } },
      }),
    ]);

    const events: Array<{ type: string; label: string; detail: string; at: string; grade?: string; actor?: { name: string; role?: string } }> = [];

    /** 审批人/经办人（2026-12-10）：审批类动态不得只记节点与时间。供应商账号自身动作
     *  不设 actor——动作主体即供应商本身，且供应商账号 username=信用代码不进界面。 */
    const actorOf = (u?: { displayName: string | null; role?: string | null } | null) => {
      if (!u?.displayName || u.role === 'supplier') return undefined;
      return { name: u.displayName, ...(u.role ? { role: u.role } : {}) };
    };

    /** 长文本截断（澄清问句/答复进 detail 的展示截断） */
    const clip = (s: string | null | undefined, n = 40) => {
      const t = (s ?? '').trim();
      return t.length > n ? `${t.slice(0, n)}…` : t;
    };

    // #1 注册
    const regLabel = supplier.isTemporary ? '临时注册' : '注册提交';
    events.push({ type: 'register', label: regLabel, detail: `${supplier.name} 提交${supplier.isTemporary ? '临时' : ''}注册申请`, at: supplier.createdAt.toISOString() });

    // #1.5 变更/转正提交（供应商侧动作，2026-12-10 补缺——此前只有审批结果，提交动作缺位）
    for (const c of changeRecords) {
      const isConvert = c.fieldName === 'convertToRegular';
      events.push({
        type: 'change_submitted',
        label: isConvert ? '提交转正申请' : '提交变更申请',
        // 字段中文名走变更词表（与 #2 的 SUPPLIER_CHANGE_* 同一把尺）：存量/异构客户端曾把原始
        // 字段键当 fieldLabel 落库（2026-10-29 实录），直接取 fieldLabel/fieldName 会把裸英文直达时间线
        detail: `${isConvert ? (c.fieldLabel || '企业资料') : supplierChangeFieldLabel(c.fieldName, c.fieldLabel)}${c.reason ? `（原因：${c.reason}）` : ''}`,
        at: c.createdAt.toISOString(),
      });
    }

    // #2 审核日志（注册审批、变更审批、状态变更、转正等）——带审批人/经办人（2026-12-10）
    for (const log of auditLogs) {
      const labelMap: Record<string, string> = {
        SUPPLIER_APPROVED: '审核通过',
        // 分级通过（2026-11-25 补录：此前无标签被整条跳过——三级审批的初审/复审里程碑
        // 在生命周期时间线上缺失，与「近期动态」英文泄漏同一批枚举）
        SUPPLIER_REVIEW_PASSED_STAFF: '初审通过',
        SUPPLIER_REVIEW_PASSED_LEADER: '复审通过',
        SUPPLIER_REJECTED: '审核不通过',
        SUPPLIER_RETURNED: '退回补正',
        // 撤回注册（2026-12-10 补录：有审计但此前 labelMap 缺位被整条跳过）
        SUPPLIER_WITHDRAWN: '撤回注册申请',
        SUPPLIER_DISABLED: '停用',
        SUPPLIER_BLACKLIST: '拉黑',
        SUPPLIER_UNBLACKLIST: '解除拉黑',
        SUPPLIER_RESTORED: '恢复',
        SUPPLIER_RESUBMITTED: '重新提交',
        SUPPLIER_REACTIVATED: '重新激活',
        SUPPLIER_CHANGE_APPROVED: '资料变更通过',
        SUPPLIER_CHANGE_REJECTED: '资料变更驳回',
        SUPPLIER_CONVERTED_REGULAR: '转为正式供应商',
        SUPPLIER_TAGS_UPDATED: '业务标签更新',
        SUPPLIER_TAGS_BACKFILL: '业务标签回填',
        SUPPLIER_EVALUATION_UPDATED: '履约评价更新',
        // SUPPLIER_EVALUATION_CREATED 不在此展示：与评价表同事件双写（两次独立写入毫秒级时差），
        // 归 #3 按 ±5s 时间窗配对去重，防止同一次评价出两条
      };
      // 三级终审与旧单级通过同为 SUPPLIER_APPROVED——按 stage 细分（存量无 stage 仍「审核通过」）
      const label = log.action === 'SUPPLIER_APPROVED' && (log.details as any)?.stage === 'ADMIN'
        ? '终审通过'
        : labelMap[log.action];
      if (!label) continue; // 跳过无标签的审计事件（水叮当访问留痕等非供应商动态）
      let detail = label;
      if (log.action === 'SUPPLIER_WITHDRAWN') {
        detail = `${supplier.name} 自行撤回，重新注册将从初审重新走审`;
      }
      const deets = log.details as any;
      if (deets?.field) {
        // 字段中文名归一（2026-10-29）：复用供应商变更词表——旧局部词表缺白名单新字段且裸英文兜底直达时间线
        detail = `${label}：${supplierChangeFieldLabel(deets.field)}`;
      }
      // 恢复来源状态中文化（2026-12-10）：SUPPLIER_STATUS_LABEL 映射，不裸出英文枚举；
      // 先于缘由括号——此前覆盖写把同一行的 reason 一并丢掉
      if (deets?.from) detail = `从「${SUPPLIER_STATUS_LABEL[deets.from] ?? deets.from}」恢复`;
      if (deets?.reason) detail += `（${deets.reason}）`;
      if (deets?.before && deets?.after) {
        const before = Array.isArray(deets.before) ? deets.before.join('、') || '（空）' : '';
        const after = Array.isArray(deets.after) ? deets.after.join('、') : '';
        detail = `${label}：${before} → ${after}`;
      }
      events.push({ type: log.action, label, detail, at: log.createdAt.toISOString(), actor: actorOf(log.user) });
    }

    // #2.5 归属公司链审批（加入/退出公司的三级审批与治理动作）
    const linkLabelMap: Record<string, string> = {
      SUPPLIER_LINK_PASSED_STAFF: '加入公司初审通过',
      SUPPLIER_LINK_PASSED_LEADER: '加入公司复审通过',
      SUPPLIER_LINK_APPROVED: '加入公司审核通过',
      SUPPLIER_LINK_REJECTED: '加入公司被拒',
      SUPPLIER_LINK_LEAVE_PASSED_STAFF: '退出公司初审通过',
      SUPPLIER_LINK_LEAVE_PASSED_LEADER: '退出公司复审通过',
      SUPPLIER_LINK_LEAVE_APPROVED: '退出公司审核通过',
      SUPPLIER_LINK_LEAVE_REJECTED: '退出公司被拒',
      SUPPLIER_LINK_DISABLED: '公司归属停用',
      SUPPLIER_LINK_ENABLED: '公司归属恢复',
    };
    for (const log of linkAudits) {
      const label = linkLabelMap[log.action];
      if (!label) continue;
      const companyName = companyNameById.get((log.details as any)?.companyId) ?? '未知公司';
      let detail = `公司：${companyName}`;
      if ((log.details as any)?.reason) detail += `（${(log.details as any).reason}）`;
      events.push({ type: log.action, label, detail, at: log.createdAt.toISOString(), actor: actorOf(log.user) });
    }

    // #2.6 邀请与回执（InvitationRsvpLog 全轨迹：收到邀请/自答/代回应/超时弃权）
    const rsvpStatusCn = (s: string | null) => (s === 'ACCEPTED' ? '确认参加' : s === 'DECLINED' ? '拒绝参加' : '待回执');
    for (const l of rsvpLogs) {
      const title = l.rsvp?.title || '采购邀请';
      if (l.action === 'NOTIFIED') {
        events.push({ type: 'rsvp_notified', label: '收到采购邀请', detail: title, at: l.createdAt.toISOString() });
      } else if (l.action === 'RESPONDED') {
        events.push({ type: 'rsvp_responded', label: `回执：${rsvpStatusCn(l.toStatus ?? l.fromStatus)}`, detail: `${title}${l.note ? `（备注：${l.note}）` : ''}`, at: l.createdAt.toISOString() });
      } else if (l.action === 'STAFF_MARKED') {
        const changeTxt = l.fromStatus && l.toStatus && l.fromStatus !== l.toStatus ? `：${rsvpStatusCn(l.fromStatus)} → ${rsvpStatusCn(l.toStatus)}` : '';
        events.push({ type: 'rsvp_staff_marked', label: '代回应回执', detail: `${title}${changeTxt}${l.reason ? `（${l.reason}）` : ''}`, at: l.createdAt.toISOString(), actor: l.actorName ? { name: l.actorName } : undefined });
      } else if (l.action === 'AUTO_DECLINED') {
        events.push({ type: 'rsvp_auto_declined', label: '超时未回执', detail: `${title}（超时自动弃权）`, at: l.createdAt.toISOString() });
      }
    }
    // #2.7 参与意向与确认未投递事故（履约黑点）
    for (const bi of bidIntents) {
      events.push({ type: 'bid_intent', label: '确认参与', detail: `${bi.project.name}（${bi.project.projectCode}）`, at: bi.confirmedAt.toISOString() });
    }
    for (const ns of noShows) {
      events.push({ type: 'bid_noshow', label: '确认参与未投递', detail: `${ns.project.name}（${ns.project.projectCode}）· ${ns.track === 'INTENT' ? '拟参与' : '回执确认'}${ns.legacy ? ' · 存量标记' : ''}`, at: ns.detectedAt.toISOString() });
    }

    // #3 绩效评价：评价表为准（带评价人）。评价记录与审计日志是两次独立写入、毫秒级时差，
    //    按就近 ±5s 时间窗配对去重——一评配一审（至多一条，防批量导入窄窗内多审被单评
    //    连环吞掉、孤儿兜底失效）；未配对的审计条目（评价已被删）兜底展示防丢事件
    const pairedAuditIdx = new Set<number>();
    for (const e of evaluations) {
      const eAt = e.createdAt.getTime();
      for (let idx = 0; idx < evalAudits.length; idx++) {
        if (pairedAuditIdx.has(idx)) continue;
        if (Math.abs(evalAudits[idx].createdAt.getTime() - eAt) <= 5_000) {
          pairedAuditIdx.add(idx);
          break; // 一次评价至多配对一条审计——配满即止
        }
      }
      const projectName = e.projectId ? evalProjectById.get(e.projectId) : undefined;
      events.push({ type: 'evaluation', label: '绩效评价', detail: projectName ?? '综合履约评价', grade: e.finalGrade, at: e.createdAt.toISOString(), actor: actorOf(e.evaluator) });
    }
    evalAudits.forEach((l, idx) => {
      if (pairedAuditIdx.has(idx)) return;
      // 孤儿条目无评价行可取——关联项目按审计 details.projectId 查名，查不到回落通用文案
      events.push({ type: 'SUPPLIER_EVALUATION_CREATED', label: '绩效评价', detail: evalProjectById.get((l.details as any)?.projectId) ?? '综合履约评价', grade: (l.details as any)?.finalGrade, at: l.createdAt.toISOString(), actor: actorOf(l.user) });
    });

    // #4 参与项目（投标/合作）+ 获取采购文件（lastDownloadAt=最近一次，近似口径）
    for (const bs of bidSuppliers) {
      // 出字经共享包（已提交→已投递，与工作台同词）；「待提交」不带后缀的判断仍用库里的原值
      const statusText = bs.submitStatus !== '待提交' ? ` · ${BID_SUBMIT_STATUS_LABEL[bs.submitStatus] ?? bs.submitStatus}` : '';
      const detail = `${bs.project.name}（${bs.project.projectCode}）${statusText}`;
      events.push({ type: 'bid', label: '参与项目', detail, at: bs.createdAt.toISOString() });
      if (bs.lastDownloadAt) {
        events.push({ type: 'doc_download', label: '获取采购文件', detail: `${bs.project.name}（${bs.project.projectCode}）`, at: bs.lastDownloadAt.toISOString() });
      }
    }
    // #4.5 投递标书——唱标金额单位铁律：报价一律经 formatAmountWithUnit 出字，禁止裸数字。
    //     报价来源两轨（与开标确认面板、唱标草稿两处主持端读法同口径）：新轨（dual-v2/v3）承诺价在
    //     decryptedPrice（bidPrice 列恒 null），万元入库→「153.95 万元」；旧轨 bidPrice 入库即密封，
    //     须经 openField 解封，自由文本原文直出。
    //     拆封闸：仅对应名册行解密成功（decryptStatus=SUCCESS）才出报价——密封报价在开标解密前
    //     不到工作台（时间轴对供应商视野内的内部角色开放）；未解密/解密失败的投递只记事件、不带报价
    const unsealedProjectIds = new Set(bidSuppliers.filter((b) => b.decryptStatus === 'SUCCESS').map((b) => b.projectId));
    for (const s of submissions) {
      const at = s.serverSubmittedAt ?? s.submittedAt;
      if (!at) continue;
      let price = '';
      if (unsealedProjectIds.has(s.projectId)) {
        const isDualTrack = s.envelopeVersion === 'dual-v2' || s.envelopeVersion === 'dual-v3';
        const raw = isDualTrack
          ? (s.decryptedPrice ?? null)
          : (s.bidPrice ? openField(s.bidPrice, process.env.KMS_SECRET!) : null);
        price = formatAmountWithUnit(raw, isDualTrack ? '万元' : null);
      }
      events.push({ type: 'bid_submitted', label: '投递', detail: `${s.project.name}（${s.project.projectCode}）${price ? ` · 报价 ${price}` : ''}`, at: at.toISOString() });
    }
    // #4.6 多轮报价（BidQuote 单位=元）。金额只在报价开标后出：报价提交即密封（status=sealed），
    //     主持端「公布报价」才置 opened——未公布的只记事件、不带金额（与供应商端只见已公布报价同口径）
    for (const q of quotes) {
      const quoteText = q.status === 'opened' ? ` · 报价 ¥${String(q.quotePrice)}` : '';
      events.push({ type: 'bid_quote', label: `第 ${q.round.roundNo} 轮报价`, detail: `${q.round.project.name}（${q.round.project.projectCode}）${quoteText}`, at: q.submittedAt.toISOString() });
    }
    // #4.7 澄清（评委提问/供应商答复；答复时间取 updatedAt 近似——无专列，已知边界）
    for (const c of clarifications) {
      events.push({ type: 'clarification_received', label: '收到澄清要求', detail: `${c.project.name}（${c.project.projectCode}）：${clip(c.question)}`, at: c.createdAt.toISOString() });
      if (c.status !== '待回复' && (c.reply || c.replyChannel)) {
        events.push({ type: 'clarification_replied', label: '答复澄清', detail: `${c.project.name}（${c.project.projectCode}）${c.reply ? `：${clip(c.reply)}` : ''}`, at: c.updatedAt.toISOString() });
      }
    }
    // #4.8 异议（供应商提交/平台答复带经办）
    for (const o of objections) {
      events.push({ type: 'objection_filed', label: '提交异议', detail: `${o.title}${o.projectCode ? `（${o.projectCode}）` : ''}`, at: o.createdAt.toISOString() });
      if (o.answeredAt) {
        events.push({ type: 'objection_answered', label: '异议已答复', detail: o.title, at: o.answeredAt.toISOString(), actor: o.answeredByName ? { name: o.answeredByName } : undefined });
      }
    }
    // #4.9 评标结果三态（bidPrice/totalScore 单位=元；winner 为定标事实列）
    for (const r of evalResults) {
      const proj = `${r.project.name}（${r.project.projectCode}）`;
      if (r.disqualified) {
        events.push({ type: 'bid_result_invalid', label: '废标', detail: `${proj}${r.disqualifiedReason ? `（${r.disqualifiedReason}）` : ''}`, at: r.generatedAt.toISOString() });
      } else if (r.winner) {
        events.push({ type: 'bid_result_win', label: '中标', detail: `${proj}${r.bidPrice != null ? ` · 中标金额 ¥${String(r.bidPrice)}` : ''}`, at: r.generatedAt.toISOString() });
      } else {
        events.push({ type: 'bid_result_rank', label: `评标结果：第 ${r.rank} 名`, detail: `${proj} · 总分 ${String(r.totalScore)}`, at: r.generatedAt.toISOString() });
      }
    }
    // #4.10 中标通知书送达与签收
    for (const a of awardLetters) {
      if (a.deliveredAt) events.push({ type: 'award_letter_delivered', label: '中标通知书送达', detail: `${a.project.name}（${a.project.projectCode}）`, at: a.deliveredAt.toISOString() });
      if (a.signedAt) events.push({ type: 'award_letter_signed', label: '签收中标通知书', detail: `${a.project.name}（${a.project.projectCode}）`, at: a.signedAt.toISOString() });
    }

    events.sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());
    return { supplierId, supplierName: supplier.name, events };
  }

  /** 评价统计（公司隔离 2026-10-15：与非 admin 视野一致，防止看板「0 供应商」旁出现全域评价数） */
  async getEvaluationStats(actor?: AuthenticatedUser, companyId?: string) {
    const f = actor ? supplierCompanyWhere(await this.companyScope.resolveScope(actor, companyId)) : {};
    // 统计闸：等级分布按槽位去重（方案B 多次评价不放大单人票权）
    const evaluations = latestSupplierEvals(await this.prisma.supplierEvaluation.findMany({
      select: { supplierId: true, finalGrade: true, evaluatorId: true, projectId: true, evaluationSource: true, createdAt: true, updatedAt: true },
      where: { supplier: { ...f } },
    }));

    const levelCounts = {
      A: evaluations.filter(e => e.finalGrade === 'A').length,
      B: evaluations.filter(e => e.finalGrade === 'B').length,
      C: evaluations.filter(e => e.finalGrade === 'C').length,
      D: evaluations.filter(e => e.finalGrade === 'D').length,
      E: evaluations.filter(e => e.finalGrade === 'E').length,
    };

    const excellentRatio = evaluations.length > 0
      ? Math.round(((levelCounts.A + levelCounts.B) / evaluations.length) * 1000) / 10
      : 0;

    return { levelCounts, excellentRatio, total: evaluations.length };
  }

  async getStats(actor?: AuthenticatedUser, companyId?: string) {
    // 公司级数据隔离：统计在隔离集上算（口径同专家库），admin 可 ?companyId= 切单公司
    const scope = actor ? await this.companyScope.resolveScope(actor, companyId) : null;
    const f = scope ? supplierCompanyWhere(scope) : {};
    const ids = scope ? scopeCompanyIds(scope) : null;
    // C1 终审修复（2026-10-19）：pending/returned 是审批流转件——新注册在 ADMIN 终审落 APPROVED link
    // 前只有 Supplier.companyId，单用 link 谓词会漏计（与 myPendingReviewCount 角标的 companyId 口径
    // 漂移，列表/统计与角标不一致）。审批面两计数改双谓词（同 list() 审批流口径）；库内四态仍
    // link-only（库可见性口径不动）。
    const approvalF: Prisma.SupplierWhereInput = ids !== null
      ? { OR: [{ companyLinks: { some: { companyId: { in: ids }, status: 'APPROVED' } } }, { companyId: { in: ids } }] }
      : {};
    const [total, pending, approved, disabled, blacklist, returned, temporaryApproved] = await Promise.all([
      // 总数口径（2026-10-16 用户裁定）：只数库内四态——在库（含临时，临时=APPROVED+isTemporary）/停用/黑名单；
      // PENDING/RETURNED/REJECTED 为审批流转件（注册审批已迁出供应商库），不计入总数。
      this.prisma.supplier.count({ where: { status: { in: ['APPROVED', 'DISABLED', 'BLACKLIST'] }, ...f } }),
      this.prisma.supplier.count({ where: { status: 'PENDING', ...approvalF } }),
      this.prisma.supplier.count({ where: { status: 'APPROVED', ...f } }),
      this.prisma.supplier.count({ where: { status: 'DISABLED', ...f } }),
      this.prisma.supplier.count({ where: { status: 'BLACKLIST', ...f } }),
      this.prisma.supplier.count({ where: { status: 'RETURNED', ...approvalF } }),
      this.prisma.supplier.count({ where: { status: 'APPROVED', isTemporary: true, ...f } }),
    ]);

    return { total, pending, approved, disabled, blacklist, returned, temporaryApproved };
  }

  /** 按公司分组的库内计数（admin 公司选择器副标口径，2026-11-25 修正对不上实录）：
   *  ①归属 = APPROVED link → 公司（与库可见性 supplierCompanyWhere 同源）——原按
   *    Supplier.companyName 文本快照分组，与页面 scoping 是两套归属，改名/手改即漂移；
   *  ②状态默认 = 库内四态（在库含临时/停用/黑名单，同 stats.total 2026-10-16 裁定）——
   *    原不过滤状态，把 PENDING/RETURNED/REJECTED 审批流转件也计入（选择器 510 vs
   *    页面 KPI 498/列表 497 的差值正是这批）；显式 status 参数仍可覆盖。 */
  async companyCounts(params: { status?: string; search?: string; enterpriseTypes?: string[]; isTemporary?: boolean }, actor?: AuthenticatedUser) {
    const scope = await this.companyScope.resolveScope(actor);
    const companyIds = scopeCompanyIds(scope);
    const where: Prisma.SupplierWhereInput = {};
    if (params.status) {
      if (params.status.startsWith('exclude:')) {
        const excl = params.status.slice('exclude:'.length).split(',').filter(Boolean) as Array<keyof typeof SupplierStatus>;
        where.status = excl.length === 1 ? { not: excl[0] } : { notIn: excl };
      } else {
        where.status = params.status as keyof typeof SupplierStatus;
      }
    } else {
      where.status = { in: ['APPROVED', 'DISABLED', 'BLACKLIST'] };
    }
    if (params.enterpriseTypes?.length) where.enterpriseType = { in: params.enterpriseTypes };
    if (params.isTemporary === true) where.isTemporary = true;
    if (params.search) {
      where.OR = [
        { name: { contains: params.search, mode: 'insensitive' } },
        { creditCode: { contains: params.search } },
        { normalizedName: { contains: params.search, mode: 'insensitive' } },
        { tags: { hasSome: [params.search] } },
      ];
    }
    // 按 APPROVED link 聚到公司行（多归属供应商在各自公司各计一次——与按公司筛选
    // 列表时的可见性一致）；库内行数 ~500，内存 tally 开销可忽略（词表同款先例）。
    // 只取 companyId、公司名另查——company 是必填关联，存量断链行（companyId 指向
    // 已删公司行，2026-11-25 admin 全视野实录 3 行）select 关联会让 Prisma 抛
    // Inconsistent query result 直接 500；断链行归「未归属」桶（无可选公司，不入下拉展示）
    const links = await this.prisma.supplierCompanyLink.findMany({
      where: {
        status: 'APPROVED',
        ...(companyIds !== null ? { companyId: { in: companyIds } } : {}),
        supplier: where,
      },
      select: { companyId: true },
    });
    const nameById = new Map(
      (await this.prisma.company.findMany({
        where: { id: { in: [...new Set(links.map((l) => l.companyId))] } },
        select: { id: true, name: true },
      })).map((c) => [c.id, c.name.trim()]),
    );
    const tally = new Map<string, number>();
    for (const l of links) {
      const name = nameById.get(l.companyId) ?? '未归属';
      tally.set(name, (tally.get(name) ?? 0) + 1);
    }
    return [...tally.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => (a.name === '未归属' ? 1 : b.name === '未归属' ? -1 : b.count - a.count || a.name.localeCompare(b.name, 'zh')));
  }

  /** 业务标签词表：聚合已入库供应商 tags 的出现频次，供选取/邀请页的标签多选控件。
   *  tags 是 String[]，Prisma 无法 groupBy 数组元素，故拉 tags 列在内存 tally（已入库 ~500 行，开销可忽略）。 */
  async getTagVocabulary(limit = 80) {
    const rows = await this.prisma.supplier.findMany({
      where: { status: 'APPROVED' },
      select: { tags: true },
    });
    const counts = new Map<string, number>();
    for (const r of rows) for (const t of r.tags || []) {
      const k = t.trim();
      if (k) counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    const items = [...counts.entries()]
      .map(([tag, count]) => ({ tag, count }))
      .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag, 'zh'))
      .slice(0, Math.max(1, limit));
    return { items, totalDistinct: counts.size };
  }

  /** 业务标签全量回填：规则引擎为每个供应商生成 2~8 个标签写入 tags。
   *  默认仅填空标签（幂等，不覆盖人工/AI 已写的标签）；force=true 则全量重算。
   *  纯 CPU/字符串运算 + 逐行 update，无网络调用，500+ 行可同步完成，无超时风险。 */
  async backfillBusinessTags(opts: { force?: boolean; userId?: string } = {}) {
    const rows = await this.prisma.supplier.findMany({
      select: { id: true, name: true, businessScope: true, tags: true, industry: true },
    });
    let processed = 0, updated = 0, skipped = 0, belowMin = 0;
    const sample: Array<{ name: string; tags: string[] }> = [];
    for (const r of rows) {
      processed++;
      const hasTags = Array.isArray(r.tags) && r.tags.length > 0;
      if (hasTags && !opts.force) { skipped++; continue; }
      const tags = generateBusinessTags({ name: r.name, businessScope: r.businessScope, industryName: r.industry });
      if (tags.length < TAG_MIN) belowMin++; // 仅统计，便于核对覆盖率；极端稀疏数据不强造标签
      // 标签未变化则不写库（force 模式下也跳过无变化的，减少无效写与审计噪声）。
      if (hasTags && JSON.stringify(tags) === JSON.stringify(r.tags)) { skipped++; continue; }
      await this.prisma.supplier.update({ where: { id: r.id }, data: { tags } });
      updated++;
      if (sample.length < 6) sample.push({ name: r.name, tags });
    }
    if (opts.userId) {
      await this.audit(opts.userId, 'SUPPLIER_TAGS_BACKFILL', 'batch', { processed, updated, skipped, belowMin, force: !!opts.force });
    }
    return { processed, updated, skipped, belowMin, sample };
  }

  /** 企业类型分布后端聚合——替代看板拉 1000 条客户端计数（>1000 家偏少 + 首页开销大）。 */
  /** 企业类型分布（公司隔离 2026-10-15：看板口径与 stats/列表同视野） */
  async getEnterpriseTypeDistribution(actor?: AuthenticatedUser, companyId?: string) {
    const f = actor ? supplierCompanyWhere(await this.companyScope.resolveScope(actor, companyId)) : {};
    const rows = await this.prisma.supplier.groupBy({
      by: ['enterpriseType'],
      where: { status: 'APPROVED', ...f },
      _count: { _all: true },
    });
    const counts: Record<string, number> = {};
    for (const r of rows) counts[r.enterpriseType || '未分类'] = r._count._all;
    return { counts };
  }

  /** 公开大屏：仅返回非敏感计数（总数/已入库/待审核）。评价等级分布、分类计数、绩效趋势等
   *  经营敏感数据须鉴权访问（见 getBigscreenDetail），杜绝未登录爬取竞争性情报。 */
  async getBigscreenStats() {
    const stats = await this.getStats();
    return { total: stats.total, approved: stats.approved, pending: stats.pending };
  }

  async getBigscreenDetail() {
    const [stats, evals, industryBuckets] = await Promise.all([
      this.getStats(),
      // 统计闸：大屏聚合按槽位去重（方案B 多次评价不放大单人票权）
      this.prisma.supplierEvaluation.findMany({
        select: { supplierId: true, finalGrade: true, createdAt: true, evaluatorId: true, projectId: true, evaluationSource: true, updatedAt: true },
        orderBy: { createdAt: 'asc' },
      }).then(latestSupplierEvals),
      // 分类退役（2026-10-29）：大屏 cats 同口径改行业分桶（无 actor=全库视野）
      this.industryBuckets(),
    ]);

    const levelCounts = { A: 0, B: 0, C: 0, D: 0, E: 0 };
    for (const e of evals) {
      const key = e.finalGrade as 'A'|'B'|'C'|'D'|'E';
      if (key in levelCounts) levelCounts[key]++;
    }
    const total = evals.length;
    const gradeScores = { A: 5, B: 4, C: 3, D: 2, E: 1 };
    const avgGradeScore = total > 0
      ? evals.reduce((s, e) => s + (gradeScores[e.finalGrade as keyof typeof gradeScores] ?? 3), 0) / total
      : 0;

    // 趋势：近半 vs 前半（基于等级数值）
    let trend: 'improving' | 'stable' | 'declining' = 'stable';
    if (total >= 2) {
      const half = Math.ceil(total / 2);
      const firstHalf = evals.slice(0, half);
      const secondHalf = evals.slice(-half);
      const avgGrade = (arr: typeof evals) => arr.reduce((s, e) => s + (gradeScores[e.finalGrade as keyof typeof gradeScores] ?? 3), 0) / arr.length;
      const firstAvg = avgGrade(firstHalf);
      const secondAvg = avgGrade(secondHalf);
      if (secondAvg > firstAvg + 0.5) trend = 'improving';
      else if (secondAvg < firstAvg - 0.5) trend = 'declining';
    }

    const cats = industryBuckets.map(c => ({
      id: c.name === '未填写' ? '__unset__' : c.name,
      name: c.name,
      count: c.count,
    }));

    return { ...stats, levelCounts, avgGradeScore, evalTotal: total, trend, cats };
  }

  /** 分类列表（公司隔离 2026-10-19）：_count 过滤计数（视野内供应商数，库口径=APPROVED link-only），
   *  总览「分类分布」曾全量计数跨视野；无 actor（内部调用）保持全量。 */
  /** 行业分桶（2026-10-29 分类退役）：库内四态（APPROVED/DISABLED/BLACKLIST，与 getStats 总数同口径）
   *  按注册「所属国民经济行业」（GB/T 4754 大类）聚合；空行业归「未填写」桶置尾，其余按家数降序。 */
  private async industryBuckets(extraWhere: Prisma.SupplierWhereInput = {}) {
    const rows = await this.prisma.supplier.groupBy({
      by: ['industry'],
      where: { status: { in: ['APPROVED', 'DISABLED', 'BLACKLIST'] }, ...extraWhere },
      _count: { _all: true },
    });
    return rows
      .map(r => ({ name: !r.industry || !r.industry.trim() ? '未填写' : r.industry, count: r._count._all }))
      .sort((a, b) => (a.name === '未填写' ? 1 : b.name === '未填写' ? -1 : b.count - a.count));
  }

  async listClassifications(actor?: AuthenticatedUser, companyId?: string) {
    // 2026-10-29 用户裁定：分类不再手工维护税则，直接取注册「所属国民经济行业」派生分布；
    // 手工分类（SupplierClassification）就此退役。id=行业名（未填写为 __unset__），供下游筛选直用。
    const f = actor ? supplierCompanyWhere(await this.companyScope.resolveScope(actor, companyId)) : {};
    const buckets = await this.industryBuckets(f);
    return buckets.map(b => ({
      id: b.name === '未填写' ? '__unset__' : b.name,
      name: b.name,
      code: null,
      _count: { suppliers: b.count },
    }));
  }

  /* 通知供应商 */

  /** 批量通知供应商（公司视野过滤 2026-10-19）：此前可直打任意 id 向他司供应商发站内+短信。
   *  出视野目标静默跳过（响应带 outOfScope 计数）——多选含过期项时整批不 403，与列表视野一致。 */
  async notifySuppliers(
    supplierIds: string[],
    channels: string[],
    payload: { type: string; title: string; content: string; link?: string },
    actor?: AuthenticatedUser,
    companyId?: string,
  ) {
    const existing = await this.prisma.supplier.findMany({
      where: { id: { in: supplierIds } },
      select: { id: true },
    });
    const f = actor ? supplierCompanyWhere(await this.companyScope.resolveScope(actor, companyId)) : {};
    const suppliers = await this.prisma.supplier.findMany({
      where: { id: { in: supplierIds }, ...f },
      select: { id: true, name: true, userId: true },
    });

    const results: Array<{ supplierId: string; supplierName: string; userId: string; channels: Record<string, string> }> = [];

    // 「与您相关」定向标记（2026-11-10 用户裁定）：标记⟺收件人被点名/真参与，广播类永不标。
    // 本端点为逐家点名发送（现役=供应商选择向导 SELECTION_NOTIFY 采购邀请）——恒属定向。
    // 只标站内信标题（:3004 拆前缀渲染蓝色）；短信 title 不参与发送、邮件主题带标无害。
    const RELEVANCE_TYPES = new Set(['SELECTION_NOTIFY']);
    const markRelevance = (t: string) =>
      RELEVANCE_TYPES.has(payload.type) && !t.startsWith('【与您相关】') ? `【与您相关】${t}` : t;

    for (const s of suppliers) {
      // 占位符替换：{供应商名称} / {name} / {supplierName} → 实际供应商名称
      const title = markRelevance(payload.title.replace(/\{(供应商名称|name|supplierName)\}/g, s.name));
      const content = payload.content.replace(/\{(供应商名称|name|supplierName)\}/g, s.name);
      // link 透传：逐家发送时由调用方填入该供应商专属回执链接，使站内信可点击直达回执页。
      const r = await this.notificationService.sendToUser(s.userId, channels, { type: payload.type, title, content, link: payload.link ?? null });
      results.push({ supplierId: s.id, supplierName: s.name, userId: s.userId, channels: r.results });
    }

    const notFound = supplierIds.length - existing.length;
    const outOfScope = existing.length - suppliers.length;
    return { totalTargets: supplierIds.length, sent: results.length, notFound, outOfScope, results };
  }

  /* 供应商关注/收藏 */

  async toggleFavorite(supplierId: string, userId: string) {
    const existing = await this.prisma.supplierFavorite.findFirst({
      where: { supplierId, userId },
    });
    if (existing) {
      await this.prisma.supplierFavorite.delete({ where: { id: existing.id } });
      return { favorited: false };
    }
    await this.prisma.supplierFavorite.create({ data: { supplierId, userId } });
    return { favorited: true };
  }

  /** 我的收藏（公司隔离 2026-10-19）：解析供应商叠加 link 视野——出视野收藏（跨公司）
   *  不展示供应商信息，与库列表可见性同口径；未关联供应商记录的收藏本就过滤（下方 filter）。 */
  async getFavorites(userId: string, actor?: AuthenticatedUser, companyId?: string) {
    const favs = await this.prisma.supplierFavorite.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
    });
    if (favs.length === 0) return [];
    const supplierIds = favs.map(f => f.supplierId);
    const f = actor ? supplierCompanyWhere(await this.companyScope.resolveScope(actor, companyId)) : {};
    const suppliers = await this.prisma.supplier.findMany({
      where: { id: { in: supplierIds }, ...f },
    });
    const sMap = new Map(suppliers.map(s => [s.id, s]));
    return favs.map(f => {
      const s = sMap.get(f.supplierId);
      return {
        id: f.id,
        supplierId: f.supplierId,
        // 2026-10-29：分类退役改取注册行业（classification 字段下线）
        supplier: s ? { id: s.id, name: s.name, enterpriseType: s.enterpriseType, industry: s.industry } : null,
      };
    }).filter(f => f.supplier);
  }

  /* 近期动态 */

  /** 近期动态（公司隔离 2026-10-19）：总览页旁路端点曾全量拉 audit——跨公司供应商名外泄。
   *  AuditLog 无公司列，先取视野内供应商 id 集再限定 resourceId；供应商取数用审批流双谓词
   *  （APPROVED link OR 主归属）——动态含注册审批动作，流转件终审落 link 前只有 Supplier.companyId
   *  （对齐 C1 2026-10-19 口径）。全部公司视野（admin 默认）不加过滤，保持原行为。 */
  async getRecentActivities(limit = 15, actor?: AuthenticatedUser, companyId?: string) {
    const where: any = { resourceType: 'supplier' };
    if (actor) {
      const scope = await this.companyScope.resolveScope(actor, companyId);
      const ids = scopeCompanyIds(scope);
      if (ids !== null) {
        const inScope = await this.prisma.supplier.findMany({
          where: {
            OR: [
              { companyLinks: { some: { companyId: { in: ids }, status: 'APPROVED' } } },
              { companyId: { in: ids } },
            ],
          },
          select: { id: true },
        });
        where.resourceId = { in: inScope.map(s => s.id) };
      }
    }
    const logs = await this.prisma.auditLog.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: limit,
      include: { user: { select: { displayName: true } } },
    });
    return logs.map(l => ({
      id: l.id, action: l.action, resourceId: l.resourceId,
      details: l.details, actorName: l.user?.displayName || '系统',
      at: l.createdAt.toISOString(),
    }));
  }

  /** 供应商操作历史（审计）：不可变留痕，供「操作历史」只读看板追溯。
   *  覆盖入库/审核/停用/拉黑/恢复/变更/评价/标签等全部 audit 落库动作。 */
  /** 供应商操作历史（公司隔离 2026-10-19）：全局模式曾全量拉审计流（nameMap 解析跨公司供应商名）；
   *  按供应商模式可直打他司 id。全局模式=视野内供应商 id 集（双谓词，同 getRecentActivities）；
   *  按供应商模式=该供应商须在视野（同详情页 assertSupplierInScope 谓词）。 */
  async listSupplierAuditLogs(opts: { page: number; pageSize: number; supplierId?: string; action?: string; dateFrom?: string; dateTo?: string; search?: string }, actor?: AuthenticatedUser, companyId?: string) {
    const page = Math.max(1, opts.page);
    const pageSize = Math.min(500, Math.max(1, opts.pageSize));
    const where: any = { resourceType: 'supplier' };
    if (opts.supplierId) {
      if (actor && actor.role !== 'supplier') {
        const supplier = await this.prisma.supplier.findUnique({
          where: { id: opts.supplierId },
          select: { id: true, companyId: true },
        });
        if (supplier) await this.assertSupplierInScope(supplier, actor);
      }
      where.resourceId = opts.supplierId;
    } else if (actor) {
      const scope = await this.companyScope.resolveScope(actor, companyId);
      const ids = scopeCompanyIds(scope);
      if (ids !== null) {
        const inScope = await this.prisma.supplier.findMany({
          where: {
            OR: [
              { companyLinks: { some: { companyId: { in: ids }, status: 'APPROVED' } } },
              { companyId: { in: ids } },
            ],
          },
          select: { id: true },
        });
        where.resourceId = { in: inScope.map(s => s.id) };
      }
    }
    if (opts.action) where.action = opts.action;
    // 日期范围（YYYY-MM-DD，按本地时区边界）：dateFrom 当日 00:00:00 起，dateTo 当日 23:59:59.999 止。
    if (opts.dateFrom || opts.dateTo) {
      where.createdAt = {};
      if (opts.dateFrom) where.createdAt.gte = new Date(`${opts.dateFrom}T00:00:00`);
      if (opts.dateTo) where.createdAt.lte = new Date(`${opts.dateTo}T23:59:59.999`);
    }
    // 搜索（2026-11-09 操作历史统一配筛选+搜索）：供应商名（resourceId 反查）∪ 明细 JSON 串
    if (opts.search?.trim()) {
      const q = opts.search.trim();
      const matched = await this.prisma.supplier.findMany({
        where: { name: { contains: q } },
        select: { id: true },
      });
      where.AND = [
        ...((where.AND as any[]) ?? []),
        {
          OR: [
            ...(matched.length ? [{ resourceId: { in: matched.map(s => s.id) } }] : []),
            ...auditDetailSearchClauses(q),
          ],
        },
      ];
    }

    const [total, logs] = await Promise.all([
      this.prisma.auditLog.count({ where }),
      this.prisma.auditLog.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
        include: {
          user: { select: { displayName: true, username: true } },
          // 解析 resourceId → 供应商名（操作历史展示用；供应商可能已删，故 left join）
        },
      }),
    ]);

    // 批量解析资源名：audit 的 resourceId 除批量回填外均为 supplierId，逐个查名。
    const supplierIds = [...new Set(logs.map(l => l.resourceId).filter((id): id is string => !!id))];
    const suppliers = supplierIds.length
      ? await this.prisma.supplier.findMany({ where: { id: { in: supplierIds } }, select: { id: true, name: true } })
      : [];
    const nameMap = new Map(suppliers.map(s => [s.id, s.name]));

    return {
      items: logs.map(l => ({
        id: l.id,
        action: l.action,
        resourceId: l.resourceId,
        resourceName: l.resourceId ? (nameMap.get(l.resourceId) ?? null) : null,
        details: l.details,
        actorName: l.user?.displayName || l.user?.username || '系统',
        createdAt: l.createdAt.toISOString(),
      })),
      total,
      page,
      pageSize,
    };
  }

  /* 评价维度统计 */

  /** 评价五维度统计（公司隔离 2026-10-15：同 getEvaluationStats 口径） */
  async getEvaluationDimensionStats(actor?: AuthenticatedUser, companyId?: string) {
    const f = actor ? supplierCompanyWhere(await this.companyScope.resolveScope(actor, companyId)) : {};
    // 统计闸：维度分布按槽位去重（方案B 多次评价不放大单人票权）
    const evals = latestSupplierEvals(await this.prisma.supplierEvaluation.findMany({
      select: { supplierId: true, completenessGrade: true, responsivenessGrade: true, cooperationGrade: true, complianceGrade: true, comprehensiveGrade: true, evaluatorId: true, projectId: true, evaluationSource: true, createdAt: true, updatedAt: true },
      where: { supplier: { ...f } },
    }));
    const gradeKeys: ExpertLevel[] = ['A', 'B', 'C', 'D', 'E'];
    const initCounts = (): Record<ExpertLevel, number> => ({ A: 0, B: 0, C: 0, D: 0, E: 0 });
    const counters = {
      completeness: initCounts(),
      responsiveness: initCounts(),
      cooperation: initCounts(),
      compliance: initCounts(),
      comprehensive: initCounts(),
    };
    for (const e of evals) {
      for (const dim of ['completeness', 'responsiveness', 'cooperation', 'compliance', 'comprehensive'] as const) {
        const gradeField = `${dim}Grade` as keyof typeof e;
        const grade = e[gradeField] as ExpertLevel;
        if (grade && (counters as any)[dim][grade] !== undefined) {
          (counters as any)[dim][grade]++;
        }
      }
    }
    const toNumberKey = (r: Record<ExpertLevel, number>): Record<string, number> => {
      const out: Record<string, number> = {};
      for (const k of gradeKeys) out[k] = r[k];
      return out;
    };
    return {
      completeness: toNumberKey(counters.completeness),
      responsiveness: toNumberKey(counters.responsiveness),
      cooperation: toNumberKey(counters.cooperation),
      compliance: toNumberKey(counters.compliance),
      comprehensive: toNumberKey(counters.comprehensive),
      total: evals.length,
    };
  }

  /* 沟通记录 */

  async getSupplierCommunications(supplierId: string) {
    const supplier = await this.prisma.supplier.findUnique({ where: { id: supplierId }, select: { userId: true } });
    if (!supplier) throw new NotFoundException('供应商不存在');
    const notifications = await this.prisma.notification.findMany({
      where: { userId: supplier.userId },
      orderBy: { createdAt: 'desc' },
      take: 30,
    });
    const notificationIds = notifications.map(n => n.id);
    const logs = await this.prisma.notificationDeliveryLog.findMany({
      where: { notificationId: { in: notificationIds } },
      select: { notificationId: true, channel: true, status: true },
    });
    const logMap = new Map<string, { channel: string; status: string }[]>();
    for (const l of logs) {
      if (!logMap.has(l.notificationId!)) logMap.set(l.notificationId!, []);
      logMap.get(l.notificationId!)!.push({ channel: l.channel, status: l.status });
    }
    return notifications.map(n => ({
      id: n.id, type: n.type, title: n.title, content: n.content,
      isRead: n.isRead, channels: (logMap.get(n.id) || []).map(l => l.channel),
      createdAt: n.createdAt.toISOString(),
    }));
  }

  /* 文件档案 CRUD */

  async listDocuments(supplierId: string) {
    const docs = await this.prisma.supplierDocument.findMany({
      where: { supplierId },
      orderBy: { createdAt: 'desc' },
    });
    if (docs.length === 0) return [];
    const uploaderIds = [...new Set(docs.map(d => d.uploaderId))];
    const users = await this.prisma.user.findMany({
      where: { id: { in: uploaderIds } },
      select: { id: true, displayName: true },
    });
    const uMap = new Map(users.map(u => [u.id, u]));
    return docs.map(d => ({
      id: d.id, type: d.type, name: d.name, fileUrl: d.fileUrl,
      fileSize: d.fileSize, note: d.note, createdAt: d.createdAt.toISOString(),
      uploader: { displayName: uMap.get(d.uploaderId)?.displayName ?? '—' },
    }));
  }

  async uploadDocument(
    supplierId: string,
    dto: { type: string; name: string; fileUrl: string; fileSize?: number; note?: string },
    userId: string,
  ) {
    const created = await this.prisma.supplierDocument.create({
      data: {
        supplierId,
        type: dto.type ?? 'other',
        name: dto.name,
        fileUrl: dto.fileUrl,
        fileSize: dto.fileSize ?? null,
        note: dto.note ?? null,
        uploaderId: userId,
      },
    });
    // 2026-10-23 修复：返回形状与 listDocuments 对齐——此前返回裸行（仅 uploaderId 裸列、
    // 无 uploader 对象），前端把响应直接入列 → 新上传行「上传人」恒显 '—'（刷新页面才恢复）
    const uploader = await this.prisma.user.findUnique({ where: { id: userId }, select: { displayName: true } });
    return { ...created, uploader: { displayName: uploader?.displayName ?? '—' } };
  }

  async deleteDocument(supplierId: string, docId: string) {
    // 归属校验：仅允许删除该供应商名下的文档，避免跨供应商越权删除。
    const deleted = await this.prisma.supplierDocument.deleteMany({
      where: { id: docId, supplierId },
    });
    if (deleted.count === 0) {
      throw new NotFoundException('文档不存在或不属于该供应商');
    }
    return { success: true };
  }

  // 谈判采购配置下发
  async sendNegotiationConfig(dto: NegotiationConfigDto) {
    const key = `negotiation-config:${dto.projectId}`;
    // 先读旧配置（写入前）：是否曾下发过——固化判定的前提
    const prevConfigRaw = await this.redis.get(key).catch(() => null);
    const configDelivered = !!prevConfigRaw;
    const payload = {
      ...dto,
      deliveredAt: new Date().toISOString(),
    };

    // 配置写回 BidProject：openTime=开标时间，deadline=开标前间隔常量（10 分钟），downloadDeadline=获取截止
    // backlog §1.1：已下发过配置且截标已过（frozen 语义）→ 重发不得变更已固化截标时间。
    // 2026-09-10 收紧前提为「曾下发过配置」：ensureBidProject 自动建的轮次可能带
    // 项目旧字段推导的过期 deadline（无任何投标活动），首次下发配置必须放行，
    // 否则新项目永远发不出配置（实录：新项目误挂旧轮 + 自动推导过期截标连环触发）
    const bidOpening = new Date(dto.bidOpeningTime);
    const acquireEnd = new Date(dto.acquireEndTime);
    if (!isNaN(bidOpening.getTime())) {
      const prev = await this.prisma.bidProject.findUnique({
        where: { id: dto.projectId },
        select: { deadline: true },
      });
      // 2026-10-19 修复：曾硬编码 24h 与 10 分钟口径漂移——当天开标的谈判项目 deadline 落到一天前，
      // 供应商端投标机会列表（deadline > now）整体不可见。间隔随共享常量走（opening-deadline.util 同源）。
      const newDeadline = new Date(bidOpening.getTime() - BID_DEADLINE_BEFORE_OPENING_MS);
      if (configDelivered && prev?.deadline && prev.deadline.getTime() < Date.now()
          && prev.deadline.getTime() !== newDeadline.getTime()) {
        throw new ConflictException({
          error: `投标截止时间已确定（${formatBeijingDateTime(prev.deadline, 'minute') ?? ''}），不可变更；如需调整请走再次采购开新轮`,
          code: 'DEADLINE_FROZEN',
        });
      }
      await this.prisma.bidProject.update({
        where: { id: dto.projectId },
        data: {
          openTime: bidOpening,
          deadline: newDeadline,
          ...(acquireEnd && !isNaN(acquireEnd.getTime()) ? { downloadDeadline: acquireEnd } : {}),
        },
      }).catch(() => { /* 项目可能不存在，忽略 */ });
    }

    // 校验通过才落配置缓存（原实现先写后校验——409 时新配置仍被写入，状态失真）
    await this.redis.set(key, JSON.stringify(payload), 'EX', 86400 * 30); // 30 天过期

    // 确保受邀供应商进入候选名单（决定其在供应商端「可投标项目」的可见性）
    if (dto.supplierIds.length > 0) {
      const suppliers = await this.prisma.supplier.findMany({
        where: { id: { in: dto.supplierIds } },
        select: { id: true, name: true },
      });
      // 跨公司邀请闸（2026-10-20 用户裁定）：谈判配置的受邀名单仅限本项目公司库内
      // （APPROVED SupplierCompanyLink）供应商——与 inviteSuppliers 同口径；项目无归属不设闸。
      const proj = await this.prisma.bidProject.findUnique({
        where: { id: dto.projectId },
        select: { companyId: true },
      });
      if (proj?.companyId) {
        const linked = await this.prisma.supplierCompanyLink.findMany({
          where: { supplierId: { in: dto.supplierIds }, companyId: proj.companyId, status: 'APPROVED' },
          select: { supplierId: true },
        });
        const linkedSet = new Set(linked.map(l => l.supplierId));
        const cross = suppliers.filter(s => !linkedSet.has(s.id));
        if (cross.length > 0) {
          throw new BadRequestException({
            error: `仅可邀请本公司库内供应商：${cross.map(s => s.name).join('、')} 未归属本公司，请先在供应商库完成入库审批`,
            code: 'CROSS_COMPANY_INVITE',
          });
        }
      }
      for (const s of suppliers) {
        await this.prisma.bidSupplier.upsert({
          where: { projectId_supplierName: { projectId: dto.projectId, supplierName: s.name } },
          create: { projectId: dto.projectId, supplierId: s.id, supplierName: s.name },
          update: { supplierId: s.id },
        }).catch(() => {});
      }
    }

    // 预生成 AI 融合概览并缓存（采购内容 + 招标范围 + 通知 + 两个时间），详情页直接读缓存
    void this.generateAndCacheOverview(dto.projectId).catch(() => {});

    return { delivered: dto.supplierIds.length };
  }

  /** 生成并缓存项目概览（采购内容/招标范围/通知/两个时间 → AI 融合文本），存 Redis */
  private async generateAndCacheOverview(projectId: string): Promise<void> {
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { name: true, projectCode: true, procurementMethod: true, scope: true, qualification: true, budget: true, qualityRequirement: true, riskNote: true, contact: true },
    });
    if (!project) return;

    let nego: any = null;
    try {
      const raw = await this.redis.get(`negotiation-config:${projectId}`);
      if (raw) nego = JSON.parse(raw);
    } catch { /* ignore */ }

    // 邀请通知原文（任意受邀供应商的 SELECTION_NOTIFY，内容含项目名）
    let notification: string | null = null;
    try {
      const invited = await this.prisma.bidSupplier.findMany({
        where: { projectId, supplierId: { not: null } },
        select: { supplierId: true },
        take: 5,
      });
      const supplierIds = invited.map(s => s.supplierId).filter((u): u is string => !!u);
      const suppliers = supplierIds.length > 0
        ? await this.prisma.supplier.findMany({ where: { id: { in: supplierIds } }, select: { userId: true } })
        : [];
      const userIds = suppliers.map(s => s.userId).filter((u): u is string => !!u);
      if (userIds.length > 0) {
        const notifs = await this.prisma.notification.findMany({
          where: { userId: { in: userIds }, type: { in: ['SELECTION_NOTIFY', 'BID_INVITED'] } },
          orderBy: { createdAt: 'desc' },
          take: 15,
          select: { content: true },
        });
        const hit = notifs.find(n => (n.content || '').includes(project.name));
        notification = hit?.content || null;
      }
    } catch { /* ignore */ }

    const fmt = (t?: string) => (t ? new Date(t).toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—');
    const context = {
      项目名称: project.name,
      项目编号: project.projectCode,
      采购方式: project.procurementMethod,
      招标范围与采购内容: project.scope || '（未填写）',
      资格要求: project.qualification || '（未填写）',
      质量要求: project.qualityRequirement || '（未填写）',
      预算: project.budget ? `¥${project.budget}` : '（未填写）',
      风险提示: project.riskNote || '（无）',
      联系人: project.contact || '（未填写）',
      采购文件获取时间: nego ? `${fmt(nego.acquireStartTime)} 至 ${fmt(nego.acquireEndTime)}` : '（未配置）',
      开标时间: nego ? fmt(nego.bidOpeningTime) : '（未配置）',
      下载模式: nego?.downloadMode || '（未配置）',
      邀请通知原文: notification || '（无）',
    };

    const sys = `你是采购项目说明助手。基于提供的项目数据，为供应商生成一段融合性项目概览，必须涵盖：招标范围与采购内容（综合招标范围/资格要求/质量/预算）、关键时间安排（采购文件获取窗口、开标时间）、注意事项（下载模式、风险提示、联系人）。用流畅的中文段落表达，关键时间用具体日期，不要编造数据中不存在的信息。输出纯文本，2-3 段，不要 markdown 标题或列表符号。`;
    let overview = '';
    try {
      overview = await this.llm.chat(sys, JSON.stringify(context, null, 2), 0.3);
    } catch {
      overview = `${project.name}（${project.procurementMethod}），招标范围：${project.scope || '详见采购文件'}。${
        nego ? `采购文件获取时间 ${fmt(nego.acquireStartTime)} 至 ${fmt(nego.acquireEndTime)}，开标时间 ${fmt(nego.bidOpeningTime)}。` : ''
      }${project.riskNote ? `风险提示：${project.riskNote}。` : ''}`;
    }

    await this.redis.set(
      `negotiation-overview:${projectId}`,
      JSON.stringify({
        overview,
        notification,
        acquireStartTime: nego?.acquireStartTime || null,
        acquireEndTime: nego?.acquireEndTime || null,
        bidOpeningTime: nego?.bidOpeningTime || null,
        downloadMode: nego?.downloadMode || null,
        generatedAt: new Date().toISOString(),
      }),
      'EX', 86400 * 30,
    ).catch(() => {});
  }

  async getNegotiationConfig(projectId: string) {
    const key = `negotiation-config:${projectId}`;
    const raw = await this.redis.get(key);
    if (!raw) return null;
    // 供应商端读端点（@Roles('supplier')）：剥离 downloadPassword（2026-11-05 治理——
    // 原实现整包下发原始配置，密码明文可达供应商端）；paidAmount 随付费暂不支持一并剥离，
    // 旧 'paid'/「encrypted 缺密码」坏配置归一 free（与 getNegotiationFiles 同口径）。
    const cfg = JSON.parse(raw);
    const { downloadPassword, paidAmount, ...safe } = cfg ?? {};
    return { ...safe, downloadMode: cfg?.downloadMode === 'encrypted' && cfg?.downloadPassword ? 'encrypted' : 'free' };
  }

  // Excel 批量导入
  private SUPPLIER_IMPORT_COLUMNS = [
    '企业名称*', '统一社会信用代码*', '企业类型', '法定代表人', '法定代表人身份证号', '注册地址', '经营范围',
    '联系人姓名', '联系人手机号', '联系人邮箱', '联系人职位',
    '成立日期', '企业简介', // 2026-12-04 注册必填裁定的导入侧对齐：选填列，有则入库
    '社保参保人数', // 2026-12-10 企业信用步导入侧对齐：选填列，正整数才入库
  ];

  /** Excel 日期单元格 → ISO 日期（YYYY-MM-DD）。XLSX.read 未开 cellDates，日期型单元格读回是序列号
   *  （1900 日期系统，1899-12-30 起算）；文本单元格兼容 2016/5/1、2016.5.1、2016年5月1日。识别不了的返回 undefined（留空）。 */
  private excelDateCell(cell: unknown): string | undefined {
    if (cell === undefined || cell === null || cell === '') return undefined;
    if (typeof cell === 'number' && Number.isFinite(cell) && cell > 0) {
      const dt = new Date(Math.round((cell - 25569) * 86400 * 1000));
      return Number.isNaN(dt.getTime()) ? undefined : dt.toISOString().slice(0, 10);
    }
    const m = String(cell).trim().match(/^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?$/);
    if (!m) return undefined;
    const iso = `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
    return Number.isNaN(new Date(iso).getTime()) ? undefined : iso;
  }

  /** 生成导入模板 Excel Buffer */
  getImportTemplate(): Buffer {
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet([this.SUPPLIER_IMPORT_COLUMNS]);
    ws['!cols'] = this.SUPPLIER_IMPORT_COLUMNS.map(c => ({ wch: Math.max(c.length * 2, 18) }));
    XLSX.utils.book_append_sheet(wb, ws, '供应商导入模板');
    return Buffer.from(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
  }

  /** 从 Excel Buffer 解析并批量创建为 PENDING 供应商，返回导入摘要 */
  async importFromExcel(buffer: Buffer, createdById: string): Promise<{
    total: number; created: number; skipped: number; errors: string[];
  }> {
    const wb = XLSX.read(buffer, { type: 'buffer' });
    const sheet = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json<string[]>(sheet, { header: 1 }) as string[][];
    if (rows.length < 2) throw new BadRequestException('Excel 文件为空或仅有表头');

    const headers = rows[0].map((h: string) => (h || '').trim().replace(/\*$/, ''));
    const nameIdx = headers.findIndex((h: string) => h.startsWith('企业名称'));
    const creditIdx = headers.findIndex((h: string) => h.startsWith('统一社会信用代码'));
    if (nameIdx < 0 || creditIdx < 0) throw new BadRequestException('缺少必填列：企业名称、统一社会信用代码');

    const errors: string[] = [];
    let created = 0, skipped = 0;
    const total = rows.length - 1;

    for (let i = 1; i < rows.length; i++) {
      const row = rows[i];
      if (!row || row.every(c => !c || !c.trim())) continue; // 空行跳过
      const name = (row[nameIdx] || '').trim();
      const creditCode = (row[creditIdx] || '').trim();
      if (!name || !creditCode) { skipped++; errors.push(`第${i + 1}行：企业名称或信用代码为空`); continue; }

      try {
        const password = `supplier@2026`;
        const displayName = name.slice(0, 20);
        // 登录账号 = 统一社会信用代码（机构代码）
        // 成立日期/企业简介（2026-12-04 注册必填裁定）：导入模板无此两列也不强制——直调服务不走
        // 校验管道、DB 两列可空，列在表里则顺带入库；供应商注册端点的必填契约由 DTO 校验管道承担
        await this.register({
          name,
          creditCode,
          enterpriseType: (row[headers.indexOf('企业类型')] || '').trim() || '其他',
          legalPerson: (row[headers.indexOf('法定代表人')] || '').trim() || '未知',
          legalPersonIdCard: (row[headers.indexOf('法定代表人身份证号')] || '').trim() || '',
          registeredAddress: (row[headers.indexOf('注册地址')] || '').trim() || '未知',
          businessScope: (row[headers.indexOf('经营范围')] || '').trim() || '未知',
          establishedDate: this.excelDateCell(row[headers.indexOf('成立日期')]),
          companyProfile: String(row[headers.indexOf('企业简介')] ?? '').trim() || undefined,
          // 社保参保人数（2026-12-10 企业信用步）：导入模板选填列，空/非正整数留空（导入不走校验管道）
          socialInsuranceHeadcount: (() => {
            const v = Number(String(row[headers.indexOf('社保参保人数')] ?? '').trim());
            return Number.isInteger(v) && v >= 1 ? v : undefined;
          })(),
          displayName,
          organizationCode: creditCode, // 机构代码 = 统一社会信用代码
          companyId: '', // 内部批量导入不选归属（DTO 必选仅约束注册端点；直调服务无校验，空串=未归属）
          password,
          tags: [],
          contacts: [],
          qualifications: [],
          // 内部导入（管理端批量建档）跳过短信验证——直接调用内部建档绕过 verifyRegistrationCode
          registrationPhone: '',
          registrationCode: '__INTERNAL_IMPORT__',
        } as RegisterSupplierDto);
        created++;
      } catch (e: any) {
        skipped++;
        errors.push(`第${i + 1}行「${name}」：${e?.message || '创建失败'}`);
      }
    }

    return { total, created, skipped, errors };
  }

  /* ── PII 明文揭示（等保+密评：管理端默认掩码，明文走此处并留痕）── */

  private static readonly REVEAL_FIELDS: Record<string, { entity: string; fields: string[] }> = {
    supplier: { entity: 'Supplier', fields: ['legalPersonIdCard', 'legalPersonPhone'] },
    contact: { entity: 'SupplierContact', fields: ['phone', 'idCard', 'email'] },
    bankAccount: { entity: 'SupplierBankAccount', fields: ['accountNo'] },
  };

  /**
   * 揭示供应商 PII 明文（admin/leader/staff）。公司隔离同 get()；子记录按
   * { id, supplierId } 反查归属（防跨企枚举）；每次揭示写 SensitiveAccessLog。
   */
  async revealField(
    id: string,
    body: { entity: string; targetId?: string; field: string },
    actor: AuthenticatedUser | undefined,
    ip?: string,
  ): Promise<{ entity: string; targetId: string; field: string; value: string | null }> {
    const cfg = SupplierService.REVEAL_FIELDS[body.entity];
    if (!cfg || !cfg.fields.includes(body.field)) {
      throw new BadRequestException({ error: '该字段不允许揭示', code: 'FIELD_NOT_REVEALABLE' });
    }
    const supplier = await this.prisma.supplier.findUnique({
      where: { id },
      select: { id: true, companyId: true, legalPersonIdCard: true, legalPersonPhone: true },
    });
    if (!supplier) throw new NotFoundException({ error: '供应商不存在', code: 'NOT_FOUND' });
    if (actor && actor.role !== 'supplier') {
      await this.assertSupplierInScope(supplier, actor);
    }

    let value: string | null;
    let targetId = id;
    if (body.entity === 'supplier') {
      value = openPii(body.field === 'legalPersonIdCard' ? supplier.legalPersonIdCard : supplier.legalPersonPhone);
    } else if (body.entity === 'contact') {
      const row = await this.prisma.supplierContact.findFirst({
        where: { id: body.targetId, supplierId: id },
        select: { id: true, phone: true, idCard: true, email: true },
      });
      if (!row) throw new NotFoundException({ error: '联系人不存在', code: 'NOT_FOUND' });
      targetId = row.id;
      value = openPii(row[body.field as 'phone' | 'idCard' | 'email']);
    } else {
      const row = await this.prisma.supplierBankAccount.findFirst({
        where: { id: body.targetId, supplierId: id },
        select: { id: true, accountNo: true },
      });
      if (!row) throw new NotFoundException({ error: '银行账户不存在', code: 'NOT_FOUND' });
      targetId = row.id;
      value = openPii(row.accountNo);
    }
    await logSensitiveAccess(this.prisma, actor, cfg.entity, targetId, body.field, ip);
    return { entity: body.entity, targetId, field: body.field, value };
  }
}
