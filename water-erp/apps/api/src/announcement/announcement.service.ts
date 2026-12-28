import { Injectable, BadRequestException, ConflictException, ForbiddenException, Logger, NotFoundException, Optional } from '@nestjs/common';
import { assertBidNoticeTiming } from '../bid/bid-timing-rules';
import { parseFlexibleDate } from '../common/parse-date.util';
import { userFacingReason } from '../common/filters/describe-exception.util';
import { isDeadlockError } from '../common/prisma-errors.util';
import { joinSoftWrappedPlainText } from '../tender-write/announcement-content-html.util';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationService } from '../notification/notification.service';
import { Inject, forwardRef } from '@nestjs/common';
import { CreateAnnouncementDto, UpdateAnnouncementDto } from './dto/create-announcement.dto';
import { AnnouncementAiService } from './announcement-ai.service';
import { SunshinePushService } from './sunshine-push.service';
import { AnnouncementHistoryService } from './announcement-history.service';
import { projectForPublic, titleOnlyShellForPublic } from './public-projection';
import { normalizeScheduledPublishMetadata, parseScheduledPublishDate, isPendingScheduledDraft, scheduledDuplicateKey, formatScheduledPublishDate, SCHEDULED_DUPLICATE_PENDING_CODE } from './scheduled-publish.util';
import { deriveDeadlineFromOpenTime } from '../bid/opening-deadline.util';
import { BidService } from '../bid/bid.service';
import { ProjectManagementService } from '../project-management/project-management.service';
import { BidDocumentService } from './bid-document.service';
import { ANNOUNCEMENT_TYPE_LABELS, ANNOUNCEMENT_TYPE_DATA_CLASS, PUBLIC_VISIBLE_CLASSES, bidDocumentLabel, tenderDocumentLabel } from '@water-erp/shared';
import { checkBidNoticeElements, type ChecklistWarning } from './bid-notice-checklist';
import type { CompanyWhere, CompanyScope } from '../company/company-scope';
import { GbCodeService } from '../common/gb-code.service';
import { budgetNumberOrNull } from '../common/budget-number.util';
import { normalizeQualificationClausesForCreate, type QualificationClauseInput } from './qualification-clauses.util';

/** 回收站操作人上下文（与 confirmWinnerNotice 的 operator 同构，2026-09-26） */
export type RecycleOperator = { operatorId?: string; operatorName?: string; ipAddress?: string; userAgent?: string };

/** 同键待发定时草稿行（互斥闸/查重/替换共用的取数口径） */
const PENDING_SCHEDULED_SELECT = { id: true, title: true, type: true, status: true, relatedProjectCode: true, companyId: true, metadata: true } as const;
type PendingScheduledDuplicate = Prisma.AnnouncementGetPayload<{ select: typeof PENDING_SCHEDULED_SELECT }>;

/** 登录人公司范围是否覆盖该条数据。scope 缺省 = 不限（定时任务等无登录人上下文的调用方）；
 *  非管理员下 companyId 为空的平台级数据不在范围内——与 CompanyScopeService.assertInScope 同口径。 */
function inCompanyScope(companyId: string | null | undefined, scope?: CompanyScope): boolean {
  if (!scope || scope.all) return true;
  return !!companyId && scope.companyIds.includes(companyId);
}

/** 公告建行返回形态（附件随行）——直接建行与替换建行两条路径共用 */
const ANNOUNCEMENT_CREATE_INCLUDE = {
  attachments: { include: { fileAsset: { select: { id: true, originalName: true, size: true, mimeType: true } } } },
} as const;

/** 采购公告「投标进行中」阶段集（裁定1·2026-11-19 三门户审查）：删除闸与回收站闸共用单一口径——
 *  供应商端 resolveOwnAnnouncement 硬过滤 PUBLISHED，隐藏/下架在公告轨道上的效果与删除同质。 */
const BID_NOTICE_ACTIVE_BID_STAGES = ['SUBMIT', 'OPENING', 'EVALUATING'];

@Injectable()
export class AnnouncementService {
  private readonly logger = new Logger(AnnouncementService.name);

  constructor(
    private prisma: PrismaService,
    private announcementAi: AnnouncementAiService,
    @Optional() private bidService?: BidService,
    @Optional() private projectManagementService?: ProjectManagementService,
    @Optional() private bidDocumentService?: BidDocumentService,
    @Optional() @Inject(forwardRef(() => NotificationService))
    private readonly notifications?: NotificationService,
    /** 发布赋码闸自愈用（@Optional：无注入时缺码仍硬拦，兼容测试直构） */
    @Optional() private readonly gbCode?: GbCodeService,
    /** 阳光采购平台推送（2026-10-28 测试联调）——置末位不动既有位置构造（测试直构按位传参） */
    @Optional() private readonly sunshinePush?: SunshinePushService,
    /** 操作人姓名解析（2026-11-09）：回收站 by / 派生留痕落姓名快照（append 末位同上） */
    @Optional() private readonly history?: AnnouncementHistoryService,
  ) {}

  /** 公告类型→中文名称（AI 摘要 prompt 期望中文类型名；两段式公示语义收口 shared） */
  private static readonly TYPE_LABELS: Record<string, string> = { ...ANNOUNCEMENT_TYPE_LABELS };

  /** 公示期起止必填的公告类型（2026-11-13 用户裁定）：中标/流标/变更——发布时须带
   *  publicityEnd（止）+ metadata.announcementStart（起），缺失 400 PUBLICITY_PERIOD_REQUIRED；
   *  同时这三类不再走「+3 日」兜底（编写侧以「发布时」按钮/天数下拉快捷赋具体时间点）。 */
  private static readonly PUBLICITY_REQUIRED_TYPES = new Set(['WIN_BID_NOTICE', 'FAILED_BID_NOTICE', 'CHANGE_NOTICE', 'ADDENDUM']);

  /** 对接专项 Phase 1（T4）：发布赋码闸（自愈版，2026-10-20 缺码事故）——发布关联 BidProject
   *  的公告时，项目须已有 21 位国标采购编码（省平台统一交易识别码前置）。无关联项目（POLICY/
   *  PLATFORM 等）不拦。缺码不再硬拦：旁路创建（ensureBidProject 懒建/流标重启等）的缺码行
   *  现场补码放行；仅自愈失败（分配器抛错/未注入）才拒绝。 */
  private async assertGbCodeIfLinked(relatedProjectCode?: string | null) {
    if (!relatedProjectCode) return;
    const project = await this.resolveLinkedBidProject(relatedProjectCode, { id: true, gbProcureCode: true, projectManagementItemId: true });
    if (!project || project.gbProcureCode) return;
    if (this.gbCode) {
      try {
        const { gbProcureCode } = await this.gbCode.backfillProcureCodeFor(project);
        this.logger.warn(`发布赋码闸自愈：${relatedProjectCode} 现场补码 ${gbProcureCode}（旁路创建缺码行已治愈）`);
        return;
      } catch (e) {
        this.logger.warn(`发布赋码闸自愈失败，转硬拦: ${(e as Error).message}`);
      }
    }
    throw new BadRequestException({
      error: '项目未取得国标采购编码，自动补录失败——请稍后重试，或联系管理员补录后发布',
      code: 'GB_CODE_REQUIRED',
    });
  }

  /**
   * 客户端直供 aiSummary 命中提示词泄漏特征时不采用，转由服务端生成。
   * 保留端到端测试直供短文本、跳过 LLM 的约定（test/bid.e2e-spec.ts）。
   */

  private sanitizeClientAiSummary(raw: string | undefined): string | undefined {
    const v = raw?.trim();
    if (!v) return undefined;
    return this.announcementAi.looksLikePromptLeak(v) ? undefined : v;
  }

  async create(
    dto: CreateAnnouncementDto,
    authorId?: string,
    companyStamp: { companyId?: string; companyName?: string } = {},
    scope?: CompanyScope,
    /** 操作人上下文（替换他人待发草稿时写隐藏留痕、通知原作者用；与回收站 hide/offline 的 operator 同构） */
    operator?: RecycleOperator,
  ) {
    // 摘要异步化（2026-11-13 生产实录：发布向导确认发布吃 504「15 秒代理超限」——同步
    // LLM 摘要预算 90s 远超代理窗，而后端建行照常成功、用户重复点发布产重复公告）。
    // 客户端直供摘要立即落库；缺省时建行返回后台补写（fire-and-forget，同 knowledge
    // reindex 2026-11-11 异步化模式）——首页卡片摘要晚数十秒出现，不阻塞发布响应。
    const suppliedAi = this.sanitizeClientAiSummary(dto.aiSummary);

    const status = (dto.status as any) ?? 'DRAFT';
    // 本次提交是否形成「待发定时草稿」（DRAFT + 定时时刻）——与即时发布同受待发互斥闸与盖章版预检
    const becomesPendingScheduled = isPendingScheduledDraft({ status, metadata: dto.metadata });

    // 资格条款确认稿（2026-12-11 资格条款流）：先校验后落库——类型不符/超限在建行前拒绝
    const clauseSet = normalizeQualificationClausesForCreate(
      dto.type, dto.qualificationClauses as QualificationClauseInput[] | undefined,
      dto.qualificationClauseProvenance, authorId,
    );

    // 项目归属校验（2026-11-24 用户裁定）——置于一切之前：有副作用的闸（赋码自愈、终止闸的回收）
    // 与建行都不得发生。存草稿时就拦，经办人立刻知道。
    await this.assertMayPublishForProject(dto.relatedProjectCode, authorId, scope);

    // 终止项目发布闸（2026-11-16 用户裁定，同 update 路径）：即时发布关联已终止项目——
    // 置于建行之前拒绝、不留孤儿公告（同 W2/T4 预检口径）
    if (status === 'PUBLISHED' && await this.isLinkedProjectTerminated(dto.relatedProjectCode)) {
      throw new ConflictException({ error: '关联采购项目已终止，公告不可发布（未创建）', code: 'TERMINATED_PROJECT' });
    }

    // W2（B-004/B-009）：依法必招时间规则预检——置于建行之前，违者 400 且不留孤儿公告
    if (dto.type === 'BID_NOTICE' && status === 'PUBLISHED') {
      await this.assertBidNoticeTimingGuard(dto);
    }

    // 对接专项 Phase 1（T4）：发布赋码强制闸（create 路径——发布即生效的公告）
    if (status === 'PUBLISHED') {
      await this.assertGbCodeIfLinked(dto.relatedProjectCode);
    }

    // 正式盖章版引用校验（2026-09-27 用户裁定）：BID_NOTICE 即时发布且引用采购文件 → 必须
    // 与 03 指针一致；置于建行之前（同 W2/T4 口径：违者 400 且不留孤儿公告）。
    // 定时草稿同检（2026-11-24 用户裁定）：此前只在转 PUBLISHED 时校验，定时草稿引用的文件与
    // 03 指针不一致要等到点才失败、经办人隔天才知道——现在设置定时当场报错。
    if (dto.type === 'BID_NOTICE' && (status === 'PUBLISHED' || becomesPendingScheduled)) {
      await this.assertOfficialTenderReference(
        ((dto.metadata as Record<string, any>) ?? {}),
        dto.relatedProjectCode,
        status === 'PUBLISHED' ? 'publish' : 'scheduled',
      );
    }

    // 2026-11-12 用户裁定（流程互换）：谈判采购改为发布公告（模板=邀请招标公告改造）；
    // 邀请招标/直接采购改走供应商邀请，不发布采购公告（前端类别矩阵已同步）——
    // 此为 API 直发防线（与 exportAnnouncement 的 INVITED_NO_PROCUREMENT_NOTICE 同口径）
    if (dto.type === 'BID_NOTICE' && ['邀请招标', '直接采购'].includes(String((dto.metadata as Record<string, any> | null)?.method ?? ''))) {
      throw new BadRequestException({
        error: '该采购方式不发布采购公告：应通过供应商邀请（定向采购邀请书 + 回执）组织，供应商接受邀请后自动纳入投标项目',
        code: 'INVITED_NO_PROCUREMENT_NOTICE',
      });
    }

    // 补遗闸（2026-11-06 用户裁定）：项目已进入开标确认及以后步骤（开标/评标/终局/流标）
    // 不可再发布补遗——置于建行之前，违者 400 不留孤儿公告；选择器侧 mine=true 已同步过滤
    if (dto.type === 'ADDENDUM' && status === 'PUBLISHED') {
      await this.assertAddendumProjectNotOpened(
        dto.relatedProjectCode ?? ((dto.metadata as Record<string, any>) ?? {}).projectCode,
      );
    }

    // 公示期起止必填（2026-11-13 用户裁定，中标/流标/变更三类——API 直发纵深防线；
    // 前端向导同款校验+「发布时/天数」快捷件，落点均为具体时间点）
    if (status === 'PUBLISHED' && AnnouncementService.PUBLICITY_REQUIRED_TYPES.has(dto.type)) {
      const meta = (dto.metadata as Record<string, any>) ?? {};
      if (!dto.publicityEnd || !String(meta.announcementStart ?? '').trim()) {
        throw new BadRequestException({
          error: '请填写公示期起止时间（起可用「发布时」、止可按天数推算——均为具体时间点）',
          code: 'PUBLICITY_PERIOD_REQUIRED',
        });
      }
    }

    // A2（表 B.1）：公告按类型落默认公开范围（可由 dto.metadata.dataClass 覆盖）
    const dataClass = ((dto.metadata as any)?.dataClass as string) ?? ANNOUNCEMENT_TYPE_DATA_CLASS[dto.type] ?? 'public_voluntary';

    // 公示截止直供（2026-11-06 用户裁定）：流标/中标公告公示期限改为起止选择（与采购公告
    // 同款），所选止点即公开端显示窗口。草稿期即落库（定时发布/草稿转发布无需再传），
    // 仅这两类生效；止点须晚于发布时刻（否则发布即过期、内容永不展示）。
    const chosenPublicityEnd = this.resolveChosenPublicityEnd(dto.type, dto.publicityEnd, dto.publishDate);

    // 待发定时草稿互斥（2026-11-24 用户裁定）：本次发布是即时发布或形成定时草稿时，同项目
    // 同类型不得另有待发定时草稿——默认 409 拒绝；仅经办人在向导确认替换时携清单放行并替换。
    // 查互斥与建行在同一事务内、先锁项目行（2026-11-24 用户裁定）：「先查后建」两步之间会被同时
    // 到达的同项目请求插队（两台电脑/两个标签页同一瞬间点「确认发布」）——都查到「没有待发」于是
    // 各建一条。锁住项目行后同项目的建公告请求排队，后到的等前一个提交再查，就能查到它建的那条。
    const mutexTarget = { type: dto.type, relatedProjectCode: dto.relatedProjectCode, metadata: dto.metadata };
    const mutexCode = (status === 'PUBLISHED' || becomesPendingScheduled) && scheduledDuplicateKey(mutexTarget)
      ? dto.relatedProjectCode!.trim()
      : null;
    const createData: Prisma.AnnouncementUncheckedCreateInput = {
      title: dto.title,
      content: dto.content,
      // 公司归属（写时快照）：管理端按公司隔离，公开端不受限
      companyId: companyStamp.companyId ?? null,
      companyName: companyStamp.companyName ?? null,
      ...(suppliedAi !== undefined && { aiSummary: suppliedAi }),
      type: dto.type as any,
      summary: dto.summary,
      publishDate: dto.publishDate ? new Date(dto.publishDate) : new Date(),
      ...(chosenPublicityEnd && { publicityEnd: chosenPublicityEnd }),
      isTop: dto.isTop ?? false,
      relatedProjectCode: dto.relatedProjectCode,
      authorId,
      status,
      dataClass,
      dataDomain: 'trade',
      ...(dto.metadata !== undefined && { metadata: normalizeScheduledPublishMetadata(dto.metadata) as any }),
    };
    let result;
    let supersededPendingIds: string[] = [];
    if (mutexCode) {
      const locked = await this.runInProjectRowLock(mutexCode, async (tx) => {
        const toSupersede = await this.resolvePendingScheduledDuplicates(
          mutexTarget,
          { confirmedSupersedeIds: dto.supersedePendingScheduledIds, scope, db: tx },
        );
        if (toSupersede.length > 0) return this.replacePendingScheduledInTx(tx, createData, toSupersede, authorId, operator);
        return { result: await tx.announcement.create({ data: createData, include: ANNOUNCEMENT_CREATE_INCLUDE }), superseded: [], operatorName: null as string | null };
      });
      result = locked.result;
      supersededPendingIds = locked.superseded.map((old) => old.id);
      // 留痕与告知在提交之后（事务回滚时不留孤儿留痕/通知）
      await this.finishPendingSupersede(locked.superseded, locked.operatorName, authorId, operator);
    } else {
      // 没有互斥键（无项目编号的政策/平台通知等）：不存在同项目并发建行，直接建
      result = await this.prisma.announcement.create({ data: createData, include: ANNOUNCEMENT_CREATE_INCLUDE });
    }

    // 资格条款集落库（2026-12-11 资格条款流）：发布落库后不可变（改条款=撤回重发）；
    // 建行成功后写，1:1 挂 announcementId——两路径（locked-tx/直建）汇合于此
    if (clauseSet) {
      await this.prisma.announcementQualificationClause.create({
        data: {
          announcementId: result.id,
          clauses: clauseSet.clauses as any,
          provenance: (clauseSet.provenance ?? undefined) as any,
          confirmedById: clauseSet.confirmedById,
          confirmedAt: clauseSet.confirmedAt,
        },
      });
    }

    // C1（7.5.2）：直接以 PUBLISHED 创建的预成交公示/成交公告同样设公示期（登记制路径，
    // publishDate 可回填线下发布日→公示期随之起算）。公示止点一律按实际填写
    // （2026-11-24 用户裁定，见 resolvePublicityEnd）：BID_NOTICE 取公示期限（止）
    // metadata.announcementEnd，未填写不再强加 +3 天（2026-09-09 兜底废除）；
    // 预成交/成交（legacy WIN_NOTICE）法定三个日历日缺省保留（无填写面 + confirm 闸死锁防御）。
    // 流标/中标/变更公告 2026-11-13 用户裁定必填闸（「必须填写起止时间」——起止缺失
    // 在建行前已 400 PUBLICITY_PERIOD_REQUIRED 拦截）。
    if (
      (dto.type === 'PRE_WIN_NOTICE' || dto.type === 'WIN_NOTICE' || dto.type === 'BID_NOTICE')
      && status === 'PUBLISHED' && !result.publicityEnd
    ) {
      const end = this.resolvePublicityEnd(result);
      if (end) {
        await this.prisma.announcement.update({ where: { id: result.id }, data: { publicityEnd: end } });
        result.publicityEnd = end;
      }
    }

    // 中标公告发布即链接/确认中标候选人（2026-10-19）：评标结果结构化落 metadata.winCandidates
    if (result.type === 'WIN_BID_NOTICE' && status === 'PUBLISHED') {
      await this.linkWinBidCandidates(result.id, result.relatedProjectCode);
    }

    // create 端点也触发联动（status=PUBLISHED + BID_NOTICE / FAILED_BID_NOTICE——后者走
    // syncBidProject 内流标联动分支，2026-10-30 死代码修复）
    const isBidNoticePublish = dto.type === 'BID_NOTICE' && status === 'PUBLISHED';
    const isFailedBidPublish = dto.type === 'FAILED_BID_NOTICE' && status === 'PUBLISHED';
    if (isBidNoticePublish || isFailedBidPublish) {
      // 引用采购文件发布时，自动生成加密 BidDocument。
      // 前端把 PMI 阶段采购文件的 MinIO objectKey 放进 metadata.selectedTenderObjectKey，
      // 此前无人消费导致招标文件断链（供应商下载/专家获取/AI 提取得分点全挂）。
      // 先建文档再 syncBidProject——后者会在建项/关联项时回填 bidDocument.bidProjectId。
      const meta = (result.metadata as Record<string, any>) || {};
      const sourceKey: string | undefined = meta.selectedTenderObjectKey;
      if (sourceKey && this.bidDocumentService) {
        try {
          await this.bidDocumentService.attachFromObject(result.id, {
            objectKey: sourceKey,
            fileName: meta.selectedTenderFileName,
            mimeType: meta.selectedTenderMimeType,
            title: meta.selectedTenderFileName,
            uploaderId: authorId ?? null,
          });
        } catch (e) {
          // 招标文件生成失败不阻塞公告发布（前端可事后在详情页手动补传）
          this.logger.warn(
            `公告 ${result.id} 引用采购文件生成招标文件失败: ${(e as Error).message}`,
          );
        }
      }
      try {
        await this.syncBidProject(result.id, {
          id: result.id, title: result.title, publishDate: result.publishDate,
          metadata: result.metadata, relatedProjectCode: result.relatedProjectCode, authorId: result.authorId,
          companyId: result.companyId, companyName: result.companyName, type: result.type,
        });
      } catch (e) {
        // backlog §2.1：公告直建项目失败此前仅 error log——发布人不知情、公告却已发布。
        // 发布仍成功（不回滚），但响应带警示供 :3005 展示（前端三消费面：发布向导/编辑页/批量发布）。
        this.logger.error(`公告发布联动创建项目失败 (announcementId=${result.id}): ${(e as Error).message}`);
        (result as any).projectSyncWarning = this.buildProjectSyncWarning(e, isFailedBidPublish);
      }
    }
    // 变更采购文件（2026-11-20 用户裁定）：变更公告发布且引用新采购文件 → 换源联动
    //（建新 BidDocument + 旧采购公告文件禁下载 + PMI 正式文件指针切换），best-effort
    if (dto.type === 'CHANGE_NOTICE' && status === 'PUBLISHED') {
      const meta = (result.metadata as Record<string, any>) || {};
      try {
        await this.syncChangeDocument(result.id, meta, authorId);
      } catch (e) {
        this.logger.warn(`变更公告 ${result.id} 采购文件换源联动失败 (create): ${(e as Error).message}`);
      }
    }
    // 发布即通知（所有类型，不仅 BID_NOTICE）：按可见范围向供应商发站内信
    if (status === 'PUBLISHED') {
      const meta = (result.metadata as Record<string, any>) || {};
      void this.notifySuppliersOnPublish(result.id, result.title, { ...meta, __type: result.type }).catch(e =>
        this.logger.warn(`公告发布通知发送失败 (create): ${(e as Error).message}`),
      );
      // 阳光采购平台推送（2026-10-28 测试联调）：metadata.sunshinePublish 快照外发，结果留痕同字段
      void this.sunshinePush?.onPublish({ id: result.id, content: result.content, metadata: result.metadata });
    }
    // C5（7.2.6）：补遗公告发布 → 补遗计数 + 已获取文件供应商定向通知 + 开标时间联动（不阻塞发布）
    if (dto.type === 'ADDENDUM' && status === 'PUBLISHED') {
      try {
        const sync = await this.syncAddendum(result.id, authorId);
        if (sync.openTimeSyncWarning) Object.assign(result, { openTimeSyncWarning: sync.openTimeSyncWarning });
      } catch (e) { this.logger.warn(`补遗联动失败: ${(e as Error).message}`); }
    }
    // A3（GB/T 43711 7.2.2.5）：发布采购公告时做要素完整性检查——警告不阻断，
    // 前端读到 checklistWarnings 后弹确认，放行理由由操作历史（PUBLISH changedFields）留痕。
    const checklistWarnings: ChecklistWarning[] =
      status === 'PUBLISHED' && dto.type === 'BID_NOTICE'
        ? checkBidNoticeElements({ title: dto.title, content: dto.content, metadata: dto.metadata, relatedProjectCode: dto.relatedProjectCode })
        : [];

    // 摘要后台补写（无直供时）——不阻塞响应，见 create 头注释；须置于
    // isBidNoticePublish 的提前 return 之前（BID_NOTICE 发布走该分支，放后面永不触发）
    if (suppliedAi === undefined) {
      void this.backfillAiSummary(result.id, dto.title, dto.type, dto.content);
    }

    // 被替换的待发草稿清单随响应返回（向导弹「已替换此前定时待发的公告」）
    const supersedeNote = supersededPendingIds.length > 0 ? { supersededPendingScheduledIds: supersededPendingIds } : {};
    if (isBidNoticePublish) {
      const detail = await this.get(result.id);
      return Object.assign(detail, { checklistWarnings, ...supersedeNote });
    }

    return Object.assign(result, { checklistWarnings, ...supersedeNote });
  }

  /**
   * 发布成功但联动项目失败时，随响应带给 :3005 的警示（backlog §2.1；前端三处直接 toast）。
   * 失败原因只有本身是中文业务提示时才带进括号——英文技术串（Prisma 调用错误、连接被拒）
   * 只进日志，发布人看到的是「已发布但联动没成、该找谁」（2026-11-30 报错直出用户检查清单 漏点 9）。
   */
  private buildProjectSyncWarning(e: unknown, isFailedBidPublish: boolean): string {
    const reason = userFacingReason(e, '');
    const detail = reason ? `（${reason}）` : '';
    return isFailedBidPublish
      ? `流标公告已发布，但联动流标未完成${detail}——项目仍为活动态，收尾决策与再次采购将受阻，请联系管理员处理`
      : `公告已发布，但联动创建投标项目失败${detail}——请检查元数据时间并重试或联系管理员`;
  }

  /** 摘要后台补写（2026-11-13）：LLM 慢（预算 90s）不挡发布/编辑响应——异步生成后回写；
   * 公告已删（P2025）/LLM 失败静默留 null（下次编辑或详情页手动「生成摘要」可再触发）。 */
  private async backfillAiSummary(id: string, title: string, rawType: string, content: string): Promise<void> {
    try {
      const summary = await this.announcementAi.summarize({
        title,
        type: AnnouncementService.TYPE_LABELS[rawType] ?? rawType,
        content,
      });
      if (summary) {
        await this.prisma.announcement
          .update({ where: { id }, data: { aiSummary: summary } })
          .catch(() => {/* 公告已删等写入失败无需留痕 */});
      }
    } catch (e) {
      this.logger.warn(`公告 ${id} AI 摘要后台生成失败: ${(e as Error).message}`);
    }
  }

  async list(
    params: { type?: string; status?: string; search?: string; page?: number; pageSize?: number; sortBy?: string; sortOrder?: 'asc' | 'desc' },
    /** 公司过滤（2026-12-08）：管理端读面经 announcementCompanyWhere，可为「本公司∪平台级」OR 形状 */
    companyFilter: Prisma.AnnouncementWhereInput = {},
    opts: { publicVisibilityOnly?: boolean; excludeIds?: string[]; extraWhere?: Record<string, any>; includeAuthorName?: boolean } = {},
  ) {
    const page = params.page ?? 1;
    const pageSize = params.pageSize ?? 20;
    const skip = (page - 1) * pageSize;

    // 公司隔离：非 admin 只见本公司公告；admin 可切公司/全部
    const where: any = { ...companyFilter };
    // 供应商公告中心公司隔离（2026-10-20）：复合过滤（归属公司∪平台级∪定向白名单）走 AND 注入
    // ——与 publicVisibilityOnly 同理，search 分支会覆写 where.OR，不能挂 OR 顶层
    if (opts.extraWhere) {
      where.AND = [...(where.AND ?? []), opts.extraWhere];
    }
    // A2（表 B.1）：公开门户仅出 应公开/宜公开（存量 null 按"已发布即可见"放行）。
    // 用 AND 组合——search 分支会覆写 where.OR，不能挂 OR 上
    if (opts.publicVisibilityOnly) {
      where.AND = [...(where.AND ?? []), { OR: [{ dataClass: { in: [...PUBLIC_VISIBLE_CLASSES] } }, { dataClass: null }] }];
    }
    // 供应商视角排除集（2026-09-29 spec，supplierList 预取后传入）：定向但不属于本人的公告 id。
    // 不在 jsonb 层做"不等于"——Prisma path 过滤不支持 not，且 SQL NULL 语义会误伤无 visibility 键的存量行。
    if (opts.excludeIds?.length) {
      where.id = { notIn: opts.excludeIds };
    }
    if (params.type) {
      // 逗号分隔多类型（2026-09-09：「中标公告」tab 联合 WIN_BID_NOTICE + 历史存量 PRE_WIN_NOTICE）
      const types = params.type.split(',').map((t: string) => t.trim()).filter(Boolean);
      where.type = types.length > 1 ? { in: types } : params.type;
    }
    if (params.status === 'OFFLINED') {
      // 衍生态筛选（2026-10-28）：「已下线」=公示期满的 PUBLISHED（与 displayStatus 徽标同集）——
      // 此前下拉「已下线」映射 ARCHIVED（其徽标实为「已公示」，09-26 已移除下线→ARCHIVED 动作）
      where.status = 'PUBLISHED';
      where.publicityEnd = { lte: new Date() };
    } else if (params.status) {
      // 2026-09-26 回收站体系：status 支持逗号分隔（回收站传 HIDDEN,OFFLINE），与 type 逗号语义一致
      const statuses = params.status.split(',').map((s: string) => s.trim()).filter(Boolean);
      where.status = statuses.length > 1 ? { in: statuses } : params.status;
      // 2026-11-16 用户裁定：纯草稿查询（KPI 弹窗/草稿筛选）排除定时待发布件——
      // 它们已在主表以「待发布」展示，不重复计入待处理草稿
      if (statuses.length === 1 && statuses[0] === 'DRAFT') {
        where.AND = [...(where.AND ?? []), {
          OR: [
            { status: { not: 'DRAFT' } },
            { metadata: { path: ['scheduledPublishDate'], equals: Prisma.DbNull } },
          ],
        }];
      }
    } else {
      // 2026-09-26 回收站体系：默认排除回收站内容（隐藏/下架只在回收站可见，公开端本就只出 PUBLISHED）
      // 2026-10-16 用户裁定：草稿不再混入管理端「全部」列表——纯草稿收纳进「待处理草稿」KPI 弹窗，
      // 显式 status=DRAFT 仍可查（KPI 弹窗/草稿筛选用），仅默认「全部」排除纯草稿。
      // 2026-11-16 用户裁定：定时待发布（DRAFT+scheduledPublishDate）直接进主表「待发布」；
      // AND+OR 组合（search 分支覆写 where.OR，不能挂 OR 顶层）
      where.AND = [...(where.AND ?? []), {
        OR: [
          { status: { notIn: ['HIDDEN', 'OFFLINE', 'DRAFT'] } },
          { status: 'DRAFT', metadata: { path: ['scheduledPublishDate'], not: Prisma.DbNull } },
        ],
      }];
    }
    if (params.search) {
      // 2026-10-14：补 relatedProjectCode——项目编号可搜（:3002 顶栏/列表、:3004 公告中心、:3005 管理端共用本口径）
      where.OR = [
        { title: { contains: params.search, mode: 'insensitive' } },
        { content: { contains: params.search, mode: 'insensitive' } },
        { relatedProjectCode: { contains: params.search, mode: 'insensitive' } },
      ];
    }

    // R7-3：排序下沉服务端（白名单：浏览/类型/状态/发布日期；isTop 恒置顶）——
    // 此前前端对当前页 15 条客户端排序，跨页结果错误且表头暗示全局语义
    const SORTABLE: Record<string, string> = { publishDate: 'publishDate', viewCount: 'viewCount', type: 'type', status: 'status', createdAt: 'createdAt' };
    const orderBy: any[] = [{ isTop: 'desc' }];
    if (params.sortBy && SORTABLE[params.sortBy]) {
      orderBy.push({ [SORTABLE[params.sortBy]]: params.sortOrder === 'asc' ? 'asc' : 'desc' });
    }
    // 决胜键去重：sortBy=publishDate 时不重复追加（数组重复键 Prisma 可能拒收）
    if (!params.sortBy || SORTABLE[params.sortBy] !== 'publishDate') {
      orderBy.push({ publishDate: 'desc' });
    }
    orderBy.push({ createdAt: 'desc' });

    const [total, items] = await Promise.all([
      this.prisma.announcement.count({ where }),
      this.prisma.announcement.findMany({
        where,
        skip,
        take: pageSize,
        orderBy,
        include: {
          attachments: { include: { fileAsset: { select: { id: true, originalName: true, size: true, mimeType: true } } } },
          bidDocument: { select: { id: true, title: true, accessScope: true, requirePayment: true, price: true, downloadCount: true } },
        },
      }),
    ]);


    // 待发布公告的采购文件列展示（2026-11-23 用户裁定）：attachFromObject 在发布时才建
    // BidDocument 实体（供应商可见性时序不变），草稿期仅 metadata.selectedTenderObjectKey
    // 指针——对无实体行但带指针的草稿合成 pending 标记，管理端「附件/采购文件」列照常显示。
    for (const it of items as any[]) {
      if (!it.bidDocument && it.status === 'DRAFT') {
        const meta = (it.metadata as Record<string, any>) || {};
        if (meta.selectedTenderObjectKey) {
          it.bidDocument = {
            id: `pending:${meta.selectedTenderObjectKey}`,
            title: meta.selectedTenderFileName || '采购文件',
            accessScope: null,
            requirePayment: false,
            price: null,
            downloadCount: 0,
          };
          it.bidDocumentPending = true;
        }
      }
    }

    // 发布人列（2026-11-24 用户裁定，仅管理端）：Announcement.authorId 无关联关系，批量联查
    // 补 displayName（缺失回落 username——操作人显示姓名口径）；publicList/supplierList 共用
    // 本方法且不传旗标——内部员工姓名不出公开/供应商端。
    if (opts.includeAuthorName) {
      const authorIds = [...new Set((items as any[]).map(i => i.authorId).filter(Boolean))] as string[];
      if (authorIds.length) {
        const users = await this.prisma.user.findMany({
          where: { id: { in: authorIds } },
          select: { id: true, displayName: true, username: true },
        });
        const nameOf = new Map(users.map(u => [u.id, u.displayName?.trim() || u.username]));
        for (const it of items as any[]) it.authorName = it.authorId ? nameOf.get(it.authorId) : undefined;
      }
    }

    return { total, page, pageSize, items };
  }

  /** 按公司分组全量计数（2026-09-27 公司下拉语境化 + 全部公司分组标题；与 list 同筛选） */
  async companyCounts(
    params: { type?: string; status?: string; search?: string },
    companyFilter: Prisma.AnnouncementWhereInput = {},
  ) {
    const where: any = { ...companyFilter };
    if (params.type) {
      const types = params.type.split(',').map((t: string) => t.trim()).filter(Boolean);
      where.type = types.length > 1 ? { in: types } : params.type;
    }
    if (params.status === 'OFFLINED') {
      // 衍生态同 list()（2026-10-28）：OFFLINED 筛选下分组计数与列表同集，否则分组归零
      where.status = 'PUBLISHED';
      where.publicityEnd = { lte: new Date() };
    } else if (params.status) {
      const statuses = params.status.split(',').map((s: string) => s.trim()).filter(Boolean);
      where.status = statuses.length > 1 ? { in: statuses } : params.status;
    } else {
      // 与 list() 同口径（2026-11-16 含定时待发布件）：默认「全部」排除纯草稿，公司分组计数与列表一致
      where.AND = [...(where.AND ?? []), {
        OR: [
          { status: { notIn: ['HIDDEN', 'OFFLINE', 'DRAFT'] } },
          { status: 'DRAFT', metadata: { path: ['scheduledPublishDate'], not: Prisma.DbNull } },
        ],
      }];
    }
    if (params.search) {
      // 2026-10-14：补 relatedProjectCode——项目编号可搜（:3002 顶栏/列表、:3004 公告中心、:3005 管理端共用本口径）
      where.OR = [
        { title: { contains: params.search, mode: 'insensitive' } },
        { content: { contains: params.search, mode: 'insensitive' } },
        { relatedProjectCode: { contains: params.search, mode: 'insensitive' } },
      ];
    }
    const groups = await this.prisma.announcement.groupBy({ by: ['companyName'], where, _count: { _all: true } });
    return groups
      .map(g => ({ name: g.companyName?.trim() || '未归属', count: g._count._all }))
      .sort((a, b) => (a.name === '未归属' ? 1 : b.name === '未归属' ? -1 : b.count - a.count || a.name.localeCompare(b.name, 'zh')));
  }

  /**
   * 流标/中标公告公示截止直供解析（2026-11-06 用户裁定）：起止选择器的止点 → Date。
   * 仅 FAILED_BID_NOTICE / WIN_BID_NOTICE 生效（其余类型维持自动顺延，防误传改变既有闸门）；
   * 止点须晚于发布时刻（定时发布按预定发布时刻判），否则 400——发布即过期的公告内容永不展示。
   */
  private resolveChosenPublicityEnd(type: string | undefined, publicityEnd: string | undefined, publishDate?: string): Date | null {
    if (!publicityEnd) return null;
    // 2026-11-13 扩变更公告（CHANGE_NOTICE）——三类公示止点同款直供公开端显示窗口
    if (type !== 'FAILED_BID_NOTICE' && type !== 'WIN_BID_NOTICE' && type !== 'CHANGE_NOTICE' && type !== 'ADDENDUM') return null;
    const end = new Date(publicityEnd);
    if (Number.isNaN(end.getTime())) {
      throw new BadRequestException({ error: '公示期结束时间格式无效', code: 'PUBLICITY_END_INVALID' });
    }
    const base = publishDate ? new Date(publishDate) : new Date();
    if (end.getTime() <= base.getTime()) {
      throw new BadRequestException({ error: '公示期结束时间须晚于发布时间', code: 'PUBLICITY_END_TOO_EARLY' });
    }
    return end;
  }

  /** 公示止点兜底（2026-11-24 用户裁定「所有公告公示起止一律按实际填写的时间段，
   *  不允许强加为 3 天」）：优先取公告编写/向导填写的公示期限（止）
   *  （metadata.announcementEnd，datetime-local 无时区串按东八区解析）。
   *  - BID_NOTICE（采购公告/公开招标）：未填写/无效/不晚于发布时刻 → **不设止点**
   *    （publicityEnd 保持 null，公开端永不下线，与政策/平台类同口径）——推翻
   *    2026-09-09「+3 天」兜底（SWHI-GK-2026112002 实录：填 20 天被覆盖成 +3 天）。
   *  - PRE_WIN_NOTICE / WIN_NOTICE：GB/T 43711 7.5.2 系统法定轨（预成交公示/成交公告，
   *    无用户填写面），未填写维持三个日历日——PRE_WIN 止点 null 会把 confirmWinnerNotice
   *    的「公示期未满」闸变永久死锁（null 即视为未满）。 */
  private resolvePublicityEnd(a: { type: string; publishDate?: Date | null; metadata?: unknown }): Date | null {
    const metaEnd = parseScheduledPublishDate((a.metadata as Record<string, unknown> | null)?.announcementEnd);
    if (metaEnd && (!a.publishDate || metaEnd.getTime() > new Date(a.publishDate).getTime())) return metaEnd;
    if (a.type === 'PRE_WIN_NOTICE' || a.type === 'WIN_NOTICE') {
      const end = new Date(a.publishDate || new Date());
      end.setDate(end.getDate() + 3);
      return end;
    }
    return null;
  }

  /** Public listing — only published items；公开端不含招标文件（首页不泄露）；RESTRICTED 可见范围不流转到首页 */
  async publicList(params: { type?: string; search?: string; page?: number; pageSize?: number }) {
    // 契约（2026-08-20 拍板，2026-10-20 修订）：:3002 全量展示所有公司公告（匿名公开端无从判
    // 归属，公司隔离不适用）；:3004 已改公司隔离（2026-10-20 用户裁定：归属公司∪平台级∪定向
    // 白名单命中）。A2（表 B.1）：查询层过滤公开级别（total 与 items 同口径）。v2（2026-09-26
    // 拍板）：已下线（公示期满 PUBLISHED/存量 ARCHIVED）仍列标题壳——剥正文/摘要+titleOnly，
    // 门户只渲染不可点标题；下架(OFFLINE)/隐藏(HIDDEN)完全不出。
    const res = await this.list({ ...params, status: 'PUBLISHED,ARCHIVED' }, {}, { publicVisibilityOnly: true });
    return { ...res, items: res.items
      .filter((a: any) => a.metadata?.visibility !== 'RESTRICTED')
      .map((a: any) => this.toPublicView(a)) };
  }

  /** 供应商视角列表（:3004 公告中心，2026-09-29 spec）——公开 ∪ 定向命中本供应商。
   *  与 publicList 同口径（PUBLISHED/ARCHIVED、公开级 dataClass、脱敏/标题壳、排序），
   *  但不剥离 RESTRICTED——定向公告对被选供应商可见；:3002 公开门户继续走 publicList 不受影响。
   *  公司隔离（2026-10-20 用户裁定，推翻 2026-08-20「全量展示所有公司公告」契约）：只出
   *  归属公司（APPROVED SupplierCompanyLink）∪ 平台级（companyId null）的公告；
   *  定向公告白名单命中豁免公司闸——显式点名 > 公司归属。
   *  归属判定：预取 RESTRICTED 小集合（通常个位数）在 JS 判 restrictedSupplierIds 是否含本 id，
   *  不属于本人的以 id notIn 排除——分页 total 与排序在主查询内保持真实。 */
  async supplierList(
    params: { type?: string; search?: string; page?: number; pageSize?: number },
    supplierId: string,
  ) {
    const [links, restricted] = await Promise.all([
      this.prisma.supplierCompanyLink.findMany({
        where: { supplierId, status: 'APPROVED' },
        select: { companyId: true },
      }),
      this.prisma.announcement.findMany({
        where: { status: { in: ['PUBLISHED', 'ARCHIVED'] }, metadata: { path: ['visibility'], equals: 'RESTRICTED' } },
        select: { id: true, metadata: true },
      }),
    ]);
    const companyIds = links.map(l => l.companyId);
    const mineIds = restricted
      .filter((r: any) => Array.isArray(r.metadata?.restrictedSupplierIds) && r.metadata.restrictedSupplierIds.includes(supplierId))
      .map((r: any) => r.id);
    const notMine = restricted.map((r: any) => r.id).filter(id => !mineIds.includes(id));
    const res = await this.list(
      { ...params, status: 'PUBLISHED,ARCHIVED' },
      {},
      {
        publicVisibilityOnly: true,
        ...(notMine.length ? { excludeIds: notMine } : {}),
        extraWhere: {
          OR: [
            { companyId: { in: companyIds } },
            { companyId: null }, // 平台级公告（无归属公司）对全体供应商可见
            ...(mineIds.length ? [{ id: { in: mineIds } }] : []), // 定向白名单命中豁免公司闸
          ],
        },
      },
    );
    return { ...res, items: res.items.map((a: any) => this.toPublicView(a, {
      visibility: (a.metadata as Record<string, any>)?.visibility === 'RESTRICTED' ? 'RESTRICTED' : 'PUBLIC',
    })) };
  }

  /** 已下线判定：公示期满（有 publicityEnd 才会到期；政策/平台等无公示期永不过期）或存量 ARCHIVED */
  private isOfflined(a: any): boolean {
    return this.offlinedReason(a) !== null;
  }

  /** 已下线归因（2026-10-20）：PUBLICITY_ENDED=公示期满（公告渠道内容展示窗口关闭）；
   *  OFFLINED=存量手动下线（ARCHIVED）。门户据此出差异化提示文案
   *  （「公示期已过，不再显示公示内容」vs「该公告已下线」）。 */
  private offlinedReason(a: any): 'PUBLICITY_ENDED' | 'OFFLINED' | 'RECYCLED' | null {
    if (a.status === 'ARCHIVED') return 'OFFLINED';
    // 回收站公告（2026-11-16 用户裁定）：单独归因——门户渲染「该公告已失效」红图标提示页
    if (a.status === 'HIDDEN') return 'RECYCLED';
    if (a.status === 'PUBLISHED' && a.publicityEnd && new Date(a.publicityEnd).getTime() < Date.now()) return 'PUBLICITY_ENDED';
    return null;
  }

  /** 公开端出口统一走白名单投影（审计第 5 处）：已下线出标题壳，否则出在投公告；visibility 只有供应商视角列表带 */
  private toPublicView(a: any, overrides: { visibility?: 'PUBLIC' | 'RESTRICTED' } = {}) {
    return this.isOfflined(a)
      ? titleOnlyShellForPublic(a, this.offlinedReason(a) ?? 'OFFLINED', overrides)
      : projectForPublic(a, { content: this.normalizePublicContent(a.content), ...overrides });
  }

  async get(id: string) {
    const announcement = await this.prisma.announcement.findUnique({
      where: { id },
      include: {
        attachments: { include: { fileAsset: { select: { id: true, originalName: true, size: true, mimeType: true } } } },
        bidDocument: { select: { id: true, title: true, accessScope: true, requirePayment: true, price: true, downloadCount: true, fileAsset: { select: { originalName: true, size: true } } } },
      },
    });
    if (!announcement) throw new BadRequestException({ error: '公告不存在', code: 'NOT_FOUND' });
    return announcement;
  }

  async getPublic(id: string, user?: { sub?: string; role?: string }) {
    const announcement = await this.get(id);
    // A2（表 B.1）：与列表同口径——应保密/未发布到公开级的公告详情不可按 id 直取。
    // 2026-10-21 前置加固：dataClass/RESTRICTED 闸门先于「已下线标题壳」返回——否则保密级/
    // 定向公告公示期满后，壳（含 metadata.restrictedSupplierIds）对任意直链者裸出（改壳前是 400 拒绝面）。
    if (announcement.dataClass && !(PUBLIC_VISIBLE_CLASSES as readonly string[]).includes(announcement.dataClass)) {
      throw new BadRequestException({ error: '公告不存在或不可公开', code: 'NOT_PUBLIC' });
    }
    // P1 收口（2026-09-28 审计）：RESTRICTED（部分供应商可见）详情校验 visibility——
    // 列表过滤了、任何未登录者拿 id 却不可直读。放行集=被选定供应商本人
    // （登录 token → Supplier.userId 反查 → restrictedSupplierIds 命中）。
    const meta = (announcement.metadata ?? {}) as Record<string, unknown>;
    if (meta.visibility === 'RESTRICTED') {
      let eligible = false;
      if (user?.sub) {
        const supplier = await this.prisma.supplier.findUnique({
          where: { userId: user.sub },
          select: { id: true },
        });
        eligible =
          !!supplier &&
          Array.isArray(meta.restrictedSupplierIds) &&
          (meta.restrictedSupplierIds as string[]).includes(supplier.id);
      }
      if (!eligible) {
        throw new BadRequestException({ error: '公告不存在或不可公开', code: 'NOT_PUBLIC' });
      }
    }
    if (announcement.status !== 'PUBLISHED') {
      // 2026-10-20 用户裁定：ARCHIVED（已下线）不再 400 拒绝——返回标题壳（offlinedReason），
      // 门户点进去渲染「该公告已下线」提示页；未发布（DRAFT 等）仍拒绝。
      // 2026-11-16 用户裁定：回收站（HIDDEN）同出标题壳（RECYCLED）——门户渲染
      // 「该公告已失效」红图标提示页（通知/历史里的旧链接点进去不再是「公告未发布」裸错误）
      if (announcement.status === 'ARCHIVED' || announcement.status === 'HIDDEN') {
        return this.toPublicView(announcement);
      }
      throw new BadRequestException({ error: '公告未发布', code: 'NOT_PUBLISHED' });
    }
    // 2026-10-20 用户裁定：公示期满的 PUBLISHED 同样返回标题壳（PUBLICITY_ENDED）——门户渲染
    // 「公示期已过」；不计浏览（走到这里都已过 dataClass/RESTRICTED 闸门，壳无正文/附件可泄）。
    // 公示期满仅作用于公告渠道——供应商「项目机会」详情须持续显示原文与采购文件
    // （resolveOwnAnnouncement 只硬过滤 status）。
    if (announcement.publicityEnd && new Date(announcement.publicityEnd).getTime() < Date.now()) {
      return this.toPublicView(announcement);
    }
    await this.prisma.announcement.update({
      where: { id },
      data: { viewCount: { increment: 1 } },
    });
    // 公开端只出白名单字段（审计第 5 处）：招标文件与整行的其余列都不外发
    return this.toPublicView(announcement);
  }

  /**
   * 公开端正文归一：
   * - 剥离未替换的 {{占位符}}（生成链路漏替换时不再裸露给公众，置灰说明代替）；
   * - 纯文本正文（无任何 HTML 标签、无换行结构）按中文章节序号智能分段为 <p>——
   *   docx→mammoth 提取的公告全文若被上游压成单行，公开详情页不再是"缩成一团"。
   */
  private normalizePublicContent(raw: string | null | undefined): string {
    if (!raw) return raw ?? '';
    let text = raw;
    // 1. 清理未替换占位符：{{最高限价}} / {{报价11}} 等 → 移除，避免破句
    text = text.replace(/\{\{[^}]{1,30}\}\}/g, '');
    text = text.replace(/（¥\s*）（）/g, '');
    // 2. 已含有效 HTML 结构（≥2 个块级标签，或含 br/table 等结构标签）→ 只做占位清理。
    // 单个 <p> 整段包裹视同纯文本（mammoth 单段/历史单 <p> 全文的压缩态）
    const blockTags = text.match(/<(p|div|br|h[1-6]|table|ul|ol)[\s>]/gi) ?? [];
    if (blockTags.length >= 2) return text;
    text = text.replace(/^<p[^>]*>/i, '').replace(/<\/p>$/i, '').trim();
    // 3. 纯文本：先合并 PDF 软换行（句中断 \n——切段会放大成每行一段，门户词中断行，
    //    2026-10-22 实录回归；守卫：句读/列表/标题/落款/收尾行），再按章节序号与长句边界分段
    text = joinSoftWrappedPlainText(text);
    const sections = text
      .replace(/([一二三四五六七八九十]、)/g, '\n$1')
      .replace(/(第[一二三四五六七八九十]+名)/g, '\n$1')
      .replace(/(四川水发[^，。\n]{0,20}(有限公司|采购中心))/g, '\n$1')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    const esc = (x: string) => x.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c] as string));
    return sections.map((l) => `<p>${esc(l)}</p>`).join('');
  }

  /** 判定关联项目是否已终止（2026-11-16 用户裁定）：
   *  relatedProjectCode 直配 PMI.projectCode，或经 BidProject.projectCode→projectManagementItemId 桥接。
   *  仅认 PMI.status=TERMINATED（开标前流标 ABORTED 不在此闸——那是流标语义、另有处置）。 */
  private async isLinkedProjectTerminated(relatedProjectCode?: string | null): Promise<boolean> {
    const code = relatedProjectCode?.trim();
    if (!code) return false;
    const pmDirect = await this.prisma.projectManagementItem.findUnique({
      where: { projectCode: code },
      select: { status: true },
    });
    if (pmDirect?.status === 'TERMINATED') return true;
    const bp = await this.prisma.bidProject.findUnique({
      where: { projectCode: code },
      select: { projectManagementItemId: true },
    });
    if (bp?.projectManagementItemId) {
      const pm = await this.prisma.projectManagementItem.findUnique({
        where: { id: bp.projectManagementItemId },
        select: { status: true },
      });
      if (pm?.status === 'TERMINATED') return true;
    }
    return false;
  }

  /** 终止发布闸内部回收（与 applyRecycle(HIDDEN) 同构）：HIDDEN + metadata.recycle 快照 + HIDE 历史。
   *  操作人留痕=「系统（项目终止联动）」——该路径无用户操作上下文（定时发布/批量发布同汇于此）。 */
  private async recycleForTerminatedProject(ann: {
    id: string; title: string; type: string; status: string; metadata: unknown; companyId: string | null;
  }) {
    const meta = { ...((ann.metadata as Record<string, any> | null) ?? {}) };
    meta.recycle = { from: ann.status ?? 'DRAFT', action: 'HIDDEN', at: new Date().toISOString(), by: '系统（项目终止联动）' };
    await this.prisma.announcement.update({
      where: { id: ann.id },
      data: { status: 'HIDDEN', metadata: meta as any },
    });
    await this.prisma.announcementHistory.create({
      data: {
        announcementId: ann.id, action: 'HIDE', title: ann.title, type: ann.type,
        status: 'HIDDEN', changedFields: ['status'], operatorName: '系统（项目终止联动）',
        companyId: ann.companyId,
      },
    }).catch(e => this.logger.warn(`终止发布闸回收留痕失败（不阻塞）: ${(e as Error).message}`));
  }

  async update(id: string, dto: UpdateAnnouncementDto, scope?: CompanyScope, actorId?: string) {
    const announcement = await this.prisma.announcement.findUnique({ where: { id } });
    if (!announcement) throw new BadRequestException({ error: '公告不存在', code: 'NOT_FOUND' });

    // 已发布不可静默转回草稿（2026-09-29 二审 P2）：发布瞬间的联动（供应商通知、
    // BidProject 关联、公示期起算）都已生效，回退草稿会让公开内容凭空消失且无留痕。
    // 撤回请走下架（offline，进回收站、有审计）。
    if (announcement.status === 'PUBLISHED' && dto.status === 'DRAFT') {
      throw new BadRequestException({ error: '公告已发布，不能转回草稿；如需撤回请使用下架', code: 'PUBLISHED_NO_DEMOTE' });
    }


    const title = dto.title ?? announcement.title;
    const type = dto.type ?? announcement.type;
    const content = dto.content ?? announcement.content;
    // 摘要异步化（2026-11-13，同 create）：直供立即落库；标题/正文/类型变更需重生成时
    // 保留旧摘要先返回、后台补写覆盖——不再同步 await LLM（曾穿 15s 代理窗致 504）
    const suppliedAi = this.sanitizeClientAiSummary(dto.aiSummary);
    const shouldRegenerateSummary = suppliedAi === undefined && (
      dto.title !== undefined || dto.content !== undefined || dto.type !== undefined
    );
    const aiSummary = suppliedAi;

    const targetStatus = dto.status ?? announcement.status;
    // 系统所有的键沿用（2026-11-24 审查与浏览器验收）：编辑页按表单重建 metadata，下面两个键不在表单里，
    // 载荷没带就沿用库中的值——
    // · changeRound：变更/补遗的互斥键带轮次，丢了存一次稿键就变，向导再发同一轮补遗时查不到待发；
    // · scheduledPublishError：定时任务的失败留痕，丢了下一分钟会被重新写入并再通知经办人一次。
    const storedMeta = (announcement.metadata ?? {}) as Record<string, any>;
    const carried: Record<string, any> = {};
    if (dto.metadata !== undefined) {
      if (dto.metadata.changeRound === undefined && storedMeta.changeRound !== undefined) carried.changeRound = storedMeta.changeRound;
      const pendingAfterSave = targetStatus !== 'PUBLISHED' && isPendingScheduledDraft({ status: targetStatus, metadata: dto.metadata });
      if (dto.metadata.scheduledPublishError === undefined && storedMeta.scheduledPublishError !== undefined) {
        // 冲突留痕随定时存在：本次保存取消了定时的，冲突已不存在，不再沿用
        if (pendingAfterSave || storedMeta.scheduledPublishError.code !== SCHEDULED_DUPLICATE_PENDING_CODE) {
          carried.scheduledPublishError = storedMeta.scheduledPublishError;
        }
      }
    }
    const nextMetadata = dto.metadata === undefined ? undefined : Object.keys(carried).length > 0 ? { ...dto.metadata, ...carried } : dto.metadata;
    const isPublishTransition =
      announcement.status !== 'PUBLISHED' &&
      targetStatus === 'PUBLISHED';
    // 回收站中的公告不得被发布（2026-11-24 审查）：定时任务按整分钟开头的快照逐条发布，循环到某条时
    // 它可能刚被经办人隐藏或被「替换」移入回收站——此前的状态闸只拦「已发布→草稿」，已隐藏的草稿照样
    // 能被转发布（生产事故同形：隐藏掉的草稿又被发出去）。回收站里的公告要发须先恢复。
    if (isPublishTransition && (announcement.status === 'HIDDEN' || announcement.status === 'OFFLINE')) {
      throw new ConflictException({ error: '公告已在回收站中，不能发布；如需发布请先从回收站恢复', code: 'ANNOUNCEMENT_IN_RECYCLE' });
    }
    // 项目归属校验（2026-11-24 用户裁定，同 create 路径）：本次会发布、或显式带了项目编号（编辑页
    // 保存恒带）时，按**操作人**（而非草稿作者）校验能否给这个项目发公告——置于终止闸等有副作用的
    // 闸之前。批量发布只带 status，取库中的项目编号。
    if (isPublishTransition || dto.relatedProjectCode !== undefined) {
      await this.assertMayPublishForProject(
        dto.relatedProjectCode ?? announcement.relatedProjectCode,
        actorId,
        scope,
      );
    }
    // 终止项目发布闸（2026-11-16 用户裁定）：终止后未发布的关联公告不得发布——
    // 直接移入回收站（HIDDEN+recycle 快照+HIDE 历史）并以 409 拒绝发布请求。
    // 置于补遗/公示期等发布闸之前：项目终止是最根本的不可发布事由。
    if (isPublishTransition) {
      const effectiveCode = dto.relatedProjectCode
        ?? announcement.relatedProjectCode
        ?? ((announcement.metadata as Record<string, any> | null)?.projectCode);
      if (await this.isLinkedProjectTerminated(effectiveCode)) {
        await this.recycleForTerminatedProject(announcement);
        throw new ConflictException({
          error: '关联采购项目已终止，公告未发布、已移入回收站（可在采购管理工作台回收站中查看或恢复）',
          code: 'TERMINATED_PROJECT',
        });
      }
    }
    // 补遗闸（2026-11-06 用户裁定）：项目已进入开标确认及以后步骤不可发布补遗（update 路径：
    // 编辑转发布/定时到点发布/批量发布均汇于此）
    if (isPublishTransition && (dto.type ?? announcement.type) === 'ADDENDUM') {
      const effectiveMeta = (dto.metadata ?? announcement.metadata) as Record<string, any> | null;
      await this.assertAddendumProjectNotOpened(
        dto.relatedProjectCode ?? announcement.relatedProjectCode ?? effectiveMeta?.projectCode,
      );
    }
    // 公示期起止必填（2026-11-13 用户裁定，中标/流标/变更三类——update 路径纵深：
    // 编辑转发布/定时到点/批量发布均汇于此；起取 dto/库中 metadata，止取 dto 直供或库中 publicityEnd）
    if (isPublishTransition && AnnouncementService.PUBLICITY_REQUIRED_TYPES.has(dto.type ?? announcement.type)) {
      const effectiveMeta = ((dto.metadata ?? announcement.metadata) ?? {}) as Record<string, any>;
      const hasEnd = Boolean(dto.publicityEnd ?? announcement.publicityEnd);
      if (!hasEnd || !String(effectiveMeta.announcementStart ?? '').trim()) {
        throw new BadRequestException({
          error: '请填写公示期起止时间（起可用「发布时」、止可按天数推算——均为具体时间点）',
          code: 'PUBLICITY_PERIOD_REQUIRED',
        });
      }
    }
    const isBidNoticePublish =
      isPublishTransition &&
      (dto.type ?? announcement.type) === 'BID_NOTICE';
    // 流标公告（FAILED_BID_NOTICE）转发布 → 走 syncBidProject 内流标联动分支
    //（2026-10-30 死代码修复：此前仅 BID_NOTICE 触发联动，流标公告发布永不置 ABORTED）
    const isFailedBidPublish =
      isPublishTransition &&
      (dto.type ?? announcement.type) === 'FAILED_BID_NOTICE';
    // 互斥闸只管两种保存（2026-11-24 审查）：本次**新进入**待发（原本不是待发草稿），或互斥关系变了
    // （改挂到别的项目/类型/轮次）。已是待发的草稿改标题、改正文、取消定时、调整定时时间都不新增
    // 待发条数，不拦——编辑页载荷恒带 metadata 与原定时键，按「保存后恰好是待发」去拦会让库里存量
    // 两条待发时两条都改不了也取消不了定时，经办人只剩「隐藏」一条路。
    const effectiveType = dto.type ?? announcement.type;
    const effectiveCode = dto.relatedProjectCode ?? announcement.relatedProjectCode;
    const effectiveMeta = (nextMetadata ?? announcement.metadata) as Record<string, any> | null;
    const keyBefore = scheduledDuplicateKey({ type: announcement.type, relatedProjectCode: announcement.relatedProjectCode, metadata: announcement.metadata });
    const keyAfter = scheduledDuplicateKey({ type: effectiveType, relatedProjectCode: effectiveCode, metadata: effectiveMeta });
    const wasPending = isPendingScheduledDraft({ status: announcement.status, metadata: announcement.metadata });
    const afterPending = targetStatus !== 'PUBLISHED' && isPendingScheduledDraft({ status: targetStatus, metadata: effectiveMeta });
    const entersPending = !isPublishTransition && afterPending && (!wasPending || keyBefore !== keyAfter);
    // 引用的采购文件被改写（已是待发的草稿也会改引用）→ 同样当场预检盖章版
    const tenderRefChanged = !!dto.metadata && dto.metadata.selectedTenderObjectKey !== (announcement.metadata as Record<string, any> | null)?.selectedTenderObjectKey;

    // W2（B-004/B-009）：发布转换预检（依法必招强制；update 路径用库中字段+dto 覆盖取数）
    if (isBidNoticePublish) {
      await this.assertBidNoticeTimingGuard({
        metadata: dto.metadata ?? announcement.metadata,
        relatedProjectCode: dto.relatedProjectCode ?? announcement.relatedProjectCode,
        publishDate: dto.publishDate ?? announcement.publishDate ?? new Date(),
      });
    }

    // 对接专项 Phase 1（T4）：发布赋码强制闸（update 路径——状态转入 PUBLISHED 时）
    if (isPublishTransition) {
      await this.assertGbCodeIfLinked(dto.relatedProjectCode ?? announcement.relatedProjectCode);
    }

    // 正式盖章版引用校验（2026-09-27）：BID_NOTICE 转入发布且引用采购文件 → 必须与 03 指针
    // 一致；置于写库之前（定时发布/草稿转发布同样受闸，取数与 W2 同口径 dto ?? 库中值）
    if (isBidNoticePublish) {
      await this.assertOfficialTenderReference(
        ((dto.metadata ?? announcement.metadata) as Record<string, any>) ?? {},
        dto.relatedProjectCode ?? announcement.relatedProjectCode,
      );
    } else if ((entersPending || (afterPending && tenderRefChanged)) && effectiveType === 'BID_NOTICE') {
      // 定时存稿同检（2026-11-24 用户裁定）：新设定时、或改写了引用文件时，引用与 03 正式盖章版不一致
      // 当场报错，不留到到点才失败（已是待发的存量草稿做无关保存不预检——见上）
      await this.assertOfficialTenderReference(effectiveMeta ?? {}, effectiveCode, 'scheduled');
    }

    // 待发定时草稿互斥（2026-11-24 用户裁定）：发布转换，或本次保存新进入/改变了待发关系时，同项目
    // 同类型不得另有待发定时草稿。update 路径没有经办人确认替换的入口（发布向导走 create）——一律
    // 409，提示经办人先处理那条公告。定时任务到点发布同走此闸：同键多条时一条都不发。
    if (isPublishTransition) {
      await this.resolvePendingScheduledDuplicates(
        { type: effectiveType, relatedProjectCode: effectiveCode, metadata: effectiveMeta },
        { excludeId: id, scope },
      );
    }
    // 新进入待发（普通草稿存成定时草稿 / 改挂项目后存成定时）：归属校验在前；互斥闸与写入同事务、
    // 先锁项目行（见下方写入处）——与 create 路径同一临界区，否则「新建」与「存成定时」同时到达仍会
    // 各自查到「没有待发」而建出两条
    if (entersPending) {
      await this.assertMayPublishForProject(effectiveCode, actorId, scope);
    }
    // 保存后的互斥键：没有项目编号的公告（政策/平台通知等）不存在「同项目并发建行」，无需加锁
    const mutexAfterSave = scheduledDuplicateKey({ type: effectiveType, relatedProjectCode: effectiveCode, metadata: effectiveMeta });

    let result;
    try {
      // 公示截止直供（2026-11-06，同 create）：流标/中标公告编辑/草稿转发布时更新所选止点
      const chosenPublicityEnd = this.resolveChosenPublicityEnd(
        dto.type ?? announcement.type,
        dto.publicityEnd,
        dto.publishDate ?? (announcement.publishDate?.toISOString() || undefined),
      );
      const updateArgs: Prisma.AnnouncementUpdateArgs = {
        where: {
          id,
          ...(isPublishTransition ? { status: { not: 'PUBLISHED' } } : {}),
        },
        data: {
          ...(dto.title !== undefined && { title: dto.title }),
          ...(dto.content !== undefined && { content: dto.content }),
          ...(dto.type !== undefined && { type: dto.type as any }),
          ...(dto.summary !== undefined && { summary: dto.summary }),
          ...(aiSummary !== undefined && { aiSummary }),
          ...(dto.status !== undefined && { status: dto.status as any }),
          ...(dto.publishDate !== undefined && { publishDate: new Date(dto.publishDate) }),
          ...(chosenPublicityEnd && { publicityEnd: chosenPublicityEnd }),
          ...(dto.isTop !== undefined && { isTop: dto.isTop }),
          ...(dto.relatedProjectCode !== undefined && { relatedProjectCode: dto.relatedProjectCode }),
          ...(nextMetadata !== undefined && { metadata: normalizeScheduledPublishMetadata(nextMetadata) as any }),
        },
      };
      result = entersPending && mutexAfterSave
        ? await this.runInProjectRowLock(effectiveCode!.trim(), async (tx) => {
          await this.resolvePendingScheduledDuplicates(
            { type: effectiveType, relatedProjectCode: effectiveCode, metadata: effectiveMeta },
            { excludeId: id, scope, db: tx },
          );
          return tx.announcement.update(updateArgs);
        })
        : await this.prisma.announcement.update(updateArgs);
    } catch (e: any) {
      if (
        isPublishTransition &&
        e?.code === 'P2025' // Prisma "record not found" — status already changed by concurrent request
      ) {
        // Re-fetch and return the already-published version (another request won the race)
        result = await this.prisma.announcement.findUnique({ where: { id } });
        this.logger.warn(
          `公告发布竞争：公告已由其他请求发布，跳过联动 (announcementId=${id})`,
        );
        // 竞态早退（2026-10-29 审计 B）：此前 fall-through 会把发布联动再执行一遍——
        // 供应商通知双发、补遗计数（addendumNo）双加。赢家已执行全部联动，输家直接
        // 返回已发布版本，不再触碰任何发布副作用。
        if (!result) throw new BadRequestException({ error: '公告不存在或已删除', code: 'NOT_FOUND' });
        return Object.assign(result, { checklistWarnings: [] });
      } else {
        throw e;
      }
    }

    if (!result) {
      throw new BadRequestException({ error: '公告不存在或已删除', code: 'NOT_FOUND' });
    }

    // A1→C1（GB/T 43711 7.5.2）：预成交公示发布时自动设置公示期（三个日历日，系统法定轨
    // 无填写面；confirmWinnerNotice 对 null 恒判「未满」，止点不可缺）。
    // 公示止点一律按实际填写（2026-11-24 用户裁定，见 resolvePublicityEnd）：BID_NOTICE
    // 取公示期限（止）metadata.announcementEnd（定时发布链路 scheduler 只传
    // status/publishDate，草稿 metadata 原样保留），未填写不强加 +3 天；
    // 流标/中标/变更公告 2026-11-13 用户裁定必填闸（转发布前已 400
    // PUBLICITY_PERIOD_REQUIRED 拦截，直供止点随草稿落库）。
    if (
      (result.type === 'PRE_WIN_NOTICE' || result.type === 'WIN_NOTICE' || result.type === 'BID_NOTICE')
      && targetStatus === 'PUBLISHED' && !result.publicityEnd
    ) {
      const end = this.resolvePublicityEnd(result);
      if (end) {
        await this.prisma.announcement.update({ where: { id: result.id }, data: { publicityEnd: end } });
        result.publicityEnd = end;
      }
    }

    // 中标公告发布即链接/确认中标候选人（2026-10-19，与 create 路径同款）
    if (result.type === 'WIN_BID_NOTICE' && isPublishTransition) {
      await this.linkWinBidCandidates(result.id, result.relatedProjectCode);
    }

    // 联动：BID_NOTICE 首次发布 → 创建 BidProject；FAILED_BID_NOTICE 首次发布 → 联动流标
    //（syncBidProject 内对 failed_bid 早分支：只置 ABORTED，不 syncFromAnnouncement/不直建）
    if (isBidNoticePublish || isFailedBidPublish) {
      // P1b（与 create 路径一致）：「引用采购文件」发布时自动生成加密 BidDocument。
      // 定时发布（草稿→发布）走本 update 路径，此前缺失导致招标文件断链。attachFromObject 幂等（已存在则跳过）。
      const meta = (result.metadata as Record<string, any>) || {};
      const sourceKey: string | undefined = meta.selectedTenderObjectKey;
      if (isBidNoticePublish && sourceKey && this.bidDocumentService) {
        try {
          await this.bidDocumentService.attachFromObject(id, {
            objectKey: sourceKey,
            fileName: meta.selectedTenderFileName,
            mimeType: meta.selectedTenderMimeType,
            title: meta.selectedTenderFileName,
            uploaderId: result.authorId ?? null,
          });
        } catch (e) {
          this.logger.warn(
            `公告 ${id} 引用采购文件生成招标文件失败 (update): ${(e as Error).message}`,
          );
        }
      }
      try {
        await this.syncBidProject(id, { id: result.id, title: result.title, publishDate: result.publishDate, metadata: result.metadata, relatedProjectCode: result.relatedProjectCode, authorId: result.authorId, companyId: result.companyId, companyName: result.companyName, type: result.type });
      } catch (e) {
        // backlog §2.1：与 create 路径同款——发布成功但响应带 projectSyncWarning
        this.logger.error(`公告发布联动创建项目失败 (announcementId=${id}): ${(e as Error).message}`);
        (result as any).projectSyncWarning = this.buildProjectSyncWarning(e, isFailedBidPublish);
      }
    }
    // 变更采购文件（2026-11-20）：定时/编辑发布同联动（create 路径同款，best-effort）
    if (isPublishTransition && result.type === 'CHANGE_NOTICE') {
      const meta = (result.metadata as Record<string, any>) || {};
      try {
        await this.syncChangeDocument(result.id, meta, result.authorId);
      } catch (e) {
        this.logger.warn(`变更公告 ${result.id} 采购文件换源联动失败 (update): ${(e as Error).message}`);
      }
    }
    // 发布即通知（所有类型）：按可见范围向供应商发站内信
    if (isPublishTransition) {
      const meta = (result.metadata as Record<string, any>) || {};
      void this.notifySuppliersOnPublish(result.id, result.title, { ...meta, __type: result.type }).catch(e =>
        this.logger.warn(`公告发布通知发送失败 (update): ${(e as Error).message}`),
      );
      // 阳光采购平台推送（2026-10-29 流程侧接线，与 create 即时发布同口径）：定时发布/编辑转发布/
      // 批量发布均汇于本 update 路径——此前只挂在 create（:209），定时发布的 sunshinePublish 快照
      // 无人消费、推送静默丢失。onPublish 内部全捕获，无快照即跳过（P2025 竞态分支已早退，赢家独推）。
      void this.sunshinePush?.onPublish({ id: result.id, content: result.content, metadata: result.metadata });
    }
    // C5（7.2.6）：update 路径发布补遗公告同样联动（含开标时间联动，2026-11-06）
    if (result.type === 'ADDENDUM' && isPublishTransition) {
      try {
        const sync = await this.syncAddendum(result.id);
        if (sync.openTimeSyncWarning) Object.assign(result, { openTimeSyncWarning: sync.openTimeSyncWarning });
      } catch (e) { this.logger.warn(`补遗联动失败 (update): ${(e as Error).message}`); }
    }
    // A3：update 路径发布采购公告同样做要素检查（用合并后的生效值）
    const checklistWarnings: ChecklistWarning[] = isBidNoticePublish
      ? checkBidNoticeElements({
          title,
          content,
          metadata: (dto.metadata ?? announcement.metadata) as Record<string, any> | null,
          relatedProjectCode: dto.relatedProjectCode ?? announcement.relatedProjectCode,
        })
      : [];

    // 摘要后台补写（标题/正文/类型变更且无直供时）——不阻塞响应，见 update 头注释；
    // 置于 isBidNoticePublish 提前 return 之前（草稿转发布/定时发布走该分支）
    if (shouldRegenerateSummary) {
      void this.backfillAiSummary(id, title, type, content);
    }

    if (isBidNoticePublish) {
      const detail = await this.get(id);
      return Object.assign(detail, { checklistWarnings });
    }

    return Object.assign(result, { checklistWarnings });
  }

  /**
   * A3（GB/T 43711 7.2.2.5）：采购公告要素预检（dry-run）。
   * 前端在提交发布前调用，弹窗展示缺失要素，确认后照常提交。
   * 类型闸（2026-10-30）：与发布路径同口径——要素清单是**采购公告**（BID_NOTICE）的法定
   * 要素，流标/中标公告不检（实录：流标公告发布被误报「直接采购理由缺失」，要素语义错配）。
   */
  previewBidNoticeChecklist(dto: Pick<CreateAnnouncementDto, 'type' | 'title' | 'content' | 'metadata' | 'relatedProjectCode'>) {
    if (dto.type && dto.type !== 'BID_NOTICE') return { warnings: [] };
    return { warnings: checkBidNoticeElements(dto) };
  }

  /**
   * C5（GB/T 43711 7.2.6）：补遗公告发布联动——
   * ① 项目采购文件 addendumNo +1（供应商侧显示"补遗 N 次"，提示重新下载）；
   * ② 已下载/受邀供应商批量站内信（澄清修改应告知潜在供应商）；
   * ③ 开标时间联动（改变时项目开标/截标与原采购公告展示值全改）；时限充分性提示
   *    已前移到 :3005 开标时间字段处行内显示（2026-11-06 用户裁定，删发布 toast）。
   */
  /** 补遗项目闸（2026-11-06 用户裁定）：项目当前阶段已进入开标确认及以后
   *  （OPENING/EVALUATING/ARCHIVED/ABORTED）→ 400 拒绝发布补遗。无项目编号或项目
   *  不存在（未发公告/未建 BidProject）不拦——补遗关联以 PMI 为准，发布联动自会兜底。 */
  /** 轮次收口解析（P1-2，2026-11-19 三门户审查）：relatedProjectCode 多为 PMI 基础码——
   *  首轮 BidProject 持基础码、-R2 起为后缀码（resolveHostedProjectCode），裸 findUnique
   *  必命中首轮（reproc 后恒 ABORTED）。与 syncBidProject 轮次收口同口径：先 PMI→currentRound
   *  定位当前轮项目；PMI 未命中（公告直建回写 BidProject 编码）才回退编码直查。
   *  消费点：补遗闸/W2 时限预检/删除闸/赋码闸/syncAddendum/getParticipants——新增消费点一律走此。 */
  private async resolveLinkedBidProject(relatedProjectCode: string | null | undefined, select: Record<string, true>): Promise<any | null> {
    if (!relatedProjectCode) return null;
    const pmi = await this.prisma.projectManagementItem.findUnique({
      where: { projectCode: relatedProjectCode },
      select: { id: true, currentRound: true },
    });
    if (pmi) {
      return this.prisma.bidProject.findFirst({
        where: { projectManagementItemId: pmi.id, round: pmi.currentRound ?? 1 },
        orderBy: { createdAt: 'desc' },
        select,
      });
    }
    return this.prisma.bidProject.findUnique({ where: { projectCode: relatedProjectCode }, select });
  }

  private async assertAddendumProjectNotOpened(projectCode?: string | null): Promise<void> {
    if (!projectCode) return;
    const bp = await this.resolveLinkedBidProject(projectCode, { stage: true });
    if (bp && ['OPENING', 'EVALUATING', 'ARCHIVED', 'ABORTED'].includes(bp.stage)) {
      throw new BadRequestException({
        error: '该项目已进入开标确认及以后步骤，不可发布补遗公告',
        code: 'ADDENDUM_BID_STARTED',
      });
    }
  }

  private async syncAddendum(announcementId: string, actorId?: string): Promise<{ openTimeAdjusted?: boolean; openTimeSyncWarning?: string }> {
    const ann = await this.prisma.announcement.findUnique({
      where: { id: announcementId },
      select: { id: true, title: true, relatedProjectCode: true, metadata: true },
    });
    if (!ann) return {};
    const meta = (ann.metadata as Record<string, any>) ?? {};
    const code = ann.relatedProjectCode || meta.projectCode;
    if (!code) return {};

    const project = await this.resolveLinkedBidProject(code, { id: true, deadline: true, openTime: true, stage: true, name: true, projectCode: true, projectManagementItemId: true, procurementMethod: true });
    if (!project) return {};

    // ③ 开标时间联动（2026-11-06 用户裁定）：补遗选择「改变开标时间」→ 项目开标/截标
    // 与原采购公告展示值全部改为该时间（截标按 10 分钟铁律随动）。仅投递前可调——
    // 开标/评标已开始后不再扰动（响应带警示，发布不回滚）。联动结果记录后**不提前返回**：
    // ①补遗计数与 ②供应商通知照常执行（警示/失败也不跳过）。
    let openTimeAdjusted: boolean | undefined;
    let openTimeSyncWarning: string | undefined;
    if (meta.openTimeChanged === '1') {
      const t = new Date(meta.newOpenTime || '');
      if (!meta.newOpenTime || Number.isNaN(t.getTime())) {
        this.logger.warn(`补遗开标时间联动跳过（时间非法）: ${ann.title}`);
        openTimeSyncWarning = '补遗声明改变开标时间但时间非法，项目开标时间未调整，请检查补遗公告';
      } else if (!['DOWNLOAD', 'SUBMIT'].includes(project.stage)) {
        this.logger.warn(`补遗开标时间联动跳过（阶段 ${project.stage}）: ${ann.title}`);
        openTimeSyncWarning = `项目已进入 ${project.stage === 'OPENING' ? '开标' : project.stage === 'EVALUATING' ? '评标' : '终局'}阶段，开标时间未随补遗调整，请人工核处`;
      } else {
      const newDeadline = deriveDeadlineFromOpenTime(t);
      await this.prisma.bidProject.update({
        where: { id: project.id },
        data: { openTime: t, deadline: newDeadline },
      });
      // 原采购公告展示值同步（开标时间 + 随动的报名/投标截止，read-modify-write 保他键）
      const bidNotice = await this.prisma.announcement.findFirst({
        where: { relatedProjectCode: code, type: 'BID_NOTICE', status: 'PUBLISHED' },
        select: { id: true, metadata: true },
        orderBy: { publishDate: 'desc' },
      });
      if (bidNotice) {
        const bm = { ...((bidNotice.metadata as Record<string, any>) ?? {}) };
        bm.openTime = meta.newOpenTime;
        bm.deadline = newDeadline.toISOString();
        await this.prisma.announcement.update({ where: { id: bidNotice.id }, data: { metadata: bm } });
      }
      // PMI 基本信息快照同步（2026-11-06 实录：项目详情「开标时间」与时间轴兜底源此前
      // 滞留旧值）——bidOpeningTime 中文格式与详情面板保存口径一致（format-acquire-time 同款）
      const zhPad = (n: number) => String(n).padStart(2, '0');
      const zhTime = `${t.getFullYear()}年${t.getMonth() + 1}月${t.getDate()}日${t.getHours()}:${zhPad(t.getMinutes())}`;
      await this.prisma.projectManagementItem.update({
        where: project.projectManagementItemId
          ? { id: project.projectManagementItemId }
          : { projectCode: code },
        data: { bidOpeningTime: zhTime },
      }).catch(e => this.logger.warn(`补遗开标联动 PMI 快照同步失败 (${code}): ${(e as Error).message}`));
      await this.prisma.auditLog.create({
        data: {
          userId: actorId ?? 'system',
          action: 'ADDENDUM_OPEN_TIME_SYNC',
          resourceType: 'BidProject',
          resourceId: project.id,
          details: { announcementId: ann.id, openTime: t.toISOString(), deadline: newDeadline.toISOString() },
        },
      }).catch(e => this.logger.warn(`补遗开标联动审计留痕失败: ${(e as Error).message}`));
      this.logger.log(`补遗开标时间联动完成: ${project.projectCode} → ${t.toISOString()}`);
      openTimeAdjusted = true;
      }
    }

    // ① 采购文件补遗计数（OPEN 文档可能无 bidProjectId，用 announcement 链路兜底找）
    const bidDoc = (await this.prisma.bidDocument.findFirst({ where: { bidProjectId: project.id } }))
      ?? (await this.prisma.bidDocument.findFirst({
        where: { announcement: { relatedProjectCode: code, type: 'BID_NOTICE' } },
      }));
    if (bidDoc) {
      await this.prisma.bidDocument.update({
        where: { id: bidDoc.id },
        data: { addendumNo: { increment: 1 } },
      }).catch(e => this.logger.warn(`补遗计数更新失败 bidDoc=${bidDoc.id}: ${(e as Error).message}`));
    }

    // ② 通知已下载过文件或受邀的供应商（去重）。受众=获取文件∪名册∪RESTRICTED白名单
    //    （招标投标法 23 条：澄清/修改须告知所有获取了文件的潜在投标人，故仅下载未投递者也通知）；
    //    【与您相关】标记另设参与闸（2026-11-10 用户裁定）：仅名册内（受邀/已投递=真参与）才标。
    const [accesses, invited] = await Promise.all([
      bidDoc
        ? this.prisma.bidDocumentAccess.findMany({ where: { documentId: bidDoc.id }, select: { supplierId: true } })
        : Promise.resolve([] as { supplierId: string }[]),
      this.prisma.bidSupplier.findMany({ where: { projectId: project.id }, select: { supplierId: true } }),
    ]);
    const participantIds = new Set(invited.map(b => b.supplierId).filter((id): id is string => !!id));
    // RESTRICTED 定向白名单并入受众（2026-11-10 稳健轮）：单轨化撤了通用轨的 RESTRICTED 分支，
    // 白名单内、非获取非名册的供应商不能因此丢通知（同老通用轨口径：仅 APPROVED）；非名册 → 不带标记。
    const restrictedIds = meta.visibility === 'RESTRICTED' && Array.isArray(meta.restrictedSupplierIds)
      ? (meta.restrictedSupplierIds as string[]).filter((id): id is string => typeof id === 'string')
      : [];
    const whitelisted = restrictedIds.length > 0
      ? await this.prisma.supplier.findMany({ where: { id: { in: restrictedIds }, status: 'APPROVED' }, select: { id: true } })
      : [];
    const supplierIds = [...new Set(
      [...accesses.map(a => a.supplierId), ...participantIds, ...whitelisted.map(w => w.id)].filter((id): id is string => !!id),
    )];
    if (supplierIds.length === 0) return {};
    const suppliers = await this.prisma.supplier.findMany({
      where: { id: { in: supplierIds } },
      select: { id: true, userId: true },
    });
    // 空串也算没填：回落公告上的采购方式（`??` 会把 '' 当成有值，取词就成了「采购文件」）
    const method = project.procurementMethod || (meta.method as string | undefined);
    const tenderDocLabel = tenderDocumentLabel(method);
    const bidDocLabel = bidDocumentLabel(method);
    let sent = 0;
    for (const s of suppliers) {
      if (!s.userId) continue;
      const isParticipant = participantIds.has(s.id);
      const title = `${isParticipant ? '【与您相关】' : ''}补遗公告：${ann.title}`;
      const content = isParticipant
        ? `您参与的采购项目发布补遗公告，请及时查看并按新要求准备${bidDocLabel}。`
        : `您获取过${tenderDocLabel}的项目发布补遗公告，请及时查看并按最新要求编制${bidDocLabel}。`;
      try {
        await (this.notifications ? this.notifications.create({
            userId: s.userId,
            type: 'ANNOUNCEMENT_PUBLISHED',
            title,
            content,
            link: `/announcements/${ann.id}`,
          }) : this.prisma.notification.create({ data: {
            userId: s.userId,
            type: 'ANNOUNCEMENT_PUBLISHED',
            title,
            content,
            link: `/announcements/${ann.id}`,
          } })).catch(() => {});
        sent++;
      } catch { /* 单个失败不阻塞 */ }
    }
    this.logger.log(`补遗公告通知已发送: ${ann.title}, 收件 ${sent}/${suppliers.length} 家供应商`);
    return { openTimeAdjusted, openTimeSyncWarning };
  }


  /**
   * C1（GB/T 43711 7.5.2.5）：预成交公示期满且无异议 → 发布成交公告。
   * 从 PRE_WIN_NOTICE 派生 WIN_NOTICE（直接落 PUBLISHED），幂等：已存在成交公告则原样返回。
   */
  async confirmWinnerNotice(
    id: string,
    operator: { operatorId?: string; operatorName?: string; ipAddress?: string; userAgent?: string } = {},
  ) {
    const pre = await this.prisma.announcement.findUnique({ where: { id } });
    if (!pre || pre.type !== 'PRE_WIN_NOTICE') {
      throw new BadRequestException({ error: '公告不存在或不是预成交公示', code: 'NOT_PRE_WIN_NOTICE' });
    }
    if (pre.status !== 'PUBLISHED') {
      throw new BadRequestException({ error: '预成交公示尚未发布', code: 'NOT_PUBLISHED' });
    }
    if (!pre.publicityEnd || new Date() < new Date(pre.publicityEnd)) {
      throw new BadRequestException({ error: '公示期未满，暂不能发布成交公告', code: 'PUBLICITY_NOT_ENDED' });
    }

    // 7.5.2.5：公示期内"未发生否决情形"方可成交——未决异议（待答复/投诉处理中）阻断确认
    const pendingObjections = await this.prisma.supplierObjection.count({
      where: {
        status: { in: ['open', 'complaint'] },
        OR: [
          { announcementId: pre.id },
          ...(pre.relatedProjectCode ? [{ projectCode: pre.relatedProjectCode }] : []),
        ],
      },
    });
    if (pendingObjections > 0) {
      throw new BadRequestException({
        error: `该公示存在 ${pendingObjections} 项未决异议（待答复/投诉处理中），须先答复或处理完毕（7.5.2.5/7.5.2.6）`,
        code: 'OBJECTION_PENDING',
      });
    }

    // 幂等：同项目已存在成交公告则不重复生成
    const codes = pre.relatedProjectCode ? [pre.relatedProjectCode] : [];
    const existing = codes.length
      ? await this.prisma.announcement.findFirst({ where: { relatedProjectCode: { in: codes }, type: 'WIN_NOTICE' } })
      : null;
    if (existing) return { winnerNotice: existing, created: false };

    const meta = { ...((pre.metadata as Record<string, any>) ?? {}), derivedFromAnnouncementId: pre.id };
    const title = pre.title.replace(/^预成交公示[:：]?/, '成交公告：');
    const content = `预成交公示期满且无异议，预成交供应商即为成交供应商，现予公告。\n\n${pre.content}`;

    const winnerNotice = await this.prisma.announcement.create({
      data: {
        title,
        content,
        type: 'WIN_NOTICE',
        status: 'PUBLISHED',
        publishDate: new Date(),
        relatedProjectCode: pre.relatedProjectCode,
        authorId: pre.authorId,
        companyId: pre.companyId,
        companyName: pre.companyName,
        metadata: meta,
      },
    });

    // 派生关系双向留痕：公示公告记 UPDATE（changedFields 指向成交公告），成交公告记 CREATE
    const derivedOpName = (await this.history?.resolvedName(operator.operatorId, operator.operatorName)) ?? operator.operatorName ?? null;
    await this.prisma.announcementHistory.createMany({
      data: [
        {
          announcementId: pre.id, action: 'UPDATE', title: pre.title, type: pre.type,
          status: pre.status, changedFields: ['confirmWinnerNotice', `derived:${winnerNotice.id}`],
          companyId: pre.companyId,
          operatorId: operator.operatorId ?? null, operatorName: derivedOpName,
          ipAddress: operator.ipAddress ?? null, userAgent: operator.userAgent ?? null,
        },
        {
          announcementId: winnerNotice.id, action: 'CREATE', title: winnerNotice.title, type: winnerNotice.type,
          status: winnerNotice.status, changedFields: [`derivedFrom:${pre.id}`],
          companyId: winnerNotice.companyId,
          operatorId: operator.operatorId ?? null, operatorName: derivedOpName,
          ipAddress: operator.ipAddress ?? null, userAgent: operator.userAgent ?? null,
        },
      ],
    }).catch(e => this.logger.warn(`成交公告派生留痕写入失败（不阻塞）: ${(e as Error).message}`));

    // 发布即通知供应商（成交公告对供应商可见）
    void this.notifySuppliersOnPublish(winnerNotice.id, winnerNotice.title, { ...meta, __type: 'WIN_NOTICE' })
      .catch(e => this.logger.warn(`成交公告通知发送失败: ${(e as Error).message}`));

    this.logger.log(`预成交公示 ${pre.id} 已确认，生成成交公告 ${winnerNotice.id}`);
    return { winnerNotice, created: true };
  }

  /**
   * 发布向导「中标公告」（WIN_BID_NOTICE）发布时链接中标候选人（2026-10-19）：
   * 评标结果（最近一轮，rank 排序）结构化落 metadata.winCandidates——rank1 推荐即
   * 「确认的中标候选人」，候选全量随公告留档（形状对齐 BidService.ensureWinnerNotice），
   * 供 publicity-status / 门户展示与审计追溯。无关联项目或无评标结果 → 静默跳过
   * （登记制/线下评标公告不拦发布），失败仅告警不阻塞。
   */
  private async linkWinBidCandidates(announcementId: string, relatedProjectCode: string | null | undefined) {
    try {
      const code = relatedProjectCode?.trim();
      if (!code) return;
      // 编号空间：公告存 PMI 业务编号（ZJ-xxx）或 BidProject 内部编号（BID-时间戳）——先 PMI 后直查
      const pm = await this.prisma.projectManagementItem.findUnique({
        where: { projectCode: code },
        select: { id: true },
      });
      const project = pm
        ? await this.prisma.bidProject.findFirst({
            where: { projectManagementItemId: pm.id },
            orderBy: { createdAt: 'desc' },
            select: { id: true },
          })
        : await this.prisma.bidProject.findUnique({ where: { projectCode: code }, select: { id: true } });
      if (!project) return;
      const results = await this.prisma.bidEvaluationResult.findMany({
        where: { projectId: project.id },
        orderBy: [{ generatedAt: 'desc' }, { rank: 'asc' }],
        select: { rank: true, supplierName: true, bidPrice: true, totalScore: true, recommended: true, generatedAt: true, winner: true },
      });
      if (results.length === 0) return;
      // 多轮采购只链接最近一轮（同批 generatedAt）
      const latestGeneratedAt = results[0].generatedAt as Date;
      const latest = results.filter(r => (r.generatedAt as Date).getTime() === latestGeneratedAt.getTime());
      // 2026-12-08 多家中标：定标事实 winner 集合（生成默认 rank1；并列经 :3007 标记）
      const winnerRows = latest.filter(r => r.winner);

      const ann = await this.prisma.announcement.findUnique({
        where: { id: announcementId },
        select: { metadata: true },
      });
      const meta = { ...((ann?.metadata as Record<string, any>) ?? {}) };
      meta.winCandidates = {
        confirmedAt: new Date().toISOString(),
        // winner=首位（兼容单数消费面）；winners=中标人全集（多家并列各自名次/金额）
        winner: winnerRows[0]
          ? { rank: winnerRows[0].rank, supplierName: winnerRows[0].supplierName, ...(winnerRows[0].bidPrice != null ? { bidPrice: Number(winnerRows[0].bidPrice) } : {}) }
          : null,
        winners: winnerRows.map(r => ({
          rank: r.rank,
          supplierName: r.supplierName,
          ...(r.bidPrice != null ? { bidPrice: Number(r.bidPrice) } : {}),
        })),
        candidates: latest.map(r => ({
          rank: r.rank,
          supplierName: r.supplierName,
          recommended: r.recommended,
          winner: r.winner,
          ...(r.bidPrice != null ? { bidPrice: Number(r.bidPrice) } : {}),
        })),
      };
      await this.prisma.announcement.update({ where: { id: announcementId }, data: { metadata: meta as any } });
      this.logger.log(`中标公告 ${announcementId} 已链接中标候选人（项目 ${project.id}，${latest.length} 名候选）`);
    } catch (e) {
      this.logger.warn(`中标公告链接中标候选人失败（不阻塞发布）: ${(e as Error).message}`);
    }
  }

  /* ── 回收站体系（2026-09-26）：隐藏/下架/恢复，UI 不再提供删除 ── */

  /** 隐藏：任意状态 → HIDDEN，进回收站（主列表与公开门户均不可见） */
  async hide(id: string, operator: RecycleOperator = {}) {
    return this.applyRecycle(id, 'HIDDEN', operator);
  }

  /** 下架：任意状态 → OFFLINE 终态，进回收站（v2 拍板：不再限定仅已发布） */
  async offline(id: string, operator: RecycleOperator = {}) {
    return this.applyRecycle(id, 'OFFLINE', operator);
  }

  /** 隐藏/下架共用落地：状态流转 + metadata.recycle 留痕（原状态/动作/时间/操作人）+ 历史动作 */
  /** 回收站闸（2026-11-23 用户裁定收窄，推翻 2026-11-19 裁定1 的 SUBMIT 拦截）：已发布采购公告
   *  仅在「已点开标确认（进入 OPENING/EVALUATING）或已到开标时间」时禁收。BidProject.stage 是
   *  投标侧进度标记、与 PMI 九阶段不同轴——stage=SUBMIT 不代表开标评标实质开始（PMI 可能尚在
   *  专家抽取等前置步骤），截标前允许隐藏纠错；纠错完成后走补遗公告，撤销采购走流标/项目终止。
   *  remove() 删除闸仍用 BID_NOTICE_ACTIVE_BID_STAGES 全集（办法第49条不得损毁，口径有意分叉）。 */
  private async assertBidNoticeNotInActiveBid(ann: { type: string; status: string; relatedProjectCode?: string | null }): Promise<void> {
    if (ann.type !== 'BID_NOTICE' || ann.status !== 'PUBLISHED' || !ann.relatedProjectCode) return;
    const project = await this.prisma.bidProject.findUnique({
      where: { projectCode: ann.relatedProjectCode },
      select: { stage: true, openTime: true },
    });
    if (!project) return;
    const opened = project.stage === 'OPENING' || project.stage === 'EVALUATING'; // 开标确认已点击
    const openTimeArrived = !!project.openTime && project.openTime.getTime() <= Date.now();
    if (opened || openTimeArrived) {
      throw new ConflictException({
        error: '该项目已开标（开标确认已点击或开标时间已到），公告不可移入回收站——如需纠错请发布补遗公告；撤销采购请走流标或项目终止（自带通知与联动）',
        code: 'BID_IN_PROGRESS',
      });
    }
  }

  private async applyRecycle(id: string, target: 'HIDDEN' | 'OFFLINE', operator: RecycleOperator) {
    const ann = await this.prisma.announcement.findUnique({ where: { id } });
    if (!ann) throw new NotFoundException({ error: '公告不存在', code: 'NOT_FOUND' });
    if (ann.status === 'HIDDEN' || ann.status === 'OFFLINE') {
      throw new ConflictException({ error: '该公告已在回收站中，请先恢复后再操作', code: 'ALREADY_IN_RECYCLE' });
    }
    // 裁定1（2026-11-19）：BID_NOTICE+PUBLISHED+投标进行中 → 409（见 assertBidNoticeNotInActiveBid 注记）
    await this.assertBidNoticeNotInActiveBid(ann);
    // v2 拍板（2026-09-26，裁定1 收窄）：其余状态隐藏/下架可用——下架为终态（不可恢复），隐藏可恢复
    // 合并写入：保留其余 metadata 键（编辑页整存 metadata 时 recycle 随行）
    // by/留痕操作人 = 姓名（2026-11-09 口径：操作人显示账号姓名而非账号名）
    const recycleOpName = (await this.history?.resolvedName(operator.operatorId, operator.operatorName)) ?? operator.operatorName ?? null;
    const meta = { ...((ann.metadata as Record<string, any>) ?? {}) };
    meta.recycle = { from: ann.status, action: target, at: new Date().toISOString(), by: recycleOpName };
    const result = await this.prisma.announcement.update({ where: { id }, data: { status: target, metadata: meta as any } });
    // I-2：回收/下线变更公告同款清链（变更视同撤销——restore 不自动重链，重新发变更再链）
    await this.prisma.bidDocument.updateMany({
      where: { supersededByAnnouncementId: id },
      data: { supersededByAnnouncementId: null },
    }).catch(e => this.logger.warn(`回收清 supersede 链失败（不阻塞）: ${(e as Error).message}`));
    await this.prisma.announcementHistory.create({
      data: {
        announcementId: id, action: target === 'HIDDEN' ? 'HIDE' : 'OFFLINE',
        title: result.title, type: result.type, status: result.status, changedFields: ['status'],
        companyId: result.companyId,
        operatorId: operator.operatorId ?? null, operatorName: recycleOpName,
        ipAddress: operator.ipAddress ?? null, userAgent: operator.userAgent ?? null,
      },
    }).catch(e => this.logger.warn(`回收站留痕写入失败（不阻塞）: ${(e as Error).message}`));
    this.logger.log(`公告 ${id} 已${target === 'HIDDEN' ? '隐藏' : '下架'}进回收站（原状态 ${ann.status}）`);
    return result;
  }

  /** 恢复：按 metadata.recycle.from 还原状态并清除回收标记（缺失/非法兜底 DRAFT） */
  async restore(id: string, operator: RecycleOperator = {}) {
    const ann = await this.prisma.announcement.findUnique({ where: { id } });
    if (!ann) throw new NotFoundException({ error: '公告不存在', code: 'NOT_FOUND' });
    if (ann.status === 'OFFLINE') {
      throw new ConflictException({ error: '已下架的公告不可恢复（下架为终态），如需重新发布请新建', code: 'OFFLINE_NOT_RESTORABLE' });
    }
    if (ann.status !== 'HIDDEN') {
      throw new ConflictException({ error: '该公告不在回收站中', code: 'NOT_IN_RECYCLE' });
    }
    const meta = (ann.metadata as Record<string, any>) ?? {};
    let from = ['DRAFT', 'PUBLISHED', 'ARCHIVED'].includes(meta.recycle?.from) ? meta.recycle.from : 'DRAFT';
    const { recycle: _dropped, ...rest } = meta;
    // 裁定1 同批（三门户审查 P2-15）：终止联动回收的公告恢复不得回 PUBLISHED 重新公示——否则
    // 回收站口击穿 2026-11-16 终止发布闸（create/update 均拦，restore 是第三个入口）。
    // 降级还原为 DRAFT 并无条件拆弹定时发布（含未到期——终止项目公告不得自动补发，
    // 超出常规「未到期保留」语义；与下方定时拆弹同款静默降级风格）。
    if (from === 'PUBLISHED' && await this.isLinkedProjectTerminated(ann.relatedProjectCode)) {
      this.logger.log(`公告 ${id} 恢复：关联采购项目已终止，降级还原为 DRAFT（不回公示）并拆弹定时发布`);
      from = 'DRAFT';
      delete rest.scheduledPublishDate;
    }
    // 冲突草稿恢复不重新上膛（2026-11-24 审查）：带冲突标记的定时草稿（同项目同类型多条待发，被
    // 经办人隐藏的「多余」那条）恢复后一律拆弹——保留的那条通常已到点发出，同键已无待发，互斥闸与
    // 定时任务都不会再拦，不拆就会到点再发一条。恢复语义是「拿回草稿」，要发须经办人重新发布。
    if (from === 'DRAFT' && rest.scheduledPublishError?.code === SCHEDULED_DUPLICATE_PENDING_CODE) {
      delete rest.scheduledPublishDate;
      delete rest.scheduledPublishError;
      this.logger.log(`公告 ${id} 恢复：原为冲突待发草稿，已拆弹定时发布（不再自动发出，须经办人重新发布）`);
    }
    // 定时拆弹（2026-10-29 审计 E）：草稿在回收站期间定时时刻已过的，恢复后若保留
    // scheduledPublishDate 会被 scheduler 在 60 秒内突然发布——恢复语义是「拿回草稿」而非
    // 「补发」。过期定时一律剥除；未到期的保留（隐藏只是暂停，恢复后按原时刻照常发布）。
    if (from === 'DRAFT' && rest.scheduledPublishDate) {
      const due = parseScheduledPublishDate(rest.scheduledPublishDate);
      if (due && due <= new Date()) {
        delete rest.scheduledPublishDate;
        this.logger.log(`公告 ${id} 恢复：定时时刻已过，剥除 scheduledPublishDate（不自动补发，需手动重新发布）`);
      }
    }
    const result = await this.prisma.announcement.update({ where: { id }, data: { status: from, metadata: rest as any } });
    const restoreOpName = (await this.history?.resolvedName(operator.operatorId, operator.operatorName)) ?? operator.operatorName ?? null;
    await this.prisma.announcementHistory.create({
      data: {
        announcementId: id, action: 'RESTORE', title: result.title, type: result.type, status: result.status,
        changedFields: ['status'],
        companyId: result.companyId,
        operatorId: operator.operatorId ?? null, operatorName: restoreOpName,
        ipAddress: operator.ipAddress ?? null, userAgent: operator.userAgent ?? null,
      },
    }).catch(e => this.logger.warn(`回收站恢复留痕写入失败（不阻塞）: ${(e as Error).message}`));
    this.logger.log(`公告 ${id} 已从回收站恢复为 ${from}`);
    return result;
  }

  /** 项目内公告类型：收件人定向为该项目供应商名册（受邀/已投递）——
   *  结果类/项目内公告对名册外的供应商是纯噪音（2026-09-26 降噪，dev 库曾 100 条/70 未读）。
   *  新机会类（BID_NOTICE/PREQUAL_NOTICE）与平台类（POLICY/PLATFORM）仍全量。 */
  private static readonly PROJECT_SCOPED_ANN_TYPES = new Set([
    'ADDENDUM', 'CLARIFY_NOTICE', 'PRE_WIN_NOTICE', 'WIN_NOTICE', 'WIN_BID_NOTICE',
    'CONTRACT_NOTICE', 'PERFORMANCE_NOTICE', 'FAILED_BID_NOTICE',
  ]);

  /** 按公告可见范围向供应商用户发送站内通知（发布时调用）。
   *  优先级：RESTRICTED → restrictedSupplierIds；项目内类型 → 该项目供应商名册；其余 → 全部已启用供应商。 */
  async notifySuppliersOnPublish(annId: string, title: string, meta: Record<string, any>) {
    // notifyOnPublish 显式关闭则不发
    if (meta.notifyOnPublish === false) return;
    // 补遗不走本通用轨（2026-11-10 用户裁定·单轨化）：syncAddendum 专用轨定向（获取文件∪名册）
    // 并按「该供应商参与该项目」闸标记——通用轨再发一次即同一条补遗双通知（生产实录 11-06 同分钟两条）。
    if (String(meta.__type) === 'ADDENDUM') {
      this.logger.log(`补遗公告「${title}」站内通知走 syncAddendum 专用轨，通用发布钩子跳过（防双发）`);
      return;
    }

    let userIds: string[];
    const visibility = meta.visibility || 'PUBLIC';
    if (
      visibility === 'RESTRICTED' &&
      Array.isArray(meta.restrictedSupplierIds) &&
      meta.restrictedSupplierIds.length > 0
    ) {
      const suppliers = await this.prisma.supplier.findMany({
        where: { id: { in: meta.restrictedSupplierIds }, status: 'APPROVED' },
        select: { userId: true },
      });
      userIds = suppliers.map(s => s.userId);
    } else if (AnnouncementService.PROJECT_SCOPED_ANN_TYPES.has(String(meta.__type))) {
      // 项目内公告 → 定向该项目供应商名册；无项目关联或名册为空则不广播（发也是噪音）
      const ann = await this.prisma.announcement.findUnique({
        where: { id: annId },
        select: { relatedProjectCode: true },
      });
      const code = ann?.relatedProjectCode;
      if (code) {
        const roster = await this.prisma.bidSupplier.findMany({
          where: { project: { projectCode: code } },
          select: { supplier: { select: { userId: true } } },
        });
        userIds = roster.map(r => r.supplier?.userId).filter((u): u is string => !!u);
      } else {
        userIds = [];
        this.logger.warn(`项目内公告「${title}」（${meta.__type}）无项目关联，跳过站内通知`);
      }
    } else {
      const users = await this.prisma.user.findMany({
        where: { role: 'supplier', isActive: true },
        select: { id: true },
      });
      userIds = users.map(u => u.id);
    }

    const typeLabel: Record<string, string> = { ...ANNOUNCEMENT_TYPE_LABELS };
    const label = typeLabel[meta.__type] || '公告';
    // 定向类（名册内）公告带【与您相关】前缀，与全量新机会/平台类公告一眼区分（2026-09-26 A1）
    const relevancePrefix = AnnouncementService.PROJECT_SCOPED_ANN_TYPES.has(String(meta.__type)) ? '【与您相关】' : '';
    let sent = 0;
    for (const userId of userIds) {
      try {
        await (this.notifications ? this.notifications.create({
            userId,
            type: 'ANNOUNCEMENT_PUBLISHED',
            title: `${relevancePrefix}新${label}：${title}`,
            content: `${label}「${title}」已发布，请前往公告中心查看详情。`,
            link: `/announcements/${annId}`,
          }) : this.prisma.notification.create({ data: {
            userId,
            type: 'ANNOUNCEMENT_PUBLISHED',
            title: `${relevancePrefix}新${label}：${title}`,
            content: `${label}「${title}」已发布，请前往公告中心查看详情。`,
            link: `/announcements/${annId}`,
          } })).catch(() => {});
        sent++;
      } catch (e) {
        this.logger.warn(`公告通知创建失败 userId=${userId}: ${(e as Error).message}`);
      }
    }
    this.logger.log(`公告通知已发送: ${title}, 收件人 ${sent}/${userIds.length} 人`);
  }

  /** 联动：BID_NOTICE 发布时自动创建/同步 BidProject，幂等安全 */

  /** W2（B-004/B-009）采购公告发布时间规则预检：依法必招强制、非依法必招偏离留痕。 */
  private async assertBidNoticeTimingGuard(dto: { metadata?: any; relatedProjectCode?: string | null; publishDate?: any }) {
    const meta = AnnouncementService.validateMetadata(dto.metadata);
    const existing = dto.relatedProjectCode
      ? await this.resolveLinkedBidProject(dto.relatedProjectCode, { id: true, openTime: true, downloadDeadline: true, deadline: true, legalMandatory: true })
      : null;
    const saleStart = dto.publishDate ? new Date(dto.publishDate) : new Date();
    const openTime = existing?.openTime ?? parseFlexibleDate(meta.openTime) ?? null;
    const saleEnd = existing?.downloadDeadline
      ?? parseFlexibleDate(meta.downloadDeadline)
      ?? existing?.deadline
      ?? parseFlexibleDate(meta.deadline)
      ?? null;
    // 直建发布（无关联项目）读 metadata.legalMandatory（向导勾选）；关联项目以项目列为准
    // （列已随直建建项/项目管理录入持久化，metadata 不反向覆盖）
    const legalMandatory = existing ? existing.legalMandatory === true : meta.legalMandatory === true;
    const r = assertBidNoticeTiming({ saleStart, openTime, saleEnd, legalMandatory });
    if (r.deviated) {
      // 非依法必招项目偏离放行——监督日志留痕（延续 24h 规则先例）
      await this.prisma.bidSupervisionLog.create({
        data: {
          projectId: existing?.id ?? 'announcement-only',
          time: new Date(), role: '系统', target: dto.relatedProjectCode ?? '(直建)',
          action: '非依法必招项目时间规则偏离放行',
          result: `${r.rule}（B-004 售标→开标≥20日/B-009 发售期≥5日）不满足但 legalMandatory=false`,
          riskFlag: '低',
        },
      }).catch(() => undefined);
    }
    return r;
  }

  /**
   * 正式盖章版引用校验（2026-09-27 用户裁定）：公告引用的采购文件必须与 03「采购文件」
   * 步骤标记的正式盖章版指针一致——服务端权威闸，防绕过 04 向导直发任意文件
   * （04 前端为只读派生，正常路径必一致；不一致即说明绕过了向导）。
   * 仅当 metadata 带 selectedTenderObjectKey 且 relatedProjectCode 能定位 PMI 时校验，
   * 无项目关联的手工公告不受影响。指针查找口径与 04 向导同源：先按 currentRound
   * 匹配 03 行，缺行回退首条（旧数据 round 空值）。
   */
  private async assertOfficialTenderReference(
    meta: Record<string, any>,
    relatedProjectCode?: string | null,
    /** scheduled = 设置定时发布时的预检（2026-11-24 用户裁定）：不一致当场报错，不留到到点才失败 */
    mode: 'publish' | 'scheduled' = 'publish',
  ) {
    const key: string | undefined = meta.selectedTenderObjectKey;
    if (!key || !relatedProjectCode) return;
    const pmi = await this.prisma.projectManagementItem.findUnique({
      where: { projectCode: relatedProjectCode },
      select: { id: true, currentRound: true },
    });
    if (!pmi) return;
    const round = pmi.currentRound ?? 1;
    const stage =
      (await this.prisma.projectManagementStage.findFirst({
        where: { projectManagementItemId: pmi.id, stageKey: 'TENDER_DOCUMENT', round },
        select: { officialTenderAttachmentId: true },
      })) ??
      (await this.prisma.projectManagementStage.findFirst({
        where: { projectManagementItemId: pmi.id, stageKey: 'TENDER_DOCUMENT' },
        select: { officialTenderAttachmentId: true },
      }));
    const officialObjectKey = stage?.officialTenderAttachmentId
      ? (
          await this.prisma.attachment.findUnique({
            where: { id: stage.officialTenderAttachmentId },
            select: { objectKey: true },
          })
        )?.objectKey
      : null;
    if (officialObjectKey !== key) {
      throw new BadRequestException({
        error: mode === 'scheduled'
          ? '公告引用的采购文件与 03「采购文件」步骤标记的正式盖章版不一致（或未标记），无法设置定时发布——请刷新项目信息，从项目管理第四步「公告制作与发布」向导重新发布。'
          : '公告引用的采购文件与 03「采购文件」步骤标记的正式盖章版不一致（或未标记）——请从项目管理第四步「公告制作与发布」向导重新发布。',
        code: 'OFFICIAL_TENDER_MISMATCH',
      });
    }
  }

  /** 查同键（项目编号 + 类型，变更/补遗再带轮次）的待发定时草稿；excludeId 把正在编辑/发布的自己排除。
   *  库侧先按状态/类型/项目编号收窄，再在内存里按键复核——where 与键口径脱节时不多拦。 */
  private async findPendingScheduledDuplicates(
    target: { type: string; relatedProjectCode?: string | null; metadata?: unknown },
    excludeId?: string,
    /** 查重等读路径按登录人公司收窄（管理端列表同口径）；互斥闸的拦截判定不收窄（见 resolve…） */
    companyFilter?: CompanyWhere,
    /** 事务内重查时传事务客户端 */
    db: { announcement: { findMany: (args: any) => Promise<any> } } = this.prisma,
  ): Promise<PendingScheduledDuplicate[]> {
    const code = target.relatedProjectCode?.trim();
    const key = scheduledDuplicateKey({ type: target.type, relatedProjectCode: code, metadata: target.metadata });
    if (!code || !key) return [];
    const rows = await db.announcement.findMany({
      where: { status: 'DRAFT', type: target.type as any, relatedProjectCode: code, ...(excludeId ? { id: { not: excludeId } } : {}) },
      select: PENDING_SCHEDULED_SELECT,
    });
    const want = companyFilter?.companyId;
    const inFilter = (r: { companyId: string | null }) => !want
      || (typeof want === 'string' ? r.companyId === want : !!r.companyId && want.in.includes(r.companyId));
    return rows.filter((r) => isPendingScheduledDraft(r) && scheduledDuplicateKey(r) === key && inFilter(r));
  }

  /** 待发定时草稿互斥闸（2026-11-24 用户裁定；生产实录：04 向导两次「确认发布」各建一条定时草稿、
   *  到点各发一条、供应商收两遍通知）：同项目同类型同时只允许一条待发定时草稿——另有待发即
   *  默认 409 拒绝，由经办人先处理。仅发布向导可携经办人明确确认的替换清单 confirmedSupersedeIds，
   *  且须覆盖全部待发草稿（不做部分替换）。返回经办人确认替换的清单（空 = 无需替换）。 */
  private async resolvePendingScheduledDuplicates(
    target: { type: string; relatedProjectCode?: string | null; metadata?: unknown },
    opts: { excludeId?: string; confirmedSupersedeIds?: string[]; scope?: CompanyScope; db?: { announcement: { findMany: (args: any) => Promise<any> } } } = {},
  ): Promise<PendingScheduledDuplicate[]> {
    // db：加锁事务内调用时传事务客户端，保证查到的是锁内最新数据
    const pending = await this.findPendingScheduledDuplicates(target, opts.excludeId, undefined, opts.db);
    // 公司隔离（2026-11-24 审查）：拦截判定看全部同键待发草稿，但只有登录人公司范围内的草稿能被其替换、
    // 在提示中具名——create 是唯一不经 assertAnnouncementScope 的写路径，不收窄则他公司经办人携他公司
    // 草稿 id 即可把它移入回收站，未发布公告的标题也会经提示泄露。
    const mine = pending.filter((p) => inCompanyScope(p.companyId, opts.scope));
    const foreign = pending.length - mine.length;
    const confirmed = new Set(opts.confirmedSupersedeIds ?? []);
    const unconfirmed = mine.filter((p) => !confirmed.has(p.id));
    if (unconfirmed.length === 0 && foreign === 0) return mine;
    const listing = unconfirmed
      .map((p) => `「${p.title}」将于 ${formatScheduledPublishDate((p.metadata as Record<string, unknown> | null)?.scheduledPublishDate)} 发布`)
      .join('、');
    const parts: string[] = [];
    if (unconfirmed.length > 0) {
      parts.push(`同项目同类型已有 ${unconfirmed.length} 条定时待发公告：${listing}。为避免重复发布，请先隐藏该公告，或取消其定时发布后再发布；在发布向导中可确认替换。`);
    }
    if (foreign > 0) {
      parts.push(`同项目同类型另有 ${foreign} 条定时待发公告不在你所在公司范围，请联系管理员处理后再发布。`);
    }
    throw new ConflictException({
      error: parts.join(''),
      code: 'SCHEDULED_ANNOUNCEMENT_EXISTS',
      items: unconfirmed.map((p) => ({
        id: p.id,
        title: p.title,
        scheduledPublishDate: (p.metadata as Record<string, unknown> | null)?.scheduledPublishDate ?? null,
      })),
    });
  }

  /** 发布入口的项目归属校验（2026-11-24 用户裁定）：公告与项目只靠编号字符串关联，此前任何内部账号都能
   *  给他公司的项目编号发布公告（信息发布中心打开一条采购公告草稿、把「项目编号」改成别家的再点发布
   *  即可）——即时发布会改写他公司投标项目的名称/时间/预算、把公告挂到人家项目下、通知全部供应商，
   *  且「引用文件须为 03 盖章版」不带引用即可绕过。项目管理里写权限归创建人，公告发布却不设防，
   *  是公司隔离（2026-08-20）在写侧的缺口。
   *  放行：管理员（scope.all）；项目创建人（即使已调离公司——创建人对自己的项目一直可写）；项目归属
   *  公司就是登录人公司；项目无归属公司（历史数据，无人可保护）。编号对不上任何项目也放行（照旧）。
   *  拒绝：403 COMPANY_SCOPE_FORBIDDEN。无登录人上下文（定时任务等 scope 缺省）不校验。 */
  private async assertMayPublishForProject(
    relatedProjectCode: string | null | undefined,
    actorId: string | undefined,
    scope: CompanyScope | undefined,
  ): Promise<void> {
    const code = relatedProjectCode?.trim();
    if (!code || !scope || scope.all) return;
    // 编号优先按立项项目解析（向导传的是立项编号），miss 再按投标项目编号（公告直建回写的编码）
    const pmi = await this.prisma.projectManagementItem.findUnique({
      where: { projectCode: code },
      select: { companyId: true, createdById: true },
    });
    const owner: { companyId: string | null; createdById?: string | null } | null = pmi
      ? pmi
      : await this.prisma.bidProject.findUnique({ where: { projectCode: code }, select: { companyId: true } });
    if (!owner || owner.companyId == null) return;
    if (!!actorId && owner.createdById === actorId) return;
    if (scope.companyIds.includes(owner.companyId)) return;
    throw new ForbiddenException({ error: '该项目不属于本公司，不能为其发布公告', code: 'COMPANY_SCOPE_FORBIDDEN' });
  }

  /** 建公告临界区的项目行锁（2026-11-24 用户裁定）：同项目的建公告请求在此排队。编号先按立项项目、
   *  miss 再按投标项目（公告直建回写的编码）；都对不上时无行可锁，只靠定时任务的冲突兜底。
   *  与库内既有 FOR UPDATE 用法同构（开标/评分标准/立项发号），KingBase 与 PostgreSQL 均支持。 */
  private async lockProjectRowForAnnouncement(tx: Prisma.TransactionClient, code: string): Promise<void> {
    const pmi = await tx.projectManagementItem.findUnique({ where: { projectCode: code }, select: { id: true } });
    if (pmi) {
      await tx.$queryRaw(Prisma.sql`SELECT id FROM "ProjectManagementItem" WHERE id = ${pmi.id} FOR UPDATE`);
      return;
    }
    const bp = await tx.bidProject.findUnique({ where: { projectCode: code }, select: { id: true } });
    if (bp) {
      await tx.$queryRaw(Prisma.sql`SELECT id FROM "BidProject" WHERE id = ${bp.id} FOR UPDATE`);
    }
  }

  /** 锁项目行后执行临界区（查互斥 + 写入）。锁等待被数据库判成死锁（`isDeadlockError`，三种形态——只判 P2034
   *  认不出真死锁）时转 409 提示重试，不裸露 500；事务超时（P2028）由异常过滤器映射。 */
  private async runInProjectRowLock<T>(code: string, fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        await this.lockProjectRowForAnnouncement(tx, code);
        return fn(tx);
      });
    } catch (e: any) {
      if (isDeadlockError(e)) {
        throw new ConflictException({ error: '操作与其他请求冲突，请重试', code: 'TX_CONFLICT' });
      }
      throw e;
    }
  }

  /** 操作人姓名与回收站隐藏（applyRecycle）同口径：显示名优先，解析不到回落登录名 */
  private async resolveOperatorName(operatorId?: string, fallbackName?: string | null): Promise<string | null> {
    return (await this.history?.resolvedName(operatorId, fallbackName)) ?? fallbackName ?? null;
  }

  /** 经办人确认替换的事务内部分（须在锁项目行之后调用）：先逐条复核待替换草稿仍是待发（已发布即
   *  拒绝：不得在已发布公告之上再发一条；已被隐藏/下架 = 他人已处理，跳过），再建新行，最后把旧草稿
   *  移入回收站并拆定时（恢复后不会重新变成待发草稿）。留痕与告知在提交之后，见 finishPendingSupersede。 */
  private async replacePendingScheduledInTx(
    tx: Prisma.TransactionClient,
    createData: Prisma.AnnouncementUncheckedCreateInput,
    targets: PendingScheduledDuplicate[],
    authorId?: string,
    operator?: RecycleOperator,
  ) {
    const operatorName = await this.resolveOperatorName(operator?.operatorId ?? authorId, operator?.operatorName);
    // 调用方已在锁项目行之后查过互斥（同项目的建行请求全部排队），这里只复核待替换草稿本身的状态
    const still: Array<{ id: string; title: string; type: string; status: string; authorId: string | null; companyId: string | null; metadata: unknown }> = [];
    for (const t of targets) {
      const fresh = await tx.announcement.findUnique({
        where: { id: t.id },
        select: { id: true, title: true, type: true, status: true, authorId: true, companyId: true, metadata: true },
      });
      if (!fresh || fresh.status === 'HIDDEN' || fresh.status === 'OFFLINE') continue;
      if (!isPendingScheduledDraft(fresh)) {
        throw new ConflictException({
          error: `待替换的公告「${fresh.title}」状态已变化（已发布或定时已被取消），请刷新确认后再发布`,
          code: 'SUPERSEDE_TARGET_CHANGED',
        });
      }
      still.push(fresh);
    }
    const created = await tx.announcement.create({ data: createData, include: ANNOUNCEMENT_CREATE_INCLUDE });
    for (const old of still) {
      const meta = { ...((old.metadata as Record<string, any> | null) ?? {}) };
      delete meta.scheduledPublishDate;
      delete meta.scheduledPublishError;
      meta.recycle = {
        from: 'DRAFT', action: 'HIDDEN', at: new Date().toISOString(), by: operatorName,
        reason: '已被重新发布的公告取代', supersededBy: created.id,
      };
      // 带状态条件的更新（2026-11-24 审查）：复核之后、建行前后这段窗口里旧草稿若已被定时任务发布，
      // 无条件 update 会把一条刚发布、通知已发出的公告改回回收站——未命中即抛错，整个事务回滚
      const hid = await tx.announcement.updateMany({ where: { id: old.id, status: 'DRAFT' }, data: { status: 'HIDDEN', metadata: meta as any } });
      if (hid.count === 0) {
        throw new ConflictException({
          error: `待替换的公告「${old.title}」状态已变化（已发布或已被处理），请刷新确认后再发布`,
          code: 'SUPERSEDE_TARGET_CHANGED',
        });
      }
    }
    return { result: created, superseded: still, operatorName };
  }

  /** 替换提交之后的留痕与告知（2026-11-24 用户裁定）：隐藏历史带操作人姓名/IP/浏览器标识（与手动隐藏
   *  同口径，操作人上下文由控制器传入）；被替换草稿的原作者与替换人不是同一人时，通知原作者
   *  （纯告知，不占待办——原作者无此事可办）。失败只告警不阻塞。 */
  private async finishPendingSupersede(
    superseded: Array<{ id: string; title: string; type: string; authorId: string | null; companyId: string | null }>,
    operatorName: string | null,
    authorId?: string,
    operator?: RecycleOperator,
  ) {
    for (const old of superseded) {
      await this.prisma.announcementHistory.create({
        data: {
          announcementId: old.id, action: 'HIDE', title: old.title, type: old.type, status: 'HIDDEN',
          changedFields: ['status', 'metadata.scheduledPublishDate'],
          companyId: old.companyId,
          operatorId: operator?.operatorId ?? authorId ?? null, operatorName,
          ipAddress: operator?.ipAddress ?? null, userAgent: operator?.userAgent ?? null,
        },
      }).catch(e => this.logger.warn(`待发公告替换留痕失败（不阻塞）: ${old.id}: ${(e as Error).message}`));
    }
    // 告知被替换草稿的原作者：替换人与原作者不是同一人时，原作者此前毫无感知——自己的定时草稿进了
    // 回收站、不再定时发布。纯告知（非待办）：原作者无此事可办。
    for (const old of superseded) {
      if (!old.authorId || old.authorId === authorId) continue;
      const by = operatorName ? `已被${operatorName}发布的新公告取代` : '已被发布的新公告取代';
      const notice = {
        type: 'SCHEDULED_PUBLISH_SUPERSEDED',
        title: '定时待发公告已被替换',
        content: `您创建的「${old.title}」${by}：该公告已移入回收站，不再定时发布。`,
        link: '/notice',
      };
      try {
        if (this.notifications) await this.notifications.create({ userId: old.authorId, ...notice });
        else await this.prisma.notification.create({ data: { userId: old.authorId, ...notice } });
      } catch (e) {
        this.logger.warn(`待发公告被替换通知发送失败（不阻塞）: ${old.id}: ${(e as Error).message}`);
      }
    }
  }

  /** 变更采购文件发布联动（2026-11-20 用户裁定）：变更公告引用了新采购文件（meta.
   *  selectedTenderObjectKey）时——①新文件挂变更公告建 BidDocument（attachFromObject 幂等）；
   *  ②项目原采购公告（BID_NOTICE，双编号匹配同 resolveOwnAnnouncement 口径）的采购文件置
   *  supersededByAnnouncementId → 供应商端禁下载并提示来本公告下载；③PMI「采购文件」阶段
   *  正式文件指针切到新附件。best-effort：调用方捕获，单项失败留 warn 不阻塞发布 */
  private async syncChangeDocument(changeAnnouncementId: string, meta: Record<string, any>, authorId?: string | null) {
    const sourceKey: string | undefined = meta.selectedTenderObjectKey;
    if (!sourceKey || !this.bidDocumentService) return;

    // ①新文件挂变更公告
    await this.bidDocumentService.attachFromObject(changeAnnouncementId, {
      objectKey: sourceKey,
      fileName: meta.selectedTenderFileName,
      mimeType: meta.selectedTenderMimeType,
      title: meta.selectedTenderFileName,
      uploaderId: authorId ?? null,
    });

    // ②项目编号（变更公告 relatedProjectCode / metadata.projectCode / 变更登记链路兜底）
    const changeAnn = await this.prisma.announcement.findUnique({
      where: { id: changeAnnouncementId },
      select: { relatedProjectCode: true, metadata: true },
    });
    const code =
      changeAnn?.relatedProjectCode ||
      ((changeAnn?.metadata as Record<string, any> | null)?.projectCode as string | undefined) ||
      (meta.projectCode as string | undefined);
    if (!code) {
      this.logger.warn(`变更公告 ${changeAnnouncementId} 采购文件换源：无项目编号可定位旧文件`);
      return;
    }

    // 旧采购文件置 superseded（步间隔离——本步失败仅告警，①新文件已就位不回滚）。
    // 候选含此前变更公告的文件（多轮变更加固 2026-11-20）：每轮变更总揽接管所有旧文件，
    // supersede 链恒为一跳——项目机会/下载闸无需追链；已置者不动（幂等）
    try {
      const candidates = await this.prisma.announcement.findMany({
        where: {
          type: { in: ['BID_NOTICE', 'CHANGE_NOTICE'] },
          id: { not: changeAnnouncementId },
          status: 'PUBLISHED',
          OR: [
            { relatedProjectCode: code },
            { metadata: { path: ['projectCode'], equals: code } },
          ],
        },
        select: { id: true },
      });
      for (const cand of candidates) {
        await this.prisma.bidDocument.updateMany({
          where: { announcementId: cand.id, supersededByAnnouncementId: null },
          data: { supersededByAnnouncementId: changeAnnouncementId },
        });
      }
    } catch (e) {
      this.logger.warn(`变更公告 ${changeAnnouncementId} 旧采购文件禁下载标记失败（新文件已挂本公告，可人工重试）: ${(e as Error).message}`);
    }

    // ③PMI 03 步正式文件指针切换（失败仅告警）：附件 id 优先（变更登记链路写入
    //    meta.tenderDocumentAttachmentId），缺失时按 objectKey 反查该 PMI「采购文件」阶段附件
    try {
      const pmi = await this.prisma.projectManagementItem.findFirst({
        where: { projectCode: code },
        select: { id: true },
      });
      if (!pmi) {
        this.logger.warn(`变更公告 ${changeAnnouncementId} 采购文件换源：项目 ${code} 无 PMI，正式文件指针未切换`);
        return;
      }
      const stage = await this.prisma.projectManagementStage.findFirst({
        where: { projectManagementItemId: pmi.id, stageKey: 'TENDER_DOCUMENT' },
        orderBy: { round: 'desc' },
        select: { id: true, attachments: { select: { id: true, objectKey: true } } },
      });
      if (!stage) return;
      const targetAtt =
        (meta.tenderDocumentAttachmentId && stage.attachments.find((a) => a.id === meta.tenderDocumentAttachmentId)) ||
        stage.attachments.find((a) => a.objectKey === sourceKey);
      if (!targetAtt) {
        this.logger.warn(`变更公告 ${changeAnnouncementId} 采购文件换源：objectKey ${sourceKey} 不在项目 ${code} 的采购文件阶段，指针未切换`);
        return;
      }
      await this.prisma.projectManagementStage.update({
        where: { id: stage.id },
        data: { officialTenderAttachmentId: targetAtt.id },
      });
    } catch (e) {
      this.logger.warn(`变更公告 ${changeAnnouncementId} PMI 正式文件指针切换失败: ${(e as Error).message}`);
    }
  }

  private async syncBidProject(annId: string, announcement: { id: string; title: string; publishDate: Date | null; metadata?: any; relatedProjectCode?: string | null; authorId?: string | null; companyId?: string | null; companyName?: string | null; type?: string | null }) {
    if (!this.bidService) return;
    try {
      const meta = AnnouncementService.validateMetadata(announcement.metadata);
      // relatedProjectCode 双编码空间：3005 向导传 PMI projectCode，旧逻辑拿它 findUnique
      // BidProject.projectCode 永远 miss → 每次发布走「直建新项」、产生孤儿 PMI 且关联断裂。
      // 正确次序：a) 按 PMI 编码找立项项目→其名下最新 BidProject（多轮取最新）；b) 回退按
      // BidProject 编码直找（直建项目后 relatedProjectCode 已回写为 BidProject 编码）。
      let existingProject: Awaited<ReturnType<typeof this.prisma.bidProject.findFirst>> = null;
      let linkedPmi: { id: string; projectCode: string | null; currentRound?: number | null } | null = null;
      if (announcement.relatedProjectCode) {
        const pmi = await this.prisma.projectManagementItem.findUnique({
          where: { projectCode: announcement.relatedProjectCode },
          select: { id: true, projectCode: true, currentRound: true },
        });
        if (pmi) {
          linkedPmi = pmi;
          // 轮次收口（2026-10-30）：只认 PMI 当前轮的项目——流标重启后新轮公告发布时，
          // 倒序取最新会命中旧轮 ABORTED 项目（syncFromAnnouncement 改写终态项目、
          // 新轮项目永不创建）。当前轮无项目 → 走直建分支建当前轮新项目。
          existingProject = await this.prisma.bidProject.findFirst({
            where: { projectManagementItemId: pmi.id, round: pmi.currentRound ?? 1 },
            orderBy: { createdAt: 'desc' },
          });
        }
        // 回退按 BidProject 编码直找——仅当编码不是 PMI 编码时（公告直建项目后
        // relatedProjectCode 回写为 BidProject 编码，二次发布走此路径）。PMI 命中时
        // 禁用回退：基础码被首轮项目持有，回退必命中旧轮项目、架空上方轮次收口。
        if (!existingProject && !linkedPmi) {
          existingProject = await this.prisma.bidProject.findUnique({
            where: { projectCode: announcement.relatedProjectCode },
          });
          if (existingProject?.projectManagementItemId) {
            linkedPmi = await this.prisma.projectManagementItem.findUnique({
              where: { id: existingProject.projectManagementItemId },
              select: { id: true, projectCode: true, currentRound: true },
            });
          }
        }
      }

      // A-87：发布联动命中的项目 id——两分支（关联既有/直建新项）收敛后触发要点提取前移
      let linkedProjectId: string | null = null;

      // 流标公告发布联动（2026-10-30 死代码修复）：FAILED_BID_NOTICE 只做流标联动后返回——
      // 不 syncFromAnnouncement（公告标题「流标公告 — …」会覆盖项目名）、不直建项目
      //（未命中=公告发错对象，仅告警）、不入队分析（下方 rawCategory 闸本就排除）。
      // 此前该联动活在 syncBidProject 内部，而两条发布路径仅 BID_NOTICE 调它——
      // 流标公告发布永不联动，BidProject 停留活动态，reproc 撞 BID_NOT_ABORTED。
      if (announcement.type === 'FAILED_BID_NOTICE' || meta.category === 'failed_bid') {
        if (!existingProject) {
          this.logger.warn(`流标公告未命中任何招标项目（relatedProjectCode=${announcement.relatedProjectCode ?? '未填'}），BidProject 未联动流标`);
          return;
        }
        const fresh = await this.prisma.bidProject.findUnique({
          where: { id: existingProject.id },
          select: { stage: true },
        });
        if (fresh && (fresh.stage === 'ABORTED' || fresh.stage === 'ARCHIVED')) {
          this.logger.log(`流标公告已发布，项目 ${existingProject.projectCode} 已处终态（${fresh.stage}），跳过联动流标`);
        } else {
          await this.bidService.abortBidProject(existingProject.id, announcement.authorId ?? undefined);
          this.logger.log(`流标公告已发布，项目 ${existingProject.projectCode} 已标记为 ABORTED`);
        }
        return;
      }

      if (existingProject) {
        linkedProjectId = existingProject.id;
        // 旧数据 BidProject 可能缺 PMI 关联（发布匹配失败的历史遗留）——命中 PMI 时回填
        if (linkedPmi && !existingProject.projectManagementItemId) {
          await this.prisma.bidProject.update({
            where: { id: existingProject.id },
            data: { projectManagementItemId: linkedPmi.id },
          });
          existingProject.projectManagementItemId = linkedPmi.id;
          this.logger.log(`回填 BidProject ${existingProject.projectCode} ↔ PMI ${linkedPmi.projectCode} 关联`);
        }
        await this.bidService.syncFromAnnouncement(existingProject.id, { title: announcement.title }, meta);
        this.logger.log(`公告已关联项目 ${existingProject.projectCode}，同步更新字段`);
        // P1b：既有项目分支同样回填招标文件关联（此前只在新项目分支做）
        const bidDoc = await this.prisma.bidDocument.findUnique({ where: { announcementId: annId } });
        if (bidDoc && !bidDoc.bidProjectId) {
          await this.prisma.bidDocument.update({
            where: { announcementId: annId },
            data: { bidProjectId: existingProject.id },
          });
        }
        // 重新发布重置供应商参与状态（2026-12-02）：采购公告隐藏/下架后对同项目再发新公告时，
        // 拟参与意向与名册下载状态仍停留在旧公告时点——供应商门户「已确认参与」恒锁死不可再确认、
        // 公告「投标情况」显示旧下载时间。判据与口径见 resetSupplierRoundStateOnRepublish 注记。
        await this.resetSupplierRoundStateOnRepublish(existingProject, annId);
      } else {
        const annCompany = { companyId: announcement.companyId ?? undefined, companyName: announcement.companyName ?? undefined };
        const project = await this.bidService.createFromAnnouncement(
          { id: announcement.id, title: announcement.title, publishDate: announcement.publishDate }, meta,
          annCompany,
          // 2026-10-19 编号统一：直建项目继承宿主 PMI 业务编号（relatedProjectCode 同码）
          linkedPmi,
        );
        linkedProjectId = project.id;
        await this.prisma.announcement.update({ where: { id: annId }, data: { relatedProjectCode: project.projectCode } });
        const bidDoc = await this.prisma.bidDocument.findUnique({ where: { announcementId: annId } });
        if (bidDoc) {
          await this.prisma.bidDocument.update({ where: { announcementId: annId }, data: { bidProjectId: project.id } });
        }
        // N16 方案 A：公告直建项目补最小 PMI 并回填关联（新建部分原子）——
        // 3005 开标确认面板（评分标准/主持人/按时开标/归档/公示）以 PMI 为宿主，此前此类项目无宿主
        // relatedProjectCode 已命中既有 PMI 时（立项后首次发公告），新建的
        // BidProject 直接关联该 PMI —— 不再另建孤儿 PMI。
        if (linkedPmi) {
          await this.prisma.bidProject.update({
            where: { id: project.id },
            data: {
              projectManagementItemId: linkedPmi.id,
              // 轮次收口（2026-10-30）：新轮公告建项挂宿主 PMI 当前轮（createFromAnnouncement
              // 的 round 缺省 1——流标重启后的第 2 轮公告若不回填会建成 round=1）
              round: linkedPmi.currentRound ?? 1,
              riskNote: `${project.riskNote || ''}；PMI ${linkedPmi.projectCode}`,
            },
          });
          this.logger.log(`公告发布关联既有立项 ${linkedPmi.projectCode}（第 ${linkedPmi.currentRound ?? 1} 轮）→ BidProject ${project.projectCode}（未另建 PMI）`);
        } else if (this.projectManagementService) {
          const pmi = await this.prisma.$transaction(async (tx) => {
            const created = await this.projectManagementService!.createItemFromAnnouncement(
              { companyId: announcement.companyId, companyName: announcement.companyName },
              tx, {
              title: announcement.title,
              procurementMethod: meta.method || '公开招标',
              budget: budgetNumberOrNull(meta.budget), // 文字预算直显不入 Float 列（2026-12-03）
              authorId: announcement.authorId ?? null,
            });
            await tx.bidProject.update({
              where: { id: project.id },
              data: {
                projectManagementItemId: created.id,
                riskNote: `${project.riskNote || ''}；PMI ${created.projectCode}`,
              },
            });
            return created;
          });
          this.logger.log(`公告直建补 PMI ${pmi.projectCode} → BidProject ${project.projectCode}`);
        }
        this.logger.log(`公告首次发布，自动创建项目 ${project.projectCode}`);
      }

      // A-87：BID_NOTICE 发布即前移招标要点提取——此前只在启动评标时发生，供应商 BID 阶段看不到
      // 结构化要点。fire-and-forget（失败仅告警）；ensureTenderAnalysis 自带幂等闸，重复发布不重复
      // 入队；流标公告随即置 ABORTED 无提取意义跳过。meta.category 已可达后仍读原始 metadata——
      // 过渡双读（存量兜底，下清理批移除）。
      const rawCategory = (announcement.metadata as Record<string, any> | null | undefined)?.category;
      if (linkedProjectId && rawCategory !== 'failed_bid' && typeof this.bidService?.ensureTenderAnalysis === 'function') {
        void Promise.resolve(this.bidService.ensureTenderAnalysis(linkedProjectId)).catch(e =>
          this.logger.warn(`招标要点提取入队失败 (project=${linkedProjectId}): ${(e as Error).message}`),
        );
      }

      // 拟定供应商入参与名单：直接采购公告发布后，「拟定供应商名称」（metadata.supplierName，
      // 向导发布时快照写入）自动纳入 BidSupplier——「供应商参与」区块（getParticipants ∪
      // bidSuppliers）即可见，在库时按名关联 id。2026-10-16 口径修订：不再同时回填
      // PMI.awardedSupplier——发布时点即有「中标单位」值属过早，合法写入时点=评标结果回写/
      // 定标审批表/中标通知书/合同附件解析。
      const proposedSupplier = String((announcement.metadata as Record<string, any> | null | undefined)?.supplierName ?? '').trim();
      if (linkedProjectId && proposedSupplier && rawCategory !== 'failed_bid') {
        try {
          const supplier = await this.prisma.supplier.findFirst({
            where: { OR: [{ name: proposedSupplier }, { normalizedName: proposedSupplier.toLowerCase() }] },
            select: { id: true },
          });
          await this.prisma.bidSupplier.upsert({
            where: { projectId_supplierName: { projectId: linkedProjectId, supplierName: proposedSupplier } },
            create: {
              projectId: linkedProjectId,
              supplierName: proposedSupplier,
              ...(supplier ? { supplierId: supplier.id } : {}),
            },
            update: supplier ? { supplierId: supplier.id } : {},
          });
          this.logger.log(`拟定供应商已纳入参与名单: ${proposedSupplier} → 项目 ${linkedProjectId}`);
        } catch (e) {
          this.logger.warn(`拟定供应商入参与名单失败: ${(e as Error).message}`);
        }
      }
    } catch (e) {
      // 只 log 不抛曾使 create/update 外层的 projectSyncWarning（backlog §2.1「发布人
      // 不知情」修复）永不可达——联动失败被静默吞掉（2026-10-30 流标联动警示实录）。
      // 保留带堆栈日志后上抛，由两条发布路径的 catch 落警示给发布人。
      this.logger.error(`公告发布联动创建项目失败 (announcementId=${annId}): ${(e as Error).message}`, (e as Error).stack);
      throw e;
    }
  }

  /** 重新发布采购公告时重置供应商「公告轮」状态（2026-12-02）：删除拟参与意向
   *  （SupplierBidIntent，供应商须对新公告重新确认——确认闸/履约监督读活表，删后自然要求重确认）、
   *  名册下载状态回「待下载/无时间」（BidSupplier.downloadStatus/lastDownloadAt，供应商重新下载
   *  即刷新）。触发判据＝本项目还挂有**其他采购公告**（type=BID_NOTICE、id≠本次）的招标文件：
   *  - 补遗（ADDENDUM）/变更（CHANGE_NOTICE）公告是修正而非重新发布，不触发（按公告类型过滤）；
   *  - 意向确认与文件下载本就以采购文件存在为前提，旧公告无 BidDocument 时亦无状态可重置；
   *  - 同一公告再次发布（编辑/定时转发布，annId 相同）不触发——那是继续而非替换。
   *  提交/加密/回执等投标件状态不重置（属供应商投标成果，非公告轮状态）。 */
  private async resetSupplierRoundStateOnRepublish(
    project: { id: string; projectCode: string },
    annId: string,
  ) {
    const priorNoticeDoc = await this.prisma.bidDocument.findFirst({
      where: {
        bidProjectId: project.id,
        announcementId: { not: annId },
        announcement: { type: 'BID_NOTICE' },
      },
      select: { id: true },
    });
    if (!priorNoticeDoc) return;
    const [intents, roster] = await Promise.all([
      this.prisma.supplierBidIntent.deleteMany({ where: { projectId: project.id } }),
      this.prisma.bidSupplier.updateMany({
        where: { projectId: project.id },
        data: { downloadStatus: '待下载', lastDownloadAt: null },
      }),
    ]);
    this.logger.log(
      `公告 ${annId} 重新发布：重置项目 ${project.projectCode} 供应商参与状态（清除拟参与意向 ${intents.count} 条、名册下载记录 ${roster.count} 条）`,
    );
  }

  async remove(id: string) {
    const announcement = await this.prisma.announcement.findUnique({
      where: { id },
      select: { type: true, relatedProjectCode: true, status: true },
    });

    // 公告不存在（可能已被删除/重复删除）→ 抛清晰 404，避免事务内 delete 报晦涩的 P2025
    if (!announcement) {
      throw new NotFoundException({ error: '公告不存在或已被删除', code: 'NOT_FOUND' });
    }

    const relatedProjectCode =
      announcement.type === 'BID_NOTICE' &&
      announcement.status === 'PUBLISHED'
        ? announcement.relatedProjectCode
        : null;

    const project = relatedProjectCode
      ? await this.resolveLinkedBidProject(relatedProjectCode, { id: true, projectCode: true, stage: true, riskNote: true })
      : null;

    // 闸门：关联项目已进入投标/开标/评标流程（SUBMIT/OPENING/EVALUATING）时禁删公告。
    // 置于事务前拦截——零副作用：不下发任何级联删除/复位/MinIO 清理，引导先完成流标或归档。
    if (project) {
      // 裁定1（2026-11-19）：阶段集与回收站闸共用 BID_NOTICE_ACTIVE_BID_STAGES 单一口径
      const blocked = (BID_NOTICE_ACTIVE_BID_STAGES as string[]).includes(project.stage);
      if (blocked) {
        throw new ConflictException({ error: '该项目已进入投标/开标/评标流程，公告不可删除——请先完成流标或归档后再删除公告', code: 'BID_IN_PROGRESS' });
      }
    }

    try {
      await this.prisma.$transaction(async (tx) => {
        // DOWNLOAD/ABORTED/ARCHIVED 三态仅解关联——追加风险备注、解除标书关联，
        // 不重置阶段、不级联删除开标/评标产物、不清理 MinIO（SUBMIT+ 已由上方 409 闸门拦截）。
        if (project) {
          await tx.bidProject.update({
            where: { projectCode: relatedProjectCode! },
            data: {
              riskNote: (project.riskNote || '') + '（来源公告已删除）',
            },
          });
          await tx.bidDocument.updateMany({
            where: { announcementId: id },
            data: { bidProjectId: null },
          });
        }

        await tx.announcement.delete({ where: { id } });

        // I-2（2026-11-23 增量审查）：删除变更公告 → 清 supersededByAnnouncementId 反向链。
        // 语义：变更公告消失=变更视同撤销，旧采购文件回归「当前版」可下载——不清链则
        // bid-document 读端查不到目标公告→supersededBy=null 复活旧件（但换源指引入口消失）、
        // 回收站(HIDDEN)变体则 supersededBy 非 null→下载全死锁。删/收统一清链，两端同语义。
        await tx.bidDocument.updateMany({
          where: { supersededByAnnouncementId: id },
          data: { supersededByAnnouncementId: null },
        });

        // 公告删除联动清通知（2026-11-04 堆积治理）：链接指向本公告的站内信一并删除——
        // 公告已删、通知滞留即死链（8 月 7385 条死链堆积的成因）。站内信是触达渠道非留痕
        // （审计留痕走 AuditLog/OperationLog），删公告后保留通知无消费价值。
        await tx.notification.deleteMany({ where: { link: `/announcements/${id}` } });
      });
    } catch (e) {
      this.logger.error(
        `公告删除事务失败 (announcementId=${id}): ${(e as Error).message}`,
      );
      throw e; // re-throw so caller knows delete failed
    }

    if (project) {
      this.logger.log(
        `公告删除，解除项目 ${relatedProjectCode} 关联`,
      );
    }

    // 返回 JSON 响应体，避免前端解析空响应报 "Unexpected end of JSON input"
    return { deleted: true };
  }

  async getStats(companyFilter: Prisma.AnnouncementWhereInput = {}) {
    // 公司隔离：统计聚合在隔离后的数据集上计算
    const where = { ...companyFilter };
    // 本月起点（服务端口径——此前前端用"当前页 15 条"冒充全量统计，2026-09-28 审计 P1）。
    // 北京时间（UTC+8）月初：服务器跑 UTC 时 `new Date(y, m, 1)` 会漏计月初 8 小时（二审 P2）
    const nowBeijing = new Date(Date.now() + 8 * 3600_000);
    const monthStart = new Date(
      Date.UTC(nowBeijing.getUTCFullYear(), nowBeijing.getUTCMonth(), 1) - 8 * 3600_000,
    );
    // 已发布 KPI 口径（2026-10-28 收口）：副标签「已生效可见」+ 展示层 displayStatus v2
    // （2026-09-26）——公示期满（publicityEnd 已过）的 PUBLISHED 行展示为「已下线」，不入
    // 「已发布」计数（原全量 PUBLISHED 使 KPI 与同屏徽标矛盾）；无公示期字段的类型
    // （政策/平台等）永不下线，保持计入。公示期满单列 publicityEnded。
    const now = new Date();
    const [total, published, publicityEnded, bidNotice, winNotice, policy, drafts, publishedThisMonth, viewsAgg] = await Promise.all([
      this.prisma.announcement.count({ where }),
      this.prisma.announcement.count({
        where: { ...where, status: 'PUBLISHED', OR: [{ publicityEnd: null }, { publicityEnd: { gt: now } }] },
      }),
      this.prisma.announcement.count({ where: { ...where, status: 'PUBLISHED', publicityEnd: { lte: now } } }),
      this.prisma.announcement.count({ where: { ...where, type: 'BID_NOTICE', status: 'PUBLISHED' } }),
      this.prisma.announcement.count({ where: { ...where, type: 'WIN_NOTICE', status: 'PUBLISHED' } }),
      this.prisma.announcement.count({ where: { ...where, type: 'POLICY', status: 'PUBLISHED' } }),
      // 待处理草稿（2026-11-16 用户裁定）：排除定时待发布件——它们已在主表「待发布」展示，不重复计数
      this.prisma.announcement.count({ where: { ...where, status: 'DRAFT', metadata: { path: ['scheduledPublishDate'], equals: Prisma.DbNull } } }),
      this.prisma.announcement.count({ where: { ...where, status: 'PUBLISHED', publishDate: { gte: monthStart } } }),
      this.prisma.announcement.aggregate({ where: { ...where, status: 'PUBLISHED' }, _sum: { viewCount: true } }),
    ]);
    return {
      total, published, publicityEnded, bidNotice, winNotice, policy,
      drafts, publishedThisMonth,
      totalViews: viewsAgg._sum.viewCount ?? 0,
    };
  }

  /** 运行时校验公告 metadata 字段类型，防止 typo 导致静默数据丢失 */
  private static METADATA_SCHEMA: Record<string, { type: string; values?: readonly string[] }> = {
    method: { type: 'string' },
    // 预算文字形态（2026-12-03 用户裁定）：预算支持文字直显——纯数字串归一为 number，
    // 非数字文字原样保留（此前 type:'number' 对文字 Number() 得 NaN、JSON 落库即 null，
    // 公告预算项无声消失）；数值侧列（BidProject/PMI budget）经 budgetNumberOrNull 取数不成落 null
    budget: { type: 'amount' },
    scope: { type: 'string' },
    qualification: { type: 'string' },
    contact: { type: 'string' },
    openTime: { type: 'string' },
    deadline: { type: 'string' },
    // 2026-11-13 实录补键：向导「下载截止」此前被白名单剥落 → syncFromAnnouncement 收不到
    // → BidProject.downloadDeadline 停留 PMI 懒建旧值，下载闸与详情显示（读 metadata）各说各话
    downloadDeadline: { type: 'string' },
    // A3（GB/T 43711 7.2.2.3）：直接采购理由随公告同步到 BidProject.directSourcingReason
    directSourcingReason: { type: 'string' },
    // C1（7.5.2.2）：预成交公示/成交公告的异议渠道
    objection: { type: 'string' },
    // E2：公告分类枚举——前端 AnnouncementCategory 三值（web/lib/types/announcement.ts）+ publicity（中标公示预留）。
    // 白名单化后 :650 流标分支经 meta.category 可达（此前恒 undefined 死分支）；非枚举值由 validateMetadata 剥落
    category: { type: 'string', values: ['procurement_document', 'failed_bid', 'winning_bid', 'publicity'] },
    // （2026-09-09 补录入口）：依法必招标式——BID_NOTICE 直建发布时 W2 guard 的强制校验入口
    // （发布向导勾选）；随 createFromAnnouncement 持久化到 BidProject.legalMandatory（后续以项目列为准）
    legalMandatory: { type: 'boolean' },
  };

  private static validateMetadata(raw: any): Record<string, any> {
    if (typeof raw !== 'object' || raw === null) return {};
    const validated: Record<string, any> = {};
    for (const [key, spec] of Object.entries(AnnouncementService.METADATA_SCHEMA)) {
      if (raw[key] !== undefined) {
        // E2：枚举键（values 白名单）非枚举值剥落——防 typo/伪造分类触发流标等联动
        if (spec.values && !spec.values.includes(raw[key])) continue;
        if (spec.type === 'amount') {
          // 预算文字形态（2026-12-03）：纯数字串归一为 number，非数字文字原样保留；空串剥落（防 Number('')=0 凭空造 0 元预算）
          if (typeof raw[key] === 'string') {
            const s = raw[key].trim();
            if (!s) continue;
            validated[key] = /^[+-]?\d+(?:\.\d+)?$/.test(s) ? Number(s) : s;
          } else {
            validated[key] = raw[key];
          }
        } else {
          validated[key] = spec.type === 'number' && typeof raw[key] === 'string'
            ? Number(raw[key])
            : raw[key];
        }
      }
    }
    return validated;
  }

  /** 招标公示的投标情况：以公告为起点，合并 BidDocumentAccess（下载侧）+ BidProject（供应侧）数据 */
  async getParticipants(id: string) {
    const ann = await this.prisma.announcement.findUnique({
      where: { id },
      select: { id: true, type: true, title: true, relatedProjectCode: true, companyId: true },
    });
    if (!ann) throw new BadRequestException({ error: '公告不存在', code: 'NOT_FOUND' });

    type ProjectInfo = { name: string; projectCode: string; stage: string; deadline: Date | null };
    type SupplierRow = {
      supplierName: string;
      tags: string[];
      lastDownloadAt: Date | null;
      downloadCount: number;
      submitted: boolean;
      withdrawn: boolean;
      submittedAt: Date | null;
      intentConfirmedAt: Date | null;
      // 2026-12-07 投标情况 IP 留痕：三源各归各位，null=未发生/存量无值
      lastDownloadIp: string | null;
      confirmedIp: string | null;
      submittedIp: string | null;
    };

    // 1. 解析关联项目（三级回退）
    let project: ProjectInfo & { id: string } | null = null;

    if (ann.relatedProjectCode) {
      let bp = await this.resolveLinkedBidProject(ann.relatedProjectCode, { id: true, name: true, projectCode: true, stage: true, deadline: true });
      if (!bp) {
        const proc = await this.prisma.procurementProject.findUnique({
          where: { projectCode: ann.relatedProjectCode },
          select: { bidProjectId: true },
        });
        if (proc?.bidProjectId) {
          bp = await this.prisma.bidProject.findUnique({
            where: { id: proc.bidProjectId },
            select: { id: true, name: true, projectCode: true, stage: true, deadline: true },
          });
        }
      }
      if (!bp) {
        const pmi = await this.prisma.projectManagementItem.findFirst({
          where: { projectCode: ann.relatedProjectCode },
          select: { id: true, title: true, projectCode: true, currentStage: true, bidOpeningTime: true },
        });
        if (pmi) {
          // 项目解析走 PMI 外键（2026-09-29）：此前按标题全局匹配 BidProject，同名项目会把
          // 别家名册串进本公告参与列表——实测 SWHI-JJ-2026092902（竞价）详情「供应商参与」
          // 显示的竟是 TP-2026092901（谈判）的受邀供应商。外键未关联的存量老项目再按标题兜底。
          bp = await this.prisma.bidProject.findFirst({
            where: { projectManagementItemId: pmi.id },
            select: { id: true, name: true, projectCode: true, stage: true, deadline: true },
            orderBy: [{ round: 'desc' }, { createdAt: 'desc' }],
          });
          if (!bp) {
            // 标题兜底公司闸（2026-11-13）：兜底此前全局按标题匹配——同名项目家族（如
            // 「便携式全液压岩心钻机」×8）下，A 公司公告可命中 B 公司同名项目的名册。
            // 收紧为同源才兜底：公司公告配本公司项目、平台级公告（companyId null）只配
            // 无归属项目（null↔null）。外键主链不受影响（外键本身就是精确归属）。
            bp = await this.prisma.bidProject.findFirst({
              where: { name: pmi.title, companyId: ann.companyId ?? null },
              select: { id: true, name: true, projectCode: true, stage: true, deadline: true },
              orderBy: { createdAt: 'desc' },
            });
          }
          if (!bp) {
            project = {
              id: pmi.id,
              name: pmi.title,
              projectCode: pmi.projectCode ?? ann.relatedProjectCode,
              stage: pmi.currentStage ?? '',
              deadline: pmi.bidOpeningTime ? new Date(pmi.bidOpeningTime as unknown as string) : null,
            };
          }
        }
      }
      if (bp && !project) project = bp;
    }

    const projectId = project?.id;

    // 2. 查询：招标文件 + 下载记录 + 项目供应商 + 投标提交
    const bidDoc = await this.prisma.bidDocument.findUnique({
      where: { announcementId: ann.id },
      select: { id: true },
    });

    const downloaders = bidDoc
      ? await this.prisma.bidDocumentAccess.findMany({
          where: { documentId: bidDoc.id },
          include: { supplier: { select: { name: true, tags: true } } },
          orderBy: { lastDownloadAt: { sort: 'desc', nulls: 'last' } },
        })
      : [];

    let bidSuppliers: { supplierId: string | null; supplierName: string; lastDownloadAt: Date | null; submitStatus: string; supplier: { name: string; tags: string[] } | null }[] = [];
    let submissions: { supplierId: string; status: string; submittedAt: Date | null; submittedIp: string | null }[] = [];
    let intents: { supplierId: string; confirmedAt: Date; confirmedIp: string | null; supplier: { name: string; tags: string[] } }[] = [];

    if (projectId) {
      [bidSuppliers, submissions, intents] = await Promise.all([
        this.prisma.bidSupplier.findMany({
          where: { projectId },
          include: { supplier: { select: { name: true, tags: true } } },
          orderBy: { createdAt: 'asc' },
        }),
        this.prisma.supplierBidSubmission.findMany({
          where: { projectId },
          select: { supplierId: true, status: true, submittedAt: true, submittedIp: true },
        }),
        this.prisma.supplierBidIntent.findMany({
          where: { projectId },
          include: { supplier: { select: { name: true, tags: true } } },
        }),
      ]);
    }

    // 3. 合并去重：下载者 ∪ 项目供应商 ∪ 意向集
    const subMap = new Map(submissions.map(s => [s.supplierId, s]));
    const rowMap = new Map<string, SupplierRow>();

    for (const d of downloaders) {
      const sid = d.supplierId;
      const bs = bidSuppliers.find(b => b.supplierId === sid);
      const sub = sid ? subMap.get(sid) : undefined;
      rowMap.set(sid, {
        supplierName: d.supplier.name,
        tags: d.supplier.tags ?? [],
        lastDownloadAt: d.lastDownloadAt,
        downloadCount: d.downloadCount,
        submitted: sub?.status === 'submitted' || (bs?.submitStatus === '已提交') || false,
        withdrawn: sub?.status === 'withdrawn' || false,
        submittedAt: sub?.submittedAt ?? null,
        intentConfirmedAt: null,
        lastDownloadIp: d.lastDownloadIp ?? null,
        confirmedIp: null,
        submittedIp: sub?.submittedIp ?? null,
      });
    }

    for (const bs of bidSuppliers) {
      const sid = bs.supplierId;
      if (sid && rowMap.has(sid)) continue;
      if (!sid) {
        const existing = [...rowMap.values()].find(r => r.supplierName === bs.supplierName);
        if (existing) continue;
      }
      const sub = sid ? subMap.get(sid) : undefined;
      rowMap.set(sid ?? bs.supplierName, {
        supplierName: bs.supplierName,
        tags: bs.supplier?.tags ?? [],
        lastDownloadAt: bs.lastDownloadAt ?? null,
        downloadCount: 0,
        submitted: sub?.status === 'submitted' || (!sub && bs.submitStatus === '已提交') || false,
        withdrawn: sub?.status === 'withdrawn' || false,
        submittedAt: sub?.submittedAt ?? null,
        intentConfirmedAt: null,
        lastDownloadIp: null,
        confirmedIp: null,
        submittedIp: sub?.submittedIp ?? null,
      });
    }

    // 意向集（2026-11-12）：命中既有行补时间戳；意向-only 供应商（未下载/未入名册）补行展示
    for (const it of intents) {
      const row = rowMap.get(it.supplierId);
      if (row) {
        row.intentConfirmedAt = it.confirmedAt;
        row.confirmedIp = it.confirmedIp ?? null;
        continue;
      }
      const sub = subMap.get(it.supplierId);
      rowMap.set(it.supplierId, {
        supplierName: it.supplier.name,
        tags: it.supplier.tags ?? [],
        lastDownloadAt: null,
        downloadCount: 0,
        submitted: sub?.status === 'submitted' || false,
        withdrawn: sub?.status === 'withdrawn' || false,
        submittedAt: sub?.submittedAt ?? null,
        intentConfirmedAt: it.confirmedAt,
        lastDownloadIp: null,
        confirmedIp: it.confirmedIp ?? null,
        submittedIp: sub?.submittedIp ?? null,
      });
    }

    const rows = [...rowMap.values()];

    // 4. 返回
    const displayProject: ProjectInfo = project ?? {
      name: ann.title,
      projectCode: ann.relatedProjectCode ?? '',
      stage: '',
      deadline: null,
    };

    return {
      project: displayProject,
      suppliers: rows,
      stats: { total: rows.length, submitted: rows.filter(r => r.submitted).length, intentConfirmed: rows.filter(r => r.intentConfirmedAt).length },
      hasBidDocument: !!bidDoc,
    };
  }

  /** 按项目编号查参与供应商（项目基本信息「供应商参与」数据源）：
   *  取该项目最新一条采购/资格预审公告的投标情况（下载者 ∪ 项目供应商，去重）。 */
  async getProjectParticipants(projectCode: string) {
    // 轮界收口（2026-10-30 用户裁定：新轮基本信息不带旧轮供应商参与）：流标重启后
    // relatedProjectCode 仍是同一 PMI 编码，倒序取最新公告会命中旧轮、把旧轮供应商冒充本轮名单。
    // 以 PMI 当前轮首阶段创建时间为轮界——只统计轮界后公告；无本轮公告（重启未发布）→空。
    // 单轮项目轮界早于一切公告，行为不变。
    const pmi = await this.prisma.projectManagementItem.findUnique({
      where: { projectCode },
      select: { id: true, currentRound: true },
    });
    const roundStart = pmi
      ? (await this.prisma.projectManagementStage.findFirst({
          where: { projectManagementItemId: pmi.id, round: pmi.currentRound ?? 1 },
          orderBy: { stageOrder: 'asc' },
          select: { createdAt: true },
        }))?.createdAt ?? null
      : null;
    const ann = await this.prisma.announcement.findFirst({
      where: {
        relatedProjectCode: projectCode,
        type: { in: ['BID_NOTICE', 'PREQUAL_NOTICE'] },
        ...(roundStart ? { createdAt: { gte: roundStart } } : {}),
      },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    });
    if (!ann) {
      return { announcementId: null, suppliers: [], stats: { total: 0, submitted: 0, intentConfirmed: 0 } };
    }
    const result = await this.getParticipants(ann.id);
    return {
      announcementId: ann.id,
      suppliers: result.suppliers,
      stats: result.stats,
    };
  }

  /** 发布前查重（发布配置点「发布」时）：同标题 或 同项目编号+同类型 的已发布/已归档公告。
   *  命中不阻断——由前端弹窗提示，经办确认后可仍要发布（流标重发等合法场景）。
   *  待发定时草稿单列 pending（2026-11-24 用户裁定）：同项目同类型还有一条在等定时发布时，
   *  后端会拒绝本次发布（SCHEDULED_ANNOUNCEMENT_EXISTS）——向导据此先弹窗请经办人确认替换。
   *  键口径与互斥闸同源（变更/补遗按 changeRound 区分），并按登录人公司收窄——未发布公告的标题
   *  不跨公司泄露；范围外的同键草稿由后端拒绝时只报条数。 */
  async checkDuplicate(
    dto: { title?: string; relatedProjectCode?: string; type?: string; changeRound?: string | number },
    companyFilter: CompanyWhere = {},
  ) {
    const or: any[] = [];
    if (dto.title?.trim()) or.push({ title: dto.title.trim() });
    if (dto.relatedProjectCode?.trim() && dto.type) {
      or.push({ relatedProjectCode: dto.relatedProjectCode.trim(), type: dto.type });
    }
    if (or.length === 0) return { matches: [], pending: [] };
    const matches = await this.prisma.announcement.findMany({
      where: { ...companyFilter, status: { in: ['PUBLISHED', 'ARCHIVED'] }, OR: or },
      select: {
        id: true, title: true, type: true, status: true,
        publishDate: true, relatedProjectCode: true,
        metadata: true, // 2026-11-16 用户裁定：查重提示带公示起止（metadata.announcementStart/publicityEnd/publicityPeriod）
      },
      orderBy: [{ publishDate: 'desc' }, { createdAt: 'desc' }],
      take: 5,
    });
    const pending = (await this.findPendingScheduledDuplicates({
      type: dto.type ?? '',
      relatedProjectCode: dto.relatedProjectCode,
      metadata: { changeRound: dto.changeRound },
    }, undefined, companyFilter)).map((p) => ({
      id: p.id,
      title: p.title,
      type: p.type,
      status: p.status,
      relatedProjectCode: p.relatedProjectCode,
      scheduledPublishDate: (p.metadata as Record<string, unknown> | null)?.scheduledPublishDate ?? null,
    }));
    return {
      matches: matches.map((m) => ({
        ...m,
        metadata: m.metadata as Record<string, unknown> | null,
      })),
      pending,
    };
  }
}
